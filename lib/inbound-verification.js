import PostalMime from 'postal-mime';
import { encryptSensitivePayload, decryptSensitivePayload } from './account-credentials.js';

const normalize = value => String(value || '').trim().toLowerCase().replace(/^.*<([^>]+)>.*$/, '$1');
const emailPattern = /[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9.-]+\.[a-z]{2,}/ig;

export function canonicalMailbox(value) {
  const email = normalize(value);
  const [local, domain] = email.split('@');
  if (!local || !domain) return email;
  return ['gmail.com', 'googlemail.com'].includes(domain)
    ? `${local.split('+')[0].replace(/\./g, '')}@gmail.com` : email;
}

export function inboundCandidates({ xOriginalTo, originalRecipient, deliveredTo, xForwardedFor, to, cc, envelopeTo, forwardedTo } = {}) {
  const ordered = [xOriginalTo, originalRecipient, deliveredTo, xForwardedFor, to, cc, ...(Array.isArray(forwardedTo) ? forwardedTo : []), envelopeTo];
  const addresses = [...new Set(ordered.flatMap(value => String(value || '').match(emailPattern) || []).map(normalize).filter(Boolean))];
  return addresses.some(address => address !== 'inbound@advpro.app') ? addresses.filter(address => address !== 'inbound@advpro.app') : addresses;
}

