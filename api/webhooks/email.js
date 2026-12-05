import { createHash } from "node:crypto";
import PostalMime from "postal-mime";
import { encryptSensitivePayload } from "../../lib/account-credentials.js";
import { classifyOfficialAppClient } from "../../lib/official-app-policy.js";
import { parseCrunchyrollScreen } from "../../lib/crunchyroll-seat.js";
import { inboundCandidates, storeInboundVerification } from "../../lib/inbound-verification.js";

const databaseUrl = () => process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL;
const normalizeAddress = value => String(value || "").trim().toLowerCase().replace(/^.*<([^>]+)>.*$/, "$1");
const db = (path, options = {}) => fetch(`${databaseUrl()}/rest/v1/${path}`, {
  ...options,
  headers: { apikey: process.env.SUPABASE_SERVICE_ROLE_KEY, authorization: `Bearer ${process.env.SUPABASE_SERVICE_ROLE_KEY}`, 'content-type': 'application/json', ...(options.headers || {}) },
});
async function resolveAccount(candidates) {
  const url = databaseUrl(), key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) return null;
  for (const mailbox of candidates) {
    const query = new URLSearchParams({ select: "id,mailbox_alias", mailbox_alias: `eq.${mailbox}`, is_active: 'eq.true', archived_at: 'is.null', limit: '1' });
    const response = await fetch(`${url}/rest/v1/email_accounts?${query}`, { headers: { apikey: key, authorization: `Bearer ${key}` } });
    if (response.ok) { const [account] = await response.json(); if (account) return account; }
  }
  return null;
}
async function logDelivery({ messageId, recipient, accountId, senderDomain, category }) {
  const url = databaseUrl(), key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) return;
  await fetch(`${url}/rest/v1/mail_delivery_logs`, { method: 'POST', headers: { apikey: key, authorization: `Bearer ${key}`, 'content-type': 'application/json', Prefer: 'resolution=ignore-duplicates' }, body: JSON.stringify({ provider_message_id: messageId, recipient_address: recipient, email_account_id: accountId || null, sender_domain: senderDomain, category }) });
}

function extractCrunchyrollPayload(subject, textBody, screen) {
  const source = `${String(subject || '')}\n${String(textBody || '')}`.slice(0, 40000)
    .replace(/=\r?\n/g, '').replace(/=3D/gi, '=').replace(/&amp;/gi, '&');
  const visibleText = source.replace(/<[^>]*>/g, ' ');
  const codeMatch = visibleText.match(/(?:verification|security|one[- ]time|رمز(?: التحقق| التأكيد)?)[^\d]{0,60}(\d{4,8})/i)
    || visibleText.match(/\bcode\s*[:：]\s*(\d{4,8})\b/i);
  const urls = source.match(/https:\/\/[^\s<>"']+/gi) || [];
  const approvalUrl = urls.find(value => {
    try {
      const url = new URL(value);
      return /(^|\.)crunchyroll\.com$/i.test(url.hostname) && !url.username && !url.password
        && /(?:approve|confirm|verify|activation|activate)/i.test(url.pathname)
        && !/(?:reset|revoke|deny|reject|cancel|logout|unsubscribe|not[-_]me)/i.test(url.pathname + url.search);
    } catch { return false; }
  });
  return {
    screen,
    code: screen.approval ? codeMatch?.[1] || null : null,
    approvalUrl: screen.approval && approvalUrl ? approvalUrl.replace(/[),.;]+$/, '') : null,
  };
}

async function recordAppOnlyBrowserSignal({ accountId, serviceType, messageId, subject, textBody }) {
  const url = databaseUrl(), key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key || !accountId || !['crunchyroll', 'chatgpt'].includes(serviceType)) return false;
  const client = classifyOfficialAppClient(`${subject || ''}\n${textBody || ''}`);
  if (!client.browserBlocked) return false;
  const metadata = { service_type: serviceType, client_agent: client.clientAgent, provider_message_id_hash: createHash('sha256').update(String(messageId)).digest('hex') };
  await fetch(`${url}/rest/v1/audit_logs`, {
    method: 'POST',
    headers: { apikey: key, authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ actor_type: 'system', action: 'app_only_browser_login_detected', entity_type: 'email_account', entity_id: accountId, metadata }),
  });
  return true;
}

