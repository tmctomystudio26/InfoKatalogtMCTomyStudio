/**
 * Frontend Controller for Manifestudio Music Bridge Operations Console (v149)
 * Security boundary: 30-day persistent HttpOnly cookie (no token in localStorage/sessionStorage).
 */

import {
  buildTelemetrySparklinePaths,
  deriveHealthSummary,
  filterAdminLogs,
  formatBytes,
  formatDurationUptime,
  formatKbps,
  mergeLiveHistorySample,
  normalizeCookiesInputToNetscape,
  parseVideoIdOrUrl,
  validateCookiesUploadClient,
} from './music-admin-logic.js?v=149';

const API_BASE = '/api/music-admin';
const CSRF_HEADER = 'Manifestudio-Music-Admin';

const state = {
  authenticated: false,
  actor: '',
  authMode: 'env-secret',
  needsBootstrapClaim: false,
  activeTab: 'overview',
  chartSeries: 'ramPct',
  logLevel: 'all',
  logQuery: '',
  pollMs: 3000,
  pollTimer: null,
  history: [],
  latestPayload: null,
};

const $ = (id) => document.getElementById(id);

function showToast(msg) {
  const el = $('ma-toast');
  if (!el) return;
  el.textContent = String(msg || '');
  el.hidden = false;
  clearTimeout(showToast._timer);
  showToast._timer = setTimeout(() => {
    el.hidden = true;
  }, 3600);
}

function initTheme() {
  const saved = window.localStorage?.getItem('manifestudio_ma_theme') || 'dark';
  applyTheme(saved === 'light' ? 'light' : 'dark');
  $('ma-theme-btn')?.addEventListener('click', () => {
    const next = document.documentElement.getAttribute('data-theme') === 'light' ? 'dark' : 'light';
    applyTheme(next);
    try {
      window.localStorage?.setItem('manifestudio_ma_theme', next);
    } catch {
      // Ignore storage failure
    }
  });
}

function applyTheme(theme) {
  document.documentElement.setAttribute('data-theme', theme);
  const btn = $('ma-theme-btn');
  if (btn) btn.textContent = theme === 'light' ? 'Gelap' : 'Terang';
}

