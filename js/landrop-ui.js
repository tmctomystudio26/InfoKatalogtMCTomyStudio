/**
 * Manifest Drop — UI Controller (v166)
 *
 * - LocalSend-inspired clean, airy light/dark UI with friendly device aliases
 * - 4-Tile Selection grid: Media, Teks, File, Folder
 * - Per-file icon progress list + Total Progress summary bar
 * - Full Tab/System Audio support on Screen Share (with autoplay unlock banner)
 * - Persistent Focus Fullscreen (immune to re-renders/pickers) & Video Stage Fullscreen
 * - Compact single-row mobile HUD (icon-first, never blocks video)
 * - Race-free Room & QR pairing + 1-click Offline 0-Server fallback
 */

import {
  buildLandropShareUrl,
  canCaptureCamera,
  canCaptureFullScreen,
  classifyFileKind,
  escapeHtml,
  extractRoomCodeFromLocation,
  formatFileSize,
  normalizeRoomCode,
} from './landrop-logic.js?v=166';
import { createLanDropEngine } from './landrop-engine.js?v=166';

const CSS_HREF = './css/landrop.css?v=166';
const QR_MOD_PATH = './vendor/qrcode.min.js?v=166';

const ICONS = {
  laptop: `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="12" rx="2"/><line x1="2" y1="20" x2="22" y2="20"/></svg>`,
  phone: `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="6" y="2" width="12" height="20" rx="2.5"/><line x1="12" y1="18" x2="12.01" y2="18"/></svg>`,
  media: `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="3" width="18" height="18" rx="3"/><circle cx="8.5" cy="8.5" r="1.5"/><path d="m21 15-5-5L5 21"/></svg>`,
  text: `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="4" y1="6" x2="20" y2="6"/><line x1="4" y1="12" x2="20" y2="12"/><line x1="4" y1="18" x2="14" y2="18"/></svg>`,
  file: `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>`,
  folder: `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg>`,
  video: `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2" y="5" width="14" height="14" rx="2"/><polygon points="22 7 16 12 22 17 22 7"/></svg>`,
  audio: `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/></svg>`,
  archive: `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="3" width="18" height="5" rx="1"/><path d="M5 8v11a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8"/><line x1="10" y1="13" x2="14" y2="13"/></svg>`,
  warn: `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>`,
  play: `<svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><polygon points="6 4 20 12 6 20 6 4"/></svg>`,
  pause: `<svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="6" y="4" width="4" height="16" rx="1"/><rect x="14" y="4" width="4" height="16" rx="1"/></svg>`,
  volOn: `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14"/></svg>`,
  volOff: `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><line x1="23" y1="9" x2="17" y2="15"/><line x1="17" y1="9" x2="23" y2="15"/></svg>`,
  fit: `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="5" width="18" height="14" rx="2"/><path d="M8 9h8v6H8z"/></svg>`,
  laser: `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="7"/><circle cx="12" cy="12" r="2" fill="currentColor"/><line x1="12" y1="2" x2="12" y2="5"/><line x1="12" y1="19" x2="12" y2="22"/></svg>`,
  fsEnter: `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 3H5a2 2 0 0 0-2 2v3m18 0V5a2 2 0 0 0-2-2h-3m0 18h3a2 2 0 0 0 2-2v-3M3 16v3a2 2 0 0 0 2 2h3"/></svg>`,
  fsExit: `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 3v3a2 2 0 0 1-2 2H3m18 0h-3a2 2 0 0 1-2-2V3m0 18v-3a2 2 0 0 1 2-2h3M3 16h3a2 2 0 0 1 2 2v3"/></svg>`,
  send: `<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="22" y1="2" x2="11" y2="13"/><polygon points="22 2 15 22 11 13 2 9 22 2"/></svg>`,
  screen: `<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2" y="3" width="20" height="14" rx="2"/><line x1="8" y1="21" x2="16" y2="21"/><line x1="12" y1="17" x2="12" y2="21"/></svg>`,
};

let _qrModPromise = null;
function loadQrMod() {
  if (!_qrModPromise) _qrModPromise = import(QR_MOD_PATH);
  return _qrModPromise;
}

function ensureLandropCss() {
  if (typeof document === 'undefined') return;
  const existing = document.querySelector('link[data-landrop-css]');
  if (existing) {
    if (existing.getAttribute('href') !== CSS_HREF) {
      existing.setAttribute('href', CSS_HREF);
    }
    return;
  }
  const link = document.createElement('link');
  link.rel = 'stylesheet';
  link.href = CSS_HREF;
  link.setAttribute('data-landrop-css', '1');
  document.head.appendChild(link);
}

function isMobileLabel(label) {
  return /Android|iPhone|iPad/i.test(String(label || ''));
}

