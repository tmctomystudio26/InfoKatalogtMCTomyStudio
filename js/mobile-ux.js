/**
 * Shared Mobile-Native UX Controller for Manifestore & Manifestudio:
 * 1. Bottom Sheet Menu (with category grid, quick actions, theme & install)
 * 2. Fixed Bottom Navigation (mobile <= 768px, hidden cleanly on desktop)
 * 3. Swipe to Dismiss (smooth 1:1 touch drag + velocity flick for sheets/modals/drawers)
 * 4. Pull to Refresh (touch-only rubber-band indicator when scrolled to top)
 * 5. Skeleton Loading integration helpers
 */

import {
  MOBILE_UX_CONSTANTS,
  buildExpandableNavConfig,
  buildMenuSheetSections,
  buildProductSkeletonMarkup,
  buildStudioSkeletonMarkup,
  computePullToRefreshState,
  computeSwipeDismissState,
  resolveBottomNavActiveKey,
} from './mobile-ux-logic.js?v=155';

export { buildProductSkeletonMarkup, buildStudioSkeletonMarkup };

/**
 * Reusable zero-shift button loading state helper.
 * Preserves rendered width so buttons never jump horizontally when toggled.
 */
export function setButtonLoading(btn, isLoading, loadingLabel = '') {
  if (!btn) return;
  if (isLoading) {
    if (!btn.dataset.mxOrigHtml) {
      btn.dataset.mxOrigHtml = btn.innerHTML;
    }
    if (!btn.dataset.mxOrigMinW) {
      const rect = btn.getBoundingClientRect?.();
      if (rect && rect.width > 0) {
        btn.dataset.mxOrigMinW = btn.style.minWidth || '';
        btn.style.minWidth = `${Math.ceil(rect.width)}px`;
      }
    }
    btn.classList.add('is-loading');
    btn.setAttribute('aria-busy', 'true');
    btn.disabled = true;
    const textHtml = loadingLabel ? `<span>${escapeHtml(loadingLabel)}</span>` : '';
    btn.innerHTML = `<span class="mx-btn-spinner" aria-hidden="true"></span>${textHtml}`;
    return;
  }

  btn.classList.remove('is-loading');
  btn.removeAttribute('aria-busy');
  btn.disabled = false;
  if (btn.dataset.mxOrigHtml) {
    btn.innerHTML = btn.dataset.mxOrigHtml;
    delete btn.dataset.mxOrigHtml;
  }
  if ('mxOrigMinW' in btn.dataset) {
    btn.style.minWidth = btn.dataset.mxOrigMinW || '';
    delete btn.dataset.mxOrigMinW;
  }
}

