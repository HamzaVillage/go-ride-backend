const fail = (status, message) => Object.assign(new Error(message), { status });
const rows = async (db, sql, args = []) => (await db.execute(sql, args))[0];
const one = async (db, sql, args) => (await rows(db, sql, args))[0];

function id(value) {
  if (!/^\d+$/.test(String(value)) || !Number.isSafeInteger(Number(value)) || Number(value) < 1 || Number(value) > 4294967295) {
    throw fail(400, 'Invalid record ID.');
  }
  return Number(value);
}

function method(value) {
  if (value !== 'delivery' && value !== 'pickup') throw fail(400, 'Choose Delivery or Self Pickup.');
  return value;
}

function coordinates(value) {
  const { lat, lng } = value || {};
  const numeric = coordinate => ['number', 'string'].includes(typeof coordinate) && String(coordinate).trim() !== '' && Number.isFinite(Number(coordinate));
  if (!numeric(lat) || !numeric(lng) || Math.abs(Number(lat)) > 90 || Math.abs(Number(lng)) > 180) {
    throw fail(400, 'Select a valid delivery location.');
  }
  return { lat: Number(lat), lng: Number(lng) };
}

const branchColumns = 'b.id, b.restaurant_id, b.name, r.name AS restaurant_name, b.address, b.latitude, b.longitude, b.prep_minutes';
const enabledColumn = type => type === 'delivery' ? 'delivery_enabled' : 'pickup_enabled';
const pauseColumn = type => type === 'delivery' ? 'pause_delivery' : 'pause_pickup';

async function open(db, branchId, type) {
  const [{ local_date: date, local_time: time, weekday }] = await rows(db, `SELECT
    DATE_FORMAT(clock.local_now, '%Y-%m-%d') AS local_date,
    TIME_FORMAT(clock.local_now, '%H:%i:%s') AS local_time,
    WEEKDAY(clock.local_now)+1 AS weekday FROM (SELECT UTC_TIMESTAMP()+INTERVAL 5 HOUR AS local_now) clock`);
  const exceptions = await rows(db, `SELECT opens, closes FROM food_branch_hour_exceptions
    WHERE branch_id=? AND fulfillment_type=? AND local_date=?`, [branchId, type, date]);
  const hours = exceptions.length ? exceptions : await rows(db, `SELECT opens, closes FROM food_branch_hours
    WHERE branch_id=? AND fulfillment_type=? AND weekday=?`, [branchId, type, weekday]);
  return hours.some(window => window.opens !== null && window.opens <= time && time < window.closes);
}

async function zones(db, branchId, point) {
  return rows(db, `SELECT z.id, z.max_delivery_metres, z.max_travel_seconds, z.base_fee_minor, z.fee_per_km_minor, z.driver_payout_minor
    FROM food_branch_zones bz JOIN food_service_zones z ON z.id=bz.zone_id
    WHERE bz.branch_id=? AND z.active=TRUE AND ST_Intersects(z.boundary, POINT(?, ?)) ORDER BY z.id`,
  [branchId, point.lng, point.lat]);
}

function eligibleZone(branch, availableZones, route) {
  return availableZones.find(zone =>
    route.metres <= Math.min(branch.max_delivery_metres, zone.max_delivery_metres) &&
    route.seconds <= zone.max_travel_seconds);
}

function searchPattern(value) {
  return '%' + value.replace(/[=%_]/g, '=$&') + '%';
}

