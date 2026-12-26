#!/usr/bin/env bash
# Runs once on a fresh Ubuntu 24.04 EC2 instance (as cloud-init user data, or by hand with sudo).
# Installs Node 24, Caddy (HTTPS) and LiveKit, and creates the services. The app itself arrives with deploy.sh.
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive

apt-get update -y
apt-get install -y curl ca-certificates gnupg rsync debian-keyring debian-archive-keyring apt-transport-https unattended-upgrades fail2ban

# Node 24 LTS
curl -fsSL https://deb.nodesource.com/setup_24.x | bash -
apt-get install -y nodejs

# Caddy: automatic HTTPS certificates
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' > /etc/apt/sources.list.d/caddy-stable.list
apt-get update -y && apt-get install -y caddy

# LiveKit server (live classes)
curl -sSL https://get.livekit.io | bash

# A user without a login shell runs the API and LiveKit.
id lcj >/dev/null 2>&1 || useradd --system --create-home --home-dir /srv/lcj --shell /usr/sbin/nologin lcj
mkdir -p /srv/lcj/api /etc/lcj
chown -R lcj:lcj /srv/lcj
chown root:lcj /etc/lcj && chmod 750 /etc/lcj

cat > /etc/systemd/system/lcj-api.service <<'UNIT'
[Unit]
Description=Little Champ Junior API
After=network-online.target
Wants=network-online.target

[Service]
User=lcj
WorkingDirectory=/srv/lcj/api
EnvironmentFile=/etc/lcj/api.env
Environment=NODE_ENV=production
ExecStart=/usr/bin/node dist/index.js
Restart=always
RestartSec=3
# Hardening
NoNewPrivileges=true
ProtectSystem=strict
ReadWritePaths=/srv/lcj
ProtectHome=true
PrivateTmp=true
LimitNOFILE=65536

[Install]
WantedBy=multi-user.target
UNIT

cat > /etc/systemd/system/livekit.service <<'UNIT'
[Unit]
Description=LiveKit server (live classes)
After=network-online.target
Wants=network-online.target

[Service]
User=lcj
ExecStart=/usr/local/bin/livekit-server --config /etc/lcj/livekit.yaml
Restart=always
RestartSec=3
LimitNOFILE=500000
NoNewPrivileges=true

[Install]
WantedBy=multi-user.target
UNIT

# Bigger UDP buffers for many video streams.
cat > /etc/sysctl.d/90-livekit.conf <<'SYS'
net.core.rmem_max=5000000
net.core.wmem_max=5000000
SYS
sysctl --system >/dev/null

systemctl daemon-reload
systemctl enable lcj-api livekit caddy
echo "bootstrap done"
