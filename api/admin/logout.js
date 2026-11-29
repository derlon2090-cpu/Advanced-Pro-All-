import { clearSession } from "../../lib/admin-auth.js";
import { enforceAdminHost } from "../../lib/host-routing.js";
import { guardAdminRequest, isCrossOriginAdminRequest } from '../../lib/admin-security.js';

export default async function handler(request, response) {
  if (enforceAdminHost(request, response)) return;
  if (!await guardAdminRequest(request, response)) return;
  if (request.method !== "POST") return response.status(405).json({ message: "الطريقة غير مسموحة." });
  if (isCrossOriginAdminRequest(request)) return response.status(403).json({ message: "طلب غير مسموح." });
  clearSession(response);
  return response.status(200).json({ ok: true });
}
