const dgram = require('node:dgram');
const tls = require('node:tls');
const os = require('node:os');
const crypto = require('node:crypto');
require('dotenv').config({path: require('node:path').join(__dirname, '../.env'), quiet: true});
const MAGIC = 0x2112a442;
function attribute(type, value) {
    const data = Buffer.isBuffer(value) ? value : Buffer.from(value);
    const header = Buffer.alloc(4); header.writeUInt16BE(type); header.writeUInt16BE(data.length, 2);
    return Buffer.concat([header, data, Buffer.alloc((4 - data.length % 4) % 4)]);
}
function packet(type, attributes, authentication) {
    const body = Buffer.concat(attributes), header = Buffer.alloc(20);
    header.writeUInt16BE(type); header.writeUInt16BE(body.length + (authentication ? 24 : 0), 2);
    header.writeUInt32BE(MAGIC, 4); crypto.randomFillSync(header, 8, 12);
    const unsigned = Buffer.concat([header, body]);
    return authentication ? Buffer.concat([unsigned, attribute(8, crypto.createHmac('sha1', authentication).update(unsigned).digest())]) : unsigned;
}
function attributes(message) {
    const result = new Map();
    for (let offset = 20; offset + 4 <= message.length;) {
        const type = message.readUInt16BE(offset), length = message.readUInt16BE(offset + 2);
        result.set(type, message.subarray(offset + 4, offset + 4 + length));
        offset += 4 + length + (4 - length % 4) % 4;
    }
    return result;
}
async function verify() {
    const host = Object.values(os.networkInterfaces()).flat().find(item => item.family === 'IPv4' && item.address.startsWith('172.31.'))?.address;
    if (!host || !process.env.RIDE_CALL_TURN_SECRET) throw new Error('Run this verification on the configured TURN host.');
    const socket = dgram.createSocket('udp4');
    const request = message => new Promise((resolve, reject) => {
        const timer = setTimeout(() => {socket.removeListener('message', response); reject(new Error('TURN request timed out'));}, 5000);
        function response(reply) {
            if (!reply.subarray(8, 20).equals(message.subarray(8, 20))) return;
            clearTimeout(timer); socket.removeListener('message', response); resolve(reply);
        }
        socket.on('message', response); socket.send(message, 3478, host);
    });
    try {
        const challenge = await request(packet(3, [attribute(0x19, Buffer.from([17, 0, 0, 0]))]));
        const fields = attributes(challenge);
        const realm = fields.get(0x14)?.toString(), nonce = fields.get(0x15);
        if (challenge.readUInt16BE(0) !== 0x113 || !realm || !nonce) throw new Error('TURN did not require authenticated allocation.');
        const username = `${Math.floor(Date.now() / 1000) + 60}:deployment-probe`;
        const password = crypto.createHmac('sha1', process.env.RIDE_CALL_TURN_SECRET).update(username).digest('base64');
        const key = crypto.createHash('md5').update(`${username}:${realm}:${password}`).digest();
        const credentials = [attribute(6, username), attribute(0x14, realm), attribute(0x15, nonce)];
        const allocation = await request(packet(3, [attribute(0x19, Buffer.from([17, 0, 0, 0])), ...credentials], key));
        if (allocation.readUInt16BE(0) !== 0x103) throw new Error('Authenticated TURN allocation failed.');
        const relay = attributes(allocation).get(0x16);
        if (!relay || relay[1] !== 1) throw new Error('Expected an IPv4 relay.');
        const relayPort = relay.readUInt16BE(2) ^ (MAGIC >>> 16);
        const ip = (relay.readUInt32BE(4) ^ MAGIC) >>> 0;
        const relayIp = [24, 16, 8, 0].map(shift => (ip >>> shift) & 255).join('.');
        if (relayPort < 49160 || relayPort > 49259 || relayIp !== '13.239.18.216') throw new Error('TURN public-address/relay-range mapping is incorrect.');
        await request(packet(4, [attribute(0x0d, Buffer.alloc(4)), ...credentials], key));
        await new Promise((resolve, reject) => {
            const connection = tls.connect({host, port: 5349, servername: 'api.goridepakistan.org', rejectUnauthorized: true});
            connection.setTimeout(5000, () => {connection.destroy(); reject(new Error('TURN TLS handshake timed out'));});
            connection.on('error', reject);
            connection.on('secureConnect', () => {connection.end(); resolve();});
        });
        return {passed: true, authenticated_udp_allocation: true, public_relay_mapping: true, tls_certificate_verified: true, external_firewall_not_tested: true};
    } finally {socket.close();}
}
if (require.main === module) verify().then(result => console.log(JSON.stringify(result))).catch(error => {console.error(error.code || error.message); process.exitCode = 1;});
module.exports = {verify};
