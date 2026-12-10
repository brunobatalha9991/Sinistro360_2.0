#!/bin/bash
# Instalação do banco do Sinistro360 na VPS — não toca no serviço openbot.
set -euo pipefail
PB_VER=0.40.6
DOMINIO=189-24-10-173.sslip.io

echo "== 1. Memória reserva (swap) de 4 GB no disco"
if ! swapon --show | grep -q /swapfile; then
  fallocate -l 4G /swapfile
  chmod 600 /swapfile
  mkswap /swapfile >/dev/null
  swapon /swapfile
  grep -q '^/swapfile' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
fi
# Só usa o swap em emergência.
echo 'vm.swappiness=10' > /etc/sysctl.d/99-sinistro360-swap.conf
sysctl -q -p /etc/sysctl.d/99-sinistro360-swap.conf
swapon --show

echo "== 2. Usuário e pasta próprios"
id sinistro360 >/dev/null 2>&1 || useradd --system --home /opt/sinistro360 --shell /usr/sbin/nologin sinistro360
mkdir -p /opt/sinistro360/pb_data /opt/sinistro360/backups
apt-get -qq update
DEBIAN_FRONTEND=noninteractive apt-get -qq install -y unzip sqlite3 debian-keyring debian-archive-keyring apt-transport-https curl gnupg >/dev/null
if [ ! -x /opt/sinistro360/pocketbase ]; then
  cd /tmp
  curl -sSL -o pb.zip "https://github.com/pocketbase/pocketbase/releases/download/v${PB_VER}/pocketbase_${PB_VER}_linux_amd64.zip"
  unzip -o -q pb.zip pocketbase -d /opt/sinistro360/
  rm -f pb.zip
fi
chown -R sinistro360:sinistro360 /opt/sinistro360
chmod 750 /opt/sinistro360

echo "== 3. Serviço do banco (máx. 512 MB de memória)"
cat > /etc/systemd/system/sinistro360-db.service <<EOF
[Unit]
Description=Sinistro360 - banco de dados (PocketBase)
After=network.target

[Service]
User=sinistro360
Group=sinistro360
WorkingDirectory=/opt/sinistro360
ExecStart=/opt/sinistro360/pocketbase serve --http=127.0.0.1:8090 --dir=/opt/sinistro360/pb_data
Restart=always
RestartSec=3
MemoryMax=512M
OOMScoreAdjust=-500
LimitNOFILE=65536

[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload
systemctl enable --now sinistro360-db.service
sleep 3
systemctl is-active sinistro360-db.service

echo "== 4. HTTPS automático (Caddy)"
if ! command -v caddy >/dev/null; then
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | gpg --dearmor --yes -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' > /etc/apt/sources.list.d/caddy-stable.list
  apt-get -qq update
  DEBIAN_FRONTEND=noninteractive apt-get -qq install -y caddy >/dev/null
fi
cat > /etc/caddy/Caddyfile <<EOF
${DOMINIO} {
	encode zstd gzip
	reverse_proxy 127.0.0.1:8090
}
EOF
systemctl enable caddy >/dev/null 2>&1
systemctl reload caddy || systemctl restart caddy
systemctl is-active caddy

echo "== 5. Firewall (libera só SSH, 80 e 443)"
ufw allow OpenSSH >/dev/null
ufw allow 80/tcp >/dev/null
ufw allow 443/tcp >/dev/null
ufw --force enable >/dev/null
ufw status | head -12

echo "== Situação da memória"
free -h
echo "FIM"
