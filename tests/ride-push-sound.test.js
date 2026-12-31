const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function service({ local = false } = {}) {
    const messages = [];
    const firebase = {initializeApp() {}, credential: {cert: () => ({})}, messaging: () => ({send: async message => {messages.push(message); return 'sent';}})};
    const context = {module: {exports: {}}, __dirname: path.join(__dirname, '../services'), console: {log() {}, warn() {}}, Date,
        require(id) {
            if (id === 'path') return path;
            if (id === '../db/Connect_Db') return {};
            if (id === '../utils/localDebugRuntime') return {localDebug: () => local};
            if (id === 'firebase-admin') return firebase;
            if (id.endsWith('.json')) return {};
            throw new Error(`Unexpected dependency ${id}`);
        }};
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../services/pushNotificationService.js'), 'utf8'), context);
    return {api: context.module.exports, messages};
}
test('ride pushes request native ringing on iOS and the custom Android channel with short expiry', async () => {
    const {api, messages} = service();
    assert.equal(await api.sendPushToDevice('test-token', 'New ride request', 'Nearby ride', {event: 'new_ride_request', ride_id: 25}), true);
    const message = messages[0];
    assert.equal(message.apns.payload.aps.sound, 'riderequest.caf');
    assert.equal(message.apns.headers['apns-push-type'], 'alert');
    assert.equal(message.apns.headers['apns-priority'], '10');
    assert.equal(message.android.notification.channelId, 'goride_ride_requests_v1');
    assert.equal(message.android.notification.sound, 'riderequest');
    assert.equal(message.android.ttl, 30000);
    assert.equal(message.data.ride_id, '25');
});
test('chat and regular ride updates keep their existing default notification sound', async () => {
    const {api, messages} = service();
    await api.sendPushToDevice('test-token', 'Message', 'Hello', {event: 'ride_chat_message', ride_id: 25});
    assert.equal(messages[0].apns.payload.aps.sound, 'default');
    assert.equal(messages[0].android.notification.channelId, 'goride_rides');
    assert.equal(messages[0].android.notification.tag, 'ride-chat-25');
});

test('local debug never sends a Firebase push', async () => {
    const {api, messages} = service({local: true});
    assert.equal(await api.sendPushToDevice('test-token', 'Test order', 'Local only'), false);
    assert.deepEqual(messages, []);
});
