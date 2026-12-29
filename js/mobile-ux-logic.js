/**
 * Pure, DOM-free logic helpers for Manifestore & Manifestudio Mobile UX:
 * - Bottom navigation active state resolution
 * - Bottom sheet menu item composition
 * - Swipe-to-dismiss drag physics & threshold calculation
 * - Pull-to-refresh rubber-band physics & phase machine
 * - Accessible skeleton loading HTML markup builders
 */

export const MOBILE_UX_CONSTANTS = Object.freeze({
  mobileBreakpointPx: 768,
  sheetBreakpointPx: 640,
  swipeDismissDistancePx: 96,
  swipeDismissVelocityPxMs: 0.55,
  pullTriggerThresholdPx: 68,
  pullMaxVisualPx: 112,
  pullResistance: 0.48,
});

export function shouldShowBottomNavOnViewport(widthPx = 390) {
  const width = Number(widthPx);
  if (!Number.isFinite(width) || width <= 0) return false;
  return width <= MOBILE_UX_CONSTANTS.mobileBreakpointPx;
}

export function computeSwipeDismissState({
  deltaY = 0,
  velocityY = 0,
  thresholdPx = MOBILE_UX_CONSTANTS.swipeDismissDistancePx,
  velocityThreshold = MOBILE_UX_CONSTANTS.swipeDismissVelocityPxMs,
} = {}) {
  const rawY = Number(deltaY) || 0;
  const vel = Number(velocityY) || 0;

  if (rawY < 0) {
    // Subtle upward rubber-band resistance so sheet feels attached to the thumb
    const dampened = -Math.min(24, Math.abs(rawY) * 0.16);
    return {
      offsetY: Math.round(dampened * 10) / 10,
      backdropOpacity: 1,
      shouldDismiss: false,
      progress: 0,
    };
  }

  const safeThreshold = Math.max(40, Number(thresholdPx) || MOBILE_UX_CONSTANTS.swipeDismissDistancePx);
  const progress = Math.min(1, rawY / (safeThreshold * 1.9));
  const backdropOpacity = Math.max(0.18, Math.round((1 - progress * 0.82) * 100) / 100);
  const shouldDismiss = rawY >= safeThreshold || (rawY >= 36 && vel >= velocityThreshold);

  return {
    offsetY: Math.round(rawY * 10) / 10,
    backdropOpacity,
    shouldDismiss,
    progress: Math.round(progress * 100) / 100,
  };
}

export function computePullToRefreshState({
  pullY = 0,
  thresholdPx = MOBILE_UX_CONSTANTS.pullTriggerThresholdPx,
  maxPullPx = MOBILE_UX_CONSTANTS.pullMaxVisualPx,
  resistance = MOBILE_UX_CONSTANTS.pullResistance,
  isRefreshing = false,
} = {}) {
  if (isRefreshing) {
    return {
      distancePx: Math.min(maxPullPx, 58),
      progress: 1,
      phase: 'refreshing',
      shouldRefresh: false,
    };
  }

  const raw = Math.max(0, Number(pullY) || 0);
  if (raw <= 2) {
    return {
      distancePx: 0,
      progress: 0,
      phase: 'idle',
      shouldRefresh: false,
    };
  }

  // Diminishing rubber-band pull curve
  const damped = Math.min(maxPullPx, maxPullPx * (1 - Math.exp((-raw * resistance) / maxPullPx)));
  const safeThreshold = Math.max(36, Number(thresholdPx) || MOBILE_UX_CONSTANTS.pullTriggerThresholdPx);
  const progress = Math.min(1, damped / safeThreshold);
  const ready = damped >= safeThreshold;

  return {
    distancePx: Math.round(damped * 10) / 10,
    progress: Math.round(progress * 100) / 100,
    phase: ready ? 'ready' : 'pulling',
    shouldRefresh: ready,
  };
}