const ICONS = Object.freeze({
  plus: `<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 5v14"/><path d="M5 12h14"/></svg>`,
  grid: `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect width="7" height="7" x="3" y="3" rx="1.5"/><rect width="7" height="7" x="14" y="3" rx="1.5"/><rect width="7" height="7" x="14" y="14" rx="1.5"/><rect width="7" height="7" x="3" y="14" rx="1.5"/></svg>`,
  home: `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 21v-8a1 1 0 0 0-1-1h-4a1 1 0 0 0-1 1v8"/><path d="M3 10a2 2 0 0 1 .709-1.528l7-5.999a2 2 0 0 1 2.582 0l7 5.999A2 2 0 0 1 21 10v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>`,
  search: `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/></svg>`,
  cart: `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="8" cy="21" r="1"/><circle cx="19" cy="21" r="1"/><path d="M2.05 2.05h2l2.66 12.42a2 2 0 0 0 2 1.58h9.78a2 2 0 0 0 1.95-1.57l1.65-7.43H5.12"/></svg>`,
  menu: `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="4" x2="20" y1="6" y2="6"/><line x1="4" x2="20" y1="12" y2="12"/><line x1="4" x2="20" y1="18" y2="18"/></svg>`,
  sparkles: `<svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9.937 15.5A2 2 0 0 0 8.5 14.063l-6.135-1.582a.5.5 0 0 1 0-.962L8.5 9.936A2 2 0 0 0 9.937 8.5l1.582-6.135a.5.5 0 0 1 .963 0L14.063 8.5A2 2 0 0 0 15.5 9.937l6.135 1.581a.5.5 0 0 1 0 .964L15.5 14.063a2 2 0 0 0-1.437 1.437l-1.582 6.135a.5.5 0 0 1-.963 0z"/></svg>`,
  help: `<svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3"/><path d="M12 17h.01"/></svg>`,
  sun: `<svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2"/><path d="M12 20v2"/><path d="m4.93 4.93 1.41 1.41"/><path d="m17.66 17.66 1.41 1.41"/><path d="M2 12h2"/><path d="M20 12h2"/><path d="m6.34 17.66-1.41 1.41"/><path d="m19.07 4.93-1.41 1.41"/></svg>`,
  moon: `<svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/></svg>`,
  download: `<svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" x2="12" y1="15" y2="3"/></svg>`,
  shield: `<svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z"/></svg>`,
  chat: `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7.9 20A9 9 0 1 0 4 16.1L2 22Z"/></svg>`,
  external: `<svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 3h6v6"/><path d="M10 14 21 3"/><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/></svg>`,
  lock: `<svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect width="18" height="11" x="3" y="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>`,
  chevron: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 18 6-6-6-6"/></svg>`,
  close: `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>`,
  refresh: `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/></svg>`,
  layers: `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m12.83 2.18a2 2 0 0 0-1.66 0L2.6 6.08a1 1 0 0 0 0 1.83l8.58 3.91a2 2 0 0 0 1.66 0l8.58-3.9a1 1 0 0 0 0-1.83Z"/><path d="m22 17.65-9.17 4.16a2 2 0 0 1-1.66 0L2 17.65"/><path d="m22 12.65-9.17 4.16a2 2 0 0 1-1.66 0L2 12.65"/></svg>`,
});

