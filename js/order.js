import {
  PENDING_ORDER_STORAGE_KEY,
  buildWhatsAppOrderCaption,
  formatRupiah,
  normalizeBrandConfig,
  normalizeCustomerWhatsApp,
} from './store.js?v=117';
import { loadCatalogData } from './data.js?v=113';
import { generateReceiptImage } from './receipt.js?v=113';
import { initPerformanceClass } from './perf-guard.js?v=113';
import {
  applyDomainPwaMeta,
  buildStoreUrl,
  resolveDisplayBrand,
  resolveSiteContext,
} from './domain-router.js?v=113';
import {
  applyDeliveryServerEvent,
  applyDeliveryUploadProgress,
  blobToDataUrl,
  buildDownloadableQrisCardPng,
  compressProofImageFile,
  computeDeliveryProgressPercent,
  createInitialDeliverySteps,
  createPaymentSession,
  fetchAvailablePaymentMethods,
  reconcileDeliveryFinalResult,
  submitStorefrontOrder,
} from './payment-client.js?v=121';

const THEME_STORAGE_KEY = 'manifestudio_theme_v1';

let activeTheme = 'dark';
let receiptObjectUrl = '';
let receiptFileName = '';
let receiptDataUrl = '';
let getPngBlobFn = null;
let orderCaption = '';

let currentOrder = null;
let availableMethodsMeta = null;
let activeMethod = ''; // 'qris' | 'bank' | 'ewallet'
let activePaymentStep = 'pay'; // 'pay' | 'proof'
let activeSession = null;
let selectedProviderOption = null;
let qrisCountdownInterval = null;
let isQrisExpired = false;
let uploadedProof = null; // { dataUrl, sizeKb, fileName }
let isSubmittingToBot = false;
let orderSentSuccessfully = false;
let currentDeliverySteps = [];

function escapeHtml(str) {
  return String(str || '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function loadTheme() {
  try {
    const saved = localStorage.getItem(THEME_STORAGE_KEY);
    if (saved === 'light' || saved === 'dark') {
      activeTheme = saved;
    } else if (window.matchMedia('(prefers-color-scheme: light)').matches) {
      activeTheme = 'light';
    }
  } catch {
    // Ignore
  }
}

function applyTheme() {
  document.documentElement.setAttribute('data-theme', activeTheme);
  const metaTheme = document.querySelector('meta[name="theme-color"]');
  if (metaTheme) {
    metaTheme.setAttribute('content', activeTheme === 'dark' ? '#090D16' : '#F8FAFC');
  }
  const themeBtn = document.getElementById('theme-toggle-btn');
  if (themeBtn) {
    const isDark = activeTheme === 'dark';
    themeBtn.setAttribute('aria-label', isDark ? 'Aktifkan mode terang' : 'Aktifkan mode gelap');
    themeBtn.innerHTML = isDark
      ? `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2"/><path d="M12 20v2"/><path d="m4.93 4.93 1.41 1.41"/><path d="m17.66 17.66 1.41 1.41"/><path d="M2 12h2"/><path d="M20 12h2"/><path d="m6.34 17.66-1.41 1.41"/><path d="m19.07 4.93-1.41 1.41"/></svg><span class="hide-xs">Terang</span>`
      : `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/></svg><span class="hide-xs">Gelap</span>`;
  }
}

let toastTimer = null;
function showToast(message) {
  const toast = document.getElementById('toast-notification');
  if (!toast) return;
  toast.textContent = message;
  toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toast.hidden = true;
  }, 3000);
}

function loadPendingOrder() {
  const sources = [];
  try {
    sources.push(sessionStorage.getItem(PENDING_ORDER_STORAGE_KEY));
  } catch {
    // Ignore
  }
  try {
    sources.push(localStorage.getItem(PENDING_ORDER_STORAGE_KEY));
  } catch {
    // Ignore
  }

  for (const raw of sources) {
    if (!raw) continue;
    try {
      const parsed = JSON.parse(raw);
      if (parsed && parsed.orderCode && Array.isArray(parsed.cart) && parsed.cart.length > 0) {
        return parsed;
      }
    } catch {
      // Try next source
    }
  }
  return null;
}

function triggerReceiptDownload() {
  if (!receiptObjectUrl || !receiptFileName) return;
  const a = document.createElement('a');
  a.href = receiptObjectUrl;
  a.download = receiptFileName;
  document.body.appendChild(a);
  a.click();
  a.remove();
}

function copyReceiptPngInBackground() {
  if (!getPngBlobFn || typeof ClipboardItem === 'undefined' || !navigator.clipboard?.write) {
    return;
  }
  getPngBlobFn()
    .then((pngBlob) => {
      if (pngBlob) {
        return navigator.clipboard.write([new ClipboardItem({ 'image/png': pngBlob })]);
      }
      return undefined;
    })
    .catch(() => {});
}

function getEffectiveCustomerPhone() {
  if (currentOrder?.customerPhone) {
    const clean = normalizeCustomerWhatsApp(currentOrder.customerPhone);
    if (clean) return clean;
  }
  const fallbackInput = document.getElementById('order-customer-phone-input');
  return normalizeCustomerWhatsApp(fallbackInput?.value || '');
}

function getActivePaymentMethodLabel() {
  if (currentOrder?.totals?.isPayLater) {
    return currentOrder.paymentOption || 'Bayar Nanti';
  }
  if (activeMethod === 'qris') {
    const merchant = activeSession?.merchantName ? ` — ${activeSession.merchantName}` : '';
    return `QRIS Otomatis${merchant}`;
  }
  if (activeMethod === 'bank') {
    return selectedProviderOption
      ? `Transfer Bank ${selectedProviderOption.provider}`
      : 'Transfer Bank';
  }
  if (activeMethod === 'ewallet') {
    return selectedProviderOption
      ? `E-Wallet ${selectedProviderOption.provider}`
      : 'E-Wallet';
  }
  return currentOrder?.paymentOption || 'Bayar Sekarang';
}

function updateManualWhatsAppLinks() {
  if (!currentOrder) return;
  const caption = buildWhatsAppOrderCaption({
    orderCode: currentOrder.orderCode,
    brandName: currentOrder.brandName || 'Manifestore',
    customerName: currentOrder.customerName,
    customerPhone: getEffectiveCustomerPhone(),
    whatsappNote: currentOrder.whatsappNote || '',
    paymentOption: currentOrder.paymentOption,
    paymentMethodDetail: currentOrder.totals?.isPayLater ? '' : getActivePaymentMethodLabel(),
    cart: currentOrder.cart,
    totals: currentOrder.totals,
  });
  orderCaption = caption;
  const adminNum = String(currentOrder.whatsappNumber || '6285122936027').replace(/[^\d]/g, '') || '6285122936027';
  const waHref = `https://wa.me/${adminNum}?text=${encodeURIComponent(caption)}`;

  const fallbackBtn = document.getElementById('manual-whatsapp-fallback-btn');
  if (fallbackBtn) fallbackBtn.href = waHref;
}

