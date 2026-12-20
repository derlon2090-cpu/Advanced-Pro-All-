import { gate, mailEvidence } from '../../lib/otp-gate.js';
import { trustedSender } from '../../lib/otp-mail.js';
import { createHash } from "node:crypto";
import { classifyOfficialAppClient } from "../../lib/official-app-policy.js";
import { inboundCandidates, canonicalMailbox, decodeInboundMail, storeInboundVerification } from "../../lib/inbound-verification.js";

const databaseUrl = () => process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL;
const normalizeAddress = value => String(value || "").trim().toLowerCase().replace(/^.*<([^>]+)>.*$/, "$1");
const db = (path, options = {}) => fetch(`${databaseUrl()}/rest/v1/${path}`, {
  ...options,
  headers: { apikey: process.env.SUPABASE_SERVICE_ROLE_KEY, authorization: `Bearer ${process.env.SUPABASE_SERVICE_ROLE_KEY}`, 'content-type': 'application/json', ...(options.headers || {}) },
});
export async function resolveAccount(candidates) {
  const url = databaseUrl(), key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) return null;
  for (const mailbox of candidates) {
    const query = new URLSearchParams({ select: "id,mailbox_alias", mailbox_alias: `eq.${mailbox}`, is_active: 'eq.true', archived_at: 'is.null', limit: '1' });
    const response = await fetch(`${url}/rest/v1/email_accounts?${query}`, { headers: { apikey: key, authorization: `Bearer ${key}` } });
    if (response.ok) { const [account] = await response.json(); if (account) return account; }
  }
  const wanted = new Set(candidates.map(canonicalMailbox).filter(value => value.endsWith('@gmail.com')));
  if (wanted.size) for (let offset=0;;offset+=500) {
    const query=new URLSearchParams({select:'id,mailbox_alias',is_active:'eq.true',archived_at:'is.null',order:'id.asc',limit:'500',offset:String(offset)});
    const result=await fetch(`${url}/rest/v1/email_accounts?${query}`,{headers:{apikey:key,authorization:`Bearer ${key}`}});
    if (!result.ok) break;
    const rows=await result.json(), match=rows.find(row=>wanted.has(canonicalMailbox(row.mailbox_alias)));
    if (match) return match;
    if (rows.length<500) break;
  }
  return null;
}
async function logDelivery({ messageId, recipient, accountId, senderDomain, category }) {
  const url = databaseUrl(), key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) return;
  await fetch(`${url}/rest/v1/mail_delivery_logs`, { method: 'POST', headers: { apikey: key, authorization: `Bearer ${key}`, 'content-type': 'application/json', Prefer: 'resolution=ignore-duplicates' }, body: JSON.stringify({ provider_message_id: messageId, recipient_address: recipient, email_account_id: accountId || null, sender_domain: senderDomain, category }) });
}
export async function inboundDiagnostic({from,recipient,classification,account,dropReason,matchedOrderId,query=db}) {
  const record={from_header:String(from||'').slice(0,254),resolved_target_email:String(recipient||'').slice(0,254),
    classification:['login_otp','login_confirmed','forbidden_account_action'].includes(classification)?classification:'ignored_other',
    matched_order_id:matchedOrderId||null,drop_reason:dropReason||(!account?'account_not_found':null)};
  await query('inbound_diagnostics',{method:'POST',body:JSON.stringify(record)});
  return record;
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
  if (request.body?.kind) {
    if (!expected || request.headers['x-worker-secret']!==expected) return response.status(401).json({error:'Unauthorized'});
    const mail=request.body;
    if (!trustedSender(mail.from,mail.from)) return response.status(400).json({ok:false});
    const candidates = Array.isArray(mail.target_account_emails) ? mail.target_account_emails.filter(value=>typeof value==='string').slice(0,20) : [];
    if (mail.target_account_email && !candidates.includes(mail.target_account_email)) candidates.unshift(mail.target_account_email);
    const account=await resolveAccount(candidates);
    const recipient=account?.mailbox_alias || candidates[0] || '';
    const diagnostic=(dropReason,matchedOrderId)=>inboundDiagnostic({from:mail.from,recipient,classification:mail.kind,
      account,dropReason,matchedOrderId}).catch(error=>console.error('Inbound diagnostic write failed',String(error.message||error)));
    if (!account) { await diagnostic('account_not_found'); return response.status(202).json({ok:false}); }
    if (mail.kind==='ignored_other') { await diagnostic(mail.drop_reason||null); return response.status(202).json({ok:false}); }
    const evidence=mailEvidence(mail);
    if (!evidence) { await diagnostic('otp_regex_miss'); return response.status(400).json({ok:false}); }
    if (mail.kind==='login_otp') {
      const buffered=await db('rpc/buffer_pre_window_otp',{method:'POST',body:JSON.stringify({p_account:account.id,p_data:evidence})}).catch(()=>null);
      const result=buffered?.ok ? await buffered.json() : null;
      if (result?.status==='buffered') {
        await diagnostic(null,result.order_id);
        return response.status(200).json({ok:true,buffered:true});
      }
    }
    const result=await gate(db,'mail',account.id,null,evidence);
    const sessions=await db('otp_sessions?'+new URLSearchParams({select:'order_id',account_id:'eq.'+account.id,
      expires_at:'gt.'+new Date().toISOString(),limit:'1'})).catch(()=>null);
    const [session]=sessions?.ok ? await sessions.json() : [];
    await diagnostic(['approved','allowed_with_note','revealed','login_confirmed'].includes(result.status)?null:
      result.status==='blocked_browser'?'blocked_browser':result.status==='unsolicited_otp_attempt'?'no_active_window':result.status,
      session?.order_id);
    return response.status(result.status==='unavailable'?503:200).json({ok:result.status!=='unavailable'});
  }
  const auth = request.headers.authorization || "";
  const inboundHeader = request.headers['x-inbound-secret'] || '';
  if (!expected || (auth !== `Bearer ${expected}` && inboundHeader !== expected)) return response.status(401).json({ error: "Unauthorized" });

  const { messageId, to, envelopeTo, deliveredTo, xForwardedFor, xOriginalTo, originalRecipient, cc, forwardedTo, from, subject, textBody } = request.body || {};
  if (!messageId || !to || !from) return response.status(400).json({ error: "Missing email envelope data" });
  const decoded=await decodeInboundMail({subject,textBody});

  // Raw mail is not retained. For trusted Crunchyroll senders only, the short
  // customer snippet, OTP/approval target, and device hint are encrypted at rest.
  const inspected = `${decoded.subject}\n${decoded.text}`.slice(0, 40000).toLowerCase();
  const passwordChanged = /password (?:was )?changed|your password has been changed|تم تغيير كلمة المرور|تغيّرت كلمة المرور/.test(inspected);
  const emailChanged = /email (?:was )?changed|email address changed|تم تغيير البريد|تغيير عنوان البريد/.test(inspected);
  const logoutAll = /logged out of all|signed out of all|all devices.*signed out|تسجيل الخروج من جميع|الخروج من جميع الأجهزة/.test(inspected);
  const explicitUnusualSignin = /unusual (?:login|sign.in|activity)|suspicious (?:login|sign.in|activity)|دخول غير معتاد|نشاط مريب/.test(inspected);
  const accountDisabled = /(?:account (?:has been |is |was )?(?:suspended|disabled|locked)|ت(?:م|عرّض) (?:تعطيل|تعليق|قفل) (?:حسابك|الحساب))/.test(inspected);
  const unusualSignin = /unusual (?:login|sign.in)|new (?:login|device)|دخول غير معتاد|جهاز جديد/.test(inspected);
  const blocked = passwordChanged || emailChanged || logoutAll || accountDisabled;
  const serviceType = /crunchyroll/.test(inspected + ' ' + normalizeAddress(from)) ? "crunchyroll" : /chatgpt|openai/.test(inspected) ? "chatgpt" : "general_subscription";
  if (serviceType==='crunchyroll') return response.status(202).json({ok:true,customerVisible:false});
  const isVerification = /verification code|security code|one.time code|رمز التحقق|رمز التأكيد/.test(inspected);
  const isLogin = /new (login|device)|login verification|verify|sign-in|تأكيد دخول|جهاز جديد/.test(inspected);
  const candidates = inboundCandidates({ xOriginalTo, originalRecipient, deliveredTo, xForwardedFor, to, cc, envelopeTo, forwardedTo });
  const account = await resolveAccount(candidates);
  const recipient = account?.mailbox_alias || candidates[0] || normalizeAddress(to);
  const senderDomain = normalizeAddress(from).split("@").pop()?.toLowerCase() || null;
  const category=blocked?'critical_blocked':isVerification?'verification_code':isLogin?'approved_login':'unmatched_email';
  await logDelivery({ messageId, recipient, accountId: account?.id, senderDomain, category });
  await inboundDiagnostic({from,recipient,classification:'ignored_other',account}).catch(error=>
    console.error('Inbound diagnostic write failed',String(error.message||error)));
  let inboundVerification = null;
  try {
    inboundVerification = await storeInboundVerification(db, { messageId, targetAccountEmail: recipient, from, subject:decoded.subject, textBody:decoded.text });
  } catch (error) {
    console.error('Inbound verification processing failed', String(error.message || error));
  }
  const trustedChatgptSender = /(^|\.)(openai\.com|chatgpt\.com)$/i.test(senderDomain || '');
  if (account?.id && (isLogin || isVerification || unusualSignin) && serviceType === 'chatgpt' && trustedChatgptSender) {
    await recordAppOnlyBrowserSignal({ accountId: account.id, serviceType, messageId, subject, textBody });
  }
  const customerVisible = false;
  let securityEvent = null;
  const eventType = passwordChanged ? 'password_changed' : emailChanged ? 'email_changed' :
    logoutAll ? 'logout_all' : accountDisabled ? 'account_disabled' : unusualSignin ? 'unusual_signin' : null;
  if (eventType && account?.id && databaseUrl() && process.env.SUPABASE_SERVICE_ROLE_KEY) {
    // Correlate only metadata and timing. A recent portal visit is a review
    // lead, not proof that the customer caused the external account change.
    const subjectHash = createHash("sha256").update(String(subject || "")).digest("hex");
    const result = await fetch(`${databaseUrl()}/rest/v1/rpc/record_mail_security_event`, {
      method: "POST",
      headers: { apikey: process.env.SUPABASE_SERVICE_ROLE_KEY, authorization: `Bearer ${process.env.SUPABASE_SERVICE_ROLE_KEY}`, "content-type": "application/json" },
      body: JSON.stringify({ p_provider_message_id: messageId, p_email_account_id: account.id, p_event_type: eventType, p_sender_domain: senderDomain, p_subject_hash: subjectHash }),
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
