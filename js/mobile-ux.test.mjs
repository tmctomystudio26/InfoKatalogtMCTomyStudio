import test from 'node:test';
import assert from 'node:assert/strict';

import {
  MOBILE_UX_CONSTANTS,
  buildExpandableNavConfig,
  buildMenuSheetSections,
  buildProductSkeletonMarkup,
  buildStudioSkeletonMarkup,
  computePullToRefreshState,
  computeSwipeDismissState,
  resolveBottomNavActiveKey,
  shouldShowBottomNavOnViewport,
} from './mobile-ux-logic.js';

test('shouldShowBottomNavOnViewport shows bottom nav on mobile/tablet and hides on desktop', () => {
  assert.equal(shouldShowBottomNavOnViewport(360), true);
  assert.equal(shouldShowBottomNavOnViewport(390), true);
  assert.equal(shouldShowBottomNavOnViewport(768), true);
  assert.equal(shouldShowBottomNavOnViewport(769), false);
  assert.equal(shouldShowBottomNavOnViewport(1440), false);
  assert.equal(shouldShowBottomNavOnViewport(0), false);
});

test('computeSwipeDismissState handles upward resistance, slow drag cancel, distance dismiss, and flick dismiss', () => {
  const up = computeSwipeDismissState({ deltaY: -120, velocityY: -0.4 });
  assert.equal(up.shouldDismiss, false);
  assert.ok(up.offsetY < 0 && up.offsetY >= -24);
  assert.equal(up.backdropOpacity, 1);

  const shortDrag = computeSwipeDismissState({ deltaY: 42, velocityY: 0.1 });
  assert.equal(shortDrag.shouldDismiss, false);
  assert.equal(shortDrag.offsetY, 42);
  assert.ok(shortDrag.backdropOpacity < 1 && shortDrag.backdropOpacity > 0.5);

  const farDrag = computeSwipeDismissState({
    deltaY: MOBILE_UX_CONSTANTS.swipeDismissDistancePx + 10,
    velocityY: 0.05,
  });
  assert.equal(farDrag.shouldDismiss, true);

  const fastFlick = computeSwipeDismissState({
    deltaY: 48,
    velocityY: MOBILE_UX_CONSTANTS.swipeDismissVelocityPxMs + 0.2,
  });
  assert.equal(fastFlick.shouldDismiss, true);
});

test('computePullToRefreshState applies rubber-band damping and transitions idle -> pulling -> ready -> refreshing', () => {
  assert.equal(computePullToRefreshState({ pullY: 0 }).phase, 'idle');
  assert.equal(computePullToRefreshState({ pullY: -10 }).phase, 'idle');

  const pulling = computePullToRefreshState({ pullY: 40 });
  assert.equal(pulling.phase, 'pulling');
  assert.equal(pulling.shouldRefresh, false);
  assert.ok(pulling.distancePx > 0 && pulling.distancePx < MOBILE_UX_CONSTANTS.pullTriggerThresholdPx);

  const ready = computePullToRefreshState({ pullY: 260 });
  assert.equal(ready.phase, 'ready');
  assert.equal(ready.shouldRefresh, true);
  assert.ok(ready.distancePx <= MOBILE_UX_CONSTANTS.pullMaxVisualPx);

  const refreshing = computePullToRefreshState({ pullY: 0, isRefreshing: true });
  assert.equal(refreshing.phase, 'refreshing');
  assert.equal(refreshing.shouldRefresh, false);
  assert.equal(refreshing.progress, 1);
});

test('resolveBottomNavActiveKey resolves active tab accurately for Manifestore & Manifestudio', () => {
  assert.equal(resolveBottomNavActiveKey({ siteMode: 'store' }), 'catalog');
  assert.equal(resolveBottomNavActiveKey({ siteMode: 'store', isCartOpen: true }), 'cart');
  assert.equal(resolveBottomNavActiveKey({ siteMode: 'store', isSearchFocused: true }), 'search');
  assert.equal(resolveBottomNavActiveKey({ siteMode: 'store', isMenuOpen: true, isCartOpen: true }), 'menu');

  assert.equal(resolveBottomNavActiveKey({ siteMode: 'utilities', viewMode: 'home' }), 'home');
  assert.equal(resolveBottomNavActiveKey({ siteMode: 'utilities', viewMode: 'tool' }), 'features');
  assert.equal(resolveBottomNavActiveKey({ siteMode: 'utilities', isPickerOpen: true }), 'search');
  assert.equal(resolveBottomNavActiveKey({ siteMode: 'utilities', isCsOpen: true }), 'ask');
  assert.equal(resolveBottomNavActiveKey({ siteMode: 'utilities', isMenuOpen: true }), 'menu');
});

