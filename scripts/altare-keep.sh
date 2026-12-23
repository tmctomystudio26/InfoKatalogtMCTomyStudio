#!/usr/bin/env bash
# Manifestudio Altare Idempotent Keep-Alive Watchdog (v139)
# Aman dijalankan berulang kali lewat menu Schedules Altare (mis. tiap 5 menit):
#   bash /root/keep.sh
# - Tidak mengganggu console bawaan (./.sandbox/start.sh)
# - Tidak menduplikasi proses jika b.mjs / cloudflared sudah berjalan
# - Memangkas log otomatis > 256 KB agar VPS tetap ringan

set -u

trim_log() {
  local f="$1"
  if [ -f "$f" ] && [ "$(wc -c < "$f" 2>/dev/null || echo 0)" -gt 262144 ]; then
    tail -c 65536 "$f" > "${f}.tmp" 2>/dev/null && mv "${f}.tmp" "$f"
  fi
}

is_running_pattern() {
  local pat="$1"
  local p pid
  for p in /proc/[0-9]*/cmdline; do
    [ -r "$p" ] || continue
    pid="${p#/proc/}"
    pid="${pid%/cmdline}"
    [ "$pid" = "$$" ] && continue
    [ "$pid" = "$PPID" ] && continue
    if tr '\0' ' ' < "$p" 2>/dev/null | grep -Fq -- "$pat"; then
      return 0
    fi
  done
  return 1
}

is_comm_running() {
  local name="$1"
  local c
  for c in /proc/[0-9]*/comm; do
    [ -r "$c" ] || continue
    if [ "$(cat "$c" 2>/dev/null)" = "$name" ]; then
      return 0
    fi
  done
  return 1
}

trim_log /tmp/b.log
trim_log /tmp/cf.log

# Pulihkan cookies ke /tmp/c bila /tmp ter-reset setelah reboot container
if [ ! -s /tmp/c ]; then
  for cf in /root/c.txt /c.txt; do
    if [ -s "$cf" ]; then
      cp "$cf" /tmp/c 2>/dev/null || true
      break
    fi
  done
fi

# Pastikan Node Bridge (/root/b.mjs) berjalan dengan loop auto-restart 2 detik
BRIDGE_PID_FILE="/tmp/b-watch.pid"
BRIDGE_WATCH_ALIVE=0
if [ -f "$BRIDGE_PID_FILE" ]; then
  WPID="$(cat "$BRIDGE_PID_FILE" 2>/dev/null || true)"
  if [ -n "$WPID" ] && kill -0 "$WPID" 2>/dev/null; then
    BRIDGE_WATCH_ALIVE=1
  fi
fi

if [ "$BRIDGE_WATCH_ALIVE" -eq 0 ] && ! is_running_pattern "node /root/b.mjs"; then
  nohup bash -c '
    echo $$ > /tmp/b-watch.pid
    while true; do
      f=/tmp/b.log
      [ -f "$f" ] && [ "$(wc -c < "$f" 2>/dev/null || echo 0)" -gt 262144 ] && tail -c 65536 "$f" > "$f.tmp" && mv "$f.tmp" "$f"
      node /root/b.mjs >> "$f" 2>&1
      sleep 2
    done
  ' >/dev/null 2>&1 &
  sleep 1
fi

# Pastikan Cloudflare Tunnel berjalan dengan loop auto-restart 3 detik
CF_PID_FILE="/tmp/cf-watch.pid"
CF_WATCH_ALIVE=0
if [ -f "$CF_PID_FILE" ]; then
  CPID="$(cat "$CF_PID_FILE" 2>/dev/null || true)"
  if [ -n "$CPID" ] && kill -0 "$CPID" 2>/dev/null; then
    CF_WATCH_ALIVE=1
  fi
fi

if [ "$CF_WATCH_ALIVE" -eq 0 ] && ! is_comm_running "cloudflared"; then
  TOK_FILE=""
  for tf in /cf.tok /root/cf.tok; do
    if [ -s "$tf" ]; then
      TOK_FILE="$tf"
      break
    fi
  done
  if [ -n "$TOK_FILE" ]; then
    TOKEN="$(tr -d '\r\n ' < "$TOK_FILE" | grep -o 'eyJ[A-Za-z0-9+/=_-]*' | head -n1)"
    if [ -n "$TOKEN" ]; then
      CF_TOKEN="$TOKEN" nohup bash -c '
        echo $$ > /tmp/cf-watch.pid
        while true; do
          f=/tmp/cf.log
          [ -f "$f" ] && [ "$(wc -c < "$f" 2>/dev/null || echo 0)" -gt 262144 ] && tail -c 65536 "$f" > "$f.tmp" && mv "$f.tmp" "$f"
          cloudflared tunnel run --token "$CF_TOKEN" >> "$f" 2>&1
          sleep 3
        done
      ' >/dev/null 2>&1 &
      sleep 2
    fi
  fi
fi

BRIDGE_OK="DOWN"
CF_OK="DOWN"
is_running_pattern "node /root/b.mjs" && BRIDGE_OK="OK"
is_comm_running "cloudflared" && CF_OK="OK"
echo "[keep] bridge=$BRIDGE_OK cloudflared=$CF_OK"
