const {randomUUID, createHmac} = require('node:crypto');
const {planCallCharges, ACTIVE_RIDES} = require('./callAccounting');
const isCallingEnabled = () => process.env.RIDE_CALL_ENABLED === 'true';
const error = (code, message, status = 400) => Object.assign(new Error(message), {code, status});
const validId = value => /^[1-9]\d*$/.test(String(value || ''));
const callFields = ['ride_id', 'caller_user_id', 'callee_user_id', 'client_request_id', 'caller_socket_id', 'callee_socket_id', 'state', 'created_at_ms', 'expires_at_ms', 'caller_connected_ms', 'callee_connected_ms', 'connected_at_ms', 'accounted_at_ms', 'caller_seen_ms', 'callee_seen_ms', 'billed_ms', 'ended_at_ms', 'end_reason', 'offer_sdp', 'caller_ice'];

function callingIceServers(userId) {
    const urls = (process.env.RIDE_CALL_TURN_URLS || '').split(',').map(url => url.trim()).filter(Boolean);
    if (!urls.length || urls.some(url => !/^turns?:\S+$/.test(url)) || !process.env.RIDE_CALL_TURN_SECRET) return [];
    const username = `${Math.floor(Date.now() / 1000) + 3600}:${userId}`;
    const credential = createHmac('sha1', process.env.RIDE_CALL_TURN_SECRET).update(username).digest('base64');
    return [{urls, username, credential}];
}

