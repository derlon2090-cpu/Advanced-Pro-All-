import { allowedAdmin, configured, setSession, supabaseConfig } from "../../lib/admin-auth.js";
import { enforceAdminHost } from "../../lib/host-routing.js";
import { adminSecurityRpc, adminSecurityUnavailable, describeAdminLogin, guardAdminRequest, isCrossOriginAdminRequest, rejectBannedAdmin } from "../../lib/admin-security.js";
import { requireRecaptcha } from '../../lib/recaptcha.js';
import { generateTotp, normalizeTotpSecret } from '../../lib/totp.js';
import { timingSafeEqual } from 'node:crypto';

function validMfaCode(value) {
  const configuredSecret = process.env.ADMIN_MFA_TOTP_SECRET;
  if (!configuredSecret) return false;
  let secret;
  try { secret = normalizeTotpSecret(configuredSecret); } catch { return false; }
  const supplied = String(value || '').replace(/\s+/g, '');
  if (!/^\d{6}$/.test(supplied)) return false;
  return [-30_000, 0, 30_000].some(offset => {
    const expected = generateTotp(secret, { timestamp: Date.now() + offset }).code;
    return timingSafeEqual(Buffer.from(supplied), Buffer.from(expected));
  });
}

export default async function handler(request, response) {
  if (enforceAdminHost(request, response)) return;
  if (request.method !== "POST") return response.status(405).json({ message: "الطريقة غير مسموحة." });
  if (isCrossOriginAdminRequest(request)) return response.status(403).json({ message: "طلب غير مسموح." });
  if (!process.env.ADMIN_MFA_TOTP_SECRET) return response.status(503).json({ code: 'ADMIN_MFA_NOT_CONFIGURED', message: 'المصادقة الثنائية للإدارة غير مهيأة.' });
  if (!await requireRecaptcha(request, response)) return;
  const identity = await guardAdminRequest(request, response, { issueBrowser: request.method === "POST" && !isCrossOriginAdminRequest(request), bootstrapKey:request.body?.bootstrapKey, allowOwnerRecovery:true });
  if (!identity) return;
  if (!validMfaCode(request.body?.mfaCode)) {
    try {
      const [attempt] = await adminSecurityRpc('record_admin_login', {
        p_ip:identity.p_ip, p_device_hash:identity.p_device_hash,
        ...describeAdminLogin(request), p_failed:true,
      });
      if (attempt.banned) return rejectBannedAdmin(response);
      return response.status(401).json({ code:'ADMIN_MFA_INVALID', message:'رمز المصادقة الثنائية غير صحيح.', attemptsRemaining:attempt.attempts_remaining });
    } catch { return adminSecurityUnavailable(response); }
  }
  if (!configured()) return response.status(503).json({ message: "لم تُضبط بيانات Supabase أو قائمة المشرفين بعد." });
  const { email, password } = request.body || {};
  if (typeof email !== "string" || email.length > 254 || !email.trim() ||
      typeof password !== "string" || password.length > 4096 || !password) {
    return response.status(400).json({ message: "بيانات الدخول غير مكتملة." });
  }
  const supabase = supabaseConfig();
  try {
    if (!validMfaCode(request.body?.mfaCode)) {
      const [attempt] = await adminSecurityRpc('record_admin_login', {
        p_ip:identity.p_ip, p_device_hash:identity.p_device_hash, ...describeAdminLogin(request), p_failed:true,
      });
      if (attempt.banned) return rejectBannedAdmin(response);
      return response.status(401).json({ code:'ADMIN_MFA_INVALID', message:'رمز المصادقة الثنائية غير صحيح.', attemptsRemaining:attempt.attempts_remaining });
    }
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
    const [attempt] = await adminSecurityRpc('record_admin_login', {
      p_ip: identity.p_ip,
      p_device_hash: identity.p_device_hash,
      ...details,
      p_failed: failed,
    });
    if (attempt.banned) return rejectBannedAdmin(response);
    if (failed) {
      return response.status(401).json({ message: "تعذر تسجيل الدخول. تحقق من بياناتك وحاول مجددًا.", attemptsRemaining: attempt.attempts_remaining });
    }
    if(!identity.p_is_windows)return response.status(404).json({error:{code:'NOT_FOUND',message:'Not Found'}});
    const claimed=await adminSecurityRpc('claim_admin_owner_device',{p_device_hash:identity.p_device_hash,p_platform_hash:identity.p_platform_hash,p_force:identity.bootstrap===true||identity.owner_state==='recovery'});
    if(!claimed)return response.status(404).json({error:{code:'NOT_FOUND',message:'Not Found'}});
    setSession(response, {email:body.user.email,deviceHash:identity.p_device_hash});
    return response.status(200).json({ ok: true });
  } catch {
    return adminSecurityUnavailable(response);
  }
}