export function resolveBottomNavActiveKey({
  siteMode = 'store',
  viewMode = 'home',
  isMenuOpen = false,
  isCartOpen = false,
  isPickerOpen = false,
  isSearchFocused = false,
  isCsOpen = false,
} = {}) {
  if (isMenuOpen) return 'menu';

  if (siteMode === 'utilities') {
    if (isPickerOpen) return 'search';
    if (isCsOpen) return 'ask';
    if (viewMode === 'tool') return 'features';
    return 'home';
  }

  // Manifestore (store)
  if (isCartOpen) return 'cart';
  if (isSearchFocused) return 'search';
  return 'catalog';
}

export function buildExpandableNavConfig({
  siteMode = 'store',
  utilitiesHref = 'https://manifestudio.my.id/',
  isDark = true,
} = {}) {
  if (siteMode === 'utilities') {
    return {
      dockItems: [
        { key: 'home', label: 'Beranda', icon: 'home' },
        { key: 'features', label: 'Fitur', icon: 'grid' },
        { key: 'expand', label: 'Menu Cepat', icon: 'plus', isCenter: true },
        { key: 'ask', label: 'Tanya', icon: 'chat' },
        { key: 'menu', label: 'Menu', icon: 'menu' },
      ],
      expandItems: [
        { action: 'studio-picker', label: 'Cari', icon: 'search' },
        { action: 'toggle-theme', label: isDark ? 'Terang' : 'Gelap', icon: isDark ? 'sun' : 'moon' },
        { action: 'studio-store', label: 'Store', icon: 'lock' },
      ],
    };
  }

  return {
    dockItems: [
      { key: 'catalog', label: 'Katalog', icon: 'home' },
      { key: 'search', label: 'Cari', icon: 'search' },
      { key: 'expand', label: 'Aksi Cepat', icon: 'plus', isCenter: true },
      { key: 'cart', label: 'Keranjang', icon: 'cart', hasBadge: true },
      { key: 'menu', label: 'Menu', icon: 'menu' },
    ],
    expandItems: [
      { action: 'open-categories', label: 'Kategori', icon: 'layers' },
      { action: 'store-utilities', label: 'Utilitas', icon: 'grid', href: utilitiesHref },
      { action: 'store-custom', label: 'Request', icon: 'sparkles' },
    ],
  };
}

