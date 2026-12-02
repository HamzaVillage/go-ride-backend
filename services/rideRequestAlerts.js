// Push delivery must accompany socket dispatch: suspended apps cannot play JS audio.
// Keep claims independent of socket IDs so reconnects and search-worker ticks
// cannot ring the same driver's phone repeatedly for the same ride.
function createRideRequestAlerts({sendPush, now = Date.now} = {}) {
    const claims = new Map();
    const sender = sendPush || ((...args) => require('./pushNotificationService').sendPushToDevice(...args));
    return async function notifyRideRequests(conn, ride, driverIds) {
        const rideId = ride.Ride_ID_Pk;
        if (!rideId || !driverIds.length) return;
        const time = now();
        for (const [key, until] of claims) if (until <= time) claims.delete(key);
        const targets = [...new Set(driverIds.map(String))].filter(id => !claims.has(`${rideId}:${id}`));
        if (!targets.length) return;
        while (claims.size + targets.length > 10000 && claims.size) claims.delete(claims.keys().next().value);
        const keyFor = id => `${rideId}:${id}`;
        // Claim before the database await, including concurrent initial/worker dispatch.
        targets.forEach(id => claims.set(keyFor(id), time + 30000));
        try {
            const [drivers] = await conn.query(`SELECT id, fcm_token FROM drivers WHERE id IN (${targets.map(() => '?').join(',')})`, targets);
            for (const driver of drivers) {
                if (!targets.includes(String(driver.id)) || !driver.fcm_token) continue;
                claims.set(keyFor(driver.id), time + 30 * 60 * 1000);
                const fare = Number(ride.Fare);
                const body = Number.isFinite(fare) && fare > 0 ? `A nearby ride is available · PKR ${fare.toFixed(0)}. Open GoRide to respond.` : 'A nearby ride is available. Open GoRide to respond.';
                // Sending uses no database connection and must not delay ride dispatch.
                Promise.resolve().then(() => sender(driver.fcm_token, 'New ride request', body, {
                    event: 'new_ride_request', ride_id: String(rideId),
                })).then(sent => {
                    if (sent === false) claims.delete(keyFor(driver.id));
                }).catch(() => { claims.delete(keyFor(driver.id)); });
            }
        } catch (error) {
            targets.forEach(id => claims.delete(keyFor(id)));
            console.warn('Ride request push lookup failed:', error.message);
        }
    };
}
module.exports = {createRideRequestAlerts, notifyRideRequests: createRideRequestAlerts()};
