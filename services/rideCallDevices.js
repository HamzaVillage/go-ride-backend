const validDevice = id => typeof id === 'string' && /^[a-zA-Z0-9_-]{16,64}$/.test(id);
const fail = () => Object.assign(new Error('Invalid calling device registration.'), {status: 400, code: 'INVALID_CALL_DEVICE'});
function createCallDeviceService(pool) {
    return {
        async register(user, data = {}) {
            if (!/^[1-9]\d*$/.test(String(user.userId)) || !validDevice(data.device_id) || !['ios', 'android'].includes(data.platform)) throw fail();
            if (data.fcm_token != null && (typeof data.fcm_token !== 'string' || data.fcm_token.length > 4096 || /\s/.test(data.fcm_token))) throw fail();
            if (data.voip_token != null && (typeof data.voip_token !== 'string' || !/^[a-fA-F0-9]{64,256}$/.test(data.voip_token))) throw fail();
            if (!data.fcm_token && !data.voip_token) throw fail();
            await pool.query(`INSERT INTO ride_call_devices (device_id, user_id, platform, fcm_token, voip_token, apns_sandbox)
                VALUES (?, ?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE user_id = VALUES(user_id), platform = VALUES(platform),
                fcm_token = VALUES(fcm_token), voip_token = VALUES(voip_token), apns_sandbox = VALUES(apns_sandbox), updated_at = CURRENT_TIMESTAMP`,
            [data.device_id, user.userId, data.platform, data.fcm_token || null, data.voip_token || null, data.apns_sandbox === true ? 1 : 0]);
            return {};
        },
        async unregister(user, data = {}) {
            if (!validDevice(data.device_id)) throw fail();
            await pool.query('DELETE FROM ride_call_devices WHERE device_id = ? AND user_id = ?', [data.device_id, user.userId]);
            return {};
        },
    };
}
module.exports = {createCallDeviceService};