function persistOrderDeliveredState(deliveredSummary) {
  if (!currentOrder) return;
  currentOrder = {
    ...currentOrder,
    deliveredToAdmin: true,
    deliveredSummary,
  };
  const serialized = JSON.stringify(currentOrder);
  try {
    sessionStorage.setItem(PENDING_ORDER_STORAGE_KEY, serialized);
  } catch {
    // Ignore
  }
  try {
    localStorage.setItem(PENDING_ORDER_STORAGE_KEY, serialized);
  } catch {
    // Ignore
  }
}

function clearPendingOrderStorage() {
  try {
    sessionStorage.removeItem(PENDING_ORDER_STORAGE_KEY);
  } catch {
    // Ignore
  }
  try {
    localStorage.removeItem(PENDING_ORDER_STORAGE_KEY);
  } catch {
    // Ignore
  }
}

function renderOrderDetails(order) {
  const heading = document.getElementById('order-code-heading');
  if (heading) heading.textContent = order.orderCode;

  const isPayLater = Boolean(order.totals?.isPayLater);
  const eyebrow = document.getElementById('order-mode-eyebrow');
  if (eyebrow) {
    eyebrow.textContent = isPayLater ? 'Pesanan Bayar Nanti' : 'Selesaikan Pembayaran';
  }

  const heroTotal = document.getElementById('order-total-hero');
  if (heroTotal) {
    heroTotal.textContent = formatRupiah(order.totals?.total || 0);
  }

  updateManualWhatsAppLinks();

  const metaEl = document.getElementById('order-meta-list');
  if (metaEl) {
    const cleanPhone = normalizeCustomerWhatsApp(order.customerPhone || '');
    metaEl.innerHTML = `
      <div class="order-meta-row">
        <span>Pemesan</span>
        <strong>${escapeHtml(order.customerName)}</strong>
      </div>
      ${
        cleanPhone
          ? `<div class="order-meta-row">
              <span>WhatsApp Kamu</span>
              <strong class="mono-num">+${escapeHtml(cleanPhone)}</strong>
            </div>`
          : ''
      }
      <div class="order-meta-row">
        <span>Opsi Pesanan</span>
        <strong class="${isPayLater ? 'is-warn-text' : ''}">${escapeHtml(order.paymentOption)}</strong>
      </div>
      ${
        order.whatsappNote
          ? `
        <div class="order-meta-row">
          <span>Catatan / Email</span>
          <strong>${escapeHtml(order.whatsappNote)}</strong>
        </div>
      `
          : ''
      }
    `;
  }

  const itemsEl = document.getElementById('order-items-summary');
  if (itemsEl) {
    itemsEl.innerHTML = order.cart
      .map((item) => {
        const linePrice = item.price === 0 ? 'Custom' : formatRupiah(item.price * item.quantity);
        return `
          <div class="order-item-row">
            <div>
              <div class="order-item-title">${escapeHtml(item.productName)}</div>
              <div class="order-item-sub">${escapeHtml(item.variantName)} · Qty ${item.quantity}</div>
            </div>
            <span class="mono-num">${escapeHtml(linePrice)}</span>
          </div>
        `;
      })
      .join('');
  }

  const totalsEl = document.getElementById('order-totals-summary');
  if (totalsEl && order.totals) {
    const t = order.totals;
    const payLaterPct =
      t.payLaterPercent !== undefined
        ? t.payLaterPercent
        : Math.round(Number(t.payLaterRate ?? 0.1) * 1000) / 10;
    totalsEl.innerHTML = `
      <div class="summary-row">
        <span>Subtotal</span>
        <span class="mono-num">${escapeHtml(formatRupiah(t.subtotal))}</span>
      </div>
      ${
        t.discount > 0
          ? `<div class="summary-row is-discount">
              <span>Diskon Belanja</span>
              <span class="mono-num">-${escapeHtml(formatRupiah(t.discount))}</span>
            </div>`
          : ''
      }
      ${
        t.voucherCode && t.voucherDiscount > 0
          ? `<div class="summary-row is-discount">
              <span>Kode Voucher (${escapeHtml(t.voucherCode)})</span>
              <span class="mono-num">-${escapeHtml(formatRupiah(t.voucherDiscount))}</span>
            </div>`
          : ''
      }
      ${
        t.serviceFee > 0
          ? `<div class="summary-row">
              <span>${escapeHtml(t.serviceFeeLabel || 'Biaya Layanan')}</span>
              <span class="mono-num">+${escapeHtml(formatRupiah(t.serviceFee))}</span>
            </div>`
          : ''
      }
      ${
        t.isPayLater
          ? `<div class="summary-row is-fee">
              <span>Biaya Bayar Nanti (+${payLaterPct}%)</span>
              <span class="mono-num">${t.payLaterFee > 0 ? `+${escapeHtml(formatRupiah(t.payLaterFee))}` : `+${payLaterPct}% Final`}</span>
            </div>`
          : ''
      }
      <div class="summary-row is-total">
        <span>Total Bayar</span>
        <span class="mono-num">${escapeHtml(formatRupiah(t.total))}</span>
      </div>
    `;
  }
}

function setDeliveryStatusCard({
  state,
  title,
  desc,
  orderRef = '',
  customerNote = '',
  showFallback = false,
  showSuccessActions = false,
}) {
  const card = document.getElementById('bot-delivery-status-card');
  const orderRefEl = document.getElementById('delivery-order-ref');
  const iconEl = document.getElementById('delivery-status-icon');
  const titleEl = document.getElementById('delivery-status-title');
  const descEl = document.getElementById('delivery-status-desc');
  const custEl = document.getElementById('delivery-customer-note');
  const fallbackWrap = document.getElementById('delivery-fallback-actions');
  const successWrap = document.getElementById('delivery-success-actions');
  if (!card) return;

  card.hidden = false;
  card.classList.remove('is-sending', 'is-success', 'is-failed');
  card.classList.add(`is-${state}`);

  if (orderRefEl) {
    if (orderRef) {
      orderRefEl.textContent = orderRef;
      orderRefEl.hidden = false;
    } else {
      orderRefEl.textContent = '';
      orderRefEl.hidden = true;
    }
  }

  if (iconEl) {
    if (state === 'success') {
      iconEl.innerHTML = `<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg>`;
    } else if (state === 'failed') {
      iconEl.innerHTML = `<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/></svg>`;
    } else {
      iconEl.innerHTML = `<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" class="spin-icon"><path d="M21 12a9 9 0 1 1-6.219-8.56"/></svg>`;
    }
  }

  if (titleEl) titleEl.textContent = title;
  if (descEl) descEl.textContent = desc;
  if (custEl) {
    if (customerNote) {
      custEl.textContent = customerNote;
      custEl.hidden = false;
    } else {
      custEl.textContent = '';
      custEl.hidden = true;
    }
  }
  if (fallbackWrap) {
    fallbackWrap.hidden = !showFallback;
  }
  if (successWrap) {
    successWrap.hidden = !showSuccessActions;
  }
}

