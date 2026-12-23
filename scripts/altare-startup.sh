#!/usr/bin/env bash
# Manifestudio Altare Auto-Heal Startup Script
# Jalankan di menu Startup Altare: bash /root/run.sh

set -u

trim_log() {
  local f="$1"
  if [ -f "$f" ] && [ "$(wc -c < "$f" 2>/dev/null || echo 0)" -gt 262144 ]; then
    tail -c 65536 "$f" > "${f}.tmp" 2>/dev/null && mv "${f}.tmp" "$f"
  fi
}

# Pastikan cookies selalu siap di /tmp/c jika disimpan di /c.txt atau /root/c.txt
for cf in /root/c.txt /c.txt ./c.txt; do
  if [ -s "$cf" ]; then
    cp "$cf" /tmp/c 2>/dev/null || true
    break
  fi
done

# Auto-update watchdog loop untuk Node bridge (/root/b.mjs)
(
  while true; do
    trim_log /tmp/b.log
    node /root/b.mjs >> /tmp/b.log 2>&1
    sleep 2
  done
) &

# Loop utama Cloudflare Tunnel (tetap di foreground agar container tetap Running)
while true; do
  trim_log /tmp/cf.log
  TOK_FILE=""
  for tf in /cf.tok /root/cf.tok ./cf.tok; do
    if [ -s "$tf" ]; then
      TOK_FILE="$tf"
      break
    fi
  done

  if [ -z "$TOK_FILE" ]; then
    echo "[startup] Token Cloudflare (/cf.tok) belum ditemukan, menunggu 10s..." >> /tmp/cf.log
    sleep 10
    continue
  fi

  TOKEN=$(tr -d '\r\n' < "$TOK_FILE" | grep -o 'eyJ[A-Za-z0-9+/=_-]*' | head -n1)
  if [ -z "$TOKEN" ]; then
    echo "[startup] Format token di $TOK_FILE tidak valid, menunggu 10s..." >> /tmp/cf.log
    sleep 10
    continue
  fi

  cloudflared tunnel run --token "$TOKEN" >> /tmp/cf.log 2>&1
  sleep 3
done
