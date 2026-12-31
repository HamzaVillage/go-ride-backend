const { rows } = require('../services/food/catalogue');

const people = { customer: 910001, merchant: 910002, bike: 910003, car: 910004, other: 910005, ops: 910006 };
const locations = {
  nearby: { lat: 31.52, lng: 74.35, address: 'Test address, Gulberg' },
  tooFar: { lat: 31.551, lng: 74.35, address: 'Test address, north of Gulberg' },
};
const bikePoint = { lat: 31.515, lng: 74.347 };

async function fixtureRoute(branch, point) {
  if (Number(branch.latitude) !== 31.5145 || Number(branch.longitude) !== 74.3467) return null;
  if (point.lat === locations.nearby.lat && point.lng === locations.nearby.lng) return { metres: 3600, seconds: 720 };
  if (point.lat === locations.tooFar.lat && point.lng === locations.tooFar.lng) return { metres: 4300, seconds: 940 };
  return null;
}

async function seed(pool) {
  for (const [name, user] of Object.entries(people)) {
    await rows(pool, `INSERT INTO users (User_ID_Pk,User_Name,Role,AccountDeleted) VALUES (?,?,'user',0)
      ON DUPLICATE KEY UPDATE User_ID_Pk=User_ID_Pk`, [user, 'Local ' + name]);
  }
  await rows(pool, `INSERT INTO drivers (id,User_ID_FK,full_name,vehicle_type,status,Is_Available)
    VALUES (?,?,'Local bike','bike','active',1),(?,?,'Local car','car','active',1)
    ON DUPLICATE KEY UPDATE id=id`, [people.bike, people.bike, people.car, people.car]);
  await rows(pool, "INSERT IGNORE INTO food_driver_profiles (driver_id,active) VALUES (?,TRUE),(?,TRUE)", [people.bike, people.car]);
  await rows(pool, "INSERT IGNORE INTO food_restaurants (id,name) VALUES (1,'Burger House'),(2,'Rice Kitchen')");
  await rows(pool, `INSERT IGNORE INTO food_branches
    (id,restaurant_id,name,address,latitude,longitude,delivery_enabled,pickup_enabled)
    VALUES (1,1,'Gulberg','Gulberg, Lahore',31.5145,74.3467,TRUE,TRUE),
    (2,2,'Model Town','Model Town, Lahore',31.48,74.325,FALSE,TRUE),
    (910102,2,'Gulberg','Gulberg, Lahore',31.5145,74.3467,TRUE,TRUE)`);
  await rows(pool, "INSERT IGNORE INTO food_branch_staff (branch_id,user_id,role) VALUES (1,?,'manager'),(2,?,'manager'),(910102,?,'manager')", [people.merchant, people.other, people.merchant]);
  await rows(pool, `INSERT IGNORE INTO food_service_zones
    (id,name,boundary,max_travel_seconds,base_fee_minor,fee_per_km_minor)
    VALUES (1,'Gulberg',ST_GeomFromText('POLYGON((74.30 31.48,74.40 31.48,74.40 31.56,74.30 31.56,74.30 31.48))'),1200,10000,0)`);
  await rows(pool, 'INSERT IGNORE INTO food_branch_zones (branch_id,zone_id) VALUES (1,1),(910102,1)');
  for (const [branchId, type] of [[1,'delivery'],[1,'pickup'],[2,'pickup'],[910102,'delivery'],[910102,'pickup']]) {
    for (let weekday = 1; weekday <= 7; weekday += 1) {
      await rows(pool, `INSERT INTO food_branch_hours (branch_id,fulfillment_type,weekday,opens,closes)
        SELECT ?,?,?,'00:00:00','24:00:00' WHERE NOT EXISTS (
          SELECT 1 FROM food_branch_hours WHERE branch_id=? AND fulfillment_type=? AND weekday=?
        )`, [branchId,type,weekday,branchId,type,weekday]);
    }
  }
  await rows(pool, "INSERT IGNORE INTO food_menu_categories (id,restaurant_id,name) VALUES (1,1,'Burgers'),(2,2,'Rice Bowls'),(910103,1,'Sides'),(910104,1,'Drinks')");
  await rows(pool, `INSERT IGNORE INTO food_menu_items (id,category_id,name,description,price_minor)
    VALUES (1,1,'Zinger Burger','Crispy chicken, lettuce and house sauce.',85000),
    (2,2,'Chicken Rice Bowl','Seasoned rice with chicken.',65000),
    (910103,910103,'Crispy Fries','Golden fries with a light sprinkle of sea salt.',28000),
    (910104,910104,'Mint Lemonade','Chilled lemonade with fresh mint.',24000)`);
  await rows(pool, 'INSERT IGNORE INTO food_branch_menu_items (branch_id,item_id) VALUES (1,1),(2,2),(910102,2),(1,910103),(1,910104)');
  await rows(pool, "INSERT IGNORE INTO food_item_variants (id,item_id,name,price_delta_minor) VALUES (1,1,'Regular',0),(2,1,'Large',10000)");
  await rows(pool, "INSERT IGNORE INTO food_modifier_groups (id,restaurant_id,name) VALUES (1,1,'Extras')");
  await rows(pool, "INSERT IGNORE INTO food_modifier_options (id,group_id,name,price_delta_minor) VALUES (1,1,'Extra cheese',5000)");
  await rows(pool, 'INSERT IGNORE INTO food_item_modifier_groups (item_id,group_id) VALUES (1,1),(910102,1)');
  await rows(pool, `INSERT IGNORE INTO food_promotions
    (id,branch_id,name,percent_off,cap_minor,budget_minor,usage_per_customer,funding,starts_at,ends_at,active)
    VALUES (1,1,'20% off',20,15000,100000000,10000,'platform',UTC_TIMESTAMP()-INTERVAL 1 DAY,UTC_TIMESTAMP()+INTERVAL 1 YEAR,TRUE)`);
}

module.exports = { people, locations, bikePoint, fixtureRoute, seed };
