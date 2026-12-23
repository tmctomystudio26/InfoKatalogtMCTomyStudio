/**
 * Cloudflare Pages Edge Function: /api/music-admin
 */

import { handleMusicAdminRequest } from '../_lib/music-admin-core.js';

export async function onRequest(context) {
  return handleMusicAdminRequest(context.request, context.env || {});
}