export function buildMenuSheetSections({
  siteMode = 'store',
  categories = [],
  activeCategory = 'all',
  utilitiesHref = 'https://manifestudio.my.id/',
  isDark = true,
  canInstall = true,
  cartCount = 0,
} = {}) {
  if (siteMode === 'utilities') {
    return [
      {
        title: 'Navigasi Cepat',
        type: 'list',
        items: [
          { id: 'studio-home', label: 'Beranda Manifestudio', desc: 'Kembali ke hub utama', icon: 'home' },
          { id: 'studio-features', label: 'Daftar Semua Fitur', desc: 'Jelajahi 18 utilitas gratis', icon: 'grid' },
          { id: 'studio-picker', label: 'Pindah Cepat Fitur', desc: 'Cari & buka fitur instan', icon: 'search' },
          { id: 'studio-ask', label: 'Tanya Fitur', desc: 'Panduan penggunaan cepat', icon: 'chat' },
          { id: 'studio-pillars', label: 'Keunggulan', desc: 'Ringan, cepat & privat', icon: 'sparkles' },
          { id: 'studio-faq', label: 'Pertanyaan Umum', desc: 'Bantuan & informasi', icon: 'help' },
        ],
      },
      {
        title: 'Akses & Pengaturan',
        type: 'list',
        items: [
          { id: 'studio-store', label: 'Akses Store Khusus', desc: 'Masuk katalog akun premium', icon: 'lock' },
          { id: 'toggle-theme', label: isDark ? 'Ubah ke Mode Terang' : 'Ubah ke Mode Gelap', desc: isDark ? 'Tema saat ini: Gelap' : 'Tema saat ini: Terang', icon: isDark ? 'sun' : 'moon' },
          ...(canInstall ? [{ id: 'install-pwa', label: 'Install Aplikasi', desc: 'Simpan ke layar utama HP', icon: 'download' }] : []),
        ],
      },
    ];
  }

  // Manifestore (store)
  const cleanCats = (Array.isArray(categories) ? categories : [])
    .filter((c) => c && c.id && c.id !== 'menu-lainnya')
    .map((c) => ({
      id: `cat:${c.id}`,
      categoryId: c.id,
      label: c.label || c.id,
      active: c.id === activeCategory,
    }));

  const sections = [];
  if (cleanCats.length > 0) {
    sections.push({
      title: 'Kategori Layanan',
      type: 'chips',
      items: cleanCats,
    });
  }

  sections.push({
    title: 'Menu Utama',
    type: 'list',
    items: [
      { id: 'store-catalog', label: 'Katalog Layanan', desc: 'Lihat semua paket tersedia', icon: 'grid' },
      { id: 'store-cart', label: 'Keranjang & Checkout', desc: cartCount > 0 ? `${cartCount} item siap dipesan` : 'Belum ada item di keranjang', icon: 'cart', badge: cartCount > 0 ? String(cartCount) : '' },
      { id: 'store-custom', label: 'Request Custom', desc: 'Tanya akun atau paket khusus', icon: 'sparkles' },
      { id: 'store-faq', label: 'FAQ & Garansi', desc: 'Aturan garansi & pengiriman', icon: 'help' },
      { id: 'store-utilities', label: 'Manifestudio (Utilitas Gratis)', desc: '18 alat harian tanpa login', icon: 'external', href: utilitiesHref },
    ],
  });

  sections.push({
    title: 'Preferensi & Info',
    type: 'list',
    items: [
      { id: 'toggle-theme', label: isDark ? 'Ubah ke Mode Terang' : 'Ubah ke Mode Gelap', desc: isDark ? 'Tema saat ini: Gelap' : 'Tema saat ini: Terang', icon: isDark ? 'sun' : 'moon' },
      ...(canInstall ? [{ id: 'install-pwa', label: 'Install Aplikasi', desc: 'Akses cepat dari layar utama', icon: 'download' }] : []),
      { id: 'store-policy', label: 'Syarat, Privasi & Refund', desc: 'Kebijakan resmi Manifestore', icon: 'shield', href: './kebijakan#syarat-ketentuan' },
      { id: 'store-wa', label: 'Hubungi Admin WhatsApp', desc: 'CS aktif 08.00–22.00 WIB', icon: 'chat' },
    ],
  });

  return sections;
}

export function buildProductSkeletonMarkup(count = 10) {
  const safeCount = Math.max(2, Math.min(20, Math.floor(Number(count) || 10)));
  return Array.from({ length: safeCount })
    .map(
      () => `
      <div class="mx-skeleton-card mx-skeleton-product" aria-hidden="true">
        <div class="mx-skeleton mx-skeleton-logo"></div>
        <div class="mx-skeleton-lines">
          <div class="mx-skeleton mx-skeleton-line is-title"></div>
          <div class="mx-skeleton mx-skeleton-line is-price"></div>
          <div class="mx-skeleton mx-skeleton-line is-meta"></div>
        </div>
      </div>`
    )
    .join('');
}

export function buildStudioSkeletonMarkup(count = 10) {
  const safeCount = Math.max(3, Math.min(20, Math.floor(Number(count) || 10)));
  return Array.from({ length: safeCount })
    .map(
      () => `
      <div class="mx-skeleton-card mx-skeleton-studio" aria-hidden="true">
        <div class="mx-skeleton mx-skeleton-app-icon"></div>
        <div class="mx-skeleton mx-skeleton-line is-app-title"></div>
      </div>`
    )
    .join('');
}