function catalogue(db, routeFor) {
  async function restaurants(query) {
    const type = method(query.fulfillment_type);
    const point = type === 'delivery' ? coordinates(query) : null;
    const after = query.after === undefined ? 0 : id(query.after);
    const search = typeof query.q === 'string' ? query.q.trim().slice(0, 100) : '';
    const match = searchPattern(search);
    const category = typeof query.category === 'string' ? query.category.trim().slice(0, 120) : '';
    const offersOnly = query.offers === '1';
    const selectedBranch = query.branch_id === undefined ? null : id(query.branch_id);
    const freeDelivery = type === 'delivery' && query.free_delivery === '1';
    const branches = await rows(db, `SELECT ${branchColumns}, b.max_delivery_metres,
      (SELECT JSON_ARRAYAGG(DISTINCT c.name) FROM food_branch_menu_items bmi
        JOIN food_menu_items i ON i.id=bmi.item_id
        JOIN food_menu_categories c ON c.id=i.category_id AND c.restaurant_id=b.restaurant_id
        WHERE bmi.branch_id=b.id AND i.active AND NOT bmi.sold_out) AS categories,
      (SELECT JSON_OBJECT('percent_off',p.percent_off,'cap_minor',p.cap_minor) FROM food_promotions p
        WHERE p.branch_id=b.id AND p.active AND p.starts_at<=UTC_TIMESTAMP() AND p.ends_at>UTC_TIMESTAMP()
        AND p.cap_minor>0 AND p.budget_minor>p.reserved_minor
        AND (p.fulfillment_type IS NULL OR p.fulfillment_type=?)
        ORDER BY p.percent_off DESC,p.cap_minor DESC,p.id LIMIT 1) AS offer
      FROM food_branches b JOIN food_restaurants r ON r.id=b.restaurant_id
      LEFT JOIN food_branch_operations bo ON bo.branch_id=b.id
      WHERE r.active AND b.${enabledColumn(type)} AND NOT COALESCE(bo.${pauseColumn(type)},0) AND NOT COALESCE(bo.missed_order_pause,0) AND b.id > ? AND (? IS NULL OR b.id=?)
      AND (r.name LIKE ? ESCAPE '=' OR b.name LIKE ? ESCAPE '=' OR EXISTS (
        SELECT 1 FROM food_branch_menu_items bmi JOIN food_menu_items i ON i.id=bmi.item_id
        JOIN food_menu_categories c ON c.id=i.category_id AND c.restaurant_id=b.restaurant_id
        WHERE bmi.branch_id=b.id AND i.active AND NOT bmi.sold_out
        AND (i.name LIKE ? ESCAPE '=' OR c.name LIKE ? ESCAPE '=')
      )) AND (?='' OR EXISTS (
        SELECT 1 FROM food_branch_menu_items bmi JOIN food_menu_items i ON i.id=bmi.item_id
        JOIN food_menu_categories c ON c.id=i.category_id AND c.restaurant_id=b.restaurant_id
        WHERE bmi.branch_id=b.id AND i.active AND NOT bmi.sold_out AND c.name=?
      )) ${offersOnly ? 'HAVING offer IS NOT NULL' : ''} ORDER BY b.id LIMIT 21`,
      [type, after, selectedBranch, selectedBranch, match, match, match, match, category, category]);
    const candidates = await Promise.all(branches.slice(0, 20).map(async record => {
      const branch = {
        ...record,
        categories: typeof record.categories === 'string' ? JSON.parse(record.categories) : record.categories ?? [],
        offer: typeof record.offer === 'string' ? JSON.parse(record.offer) : record.offer ?? null,
      };
      if (!(await open(db, branch.id, type))) return null;
      if (!point) return branch;
      const availableZones = await zones(db, branch.id, point);
      if (availableZones.length === 0) return null;
      const route = await routeFor(branch, point);
      const zone = route && eligibleZone(branch, availableZones, route);
      if (!zone) return null;
      const fee = deliveryFee(zone, route);
      if (freeDelivery && fee !== 0) return null;
      return { ...branch, route_metres: route.metres, route_seconds: route.seconds, delivery_fee_minor: fee };
    }));
    const available = candidates.filter(Boolean);
    const result = { branches: available, next_cursor: branches.length > 20 ? branches[19].id : null };
    if (query.include_dishes !== '1') return result;
    const dishes = available.length ? await matchedDishes(available, match, category) : [];
    return { ...result, dishes };
  }

  async function matchedDishes(branches, match, category) {
    const branchIds = branches.map(branch => branch.id);
    const placeholders = branchIds.map(() => '?').join(',');
    return rows(db, `SELECT bmi.branch_id,i.id,i.name,i.description,c.name AS category,
      COALESCE(bmi.price_minor,i.price_minor) AS price_minor
      FROM food_branch_menu_items bmi JOIN food_branches b ON b.id=bmi.branch_id
      JOIN food_menu_items i ON i.id=bmi.item_id
      JOIN food_menu_categories c ON c.id=i.category_id AND c.restaurant_id=b.restaurant_id
      WHERE bmi.branch_id IN (${placeholders}) AND NOT bmi.sold_out AND i.active AND (?='' OR c.name=?)
      AND (i.name LIKE ? ESCAPE '=' OR c.name LIKE ? ESCAPE '=')
      ORDER BY i.name,bmi.branch_id,i.id LIMIT 100`,
    [...branchIds, category, category, match, match]);
  }

  async function branch(connection, branchId, type) {
    const result = await one(connection, `SELECT ${branchColumns}, b.max_delivery_metres, b.capacity
      FROM food_branches b JOIN food_restaurants r ON r.id=b.restaurant_id
      LEFT JOIN food_branch_operations bo ON bo.branch_id=b.id
      WHERE b.id=? AND b.${enabledColumn(type)} AND r.active
      AND NOT COALESCE(bo.${pauseColumn(type)},0) AND NOT COALESCE(bo.missed_order_pause,0)`, [branchId]);
    if (!result || !(await open(connection, branchId, type))) throw fail(409, 'This branch is currently unavailable for the selected method.');
    return result;
  }

  async function menu(connection, branchId, restaurantId) {
    const [items, variants, groups, options] = await Promise.all([
      rows(connection, `SELECT i.id, i.name, i.description, i.photo_url, c.name AS category,
        COALESCE(bmi.price_minor,i.price_minor) AS price_minor, bmi.sold_out
        FROM food_branch_menu_items bmi JOIN food_menu_items i ON i.id=bmi.item_id
        JOIN food_menu_categories c ON c.id=i.category_id AND c.restaurant_id=?
        WHERE bmi.branch_id=? AND i.active ORDER BY c.sort_order,c.id,i.id`, [restaurantId, branchId]),
      rows(connection, `SELECT v.id,v.item_id,v.name,v.price_delta_minor FROM food_item_variants v
        JOIN food_branch_menu_items bmi ON bmi.item_id=v.item_id WHERE bmi.branch_id=? ORDER BY v.id`, [branchId]),
      rows(connection, `SELECT ig.item_id,g.id,g.name,g.min_choices,g.max_choices FROM food_item_modifier_groups ig
        JOIN food_modifier_groups g ON g.id=ig.group_id AND g.restaurant_id=?
        JOIN food_branch_menu_items bmi ON bmi.item_id=ig.item_id WHERE bmi.branch_id=? ORDER BY g.id`, [restaurantId, branchId]),
      rows(connection, `SELECT o.id,o.group_id,o.name,o.price_delta_minor FROM food_modifier_options o
        JOIN food_modifier_groups g ON g.id=o.group_id WHERE g.restaurant_id=? ORDER BY o.id`, [restaurantId]),
    ]);
    return items.map(item => ({
      ...item,
      variants: variants.filter(variant => variant.item_id === item.id),
      groups: groups.filter(group => group.item_id === item.id).map(group => ({
        ...group, options: options.filter(option => option.group_id === group.id),
      })),
    }));
  }
  async function menuHighlights(branchId, userId) {
    const [popular, recent] = await Promise.all([
      rows(db, `SELECT i.item_id FROM food_orders o JOIN food_order_items i ON i.order_id=o.id
        JOIN food_branch_menu_items bmi ON bmi.branch_id=o.branch_id AND bmi.item_id=i.item_id AND NOT bmi.sold_out
        JOIN food_menu_items mi ON mi.id=i.item_id AND mi.active
        WHERE o.branch_id=? AND o.status IN ('delivered','collected')
        GROUP BY i.item_id ORDER BY SUM(i.quantity) DESC,i.item_id LIMIT 8`, [branchId]),
      rows(db, `SELECT i.item_id FROM food_orders o JOIN food_order_items i ON i.order_id=o.id
        JOIN food_branch_menu_items bmi ON bmi.branch_id=o.branch_id AND bmi.item_id=i.item_id AND NOT bmi.sold_out
        JOIN food_menu_items mi ON mi.id=i.item_id AND mi.active
        WHERE o.branch_id=? AND o.customer_id=? AND o.status IN ('delivered','collected')
        GROUP BY i.item_id ORDER BY MAX(o.id) DESC,i.item_id LIMIT 8`, [branchId, userId]),
    ]);
    return { popular: popular.map(row => row.item_id), recent: recent.map(row => row.item_id) };
  }

  return { restaurants, branch, menu, menuHighlights };
}

const deliveryFee = (zone, route) => zone.base_fee_minor + Math.ceil(route.metres * zone.fee_per_km_minor / 1000);

module.exports = { catalogue, fail, id, method, coordinates, zones, eligibleZone, deliveryFee, rows, one };