test('buildMenuSheetSections returns complete actionable sections for both Manifestore & Manifestudio', () => {
  const storeSections = buildMenuSheetSections({
    siteMode: 'store',
    categories: [
      { id: 'all', label: 'Semua Layanan' },
      { id: 'streaming', label: 'Streaming Film' },
      { id: 'menu-lainnya', label: 'Hidden' },
    ],
    activeCategory: 'streaming',
    utilitiesHref: 'https://manifestudio.my.id/',
    isDark: true,
    canInstall: true,
    cartCount: 3,
  });

  const catSection = storeSections.find((s) => s.type === 'chips');
  assert.ok(catSection);
  assert.equal(catSection.items.length, 2);
  assert.equal(catSection.items[1].active, true);

  const mainSection = storeSections.find((s) => s.title === 'Menu Utama');
  const cartItem = mainSection.items.find((i) => i.id === 'store-cart');
  assert.equal(cartItem.badge, '3');
  assert.ok(mainSection.items.some((i) => i.id === 'store-utilities' && i.href === 'https://manifestudio.my.id/'));

  const studioSections = buildMenuSheetSections({
    siteMode: 'utilities',
    isDark: false,
    canInstall: false,
  });
  const studioPref = studioSections.find((s) => s.title === 'Akses & Pengaturan');
  assert.ok(studioPref.items.some((i) => i.id === 'studio-store'));
  assert.ok(studioPref.items.some((i) => i.id === 'toggle-theme' && /Gelap/.test(i.label)));
  assert.ok(!studioPref.items.some((i) => i.id === 'install-pwa'));
});

test('skeleton builders emit accessible aria-hidden placeholders with exact requested counts', () => {
  const prodSkel = buildProductSkeletonMarkup(6);
  assert.equal((prodSkel.match(/mx-skeleton-product/g) || []).length, 6);
  assert.match(prodSkel, /aria-hidden="true"/);

  const studioSkel = buildStudioSkeletonMarkup(8);
  assert.equal((studioSkel.match(/mx-skeleton-studio/g) || []).length, 8);
  assert.match(studioSkel, /aria-hidden="true"/);
});

test('buildExpandableNavConfig defines 5-slot floating pill dock with centered + button and 3 expandable actions', () => {
  const storeCfg = buildExpandableNavConfig({
    siteMode: 'store',
    utilitiesHref: 'https://manifestudio.my.id/',
  });
  assert.equal(storeCfg.dockItems.length, 5);
  assert.equal(storeCfg.dockItems[2].isCenter, true);
  assert.equal(storeCfg.dockItems[2].key, 'expand');
  assert.equal(storeCfg.dockItems[3].hasBadge, true);
  assert.equal(storeCfg.expandItems.length, 3);
  assert.ok(storeCfg.expandItems.some((item) => item.action === 'store-utilities' && item.href === 'https://manifestudio.my.id/'));

  const studioDark = buildExpandableNavConfig({ siteMode: 'utilities', isDark: true });
  assert.equal(studioDark.dockItems.length, 5);
  assert.equal(studioDark.dockItems[2].isCenter, true);
  assert.equal(studioDark.expandItems.length, 3);
  assert.ok(studioDark.expandItems.some((item) => item.action === 'toggle-theme' && item.label === 'Terang'));

  const studioLight = buildExpandableNavConfig({ siteMode: 'utilities', isDark: false });
  assert.ok(studioLight.expandItems.some((item) => item.action === 'toggle-theme' && item.label === 'Gelap'));
});