function createRideCallService(pool, {enabled = isCallingEnabled, iceServers = callingIceServers, publish = () => {}} = {}) {
    const active = () => typeof enabled === 'function' ? enabled() : enabled;
    function ended(call, reason, at, events) {
        if (call.state === 'ended') return;
        call.state = 'ended'; call.end_reason = reason; call.ended_at_ms = at;
        call.offer_sdp = null; call.caller_ice = null;
        events.push({rooms: [`user:${call.caller_user_id}`, `user:${call.callee_user_id}`], event: 'ride_call:ended', data: {call_id: call.id, reason}});
    }
    async function run(action, requireEnabled = true) {
        if (requireEnabled && !active()) throw error('CALL_DISABLED', 'Calling is not available yet.', 503);
        const conn = await pool.getConnection();
        const events = [];
        let open = false, usable = true, result;
        try {
            await conn.beginTransaction(); open = true;
            // Every balance mutation, busy check and call transition uses this
            // same singleton lock, including workers in other Node processes.
            const [balances] = await conn.query('SELECT remaining_ms FROM app_call_balance WHERE id = 1 FOR UPDATE');
            if (!balances[0]) throw error('CALL_NOT_CONFIGURED', 'Calling balance is not configured.', 503);
            const [clock] = await conn.query('SELECT CAST(UNIX_TIMESTAMP(CURRENT_TIMESTAMP(3)) * 1000 AS UNSIGNED) AS now_ms');
            const now = Number(clock[0].now_ms);
            const [calls] = await conn.query("SELECT * FROM ride_calls WHERE state <> 'ended' FOR UPDATE");
            const rideIds = [...new Set(calls.map(call => call.ride_id))];
            const rides = rideIds.length ? (await conn.query('SELECT Ride_ID_Pk, Ride_Status FROM ride_history WHERE Ride_ID_Pk IN (?)', [rideIds]))[0] : [];
            calls.forEach(call => {call.ride_status = rides.find(ride => String(ride.Ride_ID_Pk) === String(call.ride_id))?.Ride_Status;});
            const plan = planCallCharges(calls, Number(balances[0].remaining_ms), now, !!active());
            for (const entry of plan.entries) {
                const call = entry.call;
                call.billed_ms = Number(call.billed_ms) + entry.debit;
                if (call.state === 'connected') call.accounted_at_ms = entry.until;
                if (entry.reason) ended(call, entry.reason, entry.until, events);
            }
            const context = {conn, calls, now, events, remaining: plan.remaining};
            result = await action(context);
            for (const call of calls) {
                if (call.isNew) {
                    await conn.query(`INSERT INTO ride_calls (id, ${callFields.join(', ')}) VALUES (${Array(callFields.length + 1).fill('?').join(', ')})`, [call.id, ...callFields.map(field => call[field] ?? null)]);
                } else {
                    await conn.query(`UPDATE ride_calls SET ${callFields.map(field => `${field} = ?`).join(', ')} WHERE id = ?`, [...callFields.map(field => call[field] ?? null), call.id]);
                }
                if (Number(call.billed_ms) > 0) await conn.query('INSERT INTO ride_call_usage (call_id, deducted_ms) VALUES (?, ?) ON DUPLICATE KEY UPDATE deducted_ms = VALUES(deducted_ms)', [call.id, call.billed_ms]);
            }
            await conn.query('UPDATE app_call_balance SET remaining_ms = ? WHERE id = 1', [plan.remaining]);
            await conn.commit(); open = false;
        } finally {
            try { if (open) await conn.rollback(); }
            catch {usable = false; conn.destroy();}
            finally {if (usable) conn.release();}
        }
        // Never publish a state transition that subsequently rolls back.
        for (const notification of events) {
            try {publish(notification);} catch (err) {console.error('Calling realtime delivery failed:', err.code || 'SOCKET_ERROR');}
        }
        return result;
    }
    async function owned(ctx, id, user, socketId) {
        if (typeof id !== 'string' || !/^[a-f0-9-]{36}$/.test(id)) throw error('INVALID_CALL', 'Invalid call.');
        let call = ctx.calls.find(item => item.id === id);
        if (!call) call = (await ctx.conn.query('SELECT * FROM ride_calls WHERE id = ?', [id]))[0][0];
        if (!call) throw error('CALL_NOT_FOUND', 'Call not found.', 404);
        const caller = String(call.caller_user_id) === String(user.userId);
        const callee = String(call.callee_user_id) === String(user.userId);
        if (!caller && !callee) throw error('CALL_FORBIDDEN', 'Only the call participants can access this call.', 403);
        const binding = caller ? call.caller_socket_id : call.callee_socket_id;
        if (binding && binding !== socketId) throw error('CALL_OTHER_DEVICE', 'This call is active on another device.', 409);
        return {call, side: caller ? 'caller' : 'callee'};
    }
    const emit = (ctx, rooms, event, data) => ctx.events.push({rooms: Array.isArray(rooms) ? rooms : [rooms], event: `ride_call:${event}`, data});
    function checkLive(call) {
        if (call.state === 'ended') throw error('CALL_ENDED', 'Call has ended.', 410);
    }
    function description(data, type) {
        if (data?.description?.type !== type || typeof data.description.sdp !== 'string' || !data.description.sdp || data.description.sdp.length > 65536) throw error('INVALID_DESCRIPTION', 'Invalid call description.');
        return {type, sdp: data.description.sdp};
    }
    async function configuration(user) {
        const servers = iceServers(user.userId);
        return {enabled: !!active() && servers.length > 0, ice_servers: active() ? servers : [], balance_scope: 'app'};
    }
    async function create(user, socketId, data) {
        if (!validId(user.userId) || !validId(data?.ride_id) || !/^[a-zA-Z0-9_-]{8,64}$/.test(data?.client_request_id || '')) throw error('INVALID_CALL', 'Invalid ride call.');
        return run(async ctx => {
            const [rides] = await ctx.conn.query('SELECT r.Ride_ID_Pk, r.User_ID_Fk AS customer_id, d.User_ID_FK AS driver_user_id, r.Ride_Status FROM ride_history r LEFT JOIN drivers d ON d.id = r.Driver_ID_Fk WHERE r.Ride_ID_Pk = ? FOR UPDATE', [data.ride_id]);
            const ride = rides[0];
            if (!ride || !ACTIVE_RIDES.has(ride.Ride_Status) || !validId(ride.driver_user_id)) throw error('RIDE_NOT_ACTIVE', 'Calling is available only during an accepted, active ride.', 410);
            const isCustomer = String(user.userId) === String(ride.customer_id);
            if (!isCustomer && String(user.userId) !== String(ride.driver_user_id)) throw error('CALL_FORBIDDEN', 'Only this ride’s rider and assigned driver can call.', 403);
            const [previous] = await ctx.conn.query('SELECT * FROM ride_calls WHERE caller_user_id = ? AND client_request_id = ?', [user.userId, data.client_request_id]);
            if (previous[0]) {
                const existing = ctx.calls.find(call => call.id === previous[0].id) || previous[0];
                if (String(existing.ride_id) !== String(data.ride_id) || existing.caller_socket_id !== socketId || existing.state === 'ended') throw error('CALL_REQUEST_USED', 'This call request has already been used.', 409);
                return {call_id: previous[0].id, peer_name: isCustomer ? 'Driver' : 'Rider'};
            }
            if (ctx.remaining <= 0) throw error('BALANCE_EMPTY', 'Calling minutes have run out.', 409);
            const peer = isCustomer ? ride.driver_user_id : ride.customer_id;
            if (String(peer) === String(user.userId)) throw error('INVALID_CALL', 'You cannot call yourself.');
            if (ctx.calls.some(call => call.state !== 'ended' && [call.caller_user_id, call.callee_user_id].some(id => [String(user.userId), String(peer)].includes(String(id))))) throw error('CALL_BUSY', 'A participant is already on another call.', 409);
            const call = {id: randomUUID(), ride_id: Number(data.ride_id), caller_user_id: Number(user.userId), callee_user_id: Number(peer), client_request_id: data.client_request_id, caller_socket_id: socketId, state: 'created', created_at_ms: ctx.now, expires_at_ms: ctx.now + 45000, billed_ms: 0, isNew: true};
            ctx.calls.push(call);
            return {call_id: call.id, peer_name: isCustomer ? 'Driver' : 'Rider'};
        });
    }
    async function signal(kind, user, socketId, data = {}) {
        return run(async ctx => {
            const {call, side} = await owned(ctx, data.call_id, user, socketId);
            if (kind === 'end') {
                const reasons = new Set(['hangup', 'cancelled', 'rejected', 'busy', 'failed', 'no_answer', 'connection_failed', 'connection_lost', 'session_ended', 'backgrounded', 'ride_ended']);
                ended(call, reasons.has(data.reason) ? data.reason : 'hangup', ctx.now, ctx.events);
                return {call_id: call.id, billed_ms: Number(call.billed_ms)};
            }
            checkLive(call);
            const call_id = call.id;
            if (kind === 'resume') {
                if (side !== 'callee' || call.state !== 'ringing' || !call.offer_sdp) throw error('CALL_STATE', 'Call is no longer ringing.', 410);
                return {call_id, ride_id: String(call.ride_id), recipient_user_id: String(call.callee_user_id), peer_name: 'Ride contact', description: {type: 'offer', sdp: call.offer_sdp}, candidates: typeof call.caller_ice === 'string' ? JSON.parse(call.caller_ice) : (call.caller_ice || []), expires_at_ms: Number(call.expires_at_ms)};
            } else if (kind === 'offer') {
                if (side !== 'caller' || call.state !== 'created') throw error('CALL_STATE', 'Call cannot ring in this state.', 409);
                const offer = description(data, 'offer'); call.state = 'ringing'; call.offer_sdp = offer.sdp; call.caller_ice = '[]';
                emit(ctx, `user:${call.callee_user_id}`, 'incoming', {call_id, ride_id: String(call.ride_id), recipient_user_id: String(call.callee_user_id), peer_name: 'Ride contact', description: offer, expires_at_ms: Number(call.expires_at_ms)});
            } else if (kind === 'ringing') {
                if (side !== 'callee' || call.state !== 'ringing') throw error('CALL_STATE', 'Call is no longer ringing.', 409);
                emit(ctx, call.caller_socket_id, 'ringing', {call_id});
            } else if (kind === 'accept') {
                if (side !== 'callee' || call.state !== 'ringing') throw error('CALL_STATE', 'Call has already been answered or ended.', 409);
                const answer = description(data, 'answer');
                call.callee_socket_id = socketId; call.state = 'connecting'; call.expires_at_ms = ctx.now + 25000;
                call.caller_seen_ms = ctx.now; call.callee_seen_ms = ctx.now;
                emit(ctx, call.caller_socket_id, 'accepted', {call_id, description: answer});
                ctx.events.push({rooms: [`user:${call.callee_user_id}`], except: socketId,
                    exclude_device_id: typeof data.device_id === 'string' && /^[a-zA-Z0-9_-]{16,64}$/.test(data.device_id) ? data.device_id : null,
                    event: 'ride_call:ended', data: {call_id, reason: 'answered_elsewhere'}});
            } else if (kind === 'ice') {
                if (side === 'callee' && !call.callee_socket_id) throw error('CALL_STATE', 'Accept the call before sending audio candidates.', 409);
                const candidate = data.candidate;
                if (!candidate || typeof candidate.candidate !== 'string' || candidate.candidate.length > 4096 || (candidate.sdpMid != null && (typeof candidate.sdpMid !== 'string' || candidate.sdpMid.length > 64)) || (candidate.sdpMLineIndex != null && (!Number.isInteger(candidate.sdpMLineIndex) || candidate.sdpMLineIndex < 0 || candidate.sdpMLineIndex > 64))) throw error('INVALID_ICE', 'Invalid audio candidate.');
                const safeCandidate = {candidate: candidate.candidate, sdpMid: candidate.sdpMid ?? null, sdpMLineIndex: candidate.sdpMLineIndex ?? null};
                if (side === 'caller' && call.state === 'ringing') {
                    const candidates = typeof call.caller_ice === 'string' ? JSON.parse(call.caller_ice) : (call.caller_ice || []);
                    if (candidates.length >= 128) throw error('ICE_LIMIT', 'Too many audio candidates.');
                    candidates.push(safeCandidate); call.caller_ice = JSON.stringify(candidates);
                }
                emit(ctx, side === 'caller' ? (call.callee_socket_id || `user:${call.callee_user_id}`) : call.caller_socket_id, 'ice', {call_id, candidate: safeCandidate});
            } else if (kind === 'connected' || kind === 'heartbeat') {
                if (!['connecting', 'connected'].includes(call.state)) throw error('CALL_STATE', 'Call has not been accepted.', 409);
                call[`${side}_seen_ms`] = ctx.now;
                if (kind === 'connected') {
                    call[`${side}_connected_ms`] ??= ctx.now;
                    if (call.caller_connected_ms != null && call.callee_connected_ms != null && call.connected_at_ms == null) {
                        call.state = 'connected'; call.connected_at_ms = ctx.now; call.accounted_at_ms = ctx.now;
                    }
                }
            } else throw error('INVALID_CALL_EVENT', 'Invalid call event.');
            return {call_id, state: call.state};
        });
    }
    async function disconnect(socketId) {
        return run(ctx => {
            for (const call of ctx.calls) if (call.caller_socket_id === socketId || call.callee_socket_id === socketId) ended(call, 'connection_lost', ctx.now, ctx.events);
        }, false);
    }
    const tick = () => run(() => {}, false);
    return {configuration, create, signal, disconnect, tick};
}
function startCallingCleanup(service, {onError = err => console.error('Calling cleanup failed:', err.code || 'CALL_ERROR')} = {}) {
    let timer, stopped = false;
    async function run() {
        try {await service.tick();}
        catch (err) {if (isCallingEnabled() || err.code !== 'ER_NO_SUCH_TABLE') onError(err);}
        finally {if (!stopped) {timer = setTimeout(run, 1000); timer.unref();}}
    }
    timer = setTimeout(run, 0); timer.unref();
    return () => {stopped = true; clearTimeout(timer);};
}
module.exports = {createRideCallService, startCallingCleanup, isCallingEnabled, callingIceServers};
