/**
 * Manifestudio Temp Mail UI Controller (v150)
 *
 * Domain: myrantau.my.id (receive-only, 14-day retention via Cloudflare Email Routing + D1)
 * Features:
 *  - Custom prefix input before @ + instant random generator
 *  - Up to 5 saved owned inboxes restored securely via HttpOnly cookie
 *  - Mode switcher: Tampilan Penuh Email (plain text + sandboxed HTML iframe) & Hanya OTP
 *  - Auto-refresh every 10s when tab is active (stops when hidden or unmounted)
 *  - Localhost-only UI preview seed when D1 backend is unavailable (never shown on production domain)
 */

import {
  TEMPMAIL_CONSTANTS,
  buildSandboxedEmailSrcDoc,
  escapeHtml,
  extractDomainFromAddress,
  formatFullDateId,
  formatRelativeTimeId,
  formatRemainingExpiry,
  generateRandomPrefix,
  normalizeDomain,
  normalizePrefixInput,
  parseAllowedDomains,
  validateCustomPrefix,
} from './tempmail-logic.js?v=158';

const API_BASE = '/api/tempmail';
const POLL_INTERVAL_MS = 10_000;
const CSS_HREF = './css/tempmail.css?v=158';

function ensureStylesheetLoaded() {
  if (typeof document === 'undefined') return;
  if (document.querySelector('link[data-tempmail-css]')) return;
  const link = document.createElement('link');
  link.rel = 'stylesheet';
  link.href = CSS_HREF;
  link.setAttribute('data-tempmail-css', '1');
  document.head.appendChild(link);
}

function isLocalDevHost() {
  if (typeof window === 'undefined') return false;
  const host = String(window.location.hostname || '').toLowerCase();
  return host === 'localhost' || host === '127.0.0.1';
}

function buildLocalPreviewMessages(address) {
  const nowSec = Math.floor(Date.now() / 1000);
  const exp = nowSec + TEMPMAIL_CONSTANTS.retentionSec;
  return [
    {
      id: 'preview_otp_1',
      address,
      fromName: 'Verifikasi Akun',
      fromAddr: 'no-reply@contoh-layanan.id',
      toAddr: address,
      subject: 'Kode OTP Verifikasi Anda: 482-915',
      textBody:
        'Halo,\n\nKode OTP verifikasi masuk Anda adalah 482-915.\nKode ini berlaku selama 5 menit. Jangan bagikan kode ini kepada siapa pun.\n\nSalam,\nTim Keamanan',
      htmlBodySafe:
        '<div style="font-family:sans-serif"><h3 style="margin-top:0">Verifikasi Masuk</h3><p>Gunakan kode OTP berikut untuk menyelesaikan verifikasi:</p><p style="font-size:24px;font-weight:700;letter-spacing:4px">482-915</p><p style="color:#64748b">Berlaku selama 5 menit.</p></div>',
      otpCode: '482-915',
      sizeBytes: 642,
      receivedAt: nowSec - 95,
      expiresAt: exp,
    },
    {
      id: 'preview_full_2',
      address,
      fromName: 'Buletin Komunitas',
      fromAddr: 'info@komunitas-contoh.id',
      toAddr: address,
      subject: 'Selamat datang! Ringkasan fitur mingguan',
      textBody:
        'Terima kasih telah bergabung!\n\nBerikut beberapa pembaruan pekan ini:\n- Kecepatan sinkronisasi meningkat\n- Dukungan tampilan gelap otomatis\n- Arsip pesan otomatis terhapus setelah 14 hari.\n\nKunjungi panduan lengkap kami kapan saja.',
      htmlBodySafe:
        '<div style="font-family:sans-serif"><h3 style="margin-top:0">Selamat datang!</h3><p>Berikut ringkasan pembaruan pekan ini:</p><ul><li>Kecepatan sinkronisasi meningkat</li><li>Dukungan tampilan gelap otomatis</li><li>Arsip pesan otomatis terhapus setelah <strong>14 hari</strong></li></ul><p><span style="display:inline-block;padding:2px 6px;border:1px dashed #94a3b8;border-radius:4px;font-size:11px;color:#64748b;">[Gambar luar diblokir: banner]</span></p></div>',
      otpCode: '',
      sizeBytes: 1204,
      receivedAt: nowSec - 3420,
      expiresAt: exp,
    },
  ];
}

