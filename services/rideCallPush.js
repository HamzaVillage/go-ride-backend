const fs = require('node:fs');
const http2 = require('node:http2');
const {sign} = require('node:crypto');

// APNs VoIP pushes use PushKit tokens, never ordinary FCM/iOS notification tokens.
// ES256 auth keys remain on disk on the server; no key material enters the app.
function createVoipSender({env = process.env, readFile = fs.readFileSync, connect = http2.connect, now = Date.now} = {}) {
    let auth;
    return async function send(token, sandbox, payload) {
        if (!env.CALL_APNS_KEY_PATH || !env.CALL_APNS_KEY_ID || !env.CALL_APNS_TEAM_ID || !env.CALL_APNS_BUNDLE_ID) return {skipped: 'APNS_NOT_CONFIGURED'};
        const issued = Math.floor(now() / 1000);
        if (!auth || issued - auth.issued >= 3000) {
            const header = Buffer.from(JSON.stringify({alg: 'ES256', kid: env.CALL_APNS_KEY_ID})).toString('base64url');
            const claims = Buffer.from(JSON.stringify({iss: env.CALL_APNS_TEAM_ID, iat: issued})).toString('base64url');
            const unsigned = `${header}.${claims}`;
            const signature = sign('sha256', Buffer.from(unsigned), {key: readFile(env.CALL_APNS_KEY_PATH), dsaEncoding: 'ieee-p1363'}).toString('base64url');
            auth = {issued, token: `${unsigned}.${signature}`};
        }
        return new Promise((resolve, reject) => {
            const session = connect(`https://${sandbox ? 'api.sandbox.push.apple.com' : 'api.push.apple.com'}`);
            let finished = false;
            const complete = (error, result) => {
                if (finished) return; finished = true; clearTimeout(timer); session.destroy();
                if (error) reject(error); else resolve(result);
            };
            const timer = setTimeout(() => complete(new Error('VoIP push timed out')), 5000);
            session.on('error', error => complete(error));
            const request = session.request({':method': 'POST', ':path': `/3/device/${token}`, authorization: `bearer ${auth.token}`,
                'apns-topic': `${env.CALL_APNS_BUNDLE_ID}.voip`, 'apns-push-type': 'voip', 'apns-priority': '10',
                'apns-expiration': String(Math.floor(payload.expires_at_ms / 1000)), 'apns-collapse-id': payload.uuid});
            let status, responseBody = '';
            request.on('response', headers => {status = Number(headers[':status']);});
            request.on('data', chunk => {if (responseBody.length < 8192) responseBody += chunk.toString();});
            request.on('error', error => complete(error));
            request.on('end', () => {
                let reason;
                try {reason = JSON.parse(responseBody || '{}').reason;} catch (_) { /* HTTP status is still usable. */ }
                complete(null, {status, reason});
            });
            request.end(JSON.stringify({aps: {'content-available': 1}, ...payload}));
        });
    };
}
function createRideCallPush(pool, {firebase, sendVoip = createVoipSender(), log = console} = {}) {
    return async function push(notification) {
        if (!['ride_call:incoming', 'ride_call:ended'].includes(notification.event)) return;
        const incoming = notification.event === 'ride_call:incoming';
        const userIds = notification.rooms.filter(room => /^user:[1-9]\d*$/.test(room)).map(room => room.slice(5));
        if (!userIds.length) return;
        const [devices] = await pool.query('SELECT * FROM ride_call_devices WHERE user_id IN (?)', [userIds]);
        const data = notification.data;
        await Promise.allSettled(devices.filter(device => device.device_id !== notification.exclude_device_id).map(async device => {
            const payload = {event: incoming ? 'ride_call_incoming' : 'ride_call_ended', uuid: data.call_id, call_id: data.call_id, ride_id: data.ride_id || '',
                peer_name: data.peer_name || 'GoRide call', recipient_user_id: String(device.user_id), expires_at_ms: Number(data.expires_at_ms || Date.now()), reason: data.reason || ''};
            try {
                if (device.platform === 'ios') {
                    // VoIP pushes are ONLY for incoming calls. A normal background
                    // push is used for cancellation; socket/expiry is the fallback.
                    if (incoming && device.voip_token) {
                        const result = await sendVoip(device.voip_token, !!device.apns_sandbox, payload);
                        if (result.status === 410 || (result.status === 400 && result.reason === 'BadDeviceToken')) await pool.query('DELETE FROM ride_call_devices WHERE device_id = ? AND voip_token = ?', [device.device_id, device.voip_token]);
                    } else if (!incoming && device.fcm_token) {
                        const admin = firebase();
                        if (admin) await admin.messaging().send({token: device.fcm_token, data: Object.fromEntries(Object.entries(payload).map(([key, value]) => [key, String(value)])), apns: {headers: {'apns-push-type': 'background', 'apns-priority': '5', 'apns-expiration': '0'}, payload: {aps: {contentAvailable: true}}}});
                    }
                } else if (device.fcm_token) {
                    const admin = firebase();
                    if (admin) await admin.messaging().send({token: device.fcm_token, data: Object.fromEntries(Object.entries(payload).map(([key, value]) => [key, String(value)])), android: {priority: 'high', ttl: incoming ? Math.max(0, Math.min(45000, payload.expires_at_ms - Date.now())) : 0}});
                }
            } catch (error) {
                if (['messaging/registration-token-not-registered', 'messaging/invalid-registration-token'].includes(error.code)) await pool.query('DELETE FROM ride_call_devices WHERE device_id = ? AND fcm_token = ?', [device.device_id, device.fcm_token]);
                log.warn('Call push delivery failed:', error.code || 'PUSH_ERROR');
            }
        }));
    };
}
module.exports = {createRideCallPush, createVoipSender};
