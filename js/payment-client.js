/**
 * Storefront Payment & Bot Order Delivery API Client
 * Fetches dynamic QRIS / Bank / E-Wallet sessions on-demand from the separate encrypted
 * bot server (https://bot.manifestore.my.id) so NO static QRIS or account numbers are
 * ever hardcoded or exposed in storefront code.
 */

const PRODUCTION_PAYMENT_API = 'https://bot.manifestore.my.id';
const REQUEST_TIMEOUT_MS = 25000;
const ALLOWED_IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);
const MAX_RAW_UPLOAD_BYTES = 8 * 1024 * 1024; // 8 MB raw file before client canvas compression

export function resolvePaymentApiBase(loc = window.location) {
  const host = String(loc?.hostname || '').toLowerCase();
  const isLocalPreview =
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host.endsWith('.run.app') ||
    host.endsWith('.web.app');
  if (isLocalPreview) {
    return `${loc.origin}/bot-panel`;
  }
  return PRODUCTION_PAYMENT_API;
}

async function fetchJsonWithTimeout(url, options = {}, timeoutMs = REQUEST_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      ...options,
      signal: controller.signal,
      cache: 'no-store',
    });
    const text = await res.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      data = { ok: false, error: 'Respons server pembayaran tidak valid.' };
    }
    if (!res.ok) {
      const err = new Error(data?.error || `Server pembayaran merespons HTTP ${res.status}.`);
      err.status = res.status;
      err.payload = data;
      throw err;
    }
    return data;
  } catch (err) {
    if (err?.name === 'AbortError') {
      throw new Error('Koneksi ke server pembayaran melebihi batas waktu. Coba lagi atau gunakan Kirim Manual.');
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchAvailablePaymentMethods() {
  const base = resolvePaymentApiBase();
  return fetchJsonWithTimeout(`${base}/api/storefront/payment-methods`, {
    method: 'GET',
    headers: { Accept: 'application/json' },
  }, 15000);
}

export async function createPaymentSession({ method, orderCode, amount, providerId = '' }) {
  const base = resolvePaymentApiBase();
  return fetchJsonWithTimeout(`${base}/api/storefront/payment-session`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify({
      method,
      orderCode,
      amount,
      providerId,
    }),
  }, 18000);
}

export async function submitStorefrontOrder(payload) {
  const base = resolvePaymentApiBase();
  return fetchJsonWithTimeout(`${base}/api/storefront/orders/submit`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify(payload),
  }, 30000);
}

export function blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    if (!blob) {
      resolve('');
      return;
    }
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error('Gagal membaca gambar struk.'));
    reader.readAsDataURL(blob);
  });
}

function loadImageElement(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('File gambar tidak dapat dibaca. Pastikan format JPG, PNG, atau WebP valid.'));
    img.src = src;
  });
}

/**
 * Validates and re-encodes uploaded payment proof through HTML5 Canvas.
 * Stripping EXIF metadata & re-encoding guarantees clean binary JPEG/PNG and blocks
 * polyglot/SVG payloads before upload.
 */
