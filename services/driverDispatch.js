const { cache } = require('./redisCache');
const { createHash } = require('node:crypto');
const { rideCategories, categoryRide, driverRideCategories, eligibleDriverCategories, driverCategoryRide, searchFamily } = require('./rideCategoryModel');
const { notifyRideRequests } = require('./rideRequestAlerts');
function positiveSetting(name, fallback, max) {
    const value = Number(process.env[name]);
    return Number.isFinite(value) && value > 0 ? Math.min(value, max) : fallback;
}

const SEARCH_STAGE_SECONDS = 30;
const SEARCH_STEP_KM = 5;
const SEARCH_DURATION_SECONDS = 180;
const SEARCH_SELECTION_GRACE_SECONDS = 60;
async function getSearchConfig(conn, { requireRideEnabled = false } = {}) {
    const rows = await cache.remember('search:config', 5, async () => {
        const [result] = await conn.query("SELECT dispatch_radius_km, dispatch_min_radius_km, ride_service FROM sysconfigsetup WHERE SCS_ID_Pk = 1 LIMIT 1");
        return result;
    });
    if (requireRideEnabled && rows[0]?.ride_service != null && Number(rows[0].ride_service) !== 1) throw Object.assign(new Error('Ride booking is temporarily unavailable.'), { status: 503 });
    const max = rows[0]?.dispatch_radius_km;
    const min = rows[0]?.dispatch_min_radius_km;
    if (!numeric(max) || !numeric(min) || Number(min) <= 0 || Number(max) < Number(min)) {
        throw new Error('Configure positive dispatch_min_radius_km <= dispatch_radius_km in sysconfigsetup (SCS_ID_Pk = 1).');
    }
    return { minRadiusKm: Number(min), maxRadiusKm: Number(max), stepKm: SEARCH_STEP_KM, stageSeconds: SEARCH_STAGE_SECONDS };
}
async function getDispatchRadiusKm(conn) {
    return (await getSearchConfig(conn)).maxRadiusKm;
}
function getSearchDurationSeconds() { return SEARCH_DURATION_SECONDS; }
function getSearchState(ride, config) {
    const age = Math.max(0, Number(ride.Search_Age_Seconds));
    if (!Number.isFinite(age)) throw new Error('Ride search requires database search age.');
    const stage = age < SEARCH_STAGE_SECONDS ? 0 : age < SEARCH_STAGE_SECONDS * 2 ? 1 : 2;
    const nextPrompt = Number(ride.Search_Next_Prompt_Seconds ?? SEARCH_DURATION_SECONDS);
    if (!Number.isSafeInteger(nextPrompt) || nextPrompt < SEARCH_DURATION_SECONDS) throw new Error('Invalid search prompt deadline');
    const isCarSearch = searchFamily(ride.Vehicle_Type) === 'car';
    const hasAlternativeFamily = rideCategories(ride).some(item => searchFamily(item.vehicle_type) !== 'car');
    const expansionAvailable = isCarSearch && !hasAlternativeFamily && age >= nextPrompt;
    return {
        radius_km: stage === 0 ? config.minRadiusKm : stage === 1 ? Math.min(config.maxRadiusKm, config.minRadiusKm * 2) : config.maxRadiusKm,
        min_radius_km: config.minRadiusKm, max_radius_km: config.maxRadiusKm,
        stage, remaining_seconds: isCarSearch
            ? hasAlternativeFamily
                ? Math.max(0, nextPrompt - age)
                : Math.max(0, (age < nextPrompt ? nextPrompt : nextPrompt + SEARCH_SELECTION_GRACE_SECONDS) - age)
            : 0,
        duration_seconds: SEARCH_DURATION_SECONDS, exhausted: false,
        expansion_available: expansionAvailable, revision: Number(ride.Search_Revision || 0),
        selected_categories: rideCategories(ride),
    };
}
const presenceTtlMs = positiveSetting('DRIVER_PRESENCE_TTL_SECONDS', 45, 300) * 1000;
const category = value => String(value || '').trim().toLowerCase();
const numeric = value => (typeof value === 'number' || (typeof value === 'string' && value.trim() !== '')) && Number.isFinite(Number(value));
function validCoordinates(lat, lng) {
    return numeric(lat) && numeric(lng) && Math.abs(Number(lat)) <= 90 && Math.abs(Number(lng)) <= 180;
}
function distanceKm(lat1, lng1, lat2, lng2) {
    const rad = n => Number(n) * Math.PI / 180;
    const a = Math.sin(rad(lat2 - lat1) / 2) ** 2 + Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(rad(lng2 - lng1) / 2) ** 2;
    return 6371 * 2 * Math.asin(Math.sqrt(Math.min(1, Math.max(0, a))));
}
function freshPresence(presence, now = Date.now()) {
    return !!presence && validCoordinates(presence.lat, presence.lng) &&
        Number.isFinite(presence.updatedAt) && now >= presence.updatedAt && now - presence.updatedAt <= presenceTtlMs;
}
function matchesRide(presence, ride, radiusKm, now = Date.now()) {
    return Number.isFinite(radiusKm) && radiusKm > 0 && freshPresence(presence, now) && !!driverCategoryRide(ride, presence.vehicle_type) &&
        String(presence.userId) !== String(ride.User_ID_Fk) &&
        validCoordinates(ride.Pickup_Lat, ride.Pickup_Lng) &&
        distanceKm(presence.lat, presence.lng, ride.Pickup_Lat, ride.Pickup_Lng) <= radiusKm;
}

