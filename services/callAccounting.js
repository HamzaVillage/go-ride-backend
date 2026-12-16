const ACTIVE_RIDES = new Set(['Accepted', 'Arrived', 'Started']);
const HEARTBEAT_TTL_MS = 25000;

// Calculate all concurrent calls together against ONE locked global balance.
// On exhaustion distribute the last milliseconds proportionally, preserving the
// exact total (integer arithmetic) instead of charging two callers the same funds.
function planCallCharges(calls, balance, now, enabled = true) {
    if (!Number.isSafeInteger(balance) || balance < 0 || !Number.isSafeInteger(now)) throw new Error('Invalid calling balance/time');
    const entries = calls.map(call => {
        let until = now;
        let reason = null;
        if (call.state !== 'connected') {
            until = Math.min(now, Number(call.expires_at_ms));
            if (now >= Number(call.expires_at_ms)) reason = call.state === 'connecting' ? 'connection_failed' : 'no_answer';
        } else {
            const deadline = Math.min(Number(call.caller_seen_ms), Number(call.callee_seen_ms)) + HEARTBEAT_TTL_MS;
            until = Math.min(now, deadline);
            if (now >= deadline) reason = 'connection_lost';
        }
        if (!ACTIVE_RIDES.has(call.ride_status)) reason = 'ride_ended';
        if (!enabled) reason = 'service_disabled';
        // An NTP adjustment must not move the accounting cursor backwards and
        // charge an already-settled interval again on the following tick.
        if (call.state === 'connected') until = Math.max(until, Number(call.accounted_at_ms));
        const due = call.state === 'connected' ? Math.max(0, until - Number(call.accounted_at_ms)) : 0;
        return {call, until, reason, due, debit: due};
    });
    const total = entries.reduce((sum, entry) => sum + entry.due, 0);
    if (!Number.isSafeInteger(total)) throw new Error('Calling usage is too large');
    if (total > balance) {
        let assigned = 0;
        for (const entry of entries) {
            entry.debit = Number(BigInt(entry.due) * BigInt(balance) / BigInt(total));
            assigned += entry.debit;
        }
        for (const entry of entries) {
            if (assigned >= balance) break;
            if (entry.debit < entry.due) { entry.debit++; assigned++; }
        }
    }
    const debit = Math.min(total, balance);
    if (balance - debit === 0) for (const entry of entries) entry.reason = 'balance_exhausted';
    return {entries, debit, remaining: balance - debit};
}
module.exports = {planCallCharges, ACTIVE_RIDES, HEARTBEAT_TTL_MS};
