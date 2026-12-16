function registerRideCallRealtime(socket, service, devices) {
    let windowStart = Date.now(), requests = 0, inFlight = 0;
    for (const kind of ['config', 'create', 'offer', 'ringing', 'accept', 'ice', 'connected', 'heartbeat', 'end', 'resume', 'register_device', 'unregister_device']) {
        socket.on(`ride_call:${kind}`, async (data, reply) => {
            const ack = typeof reply === 'function' ? reply : () => {};
            if (Date.now() - windowStart >= 10000) {windowStart = Date.now(); requests = 0;}
            if (++requests > 160 || inFlight >= 32) return ack({success: false, code: 'CALL_RATE_LIMIT', message: 'Too many calling requests. Please try again.'});
            inFlight++;
            try {
                const result = kind === 'register_device' ? await devices.register(socket.user, data)
                    : kind === 'unregister_device' ? await devices.unregister(socket.user, data)
                    : kind === 'config' ? await service.configuration(socket.user)
                    : kind === 'create' ? await service.create(socket.user, socket.id, data)
                    : await service.signal(kind, socket.user, socket.id, data);
                ack({success: true, ...result});
                // A create can complete after its initiating device disconnected.
                if (!socket.connected && kind === 'create') await service.disconnect(socket.id);
            } catch (err) {
                ack({success: false, code: err.status ? err.code : 'CALL_ERROR', message: err.status ? err.message : 'Calling is temporarily unavailable.'});
            } finally {inFlight--;}
        });
    }
    socket.on('disconnect', () => service.disconnect(socket.id).catch(err => {
        // Background worker also expires abandoned calls if this cleanup fails.
        if (err.code !== 'ER_NO_SUCH_TABLE') console.error('Call disconnect cleanup failed:', err.code || 'CALL_ERROR');
    }));
}
module.exports = {registerRideCallRealtime};