function renderDeliveryProgressMarkup(steps, { overallState = 'live' } = {}) {
  const safeSteps = Array.isArray(steps) ? steps : [];
  if (safeSteps.length === 0) return '';

  const pct =
    overallState === 'complete'
      ? 100
      : computeDeliveryProgressPercent(safeSteps);

  const badgeLabel =
    overallState === 'complete'
      ? '100% Terkirim'
      : overallState === 'failed'
        ? 'Terhenti'
        : `${pct}% Berjalan`;

  const stepIconHtml = (status) => {
    if (status === 'done') {
      return `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.7" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg>`;
    }
    if (status === 'active') {
      return `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" class="spin-icon"><path d="M21 12a9 9 0 1 1-6.219-8.56"/></svg>`;
    }
    if (status === 'failed') {
      return `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>`;
    }
    if (status === 'warning') {
      return `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/></svg>`;
    }
    return `<span class="delivery-step-dot"></span>`;
  };

  const itemsHtml = safeSteps
    .map((item) => {
      const st = item.status || 'pending';
      return `
        <li class="delivery-step-item is-${escapeHtml(st)}" data-step-id="${escapeHtml(item.id)}" data-step-status="${escapeHtml(st)}">
          <span class="delivery-step-icon" aria-hidden="true">${stepIconHtml(st)}</span>
          <div class="delivery-step-body">
            <span class="delivery-step-title">${escapeHtml(item.label)}</span>
            <span class="delivery-step-detail">${escapeHtml(item.detail || '')}</span>
          </div>
        </li>
      `;
    })
    .join('');

  return `
    <div class="delivery-progress-head">
      <span class="delivery-progress-heading">Progres Pengiriman Real-Time</span>
      <span class="delivery-progress-badge mono-num">${escapeHtml(badgeLabel)}</span>
    </div>
    <div class="delivery-progress-bar" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${pct}">
      <div class="delivery-progress-fill" style="width: ${pct}%;"></div>
    </div>
    <ul class="delivery-progress-list">
      ${itemsHtml}
    </ul>
  `;
}

function renderDeliveryProgressContainers(steps, { overallState = 'live', showInline = false, showTopCard = false } = {}) {
  const inlineBox = document.getElementById('inline-delivery-progress');
  const topBox = document.getElementById('delivery-progress-card');
  const html = renderDeliveryProgressMarkup(steps, { overallState });

  if (inlineBox) {
    if (showInline && html) {
      inlineBox.classList.remove('is-live', 'is-complete', 'is-failed');
      inlineBox.classList.add(`is-${overallState}`);
      inlineBox.innerHTML = html;
      inlineBox.hidden = false;
    } else {
      inlineBox.hidden = true;
    }
  }

  if (topBox) {
    if (showTopCard && html) {
      topBox.classList.remove('is-live', 'is-complete', 'is-failed');
      topBox.classList.add(`is-${overallState}`);
      topBox.innerHTML = html;
      topBox.hidden = false;
    } else if (!showTopCard) {
      topBox.hidden = true;
    }
  }
}

/**
 * Closes all payment method selectors, QRIS, proof upload, receipt preview, and summary panels
 * so only the verified "Berhasil Dikirim ke WhatsApp Admin" status & "Buat Pesanan Lain" button remain.
 */
function enterOrderCompletedView({ isPayLater, customerNote, deliverySteps = null }) {
  stopQrisCountdown();
  orderSentSuccessfully = true;
  document.body.classList.remove('has-sticky-proof-bar');

  const idsToClose = [
    'order-hero-card',
    'payment-gateway-card',
    'order-receipt-panel',
    'order-summary-card',
    'back-to-catalog-btn',
    'sticky-proof-cta-bar',
    'inline-delivery-progress',
  ];
  for (const id of idsToClose) {
    const el = document.getElementById(id);
    if (el) el.hidden = true;
  }

  const orderRef = currentOrder
    ? `${currentOrder.orderCode} · ${formatRupiah(currentOrder.totals?.total || 0)}`
    : '';
  const desc = isPayLater
    ? 'Detail pesanan Bayar Nanti dan gambar struk berhasil dikirim otomatis ke WhatsApp Admin. Status pesanan kamu sedang diproses.'
    : 'Detail pesanan, bukti pembayaran, dan gambar struk berhasil dikirim otomatis ke WhatsApp Admin. Status pesanan kamu sedang diproses.';

  const verifiedSteps =
    Array.isArray(deliverySteps) && deliverySteps.length > 0
      ? deliverySteps
      : reconcileDeliveryFinalResult(
          createInitialDeliverySteps({
            isPayLater,
            customerPhone: getEffectiveCustomerPhone(),
          }),
          {
            ok: true,
            adminDelivered: true,
            adminReceiptDelivered: true,
            customerDelivered: !customerNote.includes('tertunda'),
          }
        );

  setDeliveryStatusCard({
    state: 'success',
    title: 'Berhasil Dikirim ke WhatsApp Admin',
    desc,
    orderRef,
    customerNote,
    showFallback: false,
    showSuccessActions: true,
  });

  renderDeliveryProgressContainers(verifiedSteps, {
    overallState: 'complete',
    showInline: false,
    showTopCard: true,
  });

  window.scrollTo({ top: 0, behavior: 'smooth' });
}

function stopQrisCountdown() {
  if (qrisCountdownInterval) {
    clearInterval(qrisCountdownInterval);
    qrisCountdownInterval = null;
  }
}

function formatCountdown(remainingSeconds) {
  const safe = Math.max(0, Math.floor(remainingSeconds));
  const mins = String(Math.floor(safe / 60)).padStart(2, '0');
  const secs = String(safe % 60).padStart(2, '0');
  return `${mins}:${secs}`;
}

