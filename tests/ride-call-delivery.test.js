const test = require('node:test');
const assert = require('node:assert/strict');
const {createCallDeviceService} = require('../services/rideCallDevices');
const {createRideCallPush, createVoipSender} = require('../services/rideCallPush');

test('calling device registration binds to authenticated user and unregister is owner scoped', async () => {
    const queries = [];
    const service = createCallDeviceService({query: async (sql, args) => {queries.push({sql, args}); return [{affectedRows: 1}];}});
    const data = {device_id: 'installation_12345678', user_id: 999, platform: 'ios', fcm_token: 'fcm-token', voip_token: 'a'.repeat(64), apns_sandbox: true};
    await service.register({userId: 11}, data);
    assert.equal(queries[0].args[1], 11); assert.equal(queries[0].args[5], 1);
    await service.unregister({userId: 11}, data);
    assert.match(queries[1].sql, /device_id = \? AND user_id = \?/);
    assert.deepEqual(queries[1].args, [data.device_id, 11]);
    await assert.rejects(service.register({userId: 11}, {...data, voip_token: 'not-a-voip-token'}), {code: 'INVALID_CALL_DEVICE'});
});
const incoming = () => ({rooms: ['user:21'], event: 'ride_call:incoming', data: {call_id: '12345678-1234-4234-8234-123456789012', ride_id: '1', description: {sdp: 'never in push'}, expires_at_ms: Date.now() + 45000}});
test('Android incoming call uses high-priority data-only FCM and never sends SDP', async () => {
    const sent = [];
    const push = createRideCallPush({query: async () => [[{device_id: 'android', user_id: 21, platform: 'android', fcm_token: 'fcm'}]]}, {firebase: () => ({messaging: () => ({send: async message => {sent.push(message);}})})});
    await push(incoming());
    assert.equal(sent.length, 1); assert.equal(sent[0].notification, undefined);
    assert.equal(sent[0].android.priority, 'high'); assert.equal(sent[0].data.recipient_user_id, '21');
    assert.equal(sent[0].data.event, 'ride_call_incoming'); assert.ok(!JSON.stringify(sent).includes('never in push'));
});
test('iOS incoming uses PushKit; cancellation never misuses a VoIP push', async () => {
    const voip = [], normal = [];
    const push = createRideCallPush({query: async () => [[{device_id: 'ios', user_id: 21, platform: 'ios', fcm_token: 'fcm', voip_token: 'v', apns_sandbox: 1}]]},
        {firebase: () => ({messaging: () => ({send: async message => {normal.push(message);}})}), sendVoip: async (...args) => {voip.push(args); return {status: 200};}});
    await push(incoming());
    assert.equal(voip.length, 1); assert.equal(voip[0][1], true); assert.equal(normal.length, 0);
    await push({rooms: ['user:21'], event: 'ride_call:ended', data: {call_id: incoming().data.call_id, reason: 'cancelled'}});
    assert.equal(voip.length, 1); assert.equal(normal[0].apns.headers['apns-push-type'], 'background');
});
test('APNs topic configuration errors do not delete valid device tokens', async () => {
    const deletes = [];
    const pool = {query: async (sql, args) => {
        if (sql.startsWith('DELETE')) {deletes.push(args); return [{affectedRows: 1}];}
        return [[{device_id: 'ios', user_id: 21, platform: 'ios', voip_token: 'v'}]];
    }};
    let reason = 'BadTopic';
    const push = createRideCallPush(pool, {sendVoip: async () => ({status: 400, reason}), firebase: () => null});
    await push(incoming()); assert.equal(deletes.length, 0);
    reason = 'BadDeviceToken'; await push(incoming()); assert.deepEqual(deletes, [['ios', 'v']]);
});
test('answering on one device cancels ringing only on the other devices', async () => {
    const sent = [];
    const push = createRideCallPush({query: async () => [[
        {device_id: 'answered-device', user_id: 21, platform: 'android', fcm_token: 'answer-fcm'},
        {device_id: 'other-device', user_id: 21, platform: 'android', fcm_token: 'other-fcm'},
    ]]}, {firebase: () => ({messaging: () => ({send: async message => {sent.push(message);}})})});
    await push({rooms: ['user:21'], except: 'answered-socket', exclude_device_id: 'answered-device', event: 'ride_call:ended', data: {call_id: incoming().data.call_id, reason: 'answered_elsewhere'}});
    assert.deepEqual(sent.map(message => message.token), ['other-fcm']);
});
test('missing Apple credentials returns an explicit setup status without any network request', async () => {
    const send = createVoipSender({env: {}, connect: () => {throw new Error('must not contact APNs');}});
    assert.deepEqual(await send('token', true, {}), {skipped: 'APNS_NOT_CONFIGURED'});
});