async function apiRequest(action, { method = 'GET', body = null, skipAuth = false } = {}) {
  const headers = { 'X-Requested-With': CSRF_HEADER };
  if (body && method !== 'GET') {
    headers['Content-Type'] = 'application/json';
  }
  const url = `${API_BASE}?action=${encodeURIComponent(action)}`;
  const res = await fetch(url, {
    method,
    headers,
    credentials: 'include',
    body: body && method !== 'GET' ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
  if (res.status === 401 && state.authenticated && !skipAuth && action !== 'logout' && action !== 'auth-status') {
    lockSession('Sesi berakhir, silakan login ulang.', { callServer: false });
  }
  return { status: res.status, ok: res.ok && data?.ok !== false, data };
}

async function lockSession(message = '', { callServer = true } = {}) {
  state.authenticated = false;
  state.actor = '';
  stopPolling();
  if (callServer) {
    try {
      await fetch(`${API_BASE}?action=logout`, {
        method: 'POST',
        headers: { 'X-Requested-With': CSRF_HEADER },
        credentials: 'include',
      });
    } catch {
      // Proceed with local lock even if offline
    }
  }
  $('ma-workspace').hidden = true;
  $('ma-topnav').hidden = true;
  $('ma-lock-btn').hidden = true;
  $('ma-gate-view').hidden = false;
  if (message) {
    const errEl = $('ma-auth-error');
    errEl.textContent = message;
    errEl.hidden = false;
  }
  refreshAuthStatus({ autoEnter: false });
}

async function refreshAuthStatus({ autoEnter = true } = {}) {
  const res = await apiRequest('auth-status', { skipAuth: true });
  if (!res.data) return;
  state.authMode = res.data.authMode || 'env-secret';
  state.needsBootstrapClaim = Boolean(res.data.needsBootstrapClaim);

  if (autoEnter && res.data.authenticated) {
    state.authenticated = true;
    enterWorkspace(res.data.actor || 'admin');
    return;
  }

  const heading = $('ma-gate-heading');
  const sub = $('ma-gate-subtitle');
  const label = $('ma-auth-label');
  const submit = $('ma-auth-submit');

  if (state.needsBootstrapClaim) {
    heading.textContent = 'Buat Password Admin Konsol';
    sub.textContent =
      'Belum ada secret server di lingkungan preview ini. Buat password admin pertama kali (min. 8 karakter) untuk membuka konsol.';
    label.textContent = 'Password Admin Baru';
    submit.textContent = 'Aktifkan & Buka Konsol';
  } else {
    heading.textContent = 'Masuk Konsol Musik Admin';
    sub.textContent =
      'Masukkan password admin konsol, MUSIC_ADMIN_SECRET, YT_BRIDGE_SECRET, atau token GitHub repo. Sesi bertahan 30 hari (HttpOnly Cookie).';
    label.textContent = 'Password / Kunci Akses';
    submit.textContent = 'Buka Konsol';
  }
}

function enterWorkspace(actor) {
  state.authenticated = true;
  state.actor = actor || 'admin';
  $('ma-gate-view').hidden = true;
  $('ma-workspace').hidden = false;
  $('ma-topnav').hidden = false;
  $('ma-lock-btn').hidden = false;
  $('ma-meta-host').textContent = window.location.host || 'localhost';
  $('ma-meta-actor').textContent = state.actor;
  switchTab(state.activeTab);
  fetchTelemetry();
  startPolling();
}

function switchTab(tabId) {
  state.activeTab = tabId || 'overview';
  document.querySelectorAll('.ma-tab-panel').forEach((panel) => {
    panel.hidden = panel.id !== `tab-${state.activeTab}`;
  });
  document.querySelectorAll('[data-tab]').forEach((btn) => {
    btn.classList.toggle('is-active', btn.dataset.tab === state.activeTab);
  });
}

function startPolling() {
  stopPolling();
  if (state.pollMs > 0 && state.authenticated) {
    state.pollTimer = setInterval(() => {
      if (!document.hidden) fetchTelemetry({ silent: true });
    }, state.pollMs);
  }
}

function stopPolling() {
  if (state.pollTimer) {
    clearInterval(state.pollTimer);
    state.pollTimer = null;
  }
}

async function fetchTelemetry({ silent = false, pingOnly = false } = {}) {
  if (!state.authenticated) return;
  const action = pingOnly ? 'ping' : 'telemetry';
  const res = await apiRequest(action);
  if (!res.data) {
    if (!silent) showToast('Gagal menghubungi API admin.');
    return;
  }
  if (pingOnly) {
    const ms = res.data.edgeToVpsLatencyMs;
    showToast(
      res.data.bridgeReachable
        ? `Ping VPS berhasil: ${ms} ms`
        : `VPS tidak terjangkau (${res.data.bridgeError || 'offline'})`
    );
    if (!res.data.bridgeReachable) return;
  }
  if (!pingOnly) {
    state.latestPayload = res.data;
    if (Array.isArray(res.data.telemetry?.history)) {
      state.history = mergeLiveHistorySample(state.history, res.data.telemetry.history, 60);
    }
    renderDashboard(res.data);
  }
}

function renderDashboard(payload) {
  const health = deriveHealthSummary(payload);
  const labelEl = $('ma-health-label');
  labelEl.textContent = health.label;
  labelEl.className =
    health.tone === 'ok' ? 'ma-status-ok' : health.tone === 'warn' ? 'ma-status-warn' : 'ma-status-danger';
  $('ma-health-detail').textContent = health.detail;
  $('ma-meta-updated').textContent = new Date().toLocaleTimeString('id-ID');

  const sys = payload.telemetry?.system;
  const bridge = payload.telemetry?.bridge;
  const mem = sys?.mem;

  // KPI 1: Ping
  $('kpi-ping').textContent =
    payload.edgeToVpsLatencyMs !== null && payload.edgeToVpsLatencyMs !== undefined
      ? `${payload.edgeToVpsLatencyMs} ms`
      : '-';
  $('kpi-ping-sub').textContent = `Rata-rata ekstrak yt-dlp: ${bridge?.avgExtractLatencyMs || 0} ms · Terakhir: ${bridge?.lastExtractLatencyMs || 0} ms`;

  // KPI 2: RAM & CPU
  if (mem) {
    $('kpi-ram').textContent = `${formatBytes(mem.usedBytes)} / ${formatBytes(mem.totalBytes)}`;
    $('kpi-ram-sub').textContent = `Sisa: ${formatBytes(mem.availableBytes)} (${(100 - mem.usedPct).toFixed(1)}%) · CPU: ${sys.cpuPct ?? 0}%`;
    $('kpi-ram-bar').style.width = `${Math.min(100, Math.max(0, mem.usedPct || 0))}%`;
  } else {
    $('kpi-ram').textContent = '-';
    $('kpi-ram-sub').textContent = 'Telemetri RAM belum tersedia (VPS offline)';
    $('kpi-ram-bar').style.width = '0%';
  }

  // KPI 3: Uptime & cloudflared
  if (sys) {
    $('kpi-uptime').textContent = formatDurationUptime(sys.osUptimeSec);
    const cfText = sys.cloudflared?.running === true ? `Aktif (PID ${sys.cloudflared.pid})` : sys.cloudflared?.running === false ? 'Mati' : 'N/A';
    $('kpi-uptime-sub').textContent = `Bridge: ${formatDurationUptime(sys.processUptimeSec)} · cloudflared: ${cfText}`;
  } else {
    $('kpi-uptime').textContent = '-';
    $('kpi-uptime-sub').textContent = 'Bridge: - · cloudflared: -';
  }

  // KPI 4: Live Usage & Cache
  if (bridge) {
    const latestKbps = state.history[state.history.length - 1]?.kbpsOut ?? 0;
    $('kpi-usage').textContent = formatBytes(bridge.bytesServedTotal);
    $('kpi-usage-sub').textContent = `Live: ${formatKbps(latestKbps)} · Stream aktif: ${bridge.activeStreams || 0} · Hit: ${bridge.cacheHits || 0}/${(bridge.cacheHits || 0) + (bridge.cacheMisses || 0)}`;
  } else {
    $('kpi-usage').textContent = '-';
    $('kpi-usage-sub').textContent = 'Stream aktif: 0 · Cache hit: 0';
  }

  renderChart();
  renderSystemSpecs(sys, bridge);
  renderCacheTable(bridge?.cacheItems || []);
  renderLogs(payload.telemetry);
  renderCookiesSection(payload.telemetry?.cookies);
  renderRoutingButtons(payload.routing?.mode || 'auto');
  if (payload.security) renderSecuritySection(payload.security);
}

function renderChart() {
  const maxOverride = state.chartSeries === 'ramPct' || state.chartSeries === 'cpuPct' ? 100 : 0;
  const geom = buildTelemetrySparklinePaths(state.history, {
    key: state.chartSeries,
    width: 680,
    height: 190,
    padding: 14,
    maxOverride,
  });
  $('ma-chart-area').setAttribute('d', geom.areaPath || '');
  $('ma-chart-line').setAttribute('d', geom.linePath || '');
  $('ma-chart-dot').setAttribute('cx', String(geom.lastX));
  $('ma-chart-dot').setAttribute('cy', String(geom.lastY));

  const unit =
    state.chartSeries === 'ramPct' || state.chartSeries === 'cpuPct'
      ? '%'
      : state.chartSeries === 'kbpsOut'
        ? ' KB/s'
        : ' ms';

  $('chart-stat-now').textContent = `${geom.latestVal}${unit}`;
  $('chart-stat-avg').textContent = `${geom.avgVal}${unit}`;
  $('chart-stat-peak').textContent = `${geom.peakVal}${unit}`;
  $('chart-stat-count').textContent = `${state.history.length} / 60`;
}

function renderSystemSpecs(sys, bridge) {
  if (!sys) {
    $('sys-host').textContent = '-';
    $('sys-cpu').textContent = '-';
    $('sys-disk').textContent = '-';
    $('sys-bins').textContent = '-';
    $('sys-reqs').textContent = '-';
    $('sys-retries').textContent = '-';
    return;
  }
  $('sys-host').textContent = `${sys.hostname || '-'} · ${sys.platform || '-'}`;
  $('sys-cpu').textContent = `${sys.cpuCores || 1} core · Load ${(sys.loadAvg || []).join(' / ')}`;
  $('sys-disk').textContent =
    sys.disk?.totalBytes > 0
      ? `${formatBytes(sys.disk.freeBytes)} bebas / ${formatBytes(sys.disk.totalBytes)} (${sys.disk.usedPct}%)`
      : 'Tidak terbaca';
  $('sys-bins').textContent = `Node ${sys.nodeVersion || '-'} · ${sys.ytBin || 'yt-dlp'} · RSS ${sys.processRssMb || 0} MB`;
  $('sys-reqs').textContent = `${bridge?.totalRequests || 0} req · ${bridge?.streamHits || 0} stream · ${bridge?.ytDlpExtracts || 0} ekstrak`;
  $('sys-retries').textContent = `403 Retry: ${bridge?.upstream403Retries || 0} · Gagal Ekstrak: ${bridge?.ytDlpFailures || 0}`;
}

function renderCacheTable(items) {
  const tbody = $('ma-cache-tbody');
  if (!tbody) return;
  tbody.replaceChildren();
  if (!items || items.length === 0) {
    const tr = document.createElement('tr');
    const td = document.createElement('td');
    td.colSpan = 3;
    td.textContent = 'Belum ada URL audio tersimpan di cache memori.';
    tr.appendChild(td);
    tbody.appendChild(tr);
    return;
  }
  for (const item of items) {
    const tr = document.createElement('tr');
    const tdId = document.createElement('td');
    tdId.className = 'tabular';
    tdId.textContent = item.videoId || '-';
    const tdTime = document.createElement('td');
    tdTime.className = 'tabular';
    tdTime.textContent = item.savedAtIso ? new Date(item.savedAtIso).toLocaleTimeString('id-ID') : '-';
    const tdTtl = document.createElement('td');
    tdTtl.className = 'num tabular';
    tdTtl.textContent = formatDurationUptime(item.ttlSec || 0);
    tr.append(tdId, tdTime, tdTtl);
    tbody.appendChild(tr);
  }
}

function renderLogs(telemetry) {
  const policy = telemetry?.logsPolicy;
  if (policy) {
    $('ma-logs-policy').textContent = `Maksimal ${policy.maxEntries} entri · Otomatis bersihkan > ${policy.maxAgeHours} jam · Sudah terbersihkan: ${policy.autoCleanedCount} entri`;
  }

  const filtered = filterAdminLogs(telemetry?.logs || [], {
    level: state.logLevel,
    query: state.logQuery,
  });

  const tbody = $('ma-logs-tbody');
  tbody.replaceChildren();
  if (filtered.length === 0) {
    const tr = document.createElement('tr');
    const td = document.createElement('td');
    td.colSpan = 6;
    td.textContent = 'Tidak ada entri log yang cocok dengan filter.';
    tr.appendChild(td);
    tbody.appendChild(tr);
  } else {
    for (const entry of filtered) {
      const tr = document.createElement('tr');
      const tdTs = document.createElement('td');
      tdTs.className = 'tabular';
      tdTs.textContent = entry.tsIso ? new Date(entry.tsIso).toLocaleTimeString('id-ID') : '-';

      const tdLvl = document.createElement('td');
      tdLvl.textContent = String(entry.level || 'info').toUpperCase();
      tdLvl.className =
        entry.level === 'error'
          ? 'ma-status-danger tabular'
          : entry.level === 'warn'
            ? 'ma-status-warn tabular'
            : 'ma-status-ok tabular';

      const tdCat = document.createElement('td');
      tdCat.className = 'tabular';
      tdCat.textContent = entry.category || '-';

      const tdVid = document.createElement('td');
      tdVid.className = 'tabular';
      tdVid.textContent = entry.videoId || '-';

      const tdLat = document.createElement('td');
      tdLat.className = 'num tabular';
      tdLat.textContent = Number.isFinite(entry.latencyMs) ? `${entry.latencyMs} ms` : '-';

      const tdMsg = document.createElement('td');
      tdMsg.textContent = entry.message || '';

      tr.append(tdTs, tdLvl, tdCat, tdVid, tdLat, tdMsg);
      tbody.appendChild(tr);
    }
  }

  $('ma-tail-bridge').textContent = (telemetry?.systemLogTail?.bridge || []).join('\n') || '(Kosong atau belum ada output)';
  $('ma-tail-cf').textContent = (telemetry?.systemLogTail?.cloudflared || []).join('\n') || '(Kosong atau belum ada output)';
}

function renderCookiesSection(cookies) {
  const parsed = cookies?.parsed;
  const badge = $('cookies-badge');
  if (!cookies || !parsed) {
    badge.textContent = 'Belum terbaca';
    badge.className = 'ma-status-warn tabular';
    $('cookies-path').textContent = '-';
    $('cookies-meta').textContent = '-';
    $('cookies-counts').textContent = '-';
    $('cookies-expiry').textContent = '-';
    $('cookies-keys-ok').textContent = '-';
    $('cookies-keys-missing').textContent = '-';
    return;
  }

  const statusMap = {
    healthy: ['Aktif & Sehat', 'ma-status-ok'],
    expiring_soon: ['Segera Kedaluwarsa', 'ma-status-warn'],
    expired: ['Kedaluwarsa', 'ma-status-danger'],
    incomplete: ['Tidak Lengkap', 'ma-status-danger'],
    missing: ['Belum Ada', 'ma-status-danger'],
  };
  const authAlertEl = $('cookies-auth-alert');
  const authAlert = cookies?.authAlert;
  if (authAlertEl) {
    if (authAlert) {
      const whenText = authAlert.atIso ? new Date(authAlert.atIso).toLocaleTimeString('id-ID') : '';
      const header = [authAlert.title || 'Peringatan Cookies', authAlert.videoId ? `(${authAlert.videoId})` : '', whenText]
        .filter(Boolean)
        .join(' · ');
      authAlertEl.textContent = `${header}\n${authAlert.detail || ''}\nSaran: ${authAlert.hint || 'Perbarui cookies segar dari tab Incognito.'}`;
      authAlertEl.style.whiteSpace = 'pre-line';
      authAlertEl.hidden = false;
    } else {
      authAlertEl.hidden = true;
      authAlertEl.textContent = '';
    }
  }

  if (authAlert && (authAlert.code === 'cookies_rotated' || authAlert.code === 'bot_check' || authAlert.code === 'cookies_missing')) {
    badge.textContent = 'Ditolak YouTube';
    badge.className = 'ma-status-danger tabular';
  } else if (authAlert && authAlert.code === 'rate_limited') {
    badge.textContent = 'Limit HTTP 429';
    badge.className = 'ma-status-warn tabular';
  } else {
    const [label, cls] = statusMap[parsed.status] || ['Tidak Diketahui', 'ma-status-warn'];
    badge.textContent = label;
    badge.className = `${cls} tabular`;
  }

  $('cookies-path').textContent = cookies.path || 'Belum terdeteksi';
  $('cookies-meta').textContent = cookies.sizeBytes
    ? `${formatBytes(cookies.sizeBytes)} · ${new Date(cookies.updatedAtIso).toLocaleString('id-ID')}`
    : '-';
  $('cookies-counts').textContent = `${parsed.totalCookies || 0} total · ${parsed.youtubeCookies || 0} YouTube/Google`;
  $('cookies-expiry').textContent =
    parsed.daysRemaining !== null && parsed.daysRemaining !== undefined
      ? `${parsed.daysRemaining} hari (${new Date(parsed.earliestExpiryIso).toLocaleDateString('id-ID')})`
      : 'Session / Tidak ada exp';
  $('cookies-keys-ok').textContent = (parsed.criticalCookiesPresent || []).join(', ') || 'Tidak ada';
  $('cookies-keys-missing').textContent = (parsed.missingCriticalCookies || []).join(', ') || 'Semua lengkap';
}

function renderRoutingButtons(mode) {
  const isBypass = mode === 'fallback_only';
  $('ma-route-auto-btn')?.classList.toggle('is-primary', !isBypass);
  $('ma-route-auto-btn')?.classList.toggle('ma-btn-primary', !isBypass);
  $('ma-route-bypass-btn')?.classList.toggle('ma-btn-primary', isBypass);
}

function renderSecuritySection(sec = {}) {
  const badge = $('ma-sec-badge');
  const hasCustom = Boolean(sec.hasCustomPassword);
  if (badge) {
    badge.textContent = hasCustom ? 'Password Kustom Aktif' : 'Secret Server';
    badge.className = `${hasCustom ? 'ma-status-ok' : 'ma-status-warn'} tabular`;
  }
  if ($('ma-sec-mode')) $('ma-sec-mode').textContent = hasCustom ? 'Aktif (PBKDF2)' : 'Belum diatur';
  if ($('ma-sec-updated')) {
    $('ma-sec-updated').textContent = sec.customPasswordUpdatedAt
      ? new Date(sec.customPasswordUpdatedAt).toLocaleString('id-ID')
      : '-';
  }
  if ($('ma-sec-recovery')) {
    $('ma-sec-recovery').textContent = sec.hasEnvRecoverySecret ? 'Tersedia (Backup)' : 'Belum ada';
  }
  if ($('ma-sec-kv')) {
    $('ma-sec-kv').textContent = sec.kvBound ? 'STORE_ACCESS_KV aktif' : 'Sementara (memori)';
  }
  const resetWrap = $('ma-pw-reset-wrap');
  if (resetWrap) resetWrap.hidden = !(hasCustom && sec.hasEnvRecoverySecret);
}

function bindEvents() {
  $('ma-toggle-secret-btn')?.addEventListener('click', () => {
    const inp = $('ma-auth-secret');
    const btn = $('ma-toggle-secret-btn');
    if (!inp || !btn) return;
    const isPass = inp.type === 'password';
    inp.type = isPass ? 'text' : 'password';
    btn.textContent = isPass ? 'Sembunyi' : 'Lihat';
  });

  $('ma-auth-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const errEl = $('ma-auth-error');
    errEl.hidden = true;
    const secret = ($('ma-auth-secret')?.value || '').trim();
    if (!secret) return;

    const btn = $('ma-auth-submit');
    btn.disabled = true;
    const action = state.needsBootstrapClaim ? 'claim' : 'login';
    const res = await apiRequest(action, {
      method: 'POST',
      body: { password: secret },
      skipAuth: true,
    });
    btn.disabled = false;

    if (!res.ok) {
      errEl.textContent =
        res.data?.error ||
        (res.data?.reason === 'rate_limited'
          ? `Terlalu banyak percobaan gagal. Coba lagi dalam ${res.data?.retryAfterSec || 60} detik.`
          : 'Kunci akses tidak cocok.');
      errEl.hidden = false;
      return;
    }

    $('ma-auth-secret').value = '';
    state.authenticated = true;
    state.needsBootstrapClaim = false;
    enterWorkspace(res.data?.actor);
  });

  $('ma-lock-btn')?.addEventListener('click', () => lockSession('Kamu telah keluar dari konsol.', { callServer: true }));

  document.querySelectorAll('[data-tab]').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });

  document.querySelectorAll('#ma-chart-series-tabs [data-series]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.chartSeries = btn.dataset.series;
      document.querySelectorAll('#ma-chart-series-tabs [data-series]').forEach((b) => {
        b.classList.toggle('is-active', b === btn);
      });
      renderChart();
    });
  });

  $('ma-poll-select')?.addEventListener('change', (e) => {
    state.pollMs = Number(e.target.value) || 0;
    startPolling();
  });

  $('ma-refresh-btn')?.addEventListener('click', () => fetchTelemetry());
  $('ma-ping-btn')?.addEventListener('click', () => fetchTelemetry({ pingOnly: true }));

  $('ma-log-search')?.addEventListener('input', (e) => {
    state.logQuery = e.target.value || '';
    if (state.latestPayload?.telemetry) renderLogs(state.latestPayload.telemetry);
  });

  document.querySelectorAll('#ma-log-level-tabs [data-level]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.logLevel = btn.dataset.level;
      document.querySelectorAll('#ma-log-level-tabs [data-level]').forEach((b) => {
        b.classList.toggle('is-active', b === btn);
      });
      if (state.latestPayload?.telemetry) renderLogs(state.latestPayload.telemetry);
    });
  });

  $('ma-clear-logs-btn')?.addEventListener('click', async () => {
    const res = await apiRequest('logs-clear', { method: 'POST', body: {} });
    showToast(res.ok ? `Berhasil bersihkan ${res.data.cleared || 0} log.` : res.data?.error || 'Gagal membersihkan log.');
    fetchTelemetry({ silent: true });
  });

  const handleClearCache = async () => {
    const res = await apiRequest('cache-clear', { method: 'POST', body: {} });
    showToast(res.ok ? `Cache audio dibersihkan (${res.data.cleared || 0} entri).` : res.data?.error || 'Gagal hapus cache.');
    fetchTelemetry({ silent: true });
  };
  $('ma-clear-cache-btn-1')?.addEventListener('click', handleClearCache);
  $('ma-clear-cache-btn-2')?.addEventListener('click', handleClearCache);

  const formatCookiesPreviewLabel = (check, readyVerb = 'Format valid') => {
    const fmtLabel =
      check.detectedFormat === 'json'
        ? 'JSON Cookie-Editor → Netscape'
        : check.detectedFormat === 'header'
          ? 'Header Cookie: → Netscape'
          : 'Netscape .txt';
    const base = `${readyVerb} [${fmtLabel}] (${check.totalCookies} entri · ${check.ytCount} YouTube)`;
    return check.warning ? `${base} — ${check.warning}` : base;
  };

  $('ma-cookie-file')?.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const text = await file.text();
    $('ma-cookies-textarea').value = text;
    const check = validateCookiesUploadClient(text);
    $('ma-cookie-preview-status').textContent = check.valid
      ? formatCookiesPreviewLabel(check, 'Siap disimpan')
      : check.error;
  });

  $('ma-cookies-textarea')?.addEventListener('input', (e) => {
    const val = e.target.value || '';
    if (!val.trim()) {
      $('ma-cookie-preview-status').textContent = '';
      return;
    }
    const check = validateCookiesUploadClient(val);
    $('ma-cookie-preview-status').textContent = check.valid
      ? formatCookiesPreviewLabel(check, 'Format valid')
      : check.error;
  });

  $('ma-cookies-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const raw = ($('ma-cookies-textarea')?.value || '').trim();
    const converted = normalizeCookiesInputToNetscape(raw);
    if (!converted.ok) {
      showToast(converted.error);
      return;
    }
    const btn = $('ma-save-cookies-btn');
    btn.disabled = true;
    const res = await apiRequest('cookies', {
      method: 'POST',
      body: { cookiesText: converted.netscapeText },
    });
    btn.disabled = false;
    if (res.ok) {
      $('ma-cookies-textarea').value = '';
      const fmtSuffix =
        converted.format === 'json'
          ? ' (dikonversi dari JSON)'
          : converted.format === 'header'
            ? ' (dikonversi dari header Cookie:)'
            : '';
      $('ma-cookie-preview-status').textContent = `Cookies berhasil diperbarui di VPS${fmtSuffix}.`;
      showToast(`Cookies baru disimpan${fmtSuffix} dan cache lama dibersihkan.`);
      fetchTelemetry({ silent: true });
    } else {
      showToast(res.data?.error || 'Gagal menyimpan cookies.');
    }
  });

  $('ma-probe-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const vid = parseVideoIdOrUrl($('ma-probe-input')?.value || '') || ($('ma-probe-input')?.value || '').trim();
    const resBox = $('ma-probe-result');
    resBox.hidden = false;
    resBox.textContent = 'Menguji ekstraksi yt-dlp & upstream YouTube via Cloudflare Tunnel...';
    const btn = $('ma-probe-btn');
    btn.disabled = true;
    const res = await apiRequest('test-extract', { method: 'POST', body: { videoId: vid } });
    btn.disabled = false;
    resBox.style.whiteSpace = 'pre-line';
    if (res.ok) {
      const warpTag = res.data.viaWarp
        ? res.data.authAlert?.code
          ? ' · via WARP (cookies ditolak)'
          : ' · via WARP'
        : '';
      const alertLine =
        res.data.viaWarp && res.data.authAlert?.hint
          ? `\nCatatan: ${res.data.authAlert.hint}`
          : '';
      resBox.textContent = `SUKSES (${res.data.videoId}${warpTag}): yt-dlp ${res.data.extractMs} ms · Upstream HTTP ${res.data.upstreamStatus} (${res.data.upstreamMs} ms) · Edge-VPS ${res.data.edgeToVpsMs} ms · ${res.data.mime}${alertLine}`;
    } else {
      const heading = res.data?.errorTitle ? `GAGAL [${res.data.errorTitle}]` : 'GAGAL';
      const detail = res.data?.error || `HTTP ${res.status || 0} (Ekstraksi gagal)`;
      const hintLine = res.data?.hint ? `\nSaran: ${res.data.hint}` : '';
      resBox.textContent = `${heading}: ${detail}${hintLine}`;
    }
    fetchTelemetry({ silent: true });
  });

  $('ma-play-probe-btn')?.addEventListener('click', async () => {
    const vid = parseVideoIdOrUrl($('ma-probe-input')?.value || '');
    if (!vid) {
      showToast('Masukkan URL YouTube atau Video ID 11 karakter yang valid.');
      return;
    }
    const res = await apiRequest('probe-stream-url', { method: 'POST', body: { videoId: vid } });
    if (!res.ok || !res.data?.streamUrl) {
      showToast(res.data?.error || 'Gagal membuat URL probe.');
      return;
    }
    const audio = $('ma-probe-audio');
    audio.hidden = false;
    audio.src = res.data.streamUrl;
    audio.play().catch(() => {});
  });

  const setRoutingMode = async (mode) => {
    const res = await apiRequest('routing', { method: 'POST', body: { mode } });
    if (res.ok) {
      renderRoutingButtons(mode);
      showToast(
        mode === 'fallback_only'
          ? 'Website dialihkan ke fallback sementara.'
          : 'Website kembali memakai Bridge VPS + failover otomatis.'
      );
      fetchTelemetry({ silent: true });
    } else {
      showToast(res.data?.error || 'Gagal mengubah mode rute.');
    }
  };
  $('ma-route-auto-btn')?.addEventListener('click', () => setRoutingMode('auto'));
  $('ma-route-bypass-btn')?.addEventListener('click', () => setRoutingMode('fallback_only'));

  const triggerRestart = async (mode) => {
    const feedback = $('ma-ops-feedback');
    feedback.hidden = false;
    feedback.textContent = mode === 'bridge' ? 'Mengirim sinyal restart Bridge Node...' : 'Mengirim sinyal restart VPS...';
    const res = await apiRequest('restart', { method: 'POST', body: { mode } });
    feedback.textContent = res.data?.message || res.data?.error || 'Perintah selesai.';
    showToast(res.ok ? 'Perintah restart terkirim.' : res.data?.message || 'Periksa pengaturan restart.');
    if (res.ok && mode === 'bridge') {
      setTimeout(() => fetchTelemetry({ silent: true }), 2500);
    }
  };
  $('ma-restart-bridge-btn')?.addEventListener('click', () => triggerRestart('bridge'));
  $('ma-restart-vps-btn')?.addEventListener('click', () => triggerRestart('vps'));

  const copyCode = async (elId, label) => {
    const txt = $(elId)?.textContent || '';
    try {
      await navigator.clipboard.writeText(txt);
      showToast(`${label} disalin ke clipboard.`);
    } catch {
      showToast('Gagal menyalin otomatis, blok teks lalu tekan Ctrl+C.');
    }
  };
  $('ma-copy-startup-btn')?.addEventListener('click', () => copyCode('ma-startup-code', 'Perintah Startup'));
  $('ma-copy-migrate-btn')?.addEventListener('click', () => copyCode('ma-migrate-code', 'Perintah Migrasi'));

  document.querySelectorAll('[data-toggle-pw]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = $(btn.dataset.togglePw);
      if (!target) return;
      const isPass = target.type === 'password';
      target.type = isPass ? 'text' : 'password';
      btn.textContent = isPass ? 'Sembunyi' : 'Lihat';
    });
  });

  $('ma-pw-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const feedback = $('ma-pw-feedback');
    const currentPassword = ($('ma-pw-current')?.value || '').trim();
    const newPassword = ($('ma-pw-new')?.value || '').trim();
    const confirmPassword = ($('ma-pw-confirm')?.value || '').trim();
    feedback.hidden = false;

    if (newPassword.length < 8) {
      feedback.textContent = 'Password baru minimal 8 karakter.';
      return;
    }
    if (newPassword !== confirmPassword) {
      feedback.textContent = 'Konfirmasi password baru tidak cocok.';
      return;
    }

    const btn = $('ma-pw-submit-btn');
    btn.disabled = true;
    const res = await apiRequest('password-change', {
      method: 'POST',
      body: { currentPassword, newPassword, confirmPassword },
    });
    btn.disabled = false;

    if (!res.ok) {
      feedback.textContent = res.data?.error || 'Gagal mengganti password.';
      showToast(feedback.textContent);
      return;
    }

    if (res.data?.actor) {
      state.actor = res.data.actor;
      if ($('ma-meta-actor')) $('ma-meta-actor').textContent = state.actor;
    }
    if (res.data?.security) renderSecuritySection(res.data.security);

    $('ma-pw-current').value = '';
    $('ma-pw-new').value = '';
    $('ma-pw-confirm').value = '';
    feedback.textContent = res.data?.message || 'Password admin berhasil diperbarui.';
    showToast('Password admin berhasil diperbarui.');
  });

  $('ma-pw-reset-btn')?.addEventListener('click', async () => {
    const feedback = $('ma-pw-feedback');
    const currentPassword = ($('ma-pw-current')?.value || '').trim();
    feedback.hidden = false;
    if (!currentPassword) {
      feedback.textContent = 'Masukkan password saat ini atau secret server di kolom pertama untuk mereset.';
      $('ma-pw-current')?.focus();
      return;
    }

    const btn = $('ma-pw-reset-btn');
    btn.disabled = true;
    const res = await apiRequest('password-reset', {
      method: 'POST',
      body: { currentPassword },
    });
    btn.disabled = false;

    if (!res.ok) {
      feedback.textContent = res.data?.error || 'Gagal mereset password kustom.';
      showToast(feedback.textContent);
      return;
    }

    if (res.data?.actor) {
      state.actor = res.data.actor;
      if ($('ma-meta-actor')) $('ma-meta-actor').textContent = state.actor;
    }
    if (res.data?.security) renderSecuritySection(res.data.security);
    $('ma-pw-current').value = '';
    feedback.textContent = res.data?.message || 'Password kustom berhasil dihapus.';
    showToast('Password dikembalikan ke secret server.');
  });
}

initTheme();
bindEvents();
refreshAuthStatus();
