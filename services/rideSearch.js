const { getSearchConfig, getSearchState, dispatchRide, SEARCH_DURATION_SECONDS, SEARCH_SELECTION_GRACE_SECONDS } = require('./driverDispatch');
const { rideCategories, searchFamily } = require('./rideCategoryModel');

// Age comes from MySQL CreatedAt/NOW(), so search deadlines survive server restarts
// and do not depend on the rider keeping their app open.
async function tickSearches(conn, io, state) {
    const config = await getSearchConfig(conn);
    const [rides] = await conn.query(
        `SELECT r.*, r.User_ID_FK AS User_ID_Fk, u.User_Name AS rider_name, TIMESTAMPDIFF(SECOND, r.CreatedAt, NOW()) AS Search_Age_Seconds
         FROM ride_history r LEFT JOIN users u ON u.User_ID_Pk = r.User_ID_Fk
         WHERE r.Ride_Status = 'Requested' AND r.Driver_ID_Fk IS NULL AND r.Ride_ID_Pk > ?
         ORDER BY r.Ride_ID_Pk LIMIT 100`, [state.cursor]
    );
    state.cursor = rides.length === 100 ? rides[rides.length - 1].Ride_ID_Pk : 0;
    const now = Date.now();
    for (const [id, previous] of state.stages) if (now - previous.seenAt > 600000) state.stages.delete(id);
    const socketsByCategory = new Map();
    for (const ride of rides) {
        try {
            const selected = rideCategories(ride);
            const isCarSearch = searchFamily(ride.Vehicle_Type) === 'car';
            const hasAlternativeFamily = selected.some(item => searchFamily(item.vehicle_type) !== 'car');
            const nextPrompt = Number(ride.Search_Next_Prompt_Seconds || SEARCH_DURATION_SECONDS);
            const selectionDeadline = nextPrompt + SEARCH_SELECTION_GRACE_SECONDS;
            if (isCarSearch && !hasAlternativeFamily && Number(ride.Search_Age_Seconds) >= selectionDeadline) {
                const [result] = await conn.query(
                    "UPDATE ride_history SET Ride_Status='Cancelled',Cancelled_By='System',Cancellation_Reason='SEARCH_SELECTION_TIMEOUT' WHERE Ride_ID_Pk=? AND Ride_Status='Requested' AND Driver_ID_Fk IS NULL",
                    [ride.Ride_ID_Pk]
                );
                if (result.affectedRows) {
                    io.to(`user:${ride.User_ID_Fk}`).emit('ride_search_exhausted', { ride_id: ride.Ride_ID_Pk, reason: 'SEARCH_SELECTION_TIMEOUT' });
                    state.stages.delete(ride.Ride_ID_Pk);
                }
                continue;
            }
            const search = getSearchState(ride, config);
            const previous = state.stages.get(ride.Ride_ID_Pk);
            const delivered = previous?.delivered || new Set();
            // Check fresh presence on every batch, while notifying each driver
            // once per confirmed category/fare. Newly online drivers are included.
            await dispatchRide(io, conn, ride, 'new_ride_request', { ride_id: ride.Ride_ID_Pk, ride }, config, delivered, socketsByCategory);
            state.stages.set(ride.Ride_ID_Pk, { radius: search.radius_km, seenAt: now, delivered });
        } catch (err) {
            console.error('Ride search tick failed:', ride.Ride_ID_Pk, err.message);
        }
    }
}

function startRideSearchWorker(pool, io) {
    const state = { cursor: 0, stages: new Map() };
    let stopped = false;
    let timer;
    async function run() {
        let conn;
        try {
            conn = await pool.getConnection();
            await tickSearches(conn, io, state);
        } catch (err) {
            console.error('Ride search worker failed:', err.message);
        } finally {
            if (conn) conn.release();
            if (!stopped) {
                // Yield between bounded batches, without adding two seconds per page.
                timer = setTimeout(run, state.cursor ? 0 : 2000);
                timer.unref();
            }
        }
    }
    timer = setTimeout(run, 0);
    timer.unref();
    return () => { stopped = true; clearTimeout(timer); };
}

module.exports = { tickSearches, startRideSearchWorker };