async function storeCrunchyrollMessage({ messageId, accountId, subject, textBody }) {
  const url = databaseUrl(), key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key || !accountId) return false;
  let content = String(textBody || '').slice(0, 40000);
  if (/^(?:from|subject|content-type|mime-version):/im.test(content) && /\r?\n\r?\n/.test(content)) {
    const mail = await PostalMime.parse(content);
    subject = mail.subject || subject;
    content = [mail.text, mail.html].filter(Boolean).join('\n') || content;
  }
  const screen = parseCrunchyrollScreen(subject, content);
  if (!screen.login) return false;
  const encryptedPayload = encryptSensitivePayload(extractCrunchyrollPayload(subject, content, screen));
  const headers = { apikey: key, authorization: `Bearer ${key}`, 'content-type': 'application/json' };
  const stored = await fetch(`${url}/rest/v1/crunchyroll_mailbox_messages`, {
    method: 'POST',
    headers: { apikey: key, authorization: `Bearer ${key}`, 'content-type': 'application/json', Prefer: 'resolution=ignore-duplicates' },
    body: JSON.stringify({ provider_message_id: messageId, email_account_id: accountId, encrypted_payload: encryptedPayload }),
  });
  if (!stored.ok) throw new Error('Crunchyroll mailbox write failed');
  if (screen.fingerprint) {
    const alert = await fetch(`${url}/rest/v1/rpc/detect_unknown_crunchyroll_screen`, {
      method: 'POST', headers,
      body: JSON.stringify({ p_account_id: accountId, p_fingerprint: screen.fingerprint, p_name: screen.name,
        p_message_id: createHash('sha256').update(String(messageId)).digest('hex') }),
    });
    if (!alert.ok) throw new Error('Crunchyroll screen check failed');
  }
  return true;
}