async function getDriverPresence(io, driverId, userId) {
    const sockets = await io.in(`user:${userId}`).fetchSockets();
    return sockets.map(socket => socket.data?.driverPresence)
        .filter(p => freshPresence(p) && String(p.driverId) === String(driverId) && String(p.userId) === String(userId))
        .sort((a, b) => b.updatedAt - a.updatedAt)[0] || null;
}

async function getEligibleDriverIds(conn, ids, vehicleType) {
    const signature = createHash('sha256').update(JSON.stringify([category(vehicleType), [...ids].map(String).sort()])).digest('hex');
    return cache.remember(`eligibility:${signature}`, 5, async () => {
        const types = eligibleDriverCategories(vehicleType);
        const categoryFilter = types.length === 1 ? '= ?' : `IN (${types.map(() => '?').join(',')})`;
        const [drivers] = await conn.query(
            `SELECT d.id FROM drivers d
         WHERE d.id IN (${ids.map(() => '?').join(',')})
           AND LOWER(TRIM(d.status)) = 'active'
           AND LOWER(TRIM(d.vehicle_type)) ${categoryFilter} AND d.Is_Available = 1
           AND NOT EXISTS (SELECT 1 FROM ride_history active
               WHERE active.Driver_ID_Fk = d.id AND active.Ride_Status IN ('Accepted','Arrived','Started','Ongoing'))`,
            [...ids, ...types]
        );
        return drivers.map(d => String(d.id));
    });
}

async function nearbyDriverLocations(io, conn, lat, lng, radiusKm, vehicleType) {
    const locations = [];
    for (const type of eligibleDriverCategories(vehicleType)) {
        let points = await cache.nearby(lat, lng, radiusKm, type);
        if (points === null) {
            const sockets = await io.in(`vehicle:${type}`).fetchSockets();
            points = sockets.map(s => ({ ...s.data?.driverPresence, sessionId: s.id }));
        }
        locations.push(...points);
    }
    const candidates = locations.filter(p => freshPresence(p) && driverRideCategories(p.vehicle_type).includes(category(vehicleType)) &&
        distanceKm(lat, lng, p.lat, p.lng) <= radiusKm);
    if (!candidates.length) return [];
    const eligible = new Set(await getEligibleDriverIds(conn, [...new Set(candidates.map(p => p.driverId))], vehicleType));
    const unique = new Map();
    for (const p of candidates) {
        if (eligible.has(String(p.driverId)) && (!unique.has(String(p.driverId)) || unique.get(String(p.driverId)).updatedAt < p.updatedAt)) unique.set(String(p.driverId), p);
    }
    return [...unique.values()].sort((a, b) => distanceKm(lat, lng, a.lat, a.lng) - distanceKm(lat, lng, b.lat, b.lng)).slice(0, 30);
}

