/**
 * Pure Logic Helpers for Manifestudio Music Bridge Operations Console (v139)
 * Decoupled from DOM for deterministic `node:test` verification.
 */

const YT_ID_RE = /^[a-zA-Z0-9_-]{11}$/;

export function formatBytes(bytes = 0) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let idx = 0;
  let val = n;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx += 1;
  }
  return `${val >= 100 || idx === 0 ? Math.round(val) : Math.round(val * 10) / 10} ${units[idx]}`;
}

export function formatDurationUptime(seconds = 0) {
  const total = Math.max(0, Math.floor(Number(seconds) || 0));
  const days = Math.floor(total / 86400);
  const hours = Math.floor((total % 86400) / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  if (days > 0) return `${days}h ${hours}j ${mins}m`;
  if (hours > 0) return `${hours}j ${mins}m`;
  if (mins > 0) return `${mins}m ${secs}d`;
  return `${secs}d`;
}

export function formatKbps(kbps = 0) {
  const n = Number(kbps) || 0;
  if (n >= 1024) return `${(n / 1024).toFixed(2)} MB/s`;
  return `${n.toFixed(1)} KB/s`;
}

export function parseVideoIdOrUrl(input = '') {
  const clean = String(input || '').trim();
  if (YT_ID_RE.test(clean)) return clean;
  try {
    const u = new URL(clean);
    if (u.hostname.includes('youtu.be')) {
      const seg = u.pathname.replace(/^\/+/, '').split('/')[0];
      if (YT_ID_RE.test(seg)) return seg;
    }
    const v = u.searchParams.get('v') || '';
    if (YT_ID_RE.test(v)) return v;
    const m = u.pathname.match(/\/(?:shorts|embed|live)\/([a-zA-Z0-9_-]{11})/);
    if (m && YT_ID_RE.test(m[1])) return m[1];
  } catch {
    // Ignore invalid URL
  }
  return '';
}

export function validateCookiesUploadClient(rawText = '') {
  const text = String(rawText || '').replace(/\r\n/g, '\n');
  const lines = text.split('\n');
  let totalCookies = 0;
  let ytCount = 0;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith('#') && !trimmed.startsWith('#HttpOnly_')) continue;
    const effective = trimmed.startsWith('#HttpOnly_') ? trimmed.slice('#HttpOnly_'.length) : trimmed;
    const cols = effective.split('\t');
    if (cols.length < 7) continue;
    const domain = cols[0].trim().toLowerCase();
    const name = cols[5].trim();
    if (!domain || !name) continue;
    totalCookies += 1;
    if (domain.includes('youtube.com') || domain.includes('google.com')) {
      ytCount += 1;
    }
  }

  if (totalCookies < 4) {
    return {
      valid: false,
      totalCookies,
      ytCount,
      error: 'Format cookies tidak valid. Ekspor ulang sebagai format Netscape (.txt) dari youtube.com.',
    };
  }
  if (ytCount === 0) {
    return {
      valid: false,
      totalCookies,
      ytCount,
      error: 'Tidak ditemukan domain youtube.com atau google.com di file cookies.',
    };
  }
  return { valid: true, totalCookies, ytCount, error: '' };
}

export function filterAdminLogs(logs = [], { level = 'all', query = '' } = {}) {
  const list = Array.isArray(logs) ? logs : [];
  const cleanLevel = String(level || 'all').toLowerCase();
  const cleanQuery = String(query || '').trim().toLowerCase();

  return list.filter((entry) => {
    if (!entry) return false;
    if (cleanLevel !== 'all' && String(entry.level || '').toLowerCase() !== cleanLevel) {
      return false;
    }
    if (cleanQuery) {
      const hay = `${entry.category || ''} ${entry.message || ''} ${entry.videoId || ''} ${entry.level || ''}`.toLowerCase();
      if (!hay.includes(cleanQuery)) return false;
    }
    return true;
  });
}

export function mergeLiveHistorySample(prev = [], incoming = [], maxPoints = 60) {
  const byTs = new Map();
  for (const item of Array.isArray(prev) ? prev : []) {
    if (item && Number.isFinite(item.tsMs)) byTs.set(item.tsMs, item);
  }
  for (const item of Array.isArray(incoming) ? incoming : []) {
    if (item && Number.isFinite(item.tsMs)) byTs.set(item.tsMs, item);
  }
  return Array.from(byTs.values())
    .sort((a, b) => a.tsMs - b.tsMs)
    .slice(-Math.max(2, maxPoints));
}

