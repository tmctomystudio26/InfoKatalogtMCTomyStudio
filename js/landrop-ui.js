/**
 * Manifest Drop — UI Controller
 *
 * Features:
 *  - Room Code + Real QR SVG pairing (1x scan via /api/lan-signal)
 *  - 0-Server Offline Offer/Answer code exchange fallback
 *  - Native BarcodeDetector QR camera scanner
 *  - Chunked E2E encrypted P2P file transfer with consent gate & risky-file warning
 *  - Live Screen Preview (PC -> HP/PC) & Camera Preview (HP -> PC) + virtual Laser Pointer
 *  - Instant encrypted text / clipboard sharing
 *  - True Focus Fullscreen Mode (Fullscreen API + iOS Safari fixed viewport fallback)
 */

import {
  buildLandropShareUrl,
  canCaptureCamera,
  canCaptureFullScreen,
  escapeHtml,
  extractRoomCodeFromLocation,
  formatFileSize,
  normalizeRoomCode,
} from './landrop-logic.js?v=160';
import { createLanDropEngine } from './landrop-engine.js?v=160';

const CSS_HREF = './css/landrop.css?v=160';
const QR_MOD_PATH = './vendor/qrcode.min.js?v=160';

let _qrModPromise = null;
function loadQrMod() {
  if (!_qrModPromise) _qrModPromise = import(QR_MOD_PATH);
  return _qrModPromise;
}

function ensureLandropCss() {
  if (typeof document === 'undefined') return;
  if (document.querySelector('link[data-landrop-css]')) return;
  const link = document.createElement('link');
  link.rel = 'stylesheet';
  link.href = CSS_HREF;
  link.setAttribute('data-landrop-css', '1');
  document.head.appendChild(link);
}

async function copyTextSafe(text) {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall through
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  } catch {
    return false;
  }
}