async function clearDriverPresence(io, driverId, userId) {
    const sockets = await io.in(`user:${userId}`).fetchSockets();
    for (const socket of sockets) {
        const presence = socket.data?.driverPresence;
        if (String(presence?.driverId) !== String(driverId)) continue;
        socket.data.driverPresence = null;
        await cache.removePresence(socket.id, presence.vehicle_type);
    }
}

// Connection presence is authoritative; DB flags alone cannot prove a live driver.
// fetchSockets also works with a shared Socket.IO adapter when added later.
async function dispatchRide(io, conn, ride, event, payload, config, delivered = null, socketCache = null) {
    if (ride.Ride_Status !== 'Requested' || ride.Driver_ID_Fk != null) return 0;
    const search = getSearchState(ride, config || await getSearchConfig(conn));
    const sources = socketCache || new Map();
    let count = 0;
    for (const selected of rideCategories(ride)) {
        const offeredRide = categoryRide(ride, selected.vehicle_type);
        const socketsById = new Map();
        for (const type of eligibleDriverCategories(selected.vehicle_type)) {
            let entries = sources.get(type);
            if (!entries) {
                entries = await io.in(`vehicle:${type}`).fetchSockets();
                sources.set(type, entries);
            }
            for (const socket of entries) socketsById.set(socket.id, socket);
        }
        const candidates = [...socketsById.values()].filter(s => matchesRide(s.data?.driverPresence, offeredRide, search.radius_km) &&
            category(driverCategoryRide(ride, s.data.driverPresence.vehicle_type)?.Vehicle_Type) === selected.vehicle_type);
        if (!candidates.length) continue;
        const ids = [...new Set(candidates.map(s => s.data.driverPresence.driverId))];
        const eligible = new Set(await getEligibleDriverIds(conn, ids, selected.vehicle_type));
        if (event === 'new_ride_request' || event === 'fare_updated') {
            const pushTargets = candidates.filter(s => eligible.has(String(s.data.driverPresence.driverId)) &&
                matchesRide(s.data.driverPresence, offeredRide, search.radius_km));
            await notifyRideRequests(conn, offeredRide, pushTargets.map(s => s.data.driverPresence.driverId));
        }
        const deliveryKey = socket => `${socket.id}:${selected.vehicle_type}:${selected.fare}:${selected.customer_payable}`;
        const targets = candidates.filter(s => eligible.has(String(s.data.driverPresence.driverId)) &&
            matchesRide(s.data.driverPresence, offeredRide, search.radius_km) && !delivered?.has(deliveryKey(s)));
        if (targets.length) {
            io.to(targets.map(s => s.id)).emit(event, {...payload, new_fare: event === 'fare_updated' ? selected.fare : undefined, ride: offeredRide});
            for (const socket of targets) delivered?.add(deliveryKey(socket));
            count += targets.length;
        }
    }
    return count;
}

module.exports = { getSearchConfig, getSearchState, getSearchDurationSeconds, SEARCH_STAGE_SECONDS, SEARCH_STEP_KM, SEARCH_DURATION_SECONDS, SEARCH_SELECTION_GRACE_SECONDS, getDispatchRadiusKm, presenceTtlMs, category, validCoordinates, distanceKm, freshPresence, matchesRide, getDriverPresence, dispatchRide, nearbyDriverLocations, clearDriverPresence };