function startQrisCountdown(expiresAtIso) {
  stopQrisCountdown();
  const expiresMs = new Date(expiresAtIso).getTime();
  const countdownEl = document.getElementById('qris-countdown-text');
  const timerBox = document.getElementById('qris-timer-box');
  const expiredOverlay = document.getElementById('qris-expired-overlay');
  const downloadBtn = document.getElementById('download-qris-btn');

  isQrisExpired = false;
  if (expiredOverlay) expiredOverlay.hidden = true;
  if (timerBox) timerBox.classList.remove('is-urgent', 'is-expired');
  if (downloadBtn) downloadBtn.disabled = false;

  const tick = () => {
    const remSec = Math.ceil((expiresMs - Date.now()) / 1000);
    if (remSec <= 0) {
      stopQrisCountdown();
      isQrisExpired = true;
      if (countdownEl) countdownEl.textContent = '00:00';
      if (timerBox) {
        timerBox.classList.remove('is-urgent');
        timerBox.classList.add('is-expired');
      }
      if (expiredOverlay) expiredOverlay.hidden = false;
      if (downloadBtn) downloadBtn.disabled = true;
      return;
    }
    if (countdownEl) countdownEl.textContent = formatCountdown(remSec);
    if (timerBox) {
      timerBox.classList.toggle('is-urgent', remSec <= 120);
    }
  };

  tick();
  qrisCountdownInterval = setInterval(tick, 1000);
}

function setPaymentTabsUi(selectedMethod) {
  document.querySelectorAll('#payment-method-tabs [data-pay-method]').forEach((btn) => {
    const m = btn.getAttribute('data-pay-method');
    const isActive = m === selectedMethod;
    btn.classList.toggle('is-active', isActive);
    btn.setAttribute('aria-selected', String(isActive));
  });
}

function renderManualProviderDetails(session, chosenOption) {
  selectedProviderOption = chosenOption;
  const isBank = session.method === 'bank';
  const typeLabel = document.getElementById('manual-provider-type-label');
  const numberLabel = document.getElementById('manual-number-label');
  const providerName = document.getElementById('manual-provider-name');
  const accountNumber = document.getElementById('manual-account-number');
  const accountHolder = document.getElementById('manual-account-holder');
  const exactAmount = document.getElementById('manual-exact-amount');

  if (typeLabel) typeLabel.textContent = isBank ? 'Bank Tujuan' : 'E-Wallet Tujuan';
  if (numberLabel) numberLabel.textContent = isBank ? 'Nomor Rekening' : 'Nomor E-Wallet';
  if (providerName) providerName.textContent = chosenOption.provider;
  if (accountNumber) accountNumber.textContent = chosenOption.accountNumber;
  if (accountHolder) accountHolder.textContent = chosenOption.accountName;
  if (exactAmount) exactAmount.textContent = formatRupiah(session.amount);

  document.querySelectorAll('#manual-provider-selector .provider-choice-btn').forEach((btn) => {
    const isSelected = btn.getAttribute('data-provider-id') === chosenOption.id;
    btn.classList.toggle('is-active', isSelected);
    btn.setAttribute('aria-pressed', String(isSelected));
  });

  updateManualWhatsAppLinks();
}

function updateProofContextLabel() {
  const ctxLabel = document.getElementById('proof-context-label');
  if (!ctxLabel) return;
  const methodLabel = getActivePaymentMethodLabel();
  const amountLabel = formatRupiah(currentOrder?.totals?.total || 0);
  ctxLabel.textContent = `${methodLabel} · ${amountLabel}`;
}

function setPaymentStep(step, { scroll = false } = {}) {
  const normalized = step === 'proof' ? 'proof' : 'pay';
  activePaymentStep = normalized;

  const stepper = document.getElementById('payment-stepper');
  const payStepBtn = document.getElementById('step-btn-pay');
  const proofStepBtn = document.getElementById('step-btn-proof');
  const qrisPanel = document.getElementById('payment-panel-qris');
  const manualPanel = document.getElementById('payment-panel-manual');
  const proofSection = document.getElementById('proof-upload-section');
  const stickyBar = document.getElementById('sticky-proof-cta-bar');

  const hasReadySession = Boolean(activeMethod && activeSession && !orderSentSuccessfully);
  if (stepper) stepper.hidden = !hasReadySession;

  if (!hasReadySession) {
    if (qrisPanel) qrisPanel.hidden = true;
    if (manualPanel) manualPanel.hidden = true;
    if (proofSection) proofSection.hidden = true;
    if (stickyBar) stickyBar.hidden = true;
    document.body.classList.remove('has-sticky-proof-bar');
    return;
  }

  const isPayStep = normalized === 'pay';
  if (payStepBtn) {
    payStepBtn.classList.toggle('is-active', isPayStep);
    payStepBtn.classList.toggle('is-done', !isPayStep);
    payStepBtn.setAttribute('aria-selected', String(isPayStep));
  }
  if (proofStepBtn) {
    proofStepBtn.classList.toggle('is-active', !isPayStep);
    proofStepBtn.classList.toggle('is-ready', Boolean(uploadedProof));
    proofStepBtn.setAttribute('aria-selected', String(!isPayStep));
  }

  if (qrisPanel) qrisPanel.hidden = !isPayStep || activeSession.method !== 'qris';
  if (manualPanel) manualPanel.hidden = !isPayStep || activeSession.method === 'qris';
  if (proofSection) proofSection.hidden = isPayStep;

  // Show sticky bottom CTA ONLY on Step 1 so users never lose track of where to upload proof
  const showSticky = isPayStep && hasReadySession;
  if (stickyBar) stickyBar.hidden = !showSticky;
  document.body.classList.toggle('has-sticky-proof-bar', showSticky);

  updateProofContextLabel();

  if (window.scrollX !== 0) {
    window.scrollTo(0, window.scrollY);
  }

  if (scroll) {
    const anchor = stepper && !stepper.hidden ? stepper : document.getElementById('payment-gateway-card');
    if (anchor) {
      const rect = anchor.getBoundingClientRect();
      const stickyHeaderOffset = 78;
      if (rect.top < stickyHeaderOffset || rect.top > window.innerHeight * 0.6) {
        const nextTop = Math.max(0, window.scrollY + rect.top - stickyHeaderOffset);
        window.scrollTo({ top: nextTop, left: 0, behavior: 'smooth' });
      }
    }
  }
}

