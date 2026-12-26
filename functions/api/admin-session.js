import { handleAdminSessionRequest } from '../_lib/admin-session-core.js';

export async function onRequest(context) {
  return handleAdminSessionRequest(context.request, context.env || {});
}