export function createLanDropController({ onToast = () => {} } = {}) {
  let mountEl = null;
  let engine = null;
  let qrScannerStream = null;
  let qrScannerRaf = null;
  let hudIdleTimer = null;
  let remoteLaserHideTimer = null;
  let deepLinkChecked = false;

  const state = {
    pairTab: 'quick', // 'quick' | 'offline'
    workTab: 'files', // 'files' | 'screen' | 'text'
    connState: 'idle', // 'idle' | 'creating' | 'waiting' | 'connecting' | 'offline-wait-answer' | 'offline-wait-host' | 'connected' | 'disconnected' | 'failed'
    statusMsg: '',
    error: '',
    roomCode: '',
    qrSvg: '',
    joinInput: '',
    peerLabel: 'Perangkat Lain',
    sasCode: '',
    offlineOfferOut: '',
    offlineOfferIn: '',
    offlineAnswerOut: '',
    offlineAnswerIn: '',
    scanningQr: false,
    fullscreen: false,
    laserMode: false,
    videoCover: false,
    videoPaused: false,
    hudHidden: false,
    remoteShareActive: false,
    remoteShareKind: '',
    localShareKind: '',
    remoteStream: null,
    localStream: null,
    remoteLaser: null, // { x, y }
    transfers: [], // newest first
    texts: [], // newest first
    textDraft: '',
  };

  function getEngine() {
    if (!engine) {
      engine = createLanDropEngine({
        onState: (detail) => {
          state.connState = detail.state || 'idle';
          state.statusMsg = detail.message || '';
          if (detail.roomCode) state.roomCode = detail.roomCode;
          if (detail.peerLabel) state.peerLabel = detail.peerLabel;
          if (detail.sasCode) state.sasCode = detail.sasCode;
          if (detail.state === 'connected') {
            state.error = '';
            stopQrScanner();
            onToast(`Tersambung P2P dengan ${state.peerLabel}.`);
          } else if (detail.state === 'failed' || detail.state === 'disconnected') {
            state.error = detail.message || '';
          }
          render();
        },
        onSasCode: (code) => {
          state.sasCode = code;
          render();
        },
        onPeerInfo: ({ peerLabel, sasCode }) => {
          if (peerLabel) state.peerLabel = peerLabel;
          if (sasCode) state.sasCode = sasCode;
          render();
        },
        onError: (msg) => {
          state.error = msg || 'Terjadi kendala koneksi.';
          onToast(state.error);
          render();
        },
        onTransferUpdate: (upd) => {
          const idx = state.transfers.findIndex((t) => t.id === upd.id);
          if (idx >= 0) {
            state.transfers[idx] = { ...state.transfers[idx], ...upd };
          } else {
            state.transfers.unshift(upd);
          }
          if (upd.direction === 'in' && upd.status === 'pending') {
            onToast(`File masuk: ${upd.name} (${formatFileSize(upd.size)})`);
          } else if (upd.status === 'done') {
            onToast(upd.direction === 'in' ? `File diterima: ${upd.name}` : `Terkirim: ${upd.name}`);
          }
          renderTransfersOnlyOrFull();
        },
        onTextMessage: (entry) => {
          state.texts.unshift(entry);
          if (entry.from === 'peer') onToast(`Teks diterima dari ${entry.peerLabel}.`);
          render();
        },
        onRemoteShareState: ({ active, kind }) => {
          state.remoteShareActive = active;
          state.remoteShareKind = kind;
          if (active && state.workTab !== 'screen') {
            state.workTab = 'screen';
            onToast(kind === 'camera' ? 'Perangkat lain membagikan kamera.' : 'Perangkat lain membagikan layar.');
          }
          render();
        },
        onRemoteStream: ({ stream }) => {
          state.remoteStream = stream || null;
          if (stream) {
            state.remoteShareActive = true;
            state.workTab = 'screen';
          }
          render();
          attachStreamElements();
        },
        onLocalStream: ({ stream, kind }) => {
          state.localStream = stream || null;
          state.localShareKind = kind || '';
          render();
          attachStreamElements();
        },
        onLaserPointer: ({ x, y, active }) => {
          if (!active) {
            state.remoteLaser = null;
          } else {
            state.remoteLaser = { x, y };
            clearTimeout(remoteLaserHideTimer);
            remoteLaserHideTimer = setTimeout(() => {
              state.remoteLaser = null;
              updateLaserDot();
            }, 1800);
          }
          updateLaserDot();
        },
      });
    }
    return engine;
  }

  function updateLaserDot() {
    if (!mountEl) return;
    const dot = mountEl.querySelector('#ld-laser-dot');
    if (!dot) return;
    if (!state.remoteLaser) {
      dot.hidden = true;
      return;
    }
    dot.hidden = false;
    dot.style.left = `${(state.remoteLaser.x * 100).toFixed(2)}%`;
    dot.style.top = `${(state.remoteLaser.y * 100).toFixed(2)}%`;
  }

  function attachStreamElements() {
    if (!mountEl) return;
    const remoteVid = mountEl.querySelector('#ld-remote-video');
    if (remoteVid) {
      const targetStream = state.remoteStream || state.localStream || null;
      if (remoteVid.srcObject !== targetStream) {
        remoteVid.srcObject = targetStream;
        if (targetStream) remoteVid.play?.().catch(() => {});
      }
      if (state.videoPaused) {
        remoteVid.pause?.();
      } else if (targetStream) {
        remoteVid.play?.().catch(() => {});
      }
    }
  }

  function syncFullscreenChrome() {
    if (!mountEl) return;
    const shell = mountEl.querySelector('#ld-shell');
    if (shell) shell.classList.toggle('ld-is-fullscreen', state.fullscreen);
    document.body.classList.toggle('ld-focus-lock', state.fullscreen);
  }

  async function toggleFullscreen(forceVal) {
    const next = typeof forceVal === 'boolean' ? forceVal : !state.fullscreen;
    state.fullscreen = next;
    state.hudHidden = false;
    syncFullscreenChrome();

    try {
      const shell = mountEl?.querySelector('#ld-shell');
      if (next && shell?.requestFullscreen && !document.fullscreenElement) {
        await shell.requestFullscreen();
      } else if (!next && document.fullscreenElement) {
        await document.exitFullscreen();
      }
    } catch {
      // iOS Safari cleanly uses the fixed full-viewport CSS overlay fallback
    }
    render();
    attachStreamElements();
  }

  function handleNativeFullscreenChange() {
    if (!document.fullscreenElement && state.fullscreen) {
      // Keep sync when user presses Esc on desktop
      state.fullscreen = false;
      state.hudHidden = false;
      syncFullscreenChrome();
      render();
      attachStreamElements();
    }
  }

  function handleKeyDown(evt) {
    if (evt.key === 'Escape' && state.fullscreen) {
      toggleFullscreen(false);
    }
  }

  function bumpHudActivity() {
    if (!state.fullscreen || state.workTab !== 'screen') return;
    if (state.hudHidden) {
      state.hudHidden = false;
      mountEl?.querySelector('#ld-video-stage')?.classList.remove('is-hud-hidden');
    }
    clearTimeout(hudIdleTimer);
    hudIdleTimer = setTimeout(() => {
      if (state.fullscreen && state.workTab === 'screen' && (state.remoteStream || state.localStream)) {
        state.hudHidden = true;
        mountEl?.querySelector('#ld-video-stage')?.classList.add('is-hud-hidden');
      }
    }, 3200);
  }

  async function generateQrForRoom(code) {
    state.qrSvg = '';
    if (!code) return;
    try {
      const qr = await loadQrMod();
      const shareUrl = buildLandropShareUrl(code, `${window.location.origin}/tools.html`);
      state.qrSvg = await qr.toString(shareUrl, {
        type: 'svg',
        margin: 1,
        errorCorrectionLevel: 'M',
        color: { dark: '#0f172a', light: '#ffffff' },
      });
    } catch {
      state.qrSvg = '';
    }
  }

  async function startHostRoom() {
    state.error = '';
    try {
      const res = await getEngine().hostRoom();
      await generateQrForRoom(res.roomCode);
      render();
    } catch (err) {
      state.connState = 'idle';
      state.error = err?.message || 'Gagal membuat room pairing.';
      render();
    }
  }

  async function handleJoinRoom(rawCode) {
    const code = normalizeRoomCode(rawCode || state.joinInput);
    if (code.length < 6) {
      state.error = 'Masukkan kode room 6 karakter yang valid.';
      render();
      return;
    }
    state.error = '';
    state.joinInput = code;
    try {
      await getEngine().joinRoom(code);
    } catch (err) {
      state.connState = 'idle';
      state.error = err?.message || 'Gagal bergabung ke room.';
      render();
    }
  }

  function stopQrScanner() {
    if (qrScannerRaf) {
      cancelAnimationFrame(qrScannerRaf);
      qrScannerRaf = null;
    }
    if (qrScannerStream) {
      for (const t of qrScannerStream.getTracks()) {
        try {
          t.stop();
        } catch {
          // Ignore
        }
      }
      qrScannerStream = null;
    }
    state.scanningQr = false;
  }

  async function startQrScanner() {
    if (!('BarcodeDetector' in window)) {
      onToast('Kamera scan QR langsung belum didukung browser ini. Gunakan kamera bawaan HP untuk memindai QR.');
      return;
    }
    state.error = '';
    state.scanningQr = true;
    render();
    try {
      qrScannerStream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: 'environment' } },
        audio: false,
      });
      const video = mountEl?.querySelector('#ld-scanner-video');
      if (!video) {
        stopQrScanner();
        render();
        return;
      }
      video.srcObject = qrScannerStream;
      await video.play();
      const detector = new window.BarcodeDetector({ formats: ['qr_code'] });
      const loop = async () => {
        if (!state.scanningQr || !video || video.readyState < 2) {
          if (state.scanningQr) qrScannerRaf = requestAnimationFrame(loop);
          return;
        }
        try {
          const codes = await detector.detect(video);
          if (codes && codes.length > 0) {
            const rawVal = String(codes[0].rawValue || '').trim();
            let extracted = '';
            try {
              const u = new URL(rawVal);
              extracted = extractRoomCodeFromLocation(u.search);
            } catch {
              extracted = normalizeRoomCode(rawVal);
            }
            if (extracted.length >= 6) {
              stopQrScanner();
              await handleJoinRoom(extracted);
              return;
            }
          }
        } catch {
          // Keep scanning
        }
        qrScannerRaf = requestAnimationFrame(loop);
      };
      qrScannerRaf = requestAnimationFrame(loop);
    } catch {
      stopQrScanner();
      state.error = 'Izin kamera ditolak atau kamera tidak tersedia.';
      render();
    }
  }

  function renderTransferItem(item) {
    const pct = Math.max(0, Math.min(100, Math.round((item.progress || 0) * 100)));
    const dirLabel = item.direction === 'in' ? 'Masuk' : 'Keluar';
    const isRisk = item.riskLevel === 'risk';
    const statusText =
      item.status === 'pending'
        ? item.direction === 'in'
          ? 'Menunggu persetujuan Anda'
          : 'Menunggu diterima...'
        : item.status === 'transferring'
        ? `${pct}% · ${item.speedText || ''}${item.etaText ? ` · Sisa ${item.etaText}` : ''}`
        : item.status === 'done'
        ? 'Selesai'
        : item.status === 'rejected'
        ? 'Ditolak'
        : item.status === 'cancelled'
        ? 'Dibatalkan'
        : 'Gagal';

    return `
      <div class="ld-transfer-item ${isRisk ? 'is-risk' : ''}" data-testid="landrop-transfer-item">
        <div class="ld-transfer-head">
          <div style="min-width:0;flex:1">
            <div class="ld-transfer-name">${escapeHtml(item.name)}</div>
            <div class="ld-transfer-meta">
              <span>${dirLabel}</span>
              <span>·</span>
              <span>${escapeHtml(formatFileSize(item.size))}</span>
              <span>·</span>
              <span>${escapeHtml(statusText)}</span>
              ${isRisk ? `<span class="ld-risk-tag">File Eksekusi / Hati-hati</span>` : ''}
            </div>
          </div>
          <div class="ld-btn-row">
            ${
              item.direction === 'in' && item.status === 'pending'
                ? `<button type="button" class="btn btn-primary btn-sm" data-ld-accept="${escapeHtml(item.id)}">Terima</button>
                   <button type="button" class="btn btn-ghost btn-sm" data-ld-reject="${escapeHtml(item.id)}">Tolak</button>`
                : ''
            }
            ${
              item.status === 'transferring'
                ? `<button type="button" class="btn btn-ghost btn-sm" data-ld-cancel="${escapeHtml(item.id)}">Batal</button>`
                : ''
            }
            ${
              item.direction === 'in' && item.status === 'done' && item.objectUrl
                ? `<a class="btn btn-primary btn-sm" href="${escapeHtml(item.objectUrl)}" download="${escapeHtml(item.name)}">Simpan File</a>`
                : ''
            }
          </div>
        </div>
        ${
          item.status === 'transferring' || item.status === 'done'
            ? `<div class="ld-progress-track"><div class="ld-progress-fill" style="width:${pct}%"></div></div>`
            : ''
        }
      </div>
    `;
  }

  function renderTransfersOnlyOrFull() {
    if (!mountEl) return;
    const listEl = mountEl.querySelector('#ld-transfer-list');
    if (state.connState === 'connected' && state.workTab === 'files' && listEl) {
      listEl.innerHTML =
        state.transfers.length > 0
          ? state.transfers.map(renderTransferItem).join('')
          : `<p class="ld-card-sub" style="text-align:center;margin-top:0.5rem;">Belum ada file yang dikirim atau diterima pada sesi ini.</p>`;
      bindTransferButtons(listEl);
      return;
    }
    render();
  }

  function renderPairingView() {
    if (state.pairTab === 'offline') {
      return `
        <div class="ld-pair-grid" data-testid="landrop-offline-grid">
          <div class="ld-card">
            <div class="ld-card-head">
              <div>
                <h3 class="ld-card-title">1. Perangkat Pengirim (Host)</h3>
                <p class="ld-card-sub">100% tanpa server. Buat kode penawaran, kirim lewat chat/notes ke perangkat tujuan, lalu tempel balasan di bawah.</p>
              </div>
            </div>
            <div class="ld-join-form">
              <button type="button" class="btn btn-primary" id="ld-offline-make-offer">Buat Kode Penawaran</button>
              ${
                state.offlineOfferOut
                  ? `<textarea class="ld-textarea" readonly id="ld-offline-offer-out">${escapeHtml(state.offlineOfferOut)}</textarea>
                     <div class="ld-btn-row">
                       <button type="button" class="btn btn-secondary btn-sm" id="ld-copy-offer">Salin Kode Penawaran</button>
                     </div>`
                  : ''
              }
              <label class="ld-card-sub" for="ld-offline-answer-in">Tempel Kode Balasan dari perangkat tujuan:</label>
              <textarea class="ld-textarea" id="ld-offline-answer-in" placeholder="MD1...">${escapeHtml(state.offlineAnswerIn)}</textarea>
              <button type="button" class="btn btn-primary" id="ld-offline-complete">Hubungkan Sekarang</button>
            </div>
          </div>

          <div class="ld-card">
            <div class="ld-card-head">
              <div>
                <h3 class="ld-card-title">2. Perangkat Tujuan (Tamu)</h3>
                <p class="ld-card-sub">Tempel Kode Penawaran dari pengirim, lalu kirim balik Kode Balasan yang dibuat otomatis.</p>
              </div>
            </div>
            <div class="ld-join-form">
              <label class="ld-card-sub" for="ld-offline-offer-in">Tempel Kode Penawaran (Offer):</label>
              <textarea class="ld-textarea" id="ld-offline-offer-in" placeholder="MD1...">${escapeHtml(state.offlineOfferIn)}</textarea>
              <button type="button" class="btn btn-primary" id="ld-offline-make-answer">Buat Kode Balasan</button>
              ${
                state.offlineAnswerOut
                  ? `<textarea class="ld-textarea" readonly id="ld-offline-answer-out">${escapeHtml(state.offlineAnswerOut)}</textarea>
                     <div class="ld-btn-row">
                       <button type="button" class="btn btn-secondary btn-sm" id="ld-copy-answer">Salin Kode Balasan</button>
                     </div>`
                  : ''
              }
            </div>
          </div>
        </div>
      `;
    }

    const isWaiting = state.connState === 'waiting' && state.roomCode;
    return `
      <div class="ld-pair-grid" data-testid="landrop-quick-grid">
        <div class="ld-card">
          <div class="ld-card-head">
            <div>
              <h3 class="ld-card-title">Buat Room (Pengirim)</h3>
              <p class="ld-card-sub">Tampilkan kode &amp; QR di layar ini, lalu pindai dari HP atau masukkan kodenya di perangkat lain pada Wi-Fi yang sama.</p>
            </div>
          </div>
          ${
            isWaiting
              ? `
                <div class="ld-host-layout">
                  <div class="ld-qr-box" aria-label="QR Code Room ${escapeHtml(state.roomCode)}">
                    ${state.qrSvg || `<span style="color:#0f172a;font-size:0.78rem;text-align:center;">Membuat QR...</span>`}
                  </div>
                  <div class="ld-code-panel">
                    <div class="ld-room-code" data-testid="landrop-room-code">${escapeHtml(state.roomCode)}</div>
                    <div class="ld-btn-row">
                      <button type="button" class="btn btn-secondary btn-sm" id="ld-copy-room">Salin Kode</button>
                      <button type="button" class="btn btn-secondary btn-sm" id="ld-copy-link">Salin Link</button>
                      <button type="button" class="btn btn-ghost btn-sm" id="ld-cancel-room">Tutup Room</button>
                    </div>
                    <div class="ld-status-note">
                      <span class="ld-dot is-wait" style="margin-right:0.35rem;"></span>
                      Menunggu perangkat lain bergabung... (berlaku 2 menit)
                    </div>
                  </div>
                </div>
              `
              : `
                <div style="display:flex;flex-direction:column;gap:0.75rem;align-items:flex-start;">
                  <p class="ld-card-sub" style="margin:0;">Cocok untuk PC ↔ HP, PC ↔ PC, atau HP ↔ HP. File &amp; layar dikirim langsung antar perangkat (terenkripsi E2E).</p>
                  <button type="button" class="btn btn-primary" id="ld-create-room" data-testid="landrop-create-btn">Buat Room &amp; QR Baru</button>
                </div>
              `
          }
        </div>

        <div class="ld-card">
          <div class="ld-card-head">
            <div>
              <h3 class="ld-card-title">Gabung ke Perangkat</h3>
              <p class="ld-card-sub">Masukkan kode 6 karakter dari perangkat pengirim, atau pindai QR code langsung.</p>
            </div>
          </div>
          ${
            state.scanningQr
              ? `
                <div class="ld-scanner-box">
                  <video id="ld-scanner-video" class="ld-scanner-video" playsinline muted></video>
                  <button type="button" class="btn btn-secondary btn-sm ld-scanner-close" id="ld-stop-scan">Tutup Kamera</button>
                </div>
              `
              : `
                <form class="ld-join-form" id="ld-join-form">
                  <input
                    type="text"
                    id="ld-join-input"
                    class="ld-code-input"
                    maxlength="8"
                    autocomplete="off"
                    autocapitalize="characters"
                    placeholder="ABC234"
                    value="${escapeHtml(state.joinInput)}"
                    aria-label="Kode room 6 karakter"
                  />
                  <div class="ld-btn-row">
                    <button type="submit" class="btn btn-primary" style="flex:1">Gabung Room</button>
                    <button type="button" class="btn btn-secondary" id="ld-start-scan">Scan QR</button>
                  </div>
                </form>
              `
          }
        </div>
      </div>
    `;
  }

  function renderConnectedView() {
    const canScreen = canCaptureFullScreen();
    const canCam = canCaptureCamera();
    const hasVideo = Boolean(state.remoteStream || state.localStream);
    const pendingInCount = state.transfers.filter((t) => t.direction === 'in' && t.status === 'pending').length;

    const workBody =
      state.workTab === 'screen'
        ? `
          <div class="ld-card ld-stage-wrap">
            <div class="ld-stage-controls">
              <div class="ld-btn-row">
                ${
                  canScreen
                    ? `<button type="button" class="btn btn-primary btn-sm" id="ld-share-screen">Bagikan Layar</button>`
                    : ''
                }
                ${
                  canCam
                    ? `<button type="button" class="btn btn-secondary btn-sm" id="ld-share-camera">${canScreen ? 'Bagikan Kamera' : 'Bagikan Kamera HP'}</button>`
                    : ''
                }
                ${
                  state.localStream
                    ? `<button type="button" class="btn btn-ghost btn-sm" id="ld-stop-share">Hentikan Berbagi</button>`
                    : ''
                }
              </div>
              <button type="button" class="btn btn-secondary btn-sm" id="ld-toggle-fs-inner">
                ${state.fullscreen ? 'Keluar Layar Penuh' : 'Fokus Layar Penuh'}
              </button>
            </div>
            ${
              !canScreen
                ? `<p class="ld-card-sub" style="margin:0;">Peramban HP ini belum mendukung perekaman seluruh layar OS dari web. Anda tetap dapat menerima preview layar PC atau membagikan <strong>Kamera HP</strong> secara langsung.</p>`
                : ''
            }
            <div id="ld-video-stage" class="ld-video-stage ${state.laserMode ? 'is-laser' : ''} ${state.hudHidden ? 'is-hud-hidden' : ''}">
              ${
                hasVideo
                  ? `
                    <video id="ld-remote-video" class="ld-video-el ${state.videoCover ? 'is-cover' : ''}" playsinline autoplay muted></video>
                    <span id="ld-laser-dot" class="ld-laser-dot" hidden></span>
                    <div class="ld-stage-hud">
                      <div class="ld-btn-row">
                        <button type="button" class="ld-hud-btn ${state.videoPaused ? 'is-active' : ''}" id="ld-hud-pause">${state.videoPaused ? 'Lanjut' : 'Jeda'}</button>
                        <button type="button" class="ld-hud-btn ${state.videoCover ? 'is-active' : ''}" id="ld-hud-fit">${state.videoCover ? 'Mode Fill' : 'Mode Fit'}</button>
                        <button type="button" class="ld-hud-btn ${state.laserMode ? 'is-active' : ''}" id="ld-hud-laser">Laser Pointer</button>
                      </div>
                      <button type="button" class="ld-hud-btn" id="ld-hud-fs">${state.fullscreen ? 'Keluar' : 'Layar Penuh'}</button>
                    </div>
                  `
                  : `
                    <div class="ld-video-empty">
                      <strong>${state.remoteShareActive ? 'Menyiapkan tampilan perangkat...' : 'Belum ada layar yang dibagikan'}</strong>
                      <p>Klik <strong>Bagikan Layar</strong> di PC untuk memantau tampilan secara langsung di HP/PC ini tanpa server. Klik area video setelah tersambung untuk mengarahkan Laser Pointer.</p>
                    </div>
                  `
              }
            </div>
          </div>
        `
        : state.workTab === 'text'
        ? `
          <div class="ld-card">
            <form class="ld-text-composer" id="ld-text-form">
              <textarea
                id="ld-text-input"
                class="ld-textarea"
                placeholder="Ketik teks, catatan, atau link untuk dikirim instan ke ${escapeHtml(state.peerLabel)}..."
              >${escapeHtml(state.textDraft)}</textarea>
              <div class="ld-btn-row" style="justify-content:flex-end;">
                <button type="submit" class="btn btn-primary btn-sm">Kirim Teks Instan</button>
              </div>
            </form>
            <div class="ld-text-feed">
              ${
                state.texts.length > 0
                  ? state.texts
                      .map(
                        (m) => `
                          <div class="ld-text-msg ${m.from === 'self' ? 'is-self' : ''}">
                            <div class="ld-text-msg-head">
                              <strong>${escapeHtml(m.from === 'self' ? 'Anda' : m.peerLabel)}</strong>
                              <button type="button" class="btn btn-ghost btn-sm" data-ld-copy-text="${escapeHtml(m.text)}">Salin</button>
                            </div>
                            <p class="ld-text-body">${escapeHtml(m.text)}</p>
                          </div>
                        `
                      )
                      .join('')
                  : `<p class="ld-card-sub" style="text-align:center;">Belum ada teks atau link yang dikirim.</p>`
              }
            </div>
          </div>
        `
        : `
          <div class="ld-card">
            <div class="ld-dropzone" id="ld-dropzone" role="button" tabindex="0" aria-label="Pilih atau tarik file untuk dikirim">
              <input type="file" id="ld-file-input" class="ld-hidden-input" multiple />
              <div class="ld-dropzone-icon" aria-hidden="true">
                <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg>
              </div>
              <strong>Pilih atau Tarik File ke Sini</strong>
              <span>Foto, video HD, ZIP, PDF, dan dokumen — dikirim langsung via Wi-Fi (0 MB melewati server)</span>
            </div>
            <div class="ld-transfer-list" id="ld-transfer-list">
              ${
                state.transfers.length > 0
                  ? state.transfers.map(renderTransferItem).join('')
                  : `<p class="ld-card-sub" style="text-align:center;margin-top:0.5rem;">Belum ada file yang dikirim atau diterima pada sesi ini.</p>`
              }
            </div>
          </div>
        `;

    return `
      <div class="ld-work-tabs" role="tablist">
        <button type="button" role="tab" class="ld-work-tab ${state.workTab === 'files' ? 'is-active' : ''}" data-ld-work-tab="files" aria-selected="${state.workTab === 'files'}">
          Transfer File ${pendingInCount > 0 ? `<span class="ld-count-pill">${pendingInCount}</span>` : ''}
        </button>
        <button type="button" role="tab" class="ld-work-tab ${state.workTab === 'screen' ? 'is-active' : ''}" data-ld-work-tab="screen" aria-selected="${state.workTab === 'screen'}">
          Preview Layar ${state.remoteShareActive ? `<span class="ld-dot"></span>` : ''}
        </button>
        <button type="button" role="tab" class="ld-work-tab ${state.workTab === 'text' ? 'is-active' : ''}" data-ld-work-tab="text" aria-selected="${state.workTab === 'text'}">
          Teks &amp; Link
        </button>
      </div>
      ${workBody}
    `;
  }

  function bindTransferButtons(scope) {
    scope.querySelectorAll('[data-ld-accept]').forEach((btn) => {
      btn.addEventListener('click', () => getEngine().acceptIncomingFile(btn.getAttribute('data-ld-accept')));
    });
    scope.querySelectorAll('[data-ld-reject]').forEach((btn) => {
      btn.addEventListener('click', () => getEngine().rejectIncomingFile(btn.getAttribute('data-ld-reject')));
    });
    scope.querySelectorAll('[data-ld-cancel]').forEach((btn) => {
      btn.addEventListener('click', () => getEngine().cancelTransfer(btn.getAttribute('data-ld-cancel')));
    });
  }

  function bindEvents() {
    if (!mountEl) return;

    mountEl.querySelector('#ld-toggle-fullscreen')?.addEventListener('click', () => toggleFullscreen());
    mountEl.querySelector('#ld-toggle-fs-inner')?.addEventListener('click', () => toggleFullscreen());
    mountEl.querySelector('#ld-hud-fs')?.addEventListener('click', () => toggleFullscreen());

    mountEl.querySelector('#ld-disconnect')?.addEventListener('click', async () => {
      await getEngine().disconnect();
      state.qrSvg = '';
      state.roomCode = '';
      state.sasCode = '';
      state.remoteShareActive = false;
      state.remoteStream = null;
      state.localStream = null;
      state.localShareKind = '';
      state.error = '';
      render();
    });

    mountEl.querySelectorAll('[data-ld-pair-tab]').forEach((btn) => {
      btn.addEventListener('click', () => {
        stopQrScanner();
        state.pairTab = btn.getAttribute('data-ld-pair-tab') || 'quick';
        state.error = '';
        render();
      });
    });

    mountEl.querySelectorAll('[data-ld-work-tab]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.workTab = btn.getAttribute('data-ld-work-tab') || 'files';
        state.hudHidden = false;
        render();
        attachStreamElements();
      });
    });

    // Quick Room controls
    mountEl.querySelector('#ld-create-room')?.addEventListener('click', startHostRoom);
    mountEl.querySelector('#ld-cancel-room')?.addEventListener('click', async () => {
      await getEngine().disconnect();
      state.qrSvg = '';
      state.roomCode = '';
      render();
    });
    mountEl.querySelector('#ld-copy-room')?.addEventListener('click', async () => {
      const ok = await copyTextSafe(state.roomCode);
      onToast(ok ? `Kode ${state.roomCode} disalin.` : 'Gagal menyalin kode.');
    });
    mountEl.querySelector('#ld-copy-link')?.addEventListener('click', async () => {
      const url = buildLandropShareUrl(state.roomCode, `${window.location.origin}/tools.html`);
      const ok = await copyTextSafe(url);
      onToast(ok ? 'Link pairing disalin.' : 'Gagal menyalin link.');
    });

    const joinInput = mountEl.querySelector('#ld-join-input');
    joinInput?.addEventListener('input', () => {
      state.joinInput = normalizeRoomCode(joinInput.value);
      joinInput.value = state.joinInput;
    });
    mountEl.querySelector('#ld-join-form')?.addEventListener('submit', (e) => {
      e.preventDefault();
      handleJoinRoom(state.joinInput);
    });
    mountEl.querySelector('#ld-start-scan')?.addEventListener('click', startQrScanner);
    mountEl.querySelector('#ld-stop-scan')?.addEventListener('click', () => {
      stopQrScanner();
      render();
    });

    // Offline 0-Server controls
    mountEl.querySelector('#ld-offline-make-offer')?.addEventListener('click', async () => {
      state.error = '';
      try {
        state.offlineOfferOut = await getEngine().createOfflineOffer();
        render();
      } catch (err) {
        state.error = err?.message || 'Gagal membuat kode penawaran.';
        render();
      }
    });
    mountEl.querySelector('#ld-copy-offer')?.addEventListener('click', async () => {
      const ok = await copyTextSafe(state.offlineOfferOut);
      onToast(ok ? 'Kode Penawaran disalin.' : 'Gagal menyalin kode.');
    });
    mountEl.querySelector('#ld-offline-answer-in')?.addEventListener('input', (e) => {
      state.offlineAnswerIn = e.target.value;
    });
    mountEl.querySelector('#ld-offline-complete')?.addEventListener('click', async () => {
      state.error = '';
      try {
        await getEngine().completeOfflineAnswer(state.offlineAnswerIn);
      } catch (err) {
        state.error = err?.message || 'Gagal memproses kode balasan.';
        render();
      }
    });
    mountEl.querySelector('#ld-offline-offer-in')?.addEventListener('input', (e) => {
      state.offlineOfferIn = e.target.value;
    });
    mountEl.querySelector('#ld-offline-make-answer')?.addEventListener('click', async () => {
      state.error = '';
      try {
        state.offlineAnswerOut = await getEngine().acceptOfflineOffer(state.offlineOfferIn);
        render();
      } catch (err) {
        state.error = err?.message || 'Gagal memproses kode penawaran.';
        render();
      }
    });
    mountEl.querySelector('#ld-copy-answer')?.addEventListener('click', async () => {
      const ok = await copyTextSafe(state.offlineAnswerOut);
      onToast(ok ? 'Kode Balasan disalin.' : 'Gagal menyalin kode.');
    });

    // Connected: File dropzone
    const dropzone = mountEl.querySelector('#ld-dropzone');
    const fileInput = mountEl.querySelector('#ld-file-input');
    if (dropzone && fileInput) {
      dropzone.addEventListener('click', () => fileInput.click());
      dropzone.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          fileInput.click();
        }
      });
      fileInput.addEventListener('change', () => {
        if (fileInput.files?.length) {
          try {
            getEngine().sendFiles(fileInput.files);
          } catch (err) {
            onToast(err?.message || 'Gagal mengirim file.');
          }
          fileInput.value = '';
        }
      });
      dropzone.addEventListener('dragover', (e) => {
        e.preventDefault();
        dropzone.classList.add('is-dragover');
      });
      dropzone.addEventListener('dragleave', () => dropzone.classList.remove('is-dragover'));
      dropzone.addEventListener('drop', (e) => {
        e.preventDefault();
        dropzone.classList.remove('is-dragover');
        if (e.dataTransfer?.files?.length) {
          try {
            getEngine().sendFiles(e.dataTransfer.files);
          } catch (err) {
            onToast(err?.message || 'Gagal mengirim file.');
          }
        }
      });
    }
    bindTransferButtons(mountEl);

    // Connected: Screen preview & laser pointer
    mountEl.querySelector('#ld-share-screen')?.addEventListener('click', async () => {
      try {
        await getEngine().startMediaShare('screen');
      } catch (err) {
        if (err?.name !== 'NotAllowedError') {
          onToast(err?.message || 'Gagal membagikan layar.');
        }
      }
    });
    mountEl.querySelector('#ld-share-camera')?.addEventListener('click', async () => {
      try {
        await getEngine().startMediaShare('camera');
      } catch (err) {
        if (err?.name !== 'NotAllowedError') {
          onToast(err?.message || 'Gagal membuka kamera.');
        }
      }
    });
    mountEl.querySelector('#ld-stop-share')?.addEventListener('click', () => {
      getEngine().stopLocalShare({ notify: true });
    });
    mountEl.querySelector('#ld-hud-pause')?.addEventListener('click', () => {
      state.videoPaused = !state.videoPaused;
      render();
      attachStreamElements();
    });
    mountEl.querySelector('#ld-hud-fit')?.addEventListener('click', () => {
      state.videoCover = !state.videoCover;
      render();
      attachStreamElements();
    });
    mountEl.querySelector('#ld-hud-laser')?.addEventListener('click', () => {
      state.laserMode = !state.laserMode;
      render();
      attachStreamElements();
    });

    const stage = mountEl.querySelector('#ld-video-stage');
    if (stage) {
      stage.addEventListener('pointermove', (e) => {
        bumpHudActivity();
        if (!state.laserMode || (!state.remoteStream && !state.localStream)) return;
        const rect = stage.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) return;
        const x = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
        const y = Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height));
        state.remoteLaser = { x, y };
        updateLaserDot();
        getEngine().sendLaser(x, y, true);
      });
      stage.addEventListener('pointerdown', (e) => {
        bumpHudActivity();
        if (!state.laserMode) return;
        const rect = stage.getBoundingClientRect();
        const x = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
        const y = Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height));
        state.remoteLaser = { x, y };
        updateLaserDot();
        getEngine().sendLaser(x, y, true);
      });
      stage.addEventListener('pointerleave', () => {
        if (state.laserMode) getEngine().sendLaser(0, 0, false);
      });
    }

    // Connected: Text & Clipboard
    const textInput = mountEl.querySelector('#ld-text-input');
    textInput?.addEventListener('input', () => {
      state.textDraft = textInput.value;
    });
    mountEl.querySelector('#ld-text-form')?.addEventListener('submit', (e) => {
      e.preventDefault();
      try {
        const sent = getEngine().sendText(state.textDraft);
        if (sent) {
          state.textDraft = '';
          render();
        }
      } catch (err) {
        onToast(err?.message || 'Gagal mengirim teks.');
      }
    });
    mountEl.querySelectorAll('[data-ld-copy-text]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const ok = await copyTextSafe(btn.getAttribute('data-ld-copy-text') || '');
        onToast(ok ? 'Teks disalin.' : 'Gagal menyalin teks.');
      });
    });
  }

  function render() {
    if (!mountEl) return;
    const isConnected = state.connState === 'connected';
    const localLabel = getEngine().localLabel;

    mountEl.innerHTML = `
      <div class="ld-shell ${state.fullscreen ? 'ld-is-fullscreen' : ''}" id="ld-shell" data-testid="landrop-hub">
        <div class="ld-card ld-top-bar">
          <div class="ld-identity">
            <span class="ld-device-chip">
              <span class="ld-dot ${isConnected ? '' : state.connState === 'waiting' || state.connState === 'connecting' ? 'is-wait' : 'is-idle'}"></span>
              ${escapeHtml(isConnected ? `${localLabel} ↔ ${state.peerLabel}` : localLabel)}
            </span>
            <span class="ld-e2e-badge">Terenkripsi E2E · P2P</span>
            ${
              isConnected && state.sasCode
                ? `<span class="ld-sas-chip" title="Pastikan kode 4 digit ini sama persis di kedua perangkat">Kode Cocok: ${escapeHtml(state.sasCode)}</span>`
                : ''
            }
          </div>
          <div class="ld-top-actions">
            ${
              !isConnected
                ? `
                  <div class="ld-mode-switch" role="tablist" aria-label="Metode pairing">
                    <button type="button" role="tab" class="ld-mode-btn ${state.pairTab === 'quick' ? 'is-active' : ''}" data-ld-pair-tab="quick" aria-selected="${state.pairTab === 'quick'}">Room &amp; QR</button>
                    <button type="button" role="tab" class="ld-mode-btn ${state.pairTab === 'offline' ? 'is-active' : ''}" data-ld-pair-tab="offline" aria-selected="${state.pairTab === 'offline'}">Offline 0-Server</button>
                  </div>
                `
                : `<button type="button" class="btn btn-ghost btn-sm" id="ld-disconnect">Putuskan</button>`
            }
            <button type="button" class="btn btn-secondary btn-sm" id="ld-toggle-fullscreen" data-testid="landrop-fullscreen-btn">
              ${state.fullscreen ? 'Keluar Layar Penuh' : 'Mode Layar Penuh'}
            </button>
          </div>
        </div>

        ${state.error ? `<div class="ld-status-note is-error" role="alert">${escapeHtml(state.error)}</div>` : ''}
        ${
          !state.error && state.statusMsg && !isConnected
            ? `<div class="ld-status-note" role="status">${escapeHtml(state.statusMsg)}</div>`
            : ''
        }

        ${isConnected ? renderConnectedView() : renderPairingView()}

        <div class="ld-security-foot">
          <span>File &amp; video layar dikirim langsung antar perangkat melalui Wi-Fi/hotspot yang sama tanpa disimpan di server.</span>
          <span>Cocokkan kode 4 digit sebelum berbagi file sensitif.</span>
        </div>
      </div>
    `;

    syncFullscreenChrome();
    bindEvents();
    updateLaserDot();
  }

  return {
    mount(el) {
      ensureLandropCss();
      mountEl = el;
      document.addEventListener('fullscreenchange', handleNativeFullscreenChange);
      document.addEventListener('keydown', handleKeyDown);
      render();

      if (!deepLinkChecked) {
        deepLinkChecked = true;
        const deepRoom = extractRoomCodeFromLocation();
        if (deepRoom) {
          state.joinInput = deepRoom;
          render();
          handleJoinRoom(deepRoom);
        }
      }
    },
    unmount() {
      stopQrScanner();
      clearTimeout(hudIdleTimer);
      clearTimeout(remoteLaserHideTimer);
      document.removeEventListener('fullscreenchange', handleNativeFullscreenChange);
      document.removeEventListener('keydown', handleKeyDown);
      if (state.fullscreen) {
        state.fullscreen = false;
        document.body.classList.remove('ld-focus-lock');
        if (document.fullscreenElement) {
          document.exitFullscreen?.().catch(() => {});
        }
      }
      engine?.destroy();
      engine = null;
      mountEl = null;
    },
    redrawTheme() {
      render();
      attachStreamElements();
    },
  };
}
