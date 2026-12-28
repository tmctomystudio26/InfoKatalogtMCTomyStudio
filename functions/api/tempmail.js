/**
 * Cloudflare Pages Edge Function: /api/tempmail
 */

import { handleTempMailRequest } from '../_lib/tempmail-core.js';

export async function onRequest(context) {
  return handleTempMailRequest(context.request, context.env || {});
}