function fileIconSvg(name, mimeType, isRisk) {
  if (isRisk) return ICONS.warn;
  const kind = classifyFileKind(name, mimeType);
  if (kind === 'image') return ICONS.media;
  if (kind === 'video') return ICONS.video;
  if (kind === 'audio') return ICONS.audio;
  if (kind === 'archive') return ICONS.archive;
  return ICONS.file;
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
  let nativeFsActiveForStage = false;
  let deepLinkChecked = false;

  const state = {
    pairTab: 'quick', // 'quick' | 'offline'
    workTab: 'files', // 'files' | 'screen' | 'text'
    connState: 'idle',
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
    focusFullscreen: false,
    stageFullscreen: false,
    laserMode: false,
    videoCover: false,
    videoPaused: false,
    hudHidden: false,
    remoteShareActive: false,
    remoteShareKind: '',
    remoteHasAudio: false,
    remoteAudioMuted: false,
    localShareKind: '',
    localHasAudio: false,
    localAudioMuted: false,
    autoplayAudioBlocked: false,
    remoteStream: null,
    localStream: null,
    remoteLaser: null,
    transfers: [],
    texts: [],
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
        onRemoteShareState: ({ active, kind, hasAudio }) => {
          state.remoteShareActive = active;
          state.remoteShareKind = kind;
          state.remoteHasAudio = Boolean(hasAudio);
          if (active && state.workTab !== 'screen') {
            state.workTab = 'screen';
            onToast(
              kind === 'camera'
                ? 'Perangkat lain membagikan kamera.'
                : hasAudio
                ? 'Perangkat lain membagikan layar + suara.'
                : 'Perangkat lain membagikan layar.'
            );
          }
          if (!active) {
            state.autoplayAudioBlocked = false;
            state.remoteHasAudio = false;
            clearLaser({ broadcast: false });
          }
          render();
        },
        onRemoteAudioState: ({ hasAudio, muted }) => {
          state.remoteHasAudio = Boolean(hasAudio);
          if (muted) onToast('Pengirim membisukan suara layar.');
          syncHudInPlace();
        },
        onRemoteStream: ({ stream, hasAudio }) => {
          state.remoteStream = stream || null;
          state.remoteHasAudio = Boolean(
            hasAudio || stream?.getAudioTracks?.().some((t) => t.readyState === 'live')
          );
          if (stream) {
            state.remoteShareActive = true;
            state.workTab = 'screen';
            state.autoplayAudioBlocked = false;
          } else {
            state.autoplayAudioBlocked = false;
          }
          render();
          attachStreamElements();
        },
        onLocalStream: ({ stream, kind, hasAudio }) => {
          state.localStream = stream || null;
          state.localShareKind = kind || '';
          state.localHasAudio = Boolean(hasAudio);
          state.localAudioMuted = false;
          if (stream && kind === 'screen' && !hasAudio) {
            onToast("Tips: centang 'Share tab audio' saat memilih tab jika ingin suara ikut terkirim.");
          }
          render();
          attachStreamElements();
        },
        onLaserPointer: ({ x, y, active }) => {
          if (!active) {
            clearLaser({ broadcast: false });
            return;
          }
          state.remoteLaser = { x, y };
          scheduleLaserHide();
          updateLaserDot();
        },
      });
    }
    return engine;
  }

  function scheduleLaserHide() {
    clearTimeout(remoteLaserHideTimer);
    remoteLaserHideTimer = setTimeout(() => {
      state.remoteLaser = null;
      updateLaserDot();
    }, 1400);
  }

  function clearLaser({ broadcast = false } = {}) {
    clearTimeout(remoteLaserHideTimer);
    remoteLaserHideTimer = null;
    state.remoteLaser = null;
    updateLaserDot();
    if (broadcast && engine && state.connState === 'connected') {
      try {
        engine.sendLaser(0, 0, false);
      } catch {
        // Ignore send errors on closed channel
      }
    }
  }

  function updateLaserDot() {
    if (!mountEl) return;
    const dot = mountEl.querySelector('#ld-laser-dot');
    if (!dot) return;
    const hasVideo = Boolean(state.remoteStream || state.localStream);
    if (!state.remoteLaser || !hasVideo) {
      dot.hidden = true;
      dot.style.display = 'none';
      return;
    }
    dot.hidden = false;
    dot.style.display = '';
    dot.style.left = `${(state.remoteLaser.x * 100).toFixed(2)}%`;
    dot.style.top = `${(state.remoteLaser.y * 100).toFixed(2)}%`;
  }

  function attachStreamElements() {
    if (!mountEl) return;
    const remoteVid = mountEl.querySelector('#ld-remote-video');
    if (!remoteVid) return;

    const isReceiving = Boolean(state.remoteStream);
    const targetStream = state.remoteStream || state.localStream || null;

    if (remoteVid.srcObject !== targetStream) {
      remoteVid.srcObject = targetStream;
    }

    if (!targetStream) return;

    // Sender preview MUST stay muted to prevent echo feedback loop.
    // Receiver preview defaults UNMUTED so Upin & Ipin / tab audio plays automatically!
    if (!isReceiving) {
      remoteVid.muted = true;
      if (!state.videoPaused) remoteVid.play?.().catch(() => {});
      return;
    }

    remoteVid.volume = 1;
    const wantMuted = Boolean(state.remoteAudioMuted || state.autoplayAudioBlocked);
    remoteVid.muted = wantMuted;

    if (state.videoPaused) {
      remoteVid.pause?.();
      return;
    }

    const playPromise = remoteVid.play?.();
    if (playPromise && typeof playPromise.catch === 'function') {
      playPromise.catch((err) => {
        // Browser autoplay blocked unmuted video -> gracefully start muted + show 1-tap unmute button
        if (err?.name === 'NotAllowedError' && !remoteVid.muted) {
          remoteVid.muted = true;
          state.autoplayAudioBlocked = true;
          remoteVid.play?.().catch(() => {});
          syncHudInPlace();
        }
      });
    }
  }

  function unlockReceiverAudio() {
    state.autoplayAudioBlocked = false;
    state.remoteAudioMuted = false;
    const vid = mountEl?.querySelector('#ld-remote-video');
    if (vid) {
      vid.muted = false;
      vid.volume = 1;
      vid.play?.().catch(() => {});
    }
    syncHudInPlace();
    onToast('Suara aktif.');
  }

  // =========================================================================
  // IN-PLACE FULLSCREEN & HUD UPDATES (Zero DOM wipe -> video never stops!)
  // =========================================================================
  function syncFullscreenClasses() {
    if (!mountEl) return;
    const shell = mountEl.querySelector('#ld-shell');
    const stage = mountEl.querySelector('#ld-video-stage');
    const anyFs = state.focusFullscreen || state.stageFullscreen;

    if (shell) {
      shell.classList.toggle('ld-is-fullscreen', state.focusFullscreen);
      shell.classList.toggle('is-screen-tab', state.connState === 'connected' && state.workTab === 'screen');
    }
    if (stage) stage.classList.toggle('ld-stage-fullscreen', state.stageFullscreen);
    document.body.classList.toggle('ld-focus-lock', anyFs);

    const topFsBtn = mountEl.querySelector('#ld-toggle-fullscreen');
    if (topFsBtn) {
      topFsBtn.innerHTML = `${state.focusFullscreen ? ICONS.fsExit : ICONS.fsEnter}<span>${state.focusFullscreen ? 'Keluar' : 'Fokus'}</span>`;
    }
    const innerFsBtn = mountEl.querySelector('#ld-toggle-fs-inner');
    if (innerFsBtn) {
      innerFsBtn.innerHTML = `${state.stageFullscreen ? ICONS.fsExit : ICONS.fsEnter}<span>${state.stageFullscreen ? 'Keluar Penuh' : 'Layar Penuh'}</span>`;
    }
    syncHudInPlace();
  }

  function syncHudInPlace() {
    if (!mountEl) return;
    const isReceiving = Boolean(state.remoteStream);
    const hasAudio = isReceiving ? state.remoteHasAudio : state.localHasAudio;
    const isMuted = isReceiving ? (state.remoteAudioMuted || state.autoplayAudioBlocked) : state.localAudioMuted;

    const vid = mountEl.querySelector('#ld-remote-video');
    if (vid) {
      vid.classList.toggle('is-cover', state.videoCover);
      if (state.videoPaused) vid.pause?.();
      else if (vid.srcObject) vid.play?.().catch(() => {});
    }

    const stage = mountEl.querySelector('#ld-video-stage');
    if (stage) {
      stage.classList.toggle('is-laser', state.laserMode);
      stage.classList.toggle('is-hud-hidden', state.hudHidden);
    }

    const unmuteBtn = mountEl.querySelector('#ld-unmute-banner');
    if (unmuteBtn) {
      unmuteBtn.hidden = !(isReceiving && hasAudio && state.autoplayAudioBlocked);
    }

    const pauseBtn = mountEl.querySelector('#ld-hud-pause');
    if (pauseBtn) {
      pauseBtn.classList.toggle('is-active', state.videoPaused);
      pauseBtn.innerHTML = `${state.videoPaused ? ICONS.play : ICONS.pause}<span class="ld-hud-lbl">${state.videoPaused ? 'Lanjut' : 'Jeda'}</span>`;
    }

    const audioBtn = mountEl.querySelector('#ld-hud-audio');
    if (audioBtn) {
      audioBtn.classList.toggle('is-warn', hasAudio && isMuted);
      audioBtn.classList.toggle('is-active', hasAudio && !isMuted);
      audioBtn.innerHTML = `${isMuted || !hasAudio ? ICONS.volOff : ICONS.volOn}<span class="ld-hud-lbl">${!hasAudio ? 'No Audio' : isMuted ? 'Bisu' : 'Suara'}</span>`;
    }

    const fitBtn = mountEl.querySelector('#ld-hud-fit');
    if (fitBtn) {
      fitBtn.classList.toggle('is-active', state.videoCover);
      fitBtn.innerHTML = `${ICONS.fit}<span class="ld-hud-lbl">${state.videoCover ? 'Fill' : 'Fit'}</span>`;
    }

    const laserBtn = mountEl.querySelector('#ld-hud-laser');
    if (laserBtn) {
      laserBtn.classList.toggle('is-active', state.laserMode);
    }

    const fsBtn = mountEl.querySelector('#ld-hud-fs');
    if (fsBtn) {
      fsBtn.classList.toggle('is-active', state.stageFullscreen);
      fsBtn.innerHTML = `${state.stageFullscreen ? ICONS.fsExit : ICONS.fsEnter}<span class="ld-hud-lbl">${state.stageFullscreen ? 'Keluar' : 'Penuh'}</span>`;
    }
  }

  async function requestNativeFs(el) {
    if (!el) return false;
    try {
      if (el.requestFullscreen) {
        await el.requestFullscreen({ navigationUI: 'hide' });
        return true;
      }
      if (el.webkitRequestFullscreen) {
        await el.webkitRequestFullscreen();
        return true;
      }
    } catch {
      // Fall back smoothly to CSS fixed viewport overlay
    }
    return false;
  }

  async function exitNativeFs() {
    const fsEl = document.fullscreenElement || document.webkitFullscreenElement;
    if (!fsEl) return;
    try {
      if (document.exitFullscreen) await document.exitFullscreen();
      else if (document.webkitExitFullscreen) await document.webkitExitFullscreen();
    } catch {
      // Ignore
    }
  }

  async function toggleFocusFullscreen(forceVal) {
    const next = typeof forceVal === 'boolean' ? forceVal : !state.focusFullscreen;
    state.focusFullscreen = next;
    if (!next && state.stageFullscreen) {
      state.stageFullscreen = false;
      if (nativeFsActiveForStage) {
        nativeFsActiveForStage = false;
        await exitNativeFs();
      }
    }
    state.hudHidden = false;
    syncFullscreenClasses();
  }

  async function toggleStageFullscreen(forceVal) {
    const next = typeof forceVal === 'boolean' ? forceVal : !state.stageFullscreen;
    state.stageFullscreen = next;
    state.hudHidden = false;
    syncFullscreenClasses();

    if (next) {
      const stage = mountEl?.querySelector('#ld-video-stage');
      const ok = await requestNativeFs(stage);
      nativeFsActiveForStage = ok;
      if (!ok) {
        const vid = mountEl?.querySelector('#ld-remote-video');
        // iOS Safari native video fullscreen fallback when stage requestFullscreen isn't supported
        if (vid?.webkitEnterFullscreen && /iPhone|iPad/i.test(navigator.userAgent)) {
          try {
            vid.webkitEnterFullscreen();
          } catch {
            // Keep CSS fixed stage overlay active
          }
        }
      }
      bumpHudActivity();
    } else {
      nativeFsActiveForStage = false;
      await exitNativeFs();
    }
  }

  function handleNativeFullscreenChange() {
    const fsEl = document.fullscreenElement || document.webkitFullscreenElement;
    if (!fsEl && nativeFsActiveForStage) {
      nativeFsActiveForStage = false;
      if (state.stageFullscreen) {
        state.stageFullscreen = false;
        state.hudHidden = false;
        syncFullscreenClasses();
      }
    }
  }

  function handleKeyDown(evt) {
    if (evt.key === 'Escape' && (state.stageFullscreen || state.focusFullscreen)) {
      if (state.stageFullscreen) toggleStageFullscreen(false);
      else toggleFocusFullscreen(false);
    }
  }

  function bumpHudActivity() {
    if (state.workTab !== 'screen') return;
    if (state.hudHidden) {
      state.hudHidden = false;
      mountEl?.querySelector('#ld-video-stage')?.classList.remove('is-hud-hidden');
    }
    clearTimeout(hudIdleTimer);
    if (!state.stageFullscreen && !state.focusFullscreen) return;
    hudIdleTimer = setTimeout(() => {
      if ((state.stageFullscreen || state.focusFullscreen) && state.workTab === 'screen' && (state.remoteStream || state.localStream)) {
        state.hudHidden = true;
        mountEl?.querySelector('#ld-video-stage')?.classList.add('is-hud-hidden');
      }
    }, 3000);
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
    const isRisk = item.riskLevel === 'risk';
    const isDone = item.status === 'done';
    const statusHtml =
      item.status === 'pending'
        ? item.direction === 'in'
          ? 'Menunggu izin'
          : 'Menunggu diterima...'
        : item.status === 'transferring'
        ? `${pct}% · ${escapeHtml(item.speedText || '')}${item.etaText ? ` · ${escapeHtml(item.etaText)}` : ''}`
        : isDone
        ? `<span class="ld-done-label">Selesai</span>`
        : item.status === 'rejected'
        ? 'Ditolak'
        : item.status === 'cancelled'
        ? 'Dibatalkan'
        : 'Gagal';

    return `
      <div class="ld-transfer-item ${isRisk ? 'is-risk' : ''}" data-testid="landrop-transfer-item">
        <div class="ld-transfer-head">
          <div class="ld-file-icon-box ${isRisk ? 'is-risk' : ''}">
            ${fileIconSvg(item.name, item.mimeType, isRisk)}
          </div>
          <div class="ld-transfer-info">
            <div class="ld-transfer-name">${escapeHtml(item.name)}</div>
            <div class="ld-transfer-meta">
              <span>${item.direction === 'in' ? 'Masuk' : 'Keluar'}</span>
              <span>·</span>
              <span>${escapeHtml(formatFileSize(item.size))}</span>
              <span>·</span>
              <span>${statusHtml}</span>
              ${isRisk ? `<span class="ld-risk-tag">File Eksekusi</span>` : ''}
            </div>
          </div>
          <div class="ld-btn-row" style="flex-shrink:0;">
            ${
              item.direction === 'in' && item.status === 'pending'
                ? `<button type="button" class="ld-btn-teal is-sm" data-ld-accept="${escapeHtml(item.id)}">Terima</button>
                   <button type="button" class="btn btn-ghost btn-sm" data-ld-reject="${escapeHtml(item.id)}">Tolak</button>`
                : ''
            }
            ${
              item.status === 'transferring'
                ? `<button type="button" class="btn btn-ghost btn-sm" data-ld-cancel="${escapeHtml(item.id)}">Batal</button>`
                : ''
            }
            ${
              item.direction === 'in' && isDone && item.objectUrl
                ? `<a class="ld-btn-teal is-sm" href="${escapeHtml(item.objectUrl)}" download="${escapeHtml(item.name)}">Simpan</a>`
                : ''
            }
          </div>
        </div>
        ${
          item.status === 'transferring'
            ? `<div class="ld-progress-track"><div class="ld-progress-fill" style="width:${pct}%"></div></div>`
            : ''
        }
      </div>
    `;
  }

  function renderTotalProgressBar() {
    const activeOrDone = state.transfers.filter((t) => t.status === 'transferring' || t.status === 'done');
    if (activeOrDone.length < 2) return '';
    const totalBytes = activeOrDone.reduce((acc, t) => acc + (Number(t.size) || 0), 0);
    const doneBytes = activeOrDone.reduce((acc, t) => acc + (Number(t.size) || 0) * (t.status === 'done' ? 1 : t.progress || 0), 0);
    const overallPct = totalBytes > 0 ? Math.min(100, Math.round((doneBytes / totalBytes) * 100)) : 100;
    const finishedCount = activeOrDone.filter((t) => t.status === 'done').length;

    return `
      <div class="ld-total-progress">
        <div class="ld-total-head">
          <span>Total Progres (${finishedCount}/${activeOrDone.length} file)</span>
          <span>${overallPct}%</span>
        </div>
        <div class="ld-progress-track">
          <div class="ld-progress-fill" style="width:${overallPct}%"></div>
        </div>
      </div>
    `;
  }

  function renderTransfersOnlyOrFull() {
    if (!mountEl) return;
    if (state.connState === 'connected') {
      const pendingInCount = state.transfers.filter((t) => t.direction === 'in' && t.status === 'pending').length;
      const filesTab = mountEl.querySelector('[data-ld-work-tab="files"]');
      if (filesTab) {
        let pill = filesTab.querySelector('.ld-count-pill');
        if (pendingInCount > 0) {
          if (!pill) {
            pill = document.createElement('span');
            pill.className = 'ld-count-pill';
            filesTab.appendChild(pill);
          }
          pill.textContent = String(pendingInCount);
        } else if (pill) {
          pill.remove();
        }
      }
      const listWrap = mountEl.querySelector('#ld-transfer-list-wrap');
      if (state.workTab === 'files' && listWrap) {
        listWrap.innerHTML = `
          <div class="ld-transfer-list" id="ld-transfer-list">
            ${
              state.transfers.length > 0
                ? state.transfers.map(renderTransferItem).join('')
                : `<p class="ld-card-sub" style="text-align:center;margin-top:0.3rem;">Belum ada file yang dikirim atau diterima.</p>`
            }
          </div>
          ${renderTotalProgressBar()}
        `;
        bindTransferButtons(listWrap);
      }
      return;
    }
    render();
  }

  function renderPairingView() {
    if (state.pairTab === 'offline') {
      return `
        <div class="ld-pair-grid" data-testid="landrop-offline-grid">
          <div class="ld-card">
            <h3 class="ld-card-title">1. Perangkat Pengirim (Host)</h3>
            <p class="ld-card-sub">100% tanpa server. Buat kode penawaran, kirim lewat chat/notes ke perangkat tujuan, lalu tempel balasan di bawah.</p>
            <div class="ld-join-form">
              <button type="button" class="ld-btn-teal" id="ld-offline-make-offer">Buat Kode Penawaran</button>
              ${
                state.offlineOfferOut
                  ? `<textarea class="ld-textarea" readonly id="ld-offline-offer-out">${escapeHtml(state.offlineOfferOut)}</textarea>
                     <div class="ld-btn-row">
                       <button type="button" class="ld-icon-action" id="ld-copy-offer">Salin Kode Penawaran</button>
                     </div>`
                  : ''
              }
              <label class="ld-card-sub" for="ld-offline-answer-in">Tempel Kode Balasan dari perangkat tujuan:</label>
              <textarea class="ld-textarea" id="ld-offline-answer-in" placeholder="MD1...">${escapeHtml(state.offlineAnswerIn)}</textarea>
              <button type="button" class="ld-btn-teal" id="ld-offline-complete">Hubungkan Sekarang</button>
            </div>
          </div>

          <div class="ld-card">
            <h3 class="ld-card-title">2. Perangkat Tujuan (Tamu)</h3>
            <p class="ld-card-sub">Tempel Kode Penawaran dari pengirim, lalu kirim balik Kode Balasan yang dibuat otomatis.</p>
            <div class="ld-join-form">
              <label class="ld-card-sub" for="ld-offline-offer-in">Tempel Kode Penawaran (Offer):</label>
              <textarea class="ld-textarea" id="ld-offline-offer-in" placeholder="MD1...">${escapeHtml(state.offlineOfferIn)}</textarea>
              <button type="button" class="ld-btn-teal" id="ld-offline-make-answer">Buat Kode Balasan</button>
              ${
                state.offlineAnswerOut
                  ? `<textarea class="ld-textarea" readonly id="ld-offline-answer-out">${escapeHtml(state.offlineAnswerOut)}</textarea>
                     <div class="ld-btn-row">
                       <button type="button" class="ld-icon-action" id="ld-copy-answer">Salin Kode Balasan</button>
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
          <h3 class="ld-card-title">Buat Room (Pengirim)</h3>
          <p class="ld-card-sub">Tampilkan kode &amp; QR, lalu pindai dari perangkat lain di jaringan yang sama.</p>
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
                      <button type="button" class="ld-icon-action" id="ld-copy-room">Salin Kode</button>
                      <button type="button" class="ld-icon-action" id="ld-copy-link">Salin Link</button>
                      <button type="button" class="btn btn-ghost btn-sm" id="ld-cancel-room">Tutup</button>
                    </div>
                    <div class="ld-status-note">
                      <span><span class="ld-dot is-wait" style="margin-right:0.35rem;"></span>Menunggu perangkat bergabung (berlaku 5 menit)</span>
                    </div>
                  </div>
                </div>
              `
              : `
                <div style="display:flex;flex-direction:column;gap:0.72rem;align-items:flex-start;margin-top:0.85rem;">
                  <button type="button" class="ld-btn-teal" id="ld-create-room" data-testid="landrop-create-btn">Buat Room &amp; QR Baru</button>
                </div>
              `
          }
        </div>

        <div class="ld-card">
          <h3 class="ld-card-title">Gabung ke Perangkat</h3>
          <p class="ld-card-sub">Masukkan kode 6 karakter atau pindai QR code dari pengirim.</p>
          ${
            state.scanningQr
              ? `
                <div class="ld-scanner-box">
                  <video id="ld-scanner-video" class="ld-scanner-video" playsinline muted></video>
                  <button type="button" class="ld-icon-action ld-scanner-close" id="ld-stop-scan">Tutup</button>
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
                    <button type="submit" class="ld-btn-teal" style="flex:1">Gabung Room</button>
                    <button type="button" class="ld-icon-action" id="ld-start-scan">Scan QR</button>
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
    const isReceiving = Boolean(state.remoteStream);
    const hasVideo = Boolean(state.remoteStream || state.localStream);
    const hasAudio = isReceiving ? state.remoteHasAudio : state.localHasAudio;
    const isMuted = isReceiving ? (state.remoteAudioMuted || state.autoplayAudioBlocked) : state.localAudioMuted;
    const pendingInCount = state.transfers.filter((t) => t.direction === 'in' && t.status === 'pending').length;

    const workBody =
      state.workTab === 'screen'
        ? `
          <div class="ld-card ld-stage-wrap">
            <div class="ld-stage-controls">
              <div class="ld-btn-row">
                ${
                  canScreen
                    ? `<button type="button" class="ld-btn-teal is-sm" id="ld-share-screen">${ICONS.screen}<span>Bagikan Layar + Suara</span></button>`
                    : ''
                }
                ${
                  canCam
                    ? `<button type="button" class="ld-icon-action" id="ld-share-camera">${canScreen ? 'Kamera' : 'Bagikan Kamera HP'}</button>`
                    : ''
                }
                ${
                  state.localStream
                    ? `<button type="button" class="btn btn-ghost btn-sm" id="ld-stop-share">Hentikan</button>`
                    : ''
                }
                ${
                  state.localStream && state.localShareKind === 'screen'
                    ? `<span class="ld-audio-pill ${state.localHasAudio ? '' : 'is-muted'}">${state.localHasAudio ? 'Suara tab aktif' : 'Tanpa suara (centang Share tab audio)'}</span>`
                    : ''
                }
              </div>
              <button type="button" class="ld-icon-action" id="ld-toggle-fs-inner">
                ${state.stageFullscreen ? ICONS.fsExit : ICONS.fsEnter}
                <span>${state.stageFullscreen ? 'Keluar Penuh' : 'Layar Penuh'}</span>
              </button>
            </div>
            <div id="ld-video-stage" class="ld-video-stage ${state.laserMode ? 'is-laser' : ''} ${state.hudHidden ? 'is-hud-hidden' : ''} ${state.stageFullscreen ? 'ld-stage-fullscreen' : ''}">
              ${
                hasVideo
                  ? `
                    <video id="ld-remote-video" class="ld-video-el ${state.videoCover ? 'is-cover' : ''}" playsinline autoplay ${isReceiving ? '' : 'muted'}></video>
                    <button type="button" id="ld-unmute-banner" class="ld-unmute-banner" ${isReceiving && hasAudio && state.autoplayAudioBlocked ? '' : 'hidden'}>
                      ${ICONS.volOn}<span>Ketuk untuk Aktifkan Suara</span>
                    </button>
                    <span id="ld-laser-dot" class="ld-laser-dot" hidden></span>
                    <div class="ld-stage-hud" id="ld-stage-hud">
                      <button type="button" class="ld-hud-btn ${state.videoPaused ? 'is-active' : ''}" id="ld-hud-pause" aria-label="Jeda atau lanjutkan">
                        ${state.videoPaused ? ICONS.play : ICONS.pause}<span class="ld-hud-lbl">${state.videoPaused ? 'Lanjut' : 'Jeda'}</span>
                      </button>
                      <button type="button" class="ld-hud-btn ${hasAudio && !isMuted ? 'is-active' : hasAudio && isMuted ? 'is-warn' : ''}" id="ld-hud-audio" aria-label="Aktifkan atau bisukan suara">
                        ${isMuted || !hasAudio ? ICONS.volOff : ICONS.volOn}<span class="ld-hud-lbl">${!hasAudio ? 'No Audio' : isMuted ? 'Bisu' : 'Suara'}</span>
                      </button>
                      <button type="button" class="ld-hud-btn ${state.videoCover ? 'is-active' : ''}" id="ld-hud-fit" aria-label="Ubah mode Fit atau Fill">
                        ${ICONS.fit}<span class="ld-hud-lbl">${state.videoCover ? 'Fill' : 'Fit'}</span>
                      </button>
                      <button type="button" class="ld-hud-btn ${state.laserMode ? 'is-active' : ''}" id="ld-hud-laser" aria-label="Aktifkan Laser Pointer">
                        ${ICONS.laser}<span class="ld-hud-lbl">Laser</span>
                      </button>
                      <span class="ld-hud-sep" aria-hidden="true"></span>
                      <button type="button" class="ld-hud-btn ${state.stageFullscreen ? 'is-active' : ''}" id="ld-hud-fs" aria-label="Layar penuh video">
                        ${state.stageFullscreen ? ICONS.fsExit : ICONS.fsEnter}<span class="ld-hud-lbl">${state.stageFullscreen ? 'Keluar' : 'Penuh'}</span>
                      </button>
                    </div>
                  `
                  : `
                    <div class="ld-video-empty">
                      <strong>${state.remoteShareActive ? 'Menyiapkan tampilan & suara...' : 'Belum ada layar yang dibagikan'}</strong>
                      <p>Klik <strong>Bagikan Layar + Suara</strong> di PC, lalu centang <strong>Share tab audio</strong> di jendela Chrome agar suara film/video ikut berputar di perangkat ini.</p>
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
                placeholder="Ketik teks, catatan, atau link untuk dikirim ke ${escapeHtml(state.peerLabel)}..."
              >${escapeHtml(state.textDraft)}</textarea>
              <div class="ld-btn-row" style="justify-content:flex-end;">
                <button type="submit" class="ld-btn-teal is-sm">${ICONS.send}<span>Kirim Teks</span></button>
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
            <div class="ld-selection-label">Pilih Kiriman</div>
            <div class="ld-selection-grid">
              <button type="button" class="ld-sel-tile" id="ld-pick-media">${ICONS.media}<span>Media</span></button>
              <button type="button" class="ld-sel-tile" id="ld-pick-text">${ICONS.text}<span>Teks</span></button>
              <button type="button" class="ld-sel-tile" id="ld-pick-file">${ICONS.file}<span>File</span></button>
              <button type="button" class="ld-sel-tile" id="ld-pick-folder">${ICONS.folder}<span>Folder</span></button>
            </div>
            <input type="file" id="ld-input-media" class="ld-hidden-input" accept="image/*,video/*" multiple />
            <input type="file" id="ld-input-file" class="ld-hidden-input" multiple />
            <input type="file" id="ld-input-folder" class="ld-hidden-input" webkitdirectory directory multiple />

            <div class="ld-dropzone" id="ld-dropzone" role="button" tabindex="0">
              <strong>Tarik &amp; lepas file ke sini</strong>
              <span>Langsung via Wi-Fi · 0 MB melewati server</span>
            </div>

            <div id="ld-transfer-list-wrap">
              <div class="ld-transfer-list" id="ld-transfer-list">
                ${
                  state.transfers.length > 0
                    ? state.transfers.map(renderTransferItem).join('')
                    : `<p class="ld-card-sub" style="text-align:center;margin-top:0.3rem;">Belum ada file yang dikirim atau diterima.</p>`
                }
              </div>
              ${renderTotalProgressBar()}
            </div>
          </div>
        `;

    return `
      <div class="ld-peer-card">
        <div class="ld-peer-left">
          <div class="ld-peer-icon">${isMobileLabel(state.peerLabel) ? ICONS.phone : ICONS.laptop}</div>
          <div style="min-width:0;">
            <div class="ld-peer-name">${escapeHtml(state.peerLabel)}</div>
            <div class="ld-peer-badges">
              <span class="ld-e2e-mini">● Tersambung P2P · E2E</span>
              ${state.sasCode ? `<span class="ld-sas-chip">Kode Cocok ${escapeHtml(state.sasCode)}</span>` : ''}
            </div>
          </div>
        </div>
        <button type="button" class="btn btn-ghost btn-sm" id="ld-disconnect">Putuskan</button>
      </div>

      ${workBody}

      <div class="ld-work-tabs" role="tablist">
        <button type="button" role="tab" class="ld-work-tab ${state.workTab === 'files' ? 'is-active' : ''}" data-ld-work-tab="files" aria-selected="${state.workTab === 'files'}">
          ${ICONS.send}
          <span>Kirim &amp; Terima</span>
          ${pendingInCount > 0 ? `<span class="ld-count-pill">${pendingInCount}</span>` : ''}
        </button>
        <button type="button" role="tab" class="ld-work-tab ${state.workTab === 'screen' ? 'is-active' : ''}" data-ld-work-tab="screen" aria-selected="${state.workTab === 'screen'}">
          ${ICONS.screen}
          <span>Preview Layar</span>
          ${state.remoteShareActive ? `<span class="ld-tab-dot"></span>` : ''}
        </button>
        <button type="button" role="tab" class="ld-work-tab ${state.workTab === 'text' ? 'is-active' : ''}" data-ld-work-tab="text" aria-selected="${state.workTab === 'text'}">
          ${ICONS.text}
          <span>Teks &amp; Link</span>
        </button>
      </div>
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

  function sendPickedFiles(fileList) {
    if (!fileList?.length) return;
    try {
      getEngine().sendFiles(fileList);
    } catch (err) {
      onToast(err?.message || 'Gagal mengirim file.');
    }
  }

  function bindEvents() {
    if (!mountEl) return;

    mountEl.querySelector('#ld-toggle-fullscreen')?.addEventListener('click', () => toggleFocusFullscreen());
    mountEl.querySelector('#ld-toggle-fs-inner')?.addEventListener('click', () => toggleStageFullscreen());
    mountEl.querySelector('#ld-hud-fs')?.addEventListener('click', () => toggleStageFullscreen());

    mountEl.querySelector('#ld-switch-offline')?.addEventListener('click', () => {
      state.pairTab = 'offline';
      state.error = '';
      render();
    });

    mountEl.querySelector('#ld-disconnect')?.addEventListener('click', async () => {
      clearLaser({ broadcast: false });
      state.laserMode = false;
      await getEngine().disconnect();
      state.qrSvg = '';
      state.roomCode = '';
      state.sasCode = '';
      state.remoteShareActive = false;
      state.remoteHasAudio = false;
      state.localHasAudio = false;
      state.autoplayAudioBlocked = false;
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
        const nextTab = btn.getAttribute('data-ld-work-tab') || 'files';
        if (nextTab !== 'screen') {
          state.laserMode = false;
          clearLaser({ broadcast: true });
        }
        state.workTab = nextTab;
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

    // Connected: 4-Tile LocalSend Selection Grid
    const mediaIn = mountEl.querySelector('#ld-input-media');
    const fileIn = mountEl.querySelector('#ld-input-file');
    const folderIn = mountEl.querySelector('#ld-input-folder');
    mountEl.querySelector('#ld-pick-media')?.addEventListener('click', () => mediaIn?.click());
    mountEl.querySelector('#ld-pick-file')?.addEventListener('click', () => fileIn?.click());
    mountEl.querySelector('#ld-pick-folder')?.addEventListener('click', () => folderIn?.click());
    mountEl.querySelector('#ld-pick-text')?.addEventListener('click', () => {
      state.workTab = 'text';
      render();
    });
    [mediaIn, fileIn, folderIn].forEach((inp) => {
      inp?.addEventListener('change', () => {
        sendPickedFiles(inp.files);
        inp.value = '';
      });
    });

    const dropzone = mountEl.querySelector('#ld-dropzone');
    if (dropzone && fileIn) {
      dropzone.addEventListener('click', () => fileIn.click());
      dropzone.addEventListener('dragover', (e) => {
        e.preventDefault();
        dropzone.classList.add('is-dragover');
      });
      dropzone.addEventListener('dragleave', () => dropzone.classList.remove('is-dragover'));
      dropzone.addEventListener('drop', (e) => {
        e.preventDefault();
        dropzone.classList.remove('is-dragover');
        sendPickedFiles(e.dataTransfer?.files);
      });
    }
    bindTransferButtons(mountEl);

    // Connected: Screen Share + Audio + HUD (in-place updates, zero DOM tear-down!)
    mountEl.querySelector('#ld-share-screen')?.addEventListener('click', async () => {
      try {
        await getEngine().startMediaShare('screen', { withAudio: true });
      } catch (err) {
        if (err?.name !== 'NotAllowedError') {
          onToast(err?.message || 'Gagal membagikan layar.');
        }
      }
    });
    mountEl.querySelector('#ld-share-camera')?.addEventListener('click', async () => {
      try {
        await getEngine().startMediaShare('camera', { withAudio: true });
      } catch (err) {
        if (err?.name !== 'NotAllowedError') {
          onToast(err?.message || 'Gagal membuka kamera.');
        }
      }
    });
    mountEl.querySelector('#ld-stop-share')?.addEventListener('click', () => {
      state.laserMode = false;
      clearLaser({ broadcast: true });
      getEngine().stopLocalShare({ notify: true });
    });

    mountEl.querySelector('#ld-unmute-banner')?.addEventListener('click', unlockReceiverAudio);

    mountEl.querySelector('#ld-hud-pause')?.addEventListener('click', () => {
      state.videoPaused = !state.videoPaused;
      syncHudInPlace();
    });
    mountEl.querySelector('#ld-hud-audio')?.addEventListener('click', () => {
      const isReceiving = Boolean(state.remoteStream);
      if (isReceiving) {
        if (!state.remoteHasAudio) {
          onToast("Layar ini dibagikan tanpa audio. Pengirim perlu mencentang 'Share tab audio'.");
          return;
        }
        if (state.autoplayAudioBlocked) {
          unlockReceiverAudio();
          return;
        }
        state.remoteAudioMuted = !state.remoteAudioMuted;
        const vid = mountEl?.querySelector('#ld-remote-video');
        if (vid) vid.muted = state.remoteAudioMuted;
        syncHudInPlace();
      } else {
        if (!state.localHasAudio) {
          onToast("Audio belum ikut dibagikan. Centang 'Share tab audio' saat memilih tab.");
          return;
        }
        state.localAudioMuted = getEngine().setLocalAudioMuted(!state.localAudioMuted);
        syncHudInPlace();
      }
    });
    mountEl.querySelector('#ld-hud-fit')?.addEventListener('click', () => {
      state.videoCover = !state.videoCover;
      syncHudInPlace();
    });
    mountEl.querySelector('#ld-hud-laser')?.addEventListener('click', () => {
      state.laserMode = !state.laserMode;
      if (!state.laserMode) {
        clearLaser({ broadcast: true });
      }
      syncHudInPlace();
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
        scheduleLaserHide();
        updateLaserDot();
        getEngine().sendLaser(x, y, true);
      });
      stage.addEventListener('pointerdown', (e) => {
        if (e.target.closest?.('#ld-stage-hud, #ld-unmute-banner')) return;
        bumpHudActivity();
        if (!state.laserMode || (!state.remoteStream && !state.localStream)) return;
        const rect = stage.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) return;
        const x = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
        const y = Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height));
        state.remoteLaser = { x, y };
        scheduleLaserHide();
        updateLaserDot();
        getEngine().sendLaser(x, y, true);
      });
      stage.addEventListener('pointerup', (e) => {
        if (e.pointerType === 'touch' || e.pointerType === 'pen') {
          clearLaser({ broadcast: true });
        }
      });
      stage.addEventListener('pointercancel', () => {
        clearLaser({ broadcast: true });
      });
      stage.addEventListener('pointerleave', () => {
        if (state.laserMode || state.remoteLaser) {
          clearLaser({ broadcast: true });
        }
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
    const eng = getEngine();
    const alias = eng.alias || { name: 'Perangkat', tag: '#00' };
    const isRoomMissingErr = /tidak ditemukan|kedaluwarsa|berakhir|terjangkau/i.test(state.error);

    mountEl.innerHTML = `
      <div class="ld-shell ${state.focusFullscreen ? 'ld-is-fullscreen' : ''} ${isConnected && state.workTab === 'screen' ? 'is-screen-tab' : ''}" id="ld-shell" data-testid="landrop-hub">
        <div class="ld-shell-inner">
          <div class="ld-card ld-top-bar">
            <div class="ld-identity">
              <div class="ld-device-avatar">${isMobileLabel(eng.deviceSummary) ? ICONS.phone : ICONS.laptop}</div>
              <div class="ld-identity-text">
                <div class="ld-alias-row">
                  <span class="ld-alias-name">${escapeHtml(alias.name)}</span>
                  <span class="ld-tag-chip">${escapeHtml(alias.tag)}</span>
                </div>
                <div class="ld-identity-sub">
                  <span class="ld-dot ${isConnected ? '' : state.connState === 'waiting' || state.connState === 'connecting' ? 'is-wait' : 'is-idle'}"></span>
                  <span>${escapeHtml(eng.deviceSummary)}</span>
                  <span>·</span>
                  <span class="ld-e2e-mini">E2E P2P</span>
                </div>
              </div>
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
                  : ''
              }
              <button type="button" class="ld-icon-action" id="ld-toggle-fullscreen" data-testid="landrop-fullscreen-btn">
                ${state.focusFullscreen ? ICONS.fsExit : ICONS.fsEnter}
                <span>${state.focusFullscreen ? 'Keluar' : 'Fokus'}</span>
              </button>
            </div>
          </div>

          ${
            state.error
              ? `
                <div class="ld-status-note is-error" role="alert">
                  <span>${escapeHtml(state.error)}</span>
                  ${
                    isRoomMissingErr && state.pairTab === 'quick'
                      ? `<button type="button" class="ld-icon-action" id="ld-switch-offline">Pakai Offline 0-Server</button>`
                      : ''
                  }
                </div>
              `
              : ''
          }
          ${
            !state.error && state.statusMsg && !isConnected
              ? `<div class="ld-status-note" role="status"><span>${escapeHtml(state.statusMsg)}</span></div>`
              : ''
          }

          ${isConnected ? renderConnectedView() : renderPairingView()}

          <div class="ld-security-foot">
            <span>Langsung antar perangkat lewat Wi-Fi/hotspot tanpa disimpan di server.</span>
            <span>Cocokkan kode 4 digit sebelum berbagi file sensitif.</span>
          </div>
        </div>
      </div>
    `;

    syncFullscreenClasses();
    bindEvents();
    updateLaserDot();
    attachStreamElements();
  }

  return {
    mount(el) {
      ensureLandropCss();
      mountEl = el;
      document.addEventListener('fullscreenchange', handleNativeFullscreenChange);
      document.addEventListener('webkitfullscreenchange', handleNativeFullscreenChange);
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
      document.removeEventListener('webkitfullscreenchange', handleNativeFullscreenChange);
      document.removeEventListener('keydown', handleKeyDown);
      if (state.focusFullscreen || state.stageFullscreen) {
        state.focusFullscreen = false;
        state.stageFullscreen = false;
        document.body.classList.remove('ld-focus-lock');
        exitNativeFs();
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
