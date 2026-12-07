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

export function createInitialDeliverySteps({ isPayLater = false, customerPhone = '' } = {}) {
  const cleanPhone = String(customerPhone || '').replace(/[^\d]/g, '');
  const phoneLabel = cleanPhone ? ` (+${cleanPhone})` : '';
  if (isPayLater) {
    return [
      {
        id: 'upload',
        label: 'Mengunggah Data Pesanan & Struk ke Server Bot',
        status: 'active',
        detail: 'Menyiapkan pengiriman data pesanan Bayar Nanti...',
      },
      {
        id: 'admin_primary',
        label: 'Mengirim Pesanan & Gambar Struk ke WhatsApp Admin',
        status: 'pending',
        detail: 'Menunggu proses unggah ke server selesai...',
      },
      {
        id: 'customer_copy',
        label: `Mengirim Salinan Struk ke WhatsApp Kamu${phoneLabel}`,
        status: 'pending',
        detail: 'Menunggu konfirmasi terkirim ke WhatsApp Admin...',
      },
    ];
  }

  return [
    {
      id: 'upload',
      label: 'Mengunggah Screenshot Bukti Bayar & Data Pesanan',
      status: 'active',
      detail: 'Menyiapkan unggahan foto bukti pembayaran (0%)...',
    },
    {
      id: 'admin_primary',
      label: 'Mengirim Rincian Pesanan & Screenshot Bukti ke WhatsApp Admin',
      status: 'pending',
      detail: 'Menunggu proses unggah ke server selesai...',
    },
    {
      id: 'admin_receipt',
      label: 'Meneruskan Gambar Struk Digital ke WhatsApp Admin',
      status: 'pending',
      detail: 'Menunggu bukti pembayaran utama diterima Admin...',
    },
    {
      id: 'customer_copy',
      label: `Mengirim Salinan Struk & Status ke WhatsApp Kamu${phoneLabel}`,
      status: 'pending',
      detail: 'Menunggu pengiriman ke WhatsApp Admin selesai...',
    },
  ];
}

export function applyDeliveryUploadProgress(steps, { loaded = 0, total = 0, percent = 0 } = {}) {
  const safePct = Math.max(0, Math.min(100, Math.round(percent)));
  const kbLoaded = loaded > 0 ? Math.max(1, Math.round(loaded / 1024)) : 0;
  const kbTotal = total > 0 ? Math.max(kbLoaded, Math.round(total / 1024)) : 0;
  const sizeHint = kbTotal > 0 ? ` (${kbLoaded}/${kbTotal} KB)` : '';

  return (Array.isArray(steps) ? steps : []).map((item) => {
    if (item.id !== 'upload') return { ...item };
    if (item.status === 'done' || item.status === 'failed') return { ...item };
    return {
      ...item,
      status: 'active',
      uploadPercent: safePct,
      detail:
        safePct >= 100
          ? `Unggahan selesai${sizeHint}. Menunggu verifikasi server bot...`
          : `Mengunggah ke server bot: ${safePct}%${sizeHint}...`,
    };
  });
}

export function applyDeliveryServerEvent(steps, event = {}) {
  const stepKey = String(event.step || '').trim();
  const status = String(event.status || '').trim();
  const detail = String(event.detail || '').trim();
  if (!stepKey || !status) return Array.isArray(steps) ? steps.map((s) => ({ ...s })) : [];

  return (Array.isArray(steps) ? steps : []).map((item) => {
    // Server 'validate' step maps to client 'upload' milestone completing
    if (stepKey === 'validate' && item.id === 'upload') {
      return {
        ...item,
        status: status === 'failed' ? 'failed' : 'done',
        uploadPercent: 100,
        detail: detail || item.detail,
      };
    }
    if (item.id === stepKey) {
      return {
        ...item,
        status,
        detail: detail || item.detail,
      };
    }
    return { ...item };
  });
}

export function reconcileDeliveryFinalResult(steps, result = {}) {
  const serverSteps = Array.isArray(result?.deliverySteps) ? result.deliverySteps : [];
  let next = Array.isArray(steps) ? steps.map((s) => ({ ...s })) : [];

  for (const s of serverSteps) {
    next = applyDeliveryServerEvent(next, s);
  }

  const adminOk = Boolean(result?.adminDelivered);
  const receiptOk = Boolean(result?.adminReceiptDelivered ?? adminOk);
  const custOk = Boolean(result?.customerDelivered);

  return next.map((item) => {
    if (item.id === 'upload') {
      return {
        ...item,
        status: result?.ok === false && item.status !== 'done' ? 'failed' : 'done',
        uploadPercent: 100,
      };
    }
    if (item.id === 'admin_primary') {
      if (adminOk) {
        return {
          ...item,
          status: 'done',
          detail:
            item.status === 'done' && item.detail
              ? item.detail
              : 'Rincian pesanan & bukti pembayaran berhasil diterima WhatsApp Admin.',
        };
      }
      return {
        ...item,
        status: 'failed',
        detail:
          result?.adminError ||
          result?.error ||
          (item.status === 'failed' ? item.detail : 'Gagal mengirim ke WhatsApp Admin.'),
      };
    }
    if (item.id === 'admin_receipt') {
      if (!adminOk) {
        return {
          ...item,
          status: 'skipped',
          detail: 'Dilewati karena pengiriman utama ke WhatsApp Admin gagal.',
        };
      }
      return {
        ...item,
        status: receiptOk ? 'done' : 'warning',
        detail:
          item.status === 'done' || item.status === 'warning'
            ? item.detail
            : receiptOk
              ? 'Gambar struk digital berhasil diteruskan ke WhatsApp Admin.'
              : 'Bukti utama sudah masuk ke Admin (lampiran struk sekunder tertunda).',
      };
    }
    if (item.id === 'customer_copy') {
      if (!adminOk) {
        return {
          ...item,
          status: 'skipped',
          detail: 'Menunggu pesanan berhasil terkirim ke WhatsApp Admin terlebih dahulu.',
        };
      }
      return {
        ...item,
        status: custOk ? 'done' : 'warning',
        detail:
          item.status === 'done' || item.status === 'warning'
            ? item.detail
            : custOk
              ? 'Salinan struk & status pesanan terkirim ke WhatsApp kamu.'
              : result?.customerError || 'Pesanan sudah masuk ke Admin (salinan ke nomor kamu tertunda).',
      };
    }
    return item;
  });
}