async function selectPaymentMethod(method, providerId = '') {
  if (!currentOrder) return;
  activeMethod = method;
  activeSession = null;
  setPaymentTabsUi(method);

  const promptEl = document.getElementById('payment-method-prompt');
  const stepperEl = document.getElementById('payment-stepper');
  const loadingEl = document.getElementById('payment-method-loading');
  const errorEl = document.getElementById('payment-method-error');
  const errorText = document.getElementById('payment-method-error-text');
  const qrisPanel = document.getElementById('payment-panel-qris');
  const manualPanel = document.getElementById('payment-panel-manual');
  const proofSection = document.getElementById('proof-upload-section');
  const stickyBar = document.getElementById('sticky-proof-cta-bar');

  stopQrisCountdown();
  if (promptEl) promptEl.hidden = true;
  if (stepperEl) stepperEl.hidden = true;
  if (loadingEl) loadingEl.hidden = false;
  if (errorEl) errorEl.hidden = true;
  if (qrisPanel) qrisPanel.hidden = true;
  if (manualPanel) manualPanel.hidden = true;
  if (proofSection) proofSection.hidden = true;
  if (stickyBar) stickyBar.hidden = true;
  document.body.classList.remove('has-sticky-proof-bar');

  try {
    const amount = Number(currentOrder.totals?.total || 0);
    if (amount < 100) {
      throw new Error('Pesanan ini membutuhkan konfirmasi nominal custom langsung dengan Admin.');
    }
    const res = await createPaymentSession({
      method,
      orderCode: currentOrder.orderCode,
      amount,
      providerId,
    });
    const session = res.session;
    activeSession = session;

    if (loadingEl) loadingEl.hidden = true;

    if (session.method === 'qris') {
      const mName = document.getElementById('qris-merchant-name');
      const mCity = document.getElementById('qris-merchant-city');
      const amtEl = document.getElementById('qris-amount-text');
      const qrImg = document.getElementById('qris-dynamic-img');

      if (mName) mName.textContent = session.merchantName || currentOrder.brandName || 'Manifestore';
      if (mCity) {
        mCity.textContent = session.merchantCity || '';
        mCity.hidden = !session.merchantCity;
      }
      if (amtEl) amtEl.textContent = formatRupiah(session.amount);
      if (qrImg) {
        qrImg.src = session.qrImageDataUrl;
        qrImg.alt = `QRIS Dinamis ${formatRupiah(session.amount)} untuk ${session.orderCode}`;
      }
      startQrisCountdown(session.expiresAt);
      updateManualWhatsAppLinks();
      setPaymentStep('pay');
    } else {
      const options = Array.isArray(session.options) ? session.options : [session.selected];
      const selectorWrap = document.getElementById('manual-provider-selector');
      if (selectorWrap) {
        if (options.length > 1) {
          selectorWrap.innerHTML = options
            .map(
              (opt) => `
              <button
                type="button"
                class="provider-choice-btn ${opt.id === session.selected.id ? 'is-active' : ''}"
                data-provider-id="${escapeHtml(opt.id)}"
                aria-pressed="${opt.id === session.selected.id}"
              >
                ${escapeHtml(opt.provider)}
              </button>
            `
            )
            .join('');
          selectorWrap.hidden = false;
          selectorWrap.querySelectorAll('.provider-choice-btn').forEach((btn) => {
            btn.addEventListener('click', () => {
              const id = btn.getAttribute('data-provider-id');
              const found = options.find((o) => o.id === id);
              if (found) {
                renderManualProviderDetails(session, found);
                updateProofContextLabel();
              }
            });
          });
        } else {
          selectorWrap.innerHTML = '';
          selectorWrap.hidden = true;
        }
      }

      renderManualProviderDetails(session, session.selected);
      setPaymentStep('pay');
    }
  } catch (err) {
    if (loadingEl) loadingEl.hidden = true;
    if (errorEl && errorText) {
      errorText.textContent = err.message || 'Gagal memuat metode pembayaran.';
      errorEl.hidden = false;
    }
  }
}

async function initPayNowGateway() {
  const card = document.getElementById('payment-gateway-card');
  const promptEl = document.getElementById('payment-method-prompt');
  const stepperEl = document.getElementById('payment-stepper');
  const loadingEl = document.getElementById('payment-method-loading');
  const errorEl = document.getElementById('payment-method-error');
  const errorText = document.getElementById('payment-method-error-text');
  const qrisPanel = document.getElementById('payment-panel-qris');
  const manualPanel = document.getElementById('payment-panel-manual');
  const proofSection = document.getElementById('proof-upload-section');
  const stickyBar = document.getElementById('sticky-proof-cta-bar');
  if (card) card.hidden = false;

  // Keep Stepper, QRIS, Bank/E-Wallet details, proof upload, and sticky CTA hidden until user picks a method
  activeMethod = '';
  activePaymentStep = 'pay';
  activeSession = null;
  setPaymentTabsUi('');
  if (promptEl) promptEl.hidden = true;
  if (stepperEl) stepperEl.hidden = true;
  if (qrisPanel) qrisPanel.hidden = true;
  if (manualPanel) manualPanel.hidden = true;
  if (proofSection) proofSection.hidden = true;
  if (stickyBar) stickyBar.hidden = true;
  document.body.classList.remove('has-sticky-proof-bar');

  // Show fallback WA phone input only if snapshot didn't include customerPhone
  const legacyPhoneWrap = document.getElementById('legacy-phone-wrap');
  if (legacyPhoneWrap) {
    legacyPhoneWrap.hidden = Boolean(normalizeCustomerWhatsApp(currentOrder?.customerPhone || ''));
  }

  if (loadingEl) loadingEl.hidden = false;
  if (errorEl) errorEl.hidden = true;

  try {
    const res = await fetchAvailablePaymentMethods();
    availableMethodsMeta = res.methods || {};

    const qrisAvail = Boolean(availableMethodsMeta?.qris?.available);
    const bankAvail = Boolean(availableMethodsMeta?.bank?.available);
    const ewalletAvail = Boolean(availableMethodsMeta?.ewallet?.available);

    const qrisTab = document.getElementById('tab-btn-qris');
    const bankTab = document.getElementById('tab-btn-bank');
    const ewalletTab = document.getElementById('tab-btn-ewallet');

    if (qrisTab) {
      qrisTab.disabled = !qrisAvail;
      qrisTab.hidden = !qrisAvail;
    }
    if (bankTab) {
      bankTab.disabled = !bankAvail;
      bankTab.hidden = !bankAvail;
    }
    if (ewalletTab) {
      ewalletTab.disabled = !ewalletAvail;
      ewalletTab.hidden = !ewalletAvail;
    }

    if (loadingEl) loadingEl.hidden = true;

    const hasAnyMethod = qrisAvail || bankAvail || ewalletAvail;
    if (!hasAnyMethod) {
      if (errorEl && errorText) {
        errorText.textContent =
          'Admin belum mengaktifkan QRIS, Transfer Bank, atau E-Wallet. Silakan coba muat ulang beberapa saat lagi.';
        errorEl.hidden = false;
      }
      return;
    }

    // Do NOT auto-select QRIS or generate QRIS until user explicitly clicks a payment method!
    if (promptEl) promptEl.hidden = false;
  } catch (err) {
    if (loadingEl) loadingEl.hidden = true;
    if (errorEl && errorText) {
      errorText.textContent =
        err.message || 'Server pembayaran sedang tidak terjangkau. Silakan coba muat ulang metode pembayaran.';
      errorEl.hidden = false;
    }
  }
}

