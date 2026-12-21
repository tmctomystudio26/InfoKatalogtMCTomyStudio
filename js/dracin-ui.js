/**
 * Drama China (Dracin) Gratis Tanpa Iklan — Real-Time 17-Platform Native Short-Drama UI Controller (v73).
 * Features:
 * - Instant 0ms Warm-Start Catalog (92+ verified native items) + live expansion to 150+ dramas
 *   across 17+ short-drama platforms (DramaBox VIP/ForYou/Dubbing, PineDrama TikTok FYP,
 *   Melolo, NetShort, NunoMix Dub Indo, ReelShort, ShortMax, GoodShort, FlickReels,
 *   FreeReels, DramaWave, FlexTV, KalosTV, MoboReels, MyDrama, StardustTV, Vigloo).
 * - 100% Native Vertical 9:16 HTML5 <video> Player (Direct MP4 + self-hosted HLS.js +
 *   WebCrypto CENC-AES-CTR decryptor for Melolo) — ZERO Dailymotion screen-recordings!
 * - 100% VIP Unlocked from Episode 1 to Finale + Dedicated "🔥 Mode FYP TikTok" vertical feed
 *   where users swipe/hop through viral FYP dramas and tap "Tonton Full Episode (Ep 1–Tamat Gratis)".
 */

import {
  DRACIN_GENRES,
  DRACIN_PLAYBACK_SPEEDS,
  DRACIN_SUBTITLE_LANGS,
  buildDramaImageProxyUrl,
  buildDracinPosterSvgDataUri,
  buildEpisodeList,
  buildEpisodeRanges,
  clampEpisodeNumber,
  computeDracinVerticalDragOffset,
  computePreloadEpisodeTargets,
  decideDracinVerticalSwipeOutcome,
  filterDracinCatalog,
  formatDracinUserError,
  formatShortQualityBadge,
  getActiveSubtitleCue,
  getGenreLabel,
  getNextPrevEpisode,
  isFullFreeDrama,
  isIndonesianShortDrama,
  parseServerResolutionHeight,
  pickBestPlaybackServer,
  platformSupportsEpisodeComments,
  resolveAutoSubtitleLang,
  resolveCleanScreenState,
  resolveNextMuteState,
  shouldPreserveFullscreenOnEpisodeChange,
  toggleFavoriteDramaId,
  upsertWatchHistory,
} from './dracin-logic.js?v=127';
import {
  clearDracinFeedCaches,
  fetchAiDramaInsights,
  fetchDramaDetail,
  fetchEpisodeComments,
  fetchUnifiedDracinCatalog,
  findCrossPlatformDramaMatches,
  getEpisodeSubtitles,
  getWarmDracinCatalog,
  identifyDracinFromMedia,
  prefetchEpisodePlayback,
  resolveEpisodePlayback,
  resolveSansekaiEpisodePlayback,
} from './dracin.js?v=127';
import {
  attachClearKeyEme,
  fetchAndDecryptCencMp4,
} from './dracin-cenc.js?v=126';
import {
  computeProgressiveRenderLimit,
  detectLowEndDevice,
  shouldEnableDualVideoPreload,
  shouldUseNativeDomFullscreen,
} from './perf-guard.js?v=126';

const HISTORY_STORAGE_KEY = 'manifestudio_dracin_history_v1';
const FAVORITES_STORAGE_KEY = 'manifestudio_dracin_favorites_v1';
const QUALITY_STORAGE_KEY = 'manifestudio_dracin_quality_v1';

let hlsScriptPromise = null;

function ensureHlsLibrary() {
  if (typeof window !== 'undefined' && window.Hls) {
    return Promise.resolve(window.Hls);
  }
  if (hlsScriptPromise) return hlsScriptPromise;
  hlsScriptPromise = new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = './js/vendor/hls.min.js?v=126';
    script.async = true;
    script.onload = () => resolve(window.Hls || null);
    script.onerror = () => {
      hlsScriptPromise = null;
      reject(new Error('Gagal memuat mesin HLS'));
    };
    document.head.appendChild(script);
  });
  return hlsScriptPromise;
}

function escapeHtml(str) {
  return String(str ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function readStorageJson(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw);
    return parsed ?? fallback;
  } catch {
    return fallback;
  }
}

function writeStorageJson(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Ignore storage quota
  }
}