export function createTempMailController({ onToast = () => {} } = {}) {
  const state = {
    domain: TEMPMAIL_CONSTANTS.defaultDomain,
    domains: [...TEMPMAIL_CONSTANTS.defaultDomains],
    selectedDomain: TEMPMAIL_CONSTANTS.defaultDomain,
    retentionDays: TEMPMAIL_CONSTANTS.retentionDays,
    dbBound: true,
    localDemoMode: false,
    initialized: false,
    loadingConfig: false,
    creating: false,
    refreshing: false,
    prefixInput: '',
    error: '',
    activeInbox: null,
    savedInboxes: [],
    messages: [],
    selectedMsgId: '',
    viewMode: 'full', // 'full' | 'otp'
    bodyFormat: 'text', // 'text' | 'html'
    lastCheckedText: '',
  };

  let containerEl = null;
  let pollTimer = null;
  let visibilityHandler = null;
  let isMounted = false;

  async function copyText(text, okMsg = 'Berhasil disalin!') {
    try {
      await navigator.clipboard.writeText(text);
      onToast(okMsg);
    } catch {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
      onToast(okMsg);
    }
  }

  async function apiCall(action, { method = 'GET', query = '', body = null } = {}) {
    const headers = {
      [TEMPMAIL_CONSTANTS.csrfHeaderName]: TEMPMAIL_CONSTANTS.csrfHeaderValue,
    };
    if (body && method !== 'GET') {
      headers['Content-Type'] = 'application/json';
    }
    const qs = query ? `&${query}` : '';
    const res = await fetch(`${API_BASE}?action=${encodeURIComponent(action)}${qs}`, {
      method,
      headers,
      credentials: 'include',
      cache: 'no-store',
      body: body && method !== 'GET' ? JSON.stringify(body) : undefined,
    });
    const data = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
    return { status: res.status, ok: res.ok && data?.ok !== false, data };
  }

  function isDarkThemeActive() {
    return document.documentElement.getAttribute('data-theme') !== 'light';
  }

  function stopPolling() {
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  }

  function startPolling() {
    stopPolling();
    pollTimer = setInterval(() => {
      if (!isMounted || document.hidden || !state.activeInbox) return;
      if (state.localDemoMode || !state.dbBound) return;
      refreshMessages({ silent: true });
    }, POLL_INTERVAL_MS);
  }

  async function loadConfig() {
    state.loadingConfig = true;
    state.error = '';
    render();
    try {
      const res = await apiCall('config');
      if (!res.ok || res.status === 404) {
        throw new Error('offline');
      }
      state.domains = parseAllowedDomains(res.data.domains, res.data.domain || TEMPMAIL_CONSTANTS.defaultDomain);
      state.domain = normalizeDomain(res.data.domain || state.domains[0] || TEMPMAIL_CONSTANTS.defaultDomain);
      if (!state.domains.includes(state.selectedDomain)) {
        state.selectedDomain = state.domain;
      }
      state.retentionDays = Number(res.data.retentionDays) || TEMPMAIL_CONSTANTS.retentionDays;
      state.dbBound = Boolean(res.data.dbBound);
      state.localDemoMode = false;
      state.activeInbox = res.data.activeInbox || null;
      state.savedInboxes = Array.isArray(res.data.savedInboxes) ? res.data.savedInboxes : [];
      if (state.activeInbox) {
        const [activePrefix, activeDom] = String(state.activeInbox.address || '').split('@');
        state.prefixInput = activePrefix || '';
        if (activeDom && state.domains.includes(activeDom.toLowerCase())) {
          state.selectedDomain = activeDom.toLowerCase();
        }
        await refreshMessages({ silent: true });
      }
    } catch {
      if (isLocalDevHost()) {
        // Local UI verification preview only (never used on live production domain)
        const nowSec = Math.floor(Date.now() / 1000);
        const demoAddr = `senja4821@${state.selectedDomain}`;
        state.dbBound = false;
        state.localDemoMode = true;
        state.activeInbox = {
          address: demoAddr,
          createdAt: nowSec - 3500,
          expiresAt: nowSec + TEMPMAIL_CONSTANTS.retentionSec - 3500,
        };
        state.savedInboxes = [state.activeInbox];
        state.prefixInput = 'senja4821';
        state.messages = buildLocalPreviewMessages(demoAddr);
        state.selectedMsgId = state.messages[0]?.id || '';
        state.lastCheckedText = 'Pratinjau lokal';
      } else {
        state.dbBound = false;
        state.localDemoMode = false;
      }
    } finally {
      state.loadingConfig = false;
      state.initialized = true;
      if (isMounted) render();
    }
    // Deep link support: ?tab=tempmail&inbox=pelangi7755 or ?tab=tempmail&inbox=pelangi7755@hoyongmamsangu.cv
    if (typeof window !== 'undefined' && (state.dbBound || state.localDemoMode)) {
      const qs = new URLSearchParams(window.location.search);
      const rawDeep = String(qs.get('inbox') || '').trim().toLowerCase();
      if (rawDeep) {
        const deepDom = extractDomainFromAddress(rawDeep);
        const deepPrefix = normalizePrefixInput(rawDeep);
        const targetDom = deepDom && state.domains.includes(deepDom) ? deepDom : state.selectedDomain;
        const targetAddr = deepPrefix ? `${deepPrefix}@${targetDom}` : '';
        if (targetAddr && (!state.activeInbox || state.activeInbox.address !== targetAddr)) {
          state.selectedDomain = targetDom;
          state.prefixInput = deepPrefix;
          await createOrClaimInbox(deepPrefix, { fromDeepLink: true, targetDomain: targetDom });
        }
      }
    }
  }

  function formatInboxQueryToken(address = '') {
    const clean = String(address || '').trim().toLowerCase();
    const [prefix, addrDomain] = clean.split('@');
    if (!prefix) return '';
    if (addrDomain && addrDomain !== state.domain) {
      return `${prefix}@${addrDomain}`;
    }
    return prefix;
  }

  function syncInboxQueryParam(address = '') {
    if (typeof window === 'undefined' || !address) return;
    try {
      const url = new URL(window.location.href);
      const token = formatInboxQueryToken(address);
      if (token) url.searchParams.set('inbox', token);
      window.history.replaceState(window.history.state, '', url.toString());
    } catch {
      // ignore history errors
    }
  }

  function buildShareableInboxUrl(address = '') {
    const token = formatInboxQueryToken(address);
    if (!token || typeof window === 'undefined') return '';
    const url = new URL(window.location.href);
    url.searchParams.set('tab', 'tempmail');
    url.searchParams.set('inbox', token);
    return url.toString();
  }

  async function createOrClaimInbox(rawPrefix = '', { fromDeepLink = false, targetDomain = '' } = {}) {
    state.error = '';
    const trimmed = String(rawPrefix || '').trim();
    const chosenDomain =
      targetDomain && state.domains.includes(targetDomain)
        ? targetDomain
        : state.domains.includes(state.selectedDomain)
        ? state.selectedDomain
        : state.domain;
    state.selectedDomain = chosenDomain;
    let finalPrefix = '';
    if (trimmed) {
      const check = validateCustomPrefix(normalizePrefixInput(trimmed));
      if (!check.ok) {
        state.error = check.error;
        render();
        return;
      }
      finalPrefix = check.prefix;
    } else {
      finalPrefix = generateRandomPrefix();
      state.prefixInput = finalPrefix;
    }

    if (state.localDemoMode) {
      const nowSec = Math.floor(Date.now() / 1000);
      const addr = `${finalPrefix}@${chosenDomain}`;
      const inbox = {
        address: addr,
        createdAt: nowSec,
        expiresAt: nowSec + TEMPMAIL_CONSTANTS.retentionSec,
        shared: true,
      };
      state.activeInbox = inbox;
      state.savedInboxes = [inbox, ...state.savedInboxes.filter((x) => x.address !== addr)].slice(
        0,
        TEMPMAIL_CONSTANTS.maxSavedInboxes
      );
      state.prefixInput = finalPrefix;
      state.messages = buildLocalPreviewMessages(addr);
      state.selectedMsgId = state.messages[0]?.id || '';
      syncInboxQueryParam(addr);
      onToast(`Inbox pratinjau ${addr} aktif.`);
      render();
      return;
    }

    if (!state.dbBound) {
      state.error = 'Database TEMPMAIL_DB belum terhubung di Cloudflare Pages.';
      render();
      return;
    }

    state.creating = true;
    render();
    try {
      const res = await apiCall('create', {
        method: 'POST',
        body: { prefix: finalPrefix, domain: chosenDomain },
      });
      if (!res.ok) {
        state.error = res.data?.error || 'Gagal membuka inbox sementara.';
        return;
      }
      const inbox = res.data.inbox;
      state.activeInbox = inbox;
      const [inboxPrefix, inboxDom] = String(inbox.address || '').split('@');
      state.prefixInput = inboxPrefix || finalPrefix;
      if (inboxDom && state.domains.includes(inboxDom.toLowerCase())) {
        state.selectedDomain = inboxDom.toLowerCase();
      }
      state.savedInboxes = [
        inbox,
        ...state.savedInboxes.filter((x) => x.address !== inbox.address),
      ].slice(0, TEMPMAIL_CONSTANTS.maxSavedInboxes);
      state.selectedMsgId = '';
      syncInboxQueryParam(inbox.address);
      if (!fromDeepLink) {
        onToast(
          res.data.reused
            ? `Inbox bersama ${inbox.address} dibuka!`
            : `Inbox publik ${inbox.address} siap dipakai (aktif ${state.retentionDays} hari)!`
        );
      }
      await refreshMessages({ silent: true });
    } catch {
      state.error = 'Koneksi sedang bermasalah. Silakan coba lagi.';
    } finally {
      state.creating = false;
      if (isMounted) render();
    }
  }

  async function switchInbox(address) {
    if (!address || address === state.activeInbox?.address) return;
    if (state.localDemoMode) {
      const found = state.savedInboxes.find((x) => x.address === address);
      if (found) {
        state.activeInbox = found;
        const [prefix, dom] = String(address).split('@');
        state.prefixInput = prefix || '';
        if (dom && state.domains.includes(dom.toLowerCase())) state.selectedDomain = dom.toLowerCase();
        state.messages = buildLocalPreviewMessages(address);
        state.selectedMsgId = state.messages[0]?.id || '';
        syncInboxQueryParam(address);
        render();
      }
      return;
    }
    const res = await apiCall('switch', { method: 'POST', body: { address } });
    if (!res.ok) {
      onToast(res.data?.error || 'Gagal berpindah inbox.');
      return;
    }
    state.activeInbox = res.data.inbox;
    const [prefix, dom] = String(address).split('@');
    state.prefixInput = prefix || '';
    if (dom && state.domains.includes(dom.toLowerCase())) state.selectedDomain = dom.toLowerCase();
    state.selectedMsgId = '';
    syncInboxQueryParam(address);
    await refreshMessages({ silent: false });
  }

  async function refreshMessages({ silent = false } = {}) {
    if (!state.activeInbox || state.localDemoMode || !state.dbBound) {
      if (state.localDemoMode && !silent) {
        state.lastCheckedText = `Diperbarui ${new Date().toLocaleTimeString('id-ID')}`;
        onToast('Inbox diperbarui.');
        render();
      }
      return;
    }
    if (!silent) {
      state.refreshing = true;
      render();
    }
    try {
      const res = await apiCall('messages', {
        query: `address=${encodeURIComponent(state.activeInbox.address)}`,
      });
      if (!res.ok) {
        if (!silent) state.error = res.data?.error || 'Gagal memuat pesan masuk.';
        return;
      }
      const nextList = Array.isArray(res.data.messages) ? res.data.messages : [];
      state.messages = nextList;
      if (!nextList.some((m) => m.id === state.selectedMsgId)) {
        state.selectedMsgId = nextList[0]?.id || '';
      }
      state.lastCheckedText = `Dicek ${new Date().toLocaleTimeString('id-ID', {
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
      })}`;
      if (!silent) onToast(nextList.length ? `${nextList.length} email dimuat.` : 'Belum ada email baru.');
    } catch {
      if (!silent) state.error = 'Gagal menghubungi server email.';
    } finally {
      state.refreshing = false;
      if (isMounted) render();
    }
  }

  async function deleteMessage(msgId) {
    if (!msgId || !state.activeInbox) return;
    if (state.localDemoMode) {
      state.messages = state.messages.filter((m) => m.id !== msgId);
      if (state.selectedMsgId === msgId) state.selectedMsgId = state.messages[0]?.id || '';
      onToast('Pesan dihapus.');
      render();
      return;
    }
    const res = await apiCall('delete-message', {
      method: 'POST',
      body: { address: state.activeInbox.address, messageId: msgId },
    });
    if (!res.ok) {
      onToast(res.data?.error || 'Gagal menghapus pesan.');
      return;
    }
    state.messages = state.messages.filter((m) => m.id !== msgId);
    if (state.selectedMsgId === msgId) state.selectedMsgId = state.messages[0]?.id || '';
    onToast('Email berhasil dihapus.');
    render();
  }

  async function clearInbox() {
    if (!state.activeInbox || state.messages.length === 0) return;
    if (state.localDemoMode) {
      state.messages = [];
      state.selectedMsgId = '';
      onToast('Semua email di inbox dibersihkan.');
      render();
      return;
    }
    const res = await apiCall('clear-inbox', {
      method: 'POST',
      body: { address: state.activeInbox.address },
    });
    if (!res.ok) {
      onToast(res.data?.error || 'Gagal membersihkan inbox.');
      return;
    }
    state.messages = [];
    state.selectedMsgId = '';
    onToast('Seluruh pesan di inbox berhasil dihapus.');
    render();
  }

  function renderOtpOnlyView() {
    if (state.messages.length === 0) {
      return `
        <div class="tm-empty">
          <svg width="36" height="36" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect width="18" height="11" x="3" y="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>
          <h4>Menunggu kode OTP masuk</h4>
          <p>Kirim email verifikasi ke alamat aktif di atas. Mode ini otomatis mengekstrak kode OTP agar bisa langsung disalin sekali klik.</p>
        </div>
      `;
    }

    const otpMessages = state.messages.filter((m) => Boolean(m.otpCode));
    const listToShow = otpMessages.length > 0 ? otpMessages : state.messages;

    return `
      ${
        otpMessages.length === 0
          ? `<p class="tm-card-sub" style="margin-bottom:0.7rem;">Belum ada email yang memuat kode OTP. Menampilkan ${listToShow.length} email terbaru.</p>`
          : ''
      }
      <div class="tm-otp-grid" data-testid="tempmail-otp-grid">
        ${listToShow
          .map((m) => {
            const sender = m.fromName || m.fromAddr || 'Pengirim tidak dikenal';
            return `
              <article class="tm-otp-card ${m.otpCode ? 'has-otp' : ''}">
                <div>
                  <div class="tm-otp-head">
                    <span class="tm-otp-sender">${escapeHtml(sender)}</span>
                    <span class="tm-otp-time">${escapeHtml(formatRelativeTimeId(m.receivedAt))}</span>
                  </div>
                  <div class="tm-otp-subject">${escapeHtml(m.subject)}</div>
                </div>
                ${
                  m.otpCode
                    ? `
                      <div class="tm-otp-code-box">
                        <span class="tm-otp-code" data-testid="tempmail-otp-code">${escapeHtml(m.otpCode)}</span>
                        <button type="button" class="btn btn-primary btn-sm" data-tm-copy-otp="${escapeHtml(m.otpCode)}" aria-label="Salin OTP ${escapeHtml(m.otpCode)}">
                          Salin OTP
                        </button>
                      </div>
                    `
                    : `<div class="tm-otp-none">Tidak ditemukan kode OTP otomatis di email ini.</div>`
                }
                <div class="tm-otp-foot">
                  <button type="button" class="btn btn-ghost btn-sm" data-tm-open-full="${escapeHtml(m.id)}">
                    Baca Email Penuh
                  </button>
                  <button type="button" class="btn btn-ghost btn-sm" data-tm-del-msg="${escapeHtml(m.id)}" aria-label="Hapus email ${escapeHtml(m.subject)}">
                    Hapus
                  </button>
                </div>
              </article>
            `;
          })
          .join('')}
      </div>
    `;
  }

  function renderFullEmailView() {
    if (state.messages.length === 0) {
      return `
        <div class="tm-empty">
          <svg width="36" height="36" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect width="20" height="16" x="2" y="4" rx="2"/><path d="m22 7-8.97 5.7a1.94 1.94 0 0 1-2.06 0L2 7"/></svg>
          <h4>Inbox masih kosong</h4>
          <p>Gunakan alamat <strong>${escapeHtml(state.activeInbox?.address || `@${state.domain}`)}</strong> untuk mendaftar atau menerima verifikasi. Inbox mengecek otomatis setiap 10 detik.</p>
        </div>
      `;
    }

    const activeMsg = state.messages.find((m) => m.id === state.selectedMsgId) || state.messages[0];
    const hasHtml = Boolean(activeMsg?.htmlBodySafe);
    const showHtml = hasHtml && state.bodyFormat === 'html';
    const srcDoc = showHtml
      ? buildSandboxedEmailSrcDoc(activeMsg.htmlBodySafe, { isDark: isDarkThemeActive() })
      : '';

    return `
      <div class="tm-split" data-testid="tempmail-full-split">
        <div class="tm-msg-list" role="list" aria-label="Daftar email masuk">
          ${state.messages
            .map((m) => {
              const selected = activeMsg && m.id === activeMsg.id;
              const sender = m.fromName || m.fromAddr || 'Pengirim';
              return `
                <button
                  type="button"
                  role="listitem"
                  class="tm-msg-item ${selected ? 'is-selected' : ''}"
                  data-tm-select-msg="${escapeHtml(m.id)}"
                  aria-current="${selected ? 'true' : 'false'}"
                >
                  <div class="tm-msg-item-top">
                    <span class="tm-msg-sender">${escapeHtml(sender)}</span>
                    <span class="tm-msg-time">${escapeHtml(formatRelativeTimeId(m.receivedAt))}</span>
                  </div>
                  <div class="tm-msg-subject">${escapeHtml(m.subject)}</div>
                  ${m.otpCode ? `<span class="tm-msg-otp-inline">OTP: ${escapeHtml(m.otpCode)}</span>` : ''}
                </button>
              `;
            })
            .join('')}
        </div>

        <article class="tm-reader" aria-label="Isi email terpilih">
          <div class="tm-reader-head">
            <h4 class="tm-reader-subject">${escapeHtml(activeMsg.subject)}</h4>
            <div class="tm-reader-meta">
              <span>Dari: <strong>${escapeHtml(activeMsg.fromName ? `${activeMsg.fromName} <${activeMsg.fromAddr}>` : activeMsg.fromAddr || '-')}</strong></span>
              <span>${escapeHtml(formatFullDateId(activeMsg.receivedAt))}</span>
            </div>
          </div>

          ${
            activeMsg.otpCode
              ? `
                <div class="tm-reader-otp-strip">
                  <span>Kode OTP terdeteksi: <strong>${escapeHtml(activeMsg.otpCode)}</strong></span>
                  <button type="button" class="btn btn-primary btn-sm" data-tm-copy-otp="${escapeHtml(activeMsg.otpCode)}">
                    Salin OTP
                  </button>
                </div>
              `
              : ''
          }

          <div class="tm-reader-controls">
            <div class="tm-format-toggle" role="group" aria-label="Format tampilan isi email">
              <button
                type="button"
                class="btn btn-sm ${state.bodyFormat === 'text' ? 'btn-secondary' : 'btn-ghost'}"
                data-tm-body-fmt="text"
              >
                Teks Polos
              </button>
              ${
                hasHtml
                  ? `
                    <button
                      type="button"
                      class="btn btn-sm ${state.bodyFormat === 'html' ? 'btn-secondary' : 'btn-ghost'}"
                      data-tm-body-fmt="html"
                    >
                      HTML Aman
                    </button>
                  `
                  : ''
              }
            </div>

            <button type="button" class="btn btn-ghost btn-sm" data-tm-del-msg="${escapeHtml(activeMsg.id)}">
              Hapus Email
            </button>
          </div>

          ${
            showHtml
              ? `<iframe
                  class="tm-html-frame"
                  title="Tampilan HTML email terisolasi"
                  sandbox=""
                  referrerpolicy="no-referrer"
                  srcdoc="${escapeHtml(srcDoc)}"
                ></iframe>`
              : `<pre class="tm-text-body">${escapeHtml(activeMsg.textBody || '(Email ini tidak berisi teks.)')}</pre>`
          }
        </article>
      </div>
    `;
  }

  function render() {
    if (!containerEl) return;
    const otpCount = state.messages.filter((m) => Boolean(m.otpCode)).length;

    containerEl.innerHTML = `
      <div class="tm-shell" data-testid="tempmail-hub">
        ${
          !state.dbBound && !state.localDemoMode && state.initialized
            ? `
              <div class="tm-setup-banner" role="status">
                <svg class="tm-setup-icon" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><line x1="12" x2="12" y1="8" y2="12"/><line x1="12" x2="12.01" y1="16" y2="16"/></svg>
                <div>
                  <strong>Menunggu konfigurasi server email:</strong> Hubungkan binding D1 <code>TEMPMAIL_DB</code> di Cloudflare Pages &amp; aktifkan Email Routing catch-all pada <code>${escapeHtml(state.domain)}</code> ke Worker Temp Mail agar email masuk tersimpan otomatis selama 14 hari.
                </div>
              </div>
            `
            : ''
        }

        <section class="tm-card" aria-label="Buat dan kelola alamat email sementara">
          <div class="tm-hero-row">
            <div>
              <h3 class="tm-card-title">Alamat Email Sementara (Publik Bersama)</h3>
              <p class="tm-card-sub">Siapa saja yang tahu nama alamat ini bisa membuka inbox bersama untuk cek email &amp; OTP (cocok untuk akun sharing).</p>
            </div>
            <span class="tm-retention-tag">Aktif ${state.retentionDays} Hari (2 Minggu)</span>
          </div>

          <form id="tm-create-form" class="tm-form" novalidate>
            <div class="tm-input-group">
              <div class="tm-addr-field">
                <label for="tm-prefix-input" class="tm-sr-only">Nama email sebelum tanda @</label>
                <input
                  type="text"
                  id="tm-prefix-input"
                  class="tm-prefix-input"
                  placeholder="nama.custom"
                  value="${escapeHtml(state.prefixInput)}"
                  maxlength="${TEMPMAIL_CONSTANTS.maxPrefixLen + 20}"
                  autocomplete="off"
                  spellcheck="false"
                  autocapitalize="none"
                  ${state.creating ? 'disabled' : ''}
                />
                ${
                  state.domains.length > 1
                    ? `
                      <label for="tm-domain-select" class="tm-sr-only">Pilih domain email</label>
                      <select
                        id="tm-domain-select"
                        class="tm-domain-select"
                        data-testid="tempmail-domain-select"
                        aria-label="Pilih domain email"
                        ${state.creating ? 'disabled' : ''}
                      >
                        ${state.domains
                          .map(
                            (d) =>
                              `<option value="${escapeHtml(d)}" ${d === state.selectedDomain ? 'selected' : ''}>@${escapeHtml(d)}</option>`
                          )
                          .join('')}
                      </select>
                    `
                    : `<span class="tm-domain-suffix">@${escapeHtml(state.selectedDomain)}</span>`
                }
              </div>
              <div class="tm-form-actions">
                <button type="button" class="btn btn-secondary btn-sm" id="tm-random-btn" ${state.creating ? 'disabled' : ''}>
                  Acak
                </button>
                <button type="submit" class="btn btn-primary btn-sm" id="tm-claim-btn" ${state.creating ? 'disabled' : ''}>
                  ${state.creating ? 'Memproses...' : 'Buka / Aktifkan'}
                </button>
              </div>
            </div>
            ${state.error ? `<p class="form-error tm-error" role="alert">${escapeHtml(state.error)}</p>` : ''}
          </form>

          ${
            state.activeInbox
              ? `
                <div class="tm-active-bar">
                  <div class="tm-active-info">
                    <div class="tm-active-label">
                      <span class="tm-live-dot" aria-hidden="true"></span>
                      <span>${state.localDemoMode ? 'Inbox Pratinjau Lokal' : 'Inbox Publik Aktif'}</span>
                    </div>
                    <div class="tm-active-address" data-testid="tempmail-active-address">${escapeHtml(state.activeInbox.address)}</div>
                    <div class="tm-active-meta">
                      Tersisa ${escapeHtml(formatRemainingExpiry(state.activeInbox.expiresAt))}
                      ${state.lastCheckedText ? ` · ${escapeHtml(state.lastCheckedText)}` : ''}
                    </div>
                  </div>
                  <div class="tm-active-actions">
                    <button type="button" class="btn btn-secondary btn-sm" id="tm-copy-link-btn">
                      Salin Link
                    </button>
                    <button type="button" class="btn btn-primary btn-sm" id="tm-copy-addr-btn">
                      Salin Alamat
                    </button>
                  </div>
                </div>
              `
              : ''
          }

          ${
            state.savedInboxes.length > 1
              ? `
                <div class="tm-saved-row" aria-label="Daftar inbox tersimpan di sesi ini">
                  <span class="tm-saved-label">Inbox sesi ini:</span>
                  ${state.savedInboxes
                    .map((item) => {
                      const [p, dom] = String(item.address || '').split('@');
                      const showFull = state.domains.length > 1 && dom && dom !== state.domain;
                      return `
                        <button
                          type="button"
                          class="tm-saved-chip ${item.address === state.activeInbox?.address ? 'is-active' : ''}"
                          data-tm-switch="${escapeHtml(item.address)}"
                        >
                          ${escapeHtml(showFull ? `${p}@${dom}` : p)}
                        </button>
                      `;
                    })
                    .join('')}
                </div>
              `
              : ''
          }
        </section>

        <section class="tm-card" aria-label="Kotak masuk email sementara">
          <div class="tm-toolbar" style="margin-bottom:0.95rem;">
            <div class="tm-mode-tabs" role="tablist" aria-label="Mode tampilan email">
              <button
                type="button"
                role="tab"
                class="tm-mode-btn ${state.viewMode === 'full' ? 'is-active' : ''}"
                data-tm-mode="full"
                aria-selected="${state.viewMode === 'full'}"
              >
                <span>Tampilan Penuh</span>
                <span class="tm-count-badge">${state.messages.length}</span>
              </button>
              <button
                type="button"
                role="tab"
                class="tm-mode-btn ${state.viewMode === 'otp' ? 'is-active' : ''}"
                data-tm-mode="otp"
                aria-selected="${state.viewMode === 'otp'}"
              >
                <span>Hanya OTP</span>
                <span class="tm-count-badge">${otpCount}</span>
              </button>
            </div>

            <div class="tm-toolbar-actions">
              <span class="tm-auto-status">${state.localDemoMode ? 'Mode pratinjau' : 'Auto-cek 10 dtk'}</span>
              <button type="button" class="btn btn-secondary btn-sm" id="tm-refresh-btn" ${state.refreshing || !state.activeInbox ? 'disabled' : ''}>
                ${state.refreshing ? 'Memuat...' : 'Muat Ulang'}
              </button>
              ${
                state.messages.length > 0
                  ? `<button type="button" class="btn btn-ghost btn-sm" id="tm-clear-btn">Hapus Semua</button>`
                  : ''
              }
            </div>
          </div>

          ${
            !state.activeInbox && state.initialized
              ? `
                <div class="tm-empty">
                  <h4>Belum ada inbox aktif</h4>
                  <p>Ketik nama custom sebelum <strong>@${escapeHtml(state.selectedDomain)}</strong> atau klik <strong>Acak</strong> lalu tekan <strong>Buka / Aktifkan</strong>.</p>
                </div>
              `
              : state.viewMode === 'otp'
              ? renderOtpOnlyView()
              : renderFullEmailView()
          }
        </section>

        <div class="tm-safety-note">
          <span>Email disimpan terisolasi per sesi browser &amp; otomatis terhapus setelah ${state.retentionDays} hari.</span>
          <span>Jangan gunakan untuk akun bank atau data rahasia sensitif.</span>
        </div>
      </div>
    `;

    bindEvents();
  }

  function bindEvents() {
    if (!containerEl) return;

    const prefixEl = containerEl.querySelector('#tm-prefix-input');
    prefixEl?.addEventListener('input', (e) => {
      const cleaned = normalizePrefixInput(e.target.value);
      state.prefixInput = cleaned;
      if (e.target.value !== cleaned) e.target.value = cleaned;
      if (state.error) {
        state.error = '';
        containerEl?.querySelector('.tm-error')?.remove();
      }
    });

    const domainSelectEl = containerEl.querySelector('#tm-domain-select');
    domainSelectEl?.addEventListener('change', (e) => {
      const nextDom = String(e.target.value || '').trim().toLowerCase();
      if (nextDom && state.domains.includes(nextDom)) {
        state.selectedDomain = nextDom;
        if (state.error) {
          state.error = '';
          containerEl?.querySelector('.tm-error')?.remove();
        }
      }
    });

    containerEl.querySelector('#tm-random-btn')?.addEventListener('click', () => {
      const rnd = generateRandomPrefix();
      state.prefixInput = rnd;
      state.error = '';
      if (prefixEl) prefixEl.value = rnd;
    });

    containerEl.querySelector('#tm-create-form')?.addEventListener('submit', (e) => {
      e.preventDefault();
      createOrClaimInbox(state.prefixInput);
    });

    containerEl.querySelector('#tm-copy-addr-btn')?.addEventListener('click', () => {
      if (state.activeInbox?.address) {
        copyText(state.activeInbox.address, 'Alamat email disalin!');
      }
    });

    containerEl.querySelector('#tm-copy-link-btn')?.addEventListener('click', () => {
      const shareUrl = buildShareableInboxUrl(state.activeInbox?.address);
      if (shareUrl) {
        copyText(shareUrl, 'Link inbox publik disalin!');
      }
    });

    containerEl.querySelectorAll('[data-tm-switch]').forEach((btn) => {
      btn.addEventListener('click', () => {
        switchInbox(btn.getAttribute('data-tm-switch'));
      });
    });

    containerEl.querySelectorAll('[data-tm-mode]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const nextMode = btn.getAttribute('data-tm-mode');
        if (nextMode && nextMode !== state.viewMode) {
          state.viewMode = nextMode;
          render();
        }
      });
    });

    containerEl.querySelector('#tm-refresh-btn')?.addEventListener('click', () => {
      refreshMessages({ silent: false });
    });

    containerEl.querySelector('#tm-clear-btn')?.addEventListener('click', () => {
      clearInbox();
    });

    containerEl.querySelectorAll('[data-tm-copy-otp]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const code = btn.getAttribute('data-tm-copy-otp');
        if (code) copyText(code, `Kode OTP ${code} disalin!`);
      });
    });

    containerEl.querySelectorAll('[data-tm-select-msg]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = btn.getAttribute('data-tm-select-msg');
        if (id && id !== state.selectedMsgId) {
          state.selectedMsgId = id;
          render();
        }
      });
    });

    containerEl.querySelectorAll('[data-tm-open-full]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = btn.getAttribute('data-tm-open-full');
        if (id) state.selectedMsgId = id;
        state.viewMode = 'full';
        render();
      });
    });

    containerEl.querySelectorAll('[data-tm-body-fmt]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const fmt = btn.getAttribute('data-tm-body-fmt');
        if (fmt === 'text' || fmt === 'html') {
          state.bodyFormat = fmt;
          render();
        }
      });
    });

    containerEl.querySelectorAll('[data-tm-del-msg]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = btn.getAttribute('data-tm-del-msg');
        if (id) deleteMessage(id);
      });
    });
  }

  return {
    mount(targetEl) {
      ensureStylesheetLoaded();
      containerEl = targetEl;
      isMounted = true;
      if (!visibilityHandler) {
        visibilityHandler = () => {
          if (!document.hidden && isMounted && state.activeInbox && state.dbBound && !state.localDemoMode) {
            refreshMessages({ silent: true });
          }
        };
        document.addEventListener('visibilitychange', visibilityHandler);
      }
      render();
      if (!state.initialized) {
        loadConfig();
      }
      startPolling();
    },
    unmount() {
      isMounted = false;
      stopPolling();
      if (visibilityHandler) {
        document.removeEventListener('visibilitychange', visibilityHandler);
        visibilityHandler = null;
      }
      containerEl = null;
    },
    redrawTheme() {
      if (isMounted && state.viewMode === 'full' && state.bodyFormat === 'html') {
        render();
      }
    },
  };
}