export async function compressProofImageFile(file) {
  if (!file) {
    throw new Error('Pilih file bukti pembayaran terlebih dahulu.');
  }
  if (!ALLOWED_IMAGE_TYPES.has(file.type)) {
    throw new Error('Format bukti pembayaran harus berupa gambar JPG, PNG, atau WebP.');
  }
  if (file.size > MAX_RAW_UPLOAD_BYTES) {
    throw new Error('Ukuran gambar terlalu besar (maksimal 8 MB).');
  }

  const objectUrl = URL.createObjectURL(file);
  try {
    const img = await loadImageElement(objectUrl);
    const maxDim = 1600;
    const scale = Math.min(1, maxDim / Math.max(img.naturalWidth || 1, img.naturalHeight || 1));
    const width = Math.max(1, Math.round((img.naturalWidth || 800) * scale));
    const height = Math.max(1, Math.round((img.naturalHeight || 800) * scale));

    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, width, height);
    ctx.drawImage(img, 0, 0, width, height);

    const dataUrl = canvas.toDataURL('image/jpeg', 0.84);
    const estimatedBytes = Math.round(((dataUrl.length - dataUrl.indexOf(',') - 1) * 3) / 4);
    if (estimatedBytes > 3.8 * 1024 * 1024) {
      throw new Error('Hasil kompresi gambar masih terlalu besar. Gunakan screenshot yang lebih kecil.');
    }

    return {
      dataUrl,
      width,
      height,
      sizeKb: Math.max(1, Math.round(estimatedBytes / 1024)),
      fileName: file.name || 'bukti-pembayaran.jpg',
    };
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

/**
 * Builds a clean, scannable branded QRIS PNG card with generous quiet zone
 * so customers can click "Unduh QRIS (.png)" and scan directly from gallery in
 * GoPay, OVO, DANA, ShopeePay, BCA, SeaBank, BRI, Mandiri, etc.
 */
export async function buildDownloadableQrisCardPng({
  qrImageDataUrl,
  merchantName = 'Manifestore',
  merchantCity = '',
  amountFormatted = 'Rp0',
  orderCode = '',
  expiresAtText = '',
  brandName = 'Manifestore',
}) {
  const qrImg = await loadImageElement(qrImageDataUrl);
  const width = 640;
  const height = 840;
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  const sans = '"Plus Jakarta Sans", system-ui, -apple-system, sans-serif';
  const mono = '"JetBrains Mono", ui-monospace, monospace';

  // Crisp light card background
  ctx.fillStyle = '#FFFFFF';
  ctx.fillRect(0, 0, width, height);

  // Header band
  ctx.fillStyle = '#0F172A';
  ctx.fillRect(0, 0, width, 134);
  ctx.fillStyle = '#2563EB';
  ctx.fillRect(0, 0, width, 6);

  ctx.fillStyle = '#93C5FD';
  ctx.font = `700 13px ${sans}`;
  ctx.textAlign = 'center';
  ctx.fillText('QRIS DINAMIS OTOMATIS · NOMINAL PAS', width / 2, 42);

  ctx.fillStyle = '#FFFFFF';
  ctx.font = `800 24px ${sans}`;
  ctx.fillText(String(merchantName || brandName || 'MANIFESTORE').slice(0, 34), width / 2, 78);

  if (merchantCity) {
    ctx.fillStyle = '#CBD5E1';
    ctx.font = `500 14px ${sans}`;
    ctx.fillText(String(merchantCity).slice(0, 34), width / 2, 108);
  }

  // Exact amount box
  ctx.fillStyle = '#F8FAFC';
  ctx.strokeStyle = '#CBD5E1';
  ctx.lineWidth = 1.5;
  ctx.fillRect(52, 158, width - 104, 86);
  ctx.strokeRect(52, 158, width - 104, 86);

  ctx.fillStyle = '#475569';
  ctx.font = `600 13px ${sans}`;
  ctx.fillText('TOTAL TAGIHAN (TANPA KODE UNIK)', width / 2, 185);

  ctx.fillStyle = '#0F172A';
  ctx.font = `800 32px ${mono}`;
  ctx.fillText(amountFormatted, width / 2, 228);

  // QRIS box with generous white quiet zone
  const qrSize = 408;
  const qrX = Math.round((width - qrSize) / 2);
  const qrY = 270;
  ctx.fillStyle = '#FFFFFF';
  ctx.fillRect(qrX - 18, qrY - 18, qrSize + 36, qrSize + 36);
  ctx.strokeStyle = '#E2E8F0';
  ctx.lineWidth = 2;
  ctx.strokeRect(qrX - 18, qrY - 18, qrSize + 36, qrSize + 36);
  ctx.drawImage(qrImg, qrX, qrY, qrSize, qrSize);

  // Order code & expiry info
  ctx.fillStyle = '#0F172A';
  ctx.font = `700 15px ${mono}`;
  ctx.fillText(`ORDER: ${orderCode}`, width / 2, 728);

  if (expiresAtText) {
    ctx.fillStyle = '#B45309';
    ctx.font = `600 14px ${sans}`;
    ctx.fillText(`Berlaku hingga ${expiresAtText}`, width / 2, 756);
  }

  ctx.fillStyle = '#64748B';
  ctx.font = `500 13px ${sans}`;
  ctx.fillText('Scan dari galeri pakai GoPay, DANA, OVO, ShopeePay, atau Mobile Banking', width / 2, 792);
  ctx.fillText(`Setelah bayar, unggah bukti di halaman pesanan ${brandName}`, width / 2, 814);

  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (!blob) {
        reject(new Error('Gagal membuat file PNG QRIS.'));
        return;
      }
      resolve(blob);
    }, 'image/png');
  });
}
