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
    code: screen.login ? codeMatch?.[1] || null : null,
    approvalUrl: screen.login && approvalUrl ? approvalUrl.replace(/[),.;]+$/, '') : null,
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
  const mailPayload = extractCrunchyrollPayload(subject, content, screen);
  const encryptedPayload = encryptSensitivePayload(mailPayload);
  const headers = { apikey: key, authorization: `Bearer ${key}`, 'content-type': 'application/json' };
  const message = { provider_message_id: messageId, email_account_id: accountId,
    screen_category: screen.category, screen_fingerprint: screen.fingerprint,
    has_approval_action: Boolean(!screen.browserBlocked && screen.approval && (mailPayload.approvalUrl || mailPayload.code)),
    encrypted_payload: encryptedPayload };
  const store = body => fetch(`${url}/rest/v1/crunchyroll_mailbox_messages`, {
    method: 'POST',
    headers: { apikey: key, authorization: `Bearer ${key}`, 'content-type': 'application/json', Prefer: 'resolution=ignore-duplicates' },
    body: JSON.stringify(body),
  });
  let stored = await store({ ...message, screen_country_code: screen.countryCode || null });
  if (!stored.ok) {
    const error = await stored.json().catch(() => ({}));
    if (error.code === 'PGRST204') stored = await store(message);
  }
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

export function isConfirmedCrunchyrollLogin(subject, textBody = '') {
  const title = String(subject || '').trim();
  if (/verify|verification|approve|approval|confirm your|security code|one.time code|reset|failed|unusual|suspicious|تحقق|تأكيد الدخول|رمز|فشل/i.test(title)) return false;
  return /(?:new (?:login|sign[ -]?in) to your (?:crunchyroll )?account|(?:successful|confirmed) (?:new )?(?:login|sign[ -]?in)|new device (?:has )?(?:logged|signed) in|تم تسجيل الدخول (?:إلى حسابك )?بنجاح|تسجيل دخول جديد ناجح)/i.test(title);
}