export default async function handler(request, response) {
  if (request.method !== "POST") return response.status(405).json({ error: "Method not allowed" });
  const expected = process.env.INBOUND_EMAIL_WEBHOOK_SECRET || process.env.INBOUND_EMAIL_SECRET;
  const auth = request.headers.authorization || "";
  const inboundHeader = request.headers['x-inbound-secret'] || '';
  if (!expected || (auth !== `Bearer ${expected}` && inboundHeader !== expected)) return response.status(401).json({ error: "Unauthorized" });

  const { messageId, to, envelopeTo, deliveredTo, xForwardedFor, forwardedTo, from, subject, textBody } = request.body || {};
  if (!messageId || !to || !from) return response.status(400).json({ error: "Missing email envelope data" });

  // Raw mail is not retained. For trusted Crunchyroll senders only, the short
  // customer snippet, OTP/approval target, and device hint are encrypted at rest.
  const inspected = `${subject || ""}\n${textBody || ""}`.slice(0, 4000).toLowerCase();
  const passwordChanged = /password (?:was )?changed|your password has been changed|تم تغيير كلمة المرور|تغيّرت كلمة المرور/.test(inspected);
  const passwordReset = /password reset|reset your password|reset password|إعادة تعيين كلمة المرور|نسيت كلمة المرور/.test(inspected);
  const emailChanged = /email (?:was )?changed|email address changed|تم تغيير البريد|تغيير عنوان البريد/.test(inspected);
  const deviceManagement = /manage devices|device management|remove (?:a |the )?device|إدارة الأجهزة|إزالة جهاز/.test(inspected);
  const logoutAll = /logged out of all|signed out of all|all devices.*signed out|تسجيل الخروج من جميع|الخروج من جميع الأجهزة/.test(inspected);
  const webLogin = /web login|login from (?:a )?web|signed in (?:using|from) (?:a )?browser|browser sign.in|تسجيل دخول من المتصفح|دخول عبر المتصفح/.test(inspected);
  const unusualSignin = /unusual (?:login|sign.in)|new (?:login|device)|دخول غير معتاد|جهاز جديد/.test(inspected) || webLogin;
  const blocked = passwordChanged || passwordReset || emailChanged || deviceManagement || logoutAll;
  const serviceType = /crunchyroll/.test(inspected + ' ' + normalizeAddress(from)) ? "crunchyroll" : /chatgpt|openai/.test(inspected) ? "chatgpt" : "general_subscription";
  const isVerification = /verification code|security code|one.time code|رمز التحقق|رمز التأكيد/.test(inspected);
  const isLogin = /new (login|device)|login verification|verify|sign-in|تأكيد دخول|جهاز جديد/.test(inspected);
  const category = blocked ? "critical_blocked" : isVerification ? "verification_code" : isLogin ? "approved_login" : "unmatched_email";
  const candidates = inboundCandidates({ xForwardedFor, to, deliveredTo, envelopeTo, forwardedTo });
  const account = await resolveAccount(candidates);
  const recipient = account?.mailbox_alias || candidates[0] || normalizeAddress(to);
  const senderDomain = normalizeAddress(from).split("@").pop()?.toLowerCase() || null;
  await logDelivery({ messageId, recipient, accountId: account?.id, senderDomain, category });
  let inboundVerification = null;
  try {
    inboundVerification = await storeInboundVerification(db, { messageId, targetAccountEmail: recipient, from, subject, textBody });
  } catch (error) {
    console.error('Inbound verification processing failed', String(error.message || error));
  }
  const trustedCrunchyrollSender = /(^|\.)crunchyroll\.com$/i.test(senderDomain || '');
  const trustedChatgptSender = /(^|\.)(openai\.com|chatgpt\.com)$/i.test(senderDomain || '');
  if (account?.id && (isLogin || isVerification || unusualSignin) && ((serviceType === 'crunchyroll' && trustedCrunchyrollSender) || (serviceType === 'chatgpt' && trustedChatgptSender))) {
    await recordAppOnlyBrowserSignal({ accountId: account.id, serviceType, messageId, subject, textBody });
  }
  let customerVisible = false;
  if (account?.id && serviceType === 'crunchyroll' && trustedCrunchyrollSender && !blocked) {
    try { customerVisible = await storeCrunchyrollMessage({ messageId, accountId: account.id, subject, textBody }); }
    catch { return response.status(502).json({ error: 'Crunchyroll mail processing failed' }); }
  }
  let securityEvent = null;
  const eventType = passwordChanged ? 'password_changed' : passwordReset ? 'password_reset' : emailChanged ? 'email_changed' : deviceManagement ? 'device_management' : logoutAll ? 'logout_all' : webLogin ? 'web_login' : unusualSignin ? 'unusual_signin' : null;
  if (eventType && account?.id && databaseUrl() && process.env.SUPABASE_SERVICE_ROLE_KEY &&
      ((serviceType === 'crunchyroll' && trustedCrunchyrollSender) ||
       (serviceType === 'chatgpt' && trustedChatgptSender))) {
    // Correlate only metadata and timing. A recent portal visit is a review
    // lead, not proof that the customer caused the external account change.
    const subjectHash = createHash("sha256").update(String(subject || "")).digest("hex");
    const messageText = `${subject || ''}\n${textBody || ''}`.slice(0, 4000);
    const browserMatch = messageText.match(/\b(Chrome|Safari|Firefox|Edge|Opera)\b/i);
    const cityMatch = messageText.match(/(?:from|in|near|من مدينة|في مدينة)\s+([\p{L}][\p{L}\p{M} .'-]{1,50})/iu);
    const eventMetadata = {
      browser: browserMatch?.[1]?.toLowerCase() || null,
      city_mentioned: cityMatch?.[1]?.trim().replace(/[.,;:]+$/, '').slice(0, 60) || null,
      signal_source: 'trusted_provider_email',
    };
    const result = await fetch(`${databaseUrl()}/rest/v1/rpc/record_mail_security_event`, {
      method: "POST",
      headers: { apikey: process.env.SUPABASE_SERVICE_ROLE_KEY, authorization: `Bearer ${process.env.SUPABASE_SERVICE_ROLE_KEY}`, "content-type": "application/json" },
      body: JSON.stringify({ p_provider_message_id: messageId, p_email_account_id: account.id, p_event_type: eventType, p_sender_domain: senderDomain, p_subject_hash: subjectHash, p_event_metadata: eventMetadata }),
    });
    if (result.ok) securityEvent = (await result.json())[0] || null;
  }
  const payload = {
    accepted: true,
    messageId,
    serviceType,
    category,
    securityEvent: securityEvent ? { recorded: true, reviewCandidateFound: Boolean(securityEvent.suspected_order_id) } : null,
    customerVisible,
    inboundStored: Boolean(inboundVerification),
    forwardingAutoConfirm: inboundVerification?.messageType === 'forwarding_confirmation' ? inboundVerification.autoConfirmStatus : null,
    bodyInspectedChars: Math.min(String(textBody || "").length, 4000)
  };
  return response.status(202).json(payload);
}