function updateSubmitProofButtonState() {
  const btn = document.getElementById('submit-payment-proof-btn');
  if (!btn) return;
  btn.disabled = !uploadedProof || isSubmittingToBot || orderSentSuccessfully;
  if (orderSentSuccessfully) {
    btn.textContent = 'Bukti Sudah Terkirim ke Admin';
  } else if (isSubmittingToBot) {
    const pct = computeDeliveryProgressPercent(currentDeliverySteps);
    const activeItem = currentDeliverySteps.find((s) => s.status === 'active');
    if (activeItem?.id === 'upload') {
      btn.textContent = `Mengunggah Bukti Bayar (${pct}%)...`;
    } else if (activeItem?.id === 'admin_primary') {
      btn.textContent = `Mengirim Bukti ke WA Admin (${pct}%)...`;
    } else if (activeItem?.id === 'admin_receipt') {
      btn.textContent = `Mengirim Struk ke WA Admin (${pct}%)...`;
    } else if (activeItem?.id === 'customer_copy') {
      btn.textContent = `Mengirim Salinan ke WA Kamu (${pct}%)...`;
    } else {
      btn.textContent = `Mengirim ke WhatsApp Admin (${pct}%)...`;
    }
  } else {
    btn.textContent = 'Kirim Bukti & Konfirmasi ke Admin';
  }
}