export function computeDeliveryProgressPercent(steps = []) {
  if (!Array.isArray(steps) || steps.length === 0) return 0;
  const weightPerStep = 100 / steps.length;
  let total = 0;

  for (const s of steps) {
    if (s.status === 'done' || s.status === 'warning') {
      total += weightPerStep;
    } else if (s.status === 'active') {
      if (s.id === 'upload' && typeof s.uploadPercent === 'number') {
        total += weightPerStep * Math.min(0.95, Math.max(0.08, s.uploadPercent / 100));
      } else {
        total += weightPerStep * 0.45;
      }
    }
  }
  return Math.max(4, Math.min(100, Math.round(total)));
}

export function submitStorefrontOrder(payload, { onUploadProgress, onProgress } = {}) {
  const base = resolvePaymentApiBase();
  const url = `${base}/api/storefront/orders/submit?stream=1`;
  const bodyStr = JSON.stringify(payload);

  if (typeof XMLHttpRequest === 'undefined') {
    return fetchJsonWithTimeout(
      url,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/x-ndjson, application/json',
        },
        body: bodyStr,
      },
      35000
    );
  }

  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', url, true);
    xhr.setRequestHeader('Content-Type', 'application/json');
    xhr.setRequestHeader('Accept', 'application/x-ndjson, application/json');
    xhr.timeout = 40000;

    let processedIndex = 0;
    let finalResult = null;
    let streamError = null;

    const parseIncomingLines = (flushRemaining = false) => {
      const text = xhr.responseText || '';
      const slice = text.slice(processedIndex);
      if (!slice) return;

      const lines = slice.split('\n');
      const completeLines = flushRemaining ? lines : lines.slice(0, -1);
      if (!flushRemaining) {
        const lastNewlineIdx = text.lastIndexOf('\n');
        if (lastNewlineIdx >= processedIndex) {
          processedIndex = lastNewlineIdx + 1;
        }
      } else {
        processedIndex = text.length;
      }

      for (const rawLine of completeLines) {
        const line = rawLine.trim();
        if (!line) continue;
        try {
          const evt = JSON.parse(line);
          if (evt.type === 'progress') {
            if (typeof onProgress === 'function') {
              onProgress(evt);
            }
          } else if (evt.type === 'result') {
            finalResult = evt.data;
          } else if (evt.type === 'error') {
            streamError = evt;
          } else if (typeof evt.ok === 'boolean' && !evt.type) {
            // Fallback if server responded with plain single-line JSON
            finalResult = evt;
          }
        } catch {
          // Ignore partial or non-NDJSON chunks until onload
        }
      }
    };

    if (xhr.upload && typeof onUploadProgress === 'function') {
      xhr.upload.onprogress = (e) => {
        const total = e.lengthComputable && e.total > 0 ? e.total : bodyStr.length;
        const loaded = e.loaded || 0;
        const percent = total > 0 ? Math.min(100, Math.round((loaded / total) * 100)) : 50;
        onUploadProgress({ loaded, total, percent });
      };
    }

    xhr.onprogress = () => {
      parseIncomingLines(false);
    };

    xhr.onload = () => {
      parseIncomingLines(true);

      if (streamError) {
        const err = new Error(streamError.error || 'Gagal memproses pengiriman pesanan.');
        err.payload = streamError;
        reject(err);
        return;
      }

      if (finalResult) {
        if (xhr.status >= 400 || finalResult.ok === false) {
          const err = new Error(finalResult.error || `Server pembayaran merespons HTTP ${xhr.status}.`);
          err.status = xhr.status;
          err.payload = finalResult;
          reject(err);
          return;
        }
        resolve(finalResult);
        return;
      }

      // Fallback full JSON parse if server didn't stream NDJSON
      try {
        const parsed = xhr.responseText ? JSON.parse(xhr.responseText) : {};
        if (xhr.status >= 400 || parsed.ok === false) {
          const err = new Error(parsed.error || `Server pembayaran merespons HTTP ${xhr.status}.`);
          err.status = xhr.status;
          err.payload = parsed;
          reject(err);
          return;
        }
        resolve(parsed);
      } catch {
        reject(new Error('Respons server pengiriman tidak valid.'));
      }
    };

    xhr.onerror = () => {
      reject(new Error('Gagal terhubung ke server bot WhatsApp. Periksa koneksi internet kamu.'));
    };

    xhr.ontimeout = () => {
      reject(new Error('Waktu pengiriman ke server bot habis. Silakan coba lagi atau gunakan Kirim Manual.'));
    };

    xhr.send(bodyStr);
  });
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