function formatClockTime(sec = 0) {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${m}:${String(r).padStart(2, '0')}`;
}

export function createDracinController({ onToast = () => {} } = {}) {
  const initialWarmCatalog = getWarmDracinCatalog();
  const state = {
    view: 'discover', // 'discover' | 'player' | 'clip' | 'history' | 'favorites'
    catalog: initialWarmCatalog,
    platformCatalogs: {
      all: { page: 1, hasMore: true, count: initialWarmCatalog.length },
    },
    activeSources: ['17 Platform Native Terpadu'],
    loadingFeed: false,
    syncingLive: false,
    loadingMore: false,
    feedError: '',
    platformId: 'all',
    genreId: 'all',
    searchQuery: '',
    discoverLimit: 0,
    continueDropdownOpen: false,

    // TikTok FYP Mode state
    fypMode: false,
    fypIndex: 0,

    // Active player state
    activeDrama: null,
    activeDramaId: null,
    currentEpisode: 1,
    epRangeStart: 1,
    isPlaying: false,
    elapsedSec: 0,
    durationSec: 0,
    playbackSpeed: 1,
    autoNext: true,
    userMuted: false,
    isMuted: false,
    autoplayMutedNotice: false,
    isFullscreen: false,
    cleanScreen: false,
    fullscreenDrawerOpen: false,
    swipeHintText: '',

    // Playback servers & real media state
    servers: [],
    activeServerId: '',
    preferredQuality: readStorageJson(QUALITY_STORAGE_KEY, 'auto') || 'auto',
    apiSubtitles: [],
    resolvingStream: false,
    streamStatusText: '',
    streamError: '',
    streamLocked: false,
    searchingSansekai: false,
    sansekaiFallbackNote: '',
    triedServerIds: new Set(),

    // Multi-language subtitles
    userSubtitleOverride: null,
    subtitleLang: 'id',
    subtitleReason: '',
    subtitleCues: [],
    subtitleIsReal: false,

    // AI Drama insights & Multi-Signal Cross-Platform Matcher
    aiInsightsMap: {},
    aiInsightsLoading: false,
    crossMatchesLoading: false,
    crossMatchesDramaId: '',
    crossMatchesResult: null,
    crossMatchesError: '',

    // Real-Time Platform Episode Comments (hidden completely when platform doesn't support comments)
    commentsLoading: false,
    commentsSupported: false,
    commentsSourceLabel: '',
    commentsList: [],
    commentsError: '',

    // Clip / Screenshot AI Identifier state
    clipFile: null,
    clipFileName: '',
    clipPreviewUrl: '',
    clipClue: '',
    clipLoading: false,
    clipProgress: 0,
    clipProgressLabel: '',
    clipResult: null,
    clipError: '',

    // Persisted history & favorites
    history: readStorageJson(HISTORY_STORAGE_KEY, []),
    favorites: readStorageJson(FAVORITES_STORAGE_KEY, []),
  };

  let hostEl = null;
  let posterFallbackBoundEl = null;
  let swipeHintTimer = null;
  let wheelLockUntil = 0;
  let wheelAccumY = 0;
  let wheelSnapTimer = null;
  let swipeAnimating = false;
  let swipeResetTimer = null;
  let suppressNextTapUntil = 0;
  let hasInitialFetched = false;
  let globalListenersBound = false;
  let cinemaFsHistoryPushed = false;
  let ignoreNextPopstate = false;
  let fullscreenTransitionBusy = false;
  let activeHls = null;
  let activeBlobUrl = '';
  let activeEmeCleanup = null;
  let activeMediaAbort = null;
  let streamSessionToken = 0;
  let pendingSeekSec = 0;
  let fsPendingResume = false;
  let lastDiscoverScrollY = 0;
  let scrollGuardCancel = null;

  // Background dual-video preloader & Melolo CENC LRU decrypted blob cache
  let preloadHls = null;
  let preloadAbort = null;
  let preloadSessionToken = 0;
  let preloadSlot = null;
  const decryptedBlobCache = new Map();

  function cancelPendingScrollGuard() {
    if (typeof scrollGuardCancel === 'function') {
      scrollGuardCancel();
      scrollGuardCancel = null;
    }
  }

  function computePlayerStageScrollTop() {
    const target =
      hostEl?.querySelector('#dracin-player-stage') ||
      hostEl?.querySelector('.dracin-fyp-banner') ||
      hostEl?.querySelector('.dracin-player-layout') ||
      hostEl;
    if (!target || typeof target.getBoundingClientRect !== 'function') return 0;
    const headerEl = document.querySelector('.site-header');
    const headerHeight = headerEl ? Math.ceil(headerEl.getBoundingClientRect().height) : 64;
    const offset = Math.min(92, Math.max(52, headerHeight + 10));
    const rect = target.getBoundingClientRect();
    return Math.max(0, Math.round(rect.top + window.scrollY - offset));
  }

  function scrollPlayerStageToTop() {
    cancelPendingScrollGuard();
    if (typeof window === 'undefined' || state.view !== 'player' || state.isFullscreen) return;

    let cancelled = false;
    const timers = [];
    let rafId = 0;

    const cleanup = () => {
      if (cancelled) return;
      cancelled = true;
      if (rafId) cancelAnimationFrame(rafId);
      while (timers.length) clearTimeout(timers.pop());
      window.removeEventListener('touchstart', cleanup);
      window.removeEventListener('wheel', cleanup);
      window.removeEventListener('pointerdown', cleanup);
    };

    const performAlign = () => {
      if (cancelled || state.view !== 'player' || state.isFullscreen) return;
      const top = computePlayerStageScrollTop();
      try {
        window.scrollTo({ top, behavior: 'instant' });
      } catch {
        window.scrollTo(0, top);
      }
    };

    window.addEventListener('touchstart', cleanup, { once: true, passive: true });
    window.addEventListener('wheel', cleanup, { once: true, passive: true });
    window.addEventListener('pointerdown', cleanup, { once: true, passive: true });
    scrollGuardCancel = cleanup;

    performAlign();
    rafId = requestAnimationFrame(() => {
      performAlign();
      timers.push(setTimeout(performAlign, 120));
      timers.push(
        setTimeout(() => {
          performAlign();
          cleanup();
          if (scrollGuardCancel === cleanup) scrollGuardCancel = null;
        }, 300)
      );
    });
  }

  function isMobileDeviceEnv() {
    if (typeof navigator !== 'undefined' && /android|iphone|ipad|ipod|mobile/i.test(navigator.userAgent || '')) {
      return true;
    }
    return typeof window !== 'undefined' && window.innerWidth <= 900;
  }

  function isLowEndDeviceEnv() {
    return (
      (typeof document !== 'undefined' && document.documentElement.dataset.perf === 'lite') ||
      detectLowEndDevice()
    );
  }

  function pickServerForDevice(servers = state.servers, preferredId = null) {
    return pickBestPlaybackServer(servers, preferredId, {
      preferredQuality: state.preferredQuality || 'auto',
      isLowEnd: isLowEndDeviceEnv(),
      isMobile: isMobileDeviceEnv(),
    });
  }

  function switchActiveServer(srvId, { qualityPref = null, preserveTime = true, silentToast = false } = {}) {
    const target = state.servers.find((s) => s.id === srvId);
    if (!target) return;
    if (qualityPref !== null) {
      state.preferredQuality = qualityPref;
      writeStorageJson(QUALITY_STORAGE_KEY, qualityPref);
    }
    const videoEl = hostEl?.querySelector('#dracin-html5-video');
    if (preserveTime && videoEl && Number.isFinite(videoEl.currentTime) && videoEl.currentTime > 0.5) {
      pendingSeekSec = videoEl.currentTime;
    }
    primeVideoAudioGesture();
    state.activeServerId = target.id;
    state.triedServerIds = new Set();
    if (!silentToast) {
      const badge = formatShortQualityBadge(target);
      onToast(`Resolusi beralih ke ${badge} (${target.label})`);
      showSwipeHint(`Resolusi ${badge} aktif`);
    }
    if (!hostEl?.querySelector('#dracin-player-stage')) {
      render();
    } else {
      syncPlayerEpisodeUiInPlace(getActiveDrama());
    }
    attachMediaToActiveStage();
  }

  function getFypQueue() {
    const fypPool = filterDracinCatalog(state.catalog, {
      platformId: 'all',
      genreId: 'fyp-tiktok',
      query: '',
    });
    return fypPool.length > 0 ? fypPool : state.catalog;
  }

  function getBlobCacheKey(dramaId, ep, url) {
    return `${dramaId}::ep${ep}::${url}`;
  }

  function isBlobInUse(blobUrl) {
    if (!blobUrl) return false;
    const activeVid = hostEl?.querySelector('#dracin-html5-video');
    const standbyVid = hostEl?.querySelector('#dracin-preload-video');
    return (
      activeBlobUrl === blobUrl ||
      preloadSlot?.blobUrl === blobUrl ||
      activeVid?.currentSrc === blobUrl ||
      activeVid?.src === blobUrl ||
      standbyVid?.currentSrc === blobUrl ||
      standbyVid?.src === blobUrl
    );
  }

  function storeDecryptedBlob(key, blobUrl) {
    if (!key || !blobUrl) return;
    if (decryptedBlobCache.has(key)) {
      decryptedBlobCache.delete(key);
    }
    decryptedBlobCache.set(key, blobUrl);
    while (decryptedBlobCache.size > 3) {
      let evicted = false;
      for (const [k, url] of decryptedBlobCache.entries()) {
        if (!isBlobInUse(url)) {
          decryptedBlobCache.delete(k);
          try {
            URL.revokeObjectURL(url);
          } catch {
            // Ignore
          }
          evicted = true;
          break;
        }
      }
      if (!evicted) break;
    }
  }

  function clearDecryptedBlobCache() {
    for (const url of decryptedBlobCache.values()) {
      try {
        URL.revokeObjectURL(url);
      } catch {
        // Ignore
      }
    }
    decryptedBlobCache.clear();
  }

  function destroyPreloadEngine() {
    preloadSessionToken += 1;
    if (preloadAbort) {
      try {
        preloadAbort.abort();
      } catch {
        // Ignore
      }
      preloadAbort = null;
    }
    if (preloadHls) {
      try {
        preloadHls.destroy();
      } catch {
        // Ignore
      }
      preloadHls = null;
    }
    preloadSlot = null;
    const standby = hostEl?.querySelector('#dracin-preload-video');
    if (standby) {
      try {
        standby.pause();
        standby.removeAttribute('src');
        standby.removeAttribute('data-preload-episode');
        standby.load();
      } catch {
        // Ignore
      }
    }
  }

  function destroyActiveMediaEngine({ resetVideoElement = true } = {}) {
    if (activeMediaAbort) {
      try {
        activeMediaAbort.abort();
      } catch {
        // Ignore
      }
      activeMediaAbort = null;
    }
    if (activeHls) {
      try {
        activeHls.destroy();
      } catch {
        // Ignore
      }
      activeHls = null;
    }
    if (activeEmeCleanup) {
      try {
        activeEmeCleanup();
      } catch {
        // Ignore
      }
      activeEmeCleanup = null;
    }
    if (activeBlobUrl) {
      const stillCached = Array.from(decryptedBlobCache.values()).includes(activeBlobUrl);
      if (!stillCached) {
        try {
          URL.revokeObjectURL(activeBlobUrl);
        } catch {
          // Ignore
        }
      }
      activeBlobUrl = '';
    }
    if (resetVideoElement) {
      const vid = hostEl?.querySelector('#dracin-html5-video');
      if (vid) {
        try {
          vid.pause();
          vid.removeAttribute('src');
          vid.load();
        } catch {
          // Ignore
        }
      }
      const ytFrame = hostEl?.querySelector('#dracin-youtube-iframe');
      if (ytFrame) {
        try {
          ytFrame.hidden = true;
          ytFrame.removeAttribute('src');
        } catch {
          // Ignore
        }
      }
    }
  }

  function bindPosterFallbackListener(targetEl) {
    if (!targetEl || posterFallbackBoundEl === targetEl) return;
    posterFallbackBoundEl = targetEl;
    targetEl.addEventListener(
      'error',
      (evt) => {
        const img = evt?.target;
        if (!img || img.tagName !== 'IMG') return;
        const rawUrl = String(img.getAttribute('data-raw-poster') || '').trim();
        const fallbackSvg = String(img.getAttribute('data-fallback-poster') || '').trim();
        const step = img.dataset.imgStep || '';

        if (!step && rawUrl && /^https?:\/\//i.test(rawUrl)) {
          const proxyUrl = buildDramaImageProxyUrl(rawUrl);
          if (proxyUrl && img.src !== proxyUrl && !img.src.includes('/api/drama-proxy?')) {
            img.dataset.imgStep = 'proxy';
            img.src = proxyUrl;
            return;
          }
        }
        if ((step === '' || step === 'proxy') && rawUrl && /^https?:\/\//i.test(rawUrl) && !/wsrv\.nl|weserv\.nl/i.test(rawUrl)) {
          img.dataset.imgStep = 'wsrv';
          img.src = `https://wsrv.nl/?url=${encodeURIComponent(rawUrl.replace(/^https?:\/\//i, ''))}&w=440&output=webp&q=82`;
          return;
        }
        if (fallbackSvg && step !== 'done') {
          img.dataset.imgStep = 'done';
          img.src = fallbackSvg;
        }
      },
      true
    );
  }

  function getActiveDrama() {
    if (state.activeDrama) return state.activeDrama;
    if (!state.activeDramaId) return state.catalog[0] || null;
    return state.catalog.find((d) => d.id === state.activeDramaId) || state.catalog[0] || null;
  }

  function upsertDramaInCatalog(drama) {
    if (!drama || !drama.id) return;
    const idx = state.catalog.findIndex((d) => d.id === drama.id);
    if (idx >= 0) {
      state.catalog[idx] = { ...state.catalog[idx], ...drama };
    } else {
      state.catalog.unshift(drama);
    }
    if (state.activeDrama && state.activeDrama.id === drama.id) {
      state.activeDrama = { ...state.activeDrama, ...drama };
    }
  }

  function persistHistory(drama, episodeNumber, progressPercent = 10) {
    if (!drama) return;
    state.history = upsertWatchHistory(state.history, {
      dramaId: drama.id,
      sourceId: drama.sourceId || '',
      nunoPlatform: drama.nunoPlatform || drama.platformId || '',
      apiProvider: drama.apiProvider || 'nunodrama',
      title: drama.title,
      platformId: drama.platformId,
      platformName: drama.platformName,
      poster: drama.poster || drama.fallbackPoster,
      episode: episodeNumber,
      totalEpisodes: drama.totalEpisodes,
      progressPercent,
      subtitleLang: state.subtitleLang,
      updatedAt: Date.now(),
    });
    writeStorageJson(HISTORY_STORAGE_KEY, state.history);
  }

  function showSwipeHint(msg) {
    state.swipeHintText = msg;
    clearTimeout(swipeHintTimer);
    const pill = hostEl?.querySelector('#dracin-swipe-toast');
    if (pill) {
      pill.textContent = msg;
      pill.hidden = false;
    }
    swipeHintTimer = setTimeout(() => {
      state.swipeHintText = '';
      const p = hostEl?.querySelector('#dracin-swipe-toast');
      if (p) p.hidden = true;
    }, 1800);
  }

  function syncPlayerLiveDom() {
    if (!hostEl || state.view !== 'player') return;
    const subEl = hostEl.querySelector('#dracin-live-subtitle');
    const progFill = hostEl.querySelector('#dracin-progress-fill');
    const timeLabel = hostEl.querySelector('#dracin-time-label');
    const playBtn = hostEl.querySelector('#dracin-toggle-play-btn');

    if (subEl) {
      if (state.subtitleLang === 'off' || !state.subtitleIsReal || state.subtitleCues.length === 0) {
        subEl.hidden = true;
      } else {
        const cue = getActiveSubtitleCue(state.subtitleCues, state.elapsedSec, { loop: false });
        subEl.hidden = !cue?.text;
        if (cue?.text) subEl.textContent = cue.text;
      }
    }

    const dur = Math.max(1, state.durationSec || 0);
    const pct = state.durationSec > 0 ? Math.min(100, (state.elapsedSec / dur) * 100) : 0;
    if (progFill) progFill.style.width = `${pct.toFixed(2)}%`;
    if (timeLabel) {
      timeLabel.textContent =
        state.durationSec > 0
          ? `${formatClockTime(state.elapsedSec)} / ${formatClockTime(state.durationSec)}`
          : `${formatClockTime(state.elapsedSec)} / --:--`;
    }
    if (playBtn) {
      const playingFlag = String(Boolean(state.isPlaying));
      if (playBtn.dataset.playing !== playingFlag) {
        playBtn.dataset.playing = playingFlag;
        playBtn.setAttribute('aria-label', state.isPlaying ? 'Jeda video' : 'Putar video');
        playBtn.classList.toggle('is-playing', state.isPlaying);
        playBtn.innerHTML = state.isPlaying
          ? `<svg width="24" height="24" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="6" y="4" width="4" height="16" rx="1"/><rect x="14" y="4" width="4" height="16" rx="1"/></svg>`
          : `<svg width="24" height="24" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><polygon points="6 4 20 12 6 20 6 4"/></svg>`;
      }
    }
  }

  function syncMuteUiInPlace() {
    const muteBtn = hostEl?.querySelector('#dracin-rail-mute-btn');
    const unmuteBanner = hostEl?.querySelector('#dracin-unmute-banner');
    if (muteBtn) {
      muteBtn.classList.toggle('is-active', !state.isMuted);
      muteBtn.setAttribute('aria-label', state.isMuted ? 'Nyalakan suara' : 'Bisukan suara');
      muteBtn.innerHTML = state.isMuted
        ? `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><line x1="23" y1="9" x2="17" y2="15"/><line x1="17" y1="9" x2="23" y2="15"/></svg><span>Bisu</span>`
        : `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14"/></svg><span>Suara</span>`;
    }
    if (unmuteBanner) {
      unmuteBanner.hidden = !state.autoplayMutedNotice || !state.isMuted;
    }
  }

  function syncStageChromeInPlace() {
    const stageEl = hostEl?.querySelector('#dracin-player-stage');
    if (!stageEl) return;
    stageEl.classList.toggle('is-fullscreen', state.isFullscreen);
    stageEl.classList.toggle('is-clean-screen', state.isFullscreen && state.cleanScreen);
    stageEl.setAttribute('data-fullscreen', state.isFullscreen ? 'true' : 'false');
    stageEl.setAttribute('data-clean-screen', state.isFullscreen && state.cleanScreen ? 'true' : 'false');

    const fsBtn = hostEl?.querySelector('#dracin-fs-toggle-top');
    if (fsBtn) {
      fsBtn.textContent = state.isFullscreen ? 'Keluar Full' : 'Layar Penuh';
    }
    const cleanTopBtn = hostEl?.querySelector('#dracin-clean-fs-btn');
    if (cleanTopBtn) {
      cleanTopBtn.hidden = !state.isFullscreen;
    }
    const railCleanBtn = hostEl?.querySelector('#dracin-rail-clean-btn');
    if (railCleanBtn) {
      railCleanBtn.hidden = !state.isFullscreen;
      railCleanBtn.classList.toggle('is-active', state.cleanScreen);
    }
    const restoreBtn = hostEl?.querySelector('#dracin-restore-hud-btn');
    if (restoreBtn) {
      restoreBtn.hidden = !(state.isFullscreen && state.cleanScreen);
    }
    const railFsBtn = hostEl?.querySelector('#dracin-rail-fs-btn');
    if (railFsBtn) {
      const span = railFsBtn.querySelector('span');
      if (span) span.textContent = state.isFullscreen ? 'Kecilkan' : 'Full';
    }
    const metaSwipe = hostEl?.querySelector('#dracin-fs-swipe-hint');
    if (metaSwipe) {
      metaSwipe.hidden = !state.isFullscreen;
    }
  }

  function setStatusOverlay(loading, message = '', isError = false) {
    state.resolvingStream = loading;
    state.streamStatusText = loading ? message : '';
    state.streamError = isError ? message : '';
    const loader = hostEl?.querySelector('#dracin-media-loader');
    const errBox = hostEl?.querySelector('#dracin-media-error');
    if (loader) {
      loader.hidden = !loading;
      const txt = loader.querySelector('span');
      if (txt && message) txt.textContent = message;
    }
    if (errBox) {
      errBox.hidden = !isError;
      const txt = errBox.querySelector('p');
      if (txt && isError) txt.textContent = message;
      const prevErrBtn = errBox.querySelector('#dracin-error-prev-ep-btn');
      if (prevErrBtn) prevErrBtn.hidden = state.currentEpisode <= 1;
      const skBtn = errBox.querySelector('#dracin-sansekai-fallback-btn');
      if (skBtn) {
        skBtn.disabled = state.searchingSansekai;
        skBtn.textContent = state.searchingSansekai ? 'Menghubungkan Server VIP-Free...' : '🔓 Buka Server VIP-Free';
      }
      const crossBtn = errBox.querySelector('#dracin-find-cross-platform-btn');
      if (crossBtn) {
        crossBtn.disabled = state.crossMatchesLoading;
        crossBtn.textContent = state.crossMatchesLoading
          ? 'Mencocokkan Platform...'
          : 'Cari di Platform Lain';
      }
    }
  }

  function setCleanScreenMode(forceVal = null) {
    state.cleanScreen = resolveCleanScreenState(state.cleanScreen, state.isFullscreen, forceVal);
    if (state.cleanScreen) {
      state.fullscreenDrawerOpen = false;
      const drawer = hostEl?.querySelector('.dracin-fs-drawer');
      if (drawer) drawer.remove();
    }
    syncStageChromeInPlace();
    if (state.cleanScreen) {
      showSwipeHint('Mode Layar Bersih aktif · Ketuk layar untuk kembalikan menu');
    }
  }

  function primeVideoAudioGesture() {
    const vid = hostEl?.querySelector('#dracin-html5-video');
    if (vid) {
      vid.defaultMuted = false;
      vid.muted = Boolean(state.userMuted);
      vid.volume = 1;
    }
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (AudioCtx) {
        if (!window.__dracinAudioUnlockCtx) {
          window.__dracinAudioUnlockCtx = new AudioCtx();
        }
        if (window.__dracinAudioUnlockCtx.state === 'suspended') {
          window.__dracinAudioUnlockCtx.resume().catch(() => {});
        }
      }
    } catch {
      // Ignore if AudioContext unavailable
    }
  }

  function armOneShotAutoUnmute() {
    if (!hostEl || state.userMuted) return;
    const onNextTap = () => {
      if (state.userMuted) return;
      const vid = hostEl?.querySelector('#dracin-html5-video');
      if (vid) {
        vid.defaultMuted = false;
        vid.muted = false;
        vid.volume = 1;
        if (vid.paused) vid.play().catch(() => {});
      }
      state.isMuted = false;
      state.autoplayMutedNotice = false;
      syncMuteUiInPlace();
    };
    hostEl.addEventListener('pointerdown', onNextTap, { once: true, capture: true });
  }

  async function attemptPlayVideo(videoEl) {
    if (!videoEl) return;
    videoEl.playbackRate = state.playbackSpeed;
    videoEl.defaultMuted = false;
    videoEl.volume = 1;
    const initialMute = resolveNextMuteState({ userMuted: state.userMuted, autoplayBlocked: false });
    videoEl.muted = initialMute.effectiveMuted;
    state.isMuted = initialMute.effectiveMuted;
    state.autoplayMutedNotice = false;

    try {
      await videoEl.play();
      state.isPlaying = true;
      if (!state.userMuted) {
        videoEl.muted = false;
        videoEl.volume = 1;
        state.isMuted = false;
      }
      state.autoplayMutedNotice = false;
      syncPlayerLiveDom();
      syncMuteUiInPlace();
    } catch {
      if (!state.userMuted) {
        const blocked = resolveNextMuteState({ userMuted: state.userMuted, autoplayBlocked: true });
        videoEl.muted = blocked.effectiveMuted;
        state.isMuted = blocked.effectiveMuted;
        state.autoplayMutedNotice = blocked.showUnmuteNotice;
        try {
          await videoEl.play();
          state.isPlaying = true;
        } catch {
          state.isPlaying = false;
        }
        armOneShotAutoUnmute();
        syncPlayerLiveDom();
        syncMuteUiInPlace();
      } else {
        state.isPlaying = false;
        syncPlayerLiveDom();
      }
    }
  }

  function renderServerButtonsHtml(activeServer) {
    const hasVipFreeServer = state.servers.some(
      (s) => s.provider === 'nunodrama' || s.provider === 'sansekai'
    );
    const serverBtns = state.servers.length
      ? state.servers
          .map(
            (srv) => `
      <button
        type="button"
        class="dracin-server-btn ${srv.provider === 'nunodrama' || srv.provider === 'sansekai' ? 'is-sansekai' : ''} ${activeServer?.id === srv.id ? 'is-active' : ''}"
        data-dracin-server="${escapeHtml(srv.id)}"
      >
        ${escapeHtml(srv.label)}
      </button>
    `
          )
          .join('')
      : `<span class="dracin-toolbar-note">${state.resolvingStream ? 'Mengambil link video HD asli...' : 'Belum ada server aktif'}</span>`;

    const switchBtn = !hasVipFreeServer
      ? `<button type="button" class="dracin-server-btn dracin-sansekai-switch-btn" id="dracin-switch-sansekai-btn" ${
          state.searchingSansekai ? 'disabled' : ''
        }>${state.searchingSansekai ? 'Memuat Server VIP-Free...' : '🔓 Server VIP-Free (Ep 1-Tamat)'}</button>`
      : '';

    return `${serverBtns}${switchBtn}`;
  }

  async function handleSwitchToSansekaiServer({ forceRefresh = true } = {}) {
    const drama = getActiveDrama();
    if (!drama || state.searchingSansekai) return;
    primeVideoAudioGesture();
    state.searchingSansekai = true;

    const toolbarSwitchBtn = hostEl?.querySelector('#dracin-switch-sansekai-btn');
    if (toolbarSwitchBtn) {
      toolbarSwitchBtn.disabled = true;
      toolbarSwitchBtn.textContent = 'Memuat Server VIP-Free...';
    }
    if (state.streamError) {
      setStatusOverlay(false, state.streamError, true);
    } else {
      setStatusOverlay(true, `Membuka Episode ${state.currentEpisode} via Server VIP-Free...`, false);
    }

    try {
      const skRes = await resolveSansekaiEpisodePlayback(drama, state.currentEpisode, { forceRefresh });
      state.searchingSansekai = false;
      if (skRes.servers && skRes.servers.length > 0) {
        const merged = [
          ...skRes.servers,
          ...state.servers.filter((s) => !skRes.servers.some((n) => n.id === s.id)),
        ];
        state.servers = merged;
        state.activeServerId = skRes.servers[0].id;
        if (skRes.subtitles?.length) {
          state.apiSubtitles = skRes.subtitles;
        }
        state.triedServerIds = new Set();
        state.streamError = '';
        state.streamLocked = false;
        onToast(`Episode ${state.currentEpisode} dibuka via ${skRes.platformName || 'Server VIP-Free HD'}`);
        showSwipeHint(`${skRes.platformName || 'Server VIP-Free'} aktif`);

        if (!hostEl?.querySelector('#dracin-html5-video')) {
          render();
        } else {
          syncPlayerEpisodeUiInPlace(drama);
          setStatusOverlay(true, `Menyiapkan ${skRes.servers[0].label}...`, false);
        }
        loadSubtitlesForActiveEpisode(drama, state.currentEpisode, null, state.apiSubtitles);
        attachMediaToActiveStage();
        return;
      }

      const fallbackMsg = `Episode ${state.currentEpisode} sedang disinkronkan di server utama. Coba tekan "Cari di Platform Lain" untuk memutar dari platform alternatif.`;
      if (state.servers.length === 0) {
        setStatusOverlay(false, fallbackMsg, true);
      } else {
        setStatusOverlay(false);
        syncPlayerEpisodeUiInPlace(drama);
      }
      onToast(fallbackMsg);
    } catch {
      state.searchingSansekai = false;
      if (state.servers.length === 0) {
        setStatusOverlay(false, state.streamError || 'Gagal menghubungi Server VIP-Free saat ini.', true);
      } else {
        setStatusOverlay(false);
        syncPlayerEpisodeUiInPlace(drama);
      }
      onToast('Gagal menghubungi Server VIP-Free saat ini');
    }
  }

  function bindServerSwitchButtons(container) {
    if (!container) return;
    container.querySelectorAll('[data-dracin-server]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const srvId = btn.getAttribute('data-dracin-server');
        if (!srvId || srvId === state.activeServerId) return;
        const target = state.servers.find((s) => s.id === srvId);
        const h = parseServerResolutionHeight(target);
        switchActiveServer(srvId, {
          qualityPref: h > 0 ? `${h}p` : 'auto',
          preserveTime: true,
        });
      });
    });
    container.querySelector('#dracin-switch-sansekai-btn')?.addEventListener('click', () => {
      handleSwitchToSansekaiServer({ forceRefresh: true });
    });
  }

  function getAdjacentSwipeInfo(drama) {
    if (!drama) {
      return {
        prev: { available: false, badge: 'Awal', title: '', sub: '', poster: '' },
        next: { available: false, badge: 'Akhir', title: '', sub: '', poster: '' },
      };
    }
    const nav = getNextPrevEpisode(state.currentEpisode, drama.totalEpisodes);
    const poster = drama.poster || drama.fallbackPoster || '';
    const fypQueue = state.fypMode ? getFypQueue() : [];
    const curFypIdx = fypQueue.length ? fypQueue.findIndex((d) => d.id === drama.id) : -1;

    let prev;
    if (nav.hasPrev) {
      prev = {
        available: true,
        badge: `↑ Episode ${nav.prev}`,
        title: drama.title,
        sub: `${drama.platformName} · Ep ${nav.prev} / ${nav.total}`,
        poster,
      };
    } else if (state.fypMode && fypQueue.length > 1) {
      const prevIdx = ((curFypIdx >= 0 ? curFypIdx : 0) - 1 + fypQueue.length) % fypQueue.length;
      const prevDrama = fypQueue[prevIdx] || drama;
      prev = {
        available: true,
        badge: '↑ Drama FYP Sebelumnya',
        title: prevDrama.title,
        sub: `${prevDrama.platformName} · Ep 1–${prevDrama.totalEpisodes}`,
        poster: prevDrama.poster || prevDrama.fallbackPoster || poster,
      };
    } else {
      prev = {
        available: false,
        badge: 'Episode 1',
        title: drama.title,
        sub: 'Ini adalah episode paling awal',
        poster,
      };
    }

    let next;
    if (nav.hasNext) {
      next = {
        available: true,
        badge: `↓ Episode ${nav.next}`,
        title: drama.title,
        sub: `${drama.platformName} · Ep ${nav.next} / ${nav.total}`,
        poster,
      };
    } else if (state.fypMode && fypQueue.length > 1) {
      const nextIdx = ((curFypIdx >= 0 ? curFypIdx : 0) + 1) % fypQueue.length;
      const nextDrama = fypQueue[nextIdx] || drama;
      next = {
        available: true,
        badge: '↓ Drama FYP Berikutnya',
        title: nextDrama.title,
        sub: `${nextDrama.platformName} · Ep 1–${nextDrama.totalEpisodes}`,
        poster: nextDrama.poster || nextDrama.fallbackPoster || poster,
      };
    } else {
      next = {
        available: false,
        badge: 'Episode Terakhir',
        title: drama.title,
        sub: 'Tamat · Pilih drama lain di daftar',
        poster,
      };
    }

    return { prev, next };
  }

  function renderSwipePreviewInnerHtml(slot) {
    const safePoster = slot?.poster ? escapeHtml(slot.poster) : '';
    const svgFb = escapeHtml(buildDracinPosterSvgDataUri({ title: slot?.title || 'Drama' }));
    return `
      ${
        safePoster
          ? `<img class="dracin-swipe-preview-bg" src="${safePoster}" data-raw-poster="${safePoster}" data-fallback-poster="${svgFb}" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer" />`
          : ''
      }
      <div class="dracin-swipe-preview-scrim"></div>
      <div class="dracin-swipe-preview-meta">
        <span class="dracin-swipe-preview-badge">${escapeHtml(slot?.badge || '')}</span>
        <strong class="dracin-swipe-preview-title">${escapeHtml(slot?.title || '')}</strong>
        <span class="dracin-swipe-preview-sub">${escapeHtml(slot?.sub || '')}</span>
      </div>
    `;
  }

  function syncSwipePreviewSlides(drama) {
    if (!hostEl || !drama) return;
    const slots = getAdjacentSwipeInfo(drama);
    const prevEl = hostEl.querySelector('#dracin-swipe-prev-preview');
    const nextEl = hostEl.querySelector('#dracin-swipe-next-preview');
    if (prevEl) prevEl.innerHTML = renderSwipePreviewInnerHtml(slots.prev);
    if (nextEl) nextEl.innerHTML = renderSwipePreviewInnerHtml(slots.next);
  }

  function syncPlayerEpisodeUiInPlace(drama) {
    if (!hostEl || !drama) return;
    const stageEl = hostEl.querySelector('#dracin-player-stage');
    if (!stageEl) return;
    const nav = getNextPrevEpisode(state.currentEpisode, drama.totalEpisodes);
    const activeServer =
      state.servers.find((s) => s.id === state.activeServerId) || pickServerForDevice(state.servers);

    stageEl.setAttribute('data-episode', String(state.currentEpisode));

    const epHead = stageEl.querySelector('.dracin-stage-ep-label');
    if (epHead) epHead.textContent = `Ep ${state.currentEpisode} / ${drama.totalEpisodes}`;

    const titleEl = stageEl.querySelector('.dracin-stage-title');
    if (titleEl) titleEl.textContent = drama.title;

    const railEpSpan = stageEl.querySelector('#dracin-rail-episodes-btn span');
    if (railEpSpan) railEpSpan.textContent = `Ep ${state.currentEpisode}`;

    const railQualityVal = stageEl.querySelector('#dracin-rail-quality-btn .dracin-rail-quality-val');
    if (railQualityVal) railQualityVal.textContent = formatShortQualityBadge(activeServer);

    const srvLabelEl = stageEl.querySelector('#dracin-stage-server-label');
    if (srvLabelEl) srvLabelEl.textContent = activeServer?.label || 'Streaming Native HD';

    const prevBtn = stageEl.querySelector('#dracin-prev-ep-btn');
    if (prevBtn) prevBtn.disabled = !nav.hasPrev;

    const nextBtn = stageEl.querySelector('#dracin-next-ep-btn');
    if (nextBtn) nextBtn.disabled = !nav.hasNext;

    const playerTabBtn = hostEl.querySelector('[data-dracin-view="player"]');
    if (playerTabBtn) {
      playerTabBtn.textContent = `Pemutar · Ep ${state.currentEpisode}`;
    }

    const fypCountBadge = hostEl.querySelector('#dracin-fyp-full-ep-label');
    if (fypCountBadge) {
      fypCountBadge.textContent = `📺 Tonton Full Episode (Ep 1–${drama.totalEpisodes} · 100% Gratis Tanpa VIP)`;
    }

    const fypPlatBadge = hostEl.querySelector('#dracin-fyp-platform-label');
    if (fypPlatBadge) {
      fypPlatBadge.textContent = `Kualitas Aplikasi Original (${drama.platformName})`;
    }

    const stagePlatEl = hostEl.querySelector('#dracin-stage-platform-name');
    if (stagePlatEl) {
      stagePlatEl.textContent = drama.platformName;
    }

    const infoTitleEl = hostEl.querySelector('.dracin-info-box h3');
    if (infoTitleEl) infoTitleEl.textContent = drama.title;
    const infoAltEl = hostEl.querySelector('.dracin-info-alt');
    if (infoAltEl) infoAltEl.textContent = drama.altTitle || drama.platformName;
    const infoSynEl = hostEl.querySelector('.dracin-synopsis');
    if (infoSynEl && drama.synopsis) infoSynEl.textContent = drama.synopsis;

    const vid = stageEl.querySelector('#dracin-html5-video');
    if (vid && (drama.poster || drama.fallbackPoster)) {
      vid.poster = drama.poster || drama.fallbackPoster;
    }

    const srvRowInner = hostEl.querySelector('#dracin-server-row-inner');
    if (srvRowInner) {
      srvRowInner.innerHTML = renderServerButtonsHtml(activeServer);
      bindServerSwitchButtons(srvRowInner);
    }

    const pickerWrap = hostEl.querySelector('#dracin-side-ep-wrap');
    if (pickerWrap) {
      pickerWrap.innerHTML = renderEpisodePickerGrid(drama, false);
      bindEpisodePickerEvents(pickerWrap);
    }

    syncSwipePreviewSlides(drama);

    const drawer = stageEl.querySelector('.dracin-fs-drawer');
    const drawerBody = drawer?.querySelector('.dracin-fs-drawer-body');
    if (drawer && drawerBody) {
      if (drawer.getAttribute('data-drawer-kind') === 'quality') {
        drawerBody.innerHTML = renderFullscreenQualityOptionsHtml(activeServer);
        bindFullscreenQualityDrawerEvents(drawer);
      } else {
        drawerBody.innerHTML = renderEpisodePickerGrid(drama, true);
        bindEpisodePickerEvents(drawerBody);
      }
    }

    syncStageChromeInPlace();
    syncMuteUiInPlace();
    syncPlayerLiveDom();
  }

  function tryFailoverToNextServer(failedServerId, reasonMsg = '') {
    state.triedServerIds.add(failedServerId);
    const nextServer = state.servers.find((s) => !state.triedServerIds.has(s.id));
    if (nextServer) {
      state.activeServerId = nextServer.id;
      onToast(`Beralih otomatis ke ${nextServer.label}`);
      if (!hostEl?.querySelector('#dracin-player-stage')) {
        render();
      } else {
        syncPlayerEpisodeUiInPlace(getActiveDrama());
      }
      attachMediaToActiveStage();
      return true;
    }
    setStatusOverlay(
      false,
      reasonMsg || 'Video gagal diputar di browser ini. Coba pilih kualitas/server lain atau episode berikutnya.',
      true
    );
    return false;
  }

  async function preloadUpcomingEpisodes(drama, currentEp) {
    if (!hostEl || !drama || state.view !== 'player') return;
    const targets = computePreloadEpisodeTargets(currentEp, drama.totalEpisodes, 2);
    if (!targets.length) return;
    const nextEp = targets[0];

    if (preloadSlot && preloadSlot.dramaId === drama.id && preloadSlot.episode === nextEp) {
      return;
    }

    destroyPreloadEngine();
    const myPreloadToken = ++preloadSessionToken;
    const abortCtrl = new AbortController();
    preloadAbort = abortCtrl;

    if (targets[1]) {
      prefetchEpisodePlayback(drama, targets[1]).catch(() => {});
    }

    const streamRes = await prefetchEpisodePlayback(drama, nextEp);
    if (
      myPreloadToken !== preloadSessionToken ||
      abortCtrl.signal.aborted ||
      state.view !== 'player' ||
      state.activeDramaId !== drama.id
    ) {
      return;
    }
    if (!streamRes || !Array.isArray(streamRes.servers) || streamRes.servers.length === 0) {
      return;
    }

    const isLowEnd =
      (typeof document !== 'undefined' && document.documentElement.dataset.perf === 'lite') ||
      detectLowEndDevice();
    const isMobile =
      typeof navigator !== 'undefined' &&
      (/android|iphone|ipad|ipod|mobile/i.test(navigator.userAgent || '') ||
        (typeof window !== 'undefined' && window.innerWidth <= 900));

    // On mobile & low-end devices, keep lightweight JSON metadata prefetch above,
    // but avoid attaching a second concurrent <video> / HLS decoder that starves hardware MediaCodec!
    if (!shouldEnableDualVideoPreload({ isLowEnd, isMobile })) {
      return;
    }

    const best = pickBestPlaybackServer(streamRes.servers);
    if (!best) return;

    const standbyEl = hostEl?.querySelector('#dracin-preload-video');
    if (!standbyEl) return;

    const slot = {
      dramaId: drama.id,
      episode: nextEp,
      streamRes,
      server: best,
      ready: false,
      blobUrl: '',
    };
    preloadSlot = slot;

    standbyEl.muted = true;
    standbyEl.defaultMuted = true;
    standbyEl.playsInline = true;
    standbyEl.preload = 'auto';
    standbyEl.setAttribute('referrerpolicy', 'no-referrer');
    standbyEl.setAttribute('data-preload-episode', String(nextEp));
    if (drama.poster || drama.fallbackPoster) {
      standbyEl.poster = drama.poster || drama.fallbackPoster;
    }

    const markReady = () => {
      if (preloadSlot === slot) slot.ready = true;
    };
    standbyEl.addEventListener('loadeddata', markReady, { once: true, signal: abortCtrl.signal });
    standbyEl.addEventListener('canplay', markReady, { once: true, signal: abortCtrl.signal });

    try {
      if (best.kind === 'cenc-mp4') {
        const cacheKey = getBlobCacheKey(drama.id, nextEp, best.url);
        let blobUrl = decryptedBlobCache.get(cacheKey) || '';
        if (!blobUrl) {
          blobUrl = await fetchAndDecryptCencMp4(best.url, best.contentKey, abortCtrl.signal);
          if (myPreloadToken !== preloadSessionToken || abortCtrl.signal.aborted) {
            URL.revokeObjectURL(blobUrl);
            return;
          }
          storeDecryptedBlob(cacheKey, blobUrl);
        }
        slot.blobUrl = blobUrl;
        standbyEl.src = blobUrl;
        standbyEl.load();
        return;
      }

      if (best.kind === 'hls') {
        let HlsLib = null;
        try {
          HlsLib = await ensureHlsLibrary();
        } catch {
          HlsLib = null;
        }
        if (myPreloadToken !== preloadSessionToken || abortCtrl.signal.aborted) return;

        if (HlsLib && HlsLib.isSupported()) {
          const hls = new HlsLib({
            enableWorker: true,
            lowLatencyMode: false,
            maxBufferLength: 8,
            maxMaxBufferLength: 14,
            backBufferLength: 5,
          });
          preloadHls = hls;
          hls.on(HlsLib.Events.MANIFEST_PARSED, () => {
            if (myPreloadToken !== preloadSessionToken) return;
            if (Array.isArray(hls.audioTracks) && hls.audioTracks.length > 0 && hls.audioTrack < 0) {
              hls.audioTrack = 0;
            }
            slot.ready = true;
          });
          hls.on(HlsLib.Events.ERROR, (_evt, data) => {
            if (data?.fatal && preloadHls === hls) {
              try {
                hls.destroy();
              } catch {
                // Ignore
              }
              preloadHls = null;
              if (preloadSlot === slot) preloadSlot = null;
            }
          });
          hls.loadSource(best.url);
          hls.attachMedia(standbyEl);
        } else if (
          standbyEl.canPlayType('application/vnd.apple.mpegurl') ||
          standbyEl.canPlayType('application/x-mpegURL')
        ) {
          standbyEl.removeAttribute('crossorigin');
          standbyEl.src = best.url;
          standbyEl.load();
        }
        return;
      }

      standbyEl.src = best.url;
      standbyEl.load();
    } catch {
      if (preloadSlot === slot) preloadSlot = null;
    }
  }

  function bindActiveVideoListeners(videoEl, activeServer, token) {
    const abortCtrl = new AbortController();
    activeMediaAbort = abortCtrl;
    const listenerOpts = { signal: abortCtrl.signal };
    let videoDimensionCheckTimer = null;
    let triggeredPreload = false;

    const triggerNextPreloadOnce = () => {
      if (triggeredPreload || token !== streamSessionToken) return;
      triggeredPreload = true;
      const drama = getActiveDrama();
      if (drama) preloadUpcomingEpisodes(drama, state.currentEpisode);
    };

    const onLoadedMeta = () => {
      if (token !== streamSessionToken) return;
      if (Number.isFinite(videoEl.duration) && videoEl.duration > 0) {
        state.durationSec = videoEl.duration;
        if (pendingSeekSec > 0.5 && pendingSeekSec < videoEl.duration - 1) {
          try {
            videoEl.currentTime = pendingSeekSec;
          } catch {
            // Ignore seek failure
          }
          pendingSeekSec = 0;
        }
      }
      videoEl.playbackRate = state.playbackSpeed;
      if (!state.userMuted && !state.autoplayMutedNotice) {
        videoEl.muted = false;
        videoEl.volume = 1;
      }
      setStatusOverlay(false);
      syncPlayerLiveDom();
    };
    const onCanPlay = () => {
      if (token !== streamSessionToken) return;
      setStatusOverlay(false);
      triggerNextPreloadOnce();
      if (videoEl.paused && state.isPlaying) {
        attemptPlayVideo(videoEl);
      }
    };
    const onTimeUpdate = () => {
      if (token !== streamSessionToken) return;
      state.elapsedSec = videoEl.currentTime || 0;
      if (Number.isFinite(videoEl.duration) && videoEl.duration > 0) {
        state.durationSec = videoEl.duration;
      }
      syncPlayerLiveDom();
    };
    const onPlay = () => {
      if (token !== streamSessionToken) return;
      state.isPlaying = true;
      setStatusOverlay(false);
      syncPlayerLiveDom();
    };
    const onPause = () => {
      if (token !== streamSessionToken) return;
      state.isPlaying = false;
      syncPlayerLiveDom();
    };
    const onEnded = () => {
      if (token !== streamSessionToken) return;
      state.isPlaying = false;
      syncPlayerLiveDom();
      const drama = getActiveDrama();
      const nav = getNextPrevEpisode(state.currentEpisode, drama?.totalEpisodes || 40);
      if (state.autoNext && nav.hasNext) {
        selectEpisode(nav.next, { announce: `Auto-lanjut ke Episode ${nav.next}` });
      }
    };
    const onWaiting = () => {
      if (token !== streamSessionToken) return;
      setStatusOverlay(true, 'Buffering video HD...');
    };
    const onPlaying = () => {
      if (token !== streamSessionToken) return;
      setStatusOverlay(false);
      state.isPlaying = true;
      if (!state.userMuted && !state.autoplayMutedNotice) {
        videoEl.muted = false;
        videoEl.volume = 1;
      }
      syncPlayerLiveDom();
      syncMuteUiInPlace();
      triggerNextPreloadOnce();

      clearTimeout(videoDimensionCheckTimer);
      if (videoEl.videoWidth === 0 && activeServer.kind === 'cenc-mp4') {
        videoDimensionCheckTimer = setTimeout(() => {
          if (token !== streamSessionToken) return;
          if (!videoEl.paused && videoEl.currentTime > 0.3 && videoEl.videoWidth === 0) {
            tryFailoverToNextServer(
              activeServer.id,
              'Codec video ini (HEVC) tidak menampilkan gambar di perangkat ini — mencoba kualitas lain...'
            );
          }
        }, 1200);
      }
    };
    const onError = () => {
      if (token !== streamSessionToken) return;
      clearTimeout(videoDimensionCheckTimer);
      const errCode = videoEl.error?.code;
      const msg =
        errCode === 4
          ? 'Format video tidak didukung oleh browser ini (mencoba kualitas/server lain)...'
          : 'Koneksi stream terputus, mencoba server lain...';
      tryFailoverToNextServer(activeServer.id, msg);
    };

    videoEl.addEventListener('loadedmetadata', onLoadedMeta, listenerOpts);
    videoEl.addEventListener('canplay', onCanPlay, listenerOpts);
    videoEl.addEventListener('timeupdate', onTimeUpdate, listenerOpts);
    videoEl.addEventListener('play', onPlay, listenerOpts);
    videoEl.addEventListener('pause', onPause, listenerOpts);
    videoEl.addEventListener('ended', onEnded, listenerOpts);
    videoEl.addEventListener('waiting', onWaiting, listenerOpts);
    videoEl.addEventListener('playing', onPlaying, listenerOpts);
    videoEl.addEventListener('error', onError, listenerOpts);

    abortCtrl.signal.addEventListener('abort', () => clearTimeout(videoDimensionCheckTimer), { once: true });
    return { abortCtrl, triggerNextPreloadOnce };
  }

  /**
   * Attaches the REAL native media stream (Direct MP4, HLS.js with native CORS fallback,
   * or Melolo CENC WebCrypto MP4 with LRU cache) to the mounted <video> stage element.
   */
  async function attachMediaToActiveStage() {
    if (!hostEl || state.view !== 'player') return;
    const token = ++streamSessionToken;
    destroyActiveMediaEngine();

    const activeServer =
      state.servers.find((s) => s.id === state.activeServerId) || pickServerForDevice(state.servers);

    if (!activeServer) {
      if (!state.resolvingStream) {
        setStatusOverlay(
          false,
          state.streamError || 'Sumber video untuk episode ini sedang tidak tersedia dari server platform.',
          true
        );
      }
      return;
    }

    const videoEl = hostEl.querySelector('#dracin-html5-video');
    const ytFrame = hostEl.querySelector('#dracin-youtube-iframe');
    const tapLayer = hostEl.querySelector('#dracin-stage-tap-layer');

    if (activeServer.kind === 'youtube') {
      if (videoEl) {
        try {
          videoEl.pause();
          videoEl.removeAttribute('src');
        } catch {
          // Ignore
        }
        videoEl.hidden = true;
      }
      if (tapLayer) tapLayer.hidden = true;
      if (ytFrame) {
        ytFrame.hidden = false;
        ytFrame.src = activeServer.url;
      }
      state.isPlaying = true;
      setStatusOverlay(false);
      syncPlayerLiveDom();
      return;
    }

    if (ytFrame) {
      ytFrame.hidden = true;
      ytFrame.removeAttribute('src');
    }
    if (videoEl) videoEl.hidden = false;
    if (tapLayer) tapLayer.hidden = false;

    if (!videoEl) return;
    videoEl.setAttribute('referrerpolicy', 'no-referrer');

    const { abortCtrl } = bindActiveVideoListeners(videoEl, activeServer, token);
    const drama = getActiveDrama();

    try {
      if (activeServer.kind === 'cenc-mp4') {
        const cacheKey = getBlobCacheKey(drama?.id || '', state.currentEpisode, activeServer.url);
        const cachedBlob = decryptedBlobCache.get(cacheKey);
        if (cachedBlob) {
          activeBlobUrl = cachedBlob;
          videoEl.src = cachedBlob;
          videoEl.load();
          await attemptPlayVideo(videoEl);
          return;
        }

        setStatusOverlay(true, `Menyiapkan & mendekripsi video ${activeServer.label}...`);
        try {
          const blobUrl = await fetchAndDecryptCencMp4(
            activeServer.url,
            activeServer.contentKey,
            abortCtrl.signal
          );
          if (token !== streamSessionToken) {
            URL.revokeObjectURL(blobUrl);
            return;
          }
          storeDecryptedBlob(cacheKey, blobUrl);
          activeBlobUrl = blobUrl;
          videoEl.src = blobUrl;
          videoEl.load();
          await attemptPlayVideo(videoEl);
        } catch (decErr) {
          if (token !== streamSessionToken || abortCtrl.signal.aborted) return;
          if (activeServer.kid && activeServer.contentKey) {
            activeEmeCleanup = attachClearKeyEme(videoEl, activeServer.kid, activeServer.contentKey);
            videoEl.src = activeServer.url;
            videoEl.load();
            await attemptPlayVideo(videoEl);
          } else {
            tryFailoverToNextServer(
              activeServer.id,
              formatDracinUserError(decErr, {
                platformName: drama?.platformName || 'Melolo',
                episode: state.currentEpisode,
              })
            );
          }
        }
        return;
      }

      if (activeServer.kind === 'hls') {
        setStatusOverlay(true, `Memuat stream HLS ${activeServer.label}...`);
        const canNativeHls = Boolean(
          videoEl.canPlayType('application/vnd.apple.mpegurl') ||
            videoEl.canPlayType('application/x-mpegURL')
        );
        const startNativeHlsFallback = async () => {
          if (token !== streamSessionToken) return;
          videoEl.removeAttribute('crossorigin');
          videoEl.src = activeServer.url;
          videoEl.load();
          await attemptPlayVideo(videoEl);
        };

        let HlsLib = null;
        try {
          HlsLib = await ensureHlsLibrary();
        } catch {
          HlsLib = null;
        }
        if (token !== streamSessionToken) return;

        if (HlsLib && HlsLib.isSupported()) {
          let mediaRecoveryAttempts = 0;
          const hls = new HlsLib({
            enableWorker: true,
            lowLatencyMode: false,
            backBufferLength: 30,
          });
          activeHls = hls;
          hls.on(HlsLib.Events.MANIFEST_PARSED, () => {
            if (token !== streamSessionToken) return;
            if (Array.isArray(hls.audioTracks) && hls.audioTracks.length > 0 && hls.audioTrack < 0) {
              hls.audioTrack = 0;
            }
            setStatusOverlay(false);
            attemptPlayVideo(videoEl);
          });
          hls.on(HlsLib.Events.AUDIO_TRACKS_UPDATED, () => {
            if (token !== streamSessionToken) return;
            if (Array.isArray(hls.audioTracks) && hls.audioTracks.length > 0 && hls.audioTrack < 0) {
              hls.audioTrack = 0;
            }
          });
          if (HlsLib.Events.SUBTITLE_TRACKS_UPDATED) {
            hls.on(HlsLib.Events.SUBTITLE_TRACKS_UPDATED, () => {
              if (token !== streamSessionToken) return;
              if (state.subtitleLang === 'off' || state.subtitleCues.length > 0) return;
              const hlsSubs = Array.isArray(hls.subtitleTracks) ? hls.subtitleTracks : [];
              if (!hlsSubs.length) return;
              const prefIdx = hlsSubs.findIndex((t) =>
                /\b(id|in|ind|indo|indonesia)\b/i.test(`${t.lang || ''} ${t.name || ''}`)
              );
              hls.subtitleTrack = prefIdx >= 0 ? prefIdx : 0;
              hls.subtitleDisplay = false;
              const bridgeNativeTracks = () => {
                if (token !== streamSessionToken || !videoEl.textTracks) return;
                for (let i = 0; i < videoEl.textTracks.length; i += 1) {
                  const tt = videoEl.textTracks[i];
                  tt.mode = 'hidden';
                  if (tt._dracinBridged) continue;
                  tt._dracinBridged = true;
                  tt.addEventListener(
                    'cuechange',
                    () => {
                      if (token !== streamSessionToken || state.subtitleLang === 'off') return;
                      if (state.subtitleCues.length > 0) return;
                      const active = tt.activeCues?.[0];
                      const subEl = hostEl?.querySelector('#dracin-live-subtitle');
                      if (!subEl) return;
                      const cueText = String(active?.text || '').replace(/<[^>]+>/g, '').trim();
                      if (cueText) {
                        subEl.textContent = cueText;
                        subEl.hidden = false;
                      } else {
                        subEl.textContent = '';
                        subEl.hidden = true;
                      }
                    },
                    { signal: abortCtrl.signal }
                  );
                }
              };
              bridgeNativeTracks();
              setTimeout(bridgeNativeTracks, 350);
            });
          }
          hls.on(HlsLib.Events.ERROR, (_evt, data) => {
            if (token !== streamSessionToken) return;
            if (data?.fatal) {
              if (data.type === HlsLib.ErrorTypes.MEDIA_ERROR && mediaRecoveryAttempts < 1) {
                mediaRecoveryAttempts += 1;
                hls.recoverMediaError();
                return;
              }
              try {
                hls.destroy();
              } catch {
                // Ignore
              }
              activeHls = null;

              if (data.type === HlsLib.ErrorTypes.NETWORK_ERROR && canNativeHls) {
                setStatusOverlay(true, `Beralih ke pemutar HLS native (${activeServer.label})...`);
                startNativeHlsFallback();
                return;
              }
              tryFailoverToNextServer(
                activeServer.id,
                'Stream HLS diblokir oleh CDN asal — mencoba server/kualitas lain...'
              );
            }
          });
          hls.loadSource(activeServer.url);
          hls.attachMedia(videoEl);
        } else if (canNativeHls) {
          await startNativeHlsFallback();
        } else {
          tryFailoverToNextServer(activeServer.id, 'Browser tidak mendukung HLS untuk stream ini.');
        }
        return;
      }

      // Direct standard MP4 video stream (DramaBox VIP, PineDrama TikTok CDN, NetShort, NunoMix, Vigloo, etc.)
      setStatusOverlay(true, `Memuat video ${activeServer.label}...`);
      videoEl.src = activeServer.url;
      videoEl.load();
      await attemptPlayVideo(videoEl);
    } catch (err) {
      if (token !== streamSessionToken || abortCtrl.signal.aborted) return;
      tryFailoverToNextServer(
        activeServer.id,
        formatDracinUserError(err, {
          platformName: drama?.platformName || 'platform',
          episode: state.currentEpisode,
        })
      );
    }
  }

  async function loadSubtitlesForActiveEpisode(drama, ep, langOverride = null, apiSubtitles = null) {
    if (!drama) return;
    const resolved = resolveAutoSubtitleLang(drama, langOverride ?? state.userSubtitleOverride);
    state.subtitleLang = resolved.lang;
    const tracks = apiSubtitles ?? state.apiSubtitles;
    const subRes = await getEpisodeSubtitles(drama, ep, resolved.lang, tracks);
    state.subtitleCues = subRes.cues || [];
    state.subtitleIsReal = Boolean(subRes.isRealTrack);
    state.subtitleReason = subRes.reason || resolved.reason;
    syncPlayerLiveDom();
    const subMeta = hostEl?.querySelector('#dracin-sub-status');
    if (subMeta) subMeta.textContent = state.subtitleReason;
  }

  function renderCommentsBoxInner(drama) {
    if (!drama || !state.commentsSupported) return '';
    const countLabel = state.commentsLoading ? 'Memuat...' : `${state.commentsList.length}`;
    return `
      <div class="dracin-comments-head">
        <div>
          <strong>💬 ${escapeHtml(state.commentsSourceLabel || 'Komentar Penonton Live')} (${countLabel})</strong>
          <span class="dracin-toolbar-note">Komentar asli real-time dari penonton episode ini.</span>
        </div>
        <button
          type="button"
          class="btn btn-secondary btn-xs"
          id="dracin-refresh-comments-btn"
          ${state.commentsLoading ? 'disabled' : ''}
        >
          ${state.commentsLoading ? 'Memuat...' : '🔄 Muat Ulang'}
        </button>
      </div>
      ${
        state.commentsLoading
          ? `<div class="dracin-comments-empty">Mengambil komentar real-time penonton...</div>`
          : state.commentsError
          ? `<div class="dracin-comments-empty">${escapeHtml(state.commentsError)}</div>`
          : state.commentsList.length === 0
          ? `<div class="dracin-comments-empty">Belum ada komentar publik untuk episode ini.</div>`
          : `
        <div class="dracin-comments-list" data-testid="dracin-comments-list">
          ${state.commentsList
            .map((c) => {
              const authorName = String(c.author || 'Penonton').trim();
              const initial = authorName.replace(/^@/, '').charAt(0).toUpperCase() || 'P';
              const fbSvg = escapeHtml(buildDracinPosterSvgDataUri({ title: authorName }));
              return `
            <article class="dracin-comment-item ${c.isPinned ? 'is-pinned' : ''}">
              ${
                c.avatar
                  ? `<img src="${escapeHtml(c.avatar)}" data-raw-poster="${escapeHtml(c.avatar)}" data-fallback-poster="${fbSvg}" alt="" class="dracin-comment-avatar" loading="lazy" referrerpolicy="no-referrer" />`
                  : `<div class="dracin-comment-avatar is-initial" aria-hidden="true">${escapeHtml(initial)}</div>`
              }
              <div class="dracin-comment-body">
                <div class="dracin-comment-meta">
                  <strong>${escapeHtml(authorName)}</strong>
                  ${c.publishedText ? `<span>${escapeHtml(c.publishedText)}</span>` : ''}
                  ${c.likeCount ? `<span class="dracin-comment-likes">♥ ${escapeHtml(c.likeCount)}</span>` : ''}
                  ${c.isPinned ? `<span class="dracin-comment-pin">Disematkan</span>` : ''}
                </div>
                <p class="dracin-comment-text">${escapeHtml(c.text || '')}</p>
              </div>
            </article>
          `;
            })
            .join('')}
        </div>
      `
      }
    `;
  }

  function bindCommentsEvents(container, drama) {
    if (!container || !drama) return;
    container.querySelector('#dracin-refresh-comments-btn')?.addEventListener('click', () => {
      loadCommentsForActiveEpisode(drama, state.currentEpisode, { forceRefresh: true });
    });
  }

  async function loadCommentsForActiveEpisode(drama, ep, { forceRefresh = false } = {}) {
    const supported = platformSupportsEpisodeComments(drama);
    state.commentsSupported = supported;
    if (!supported) {
      state.commentsLoading = false;
      state.commentsList = [];
      state.commentsSourceLabel = '';
      state.commentsError = '';
      const existing = hostEl?.querySelector('#dracin-comments-box');
      if (existing) existing.remove();
      return;
    }

    const reqDramaId = drama.id;
    const reqEp = ep;
    state.commentsLoading = true;
    state.commentsError = '';
    const box = hostEl?.querySelector('#dracin-comments-box');
    if (box) {
      box.innerHTML = renderCommentsBoxInner(drama);
    }

    try {
      const res = await fetchEpisodeComments(drama, ep, { forceRefresh });
      if (state.view !== 'player' || state.activeDramaId !== reqDramaId || state.currentEpisode !== reqEp) {
        return;
      }
      state.commentsSupported = Boolean(res?.supported);
      state.commentsList = Array.isArray(res?.comments) ? res.comments : [];
      state.commentsSourceLabel = res?.sourceLabel || '';
      state.commentsError = res?.error || '';
    } catch {
      if (state.activeDramaId === reqDramaId && state.currentEpisode === reqEp) {
        state.commentsError = 'Gagal memuat komentar saat ini.';
      }
    } finally {
      if (state.activeDramaId === reqDramaId && state.currentEpisode === reqEp) {
        state.commentsLoading = false;
        const targetBox = hostEl?.querySelector('#dracin-comments-box');
        if (!state.commentsSupported) {
          if (targetBox) targetBox.remove();
        } else if (targetBox) {
          targetBox.innerHTML = renderCommentsBoxInner(drama);
          bindCommentsEvents(targetBox, drama);
        }
      }
    }
  }

  async function selectEpisode(epNumber, { announce = '', forceRefresh = false, forceRerender = false } = {}) {
    const drama = getActiveDrama();
    if (!drama) return;
    const safeEp = clampEpisodeNumber(epNumber, drama.totalEpisodes);

    primeVideoAudioGesture();

    const openDrawer = hostEl?.querySelector('.dracin-fs-drawer');
    if (openDrawer) openDrawer.remove();

    const activeVidNow = hostEl?.querySelector('#dracin-html5-video');
    const standbyVidNow = hostEl?.querySelector('#dracin-preload-video');
    const canInstantSwap =
      !forceRefresh &&
      Boolean(
        activeVidNow &&
          standbyVidNow &&
          preloadSlot &&
          preloadSlot.dramaId === drama.id &&
          preloadSlot.episode === safeEp &&
          preloadSlot.server &&
          preloadSlot.streamRes?.servers?.length > 0 &&
          (standbyVidNow.readyState >= 1 || Boolean(preloadHls) || Boolean(preloadSlot.blobUrl))
      );

    if (canInstantSwap) {
      const slot = preloadSlot;
      const promotedHls = preloadHls;
      const token = ++streamSessionToken;
      preloadSessionToken += 1;
      if (preloadAbort) {
        try {
          preloadAbort.abort();
        } catch {
          // Ignore
        }
        preloadAbort = null;
      }
      preloadHls = null;
      preloadSlot = null;

      destroyActiveMediaEngine({ resetVideoElement: true });

      activeVidNow.id = 'dracin-preload-video';
      activeVidNow.removeAttribute('data-testid');
      activeVidNow.classList.add('is-preload-standby');
      activeVidNow.muted = true;
      activeVidNow.defaultMuted = true;

      standbyVidNow.id = 'dracin-html5-video';
      standbyVidNow.setAttribute('data-testid', 'dracin-html5-video');
      standbyVidNow.classList.remove('is-preload-standby');
      standbyVidNow.removeAttribute('data-preload-episode');

      activeHls = promotedHls;
      activeBlobUrl = slot.blobUrl || '';

      state.currentEpisode = safeEp;
      state.epRangeStart = Math.floor((safeEp - 1) / 20) * 20 + 1;
      state.elapsedSec = 0;
      state.durationSec = Number.isFinite(standbyVidNow.duration) ? standbyVidNow.duration : 0;
      state.isPlaying = true;
      state.fullscreenDrawerOpen = false;
      state.servers = slot.streamRes.servers || [];
      state.activeServerId = slot.server.id;
      state.apiSubtitles = slot.streamRes.subtitles || [];
      state.subtitleCues = [];
      state.subtitleIsReal = false;
      state.commentsSupported = platformSupportsEpisodeComments(drama);
      state.commentsList = [];
      state.commentsError = '';
      state.triedServerIds = new Set();
      state.streamLocked = false;
      state.resolvingStream = false;
      state.streamError = '';

      persistHistory(drama, safeEp, 15);
      syncPlayerEpisodeUiInPlace(drama);
      setStatusOverlay(false);
      if (announce) showSwipeHint(announce);

      const { triggerNextPreloadOnce } = bindActiveVideoListeners(standbyVidNow, slot.server, token);
      try {
        if (standbyVidNow.readyState >= 1 && standbyVidNow.currentTime > 0.2) {
          standbyVidNow.currentTime = 0;
        }
      } catch {
        // Ignore seek before metadata
      }
      attemptPlayVideo(standbyVidNow);
      loadSubtitlesForActiveEpisode(drama, safeEp, null, state.apiSubtitles);
      loadCommentsForActiveEpisode(drama, safeEp);
      triggerNextPreloadOnce();
      return;
    }

    destroyPreloadEngine();
    const mySession = ++streamSessionToken;
    state.currentEpisode = safeEp;
    state.epRangeStart = Math.floor((safeEp - 1) / 20) * 20 + 1;
    state.elapsedSec = 0;
    state.durationSec = 0;
    state.isPlaying = true;
    state.fullscreenDrawerOpen = false;
    state.resolvingStream = true;
    state.streamStatusText = `Memuat stream asli Episode ${safeEp} (${drama.platformName})...`;
    state.streamError = '';
    state.streamLocked = false;
    state.servers = [];
    state.activeServerId = '';
    state.apiSubtitles = [];
    state.subtitleCues = [];
    state.subtitleIsReal = false;
    state.commentsSupported = platformSupportsEpisodeComments(drama);
    state.commentsList = [];
    state.commentsError = '';
    state.triedServerIds = new Set();

    destroyActiveMediaEngine();
    persistHistory(drama, safeEp, 15);

    const existingStage = hostEl?.querySelector('#dracin-player-stage');
    const existingVideo = hostEl?.querySelector('#dracin-html5-video');
    const canKeepStageInPlace =
      !forceRerender &&
      (Boolean(existingStage && existingVideo) ||
        shouldPreserveFullscreenOnEpisodeChange({
          isFullscreen: state.isFullscreen,
          stageMounted: Boolean(existingStage),
        }));

    if (canKeepStageInPlace) {
      syncPlayerEpisodeUiInPlace(drama);
      setStatusOverlay(true, state.streamStatusText, false);
    } else {
      render();
      if (!state.isFullscreen) {
        scrollPlayerStageToTop();
      }
      primeVideoAudioGesture();
    }

    if (announce) showSwipeHint(announce);

    const streamRes = await resolveEpisodePlayback(drama, safeEp, { forceRefresh });
    if (mySession !== streamSessionToken || state.view !== 'player' || state.activeDramaId !== drama.id) return;

    // Update exact totalEpisodes if NunoDrama watch page discovered more episodes!
    if (streamRes.totalEpisodes && streamRes.totalEpisodes > (drama.totalEpisodes || 0)) {
      const updated = {
        ...drama,
        totalEpisodes: streamRes.totalEpisodes,
        hasKnownEpisodeCount: true,
      };
      upsertDramaInCatalog(updated);
    }

    state.servers = streamRes.servers || [];
    state.apiSubtitles = streamRes.subtitles || [];
    state.streamLocked = Boolean(streamRes.locked);
    const best = pickServerForDevice(state.servers);
    state.activeServerId = best?.id || '';
    state.streamError = streamRes.error || '';
    state.resolvingStream = Boolean(best);

    if (streamRes.switchedViaSansekai && best) {
      onToast(`Episode ${safeEp} dibuka otomatis via Server VIP-Free (${streamRes.sansekaiPlatformName || 'HD'})`);
      showSwipeHint(`VIP Terbuka · Ep ${safeEp}`);
    }

    const hasVideoNow = Boolean(hostEl?.querySelector('#dracin-html5-video'));
    const hasStageNow = Boolean(hostEl?.querySelector('#dracin-player-stage'));

    if (!hasStageNow || !hasVideoNow) {
      render();
    } else {
      syncPlayerEpisodeUiInPlace(getActiveDrama());
      if (best) {
        setStatusOverlay(true, `Menyiapkan ${best.label}...`, false);
      } else {
        setStatusOverlay(false, state.streamError, true);
      }
    }

    loadSubtitlesForActiveEpisode(getActiveDrama(), safeEp, null, state.apiSubtitles);
    loadCommentsForActiveEpisode(getActiveDrama(), safeEp, { forceRefresh });
    attachMediaToActiveStage();
  }

  async function openDrama(dramaId, episodeNumber = null, { fypMode = false } = {}) {
    let found = state.catalog.find((d) => d.id === dramaId);
    if (!found) {
      const histItem = state.history.find((h) => h.dramaId === dramaId);
      if (histItem) {
        const idParts = histItem.dramaId.split('::');
        found = {
          id: histItem.dramaId,
          sourceId: histItem.sourceId || (idParts.length >= 2 ? idParts[idParts.length - 1] : ''),
          nunoPlatform: histItem.nunoPlatform || histItem.platformId || 'dramabox',
          apiProvider: histItem.apiProvider || 'nunodrama',
          title: histItem.title,
          platformId: histItem.platformId,
          platformName: histItem.platformName,
          poster: histItem.poster,
          fallbackPoster: histItem.poster,
          totalEpisodes: histItem.totalEpisodes || 65,
          genre: 'trending',
          genres: ['trending', 'full-free'],
          isVipUnlocked: true,
          year: 2026,
          rating: 9.6,
          viewsLabel: 'HD',
          hasIndonesianDub: false,
          synopsis: '',
          cast: [],
        };
        upsertDramaInCatalog(found);
      }
    }
    if (!found) return;

    const prevDramaId = state.activeDramaId;
    const prevView = state.view;
    if (prevView === 'discover' && typeof window !== 'undefined') {
      lastDiscoverScrollY = window.scrollY || 0;
    }
    const isDifferentDrama = Boolean(prevDramaId && prevDramaId !== found.id);
    if (isDifferentDrama) {
      streamSessionToken += 1;
      destroyPreloadEngine();
      destroyActiveMediaEngine();
      clearDecryptedBlobCache();
    }
    state.fypMode = Boolean(fypMode);
    if (state.fypMode) {
      const q = getFypQueue();
      const idx = q.findIndex((d) => d.id === found.id);
      if (idx >= 0) state.fypIndex = idx;
    }
    state.activeDrama = { ...found };
    state.activeDramaId = found.id;
    state.view = 'player';
    const hist = state.history.find((h) => h.dramaId === found.id);
    const startEp = episodeNumber ?? hist?.episode ?? 1;
    const targetDramaId = found.id;

    const detailPromise = fetchDramaDetail(found).then((detail) => {
      if (!detail) return;
      const baseDrama = state.activeDramaId === targetDramaId && state.activeDrama ? state.activeDrama : found;
      const updated = {
        ...baseDrama,
        title: detail.title || baseDrama.title,
        poster: detail.poster || baseDrama.poster,
        synopsis: detail.synopsis || baseDrama.synopsis,
        totalEpisodes: detail.totalEpisodes || baseDrama.totalEpisodes,
        hasKnownEpisodeCount: true,
        altTitle: detail.tags?.length ? detail.tags.slice(0, 4).join(' · ') : baseDrama.altTitle,
      };
      upsertDramaInCatalog(updated);
      if (state.view === 'player' && state.activeDramaId === updated.id) {
        state.activeDrama = updated;
        const pickerWrap = hostEl?.querySelector('#dracin-side-ep-wrap');
        if (pickerWrap) {
          pickerWrap.innerHTML = renderEpisodePickerGrid(updated, false);
          bindEpisodePickerEvents(pickerWrap);
        }
        const epHead = hostEl?.querySelector('.dracin-stage-ep-label');
        if (epHead) epHead.textContent = `Ep ${state.currentEpisode} / ${updated.totalEpisodes}`;
        const synEl = hostEl?.querySelector('.dracin-synopsis');
        if (synEl && updated.synopsis) synEl.textContent = updated.synopsis;
      }
    });

    await selectEpisode(startEp, { forceRerender: (isDifferentDrama || prevView !== 'player') && !state.isFullscreen });
    if (!state.isFullscreen) {
      scrollPlayerStageToTop();
    }
    detailPromise.catch(() => {});
  }

  function startTiktokFypMode(stepDirection = 0) {
    primeVideoAudioGesture();
    const queue = getFypQueue();
    if (!queue.length) return;
    const activeId = state.activeDramaId;
    const activeSourceKey = state.activeDrama
      ? `${state.activeDrama.nunoPlatform || state.activeDrama.platformId || ''}::${state.activeDrama.sourceId || ''}`
      : '';
    const activeNormTitle = String(state.activeDrama?.title || '').trim().toLowerCase();
    const curIdx = activeId ? queue.findIndex((d) => d.id === activeId) : -1;

    if (stepDirection === 0) {
      state.fypIndex = curIdx >= 0 ? curIdx : 0;
    } else {
      const baseIdx = curIdx >= 0 ? curIdx : Math.min(Math.max(0, state.fypIndex), queue.length - 1);
      const stepDelta = stepDirection > 0 ? 1 : -1;
      let nextIdx = (baseIdx + stepDelta + queue.length) % queue.length;
      for (let i = 0; i < queue.length; i += 1) {
        const cand = queue[nextIdx];
        const candSourceKey = `${cand.nunoPlatform || cand.platformId || ''}::${cand.sourceId || ''}`;
        const candNormTitle = String(cand.title || '').trim().toLowerCase();
        const isDuplicate =
          cand.id === activeId ||
          (activeSourceKey && candSourceKey === activeSourceKey) ||
          (activeNormTitle && candNormTitle === activeNormTitle);
        if (!isDuplicate) break;
        nextIdx = (nextIdx + stepDelta + queue.length) % queue.length;
      }
      state.fypIndex = nextIdx;
    }

    const target = queue[state.fypIndex] || queue[0];
    openDrama(target.id, 1, { fypMode: true });
    showSwipeHint(`🔥 FYP TikTok · ${target.title} (Ep 1–${target.totalEpisodes} Gratis)`);
  }

  async function refreshLiveCatalog({
    query = state.searchQuery,
    platformId = state.platformId,
    page = 1,
    append = false,
    silent = false,
    forceRefresh = false,
  } = {}) {
    if (append) {
      state.loadingMore = true;
    } else if (silent && state.catalog.length > 0) {
      state.syncingLive = true;
      state.feedError = '';
    } else {
      state.loadingFeed = state.catalog.length === 0;
      state.syncingLive = true;
      state.feedError = '';
    }
    if (!silent || state.view === 'discover') {
      render();
    }

    const prevCount = state.catalog.length;
    const prevIds = new Set(state.catalog.map((d) => d.id));
    const prevTitleKeys = new Set(
      state.catalog.map((d) => String(d.title || '').toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff]+/g, '').slice(0, 40))
    );

    try {
      const res = await fetchUnifiedDracinCatalog({ query, platformId, page, forceRefresh });
      if (!append) {
        state.sansekaiFallbackNote = res?.sansekaiFallbackNote || '';
      }
      if (res && Array.isArray(res.items) && res.items.length > 0) {
        let addedCount = 0;
        if (append) {
          const fresh = res.items.filter((d) => {
            const tk = String(d.title || '').toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff]+/g, '').slice(0, 40);
            return !prevIds.has(d.id) && (!tk || !prevTitleKeys.has(tk));
          });
          addedCount = fresh.length;
          state.catalog = [...state.catalog, ...fresh];
          if (state.discoverLimit > 0 && fresh.length > 0) {
            state.discoverLimit += Math.min(24, fresh.length);
          }
        } else {
          const incomingIds = new Set(res.items.map((d) => d.id));
          const incomingTitleKeys = new Set(
            res.items.map((d) => String(d.title || '').toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff]+/g, '').slice(0, 40))
          );
          const kept = state.catalog.filter((d) => {
            const tk = String(d.title || '').toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff]+/g, '').slice(0, 40);
            return !incomingIds.has(d.id) && (!tk || !incomingTitleKeys.has(tk));
          });
          addedCount = res.items.filter((d) => !prevIds.has(d.id)).length;
          state.catalog = [...res.items, ...kept];
          if (forceRefresh) {
            state.discoverLimit = 0;
          }
        }
        state.platformCatalogs[platformId] = {
          page: append ? page : Math.max(page, state.platformCatalogs[platformId]?.page || 1),
          hasMore: Boolean(res.hasMore),
          count: state.catalog.length,
        };
        if (res.activeSources?.length) {
          state.activeSources = Array.from(new Set([...res.activeSources, ...state.activeSources])).slice(0, 8);
        }
        if (forceRefresh) {
          onToast(
            addedCount > 0
              ? `Katalog live diperbarui (+${addedCount} drama baru · Total ${state.catalog.length} drama)`
              : `Katalog live tersinkron (${state.catalog.length} drama terbaru di atas)`
          );
        } else if (append) {
          onToast(
            addedCount > 0
              ? `+${addedCount} drama baru dimuat (Total ${state.catalog.length} drama)`
              : `Halaman ${page} selesai dipindai · Tekan lagi untuk gelombang berikutnya`
          );
        }
      } else if (!append && state.catalog.length === 0) {
        state.feedError = 'Server platform sedang padat. Coba tekan Muat Ulang.';
      } else if (append && state.catalog.length === prevCount) {
        state.platformCatalogs[platformId] = {
          page,
          hasMore: true,
          count: state.catalog.length,
        };
        onToast(`Halaman ${page} sedang sibuk — tekan lagi untuk memuat gelombang berikutnya`);
      }
    } catch {
      if (!append && state.catalog.length === 0) {
        state.feedError = 'Gagal menghubungi API drama live. Periksa koneksi lalu coba lagi.';
      }
    } finally {
      state.loadingFeed = false;
      state.syncingLive = false;
      state.loadingMore = false;
      if (state.view !== 'player') {
        render();
      }
    }
  }

  function preserveVideoPlaybackAcrossLayout(videoEl, wasPlaying) {
    if (!videoEl || !wasPlaying) return;
    requestAnimationFrame(() => {
      if (!videoEl.isConnected) return;
      if (videoEl.paused && !videoEl.ended) {
        videoEl.play().catch(() => {});
      }
    });
  }

  function getActiveNativeFullscreenElement() {
    return document.fullscreenElement || document.webkitFullscreenElement || null;
  }

  async function toggleFullscreenMode(forceValue = null, { fromPopstate = false } = {}) {
    const next = typeof forceValue === 'boolean' ? forceValue : !state.isFullscreen;
    if (next === state.isFullscreen) return;
    if (fullscreenTransitionBusy && !fromPopstate) return;
    fullscreenTransitionBusy = true;
    setTimeout(() => {
      fullscreenTransitionBusy = false;
    }, 240);

    const stageEl = hostEl?.querySelector('#dracin-player-stage');
    const videoEl = hostEl?.querySelector('#dracin-html5-video');
    const wasPlaying = Boolean(videoEl && !videoEl.paused && !videoEl.ended);

    // Anti-Freeze 720P+ Mobile Guard:
    // If user is on mobile/low-end in Auto mode and currently decoding >= 720P, gracefully downshift
    // to smooth 540P/480P when entering fullscreen (user can always override via in-fullscreen Resolusi button).
    let downshiftedToSmooth = false;
    if (next && state.preferredQuality === 'auto' && (isMobileDeviceEnv() || isLowEndDeviceEnv())) {
      const curSrv = state.servers.find((s) => s.id === state.activeServerId) || null;
      const curH = parseServerResolutionHeight(curSrv);
      if (curH >= 720) {
        const smoothSrv = pickBestPlaybackServer(state.servers, null, {
          preferredQuality: 'auto',
          isLowEnd: true,
          isMobile: true,
        });
        if (smoothSrv && smoothSrv.id !== curSrv?.id && parseServerResolutionHeight(smoothSrv) > 0 && parseServerResolutionHeight(smoothSrv) <= 540) {
          downshiftedToSmooth = true;
          if (videoEl && Number.isFinite(videoEl.currentTime) && videoEl.currentTime > 0.5) {
            pendingSeekSec = videoEl.currentTime;
          }
          state.activeServerId = smoothSrv.id;
          showSwipeHint(`Auto ${formatShortQualityBadge(smoothSrv)} agar layar penuh lancar · Ubah di Resolusi`);
        }
      }
    }

    // Pause-Before-Handoff:
    // Pausing active hardware MediaCodec decoding right BEFORE requestFullscreen()/exitFullscreen()
    // prevents Android Chrome's SurfaceFlinger Top-Layer surface reparent deadlock at 720P+!
    if (videoEl && wasPlaying) {
      try {
        videoEl.pause();
      } catch {
        // Ignore pause error
      }
    }
    fsPendingResume = wasPlaying && !downshiftedToSmooth;

    state.isFullscreen = next;
    state.fullscreenDrawerOpen = false;
    if (!next) {
      state.cleanScreen = false;
    }

    document.documentElement.classList.toggle('dracin-fs-lock', next);
    document.body.classList.toggle('dracin-fs-lock', next);
    syncStageChromeInPlace();
    const drawer = hostEl?.querySelector('.dracin-fs-drawer');
    if (drawer) drawer.remove();

    if (next) {
      let enteredNativeFs = false;
      // ALWAYS attempt TRUE native fullscreen with navigationUI: 'hide' so Chrome address bar,
      // tab strip, and Android navigation buttons genuinely hide on mobile & desktop!
      if (stageEl && !getActiveNativeFullscreenElement()) {
        try {
          if (typeof stageEl.requestFullscreen === 'function') {
            try {
              await stageEl.requestFullscreen({ navigationUI: 'hide' });
            } catch {
              await stageEl.requestFullscreen();
            }
            enteredNativeFs = Boolean(getActiveNativeFullscreenElement());
          } else if (typeof stageEl.webkitRequestFullscreen === 'function') {
            stageEl.webkitRequestFullscreen();
            enteredNativeFs = true;
          }
        } catch {
          enteredNativeFs = false;
        }
      }

      // Only push Cinema Fullscreen history fallback when native Fullscreen API is unavailable (e.g. iOS Safari / iframe)
      if (!enteredNativeFs && !shouldUseNativeDomFullscreen()) {
        try {
          if (!cinemaFsHistoryPushed && window.history?.pushState) {
            window.history.pushState({ ...(window.history.state || {}), dracinCinemaFs: true }, '');
            cinemaFsHistoryPushed = true;
          }
        } catch {
          // Ignore restricted iframe history errors
        }
      }
    } else {
      if (getActiveNativeFullscreenElement()) {
        try {
          if (typeof document.exitFullscreen === 'function') {
            await document.exitFullscreen();
          } else if (typeof document.webkitExitFullscreen === 'function') {
            document.webkitExitFullscreen();
          }
        } catch {
          // Ignore exitFullscreen error
        }
      }
      if (cinemaFsHistoryPushed) {
        cinemaFsHistoryPushed = false;
        if (!fromPopstate) {
          try {
            ignoreNextPopstate = true;
            window.history.back();
            setTimeout(() => {
              ignoreNextPopstate = false;
            }, 250);
          } catch {
            ignoreNextPopstate = false;
          }
        }
      }
      // Keep the viewport anchored to the player stage on exit instead of jumping to page footer
      scrollPlayerStageToTop();
    }

    if (downshiftedToSmooth) {
      syncPlayerEpisodeUiInPlace(getActiveDrama());
      attachMediaToActiveStage();
    } else if (wasPlaying) {
      setTimeout(() => {
        if (fsPendingResume) {
          fsPendingResume = false;
          preserveVideoPlaybackAcrossLayout(videoEl, true);
        }
      }, 140);
    }
  }

  function handleEpisodeStep(direction) {
    const drama = getActiveDrama();
    if (!drama) return;
    const nav = getNextPrevEpisode(state.currentEpisode, drama.totalEpisodes);
    if (direction > 0) {
      if (nav.hasNext) {
        selectEpisode(nav.next, { announce: `Episode ${nav.next} / ${nav.total}` });
      } else if (state.fypMode) {
        startTiktokFypMode(1);
      } else {
        showSwipeHint('Ini adalah episode terakhir');
      }
    } else if (direction < 0) {
      if (nav.hasPrev) {
        selectEpisode(nav.prev, { announce: `Episode ${nav.prev} / ${nav.total}` });
      } else if (state.fypMode) {
        startTiktokFypMode(-1);
      } else {
        showSwipeHint('Ini adalah Episode 1');
      }
    }
  }

  function togglePlayPauseInPlace() {
    const videoEl = hostEl?.querySelector('#dracin-html5-video');
    if (!videoEl) return;
    if (videoEl.paused) {
      attemptPlayVideo(videoEl);
    } else {
      videoEl.pause();
      state.isPlaying = false;
      syncPlayerLiveDom();
    }
  }

  function onGlobalKeydown(e) {
    if (!hostEl || state.view !== 'player') return;
    const tag = String(e.target?.tagName || '').toLowerCase();
    if (tag === 'input' || tag === 'textarea' || tag === 'select') return;

    if (e.key === 'Escape' && state.isFullscreen) {
      e.preventDefault();
      if (state.cleanScreen) {
        setCleanScreenMode(false);
      } else {
        toggleFullscreenMode(false);
      }
    } else if ((e.key === 'c' || e.key === 'C') && state.isFullscreen && !e.ctrlKey && !e.metaKey) {
      e.preventDefault();
      setCleanScreenMode();
    } else if (e.key === 'ArrowDown' && state.isFullscreen) {
      e.preventDefault();
      handleEpisodeStep(1);
    } else if (e.key === 'ArrowUp' && state.isFullscreen) {
      e.preventDefault();
      handleEpisodeStep(-1);
    } else if ((e.key === 'f' || e.key === 'F') && !e.ctrlKey && !e.metaKey) {
      e.preventDefault();
      toggleFullscreenMode();
    } else if (e.key === ' ' && state.isFullscreen) {
      e.preventDefault();
      togglePlayPauseInPlace();
    }
  }

  function onNativeFullscreenChange() {
    const fsEl = getActiveNativeFullscreenElement();
    const videoEl = hostEl?.querySelector('#dracin-html5-video');
    if (fsEl && fsPendingResume) {
      fsPendingResume = false;
      preserveVideoPlaybackAcrossLayout(videoEl, true);
      return;
    }
    if (!fsEl && state.isFullscreen) {
      const wasPlaying = Boolean(videoEl && !videoEl.paused && !videoEl.ended) || fsPendingResume;
      fsPendingResume = false;
      state.isFullscreen = false;
      state.cleanScreen = false;
      state.fullscreenDrawerOpen = false;
      document.documentElement.classList.remove('dracin-fs-lock');
      document.body.classList.remove('dracin-fs-lock');
      syncStageChromeInPlace();
      const drawer = hostEl?.querySelector('.dracin-fs-drawer');
      if (drawer) drawer.remove();
      preserveVideoPlaybackAcrossLayout(videoEl, wasPlaying);
      scrollPlayerStageToTop();
    }
  }

  function onWindowPopstate() {
    if (ignoreNextPopstate) {
      ignoreNextPopstate = false;
      return;
    }
    if (state.isFullscreen) {
      cinemaFsHistoryPushed = false;
      toggleFullscreenMode(false, { fromPopstate: true });
    }
  }

  function bindGlobalListeners() {
    if (globalListenersBound) return;
    globalListenersBound = true;
    document.addEventListener('keydown', onGlobalKeydown);
    document.addEventListener('fullscreenchange', onNativeFullscreenChange);
    document.addEventListener('webkitfullscreenchange', onNativeFullscreenChange);
    window.addEventListener('popstate', onWindowPopstate);
  }

  function unbindGlobalListeners() {
    if (!globalListenersBound) return;
    globalListenersBound = false;
    document.removeEventListener('keydown', onGlobalKeydown);
    document.removeEventListener('fullscreenchange', onNativeFullscreenChange);
    document.removeEventListener('webkitfullscreenchange', onNativeFullscreenChange);
    window.removeEventListener('popstate', onWindowPopstate);
    document.documentElement.classList.remove('dracin-fs-lock');
    document.body.classList.remove('dracin-fs-lock');
  }

  async function handleRunClipIdentification() {
    if (!state.clipFile && !state.clipClue.trim()) {
      state.clipError = 'Unggah file klip video/screenshot atau tulis petunjuk adegan terlebih dahulu.';
      render();
      return;
    }
    state.clipError = '';
    state.clipLoading = true;
    state.clipProgress = 12;
    state.clipProgressLabel = 'Memulai analisis cuplikan...';
    render();

    try {
      const result = await identifyDracinFromMedia({
        file: state.clipFile,
        clueText: state.clipClue,
        catalog: state.catalog,
        onProgress: (pct, label) => {
          state.clipProgress = pct;
          state.clipProgressLabel = label;
          const bar = hostEl?.querySelector('#dracin-clip-bar-fill');
          const lbl = hostEl?.querySelector('#dracin-clip-status-label');
          if (bar) bar.style.width = `${pct}%`;
          if (lbl) lbl.textContent = `${label} (${pct}%)`;
        },
      });
      state.clipResult = result;
      if (result?.visualProfile?.previewDataUrl) {
        state.clipPreviewUrl = result.visualProfile.previewDataUrl;
      }
      for (const m of result.matches || []) {
        if (m?.drama) upsertDramaInCatalog(m.drama);
      }
      onToast(`Ditemukan ${result.matches.length} drama mirip via ${result.aiEngine}`);
    } catch (err) {
      state.clipError = err?.message || 'Gagal menganalisis file cuplikan.';
    } finally {
      state.clipLoading = false;
      render();
    }
  }

  async function handleLoadAiInsights(drama) {
    if (!drama || state.aiInsightsLoading) return;
    state.aiInsightsLoading = true;
    const btn = hostEl?.querySelector('#dracin-ai-insight-btn');
    if (btn) {
      btn.disabled = true;
      btn.textContent = 'Menganalisis...';
    }
    try {
      const res = await fetchAiDramaInsights(drama, state.catalog);
      state.aiInsightsMap[drama.id] = res;
      const aiBox = hostEl?.querySelector('#dracin-ai-card-box');
      if (aiBox) {
        aiBox.innerHTML = renderAiInsightCardInner(drama);
        bindAiInsightEvents(aiBox, drama);
      }
    } finally {
      state.aiInsightsLoading = false;
    }
  }

  function renderCrossPlatformMatchesInner(drama) {
    if (!drama) return '';
    const hasResult =
      state.crossMatchesDramaId === drama.id && state.crossMatchesResult !== null;
    const result = hasResult ? state.crossMatchesResult : null;
    const matches = result?.matches || [];

    return `
      <div class="dracin-cross-head">
        <div class="dracin-cross-head-copy">
          <strong>Pencocokan Multi-Sinyal Lintas 17 Platform</strong>
          <span class="dracin-toolbar-note">
            Cocokkan judul, sinopsis/alur, visual poster, & jumlah episode di platform lain.
          </span>
        </div>
        <button
          type="button"
          class="btn btn-secondary btn-xs"
          id="dracin-cross-toolbar-btn"
          ${state.crossMatchesLoading ? 'disabled' : ''}
        >
          ${state.crossMatchesLoading ? 'Mencocokkan...' : hasResult ? 'Scan Ulang' : 'Cari di Platform Lain'}
        </button>
      </div>
      ${
        state.crossMatchesLoading
          ? `<div class="dracin-cross-status">Memindai katalog live lintas 17 platform (judul, sinopsis, visual poster & metadata)...</div>`
          : state.crossMatchesError && state.crossMatchesDramaId === drama.id
          ? `<div class="dracin-cross-status is-error">${escapeHtml(state.crossMatchesError)}</div>`
          : hasResult
          ? matches.length === 0
            ? `<div class="dracin-cross-status">Belum ditemukan drama identik di platform lain untuk "${escapeHtml(drama.title)}". Coba gunakan tab Cari Klip AI.</div>`
            : `
          <div class="dracin-cross-summary">
            Ditemukan ${matches.length} kandidat teratas lintas platform${
              result.visualComparedCount > 0
                ? ` · ${result.visualComparedCount} poster dibandingkan secara visual`
                : ''
            }
          </div>
          <div class="dracin-cross-list" data-testid="dracin-cross-match-list">
            ${matches
              .map(
                (m) => `
              <article class="dracin-cross-item">
                <img
                  src="${escapeHtml(m.drama.poster || m.drama.fallbackPoster)}"
                  data-raw-poster="${escapeHtml(m.drama.rawPoster || m.drama.poster || '')}"
                  data-fallback-poster="${escapeHtml(m.drama.fallbackPoster)}"
                  alt="${escapeHtml(m.drama.title)}"
                  class="dracin-cross-poster"
                  loading="lazy"
                  referrerpolicy="no-referrer"
                />
                <div class="dracin-cross-info">
                  <div class="dracin-cross-title-row">
                    <strong>${escapeHtml(m.drama.title)}</strong>
                    <span class="dracin-cross-score">${m.confidence}% Cocok</span>
                  </div>
                  <div class="dracin-cross-meta">
                    <span class="dracin-cross-platform">${escapeHtml(m.drama.platformName)}</span>
                    <span aria-hidden="true">·</span>
                    <span>${m.drama.totalEpisodes} Ep</span>
                  </div>
                  <p class="dracin-cross-reasons">${escapeHtml(m.reasons.join(' · '))}</p>
                  <div class="dracin-cross-actions">
                    <button
                      type="button"
                      class="btn btn-primary btn-xs"
                      data-dracin-cross-open="${escapeHtml(m.drama.id)}"
                      data-dracin-cross-ep="${Math.min(state.currentEpisode, m.drama.totalEpisodes || state.currentEpisode)}"
                    >
                      Buka Ep ${Math.min(state.currentEpisode, m.drama.totalEpisodes || state.currentEpisode)} di ${escapeHtml(m.drama.platformName)}
                    </button>
                    <button
                      type="button"
                      class="btn btn-secondary btn-xs"
                      data-dracin-cross-open="${escapeHtml(m.drama.id)}"
                      data-dracin-cross-ep="1"
                    >
                      Ep 1
                    </button>
                  </div>
                </div>
              </article>
            `
              )
              .join('')}
          </div>
        `
          : ''
      }
    `;
  }

  function bindCrossPlatformEvents(container, drama) {
    if (!container || !drama) return;
    container.querySelector('#dracin-cross-toolbar-btn')?.addEventListener('click', () => {
      handleSearchCrossPlatformMatches(drama, { scrollToPanel: false });
    });
    container.querySelectorAll('[data-dracin-cross-open]').forEach((btn) => {
      btn.addEventListener('click', () => {
        primeVideoAudioGesture();
        const id = btn.getAttribute('data-dracin-cross-open');
        const ep = Number(btn.getAttribute('data-dracin-cross-ep')) || 1;
        if (id) openDrama(id, ep);
      });
    });
  }

  async function handleSearchCrossPlatformMatches(drama, { scrollToPanel = false } = {}) {
    if (!drama || state.crossMatchesLoading) return;
    if (scrollToPanel && state.isFullscreen) {
      toggleFullscreenMode(false);
    }
    state.crossMatchesLoading = true;
    state.crossMatchesDramaId = drama.id;
    state.crossMatchesError = '';
    setStatusOverlay(state.resolvingStream, state.streamError || state.streamStatusText, Boolean(state.streamError));

    const box = hostEl?.querySelector('#dracin-cross-platform-box');
    if (box) {
      box.innerHTML = renderCrossPlatformMatchesInner(drama);
      if (scrollToPanel) {
        box.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      }
    }

    try {
      const res = await findCrossPlatformDramaMatches(drama, state.catalog, { limit: 5 });
      state.crossMatchesResult = res;
      for (const m of res.matches || []) {
        if (m?.drama) upsertDramaInCatalog(m.drama);
      }
      if (res.matches.length > 0) {
        onToast(`Ditemukan ${res.matches.length} drama cocok di platform lain`);
      } else {
        onToast('Belum ditemukan kecocokan kuat di platform lain');
      }
    } catch {
      state.crossMatchesError = 'Gagal memindai platform lain saat ini. Silakan coba lagi.';
    } finally {
      state.crossMatchesLoading = false;
      setStatusOverlay(state.resolvingStream, state.streamError || state.streamStatusText, Boolean(state.streamError));
      const updatedBox = hostEl?.querySelector('#dracin-cross-platform-box');
      if (updatedBox) {
        updatedBox.innerHTML = renderCrossPlatformMatchesInner(drama);
        bindCrossPlatformEvents(updatedBox, drama);
        if (scrollToPanel) {
          updatedBox.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        }
      }
    }
  }

  function renderDramaCard(drama) {
    const isFav = state.favorites.includes(drama.id);
    const hist = state.history.find((h) => h.dramaId === drama.id);
    const vipUnlocked = Boolean(drama.isVipUnlocked || isFullFreeDrama(drama));
    const isShopee = drama.platformId === 'shopee';
    const isFyp = Boolean(drama.isTiktokFyp || drama.platformId === 'pinedrama');
    const isIndo = isIndonesianShortDrama(drama) && !isShopee;
    const topBadgeText = isShopee
      ? '🧡 Shopee · 100% Gratis'
      : isIndo
      ? '🇮🇩 Indo · Gratis'
      : isFyp
      ? '🔥 FYP TikTok Full'
      : drama.hasIndonesianDub
      ? '🎙️ Dub Indo · Gratis'
      : vipUnlocked
      ? `🔓 VIP Terbuka · ${drama.platformName}`
      : `${drama.platformName} · Gratis`;
    const epBadge = `${drama.totalEpisodes || 65} Ep · Full Gratis`;
    const badgeCls = isShopee ? 'is-shopee' : isIndo ? 'is-indo' : vipUnlocked ? 'is-full-free' : '';

    return `
      <article class="dracin-card" data-dracin-card="${escapeHtml(drama.id)}">
        <button type="button" class="dracin-card-poster-btn" data-dracin-open="${escapeHtml(drama.id)}" aria-label="Tonton ${escapeHtml(drama.title)}">
          <img
            src="${escapeHtml(drama.poster || drama.fallbackPoster)}"
            data-raw-poster="${escapeHtml(drama.rawPoster || drama.poster || '')}"
            data-fallback-poster="${escapeHtml(drama.fallbackPoster)}"
            alt="Poster ${escapeHtml(drama.title)}"
            class="dracin-card-poster"
            loading="lazy"
            decoding="async"
            referrerpolicy="no-referrer"
          />
          <div class="dracin-card-scrim" aria-hidden="true"></div>
          <span class="dracin-card-platform ${badgeCls}">${escapeHtml(topBadgeText)}</span>
          <span class="dracin-card-epcount">${escapeHtml(epBadge)}</span>
          ${hist ? `<span class="dracin-card-resume">Lanjut Ep ${hist.episode}</span>` : ''}
        </button>
        <div class="dracin-card-body">
          <button type="button" class="dracin-card-title-btn" data-dracin-open="${escapeHtml(drama.id)}">
            ${escapeHtml(drama.title)}
          </button>
          <div class="dracin-card-meta">
            <span>${escapeHtml(drama.platformName)}</span>
            <span aria-hidden="true">·</span>
            <span>${escapeHtml(isIndo ? 'Drama Indonesia' : getGenreLabel(drama.genre))}</span>
            <span aria-hidden="true">·</span>
            <span>${isIndo ? 'Indo · Gratis' : drama.hasIndonesianDub ? 'Dub Indo' : 'Sub Indo'}</span>
          </div>
          <div class="dracin-card-actions">
            <button type="button" class="btn btn-primary btn-xs dracin-watch-btn" data-dracin-open="${escapeHtml(drama.id)}">
              ${hist ? `Lanjut Ep ${hist.episode}` : 'Tonton Full Ep 1-Tamat'}
            </button>
            <button
              type="button"
              class="dracin-icon-btn ${isFav ? 'is-fav' : ''}"
              data-dracin-fav="${escapeHtml(drama.id)}"
              aria-label="${isFav ? 'Hapus dari favorit' : 'Simpan ke favorit'} ${escapeHtml(drama.title)}"
            >
              <svg width="16" height="16" viewBox="0 0 24 24" fill="${isFav ? 'currentColor' : 'none'}" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M19 14c1.49-1.46 3-3.21 3-5.5A5.5 5.5 0 0 0 16.5 3c-1.76 0-3 .5-4.5 2-1.5-1.5-2.74-2-4.5-2A5.5 5.5 0 0 0 2 8.5c0 2.3 1.5 4.05 3 5.5l7 7Z"/></svg>
            </button>
          </div>
        </div>
      </article>
    `;
  }

  function renderSkeletonGrid() {
    return `
      <div class="dracin-catalog-grid" aria-busy="true" aria-label="Memuat daftar drama live">
        ${Array.from({ length: 8 })
          .map(
            () => `
          <div class="dracin-card dracin-skeleton-card">
            <div class="dracin-skeleton-poster"></div>
            <div class="dracin-card-body">
              <div class="dracin-skeleton-line"></div>
              <div class="dracin-skeleton-line is-short"></div>
            </div>
          </div>
        `
          )
          .join('')}
      </div>
    `;
  }

  function renderDiscoverView() {
    const filtered = filterDracinCatalog(state.catalog, {
      platformId: 'all',
      genreId: state.genreId,
      query: state.searchQuery,
      ignoreGenreOnSearch: true,
    });
    const vipUnlockedCount = state.catalog.filter((d) => d.isVipUnlocked || isFullFreeDrama(d)).length;
    const indoCount = state.catalog.filter((d) => isIndonesianShortDrama(d)).length;
    const shopeeCount = state.catalog.filter((d) => d.platformId === 'shopee').length;
    const fypCount = state.catalog.filter((d) => d.isTiktokFyp || d.platformId === 'pinedrama').length;
    const recentHistory = state.history.slice(0, 6);
    const platPageInfo = state.platformCatalogs.all || { page: 1, hasMore: true };

    return `
      <div class="dracin-discover">
        <div class="dracin-unified-header">
          <div class="dracin-unified-copy">
            <h2 class="dracin-unified-title">Drama Pendek Terpadu (Shopee Drama, Indonesia, China & Global · 100% Gratis)</h2>
            <p class="dracin-unified-sub" data-testid="dracin-catalog-count">
              ${filtered.length} drama pendek 100% gratis · ${shopeeCount} Shopee Drama · ${indoCount} Drama Indonesia · ${vipUnlockedCount} VIP Terbuka · ${fypCount} FYP TikTok${
                state.syncingLive ? ' · Menyinkronkan update live...' : ''
              }
            </p>
          </div>
          <div class="dracin-header-actions" style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;">
            <button
              type="button"
              class="btn btn-secondary btn-sm dracin-shopee-quick-btn ${state.genreId === 'shopee' ? 'is-active' : ''}"
              id="dracin-quick-shopee-btn"
              data-dracin-genre="shopee"
            >
              🛍️ Shopee Drama (${shopeeCount})
            </button>
            <button
              type="button"
              class="btn btn-primary btn-sm"
              id="dracin-launch-fyp-btn"
              data-testid="dracin-launch-fyp-btn"
            >
              🔥 Mode FYP TikTok (Full Ep Gratis)
            </button>
            <button type="button" class="btn btn-secondary btn-sm dracin-refresh-btn" id="dracin-refresh-live-btn" ${state.syncingLive ? 'disabled' : ''}>
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" aria-hidden="true"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><polyline points="21 3 21 9 15 9"/></svg>
              <span>${state.syncingLive ? 'Sinkron Live...' : 'Perbarui Live'}</span>
            </button>
          </div>
        </div>

        <form id="dracin-search-form" class="dracin-search-row" role="search">
          <div class="dracin-search-input-wrap">
            <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/></svg>
            <input
              type="search"
              id="dracin-search-input"
              class="dracin-search-input"
              value="${escapeHtml(state.searchQuery)}"
              placeholder="Cari drama pendek (Shopee Drama, DramaBox, Melolo, PineDrama, GoodShort, FlickReels, ReelShort...)"
              aria-label="Cari judul drama pendek"
            />
            ${
              state.searchQuery
                ? `<button type="button" id="dracin-search-clear" class="dracin-search-clear" aria-label="Hapus pencarian">✕</button>`
                : ''
            }
          </div>
          <div class="dracin-search-btns">
            <button type="submit" class="btn btn-primary btn-sm dracin-search-submit">Cari Live</button>
            <button type="button" class="btn btn-secondary btn-sm" data-dracin-view="clip">
              Cari Klip
            </button>
          </div>
        </form>

        <div class="dracin-filter-section">
          <div class="dracin-genre-strip" role="group" aria-label="Filter kategori drama pendek terpadu">
            ${DRACIN_GENRES.map(
              (g) => `
              <button
                type="button"
                class="dracin-genre-btn ${g.id === 'shopee' ? 'is-shopee' : g.id === 'indonesia' || g.id === 'full-free' || g.id === 'fyp-tiktok' ? 'is-highlight' : ''} ${state.genreId === g.id ? 'is-active' : ''}"
                data-dracin-genre="${escapeHtml(g.id)}"
              >
                ${escapeHtml(g.label)}
              </button>
            `
            ).join('')}
          </div>
        </div>

        ${
          recentHistory.length > 0 && !state.searchQuery
            ? `
          <section class="dracin-continue-dropdown ${state.continueDropdownOpen ? 'is-open' : ''}" id="dracin-continue-dropdown" aria-label="Lanjutkan menonton">
            <button
              type="button"
              id="dracin-continue-toggle"
              class="dracin-continue-trigger"
              aria-expanded="${state.continueDropdownOpen ? 'true' : 'false'}"
              aria-controls="dracin-continue-panel"
            >
              <span class="dracin-continue-trigger-left">
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>
                <strong>Lanjutkan Menonton</strong>
                <span class="dracin-continue-badge">${state.history.length}</span>
              </span>
              <span class="dracin-continue-trigger-right">
                <span class="dracin-continue-preview">${escapeHtml(recentHistory[0].title)} · Ep ${recentHistory[0].episode}</span>
                <svg class="dracin-dropdown-chevron" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>
              </span>
            </button>
            <div id="dracin-continue-panel" class="dracin-continue-menu" ${state.continueDropdownOpen ? '' : 'hidden'}>
              <div class="dracin-continue-list">
                ${recentHistory
                  .map(
                    (h) => {
                      const histFallback = escapeHtml(buildDracinPosterSvgDataUri({ title: h.title }));
                      return `
                  <button type="button" class="dracin-continue-row" data-dracin-resume="${escapeHtml(h.dramaId)}" data-dracin-resume-ep="${h.episode}">
                    <img src="${escapeHtml(h.poster || histFallback)}" data-raw-poster="${escapeHtml(h.poster || '')}" data-fallback-poster="${histFallback}" alt="" class="dracin-continue-thumb" referrerpolicy="no-referrer" />
                    <div class="dracin-continue-copy">
                      <strong>${escapeHtml(h.title)}</strong>
                      <span>${escapeHtml(h.platformName)} · Ep ${h.episode} dari ${h.totalEpisodes}</span>
                    </div>
                    <span class="dracin-continue-action">Lanjut →</span>
                  </button>
                `;
                    }
                  )
                  .join('')}
              </div>
              <div class="dracin-continue-footer">
                <button type="button" class="dracin-text-link" data-dracin-view="history">
                  Lihat Semua Riwayat (${state.history.length})
                </button>
              </div>
            </div>
          </section>
        `
            : ''
        }

        ${
          state.loadingFeed && filtered.length === 0
            ? renderSkeletonGrid()
            : filtered.length === 0
            ? `
          <div class="dracin-empty-state">
            <p>${escapeHtml(
              state.feedError ||
                `Belum ditemukan drama untuk filter atau kata kunci "${state.searchQuery}".`
            )}</p>
            <div class="dracin-empty-actions">
              <button type="button" class="btn btn-primary btn-sm" id="dracin-retry-feed">Muat Ulang Live</button>
              <button type="button" class="btn btn-secondary btn-sm" id="dracin-reset-filters">Tampilkan Semua Drama</button>
            </div>
          </div>
        `
            : (() => {
                const isLowEnd =
                  (typeof document !== 'undefined' && document.documentElement.dataset.perf === 'lite') ||
                  detectLowEndDevice();
                const pageMeta = computeProgressiveRenderLimit(filtered.length, state.discoverLimit, { isLowEnd });
                const visibleItems = filtered.slice(0, pageMeta.visible);
                return `
          <div class="dracin-catalog-grid" data-testid="dracin-catalog-grid" data-visible-count="${visibleItems.length}" data-total-count="${filtered.length}">
            ${visibleItems.map(renderDramaCard).join('')}
          </div>
          ${
            pageMeta.hasMore || (platPageInfo.hasMore && !state.searchQuery)
              ? `
            <div class="dracin-load-more-wrap">
              ${
                pageMeta.hasMore
                  ? `
                <button type="button" class="btn btn-secondary btn-sm" id="dracin-show-more-local-btn" data-next-limit="${pageMeta.nextLimit}">
                  Tampilkan Lebih Banyak (${pageMeta.remaining} drama tersimpan)
                </button>
              `
                  : ''
              }
              ${
                platPageInfo.hasMore && !state.searchQuery
                  ? `
                <button type="button" class="btn btn-primary btn-sm" id="dracin-load-more-btn" data-testid="dracin-load-more-btn" ${state.loadingMore ? 'disabled' : ''}>
                  ${
                    state.loadingMore
                      ? 'Menarik drama baru dari 17 platform...'
                      : `🌐 Muat Lebih Banyak Drama Live (Hal. ${(platPageInfo.page || 1) + 1})`
                  }
                </button>
              `
                  : ''
              }
            </div>
          `
              : ''
          }
        `;
              })()
        }
      </div>
    `;
  }

  function renderEpisodePickerGrid(drama, compact = false) {
    const episodes = buildEpisodeList(drama);
    const ranges = buildEpisodeRanges(drama.totalEpisodes, 20);
    const start = Math.min(state.epRangeStart, ranges[ranges.length - 1]?.start || 1);
    const end = Math.min(drama.totalEpisodes, start + 19);
    const visibleEps = episodes.slice(start - 1, end);

    return `
      <div class="dracin-ep-picker ${compact ? 'is-compact' : ''}">
        <div class="dracin-ep-picker-head">
          <div>
            <strong>🔓 Pilih Episode (100% VIP Terbuka & Gratis)</strong>
            <span class="dracin-ep-picker-sub">Ep 1–${drama.totalEpisodes} · Kualitas Aplikasi Original (${escapeHtml(drama.platformName)})</span>
          </div>
          <form class="dracin-jump-form" data-dracin-jump-form>
            <input
              type="number"
              min="1"
              max="${drama.totalEpisodes}"
              value="${state.currentEpisode}"
              class="dracin-jump-input"
              aria-label="Lompat ke nomor episode"
              data-dracin-jump-input
            />
            <button type="submit" class="btn btn-primary btn-xs">Lompat</button>
          </form>
        </div>

        <div class="dracin-ep-ranges" role="tablist" aria-label="Rentang episode">
          ${ranges
            .map(
              (r) => `
            <button
              type="button"
              class="dracin-range-btn ${start === r.start ? 'is-active' : ''}"
              data-dracin-range="${r.start}"
            >
              ${r.label}
            </button>
          `
            )
            .join('')}
        </div>

        <div class="dracin-ep-grid" data-testid="dracin-episode-grid">
          ${visibleEps
            .map(
              (ep) => `
            <button
              type="button"
              class="dracin-ep-btn ${ep.number === state.currentEpisode ? 'is-active' : ''}"
              data-dracin-ep="${ep.number}"
              aria-label="Putar Episode ${ep.number}"
            >
              <span>${ep.number}</span>
            </button>
          `
            )
            .join('')}
        </div>
      </div>
    `;
  }

  function renderAiInsightCardInner(drama) {
    const aiInsight = state.aiInsightsMap[drama.id];
    return `
      <div class="dracin-ai-card-head">
        <strong>Asisten AI Drama Pendek</strong>
        <button type="button" class="btn btn-secondary btn-xs" id="dracin-ai-insight-btn" ${state.aiInsightsLoading ? 'disabled' : ''}>
          ${state.aiInsightsLoading ? 'Menganalisis...' : aiInsight ? 'Perbarui Analisis AI' : 'Ringkasan & Rekomendasi AI'}
        </button>
      </div>
      ${
        aiInsight
          ? `
        <p class="dracin-ai-text">${escapeHtml(aiInsight.insight)}</p>
        <span class="dracin-ai-engine">Sumber: ${escapeHtml(aiInsight.engine)}</span>
        ${
          aiInsight.similar?.length
            ? `
          <div class="dracin-similar-row">
            ${aiInsight.similar
              .map(
                (sim) => `
              <button type="button" class="dracin-similar-btn" data-dracin-open="${escapeHtml(sim.id)}">
                <span>${escapeHtml(sim.title)}</span>
                <small>${escapeHtml(sim.platformName)} · ${sim.totalEpisodes} Ep</small>
              </button>
            `
              )
              .join('')}
          </div>
        `
            : ''
        }
      `
          : `<p class="dracin-ai-hint">Klik tombol di atas untuk ringkasan tanpa spoiler & rekomendasi drama mirip.</p>`
      }
    `;
  }

  function renderPlayerView() {
    const drama = getActiveDrama();
    if (!drama) return renderDiscoverView();
    const nav = getNextPrevEpisode(state.currentEpisode, drama.totalEpisodes);
    const isFav = state.favorites.includes(drama.id);
    const activeServer =
      state.servers.find((s) => s.id === state.activeServerId) || pickServerForDevice(state.servers);
    const activeCue = state.subtitleIsReal
      ? getActiveSubtitleCue(state.subtitleCues, state.elapsedSec, { loop: false })
      : null;
    const pct = state.durationSec > 0 ? Math.min(100, (state.elapsedSec / state.durationSec) * 100) : 0;

    const allowDualPreloadEl = shouldEnableDualVideoPreload({
      isLowEnd: detectLowEndDevice(),
      isMobile: typeof navigator !== 'undefined' && /android|iphone|ipad|ipod|mobile/i.test(navigator.userAgent || ''),
    });

    const isYoutubeMode = activeServer?.kind === 'youtube';
    const mediaSurfaceHtml = `
      <video
        id="dracin-html5-video"
        class="dracin-stage-video"
        poster="${escapeHtml(drama.poster || drama.fallbackPoster)}"
        referrerpolicy="no-referrer"
        playsinline
        webkit-playsinline
        preload="auto"
        data-testid="dracin-html5-video"
        ${isYoutubeMode ? 'hidden' : ''}
      ></video>
      <iframe
        id="dracin-youtube-iframe"
        class="dracin-youtube-frame"
        title="${escapeHtml(drama.title)}"
        allow="autoplay; encrypted-media; picture-in-picture; fullscreen"
        allowfullscreen
        referrerpolicy="strict-origin-when-cross-origin"
        ${isYoutubeMode && activeServer?.url ? `src="${escapeHtml(activeServer.url)}"` : 'hidden'}
      ></iframe>
      ${
        allowDualPreloadEl
          ? `<video
        id="dracin-preload-video"
        class="dracin-stage-video is-preload-standby"
        referrerpolicy="no-referrer"
        muted
        playsinline
        webkit-playsinline
        preload="metadata"
        aria-hidden="true"
      ></video>`
          : ''
      }
      <div id="dracin-stage-tap-layer" class="dracin-stage-tap-layer" aria-hidden="true" ${isYoutubeMode ? 'hidden' : ''}></div>
    `;

    const swipeSlots = getAdjacentSwipeInfo(drama);

    return `
      <div class="dracin-player-layout">
        <div class="dracin-player-col">
          <!-- TikTok FYP Full-Episode Quick Bar -->
          <div class="dracin-fyp-banner" data-testid="dracin-fyp-banner">
            <div class="dracin-fyp-banner-copy">
              <span class="dracin-fyp-banner-title" id="dracin-fyp-full-ep-label">
                📺 Tonton Full Episode (Ep 1–${drama.totalEpisodes} · 100% Gratis Tanpa VIP)
              </span>
              <span class="dracin-fyp-banner-sub" id="dracin-fyp-platform-label">
                Kualitas Aplikasi Original (${escapeHtml(drama.platformName)})
              </span>
            </div>
            <div class="dracin-fyp-banner-actions">
              <button type="button" class="btn btn-secondary btn-xs" id="dracin-fyp-prev-drama-btn" title="Drama FYP Sebelumnya">
                ⏮ Drama Sblm
              </button>
              <button type="button" class="btn btn-primary btn-xs" id="dracin-fyp-next-drama-btn" data-testid="dracin-fyp-next-drama-btn" title="Ganti ke Drama Viral FYP Berikutnya">
                🔥 Drama FYP Berikutnya ⏭
              </button>
            </div>
          </div>

          <div
            id="dracin-player-stage"
            class="dracin-stage ${state.isFullscreen ? 'is-fullscreen' : ''} ${state.isFullscreen && state.cleanScreen ? 'is-clean-screen' : ''}"
            data-testid="dracin-player-stage"
            data-episode="${state.currentEpisode}"
            data-fullscreen="${state.isFullscreen ? 'true' : 'false'}"
            data-clean-screen="${state.isFullscreen && state.cleanScreen ? 'true' : 'false'}"
          >
            <div id="dracin-swipe-track" class="dracin-swipe-track" data-testid="dracin-swipe-track">
              <div id="dracin-swipe-prev-preview" class="dracin-swipe-preview is-prev" aria-hidden="true">
                ${renderSwipePreviewInnerHtml(swipeSlots.prev)}
              </div>

              <div class="dracin-swipe-current">
                ${mediaSurfaceHtml}

                <!-- Real Buffering / Decrypting Loader -->
                <div id="dracin-media-loader" class="dracin-media-loader" ${state.resolvingStream ? '' : 'hidden'}>
                  <div class="dracin-spinner" aria-hidden="true"></div>
                  <span>${escapeHtml(state.streamStatusText || 'Memuat video HD asli...')}</span>
                </div>

            <!-- Real Stream Error Overlay with VIP-Free Server & Cross-Platform Failover -->
            <div id="dracin-media-error" class="dracin-media-error" ${state.streamError ? '' : 'hidden'}>
              <p>${escapeHtml(state.streamError || 'Gagal memuat video.')}</p>
              <div class="dracin-error-actions">
                <button type="button" class="btn btn-primary btn-xs dracin-sansekai-btn" id="dracin-sansekai-fallback-btn" ${state.searchingSansekai ? 'disabled' : ''}>
                  ${state.searchingSansekai ? 'Menghubungkan Server VIP-Free...' : '🔓 Buka Server VIP-Free'}
                </button>
                <button type="button" class="btn btn-secondary btn-xs" id="dracin-retry-stream-btn">Coba Muat Ulang</button>
                <button type="button" class="btn btn-secondary btn-xs" id="dracin-find-cross-platform-btn" ${state.crossMatchesLoading ? 'disabled' : ''}>
                  ${state.crossMatchesLoading ? 'Mencocokkan Platform...' : 'Cari di Platform Lain'}
                </button>
                <button type="button" class="btn btn-secondary btn-xs" id="dracin-error-prev-ep-btn" ${state.currentEpisode > 1 ? '' : 'hidden'}>
                  ← Ep Sebelumnya
                </button>
              </div>
            </div>

            <!-- Autoplay Muted Unmute Pill -->
            <button
              type="button"
              id="dracin-unmute-banner"
              class="dracin-unmute-banner"
              ${state.autoplayMutedNotice && state.isMuted ? '' : 'hidden'}
            >
              🔊 Ketuk untuk Aktifkan Suara
            </button>

            <!-- Top Overlay Bar -->
            <div class="dracin-stage-topbar">
              <button type="button" class="dracin-stage-pill-btn" id="dracin-back-discover">
                ← Daftar
              </button>
              <div class="dracin-stage-title-wrap">
                <span class="dracin-stage-ep-label">Ep ${state.currentEpisode} / ${drama.totalEpisodes}</span>
                <strong class="dracin-stage-title">${escapeHtml(drama.title)}</strong>
              </div>
              <div class="dracin-stage-top-actions">
                <button
                  type="button"
                  class="dracin-stage-pill-btn dracin-clean-btn"
                  id="dracin-clean-fs-btn"
                  data-testid="dracin-clean-fs-btn"
                  ${state.isFullscreen ? '' : 'hidden'}
                >
                  Layar Bersih
                </button>
                <button type="button" class="dracin-stage-pill-btn" id="dracin-fs-toggle-top">
                  ${state.isFullscreen ? 'Keluar Full' : 'Layar Penuh'}
                </button>
              </div>
            </div>

            <!-- Right Vertical Short-Drama Action Rail -->
            <div class="dracin-action-rail" aria-label="Kontrol cepat pemutar">
              <button type="button" class="dracin-rail-btn ${isFav ? 'is-active' : ''}" data-dracin-fav="${escapeHtml(drama.id)}" aria-label="Favoritkan drama">
                <svg width="20" height="20" viewBox="0 0 24 24" fill="${isFav ? 'currentColor' : 'none'}" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M19 14c1.49-1.46 3-3.21 3-5.5A5.5 5.5 0 0 0 16.5 3c-1.76 0-3 .5-4.5 2-1.5-1.5-2.74-2-4.5-2A5.5 5.5 0 0 0 2 8.5c0 2.3 1.5 4.05 3 5.5l7 7Z"/></svg>
                <span>${isFav ? 'Disimpan' : 'Favorit'}</span>
              </button>

              <button type="button" class="dracin-rail-btn ${!state.isMuted ? 'is-active' : ''}" id="dracin-rail-mute-btn" aria-label="${state.isMuted ? 'Nyalakan suara' : 'Bisukan suara'}">
                ${
                  state.isMuted
                    ? `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><line x1="23" y1="9" x2="17" y2="15"/><line x1="17" y1="9" x2="23" y2="15"/></svg><span>Bisu</span>`
                    : `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14"/></svg><span>Suara</span>`
                }
              </button>

              <button type="button" class="dracin-rail-btn" id="dracin-rail-episodes-btn" aria-label="Pilih episode">
                <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/></svg>
                <span>Ep ${state.currentEpisode}</span>
              </button>

              <button type="button" class="dracin-rail-btn" id="dracin-rail-quality-btn" data-testid="dracin-rail-quality-btn" aria-label="Ubah resolusi video">
                <span class="dracin-rail-quality-val">${escapeHtml(formatShortQualityBadge(activeServer))}</span>
                <span>Resolusi</span>
              </button>

              <button type="button" class="dracin-rail-btn" id="dracin-rail-sub-btn" aria-label="Ganti bahasa subtitle">
                <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><rect x="2" y="5" width="20" height="14" rx="2"/><path d="M7 13h4"/><path d="M15 13h2"/><path d="M7 16h2"/><path d="M13 16h4"/></svg>
                <span>Sub ${escapeHtml(state.subtitleLang.toUpperCase())}</span>
              </button>

              <button type="button" class="dracin-rail-btn" id="dracin-rail-speed-btn" aria-label="Kecepatan putar">
                <span class="dracin-rail-speed-val">${state.playbackSpeed}x</span>
                <span>Cepat</span>
              </button>

              <button
                type="button"
                class="dracin-rail-btn ${state.cleanScreen ? 'is-active' : ''}"
                id="dracin-rail-clean-btn"
                aria-label="Aktifkan mode layar bersih tanpa ikon"
                ${state.isFullscreen ? '' : 'hidden'}
              >
                <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M9.88 9.88a3 3 0 1 0 4.24 4.24"/><path d="M10.73 5.08A10.43 10.43 0 0 1 12 5c7 0 10 7 10 7a13.16 13.16 0 0 1-1.67 2.68"/><path d="M6.61 6.61A13.526 13.526 0 0 0 2 12s3 7 10 7a9.74 9.74 0 0 0 5.39-1.61"/><line x1="2" y1="2" x2="22" y2="22"/></svg>
                <span>Bersih</span>
              </button>

              <button type="button" class="dracin-rail-btn" id="dracin-rail-fs-btn" aria-label="${state.isFullscreen ? 'Keluar layar penuh' : 'Layar penuh'}">
                <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M8 3H5a2 2 0 0 0-2 2v3"/><path d="M21 8V5a2 2 0 0 0-2-2h-3"/><path d="M3 16v3a2 2 0 0 0 2 2h3"/><path d="M16 21h3a2 2 0 0 0 2-2v-3"/></svg>
                <span>${state.isFullscreen ? 'Kecilkan' : 'Full'}</span>
              </button>

              <button type="button" class="dracin-rail-btn" id="dracin-rail-share-btn" aria-label="Bagikan link episode">
                <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><circle cx="18" cy="5" r="3"/><circle cx="6" cy="12" r="3"/><circle cx="18" cy="19" r="3"/><path d="m8.59 13.51 6.83 3.98"/><path d="m15.41 6.51-6.82 3.98"/></svg>
                <span>Bagikan</span>
              </button>
            </div>

            <!-- Real Synced Subtitle Overlay -->
            <div
              id="dracin-live-subtitle"
              class="dracin-live-subtitle"
              data-testid="dracin-live-subtitle"
              ${state.subtitleLang === 'off' || !state.subtitleIsReal || !activeCue?.text ? 'hidden' : ''}
            >
              ${escapeHtml(activeCue?.text || '')}
            </div>

            <!-- Bottom Controls Bar -->
            <div class="dracin-stage-bottom">
              <div class="dracin-stage-meta-line">
                <span id="dracin-stage-platform-name">${escapeHtml(drama.platformName)}</span>
                <span aria-hidden="true">·</span>
                <span id="dracin-stage-server-label">${escapeHtml(activeServer?.label || 'Streaming Native HD')}</span>
                <span id="dracin-fs-swipe-hint">· Geser ↑↓ pindah ep</span>
              </div>

              <div
                id="dracin-progress-track"
                class="dracin-progress-track is-seekable"
                role="slider"
                aria-label="Progres video"
                aria-valuemin="0"
                aria-valuemax="100"
                aria-valuenow="${Math.round(pct)}"
                tabindex="0"
              >
                <div id="dracin-progress-fill" class="dracin-progress-fill" style="width:${pct}%"></div>
              </div>

              <div class="dracin-stage-controls-row">
                <button type="button" class="dracin-ep-step-btn" id="dracin-prev-ep-btn" ${nav.hasPrev ? '' : 'disabled'}>
                  ↑ Ep Sblm
                </button>
                <button type="button" class="dracin-inline-play-btn ${state.isPlaying ? 'is-playing' : ''}" id="dracin-toggle-play-btn" aria-label="${state.isPlaying ? 'Jeda video' : 'Putar video'}">
                  ${
                    state.isPlaying
                      ? `<svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="6" y="4" width="4" height="16" rx="1"/><rect x="14" y="4" width="4" height="16" rx="1"/></svg>`
                      : `<svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><polygon points="6 4 20 12 6 20 6 4"/></svg>`
                  }
                </button>
                <span id="dracin-time-label" class="dracin-time-label">
                  ${state.durationSec > 0 ? `${formatClockTime(state.elapsedSec)} / ${formatClockTime(state.durationSec)}` : '0:00 / --:--'}
                </span>
                <button type="button" class="dracin-ep-step-btn" id="dracin-next-ep-btn" ${nav.hasNext ? '' : 'disabled'}>
                  ↓ Ep Lanjut
                </button>
              </div>
            </div>
              </div>

              <div id="dracin-swipe-next-preview" class="dracin-swipe-preview is-next" aria-hidden="true">
                ${renderSwipePreviewInnerHtml(swipeSlots.next)}
              </div>
            </div>

            <!-- Swipe / Episode Switch Toast -->
            <div id="dracin-swipe-toast" class="dracin-swipe-toast" role="status" ${state.swipeHintText ? '' : 'hidden'}>
              ${escapeHtml(state.swipeHintText)}
            </div>

            <!-- Clean Screen Minimal Restore Button -->
            <button
              type="button"
              id="dracin-restore-hud-btn"
              class="dracin-restore-hud-btn"
              data-testid="dracin-restore-hud-btn"
              aria-label="Tampilkan kembali menu pemutar"
              ${state.isFullscreen && state.cleanScreen ? '' : 'hidden'}
            >
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M2 12s3-7 10-7 10 7 10 7-3 7-10 7-10-7-10-7Z"/><circle cx="12" cy="12" r="3"/></svg>
              <span>Tampilkan Menu</span>
            </button>
          </div>

          <!-- Quality / Server Switcher & Subtitle Controls -->
          <div class="dracin-player-toolbar">
            <div class="dracin-toolbar-group">
              <label for="dracin-sub-select" class="dracin-toolbar-label">Subtitle & Audio</label>
              <select id="dracin-sub-select" class="dracin-select" aria-label="Pilih bahasa subtitle">
                ${DRACIN_SUBTITLE_LANGS.map(
                  (l) => `<option value="${l.code}" ${state.subtitleLang === l.code ? 'selected' : ''}>${escapeHtml(l.label)}</option>`
                ).join('')}
              </select>
              <span id="dracin-sub-status" class="dracin-toolbar-note">${escapeHtml(state.subtitleReason)}</span>
            </div>

            <div class="dracin-toolbar-group">
              <span class="dracin-toolbar-label">Kualitas Video Original & Server VIP-Free</span>
              <div class="dracin-server-row">
                <div id="dracin-server-row-inner" class="dracin-server-row-inner">
                  ${renderServerButtonsHtml(activeServer)}
                </div>
                <label class="dracin-autonext-toggle">
                  <input type="checkbox" id="dracin-autonext-check" ${state.autoNext ? 'checked' : ''} />
                  <span>Auto-Lanjut Ep</span>
                </label>
              </div>
            </div>
          </div>

          <div id="dracin-cross-platform-box" class="dracin-cross-box">
            ${renderCrossPlatformMatchesInner(drama)}
          </div>
          ${
            state.commentsSupported
              ? `<div id="dracin-comments-box" class="dracin-comments-card" data-testid="dracin-comments-box">
            ${renderCommentsBoxInner(drama)}
          </div>`
              : ''
          }
        </div>

        <!-- Right Column: Episode Picker + Drama Info + AI Insights -->
        <aside class="dracin-side-col">
          <div id="dracin-side-ep-wrap">
            ${renderEpisodePickerGrid(drama, false)}
          </div>

          <div class="dracin-info-box">
            <div class="dracin-info-head">
              <h3>${escapeHtml(drama.title)}</h3>
              <p class="dracin-info-alt">${escapeHtml(drama.altTitle || drama.platformName)}</p>
            </div>
            <div class="dracin-info-meta">
              <span>${escapeHtml(drama.platformName)}</span>
              <span aria-hidden="true">·</span>
              <span>${escapeHtml(getGenreLabel(drama.genre))}</span>
              <span aria-hidden="true">·</span>
              <span>${drama.totalEpisodes} Episode (100% Terbuka)</span>
            </div>
            <p class="dracin-synopsis">${escapeHtml(drama.synopsis)}</p>
            ${
              drama.cast?.length
                ? `<p class="dracin-cast"><strong>Pemeran:</strong> ${escapeHtml(drama.cast.join(', '))}</p>`
                : ''
            }
            <div class="dracin-ai-card" id="dracin-ai-card-box">
              ${renderAiInsightCardInner(drama)}
            </div>
          </div>
        </aside>
      </div>
    `;
  }

  function renderClipIdentifierView() {
    const res = state.clipResult;
    return `
      <div class="dracin-clip-view">
        <div class="dracin-clip-card">
          <h3>Cari Judul Drama dari Klip Video atau Screenshot</h3>
          <p class="dracin-clip-desc">
            Unggah potongan video pendek (MP4/MOV/WebM) atau gambar screenshot cuplikan (JPG/PNG/WebP).
            Sistem membaca sidik visual & rasio frame lalu menggabungkan Multi-AI dengan pencarian live 17 platform short drama.
          </p>

          <div class="dracin-clip-upload-zone">
            <label for="dracin-clip-file-input" class="dracin-clip-drop-label">
              ${
                state.clipPreviewUrl
                  ? `<img src="${escapeHtml(state.clipPreviewUrl)}" alt="Pratinjau cuplikan" class="dracin-clip-preview-thumb" />`
                  : `<svg width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><rect x="3" y="3" width="18" height="18" rx="3"/><circle cx="9" cy="9" r="2"/><path d="m21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21"/></svg>`
              }
              <div class="dracin-clip-drop-copy">
                <strong>${state.clipFileName ? escapeHtml(state.clipFileName) : 'Pilih Screenshot atau Klip Video Cuplikan'}</strong>
                <span>Mendukung JPG, PNG, WebP, MP4, MOV, WebM</span>
              </div>
            </label>
            <input type="file" id="dracin-clip-file-input" accept="image/*,video/*" class="dracin-sr-file" />
          </div>

          <div class="dracin-clip-clue-group">
            <label for="dracin-clip-clue-input" class="dracin-toolbar-label">
              Petunjuk Adegan / Dialog / Subtitle di Cuplikan (Opsional)
            </label>
            <input
              type="text"
              id="dracin-clip-clue-input"
              class="dracin-text-input"
              value="${escapeHtml(state.clipClue)}"
              placeholder="Contoh: CEO menantu dihina di pesta, sistem cinta, dokter jenius..."
            />
          </div>

          ${state.clipError ? `<p class="dracin-error-text" role="alert">${escapeHtml(state.clipError)}</p>` : ''}

          ${
            state.clipLoading
              ? `
            <div class="dracin-clip-progress">
              <span id="dracin-clip-status-label">${escapeHtml(state.clipProgressLabel)} (${state.clipProgress}%)</span>
              <div class="dracin-progress-track">
                <div id="dracin-clip-bar-fill" class="dracin-progress-fill" style="width:${state.clipProgress}%"></div>
              </div>
            </div>
          `
              : ''
          }

          <div class="dracin-clip-actions">
            <button type="button" class="btn btn-primary" id="dracin-run-clip-btn" ${state.clipLoading ? 'disabled' : ''}>
              ${state.clipLoading ? 'Mengidentifikasi Cuplikan...' : 'Identifikasi Drama Sekarang'}
            </button>
            ${
              state.clipFile || state.clipResult || state.clipClue
                ? `<button type="button" class="btn btn-secondary" id="dracin-reset-clip-btn">Reset</button>`
                : ''
            }
          </div>
        </div>

        ${
          res
            ? `
          <div class="dracin-clip-results" data-testid="dracin-clip-results">
            <div class="dracin-ai-summary-banner">
              <strong>Hasil Analisis · ${escapeHtml(res.aiEngine)}</strong>
              <p>${escapeHtml(res.aiSummary)}</p>
              ${
                res.visualProfile
                  ? `<span class="dracin-visual-meta">Frame: ${res.visualProfile.width}×${res.visualProfile.height}px · Rasio ${res.visualProfile.aspectRatio} · Warna dominan ${escapeHtml(res.visualProfile.dominantHex)}</span>`
                  : ''
              }
            </div>

            <div class="dracin-match-list">
              ${res.matches
                .map(
                  (m, idx) => `
                <article class="dracin-match-row">
                  <img
                    src="${escapeHtml(m.drama.poster || m.drama.fallbackPoster)}"
                    data-raw-poster="${escapeHtml(m.drama.rawPoster || m.drama.poster || '')}"
                    data-fallback-poster="${escapeHtml(m.drama.fallbackPoster)}"
                    alt="${escapeHtml(m.drama.title)}"
                    class="dracin-match-poster"
                    referrerpolicy="no-referrer"
                  />
                  <div class="dracin-match-info">
                    <div class="dracin-match-head">
                      <span class="dracin-match-rank">#${idx + 1}</span>
                      <strong>${escapeHtml(m.drama.title)}</strong>
                      <span class="dracin-match-score">${m.confidence}% Mirip</span>
                    </div>
                    <div class="dracin-card-meta">
                      <span>${escapeHtml(m.drama.platformName)}</span>
                      <span aria-hidden="true">·</span>
                      <span>Perkiraan sekitar Ep ${m.estimatedEpisode}</span>
                      <span aria-hidden="true">·</span>
                      <span>${m.drama.totalEpisodes} Episode</span>
                    </div>
                    <p class="dracin-match-reason">${escapeHtml(m.reasons.join(' · '))}</p>
                    <div class="dracin-match-actions">
                      <button type="button" class="btn btn-primary btn-xs" data-dracin-resume="${escapeHtml(m.drama.id)}" data-dracin-resume-ep="${m.estimatedEpisode}">
                        Tonton Ep ${m.estimatedEpisode}
                      </button>
                      <button type="button" class="btn btn-secondary btn-xs" data-dracin-open="${escapeHtml(m.drama.id)}">
                        Mulai dari Ep 1
                      </button>
                    </div>
                  </div>
                </article>
              `
                )
                .join('')}
            </div>
          </div>
        `
            : ''
        }
      </div>
    `;
  }

  function renderHistoryView() {
    return `
      <div class="dracin-list-view">
        <div class="dracin-section-row">
          <div>
            <h3 class="dracin-section-heading">Riwayat Menonton (${state.history.length})</h3>
            <p class="dracin-section-sub">Episode terakhir tersimpan otomatis di perangkat Anda.</p>
          </div>
          ${
            state.history.length > 0
              ? `<button type="button" class="btn btn-secondary btn-xs" id="dracin-clear-history-btn">Hapus Semua Riwayat</button>`
              : ''
          }
        </div>
        ${
          state.history.length === 0
            ? `
          <div class="dracin-empty-state">
            <p>Belum ada riwayat menonton drama. Mulai tonton drama pendek gratis sekarang.</p>
            <button type="button" class="btn btn-primary btn-sm" data-dracin-view="discover">Jelajahi Platform</button>
          </div>
        `
            : `
          <div class="dracin-history-list" data-testid="dracin-history-list">
            ${state.history
              .map(
                (h) => {
                  const histFallback = escapeHtml(buildDracinPosterSvgDataUri({ title: h.title }));
                  return `
              <article class="dracin-history-item">
                <img src="${escapeHtml(h.poster || histFallback)}" data-raw-poster="${escapeHtml(h.poster || '')}" data-fallback-poster="${histFallback}" alt="" class="dracin-history-poster" referrerpolicy="no-referrer" />
                <div class="dracin-history-copy">
                  <strong>${escapeHtml(h.title)}</strong>
                  <span>${escapeHtml(h.platformName)} · Terakhir di Episode ${h.episode} dari ${h.totalEpisodes}</span>
                </div>
                <button type="button" class="btn btn-primary btn-xs" data-dracin-resume="${escapeHtml(h.dramaId)}" data-dracin-resume-ep="${h.episode}">
                  Lanjut Ep ${h.episode}
                </button>
              </article>
            `;
                }
              )
              .join('')}
          </div>
        `
        }
      </div>
    `;
  }

  function renderFavoritesView() {
    const favDramas = state.catalog.filter((d) => state.favorites.includes(d.id));
    return `
      <div class="dracin-list-view">
        <div class="dracin-section-row">
          <div>
            <h3 class="dracin-section-heading">Daftar Favorit (${favDramas.length})</h3>
            <p class="dracin-section-sub">Drama pendek pilihan yang Anda simpan untuk ditonton nanti.</p>
          </div>
        </div>
        ${
          favDramas.length === 0
            ? `
          <div class="dracin-empty-state">
            <p>Belum ada drama di daftar favorit. Klik ikon hati pada drama mana saja untuk menyimpannya.</p>
            <button type="button" class="btn btn-primary btn-sm" data-dracin-view="discover">Cari Drama Favorit</button>
          </div>
        `
            : `
          <div class="dracin-catalog-grid">
            ${favDramas.map(renderDramaCard).join('')}
          </div>
        `
        }
      </div>
    `;
  }

  function bindEpisodePickerEvents(container) {
    if (!container) return;
    const drama = getActiveDrama();
    container.querySelectorAll('[data-dracin-range]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.epRangeStart = Math.max(1, Number(btn.getAttribute('data-dracin-range')) || 1);
        if (drama) {
          container.innerHTML = renderEpisodePickerGrid(drama, container.classList.contains('dracin-fs-drawer-body'));
          bindEpisodePickerEvents(container);
        }
      });
    });
    container.querySelectorAll('[data-dracin-ep]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const ep = Number(btn.getAttribute('data-dracin-ep')) || 1;
        selectEpisode(ep, { announce: `Episode ${ep}` });
      });
    });
    container.querySelectorAll('[data-dracin-jump-form]').forEach((form) => {
      form.addEventListener('submit', (e) => {
        e.preventDefault();
        const input = form.querySelector('[data-dracin-jump-input]');
        const ep = Number(input?.value) || 1;
        selectEpisode(ep, { announce: `Episode ${ep}` });
      });
    });
  }

  function bindAiInsightEvents(container, drama) {
    if (!container) return;
    container.querySelector('#dracin-ai-insight-btn')?.addEventListener('click', () => {
      handleLoadAiInsights(drama);
    });
    container.querySelectorAll('[data-dracin-open]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = btn.getAttribute('data-dracin-open');
        if (id) openDrama(id);
      });
    });
  }

  function renderFullscreenQualityOptionsHtml(activeServer) {
    const isAuto = (state.preferredQuality || 'auto') === 'auto';
    const autoDesc = isMobileDeviceEnv() || isLowEndDeviceEnv()
      ? 'Otomatis pilih 540P/480P anti-freeze di HP'
      : 'Otomatis pilih kualitas terbaik perangkat';

    const serverOptionsHtml = state.servers.length
      ? state.servers
          .map((srv) => {
            const h = parseServerResolutionHeight(srv);
            const badge = formatShortQualityBadge(srv);
            const isCurrent = activeServer?.id === srv.id;
            const hintTag =
              h > 0 && h <= 540
                ? '<span class="dracin-quality-badge is-smooth">⚡ Lancar Anti-Freeze</span>'
                : h >= 720
                ? '<span class="dracin-quality-badge is-hd">✨ HD Tajam</span>'
                : '<span class="dracin-quality-badge">Original</span>';
            return `
              <button
                type="button"
                class="dracin-quality-option ${isCurrent ? 'is-active' : ''}"
                data-dracin-fs-quality-server="${escapeHtml(srv.id)}"
                data-dracin-fs-quality-pref="${h > 0 ? `${h}p` : 'auto'}"
              >
                <div class="dracin-quality-opt-main">
                  <strong>${escapeHtml(badge)} · ${escapeHtml(srv.label)}</strong>
                  <span>${
                    h >= 720 && isMobileDeviceEnv()
                      ? 'Resolusi tinggi — jika HP terasa berat, pilih 540P/480P'
                      : h > 0 && h <= 540
                      ? 'Ringan & hemat kuota, direkomendasikan untuk semua HP'
                      : 'Stream aplikasi original tanpa watermark'
                  }</span>
                </div>
                <div class="dracin-quality-opt-right">
                  ${hintTag}
                  ${isCurrent ? '<span class="dracin-quality-check" aria-label="Aktif">✓</span>' : ''}
                </div>
              </button>
            `;
          })
          .join('')
      : `<p class="dracin-toolbar-note">${
          state.resolvingStream
            ? 'Sedang memuat daftar resolusi episode ini...'
            : 'Belum ada opsi resolusi lain untuk episode ini.'
        }</p>`;

    return `
      <div class="dracin-quality-list" data-testid="dracin-quality-list">
        <button
          type="button"
          class="dracin-quality-option ${isAuto ? 'is-active' : ''}"
          data-dracin-fs-quality-auto="true"
        >
          <div class="dracin-quality-opt-main">
            <strong>Auto (Direkomendasikan)</strong>
            <span>${escapeHtml(autoDesc)}</span>
          </div>
          <div class="dracin-quality-opt-right">
            <span class="dracin-quality-badge is-smooth">⚡ Pintar</span>
            ${isAuto ? '<span class="dracin-quality-check" aria-label="Aktif">✓</span>' : ''}
          </div>
        </button>
        ${serverOptionsHtml}
      </div>
    `;
  }

  function bindFullscreenQualityDrawerEvents(drawer) {
    if (!drawer) return;
    drawer.querySelector('[data-dracin-fs-quality-auto]')?.addEventListener('click', () => {
      state.preferredQuality = 'auto';
      writeStorageJson(QUALITY_STORAGE_KEY, 'auto');
      const autoSrv = pickServerForDevice(state.servers, null);
      drawer.remove();
      state.fullscreenDrawerOpen = false;
      if (autoSrv && autoSrv.id !== state.activeServerId) {
        switchActiveServer(autoSrv.id, { qualityPref: 'auto', preserveTime: true });
      } else {
        onToast('Mode resolusi Auto aktif');
        showSwipeHint('Resolusi Auto aktif');
      }
    });
    drawer.querySelectorAll('[data-dracin-fs-quality-server]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const srvId = btn.getAttribute('data-dracin-fs-quality-server');
        const qPref = btn.getAttribute('data-dracin-fs-quality-pref') || 'auto';
        drawer.remove();
        state.fullscreenDrawerOpen = false;
        if (!srvId) return;
        if (srvId === state.activeServerId) {
          state.preferredQuality = qPref;
          writeStorageJson(QUALITY_STORAGE_KEY, qPref);
          onToast(`Resolusi tetap di ${qPref.toUpperCase()}`);
          return;
        }
        switchActiveServer(srvId, { qualityPref: qPref, preserveTime: true });
      });
    });
  }

  function toggleFullscreenQualityDrawer() {
    const stageEl = hostEl?.querySelector('#dracin-player-stage');
    if (!stageEl) return;
    const existing = stageEl.querySelector('.dracin-fs-drawer');
    if (existing) {
      const wasQuality = existing.getAttribute('data-drawer-kind') === 'quality';
      existing.remove();
      state.fullscreenDrawerOpen = false;
      if (wasQuality) return;
    }
    const activeServer =
      state.servers.find((s) => s.id === state.activeServerId) || pickServerForDevice(state.servers);

    state.fullscreenDrawerOpen = true;
    const drawer = document.createElement('div');
    drawer.className = 'dracin-fs-drawer';
    drawer.setAttribute('data-drawer-kind', 'quality');
    drawer.setAttribute('data-testid', 'dracin-quality-drawer');
    drawer.setAttribute('role', 'dialog');
    drawer.setAttribute('aria-label', 'Pilih resolusi video');
    drawer.innerHTML = `
      <div class="dracin-fs-drawer-head">
        <strong>Pilih Resolusi Video (${escapeHtml(formatShortQualityBadge(activeServer))})</strong>
        <button type="button" class="dracin-stage-pill-btn" id="dracin-close-fs-drawer">Tutup</button>
      </div>
      <div class="dracin-fs-drawer-body">
        ${renderFullscreenQualityOptionsHtml(activeServer)}
      </div>
    `;
    stageEl.appendChild(drawer);
    drawer.querySelector('#dracin-close-fs-drawer')?.addEventListener('click', () => {
      drawer.remove();
      state.fullscreenDrawerOpen = false;
    });
    bindFullscreenQualityDrawerEvents(drawer);
  }

  function toggleFullscreenSubtitleDrawer() {
    const stageEl = hostEl?.querySelector('#dracin-player-stage');
    if (!stageEl) return;
    const existing = stageEl.querySelector('.dracin-fs-drawer');
    if (existing) {
      const wasSubtitle = existing.getAttribute('data-drawer-kind') === 'subtitle';
      existing.remove();
      state.fullscreenDrawerOpen = false;
      if (wasSubtitle) return;
    }

    const activeTrackCount = Array.isArray(state.apiSubtitles) ? state.apiSubtitles.length : 0;
    const statusToneClass = state.subtitleLang === 'off'
      ? ''
      : state.subtitleIsReal && state.subtitleCues.length > 0
      ? 'is-active'
      : 'is-hardsub';
    const statusMessage =
      state.subtitleReason ||
      (activeTrackCount > 0
        ? `${activeTrackCount} trek subtitle eksternal tersedia`
        : 'Subtitle tertanam langsung (hardsub) di dalam video');

    state.fullscreenDrawerOpen = true;
    const drawer = document.createElement('div');
    drawer.className = 'dracin-fs-drawer';
    drawer.setAttribute('data-drawer-kind', 'subtitle');
    drawer.setAttribute('data-testid', 'dracin-subtitle-drawer');
    drawer.setAttribute('role', 'dialog');
    drawer.setAttribute('aria-label', 'Pilih bahasa subtitle');
    drawer.innerHTML = `
      <div class="dracin-fs-drawer-head">
        <strong>Pilih Subtitle (${escapeHtml(String(state.subtitleLang || 'id').toUpperCase())})</strong>
        <button type="button" class="dracin-stage-pill-btn" id="dracin-close-fs-drawer">Tutup</button>
      </div>
      <div class="dracin-fs-drawer-body">
        <div class="dracin-sub-status-banner ${statusToneClass}">
          <span>${escapeHtml(statusMessage)}</span>
        </div>
        <div class="dracin-quality-list">
          ${DRACIN_SUBTITLE_LANGS.map((lang) => {
            const isSelected = state.subtitleLang === lang.code;
            const hasDirectTrack = (state.apiSubtitles || []).some((t) => {
              const hay = `${t.language || ''} ${t.label || ''}`.toLowerCase();
              if (lang.code === 'id') return /\b(id|in|ind|id_id|id-id|indo|indonesia)\b/.test(hay);
              if (lang.code === 'en') return /\b(en|eng|en_us|en-us|english)\b/.test(hay);
              return hay.startsWith(lang.code) || hay.includes(`_${lang.code}`) || hay.includes(`-${lang.code}`);
            });
            const badgeText =
              lang.code === 'off'
                ? 'OFF'
                : hasDirectTrack
                ? 'Resmi'
                : activeTrackCount > 0
                ? 'Auto-Terjemah'
                : 'Bawaan Video';
            return `
              <button
                type="button"
                class="dracin-quality-option ${isSelected ? 'is-active' : ''}"
                data-dracin-fs-sub-code="${escapeHtml(lang.code)}"
              >
                <span class="dracin-quality-opt-main">
                  <strong>${escapeHtml(lang.label)}</strong>
                  <span>${
                    lang.code === 'off'
                      ? 'Sembunyikan overlay teks subtitle eksternal'
                      : hasDirectTrack
                      ? 'Trek subtitle resmi platform siap tampil real-time'
                      : activeTrackCount > 0
                      ? 'Diterjemahkan otomatis dari trek subtitle resmi'
                      : 'Menggunakan teks subtitle bawaan / hardsub video'
                  }</span>
                </span>
                <span class="dracin-quality-opt-right">
                  <span class="dracin-quality-badge ${hasDirectTrack ? 'is-smooth' : ''}">${escapeHtml(badgeText)}</span>
                  ${isSelected ? '<span class="dracin-quality-check" aria-hidden="true">✓</span>' : ''}
                </span>
              </button>
            `;
          }).join('')}
        </div>
      </div>
    `;
    stageEl.appendChild(drawer);
    drawer.querySelector('#dracin-close-fs-drawer')?.addEventListener('click', () => {
      drawer.remove();
      state.fullscreenDrawerOpen = false;
    });
    drawer.querySelectorAll('[data-dracin-fs-sub-code]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const code = String(btn.getAttribute('data-dracin-fs-sub-code') || 'id');
        drawer.remove();
        state.fullscreenDrawerOpen = false;
        state.userSubtitleOverride = code;
        await loadSubtitlesForActiveEpisode(getActiveDrama(), state.currentEpisode, code);
        const railSpan = hostEl?.querySelector('#dracin-rail-sub-btn span');
        if (railSpan) railSpan.textContent = `Sub ${code.toUpperCase()}`;
        const sel = hostEl?.querySelector('#dracin-sub-select');
        if (sel) sel.value = code;
        const picked = DRACIN_SUBTITLE_LANGS.find((l) => l.code === code);
        onToast(`Subtitle: ${picked?.label || code.toUpperCase()}`);
      });
    });
  }

  function toggleFullscreenEpisodeDrawer() {
    const stageEl = hostEl?.querySelector('#dracin-player-stage');
    const drama = getActiveDrama();
    if (!stageEl || !drama) return;
    const existing = stageEl.querySelector('.dracin-fs-drawer');
    if (existing) {
      const wasEpisodes = existing.getAttribute('data-drawer-kind') === 'episodes';
      existing.remove();
      state.fullscreenDrawerOpen = false;
      if (wasEpisodes) return;
    }
    state.fullscreenDrawerOpen = true;
    const drawer = document.createElement('div');
    drawer.className = 'dracin-fs-drawer';
    drawer.setAttribute('data-drawer-kind', 'episodes');
    drawer.setAttribute('role', 'dialog');
    drawer.setAttribute('aria-label', 'Pilih episode layar penuh');
    drawer.innerHTML = `
      <div class="dracin-fs-drawer-head">
        <strong>Pilih Episode (${escapeHtml(drama.title)})</strong>
        <button type="button" class="dracin-stage-pill-btn" id="dracin-close-fs-drawer">Tutup</button>
      </div>
      <div class="dracin-fs-drawer-body">
        ${renderEpisodePickerGrid(drama, true)}
      </div>
    `;
    stageEl.appendChild(drawer);
    drawer.querySelector('#dracin-close-fs-drawer')?.addEventListener('click', () => {
      drawer.remove();
      state.fullscreenDrawerOpen = false;
    });
    bindEpisodePickerEvents(drawer.querySelector('.dracin-fs-drawer-body'));
  }

  function bindEvents() {
    if (!hostEl) return;

    hostEl.querySelectorAll('[data-dracin-view]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const nextView = btn.getAttribute('data-dracin-view');
        if (!nextView) return;
        if (nextView === 'player' && !state.activeDramaId) {
          if (state.catalog[0]) openDrama(state.catalog[0].id, 1);
          else onToast('Tunggu daftar drama selesai dimuat');
          return;
        }
        if (nextView !== 'player') {
          if (state.isFullscreen) toggleFullscreenMode(false);
          destroyPreloadEngine();
          destroyActiveMediaEngine();
        }
        if (nextView === 'player' && state.view === 'discover' && typeof window !== 'undefined') {
          lastDiscoverScrollY = window.scrollY || 0;
        }
        state.view = nextView;
        render();
        if (nextView === 'player') {
          attachMediaToActiveStage();
          scrollPlayerStageToTop();
        }
      });
    });

    // Launch TikTok FYP Mode
    hostEl.querySelector('#dracin-launch-fyp-btn')?.addEventListener('click', () => {
      startTiktokFypMode(0);
    });
    hostEl.querySelector('#dracin-top-fyp-tab')?.addEventListener('click', () => {
      startTiktokFypMode(0);
    });
    hostEl.querySelector('#dracin-fyp-next-drama-btn')?.addEventListener('click', () => {
      startTiktokFypMode(1);
    });
    hostEl.querySelector('#dracin-fyp-prev-drama-btn')?.addEventListener('click', () => {
      startTiktokFypMode(-1);
    });

    hostEl.querySelector('#dracin-search-form')?.addEventListener('submit', (e) => {
      e.preventDefault();
      const input = hostEl.querySelector('#dracin-search-input');
      state.searchQuery = String(input?.value || '').trim();
      state.discoverLimit = 0;
      const targetPlat = state.genreId === 'shopee' ? 'shopee' : 'all';
      refreshLiveCatalog({
        query: state.searchQuery,
        platformId: targetPlat,
        page: 1,
        forceRefresh: Boolean(state.searchQuery),
      });
    });

    hostEl.querySelector('#dracin-search-input')?.addEventListener('input', (e) => {
      state.searchQuery = String(e.target.value || '');
      if (!state.searchQuery) {
        render();
      }
    });

    hostEl.querySelector('#dracin-search-clear')?.addEventListener('click', () => {
      state.searchQuery = '';
      render();
    });

    hostEl.querySelector('#dracin-refresh-live-btn')?.addEventListener('click', () => {
      clearDracinFeedCaches();
      const targetPlat = state.genreId === 'shopee' ? 'shopee' : 'all';
      refreshLiveCatalog({
        query: state.searchQuery,
        platformId: targetPlat,
        page: 1,
        forceRefresh: true,
      });
    });

    const continueDropdown = hostEl.querySelector('#dracin-continue-dropdown');
    const continueBtn = hostEl.querySelector('#dracin-continue-toggle');
    const continuePanel = hostEl.querySelector('#dracin-continue-panel');
    if (continueBtn && continuePanel && continueDropdown) {
      continueBtn.addEventListener('click', () => {
        state.continueDropdownOpen = !state.continueDropdownOpen;
        continueDropdown.classList.toggle('is-open', state.continueDropdownOpen);
        continueBtn.setAttribute('aria-expanded', state.continueDropdownOpen ? 'true' : 'false');
        continuePanel.hidden = !state.continueDropdownOpen;
      });
    }

    hostEl.querySelectorAll('[data-dracin-genre]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const picked = btn.getAttribute('data-dracin-genre') || 'all';
        state.genreId = picked;
        state.discoverLimit = 0;
        render();
        if (picked === 'shopee') {
          const shopeeCountNow = state.catalog.filter((d) => d.platformId === 'shopee').length;
          if (shopeeCountNow < 12) {
            refreshLiveCatalog({ platformId: 'shopee', page: 1, forceRefresh: true, silent: shopeeCountNow >= 4 });
          }
        }
      });
    });

    hostEl.querySelector('#dracin-retry-feed')?.addEventListener('click', () => {
      const targetPlat = state.genreId === 'shopee' ? 'shopee' : 'all';
      refreshLiveCatalog({
        query: state.searchQuery,
        platformId: targetPlat,
        page: 1,
        forceRefresh: true,
      });
    });

    hostEl.querySelector('#dracin-reset-filters')?.addEventListener('click', () => {
      state.platformId = 'all';
      state.genreId = 'all';
      state.searchQuery = '';
      state.discoverLimit = 0;
      render();
    });

    hostEl.querySelector('#dracin-show-more-local-btn')?.addEventListener('click', (e) => {
      const next = Number(e.currentTarget.getAttribute('data-next-limit')) || 48;
      state.discoverLimit = next;
      render();
    });

    hostEl.querySelector('#dracin-load-more-btn')?.addEventListener('click', () => {
      const targetPlat = state.genreId === 'shopee' ? 'shopee' : 'all';
      const info = state.platformCatalogs[targetPlat] || state.platformCatalogs.all || { page: 1 };
      refreshLiveCatalog({
        query: state.searchQuery,
        platformId: targetPlat,
        page: (info.page || 1) + 1,
        append: true,
      });
    });

    hostEl.querySelectorAll('[data-dracin-open]').forEach((btn) => {
      btn.addEventListener('click', () => {
        primeVideoAudioGesture();
        const id = btn.getAttribute('data-dracin-open');
        if (id) openDrama(id);
      });
    });

    hostEl.querySelectorAll('[data-dracin-resume]').forEach((btn) => {
      btn.addEventListener('click', () => {
        primeVideoAudioGesture();
        const id = btn.getAttribute('data-dracin-resume');
        const ep = Number(btn.getAttribute('data-dracin-resume-ep')) || 1;
        if (id) openDrama(id, ep);
      });
    });

    hostEl.querySelectorAll('[data-dracin-fav]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const id = btn.getAttribute('data-dracin-fav');
        if (!id) return;
        const wasFav = state.favorites.includes(id);
        state.favorites = toggleFavoriteDramaId(state.favorites, id);
        writeStorageJson(FAVORITES_STORAGE_KEY, state.favorites);
        onToast(wasFav ? 'Dihapus dari daftar favorit' : 'Disimpan ke daftar favorit');
        if (state.view === 'player') {
          btn.classList.toggle('is-active', !wasFav);
          const span = btn.querySelector('span');
          if (span) span.textContent = !wasFav ? 'Disimpan' : 'Favorit';
          const svg = btn.querySelector('svg');
          if (svg) svg.setAttribute('fill', !wasFav ? 'currentColor' : 'none');
        } else {
          render();
        }
      });
    });

    hostEl.querySelector('#dracin-back-discover')?.addEventListener('click', () => {
      cancelPendingScrollGuard();
      if (state.isFullscreen) toggleFullscreenMode(false);
      destroyPreloadEngine();
      destroyActiveMediaEngine();
      state.view = 'discover';
      render();
      if (typeof window !== 'undefined' && lastDiscoverScrollY > 0) {
        const restoreY = lastDiscoverScrollY;
        requestAnimationFrame(() => {
          try {
            window.scrollTo({ top: restoreY, behavior: 'instant' });
          } catch {
            window.scrollTo(0, restoreY);
          }
        });
      }
    });

    hostEl.querySelector('#dracin-sansekai-fallback-btn')?.addEventListener('click', () => {
      handleSwitchToSansekaiServer({ forceRefresh: true });
    });

    hostEl.querySelector('#dracin-retry-stream-btn')?.addEventListener('click', () => {
      selectEpisode(state.currentEpisode, {
        announce: `Memuat ulang Episode ${state.currentEpisode}`,
        forceRefresh: true,
      });
    });

    hostEl.querySelector('#dracin-error-prev-ep-btn')?.addEventListener('click', () => {
      handleEpisodeStep(-1);
    });

    hostEl.querySelector('#dracin-find-cross-platform-btn')?.addEventListener('click', () => {
      handleSearchCrossPlatformMatches(getActiveDrama(), { scrollToPanel: true });
    });

    hostEl.querySelector('#dracin-toggle-play-btn')?.addEventListener('click', togglePlayPauseInPlace);

    hostEl.querySelector('#dracin-stage-tap-layer')?.addEventListener('click', () => {
      if (Date.now() < suppressNextTapUntil) return;
      if (state.isFullscreen && state.cleanScreen) {
        setCleanScreenMode(false);
        return;
      }
      togglePlayPauseInPlace();
    });

    hostEl.querySelector('#dracin-unmute-banner')?.addEventListener('click', () => {
      const videoEl = hostEl?.querySelector('#dracin-html5-video');
      state.userMuted = false;
      state.isMuted = false;
      state.autoplayMutedNotice = false;
      if (videoEl) {
        videoEl.defaultMuted = false;
        videoEl.muted = false;
        videoEl.volume = 1;
        if (videoEl.paused) videoEl.play().catch(() => {});
      }
      syncMuteUiInPlace();
      onToast('Suara video aktif');
    });

    hostEl.querySelector('#dracin-rail-mute-btn')?.addEventListener('click', () => {
      const videoEl = hostEl?.querySelector('#dracin-html5-video');
      const nextMuted = !state.isMuted;
      state.userMuted = nextMuted;
      state.isMuted = nextMuted;
      state.autoplayMutedNotice = false;
      if (videoEl) {
        videoEl.defaultMuted = false;
        videoEl.muted = nextMuted;
        if (!nextMuted) {
          videoEl.volume = 1;
          if (videoEl.paused && state.isPlaying) videoEl.play().catch(() => {});
        }
      }
      syncMuteUiInPlace();
      onToast(nextMuted ? 'Suara dibisukan' : 'Suara video aktif');
    });

    const progressTrack = hostEl.querySelector('#dracin-progress-track');
    if (progressTrack) {
      progressTrack.addEventListener('click', (e) => {
        const videoEl = hostEl?.querySelector('#dracin-html5-video');
        if (!videoEl || !Number.isFinite(videoEl.duration) || videoEl.duration <= 0) return;
        const rect = progressTrack.getBoundingClientRect();
        const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / Math.max(1, rect.width)));
        videoEl.currentTime = ratio * videoEl.duration;
        state.elapsedSec = videoEl.currentTime;
        syncPlayerLiveDom();
      });
    }

    hostEl.querySelector('#dracin-prev-ep-btn')?.addEventListener('click', () => handleEpisodeStep(-1));
    hostEl.querySelector('#dracin-next-ep-btn')?.addEventListener('click', () => handleEpisodeStep(1));

    hostEl.querySelector('#dracin-fs-toggle-top')?.addEventListener('click', () => toggleFullscreenMode());
    hostEl.querySelector('#dracin-rail-fs-btn')?.addEventListener('click', () => toggleFullscreenMode());
    hostEl.querySelector('#dracin-clean-fs-btn')?.addEventListener('click', () => setCleanScreenMode(true));
    hostEl.querySelector('#dracin-rail-clean-btn')?.addEventListener('click', () => setCleanScreenMode());
    hostEl.querySelector('#dracin-restore-hud-btn')?.addEventListener('click', () => setCleanScreenMode(false));

    hostEl.querySelector('#dracin-rail-episodes-btn')?.addEventListener('click', () => {
      if (state.isFullscreen) {
        toggleFullscreenEpisodeDrawer();
      } else {
        hostEl.querySelector('.dracin-ep-picker')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
    });

    hostEl.querySelector('#dracin-rail-quality-btn')?.addEventListener('click', () => {
      toggleFullscreenQualityDrawer();
    });

    hostEl.querySelector('#dracin-rail-sub-btn')?.addEventListener('click', () => {
      toggleFullscreenSubtitleDrawer();
    });

    hostEl.querySelector('#dracin-sub-select')?.addEventListener('change', async (e) => {
      const code = String(e.target.value || 'id');
      state.userSubtitleOverride = code;
      await loadSubtitlesForActiveEpisode(getActiveDrama(), state.currentEpisode, code);
      const railSpan = hostEl?.querySelector('#dracin-rail-sub-btn span');
      if (railSpan) railSpan.textContent = `Sub ${code.toUpperCase()}`;
    });

    hostEl.querySelector('#dracin-rail-speed-btn')?.addEventListener('click', () => {
      const idx = DRACIN_PLAYBACK_SPEEDS.indexOf(state.playbackSpeed);
      state.playbackSpeed = DRACIN_PLAYBACK_SPEEDS[(idx + 1) % DRACIN_PLAYBACK_SPEEDS.length];
      const videoEl = hostEl.querySelector('#dracin-html5-video');
      if (videoEl) videoEl.playbackRate = state.playbackSpeed;
      const valEl = hostEl.querySelector('.dracin-rail-speed-val');
      if (valEl) valEl.textContent = `${state.playbackSpeed}x`;
      onToast(`Kecepatan putar ${state.playbackSpeed}x`);
    });

    hostEl.querySelector('#dracin-rail-share-btn')?.addEventListener('click', async () => {
      const drama = getActiveDrama();
      if (!drama) return;
      const shareUrl = `${window.location.origin}${window.location.pathname}?tab=dracin&id=${encodeURIComponent(drama.id)}&ep=${state.currentEpisode}`;
      try {
        await navigator.clipboard?.writeText(shareUrl);
        onToast(`Link Ep ${state.currentEpisode} disalin!`);
      } catch {
        onToast(`Bagikan: ${drama.title} Ep ${state.currentEpisode}`);
      }
    });

    hostEl.querySelector('#dracin-autonext-check')?.addEventListener('change', (e) => {
      state.autoNext = Boolean(e.target.checked);
    });

    bindServerSwitchButtons(hostEl.querySelector('#dracin-server-row-inner'));

    bindEpisodePickerEvents(hostEl.querySelector('#dracin-side-ep-wrap'));
    bindAiInsightEvents(hostEl.querySelector('#dracin-ai-card-box'), getActiveDrama());
    bindCrossPlatformEvents(hostEl.querySelector('#dracin-cross-platform-box'), getActiveDrama());
    bindCommentsEvents(hostEl.querySelector('#dracin-comments-box'), getActiveDrama());

    const stageEl = hostEl.querySelector('#dracin-player-stage');
    const swipeTrackEl = hostEl.querySelector('#dracin-swipe-track');
    if (stageEl && swipeTrackEl) {
      const INTERACTIVE_SELECTOR =
        'button, a, input, select, textarea, .dracin-progress-track, .dracin-fs-drawer, .dracin-media-error';
      let dragSession = null;

      const clearSwipeResetTimer = () => {
        if (swipeResetTimer) {
          clearTimeout(swipeResetTimer);
          swipeResetTimer = null;
        }
      };

      const resetTrackInstant = () => {
        clearSwipeResetTimer();
        swipeAnimating = false;
        swipeTrackEl.style.transition = 'none';
        swipeTrackEl.style.transform = 'translate3d(0px, 0px, 0px)';
        stageEl.classList.remove('is-swiping');
      };

      const animateSnapBack = () => {
        clearSwipeResetTimer();
        swipeAnimating = true;
        swipeTrackEl.style.transition = 'transform 260ms cubic-bezier(0.22, 1, 0.36, 1)';
        swipeTrackEl.style.transform = 'translate3d(0px, 0px, 0px)';
        swipeResetTimer = setTimeout(() => {
          swipeAnimating = false;
          swipeTrackEl.style.transition = 'none';
          stageEl.classList.remove('is-swiping');
          swipeResetTimer = null;
        }, 270);
      };

      const animateCommitStep = (direction) => {
        clearSwipeResetTimer();
        const h = Math.max(240, stageEl.clientHeight || 640);
        const targetY = direction > 0 ? -h : h;
        swipeAnimating = true;
        stageEl.classList.add('is-swiping');
        swipeTrackEl.style.transition = 'transform 240ms cubic-bezier(0.22, 1, 0.36, 1)';
        swipeTrackEl.style.transform = `translate3d(0px, ${targetY}px, 0px)`;
        swipeResetTimer = setTimeout(() => {
          resetTrackInstant();
          handleEpisodeStep(direction);
        }, 245);
      };

      stageEl.addEventListener(
        'wheel',
        (e) => {
          if (state.fullscreenDrawerOpen || swipeAnimating) return;
          if (!state.isFullscreen) return;
          if (Math.abs(e.deltaY) < 4) return;
          e.preventDefault();
          const now = Date.now();
          if (now < wheelLockUntil) return;

          const drama = getActiveDrama();
          const slots = getAdjacentSwipeInfo(drama);
          const stageHeight = Math.max(240, stageEl.clientHeight || 640);
          wheelAccumY += -e.deltaY * 0.62;
          const offset = computeDracinVerticalDragOffset({
            rawDeltaY: wheelAccumY,
            stageHeight,
            hasPrev: slots.prev.available,
            hasNext: slots.next.available,
          });
          stageEl.classList.add('is-swiping');
          swipeTrackEl.style.transition = 'transform 90ms linear';
          swipeTrackEl.style.transform = `translate3d(0px, ${offset}px, 0px)`;

          if (wheelSnapTimer) clearTimeout(wheelSnapTimer);
          const wheelCommitPx = Math.max(115, Math.round(stageHeight * 0.22));
          if (offset <= -wheelCommitPx && slots.next.available) {
            wheelAccumY = 0;
            wheelLockUntil = now + 680;
            animateCommitStep(1);
            return;
          }
          if (offset >= wheelCommitPx && slots.prev.available) {
            wheelAccumY = 0;
            wheelLockUntil = now + 680;
            animateCommitStep(-1);
            return;
          }

          wheelSnapTimer = setTimeout(() => {
            wheelAccumY = 0;
            animateSnapBack();
            wheelSnapTimer = null;
          }, 190);
        },
        { passive: false }
      );

      stageEl.addEventListener(
        'touchstart',
        (e) => {
          if (state.fullscreenDrawerOpen || swipeAnimating) return;
          if (e.touches.length !== 1) return;
          if (e.target && typeof e.target.closest === 'function' && e.target.closest(INTERACTIVE_SELECTOR)) {
            dragSession = null;
            return;
          }
          const t = e.touches[0];
          const drama = getActiveDrama();
          const slots = getAdjacentSwipeInfo(drama);
          dragSession = {
            startX: t.clientX,
            startY: t.clientY,
            lastY: t.clientY,
            lastTime: performance.now(),
            velocity: 0,
            lockedAxis: null,
            currentOffset: 0,
            stageHeight: Math.max(240, stageEl.clientHeight || 640),
            hasPrev: slots.prev.available,
            hasNext: slots.next.available,
          };
          syncSwipePreviewSlides(drama);
        },
        { passive: true }
      );

      stageEl.addEventListener(
        'touchmove',
        (e) => {
          if (!dragSession || state.fullscreenDrawerOpen || swipeAnimating) return;
          const t = e.touches?.[0];
          if (!t) return;
          const dx = t.clientX - dragSession.startX;
          const dy = t.clientY - dragSession.startY;

          if (!dragSession.lockedAxis) {
            if (Math.abs(dy) < 8 && Math.abs(dx) < 8) return;
            if (Math.abs(dy) >= Math.abs(dx) * 1.15) {
              dragSession.lockedAxis = 'y';
            } else {
              dragSession.lockedAxis = 'x';
              return;
            }
          }
          if (dragSession.lockedAxis !== 'y') return;

          if (e.cancelable) e.preventDefault();

          const now = performance.now();
          const dt = Math.max(1, now - dragSession.lastTime);
          const instVel = (t.clientY - dragSession.lastY) / dt;
          dragSession.velocity = dragSession.velocity * 0.45 + instVel * 0.55;
          dragSession.lastY = t.clientY;
          dragSession.lastTime = now;

          const offset = computeDracinVerticalDragOffset({
            rawDeltaY: dy,
            stageHeight: dragSession.stageHeight,
            hasPrev: dragSession.hasPrev,
            hasNext: dragSession.hasNext,
          });
          dragSession.currentOffset = offset;

          stageEl.classList.add('is-swiping');
          swipeTrackEl.style.transition = 'none';
          swipeTrackEl.style.transform = `translate3d(0px, ${offset}px, 0px)`;
        },
        { passive: false }
      );

      const finishTouchDrag = (cancelled = false) => {
        if (!dragSession) return;
        const session = dragSession;
        dragSession = null;

        if (session.lockedAxis !== 'y') return;
        if (Math.abs(session.currentOffset) > 10) {
          suppressNextTapUntil = Date.now() + 280;
        }
        if (cancelled || Math.abs(session.currentOffset) < 4) {
          animateSnapBack();
          return;
        }

        const outcome = decideDracinVerticalSwipeOutcome({
          deltaY: session.currentOffset,
          velocityPxPerMs: session.velocity,
          stageHeight: session.stageHeight,
          hasPrev: session.hasPrev,
          hasNext: session.hasNext,
        });

        if (outcome.action === 'next' || outcome.action === 'prev') {
          animateCommitStep(outcome.direction);
        } else {
          animateSnapBack();
        }
      };

      stageEl.addEventListener('touchend', () => finishTouchDrag(false), { passive: true });
      stageEl.addEventListener('touchcancel', () => finishTouchDrag(true), { passive: true });
    }

    hostEl.querySelector('#dracin-clip-file-input')?.addEventListener('change', (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      state.clipFile = file;
      state.clipFileName = file.name;
      state.clipError = '';
      state.clipPreviewUrl = /^image\//i.test(file.type) ? URL.createObjectURL(file) : '';
      render();
    });

    hostEl.querySelector('#dracin-clip-clue-input')?.addEventListener('input', (e) => {
      state.clipClue = String(e.target.value || '');
    });

    hostEl.querySelector('#dracin-run-clip-btn')?.addEventListener('click', handleRunClipIdentification);

    hostEl.querySelector('#dracin-reset-clip-btn')?.addEventListener('click', () => {
      state.clipFile = null;
      state.clipFileName = '';
      state.clipPreviewUrl = '';
      state.clipClue = '';
      state.clipResult = null;
      state.clipError = '';
      render();
    });

    hostEl.querySelector('#dracin-clear-history-btn')?.addEventListener('click', () => {
      state.history = [];
      writeStorageJson(HISTORY_STORAGE_KEY, []);
      onToast('Riwayat menonton dibersihkan');
      render();
    });
  }

  function render() {
    if (!hostEl) return;
    const activeDrama = getActiveDrama();
    const contentHtml =
      state.view === 'player'
        ? renderPlayerView()
        : state.view === 'clip'
        ? renderClipIdentifierView()
        : state.view === 'history'
        ? renderHistoryView()
        : state.view === 'favorites'
        ? renderFavoritesView()
        : renderDiscoverView();

    hostEl.innerHTML = `
      <div class="dracin-app" data-dracin-view-active="${escapeHtml(state.view)}">
        <div class="dracin-topbar-tabs" role="tablist" aria-label="Menu Drama Pendek">
          <button type="button" role="tab" class="dracin-nav-tab ${state.view === 'discover' ? 'is-active' : ''}" data-dracin-view="discover" aria-selected="${state.view === 'discover'}">
            Jelajah (${state.catalog.length})
          </button>
          <button type="button" role="tab" class="dracin-nav-tab ${state.view === 'player' && state.fypMode ? 'is-active' : ''}" id="dracin-top-fyp-tab" aria-selected="${state.view === 'player' && state.fypMode}">
            🔥 FYP TikTok
          </button>
          <button type="button" role="tab" class="dracin-nav-tab ${state.view === 'player' && !state.fypMode ? 'is-active' : ''}" data-dracin-view="player" aria-selected="${state.view === 'player' && !state.fypMode}">
            ${activeDrama && state.activeDramaId ? `Pemutar · Ep ${state.currentEpisode}` : 'Pemutar'}
          </button>
          <button type="button" role="tab" class="dracin-nav-tab ${state.view === 'clip' ? 'is-active' : ''}" data-dracin-view="clip" aria-selected="${state.view === 'clip'}">
            Cari Klip AI
          </button>
          <button type="button" role="tab" class="dracin-nav-tab ${state.view === 'history' ? 'is-active' : ''}" data-dracin-view="history" aria-selected="${state.view === 'history'}">
            Riwayat (${state.history.length})
          </button>
          <button type="button" role="tab" class="dracin-nav-tab ${state.view === 'favorites' ? 'is-active' : ''}" data-dracin-view="favorites" aria-selected="${state.view === 'favorites'}">
            Favorit (${state.favorites.length})
          </button>
        </div>

        <div class="dracin-body">
          ${contentHtml}
        </div>
      </div>
    `;

    bindEvents();
  }

  return {
    mount(targetEl) {
      hostEl = targetEl;
      bindPosterFallbackListener(hostEl);
      bindGlobalListeners();
      // Instant 0ms render with 92+ verified native items!
      render();

      // Check deep-linking ?tab=dracin&id=...&ep=... immediately against warm catalog
      try {
        const params = new URLSearchParams(window.location.search);
        const deepId = params.get('id');
        const deepEp = Number(params.get('ep')) || 1;
        if (deepId && !state.activeDramaId && state.catalog.some((d) => d.id === deepId)) {
          openDrama(deepId, deepEp);
        }
      } catch {
        // Ignore malformed URL params
      }

      if (!hasInitialFetched) {
        hasInitialFetched = true;
        refreshLiveCatalog({ platformId: state.platformId, page: 1, silent: true }).then(() => {
          try {
            const params = new URLSearchParams(window.location.search);
            const deepId = params.get('id');
            const deepEp = Number(params.get('ep')) || 1;
            if (deepId && !state.activeDramaId) {
              openDrama(deepId, deepEp);
            }
          } catch {
            // Ignore malformed URL params
          }
        });
      } else if (state.view === 'player') {
        attachMediaToActiveStage();
      }
    },
    unmount() {
      cancelPendingScrollGuard();
      streamSessionToken += 1;
      destroyPreloadEngine();
      destroyActiveMediaEngine();
      clearDecryptedBlobCache();
      unbindGlobalListeners();
      document.documentElement.classList.remove('dracin-fs-lock');
      hostEl = null;
    },
  };
}