function escapeHtml(str = '') {
  return String(str ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function prefersReducedMotion() {
  try {
    return window.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true;
  } catch {
    return false;
  }
}

function hasAnyOpenOverlay() {
  const selectors = [
    '#product-modal-overlay:not([hidden])',
    '#cart-drawer-root:not([hidden])',
    '#studio-switcher-sheet-root:not([hidden])',
    '#store-access-modal-root:not([hidden])',
    '#mx-menu-sheet-root:not([hidden])',
    '.fcs-drawer:not([hidden])',
  ];
  return selectors.some((sel) => Boolean(document.querySelector(sel)));
}

/**
 * Attach smooth downward swipe-to-dismiss gesture to any bottom sheet, modal, or drawer.
 */
export function attachSwipeToDismiss({
  sheetEl,
  backdropEl = null,
  dragHandleEl = null,
  scrollEl = null,
  onDismiss,
  thresholdPx = MOBILE_UX_CONSTANTS.swipeDismissDistancePx,
  mobileOnly = true,
} = {}) {
  if (!sheetEl || typeof onDismiss !== 'function') return () => {};

  let dragging = false;
  let startedOnHandle = false;
  let startY = 0;
  let startX = 0;
  let lastY = 0;
  let lastTime = 0;
  let velocityY = 0;
  let lockedAxis = '';
  let dismissed = false;

  const canStart = (target) => {
    if (dismissed) return false;
    if (mobileOnly && window.innerWidth > MOBILE_UX_CONSTANTS.mobileBreakpointPx) return false;
    if (target?.closest?.('input, textarea, select, [data-no-swipe]')) return false;
    startedOnHandle = Boolean(dragHandleEl && dragHandleEl.contains(target));
    if (startedOnHandle) return true;
    const scroller = scrollEl || sheetEl.querySelector('.modal-body, .drawer-body, .studio-picker-list, .mx-sheet-body, .variant-grid');
    if (scroller && scroller.contains(target) && scroller.scrollTop > 2) return false;
    return true;
  };

  const resetStyles = (animate = true) => {
    if (animate && !prefersReducedMotion()) {
      sheetEl.style.transition = 'transform 220ms cubic-bezier(0.22, 1, 0.36, 1)';
      if (backdropEl) backdropEl.style.transition = 'opacity 220ms ease';
    } else {
      sheetEl.style.transition = 'none';
      if (backdropEl) backdropEl.style.transition = 'none';
    }
    sheetEl.style.transform = '';
    if (backdropEl) backdropEl.style.opacity = '';
    sheetEl.classList.remove('is-swiping');
    if (animate) {
      setTimeout(() => {
        sheetEl.style.transition = '';
        if (backdropEl) backdropEl.style.transition = '';
      }, 240);
    }
  };

  const onTouchStart = (e) => {
    if (e.touches.length !== 1) return;
    if (!canStart(e.target)) return;
    const t = e.touches[0];
    dragging = true;
    lockedAxis = '';
    startY = t.clientY;
    startX = t.clientX;
    lastY = t.clientY;
    lastTime = performance.now();
    velocityY = 0;
  };

  const onTouchMove = (e) => {
    if (!dragging || e.touches.length !== 1) return;
    const t = e.touches[0];
    const deltaY = t.clientY - startY;
    const deltaX = t.clientX - startX;

    if (!lockedAxis) {
      if (Math.abs(deltaX) > 10 && Math.abs(deltaX) > Math.abs(deltaY) * 1.15) {
        dragging = false;
        return;
      }
      if (Math.abs(deltaY) > 6) {
        if (deltaY < 0 && !startedOnHandle) {
          dragging = false;
          return;
        }
        lockedAxis = 'y';
        sheetEl.classList.add('is-swiping');
        sheetEl.style.transition = 'none';
        if (backdropEl) backdropEl.style.transition = 'none';
      } else {
        return;
      }
    }

    if (deltaY > 0 && e.cancelable) {
      e.preventDefault();
    }

    const now = performance.now();
    const dt = Math.max(1, now - lastTime);
    velocityY = (t.clientY - lastY) / dt;
    lastY = t.clientY;
    lastTime = now;

    const physics = computeSwipeDismissState({ deltaY, velocityY, thresholdPx });
    sheetEl.style.transform = `translate3d(0, ${physics.offsetY}px, 0)`;
    if (backdropEl) {
      backdropEl.style.opacity = String(physics.backdropOpacity);
    }
  };

  const finishDrag = () => {
    if (!dragging) return;
    dragging = false;
    if (lockedAxis !== 'y') return;
    const deltaY = lastY - startY;
    const physics = computeSwipeDismissState({ deltaY, velocityY, thresholdPx });
    if (physics.shouldDismiss) {
      dismissed = true;
      if (prefersReducedMotion()) {
        onDismiss();
        return;
      }
      sheetEl.classList.remove('is-swiping');
      sheetEl.style.transition = 'transform 190ms cubic-bezier(0.32, 0, 0.67, 0)';
      sheetEl.style.transform = 'translate3d(0, 105%, 0)';
      if (backdropEl) {
        backdropEl.style.transition = 'opacity 190ms ease';
        backdropEl.style.opacity = '0';
      }
      setTimeout(() => {
        onDismiss();
      }, 190);
      return;
    }
    resetStyles(true);
  };

  sheetEl.addEventListener('touchstart', onTouchStart, { passive: true });
  sheetEl.addEventListener('touchmove', onTouchMove, { passive: false });
  sheetEl.addEventListener('touchend', finishDrag, { passive: true });
  sheetEl.addEventListener('touchcancel', () => {
    dragging = false;
    resetStyles(true);
  }, { passive: true });

  return () => {
    sheetEl.removeEventListener('touchstart', onTouchStart);
    sheetEl.removeEventListener('touchmove', onTouchMove);
    sheetEl.removeEventListener('touchend', finishDrag);
  };
}

/**
 * Touch-only Pull to Refresh controller (safe for desktop mouse/trackpad & carousels).
 */
export function initPullToRefresh({
  onRefresh,
  isDisabled = () => false,
} = {}) {
  if (typeof onRefresh !== 'function' || typeof document === 'undefined') {
    return { trigger: () => Promise.resolve(), destroy: () => {} };
  }

  let indicator = document.getElementById('mx-ptr-indicator');
  if (!indicator) {
    indicator = document.createElement('div');
    indicator.id = 'mx-ptr-indicator';
    indicator.className = 'mx-ptr-indicator';
    indicator.setAttribute('role', 'status');
    indicator.setAttribute('aria-live', 'polite');
    indicator.hidden = true;
    indicator.innerHTML = `
      <span class="mx-ptr-spinner" aria-hidden="true">${ICONS.refresh}</span>
      <span class="mx-ptr-label">Tarik untuk memuat ulang</span>
    `;
    document.body.prepend(indicator);
  }

  const labelEl = indicator.querySelector('.mx-ptr-label');
  const spinnerEl = indicator.querySelector('.mx-ptr-spinner');

  let pulling = false;
  let refreshing = false;
  let startY = 0;
  let startX = 0;
  let lastPullY = 0;
  let locked = false;

  const updateUi = (state) => {
    if (state.phase === 'idle') {
      indicator.classList.remove('is-visible', 'is-ready', 'is-refreshing');
      indicator.style.transform = 'translate3d(-50%, -120%, 0)';
      indicator.style.opacity = '0';
      if (spinnerEl) spinnerEl.style.transform = '';
      setTimeout(() => {
        if (!pulling && !refreshing) indicator.hidden = true;
      }, 220);
      return;
    }

    indicator.hidden = false;
    indicator.classList.add('is-visible');
    indicator.classList.toggle('is-ready', state.phase === 'ready');
    indicator.classList.toggle('is-refreshing', state.phase === 'refreshing');

    const y = Math.max(0, state.distancePx - 46);
    indicator.style.transform = `translate3d(-50%, ${y}px, 0)`;
    indicator.style.opacity = String(Math.min(1, 0.25 + state.progress * 0.75));

    if (spinnerEl && state.phase !== 'refreshing') {
      spinnerEl.style.transform = `rotate(${Math.round(state.progress * 180)}deg)`;
    } else if (spinnerEl) {
      spinnerEl.style.transform = '';
    }

    if (labelEl) {
      labelEl.textContent =
        state.phase === 'refreshing'
          ? 'Memperbarui...'
          : state.phase === 'ready'
          ? 'Lepas untuk memperbarui'
          : 'Tarik untuk memuat ulang';
    }
  };

  const runRefresh = async () => {
    if (refreshing) return;
    refreshing = true;
    indicator.style.transition = 'transform 200ms cubic-bezier(0.22, 1, 0.36, 1), opacity 180ms ease';
    updateUi(computePullToRefreshState({ isRefreshing: true }));
    try {
      await onRefresh();
    } finally {
      refreshing = false;
      updateUi(computePullToRefreshState({ pullY: 0 }));
    }
  };

  const onTouchStart = (e) => {
    if (refreshing || e.touches.length !== 1) return;
    if (window.scrollY > 2 || isDisabled() || hasAnyOpenOverlay()) return;
    const t = e.target;
    if (t?.closest?.('input, textarea, select, .banner-carousel, .category-tabs, .tm-table-scroll, [data-no-ptr]')) {
      return;
    }
    pulling = true;
    locked = false;
    startY = e.touches[0].clientY;
    startX = e.touches[0].clientX;
    lastPullY = 0;
  };

  const onTouchMove = (e) => {
    if (!pulling || refreshing || e.touches.length !== 1) return;
    const dy = e.touches[0].clientY - startY;
    const dx = e.touches[0].clientX - startX;

    if (!locked) {
      if (Math.abs(dx) > 10 && Math.abs(dx) > Math.abs(dy)) {
        pulling = false;
        return;
      }
      if (dy > 8 && window.scrollY <= 2) {
        locked = true;
        indicator.style.transition = 'none';
      } else if (dy < -6) {
        pulling = false;
        return;
      } else {
        return;
      }
    }

    if (dy <= 0) {
      lastPullY = 0;
      updateUi(computePullToRefreshState({ pullY: 0 }));
      return;
    }

    if (e.cancelable) e.preventDefault();
    lastPullY = dy;
    updateUi(computePullToRefreshState({ pullY: dy }));
  };

  const onTouchEnd = () => {
    if (!pulling) return;
    pulling = false;
    if (!locked) return;
    indicator.style.transition = 'transform 220ms cubic-bezier(0.22, 1, 0.36, 1), opacity 200ms ease';
    const state = computePullToRefreshState({ pullY: lastPullY });
    lastPullY = 0;
    if (state.shouldRefresh) {
      runRefresh();
    } else {
      updateUi(computePullToRefreshState({ pullY: 0 }));
    }
  };

  window.addEventListener('touchstart', onTouchStart, { passive: true });
  window.addEventListener('touchmove', onTouchMove, { passive: false });
  window.addEventListener('touchend', onTouchEnd, { passive: true });
  window.addEventListener('touchcancel', onTouchEnd, { passive: true });

  return {
    trigger: runRefresh,
    destroy() {
      window.removeEventListener('touchstart', onTouchStart);
      window.removeEventListener('touchmove', onTouchMove);
      window.removeEventListener('touchend', onTouchEnd);
      window.removeEventListener('touchcancel', onTouchEnd);
    },
  };
}

/**
 * Reusable Bottom Sheet Menu + Mobile Bottom Navigation controller.
 */
export function initMobileNavigationShell({
  siteMode = 'store', // 'store' | 'utilities'
  getState = () => ({}),
  onAction = () => {},
} = {}) {
  const isUtilities = siteMode === 'utilities';
  document.body.classList.add('has-mobile-bottom-nav');
  if (isUtilities) {
    document.body.classList.add('is-utilities-site');
  }

  // 1) Mount Menu Bottom Sheet root
  let sheetRoot = document.getElementById('mx-menu-sheet-root');
  if (!sheetRoot) {
    sheetRoot = document.createElement('div');
    sheetRoot.id = 'mx-menu-sheet-root';
    sheetRoot.className = 'mx-sheet-overlay';
    sheetRoot.hidden = true;
    document.body.appendChild(sheetRoot);
  }

  // 2) Mount click-outside backdrop for expandable sub-menu pill
  let expandBackdrop = document.getElementById('mx-expand-backdrop');
  if (!expandBackdrop) {
    expandBackdrop = document.createElement('div');
    expandBackdrop.id = 'mx-expand-backdrop';
    expandBackdrop.className = 'mx-expand-backdrop';
    expandBackdrop.hidden = true;
    document.body.appendChild(expandBackdrop);
  }

  // 3) Mount Floating Expandable Pill Bottom Navigation
  let navEl = document.getElementById('mx-bottom-nav');
  if (!navEl) {
    navEl = document.createElement('nav');
    navEl.id = 'mx-bottom-nav';
    navEl.className = 'mx-bottom-nav mx-pill-dock';
    navEl.setAttribute(
      'aria-label',
      isUtilities ? 'Navigasi bawah Manifestudio' : 'Navigasi bawah Manifestore'
    );
    document.body.appendChild(navEl);
  }

  let isMenuOpen = false;
  let isExpandOpen = false;
  let detachSheetSwipe = null;

  const initState = getState() || {};
  const initNavCfg = buildExpandableNavConfig({
    siteMode,
    utilitiesHref: initState.utilitiesHref || 'https://manifestudio.my.id/',
    isDark: initState.isDark !== false,
  });

  const renderExpandItems = () => {
    const st = getState() || {};
    const cfg = buildExpandableNavConfig({
      siteMode,
      utilitiesHref: st.utilitiesHref || 'https://manifestudio.my.id/',
      isDark: st.isDark !== false,
    });
    return cfg.expandItems
      .map((item) => {
        const iconSvg = ICONS[item.icon] || ICONS.grid;
        if (item.href) {
          return `
            <a
              href="${escapeHtml(item.href)}"
              class="mx-expand-item"
              data-mx-expand-action="${escapeHtml(item.action)}"
            >
              <span class="mx-expand-icon">${iconSvg}</span>
              <span class="mx-expand-label">${escapeHtml(item.label)}</span>
            </a>`;
        }
        return `
          <button
            type="button"
            class="mx-expand-item"
            data-mx-expand-action="${escapeHtml(item.action)}"
          >
            <span class="mx-expand-icon">${iconSvg}</span>
            <span class="mx-expand-label">${escapeHtml(item.label)}</span>
          </button>`;
      })
      .join('');
  };

  navEl.innerHTML = `
    <div
      id="mx-expand-pill"
      class="mx-expand-pill"
      role="group"
      aria-label="Aksi cepat"
      aria-hidden="true"
    >
      ${renderExpandItems()}
    </div>
    <div class="mx-pill-bar">
      ${(() => {
        const renderDockBtn = (item) => {
          const iconSvg = ICONS[item.icon] || ICONS.grid;
          return `
            <button
              type="button"
              class="mx-bnav-btn"
              data-bnav-key="${escapeHtml(item.key)}"
              aria-label="${escapeHtml(item.label)}"
              title="${escapeHtml(item.label)}"
            >
              <span class="mx-bnav-icon-wrap">
                ${iconSvg}
                ${item.hasBadge ? `<span class="mx-bnav-badge" data-bnav-cart-badge hidden>0</span>` : ''}
              </span>
              <span class="mx-bnav-exp-label">${escapeHtml(item.label)}</span>
            </button>`;
        };
        const centerIdx = initNavCfg.dockItems.findIndex((it) => it.isCenter);
        const leftItems = centerIdx >= 0 ? initNavCfg.dockItems.slice(0, centerIdx) : initNavCfg.dockItems;
        const centerItem = centerIdx >= 0 ? initNavCfg.dockItems[centerIdx] : null;
        const rightItems = centerIdx >= 0 ? initNavCfg.dockItems.slice(centerIdx + 1) : [];
        const centerHtml = centerItem
          ? `
              <button
                type="button"
                class="mx-bnav-center-btn"
                data-bnav-key="expand"
                aria-label="${escapeHtml(centerItem.label)}"
                aria-expanded="false"
                aria-controls="mx-expand-pill"
                title="${escapeHtml(centerItem.label)}"
              >
                <span class="mx-bnav-plus-icon">${ICONS[centerItem.icon] || ICONS.plus}</span>
              </button>`
          : '';
        return `
          <div class="mx-pill-side is-left">${leftItems.map(renderDockBtn).join('')}</div>
          ${centerHtml}
          <div class="mx-pill-side is-right">${rightItems.map(renderDockBtn).join('')}</div>
        `;
      })()}
    </div>
  `;

  const expandPillEl = navEl.querySelector('#mx-expand-pill');
  const centerBtnEl = navEl.querySelector('.mx-bnav-center-btn');

  const closeExpandMenu = () => {
    if (!isExpandOpen) return;
    isExpandOpen = false;
    navEl.classList.remove('is-expanded');
    document.body.classList.remove('is-expand-nav-open');
    expandPillEl?.setAttribute('aria-hidden', 'true');
    centerBtnEl?.setAttribute('aria-expanded', 'false');
    centerBtnEl?.setAttribute('aria-label', isUtilities ? 'Buka menu cepat' : 'Buka aksi cepat');
    expandBackdrop.hidden = true;
  };

  const bindExpandItemListeners = () => {
    expandPillEl?.querySelectorAll('[data-mx-expand-action]').forEach((el) => {
      el.addEventListener('click', (e) => {
        const actionId = el.getAttribute('data-mx-expand-action') || '';
        const isLink = el.tagName === 'A';
        if (!isLink) e.preventDefault();
        closeExpandMenu();
        if (actionId === 'open-categories') {
          openMenuSheet({ focusCategories: true });
          return;
        }
        onAction(actionId, { event: e, isLink });
      });
    });
  };
  bindExpandItemListeners();

  const toggleExpandMenu = () => {
    if (isExpandOpen) {
      closeExpandMenu();
      return;
    }
    closeMenuSheet();
    if (expandPillEl) {
      expandPillEl.innerHTML = renderExpandItems();
      bindExpandItemListeners();
    }
    isExpandOpen = true;
    navEl.classList.add('is-expanded');
    document.body.classList.add('is-expand-nav-open');
    expandPillEl?.setAttribute('aria-hidden', 'false');
    centerBtnEl?.setAttribute('aria-expanded', 'true');
    centerBtnEl?.setAttribute('aria-label', 'Tutup aksi cepat');
    expandBackdrop.hidden = false;
  };

  expandBackdrop.addEventListener('click', closeExpandMenu);

  const sync = () => {
    const st = getState() || {};
    const activeKey = resolveBottomNavActiveKey({
      siteMode,
      viewMode: st.viewMode || 'home',
      isMenuOpen,
      isCartOpen: Boolean(st.isCartOpen),
      isPickerOpen: Boolean(st.isPickerOpen),
      isSearchFocused: Boolean(st.isSearchFocused),
      isCsOpen: Boolean(st.isCsOpen),
    });
    navEl.querySelectorAll('.mx-bnav-btn').forEach((btn) => {
      const k = btn.getAttribute('data-bnav-key');
      const isActive = k === activeKey;
      btn.classList.toggle('is-active', isActive);
      btn.setAttribute('aria-current', isActive ? 'page' : 'false');
    });
    const badge = navEl.querySelector('[data-bnav-cart-badge]');
    if (badge) {
      const count = Math.max(0, Number(st.cartCount) || 0);
      badge.textContent = count > 99 ? '99+' : String(count);
      badge.hidden = count === 0;
    }
  };

  let menuCloseTimer = null;

  const closeMenuSheet = () => {
    if (!isMenuOpen) return;
    isMenuOpen = false;
    detachSheetSwipe?.();
    detachSheetSwipe = null;
    sheetRoot.classList.remove('is-open');
    sheetRoot.classList.add('is-closing');
    document.body.classList.remove('mx-sheet-scroll-lock');
    if (menuCloseTimer) clearTimeout(menuCloseTimer);
    menuCloseTimer = setTimeout(() => {
      if (!isMenuOpen) {
        sheetRoot.classList.remove('is-closing');
        sheetRoot.hidden = true;
        sheetRoot.innerHTML = '';
      }
      menuCloseTimer = null;
    }, prefersReducedMotion() ? 0 : 340);
    sync();
  };

  const openMenuSheet = ({ focusCategories = false } = {}) => {
    const st = getState() || {};
    if (menuCloseTimer) {
      clearTimeout(menuCloseTimer);
      menuCloseTimer = null;
    }
    isMenuOpen = true;
    detachSheetSwipe?.();
    detachSheetSwipe = null;

    const sections = buildMenuSheetSections({
      siteMode,
      categories: st.categories || [],
      activeCategory: st.activeCategory || 'all',
      utilitiesHref: st.utilitiesHref || 'https://manifestudio.my.id/',
      isDark: st.isDark !== false,
      canInstall: st.canInstall !== false,
      cartCount: Number(st.cartCount) || 0,
    });

    const bodyHtml = sections
      .map((sec) => {
        if (sec.type === 'chips') {
          return `
            <div class="mx-sheet-section" data-mx-cat-section>
              <div class="mx-sheet-section-title">${escapeHtml(sec.title)}</div>
              <div class="mx-sheet-chips">
                ${sec.items
                  .map(
                    (c) => `
                  <button
                    type="button"
                    class="mx-sheet-chip ${c.active ? 'is-active' : ''}"
                    data-mx-action="${escapeHtml(c.id)}"
                    aria-pressed="${c.active ? 'true' : 'false'}"
                  >${escapeHtml(c.label)}</button>`
                  )
                  .join('')}
              </div>
            </div>`;
        }

        return `
          <div class="mx-sheet-section">
            <div class="mx-sheet-section-title">${escapeHtml(sec.title)}</div>
            <div class="mx-sheet-list">
              ${sec.items
                .map((it) => {
                  const iconSvg = ICONS[it.icon] || ICONS.chevron;
                  const rightSlot = it.badge
                    ? `<span class="mx-sheet-count">${escapeHtml(it.badge)}</span>`
                    : ICONS.chevron;
                  if (it.href) {
                    return `
                      <a
                        href="${escapeHtml(it.href)}"
                        class="mx-sheet-row"
                        data-mx-action="${escapeHtml(it.id)}"
                      >
                        <span class="mx-sheet-row-icon">${iconSvg}</span>
                        <span class="mx-sheet-row-copy">
                          <span class="mx-sheet-row-label">${escapeHtml(it.label)}</span>
                          ${it.desc ? `<span class="mx-sheet-row-desc">${escapeHtml(it.desc)}</span>` : ''}
                        </span>
                        <span class="mx-sheet-row-end">${rightSlot}</span>
                      </a>`;
                  }
                  return `
                    <button
                      type="button"
                      class="mx-sheet-row"
                      data-mx-action="${escapeHtml(it.id)}"
                    >
                      <span class="mx-sheet-row-icon">${iconSvg}</span>
                      <span class="mx-sheet-row-copy">
                        <span class="mx-sheet-row-label">${escapeHtml(it.label)}</span>
                        ${it.desc ? `<span class="mx-sheet-row-desc">${escapeHtml(it.desc)}</span>` : ''}
                      </span>
                      <span class="mx-sheet-row-end">${rightSlot}</span>
                    </button>`;
                })
                .join('')}
            </div>
          </div>`;
      })
      .join('');

    sheetRoot.classList.remove('is-closing', 'is-open');
    sheetRoot.hidden = false;
    document.body.classList.add('mx-sheet-scroll-lock');
    sheetRoot.innerHTML = `
      <div class="mx-sheet-backdrop" id="mx-menu-backdrop"></div>
      <div
        id="mx-menu-sheet"
        class="mx-sheet"
        role="dialog"
        aria-modal="true"
        aria-labelledby="mx-menu-sheet-title"
      >
        <div class="mx-sheet-handle-zone" id="mx-menu-handle">
          <div class="mx-sheet-handle" aria-hidden="true"></div>
        </div>
        <div class="mx-sheet-head">
          <div>
            <h2 id="mx-menu-sheet-title" class="mx-sheet-title">
              ${escapeHtml(focusCategories ? 'Pilih Kategori' : isUtilities ? 'Menu Manifestudio' : 'Menu Manifestore')}
            </h2>
            <p class="mx-sheet-subtitle">Geser ke bawah untuk menutup menu</p>
          </div>
          <button type="button" class="icon-close-btn" id="mx-menu-close-btn" aria-label="Tutup menu">
            ${ICONS.close}
          </button>
        </div>
        <div class="mx-sheet-body" id="mx-menu-body">
          ${bodyHtml}
        </div>
      </div>
    `;

    const backdrop = sheetRoot.querySelector('#mx-menu-backdrop');
    const sheetEl = sheetRoot.querySelector('#mx-menu-sheet');
    const handleEl = sheetRoot.querySelector('#mx-menu-handle');
    const bodyEl = sheetRoot.querySelector('#mx-menu-body');

    // Force initial off-screen transform paint before animating in (double rAF eliminates snap!)
    if (sheetEl) void sheetEl.offsetWidth;
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        if (isMenuOpen) sheetRoot.classList.add('is-open');
      });
    });

    backdrop?.addEventListener('click', closeMenuSheet);
    sheetRoot.querySelector('#mx-menu-close-btn')?.addEventListener('click', closeMenuSheet);

    sheetRoot.querySelectorAll('[data-mx-action]').forEach((el) => {
      el.addEventListener('click', (e) => {
        const actionId = el.getAttribute('data-mx-action') || '';
        const isLink = el.tagName === 'A';
        if (!isLink) {
          e.preventDefault();
        }
        closeMenuSheet();
        onAction(actionId, { event: e, isLink });
      });
    });

    detachSheetSwipe = attachSwipeToDismiss({
      sheetEl,
      backdropEl: backdrop,
      dragHandleEl: handleEl,
      scrollEl: bodyEl,
      onDismiss: closeMenuSheet,
    });

    if (focusCategories) {
      sheetRoot.querySelector('[data-mx-cat-section]')?.scrollIntoView({ block: 'start' });
    }

    sync();
  };

  centerBtnEl?.addEventListener('click', toggleExpandMenu);

  navEl.querySelectorAll('.mx-bnav-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const key = btn.getAttribute('data-bnav-key');
      closeExpandMenu();
      if (key === 'menu') {
        if (isMenuOpen) closeMenuSheet();
        else openMenuSheet({ focusCategories: false });
        return;
      }
      if (key === 'categories') {
        openMenuSheet({ focusCategories: true });
        return;
      }
      closeMenuSheet();
      onAction(`bnav:${key}`);
    });
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (isExpandOpen) closeExpandMenu();
      if (isMenuOpen) closeMenuSheet();
    }
  });

  sync();

  return {
    openMenuSheet,
    closeMenuSheet,
    closeExpandMenu,
    isMenuOpen: () => isMenuOpen,
    isExpandOpen: () => isExpandOpen,
    sync,
  };
}
