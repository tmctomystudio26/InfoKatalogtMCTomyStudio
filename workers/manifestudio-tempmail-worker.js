/**
 * Manifestudio Temp Mail — Cloudflare Email Routing Worker + Auto-Cleanup Cron
 *
 * Panduan Deploy di Cloudflare Dashboard (Gratis $0):
 *  1. Tambahkan domain `myrantau.my.id` ke akun Cloudflare yang sama (arahkan Nameserver ke Cloudflare).
 *  2. Buat D1 Database baru:
 *       Workers & Pages -> D1 SQL Database -> Create -> nama: `manifestudio-tempmail`
 *     Lalu buka tab Console pada D1 tersebut dan jalankan isi file `workers/tempmail-schema.sql`.
 *  3. Buat Worker baru:
 *       Workers & Pages -> Create -> Create Worker -> nama: `manifestudio-tempmail-worker`
 *     Salin seluruh file ini + fungsi `js/tempmail-logic.js` (atau deploy via Wrangler dengan binding di bawah).
 *  4. Bindings pada Worker & Cloudflare Pages (`infokatalogtmctomystudio`):
 *       - D1 Database -> Variable name: `TEMPMAIL_DB` -> pilih `manifestudio-tempmail`
 *       - (Opsional Variable) `TEMPMAIL_DOMAIN` = `myrantau.my.id`
 *  5. Aktifkan Email Routing di domain `myrantau.my.id`:
 *       Email -> Email Routing -> Routing rules -> Catch-all address -> Action: Send to a Worker -> `manifestudio-tempmail-worker`
 *  6. Tambahkan Cron Trigger (pembersihan otomatis > 14 hari):
 *       Worker -> Settings -> Triggers -> Cron Triggers -> `0 * * * *` (setiap jam)
 *
 * Catatan: Worker ini HANYA MENERIMA email (receive-only) & HANYA menyimpan email untuk alamat aktif
 * yang sudah dibuat pengunjung melalui Manifestudio agar kuota D1 gratis tidak penuh oleh spam acak.
 */

import { ingestIncomingEmail, purgeExpiredTempMail } from '../functions/_lib/tempmail-core.js';
import { TEMPMAIL_CONSTANTS, parseAllowedDomains } from '../js/tempmail-logic.js';

async function readStreamToText(stream, maxBytes = TEMPMAIL_CONSTANTS.maxMessageBytes) {
  if (!stream || typeof stream.getReader !== 'function') return '';
  const reader = stream.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (total < maxBytes) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value) continue;
      const remaining = maxBytes - total;
      const slice = value.byteLength > remaining ? value.slice(0, remaining) : value;
      chunks.push(slice);
      total += slice.byteLength;
      if (total >= maxBytes) {
        await reader.cancel().catch(() => {});
        break;
      }
    }
  } finally {
    reader.releaseLock?.();
  }
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const ch of chunks) {
    combined.set(ch, offset);
    offset += ch.byteLength;
  }
  return new TextDecoder('utf-8', { fatal: false }).decode(combined);
}

export default {
  async email(message, env, ctx) {
    const recipient = String(message?.to || '').trim().toLowerCase();
    const db = env?.TEMPMAIL_DB;
    if (!db) {
      console.error('[tempmail] TEMPMAIL_DB binding missing for recipient:', recipient);
      return;
    }
    const domains = parseAllowedDomains(env?.TEMPMAIL_DOMAINS || '', env?.TEMPMAIL_DOMAIN || '');
    try {
      const rawEmail = await readStreamToText(message?.raw, TEMPMAIL_CONSTANTS.maxMessageBytes);
      const res = await ingestIncomingEmail(db, { recipient, rawEmail, domains });
      console.log('[tempmail] email processed:', JSON.stringify({ recipient, domains, rawLen: rawEmail.length, ...res }));
    } catch (err) {
      console.error('[tempmail] email failed:', recipient, err?.message || String(err));
      throw err;
    }
    void ctx;
  },

  async scheduled(_event, env, ctx) {
    const db = env?.TEMPMAIL_DB;
    if (!db) {
      console.error('[tempmail] scheduled purge skipped: TEMPMAIL_DB missing');
      return;
    }
    const task = purgeExpiredTempMail(db)
      .then((res) => console.log('[tempmail] purge done:', JSON.stringify(res)))
      .catch((err) => console.error('[tempmail] purge failed:', err?.message || String(err)));
    if (ctx && typeof ctx.waitUntil === 'function') {
      ctx.waitUntil(task);
    } else {
      await task;
    }
  },

  async fetch(_request, env) {
    const domains = parseAllowedDomains(env?.TEMPMAIL_DOMAINS || '', env?.TEMPMAIL_DOMAIN || '');
    return new Response(
      JSON.stringify({ ok: true, service: 'manifestudio-tempmail-worker', mode: 'receive-only', domains }),
      {
        status: 200,
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
      }
    );
  },
};
