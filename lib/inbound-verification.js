import { encryptSensitivePayload, decryptSensitivePayload } from './account-credentials.js';

const normalize = value => String(value || '').trim().toLowerCase().replace(/^.*<([^>]+)>.*$/, '$1');
const emailPattern = /[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9.-]+\.[a-z]{2,}/ig;

export function inboundCandidates({ xForwardedFor, to, deliveredTo, envelopeTo, forwardedTo } = {}) {
  const ordered = [xForwardedFor, to, deliveredTo, envelopeTo, ...(Array.isArray(forwardedTo) ? forwardedTo : [])];
  return [...new Set(ordered.flatMap(value => String(value || '').match(emailPattern) || []).map(normalize).filter(Boolean))];
}

const decodeMail = value => String(value || '').slice(0, 80_000)
  .replace(/=\r?\n/g, '').replace(/=3D/gi, '=').replace(/&amp;/gi, '&').replace(/&#x3D;/gi, '=');

export function parseInboundVerification({ subject, textBody, from, targetAccountEmail }) {
  const source = decodeMail(`${subject || ''}\n${textBody || ''}`);
  const visible = source.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ');
  const gmailForwarding = /forwarding confirmation|تأكيد إعادة التوجيه/i.test(visible)
    && /mail-settings\.google\.com/i.test(source);
  const urls = source.match(/https:\/\/[^\s<>"']+/gi) || [];
  const confirmationUrl = urls.map(value => value.replace(/[),.;]+$/, '')).find(value => {
    try { const url = new URL(value); return url.hostname === 'mail-settings.google.com' && url.protocol === 'https:' && url.username === '' && url.password === ''; }
    catch { return false; }
  }) || null;
  const nineDigit = visible.match(/(?:confirmation\s*(?:code)?|رمز\s*التأكيد)[^\d]{0,80}(\d{9})(?!\d)/i)
    || visible.match(/(?<!\d)(\d{9})(?!\d)/);
  const verification = visible.match(/(?:verification|security|one[- ]time|رمز(?: التحقق| الدخول| التأكيد)?)[^\d]{0,80}(\d{4,9})(?!\d)/i);
  const sourceEmails = visible.match(emailPattern) || [];
  const sourceGmail = sourceEmails.map(normalize).find(email => /@gmail\.com$/.test(email) && email !== normalize(targetAccountEmail)) || null;
  const combined = `${visible} ${normalize(from)}`;
  const serviceType = gmailForwarding ? 'gmail' : /crunchyroll/i.test(combined) ? 'crunchyroll' : /chatgpt|openai/i.test(combined) ? 'chatgpt' : 'other';
  const messageType = gmailForwarding ? 'forwarding_confirmation' : verification ? 'verification_code' : /approve|confirm|تأكيد الدخول/i.test(visible) ? 'login_approval' : 'other';
  return {
    serviceType, messageType, sourceGmail,
    code: gmailForwarding ? nineDigit?.[1] || null : verification?.[1] || null,
    confirmationUrl: gmailForwarding ? confirmationUrl : null,
  };
}

function safeGoogleUrl(value) {
  try {
    const url = new URL(String(value || ''));
    return url.protocol === 'https:' && url.hostname === 'mail-settings.google.com' && !url.username && !url.password ? url : null;
  } catch { return null; }
}

export async function attemptGoogleForwardingConfirmation(value) {
  const url = safeGoogleUrl(value);
  if (!url) return { status: 'manual_required', httpStatus: null };
  try {
    const first = await fetch(url, { redirect: 'follow', headers: { 'user-agent': 'AdvancedPro-Forwarding-Confirmation/1.0', accept: 'text/html' }, signal: AbortSignal.timeout(10_000) });
    const finalUrl = safeGoogleUrl(first.url);
    if (!finalUrl) return { status: 'manual_required', httpStatus: first.status };
    const html = await first.text();
    if (/forwarding (?:has been )?confirmed|confirmation successful|تم تأكيد/i.test(html)) return { status: 'confirmed', httpStatus: first.status };
    const form = html.match(/<form\b([^>]*)>([\s\S]*?)<\/form>/i);
    if (!form) return { status: first.ok ? 'manual_required' : 'failed', httpStatus: first.status };
    const action = form[1].match(/action=["']([^"']+)["']/i)?.[1] || finalUrl.toString();
    const actionUrl = safeGoogleUrl(new URL(action, finalUrl).toString());
    if (!actionUrl) return { status: 'manual_required', httpStatus: first.status };
    const body = new URLSearchParams();
    for (const input of form[2].matchAll(/<input\b([^>]*)>/gi)) {
      const name = input[1].match(/name=["']([^"']+)["']/i)?.[1];
      if (!name) continue;
      body.set(name, input[1].match(/value=["']([^"']*)["']/i)?.[1] || '');
    }
    const method = /method=["']post["']/i.test(form[1]) ? 'POST' : 'GET';
    const requestUrl = method === 'GET' ? new URL(`${actionUrl}?${body}`) : actionUrl;
    const confirmed = await fetch(requestUrl, { method, redirect: 'follow', headers: { 'user-agent': 'AdvancedPro-Forwarding-Confirmation/1.0', accept: 'text/html', ...(method === 'POST' ? { 'content-type': 'application/x-www-form-urlencoded' } : {}) }, body: method === 'POST' ? body : undefined, signal: AbortSignal.timeout(10_000) });
    const resultText = await confirmed.text();
    return { status: confirmed.ok && !/invalid|expired|error/i.test(resultText) ? 'confirmed' : 'manual_required', httpStatus: confirmed.status };
  } catch { return { status: 'failed', httpStatus: null }; }
}

export async function storeInboundVerification(db, message) {
  const parsed = parseInboundVerification(message);
  const payload = parsed.code || parsed.confirmationUrl ? encryptSensitivePayload({ code: parsed.code, confirmationUrl: parsed.confirmationUrl }) : null;
  let confirmation = { status: parsed.messageType === 'forwarding_confirmation' ? 'pending' : 'not_applicable', httpStatus: null };
  if (parsed.confirmationUrl) confirmation = await attemptGoogleForwardingConfirmation(parsed.confirmationUrl);
  const record = {
    provider_message_id: String(message.messageId), target_account_email: normalize(message.targetAccountEmail),
    source_gmail: parsed.sourceGmail, sender_domain: normalize(message.from).split('@').pop() || null,
    service_type: parsed.serviceType, message_type: parsed.messageType, encrypted_payload: payload,
    auto_confirm_status: confirmation.status, auto_confirm_http_status: confirmation.httpStatus,
    confirmed_at: confirmation.status === 'confirmed' ? new Date().toISOString() : null,
  };
  const result = await db('inbound_verification_messages', { method: 'POST', headers: { Prefer: 'resolution=ignore-duplicates,return=representation' }, body: JSON.stringify(record) });
  if (!result.ok && result.status !== 409) throw new Error('Inbound verification write failed');
  return { ...parsed, autoConfirmStatus: confirmation.status };
}

export function revealInboundPayload(row) {
  return decryptSensitivePayload(row?.encrypted_payload) || {};
}