export function buildTelemetrySparklinePaths(
  history = [],
  { key = 'ramPct', width = 640, height = 180, padding = 14, maxOverride = 0 } = {}
) {
  const list = Array.isArray(history) ? history : [];
  const innerW = Math.max(10, width - padding * 2);
  const innerH = Math.max(10, height - padding * 2);

  if (list.length === 0) {
    return {
      linePath: '',
      areaPath: '',
      lastX: padding,
      lastY: height - padding,
      minVal: 0,
      maxVal: maxOverride > 0 ? maxOverride : 100,
      latestVal: 0,
      avgVal: 0,
      peakVal: 0,
    };
  }

  const vals = list.map((d) => Math.max(0, Number(d?.[key]) || 0));
  const peakVal = Math.max(...vals);
  const minVal = Math.min(...vals);
  const avgVal = vals.reduce((acc, v) => acc + v, 0) / vals.length;
  const maxVal = maxOverride > 0 ? Math.max(maxOverride, peakVal) : Math.max(10, peakVal * 1.18);

  const pts = vals.map((v, idx) => {
    const x =
      list.length === 1
        ? padding + innerW
        : padding + (idx / Math.max(1, list.length - 1)) * innerW;
    const ratio = Math.max(0, Math.min(1, v / maxVal));
    const y = padding + innerH - ratio * innerH;
    return { x: Math.round(x * 10) / 10, y: Math.round(y * 10) / 10 };
  });

  const linePath = pts.map((p, i) => `${i === 0 ? 'M' : 'L'}${p.x},${p.y}`).join(' ');
  const firstX = pts[0].x;
  const last = pts[pts.length - 1];
  const baseY = Math.round((padding + innerH) * 10) / 10;
  const areaPath = `${linePath} L${last.x},${baseY} L${firstX},${baseY} Z`;

  return {
    linePath,
    areaPath,
    lastX: last.x,
    lastY: last.y,
    minVal: Math.round(minVal * 10) / 10,
    maxVal: Math.round(maxVal * 10) / 10,
    latestVal: Math.round(vals[vals.length - 1] * 10) / 10,
    avgVal: Math.round(avgVal * 10) / 10,
    peakVal: Math.round(peakVal * 10) / 10,
  };
}

export function deriveHealthSummary(payload = {}) {
  if (!payload || !payload.bridgeConfigured) {
    return {
      tone: 'warn',
      label: 'Belum Dikonfigurasi',
      detail: 'YT_BRIDGE_URL atau YT_BRIDGE_SECRET belum diatur di Cloudflare Pages.',
    };
  }
  if (payload.routing?.mode === 'fallback_only') {
    return {
      tone: 'warn',
      label: 'Mode Bypass Fallback',
      detail: 'Website dialihkan sementara ke jalur fallback oleh admin.',
    };
  }
  if (!payload.bridgeReachable) {
    return {
      tone: 'danger',
      label: 'VPS / Tunnel Offline',
      detail: payload.bridgeError || 'Tunnel tidak merespons. Website otomatis memakai jalur fallback.',
    };
  }
  const authAlert = payload.telemetry?.cookies?.authAlert;
  if (
    authAlert &&
    (authAlert.code === 'cookies_rotated' ||
      authAlert.code === 'bot_check' ||
      authAlert.code === 'cookies_missing')
  ) {
    return {
      tone: 'danger',
      label: 'Cookies Ditolak YouTube',
      detail: authAlert.hint || authAlert.detail || 'YouTube menolak cookies saat ekstraksi terakhir. Ekspor ulang cookies segar dari tab Incognito.',
    };
  }
  if (authAlert && authAlert.code === 'rate_limited') {
    return {
      tone: 'warn',
      label: 'YouTube Membatasi (HTTP 429)',
      detail: authAlert.hint || 'Terlalu banyak permintaan sementara waktu. Tunggu beberapa menit sebelum mencoba lagi.',
    };
  }
  const cookieStatus = payload.telemetry?.cookies?.parsed?.status || 'missing';
  if (cookieStatus === 'expired' || cookieStatus === 'missing' || cookieStatus === 'incomplete') {
    return {
      tone: 'danger',
      label: 'Cookies Perlu Diperbarui',
      detail: 'VPS aktif, tetapi cookies YouTube tidak lengkap atau sudah kedaluwarsa.',
    };
  }
  if (cookieStatus === 'expiring_soon') {
    return {
      tone: 'warn',
      label: 'Sehat · Cookies Segera Habis',
      detail: 'Segera siapkan cookies baru agar ekstraksi audio tidak terputus.',
    };
  }
  return {
    tone: 'ok',
    label: 'Online & Sehat',
    detail: 'Bridge Altare, Tunnel Cloudflare, dan Cookies YouTube aktif penuh.',
  };
}
