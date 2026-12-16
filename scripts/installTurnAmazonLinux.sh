#!/usr/bin/env bash
set -euo pipefail
# Run as root on the existing Amazon Linux 2023 host. No application deployment
# or firewall changes are performed by this installer.
test "$(id -u)" = 0
version=4.19.2
dnf install -y gcc make openssl-devel libevent-devel sqlite-devel
build_dir=$(mktemp -d /var/tmp/goride-coturn.XXXXXXXX)
git clone --depth 1 --branch "$version" https://github.com/coturn/coturn.git "$build_dir/source"
cd "$build_dir/source"
./configure --prefix=/usr/local --sysconfdir=/etc/goride-turn --disable-redis --disable-postgresql --disable-mysql
make -j1
make install
if ! id goride-turn >/dev/null 2>&1; then useradd --system --no-create-home --shell /sbin/nologin goride-turn; fi
install -d -m 750 -o root -g goride-turn /etc/goride-turn /etc/goride-turn/tls
echo 'Coturn installed. Configure /etc/goride-turn/turnserver.conf before starting the service.'