async function dispatchOrderToBot({ isPayLater }) {
  if (!currentOrder || isSubmittingToBot) return;

  const proofErrorEl = document.getElementById('proof-error-msg');
  if (proofErrorEl) proofErrorEl.hidden = true;

  const customerPhone = getEffectiveCustomerPhone();
  if (!customerPhone) {
    if (isPayLater) {
      updateManualWhatsAppLinks();
      setDeliveryStatusCard({
        state: 'failed',
        title: 'Gagal Dikirim Otomatis oleh Bot',
        desc: 'Nomor WhatsApp pelanggan belum tersedia pada pesanan ini. Silakan kirim detail pesanan langsung melalui tombol manual di bawah.',
        showFallback: true,
      });
    } else if (proofErrorEl) {
      proofErrorEl.textContent = 'Masukkan nomor WhatsApp kamu terlebih dahulu (contoh: 085122936027).';
      proofErrorEl.hidden = false;
    }
    return;
  }

  if (!isPayLater && !uploadedProof?.dataUrl) {
    if (proofErrorEl) {
      proofErrorEl.textContent = 'Unggah foto atau screenshot bukti pembayaran terlebih dahulu.';
      proofErrorEl.hidden = false;
    }
    return;
  }

  currentDeliverySteps = createInitialDeliverySteps({ isPayLater, customerPhone });
  isSubmittingToBot = true;
  updateSubmitProofButtonState();
  updateManualWhatsAppLinks();

  setDeliveryStatusCard({
    state: 'sending',
    title: isPayLater ? 'Mengirim Pesanan Bayar Nanti...' : 'Mengirim Bukti Pembayaran...',
    desc: 'Pantau progres pengiriman real-time di bawah ini. Jangan tutup halaman hingga proses selesai.',
    showFallback: false,
  });

  renderDeliveryProgressContainers(currentDeliverySteps, {
    overallState: 'live',
    showInline: !isPayLater,
    showTopCard: true,
  });

  try {
    const payload = {
      orderCode: currentOrder.orderCode,
      brandName: currentOrder.brandName || 'Manifestore',
      customerName: currentOrder.customerName,
      customerPhone,
      paymentFlow: isPayLater ? 'pay_later' : 'pay_now',
      paymentMethodType: isPayLater ? 'pay_later' : activeMethod || 'qris',
      paymentMethodLabel: getActivePaymentMethodLabel(),
      whatsappNote: currentOrder.whatsappNote || '',
      items: currentOrder.cart.map((it) => ({
        productName: it.productName,
        variantName: it.variantName,
        quantity: it.quantity,
        price: it.price,
      })),
      totalAmount: Number(currentOrder.totals?.total || 0),
      totals: currentOrder.totals || {},
      proofImageDataUrl: isPayLater ? '' : uploadedProof.dataUrl,
      receiptImageDataUrl: receiptDataUrl || '',
    };

    const result = await submitStorefrontOrder(payload, {
      onUploadProgress: (upEvt) => {
        currentDeliverySteps = applyDeliveryUploadProgress(currentDeliverySteps, upEvt);
        updateSubmitProofButtonState();
        renderDeliveryProgressContainers(currentDeliverySteps, {
          overallState: 'live',
          showInline: !isPayLater,
          showTopCard: true,
        });
      },
      onProgress: (srvEvt) => {
        currentDeliverySteps = applyDeliveryServerEvent(currentDeliverySteps, srvEvt);
        updateSubmitProofButtonState();
        renderDeliveryProgressContainers(currentDeliverySteps, {
          overallState: 'live',
          showInline: !isPayLater,
          showTopCard: true,
        });
      },
    });

    currentDeliverySteps = reconcileDeliveryFinalResult(currentDeliverySteps, result);

    if (result?.adminDelivered) {
      const customerNote = result.customerDelivered
        ? `Salinan struk beserta status "Sedang Diproses Admin" sudah dikirim otomatis ke WhatsApp kamu (+${customerPhone}).`
        : `Pesanan sudah masuk ke Admin. Catatan: pengiriman salinan struk ke WhatsApp kamu tertunda, Admin akan segera menghubungimu.`;

      persistOrderDeliveredState({
        isPayLater,
        customerNote,
        deliverySteps: currentDeliverySteps,
      });
      enterOrderCompletedView({
        isPayLater,
        customerNote,
        deliverySteps: currentDeliverySteps,
      });
      showToast('Berhasil dikirim ke WhatsApp Admin!');
    } else {
      const reason =
        result?.adminError ||
        result?.message ||
        'Bot WhatsApp sedang tidak aktif atau mengalami gangguan sementara.';
      setDeliveryStatusCard({
        state: 'failed',
        title: 'Gagal Dikirim Otomatis oleh Bot',
        desc: `${reason} Silakan klik tombol di bawah untuk mengirim detail pesanan langsung ke WhatsApp Admin secara manual.`,
        showFallback: true,
        showSuccessActions: false,
      });
      renderDeliveryProgressContainers(currentDeliverySteps, {
        overallState: 'failed',
        showInline: !isPayLater,
        showTopCard: true,
      });
    }
  } catch (err) {
    currentDeliverySteps = reconcileDeliveryFinalResult(currentDeliverySteps, {
      ok: false,
      adminDelivered: false,
      error: err.message || 'Tidak dapat terhubung ke server bot.',
      deliverySteps: err?.payload?.deliverySteps || [],
    });
    setDeliveryStatusCard({
      state: 'failed',
      title: 'Gagal Dikirim Otomatis oleh Bot',
      desc: `${err.message || 'Tidak dapat terhubung ke server bot.'} Silakan gunakan tombol Kirim Manual ke WhatsApp Admin di bawah ini.`,
      showFallback: true,
      showSuccessActions: false,
    });
    renderDeliveryProgressContainers(currentDeliverySteps, {
      overallState: 'failed',
      showInline: !isPayLater,
      showTopCard: true,
    });
  } finally {
    isSubmittingToBot = false;
    updateSubmitProofButtonState();
    if (!orderSentSuccessfully) {
      const statusCard = document.getElementById('bot-delivery-status-card');
      statusCard?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  }
}

function wireInteractiveControls(order) {
  const isPayLater = Boolean(order.totals?.isPayLater);

  // Payment method tabs
  document.querySelectorAll('#payment-method-tabs [data-pay-method]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const method = btn.getAttribute('data-pay-method');
      if (!method || btn.disabled) return;
      selectPaymentMethod(method);
    });
  });

  // 2-Step switcher & CTA buttons (Bayar <-> Unggah Bukti)
  document.getElementById('step-btn-pay')?.addEventListener('click', () => {
    setPaymentStep('pay', { scroll: false });
  });
  document.getElementById('step-btn-proof')?.addEventListener('click', () => {
    setPaymentStep('proof', { scroll: false });
  });
  document.getElementById('go-to-proof-from-qris-btn')?.addEventListener('click', () => {
    setPaymentStep('proof', { scroll: true });
  });
  document.getElementById('go-to-proof-from-manual-btn')?.addEventListener('click', () => {
    setPaymentStep('proof', { scroll: true });
  });
  document.getElementById('sticky-go-to-proof-btn')?.addEventListener('click', () => {
    setPaymentStep('proof', { scroll: true });
  });
  document.getElementById('back-to-pay-step-btn')?.addEventListener('click', () => {
    setPaymentStep('pay', { scroll: false });
  });

  document.getElementById('retry-load-methods-btn')?.addEventListener('click', () => {
    initPayNowGateway();
  });

  document.getElementById('regenerate-qris-btn')?.addEventListener('click', () => {
    selectPaymentMethod('qris');
  });

  // Download Branded Dynamic QRIS PNG
  document.getElementById('download-qris-btn')?.addEventListener('click', async () => {
    if (!activeSession || activeSession.method !== 'qris' || !activeSession.qrImageDataUrl) {
      return;
    }
    if (isQrisExpired) {
      showToast('QRIS sudah kedaluwarsa. Klik Buat Ulang QRIS.');
      return;
    }
    const btn = document.getElementById('download-qris-btn');
    if (btn) btn.disabled = true;
    try {
      const expText = activeSession.expiresAt
        ? new Intl.DateTimeFormat('id-ID', {
            hour: '2-digit',
            minute: '2-digit',
            timeZoneName: 'short',
          }).format(new Date(activeSession.expiresAt))
        : '';
      const blob = await buildDownloadableQrisCardPng({
        qrImageDataUrl: activeSession.qrImageDataUrl,
        merchantName: activeSession.merchantName || order.brandName || 'Manifestore',
        merchantCity: activeSession.merchantCity || '',
        amountFormatted: formatRupiah(activeSession.amount),
        orderCode: order.orderCode,
        expiresAtText: expText,
        brandName: order.brandName || 'Manifestore',
      });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `qris-${String(order.orderCode || 'order').toLowerCase()}.png`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 4000);
      showToast('QRIS Dinamis (.png) berhasil diunduh!');
    } catch (err) {
      showToast(err.message || 'Gagal mengunduh QRIS. Kamu bisa screenshot halaman ini.');
    } finally {
      if (btn && !isQrisExpired) btn.disabled = false;
    }
  });

  // Copy Bank/E-Wallet number & exact amount
  document.getElementById('copy-account-number-btn')?.addEventListener('click', async () => {
    const number = selectedProviderOption?.accountNumber;
    if (!number) return;
    try {
      await navigator.clipboard.writeText(number);
      showToast(`Nomor ${selectedProviderOption.provider} berhasil disalin!`);
    } catch {
      showToast('Gagal menyalin otomatis. Silakan salin manual.');
    }
  });

  document.getElementById('copy-exact-amount-btn')?.addEventListener('click', async () => {
    const amount = String(Math.round(Number(order.totals?.total || 0)));
    try {
      await navigator.clipboard.writeText(amount);
      showToast(`Nominal ${formatRupiah(Number(amount))} disalin!`);
    } catch {
      showToast('Gagal menyalin otomatis.');
    }
  });

  // Proof of Payment upload handler
  const proofInput = document.getElementById('proof-file-input');
  const dropzone = document.getElementById('proof-dropzone');
  const previewCard = document.getElementById('proof-preview-card');
  const previewImg = document.getElementById('proof-preview-img');
  const previewName = document.getElementById('proof-preview-name');
  const previewSize = document.getElementById('proof-preview-size');
  const proofErrorEl = document.getElementById('proof-error-msg');

  proofInput?.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    if (proofErrorEl) proofErrorEl.hidden = true;

    try {
      const compressed = await compressProofImageFile(file);
      uploadedProof = compressed;
      if (previewImg) previewImg.src = compressed.dataUrl;
      if (previewName) previewName.textContent = compressed.fileName;
      if (previewSize) previewSize.textContent = `${compressed.sizeKb} KB · Siap dikirim`;
      if (previewCard) previewCard.hidden = false;
      if (dropzone) dropzone.hidden = true;
      document.getElementById('step-btn-proof')?.classList.add('is-ready');
      updateSubmitProofButtonState();
    } catch (err) {
      uploadedProof = null;
      if (proofErrorEl) {
        proofErrorEl.textContent = err.message || 'Gagal membaca file bukti pembayaran.';
        proofErrorEl.hidden = false;
      }
      document.getElementById('step-btn-proof')?.classList.remove('is-ready');
      updateSubmitProofButtonState();
    }
  });

  document.getElementById('clear-proof-btn')?.addEventListener('click', () => {
    uploadedProof = null;
    if (proofInput) proofInput.value = '';
    if (previewImg) previewImg.src = '';
    if (previewCard) previewCard.hidden = true;
    if (dropzone) dropzone.hidden = false;
    if (proofErrorEl) proofErrorEl.hidden = true;
    document.getElementById('step-btn-proof')?.classList.remove('is-ready');
    updateSubmitProofButtonState();
  });

  document.getElementById('submit-payment-proof-btn')?.addEventListener('click', () => {
    dispatchOrderToBot({ isPayLater: false });
  });

  document.getElementById('retry-bot-send-btn')?.addEventListener('click', () => {
    dispatchOrderToBot({ isPayLater });
  });

  // Manual WhatsApp fallback (ONLY shown on confirmed bot failure) triggers receipt download
  const handleManualWaClick = () => {
    updateManualWhatsAppLinks();
    triggerReceiptDownload();
    copyReceiptPngInBackground();
    showToast('Struk diunduh otomatis — membuka WhatsApp Admin...');
  };
  document.getElementById('manual-whatsapp-fallback-btn')?.addEventListener('click', handleManualWaClick);

  // Clear finished order when returning to catalog for a new order
  document.getElementById('delivery-new-order-btn')?.addEventListener('click', () => {
    clearPendingOrderStorage();
  });

  const copyBtn = document.getElementById('copy-order-btn');
  copyBtn?.addEventListener('click', async () => {
    updateManualWhatsAppLinks();
    if (!orderCaption) return;
    try {
      await navigator.clipboard.writeText(orderCaption);
      copyBtn.textContent = 'Teks Tersalin';
      showToast('Rincian pesanan disalin ke clipboard');
    } catch {
      showToast('Salin teks gagal, gunakan tombol Unduh Struk.');
    }
  });
}

