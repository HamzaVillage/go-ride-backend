// Run with sudo on the EC2 host after installTurnAmazonLinux.sh. Secrets are
// generated on that host and never printed, passed on a command line or committed.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {randomBytes} = require('node:crypto');
const {execFileSync} = require('node:child_process');
const {isIP} = require('node:net');
function configure({backend = '/var/www/html/apis/go-ride-backend', domain = 'api.goridepakistan.org', publicIp = '13.239.18.216'} = {}) {
    if (process.getuid() !== 0) throw new Error('Run this host configuration as root.');
    if (!/^[a-z0-9.-]+$/.test(domain) || isIP(publicIp) !== 4) throw new Error('Invalid TURN host.');
    const privateIp = Object.values(os.networkInterfaces()).flat().find(entry => entry.family === 'IPv4' && !entry.internal && entry.address.startsWith('172.31.'))?.address;
    if (!privateIp) throw new Error('Expected EC2 VPC private address was not found.');
    const directory = '/etc/goride-turn';
    const envFile = path.join(backend, '.env');
    const old = fs.readFileSync(envFile, 'utf8');
    const dotenv = require(path.join(backend, 'node_modules/dotenv'));
    const parsed = dotenv.parse(old);
    const secret = parsed.RIDE_CALL_TURN_SECRET || randomBytes(32).toString('hex');
    if (!/^[a-f0-9]{64}$/.test(secret)) throw new Error('Existing TURN secret must be a 64-character hex string.');
    if (!fs.existsSync(path.join(directory, 'backend.env.backup'))) fs.writeFileSync(path.join(directory, 'backend.env.backup'), old, {mode: 0o600});
    const values = {RIDE_CALL_ENABLED: 'false', RIDE_CALL_TURN_URLS: `turn:${domain}:3478?transport=udp,turn:${domain}:3478?transport=tcp,turns:${domain}:5349?transport=tcp`, RIDE_CALL_TURN_SECRET: secret, CALL_APNS_BUNDLE_ID: 'com.GoRidePakistan'};
    let updated = old;
    for (const [key, value] of Object.entries(values)) {
        const pattern = new RegExp(`^${key}=.*$`, 'm');
        updated = pattern.test(updated) ? updated.replace(pattern, () => `${key}=${value}`) : `${updated.trimEnd()}\n${key}=${value}\n`;
    }
    fs.writeFileSync(envFile, updated);
    const configuration = [
        `listening-ip=${privateIp}`, `relay-ip=${privateIp}`, `external-ip=${publicIp}/${privateIp}`,
        'listening-port=3478', 'tls-listening-port=5349', 'min-port=49160', 'max-port=49259',
        'fingerprint', 'use-auth-secret', `static-auth-secret=${secret}`, `realm=${domain}`, `server-name=${domain}`,
        `cert=${directory}/tls/fullchain.pem`, `pkey=${directory}/tls/privkey.pem`,
        'no-tlsv1', 'no-tlsv1_1', 'no-multicast-peers', 'user-quota=8', 'total-quota=100',
        'max-bps=128000', 'bps-capacity=8000000', 'relay-threads=1', 'log-file=stdout', 'simple-log',
        'denied-peer-ip=0.0.0.0-0.255.255.255', 'denied-peer-ip=10.0.0.0-10.255.255.255',
        'denied-peer-ip=127.0.0.0-127.255.255.255', 'denied-peer-ip=169.254.0.0-169.254.255.255',
        'denied-peer-ip=172.16.0.0-172.31.255.255', 'denied-peer-ip=192.168.0.0-192.168.255.255',
        'denied-peer-ip=224.0.0.0-255.255.255.255', 'denied-peer-ip=::1',
        'denied-peer-ip=fc00::-fdff:ffff:ffff:ffff:ffff:ffff:ffff:ffff',
        'denied-peer-ip=fe80::-febf:ffff:ffff:ffff:ffff:ffff:ffff:ffff', '',
    ].join('\n');
    fs.writeFileSync(path.join(directory, 'turnserver.conf'), configuration, {mode: 0o640});
    for (const name of ['fullchain.pem', 'privkey.pem']) fs.copyFileSync(`/etc/letsencrypt/live/${domain}/${name}`, `${directory}/tls/${name}`);
    execFileSync('chown', ['root:goride-turn', `${directory}/turnserver.conf`, `${directory}/tls/fullchain.pem`, `${directory}/tls/privkey.pem`]);
    execFileSync('chmod', ['640', `${directory}/turnserver.conf`, `${directory}/tls/fullchain.pem`, `${directory}/tls/privkey.pem`]);
    fs.writeFileSync('/etc/systemd/system/goride-turn.service', `[Unit]\nDescription=GoRide authenticated Coturn relay\nAfter=network-online.target\nWants=network-online.target\n[Service]\nUser=goride-turn\nGroup=goride-turn\nExecStart=/usr/local/bin/turnserver -c /etc/goride-turn/turnserver.conf --pidfile=/run/goride-turn/turnserver.pid\nRestart=on-failure\nRestartSec=3\nRuntimeDirectory=goride-turn\nLimitNOFILE=65536\nNoNewPrivileges=true\nPrivateTmp=true\nProtectHome=true\nProtectSystem=strict\n[Install]\nWantedBy=multi-user.target\n`, {mode: 0o644});
    const hook = `/etc/letsencrypt/renewal-hooks/deploy/goride-turn.sh`;
    fs.mkdirSync(path.dirname(hook), {recursive: true});
    fs.writeFileSync(hook, `#!/bin/sh\nset -eu\n[ "\${RENEWED_LINEAGE:-}" = "/etc/letsencrypt/live/${domain}" ] || exit 0\ninstall -m 640 -o root -g goride-turn "$RENEWED_LINEAGE/fullchain.pem" ${directory}/tls/fullchain.pem\ninstall -m 640 -o root -g goride-turn "$RENEWED_LINEAGE/privkey.pem" ${directory}/tls/privkey.pem\nsystemctl try-restart goride-turn\n`, {mode: 0o750});
    execFileSync('systemctl', ['daemon-reload']);
    execFileSync('systemctl', ['enable', '--now', 'goride-turn'], {stdio: ['ignore', 'pipe', 'pipe']});
    return {configured: true, calling_enabled: false, domain, publicIp, privateIp, required_inbound: ['3478/udp', '3478/tcp', '5349/tcp', '49160-49259/udp']};
}
if (require.main === module) {
    if (!process.argv.includes('--apply')) console.log('Read-only: use sudo node scripts/configureTurnHost.js --apply on the intended EC2 host.');
    else {try {console.log(JSON.stringify(configure()));} catch (error) {console.error(error.message); process.exitCode = 1;}}
}
module.exports = {configure};
