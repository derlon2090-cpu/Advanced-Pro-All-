import { allowedAdmin, configured, setSession, supabaseConfig } from "../../lib/admin-auth.js";
import { enforceAdminHost } from "../../lib/host-routing.js";
import { adminSecurityRpc, adminSecurityUnavailable, describeAdminLogin, guardAdminRequest, isCrossOriginAdminRequest, rejectBannedAdmin, sendAdminBanTelegram } from "../../lib/admin-security.js";

export default async function handler(request, response) {
  if (enforceAdminHost(request, response)) return;
  const identity = await guardAdminRequest(request, response, { issueBrowser: request.method === "POST" && !isCrossOriginAdminRequest(request) });
  if (!identity) return;
  if (request.method !== "POST") return response.status(405).json({ message: "الطريقة غير مسموحة." });
  if (isCrossOriginAdminRequest(request)) return response.status(403).json({ message: "طلب غير مسموح." });
  if (!configured()) return response.status(503).json({ message: "لم تُضبط بيانات Supabase أو قائمة المشرفين بعد." });
  const { email, password } = request.body || {};
  if (typeof email !== "string" || email.length > 254 || !email.trim() ||
      typeof password !== "string" || password.length > 4096 || !password) {
    return response.status(400).json({ message: "بيانات الدخول غير مكتملة." });
  }
  const supabase = supabaseConfig();
  try {
    const auth = await fetch(`${supabase.url}/auth/v1/token?grant_type=password`, {
      method: "POST", headers: { apikey: supabase.key, "content-type": "application/json" },
      body: JSON.stringify({ email: email.trim(), password }), signal: AbortSignal.timeout(7000),
    });
    const body = await auth.json().catch(() => ({}));
    if (auth.status === 429) return response.status(429).json({ message: "تعذر تسجيل الدخول مؤقتًا. حاول بعد قليل." });
    if (!auth.ok && ![400, 401, 403, 422].includes(auth.status)) return adminSecurityUnavailable(response);
    if (auth.ok && (typeof body.access_token !== 'string' || typeof body.user?.email !== 'string')) {
      return adminSecurityUnavailable(response);
    }
    const failed = !auth.ok || !allowedAdmin(body.user.email);
    const details = describeAdminLogin(request);
    const [attempt] = await adminSecurityRpc('record_admin_login', { ...identity, ...details, p_failed: failed });
    if (attempt.banned) {
      if (attempt.incident_id) await sendAdminBanTelegram(identity, details, attempt.incident_at);
      return rejectBannedAdmin(response);
    }
    if (failed) {
      return response.status(401).json({ message: "تعذر تسجيل الدخول. تحقق من بياناتك وحاول مجددًا.", attemptsRemaining: attempt.attempts_remaining });
    }
    setSession(response, body.access_token, body.expires_in);
    return response.status(200).json({ ok: true });
  } catch {
    return adminSecurityUnavailable(response);
  }
}