const decodeQuotedPrintable = value => String(value || '').replace(/=\r?\n/g, '').replace(/=([a-f\d]{2})/gi, (_, hex) => String.fromCharCode(Number.parseInt(hex, 16)));
const decodeMimeWords = value => String(value || '').replace(/=\?([^?]+)\?([bq])\?([^?]*)\?=/gi, (_, charset, encoding, encoded) => {
  try {
    const bytes = encoding.toLowerCase() === 'b' ? Buffer.from(encoded, 'base64') : Buffer.from(decodeQuotedPrintable(encoded.replace(/_/g, '')), 'binary');
    return new TextDecoder(charset || 'utf-8', { fatal:false }).decode(bytes);
  } catch { return encoded; }
});
const decodeMail = value => decodeQuotedPrintable(decodeMimeWords(String(value || '').slice(0, 80_000)))
  .replace(/&amp;/gi, '&').replace(/&#x3D;/gi, '=');

function decodeBase64MimeParts(raw) {
  const decoded = [];
  const expression = /(?:^|\r?\n)content-transfer-encoding:\s*base64[^\r\n]*(?:\r?\n(?!\r?\n)[^\r\n]*)*\r?\n\r?\n([\s\S]*?)(?=\r?\n--|$)/gi;
  for (const match of String(raw || '').matchAll(expression)) {
    const compact = match[1].replace(/\s/g, '');
    if (!compact || !/^[a-z0-9+/=]+$/i.test(compact)) continue;
    try { decoded.push(Buffer.from(compact, 'base64').toString('utf8')); } catch { /* ignore malformed MIME parts */ }
  }
  return decoded;
}

export function extractGoogleConfirmationLink(value, { alreadyDecoded = false } = {}) {
  // `parseInboundVerification` always hands us a decoded string. Decoding it
  // again would turn a legitimate query value such as `=ab` into byte 0xAB.
  const source = alreadyDecoded ? String(value || '') : decodeMail(value);
  const candidates = source.match(/https:\/\/[^\s<>"']+/gi) || [];
  for (const candidate of candidates) {
    const link = candidate.replace(/[),.;]+$/, '');
    try {
      const url = new URL(link), host = url.hostname.toLowerCase();
      const googleHost = host === 'google.com' || host.endsWith('.google.com');
      const isMailSettings = ['mail-settings.google.com', 'isolated.mail.google.com'].includes(host) && /^\/mail\//.test(url.pathname);
      if (url.protocol === 'https:' && !url.username && !url.password && googleHost && (isMailSettings || /vf-/i.test(url.pathname + url.search))) return url.toString();
    } catch { /* skip malformed URLs */ }
  }
  return null;
}

export async function decodeInboundMail({ subject, textBody } = {}) {
  const raw = String(textBody || '').slice(0, 80_000);
  let parsed = null;
  if (/^(?:from|subject|content-type|mime-version):/im.test(raw) && /\r?\n\r?\n/.test(raw)) {
    try { parsed = await PostalMime.parse(raw); } catch { /* fallback below */ }
  }
  const mimeDecoded = decodeBase64MimeParts(raw);
  const cleanHtml = html => String(html || '').replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ').replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<a\b[^>]*href=["']([^"']+)["'][^>]*>/gi, ' $1 ')
    .replace(/<\/?(?:div|p|tr|li|br|td|th)\b[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ').replace(/&nbsp;|&#160;|&#xa0;/gi, ' ').replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([\da-f]+);/gi, (_, n) => String.fromCodePoint(Number.parseInt(n, 16)))
    .replace(/&(?:amp|lt|gt|quot|apos);/gi, entity => ({ '&amp;':'&', '&lt;':'<', '&gt;':'>', '&quot;':'"', '&apos;':"'" })[entity.toLowerCase()] || entity);
  return {
    subject: decodeMimeWords(parsed?.subject || subject || ''),
    text: [parsed?.text, cleanHtml(parsed?.html), ...(!parsed ? mimeDecoded.map(cleanHtml) : []), ...(!parsed ? [cleanHtml(raw)] : [])].filter(Boolean).join('\n').slice(0, 80_000),
  };
}

export function parseInboundVerification({ subject, textBody, from, targetAccountEmail, alreadyDecoded = false }) {
  const source = alreadyDecoded ? `${subject || ''}\n${textBody || ''}` : decodeMail(`${subject || ''}\n${textBody || ''}`);
  const visible = source.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ');
  const urls = source.match(/https:\/\/[^\s<>"']+/gi) || [];
  const confirmationUrl = extractGoogleConfirmationLink(source, { alreadyDecoded: true });
  const gmailForwarding = /forwarding confirmation|تأكيد إعادة توجيه رسائل|تأكيد إعادة التوجيه/i.test(visible)
    || /forwarding-noreply@google\.com/i.test(normalize(from))
    || Boolean(confirmationUrl) || urls.some(value => /vf-/i.test(value) && /google\.com/i.test(value));
  const nineDigit = visible.match(/(?:confirmation\s*(?:code)?|رمز\s*التأكيد)[^\d]{0,80}(\d{9})(?!\d)/i)
    || visible.match(/(?<!\d)(\d{9})(?!\d)/);
  const verification = visible.match(/(?:verification|security|one[- ]time|رمز(?: التحقق| الدخول| التأكيد)?)[^\d]{0,80}(\d{4,9})(?!\d)/i);
  const sourceEmails = visible.match(emailPattern) || [];
  const sourceGmail = sourceEmails.map(normalize).find(email => /@gmail\.com$/.test(email) && email !== normalize(targetAccountEmail)) || null;
  const combined = `${visible} ${normalize(from)}`;
  const serviceType = gmailForwarding ? 'gmail' : /crunchyroll/i.test(combined) ? 'crunchyroll' : /chatgpt|openai/i.test(combined) ? 'chatgpt' : 'other';
  const messageType = gmailForwarding ? 'forwarding_confirmation' : verification ? 'verification_code' : /approve|confirm|تأكيد الدخول/i.test(visible) ? 'login_approval' : 'other';
  return {
    serviceType, messageType, sourceGmail, forwardedFromEmail: sourceGmail,
    code: gmailForwarding ? nineDigit?.[1] || null : verification?.[1] || null,
    confirmationUrl: gmailForwarding ? confirmationUrl : null, confirmationLink: gmailForwarding ? confirmationUrl : null,
  };
}

function safeGoogleUrl(value) {
  try {
    const url = new URL(String(value || ''));
    const host = url.hostname.toLowerCase(), googleHost = host === 'google.com' || host.endsWith('.google.com');
    const isMailSettings = ['mail-settings.google.com','isolated.mail.google.com'].includes(host) && /^\/mail\//.test(url.pathname);
    return url.protocol === 'https:' && googleHost && (isMailSettings || /vf-/i.test(url.pathname + url.search)) && !url.username && !url.password ? url : null;
  } catch { return null; }
}

export function googleConfirmationSuccess(html) {
  // A successful HTTP response may be the consent page, an expired link, or
  // a sign-in screen. Only accept explicit success text in visible content.
  const text = String(html).replace(/<(script|style|head)\b[^>]*>[\s\S]*?<\/\1>/gi,' ')
    .replace(/<[^>]+>/g,' ').replace(/&nbsp;|&#160;|&#xa0;/gi,' ')
    .replace(/[\u200e\u200f\u202a-\u202e]/g,'').replace(/\s+/g,' ').trim();
  if (/\b(?:not confirmed|not yet confirmed|unable to confirm|confirmation failed|could not confirm|link has expired)\b|لم يتم تأكيد|تعذّر تأكيد|انتهت صلاحية/i.test(text)) return false;
  return /\b(?:forwarding (?:has (?:already )?been |is (?:already )?)?confirmed|confirmation success(?:ful)?|(?:you )?may now forward (?:mail|messages)|you(?: have)? (?:successfully |already )?confirmed (?:that |the forwarding)|(?:can|may) now (?:automatically )?forward (?:mail|messages)|forwarding (?:address|request) (?:has (?:already )?been |is (?:already )?)confirmed)\b/i.test(text)
    || /(?:تم (?:بنجاح )?تأكيد (?:إعادة التوجيه|عنوان (?:إعادة )?التوجيه|طلب (?:إعادة )?التوجيه|التوجيه|إعادة توجيه|أن )|يمكنك الآن (?:إعادة )?توجيه (?:الرسائل|البريد)|تم التأكيد بنجاح)/.test(text);
}
const redirectStatuses = new Set([301, 302, 303, 307, 308]);

async function fetchGoogleConfirmation(url, { method = 'GET', body, signal }) {
  for (let hop = 0; hop <= 3; hop++) {
    const response = await fetch(url, {
      method, body, signal, redirect:'manual',
      headers: { accept:'text/html', ...(body ? { 'content-type':'application/x-www-form-urlencoded' } : {}) },
    });
    if (!redirectStatuses.has(response.status)) return { response, url };
    const location = response.headers.get('location');
    await response.body?.cancel();
    url = location ? safeGoogleUrl(new URL(location, url)) : null;
    if (!url) return { response, url: null };
    if (response.status === 303 || (method === 'POST' && [301, 302].includes(response.status))) {
      method = 'GET';
      body = undefined;
    }
  }
  return { response: null, url: null };
}

export async function attemptGoogleForwardingConfirmation(value) {
  const url = safeGoogleUrl(value);
  if (!url) return { status: 'manual_required', httpStatus: null };
  try {
    const signal = AbortSignal.timeout(10_000);
    const { response:first, url:finalUrl } = await fetchGoogleConfirmation(url, { signal });
    if (!finalUrl) return { status: 'manual_required', httpStatus: first?.status ?? null };
    const html = await first.text();
    if (first.ok && googleConfirmationSuccess(html)) return { status: 'confirmed', httpStatus: first.status };
    if (!first.ok) return {status:'failed',httpStatus:first.status};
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
    if (method === 'GET') for (const [key, value] of body) actionUrl.searchParams.set(key, value);
    const { response:confirmed, url:verifiedUrl } = await fetchGoogleConfirmation(actionUrl, {
      method, body:method === 'POST' ? body : undefined, signal,
    });
    if (!verifiedUrl) return { status:'manual_required', httpStatus:confirmed?.status ?? null };
    const resultText = await confirmed.text();
    return { status: confirmed.ok && googleConfirmationSuccess(resultText) ? 'confirmed' : 'manual_required', httpStatus: confirmed.status };
  } catch { return { status: 'failed', httpStatus: null }; }
}

export async function storeInboundVerification(db, message) {
  const decoded = await decodeInboundMail(message);
  const parsed = parseInboundVerification({ ...message, subject:decoded.subject, textBody:decoded.text, alreadyDecoded:true });
  const payload = parsed.code || parsed.confirmationUrl || parsed.messageType === 'forwarding_confirmation'
    ? encryptSensitivePayload({ code: parsed.code, confirmationUrl: parsed.confirmationUrl, confirmation_link: parsed.confirmationUrl, subject: decoded.subject, sourceText: parsed.messageType === 'forwarding_confirmation' ? decoded.text.slice(0, 60_000) : undefined }) : null;
  let confirmation = { status: parsed.messageType === 'forwarding_confirmation' ? 'pending' : 'not_applicable', httpStatus: null };
  if (parsed.confirmationUrl && normalize(message.from) === 'forwarding-noreply@google.com') {
    confirmation = await attemptGoogleForwardingConfirmation(parsed.confirmationUrl);
  }
  const record = {
    provider_message_id: String(message.messageId), target_account_email: normalize(message.targetAccountEmail),
    source_gmail: parsed.sourceGmail, sender_domain: normalize(message.from).split('@').pop() || null,
    service_type: parsed.serviceType, message_type: parsed.messageType, encrypted_payload: payload,
    auto_confirm_status: confirmation.status, auto_confirm_http_status: confirmation.httpStatus,
    confirmed_at: confirmation.status === 'confirmed' ? new Date().toISOString() : null,
  };
  const result = await db('inbound_verification_messages', { method: 'POST', headers: { Prefer: 'resolution=ignore-duplicates,return=representation' }, body: JSON.stringify(record) });
  if (!result.ok && result.status !== 409) throw new Error('Inbound verification write failed');
  // Once an inbox has been confirmed, Google may send another copy of the
  // confirmation message. Keep all rows for that source in the same state.
  let finalAutoConfirmStatus = confirmation.status;
  if (parsed.messageType === 'forwarding_confirmation' && parsed.sourceGmail) {
    const sameSource = `inbound_verification_messages?source_gmail=eq.${encodeURIComponent(parsed.sourceGmail)}&message_type=eq.forwarding_confirmation&auto_confirm_status=eq.confirmed&limit=1`;
    const prior = await db(sameSource);
    if (prior.ok && (await prior.json()).length) {
      await db(`inbound_verification_messages?source_gmail=eq.${encodeURIComponent(parsed.sourceGmail)}&message_type=eq.forwarding_confirmation`, {
        method:'PATCH', body:JSON.stringify({ auto_confirm_status:'confirmed', confirmed_at:new Date().toISOString() }),
      });
      finalAutoConfirmStatus = 'confirmed';
    }
  }
  return { ...parsed, autoConfirmStatus: finalAutoConfirmStatus };
}

export function reparseStoredInboundVerification(row) {
  const previous = revealInboundPayload(row);
  if (!previous.sourceText) return { parsed:null, encryptedPayload:null };
  const parsed = parseInboundVerification({ subject:previous.subject, textBody:previous.sourceText, from:row.sender_domain || '', targetAccountEmail:row.target_account_email, alreadyDecoded:true });
  const encryptedPayload = encryptSensitivePayload({ code:parsed.code, confirmationUrl:parsed.confirmationUrl, confirmation_link:parsed.confirmationUrl, subject:previous.subject, sourceText:previous.sourceText });
  return { parsed, encryptedPayload };
}

export function revealInboundPayload(row) {
  return decryptSensitivePayload(row?.encrypted_payload) || {};
}