export async function recordConfirmedCrunchyrollLogin({ messageId, accountId, subject, textBody, query = db }) {
  if (!isConfirmedCrunchyrollLogin(subject, textBody)) return false;
  const since = new Date(Date.now() - 15 * 60000).toISOString();
  const sessions = await query(`service_reauth_sessions?select=order_id,approval_clicked_at,orders(store_id,bound_stream_device_name)&email_account_id=eq.${encodeURIComponent(accountId)}&service_type=eq.crunchyroll&approval_clicked_at=gte.${encodeURIComponent(since)}&order=approval_clicked_at.desc&limit=2`);
  if (!sessions.ok) throw new Error('Confirmation correlation failed');
  const rows = await sessions.json();
  if (rows.length !== 1) return false;
  const session = rows[0], source = createHash('sha256').update(String(messageId)).digest('hex');
  const existing = await query(`audit_logs?select=id&entity_type=eq.order&entity_id=eq.${encodeURIComponent(session.order_id)}&action=eq.crunchyroll_login_confirmed_by_mail&metadata->>source_ref=eq.${source}&limit=1`);
  if (!existing.ok) throw new Error('Confirmation deduplication failed');
  if ((await existing.json()).length) return true;
  const order = Array.isArray(session.orders) ? session.orders[0] : session.orders;
  const saved = await query('audit_logs', { method:'POST', body:JSON.stringify({ store_id:order?.store_id || null, actor_type:'system', action:'crunchyroll_login_confirmed_by_mail', entity_type:'order', entity_id:session.order_id, metadata:{ source_ref:source, source:'official_crunchyroll_email', device_label:order?.bound_stream_device_name || null } }) });
  if (!saved.ok) throw new Error('Confirmation audit failed');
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
  const emailChanged = /email (?:was )?changed|email address changed|تم تغيير البريد|تغيير عنوان البريد/.test(inspected);
  const logoutAll = /logged out of all|signed out of all|all devices.*signed out|تسجيل الخروج من جميع|الخروج من جميع الأجهزة/.test(inspected);
  const explicitUnusualSignin = /unusual (?:login|sign.in|activity)|suspicious (?:login|sign.in|activity)|دخول غير معتاد|نشاط مريب/.test(inspected);
  const accountDisabled = /(?:account (?:has been |is |was )?(?:suspended|disabled|locked)|ت(?:م|عرّض) (?:تعطيل|تعليق|قفل) (?:حسابك|الحساب))/.test(inspected);
  const unusualSignin = /unusual (?:login|sign.in)|new (?:login|device)|دخول غير معتاد|جهاز جديد/.test(inspected);
  const blocked = passwordChanged || emailChanged || logoutAll || accountDisabled;
  const serviceType = /crunchyroll/.test(inspected + ' ' + normalizeAddress(from)) ? "crunchyroll" : /chatgpt|openai/.test(inspected) ? "chatgpt" : "general_subscription";
  const isVerification = /verification code|security code|one.time code|رمز التحقق|رمز التأكيد/.test(inspected);
  const isLogin = /new (login|device)|login verification|verify|sign-in|تأكيد دخول|جهاز جديد/.test(inspected);
  const candidates = inboundCandidates({ xForwardedFor, to, deliveredTo, envelopeTo, forwardedTo });
  const account = await resolveAccount(candidates);
  const recipient = account?.mailbox_alias || candidates[0] || normalizeAddress(to);
  const senderDomain = normalizeAddress(from).split("@").pop()?.toLowerCase() || null;
  const trustedCrunchyrollSender = /(^|\.)crunchyroll\.com$/i.test(senderDomain || '');
  const officialLoginFailure = serviceType === 'crunchyroll' && trustedCrunchyrollSender &&
    /failed (?:login|sign.in)|(?:login|sign.in) (?:attempt )?failed|فشل تسجيل الدخول/i.test(String(subject || ''));
  const category = blocked ? 'critical_blocked' : officialLoginFailure ? 'crunchyroll_login_failed' :
    isVerification ? 'verification_code' : isLogin ? 'approved_login' : 'unmatched_email';
  await logDelivery({ messageId, recipient, accountId: account?.id, senderDomain, category });
  let inboundVerification = null;
  try {
    inboundVerification = await storeInboundVerification(db, { messageId, targetAccountEmail: recipient, from, subject, textBody });
  } catch (error) {
    console.error('Inbound verification processing failed', String(error.message || error));
  }
  const trustedChatgptSender = /(^|\.)(openai\.com|chatgpt\.com)$/i.test(senderDomain || '');
  if (account?.id && (isLogin || isVerification || unusualSignin) && ((serviceType === 'crunchyroll' && trustedCrunchyrollSender) || (serviceType === 'chatgpt' && trustedChatgptSender))) {
    await recordAppOnlyBrowserSignal({ accountId: account.id, serviceType, messageId, subject, textBody });
  }
  let customerVisible = false;
  if (account?.id && serviceType === 'crunchyroll' && trustedCrunchyrollSender && !blocked && !officialLoginFailure) {
    if (isConfirmedCrunchyrollLogin(subject, textBody)) {
      try { await recordConfirmedCrunchyrollLogin({ messageId, accountId:account.id, subject, textBody }); }
      catch { return response.status(502).json({ error:'Crunchyroll login confirmation processing failed' }); }
    } else {
      try { customerVisible = await storeCrunchyrollMessage({ messageId, accountId: account.id, subject, textBody }); }
      catch { return response.status(502).json({ error: 'Crunchyroll mail processing failed' }); }
    }
  }
  let repeatedFailure = false;
  if (officialLoginFailure && account?.id) {
    const failures = await db('mail_delivery_logs?' + new URLSearchParams({
      select:'provider_message_id', email_account_id:'eq.' + account.id, category:'eq.crunchyroll_login_failed',
      received_at:'gte.' + new Date(Date.now()-1800000).toISOString(), limit:'3',
    })).catch(() => null);
    repeatedFailure = Boolean(failures?.ok && (await failures.json().catch(()=>[])).length >= 3);
  }
  let securityEvent = null;
  const healthSignin = serviceType === 'crunchyroll' ? explicitUnusualSignin : unusualSignin;
  const eventType = passwordChanged ? 'password_changed' : emailChanged ? 'email_changed' :
    logoutAll ? 'logout_all' : accountDisabled ? 'account_disabled' : healthSignin ? 'unusual_signin' : repeatedFailure ? 'repeated_login_failure' : null;
  if (eventType && account?.id && (serviceType !== 'crunchyroll' || trustedCrunchyrollSender) && databaseUrl() && process.env.SUPABASE_SERVICE_ROLE_KEY) {
    // Correlate only metadata and timing. A recent portal visit is a review
    // lead, not proof that the customer caused the external account change.
    const subjectHash = createHash("sha256").update(String(subject || "")).digest("hex");
    const result = await fetch(`${databaseUrl()}/rest/v1/rpc/record_mail_security_event`, {
      method: "POST",
      headers: { apikey: process.env.SUPABASE_SERVICE_ROLE_KEY, authorization: `Bearer ${process.env.SUPABASE_SERVICE_ROLE_KEY}`, "content-type": "application/json" },
      body: JSON.stringify({ p_provider_message_id: messageId, p_email_account_id: account.id, p_event_type: eventType, p_sender_domain: senderDomain, p_subject_hash: subjectHash }),
    });
    if (result.ok) securityEvent = (await result.json())[0] || null;
    if (securityEvent?.event_id && serviceType === 'crunchyroll') {
      const source = repeatedFailure ? account.id + ':' + new Date().toISOString().slice(0,10) : createHash('sha256').update(String(messageId)).digest('hex');
      await db('admin_notifications?on_conflict=dedupe_key', { method:'POST', headers:{ Prefer:'resolution=ignore-duplicates' },
        body:JSON.stringify({ dedupe_key:'crunchyroll-health:' + source, category:'security',
          severity:blocked ? 'critical' : 'warning', title:'حساب Crunchyroll يحتاج مراجعة',
          message:'استقبل الحساب رسالة أمان رسمية. راجع حالة الحساب في لوحة الإدارة.',
          source:'crunchyroll-account-health', entity_type:'email_account', entity_id:account.id,
          action_tab:'email-accounts', action_ref_id:account.id }),
      }).catch(() => null);
    }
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