async function initOrderPage() {
  const siteCtx = resolveSiteContext({ isToolsPage: false });
  applyDomainPwaMeta(siteCtx);
  const initialDisplayBrand = resolveDisplayBrand({}, siteCtx);
  document.title = `Pembayaran & Konfirmasi Pesanan — ${initialDisplayBrand.name}`;
  const initNameEl = document.getElementById('header-brand-name');
  if (initNameEl) initNameEl.textContent = initialDisplayBrand.name;
  const storeHomeHref = buildStoreUrl(siteCtx);
  document.querySelectorAll('a[href="./index.html"]').forEach((a) => {
    a.setAttribute('href', storeHomeHref);
  });

  loadTheme();
  applyTheme();

  document.getElementById('theme-toggle-btn')?.addEventListener('click', () => {
    activeTheme = activeTheme === 'dark' ? 'light' : 'dark';
    try {
      localStorage.setItem(THEME_STORAGE_KEY, activeTheme);
    } catch {
      // Ignore
    }
    applyTheme();
  });

  const emptyView = document.getElementById('order-empty-state');
  const readyView = document.getElementById('order-ready-view');

  const order = loadPendingOrder();
  if (!order) {
    if (emptyView) emptyView.hidden = false;
    if (readyView) readyView.hidden = true;
    return;
  }

  currentOrder = order;
  if (emptyView) emptyView.hidden = true;
  if (readyView) readyView.hidden = false;

  renderOrderDetails(order);
  wireInteractiveControls(order);

  const isPayLater = Boolean(order.totals?.isPayLater);

  // If this order was already delivered to Admin (e.g. user refreshed tab), keep only the clean success view
  if (order.deliveredToAdmin) {
    enterOrderCompletedView({
      isPayLater: Boolean(order.deliveredSummary?.isPayLater ?? isPayLater),
      customerNote: String(order.deliveredSummary?.customerNote || ''),
      deliverySteps: order.deliveredSummary?.deliverySteps || null,
    });
    return;
  }

  if (!isPayLater) {
    initPayNowGateway();
  }

  // Generate receipt image first so Pay Later auto-dispatch includes the crisp receipt JPG
  try {
    const createdAt = order.createdAt ? new Date(order.createdAt) : new Date();
    const receiptBrandName = order.brandName || initialDisplayBrand.name;
    const receipt = await generateReceiptImage({
      orderCode: order.orderCode,
      brandName: receiptBrandName,
      footerText: initialDisplayBrand.footerText,
      customerName: order.customerName,
      whatsappNote: order.whatsappNote || '',
      paymentOption: order.paymentOption,
      cart: order.cart,
      totals: order.totals,
      createdAt: Number.isNaN(createdAt.getTime()) ? new Date() : createdAt,
    });

    receiptObjectUrl = receipt.objectUrl;
    receiptFileName = receipt.fileName;
    getPngBlobFn = receipt.getPngBlob;
    receiptDataUrl = await blobToDataUrl(receipt.blob).catch(() => '');

    const sizeEl = document.getElementById('order-receipt-size');
    if (sizeEl) sizeEl.textContent = `${receipt.sizeKb} KB · JPG`;

    const imgEl = document.getElementById('order-receipt-img');
    const loadingEl = document.getElementById('receipt-loading-text');
    if (imgEl) {
      imgEl.src = receipt.objectUrl;
      imgEl.alt = `Struk belanja ${receiptBrandName} ${order.orderCode}`;
      imgEl.hidden = false;
    }
    if (loadingEl) loadingEl.hidden = true;

    const dlBtn = document.getElementById('download-receipt-btn');
    if (dlBtn) {
      dlBtn.href = receipt.objectUrl;
      dlBtn.download = receipt.fileName;
    }
  } catch {
    const loadingEl = document.getElementById('receipt-loading-text');
    if (loadingEl) {
      loadingEl.textContent = 'Struk gambar gagal dirender. Kamu tetap dapat melanjutkan konfirmasi pesanan.';
    }
  }

  // If Bayar Nanti, dispatch automatically via WhatsApp Bot right away!
  if (isPayLater) {
    dispatchOrderToBot({ isPayLater: true });
  }

  window.addEventListener('pagehide', () => {
    stopQrisCountdown();
    if (receiptObjectUrl) {
      try {
        URL.revokeObjectURL(receiptObjectUrl);
      } catch {
        // Ignore
      }
    }
  });

  loadCatalogData({ allowLocalPreview: true })
    .then((loaded) => {
      const brand = normalizeBrandConfig(loaded?.data?.brand || {});
      const resolvedCtx = resolveSiteContext({ isToolsPage: false, storeAccess: brand.storeAccess });
      const display = resolveDisplayBrand(brand, resolvedCtx);
      const logoEl = document.getElementById('header-brand-logo');
      if (logoEl && brand.logo) logoEl.src = brand.logo;
      const nameEl = document.getElementById('header-brand-name');
      if (nameEl) nameEl.textContent = display.name;
      const taglineEl = document.getElementById('header-brand-tagline');
      if (taglineEl) taglineEl.textContent = display.tagline;
      document.title = `Pembayaran & Konfirmasi Pesanan — ${display.name}`;
    })
    .catch(() => {});

  initPerformanceClass();
}

initOrderPage();
