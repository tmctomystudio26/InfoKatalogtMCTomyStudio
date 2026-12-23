#!/usr/bin/env bash
# Portable 1-Command Installer for Manifestudio YT Audio Bridge (Any Ubuntu/Debian VPS)
# Usage:
#   curl -fsSL https://raw.githubusercontent.com/tmctomystudio26/InfoKatalogtMCTomyStudio/main/scripts/setup-yt-bridge.sh -o setup.sh && bash setup.sh

set -euo pipefail

REPO_RAW="https://raw.githubusercontent.com/tmctomystudio26/InfoKatalogtMCTomyStudio/main/scripts"
INSTALL_DIR="/root"
ARCH=$(dpkg --print-architecture 2>/dev/null || echo "amd64")

echo "=== Manifestudio YT Audio Bridge — Portable VPS Installer ==="

# 1. Basic packages + curl + ca-certificates + openssl + python3
if command -v apt-get >/dev/null 2>&1; then
  apt-get update -y >/dev/null 2>&1 || true
  apt-get install -y curl ca-certificates openssl python3 >/dev/null 2>&1 || true
fi

# 2. Node.js 22+
if ! command -v node >/dev/null 2>&1 || [ "$(node -v | sed 's/v//' | cut -d. -f1)" -lt 20 ]; then
  echo "[1/4] Memasang Node.js 22..."
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
  apt-get install -y nodejs
fi

# 3. yt-dlp
if ! command -v yt >/dev/null 2>&1 && ! command -v yt-dlp >/dev/null 2>&1; then
  echo "[2/4] Memasang yt-dlp ke /usr/local/bin/yt..."
  curl -fsSL https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp -o /usr/local/bin/yt
  chmod +x /usr/local/bin/yt
fi

# 4. cloudflared
if ! command -v cloudflared >/dev/null 2>&1; then
  echo "[3/4] Memasang cloudflared ($ARCH)..."
  curl -fsSL "https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-$ARCH" -o /usr/local/bin/cloudflared
  chmod +x /usr/local/bin/cloudflared
fi

# 5. Download agent & startup script
echo "[4/4] Mengunduh bridge agent..."
curl -fsSL "$REPO_RAW/altare-yt-bridge.mjs" -o "$INSTALL_DIR/b.mjs"
curl -fsSL "$REPO_RAW/altare-startup.sh" -o "$INSTALL_DIR/run.sh"
chmod +x "$INSTALL_DIR/b.mjs" "$INSTALL_DIR/run.sh"

# Configure secret if missing
if [ ! -f "$INSTALL_DIR/bridge.env" ]; then
  read -rp "Masukkan BRIDGE_SECRET lama Anda (kosongkan untuk buat acak baru): " INPUT_SECRET || true
  if [ -z "${INPUT_SECRET:-}" ]; then
    INPUT_SECRET=$(openssl rand -hex 32)
    echo "Dibuat BRIDGE_SECRET baru: $INPUT_SECRET"
  fi
  echo "BRIDGE_SECRET=$INPUT_SECRET" > "$INSTALL_DIR/bridge.env"
fi

if [ ! -f /cf.tok ] && [ ! -f "$INSTALL_DIR/cf.tok" ]; then
  read -rp "Tempel Token Cloudflare Tunnel (eyJ... - opsional, bisa isi nanti di /cf.tok): " INPUT_TOK || true
  if [ -n "${INPUT_TOK:-}" ]; then
    echo "$INPUT_TOK" > /cf.tok
  fi
fi

# Optional systemd setup on standard VPS (DigitalOcean, Hetzner, Oracle, etc.)
if command -v systemctl >/dev/null 2>&1 && [ -d /run/systemd/system ]; then
  cat << 'EOF' > /etc/systemd/system/yt-bridge.service
[Unit]
Description=Manifestudio YT Audio Bridge
After=network-online.target

[Service]
Type=simple
ExecStart=/usr/bin/node /root/b.mjs
Restart=always
RestartSec=2

[Install]
WantedBy=multi-user.target
EOF
  systemctl daemon-reload
  systemctl enable --now yt-bridge.service
  if [ -s /cf.tok ]; then
    TOK=$(tr -d '\r\n' < /cf.tok | grep -o 'eyJ[A-Za-z0-9+/=_-]*' | head -n1)
    [ -n "$TOK" ] && cloudflared service install "$TOK" || true
  fi
  echo "Selesai! Systemd service yt-bridge aktif. Jangan lupa simpan cookies ke /root/c.txt (atau via dashboard Admin)."
else
  echo "Lingkungan non-systemd terdeteksi. Jalankan 'nohup bash /root/run.sh &' atau pasang di menu Startup panel VPS."
fi
