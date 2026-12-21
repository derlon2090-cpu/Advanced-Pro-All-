import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

import { PREFIX, IV_BYTES, TAG_BYTES, encryptionKey } from './imap-envelope.js';
export { checkImapEncryption } from './imap-envelope.js';

export function encryptImapSecret(plainText, secret = process.env.IMAP_ENCRYPTION_KEY) {
  const normalized = typeof plainText === 'string' ? plainText.replace(/\s+/g, '') : '';
  if (!normalized) throw new TypeError('Missing IMAP secret');
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', encryptionKey(secret), iv, { authTagLength: TAG_BYTES });
  cipher.setAAD(Buffer.from(PREFIX));
  const ciphertext = Buffer.concat([cipher.update(normalized, 'utf8'), cipher.final()]);
  return PREFIX + Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString('base64url');
}

export function decryptImapSecret(payload, secret = process.env.IMAP_ENCRYPTION_KEY) {
  if (typeof payload !== 'string' || !payload.startsWith(PREFIX)) return null;
  try {
    const encoded = payload.slice(PREFIX.length);
    const bytes = Buffer.from(encoded, 'base64url');
    const offset = IV_BYTES + TAG_BYTES;
    if (bytes.length <= offset || bytes.toString('base64url') !== encoded) return null;
    const decipher = createDecipheriv('aes-256-gcm', encryptionKey(secret), bytes.subarray(0, IV_BYTES), {
      authTagLength: TAG_BYTES,
    });
    decipher.setAAD(Buffer.from(PREFIX));
    decipher.setAuthTag(bytes.subarray(IV_BYTES, offset));
    return Buffer.concat([decipher.update(bytes.subarray(offset)), decipher.final()]).toString('utf8');
  } catch {
    return null;
  }
}

import { ImapFlow } from 'imapflow';
import PostalMime from 'postal-mime';
import { classifyOtpMail, trustedSender } from './otp-mail.js';
import { gate, mailEvidence } from './otp-gate.js';

const IMAP_THROTTLE_MS = 4000;
const IMAP_LOOKBACK_MS = 290_000;

export async function syncAccountImapIfDue(db, accountId) {
  const secret = process.env.IMAP_ENCRYPTION_KEY;
  if (!secret || !accountId) return { synced: false, reason: 'disabled' };

  try {
    const query = new URLSearchParams({
      select: 'id,mailbox_alias,imap_app_password_enc,imap_last_checked_at',
      id: `eq.${accountId}`,
      limit: '1',
    });
    const res = await db(`email_accounts?${query}`);
    if (!res?.ok) return { synced: false, reason: 'lookup_failed' };
    const [account] = await res.json();
    if (!account?.imap_app_password_enc || !account?.mailbox_alias) {
      return { synced: false, reason: 'not_configured' };
    }

    const lastChecked = account.imap_last_checked_at ? Date.parse(account.imap_last_checked_at) : 0;
    if (lastChecked && Date.now() - lastChecked < IMAP_THROTTLE_MS) {
      return { synced: false, reason: 'throttled' };
    }

    const cutoffIso = new Date(Date.now() - IMAP_THROTTLE_MS).toISOString();
    const lockRes = await db(
      `email_accounts?id=eq.${encodeURIComponent(accountId)}&or=(imap_last_checked_at.is.null,imap_last_checked_at.lt.${encodeURIComponent(cutoffIso)})`,
      {
        method: 'PATCH',
        headers: { Prefer: 'return=representation' },
        body: JSON.stringify({ imap_last_checked_at: new Date().toISOString() }),
      }
    );
    if (!lockRes?.ok) return { synced: false, reason: 'lock_failed' };
    const locked = await lockRes.json();
    if (!Array.isArray(locked) || !locked.length) return { synced: false, reason: 'concurrent_skip' };

    const pass = decryptImapSecret(account.imap_app_password_enc, secret);
    const client = new ImapFlow({
      host: 'imap.gmail.com',
      port: 993,
      secure: true,
      logger: false,
      connectionTimeout: 5000,
      greetingTimeout: 4000,
      socketTimeout: 8000,
      auth: { user: account.mailbox_alias, pass },
    });

    const cutoffTime = Date.now() - IMAP_LOOKBACK_MS;
    const sinceDate = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const messages = [];

    await client.connect();
    try {
      const mailboxLock = await client.getMailboxLock('[Gmail]/All Mail', { readOnly: true });
      try {
        const uids = await client.search({ from: 'crunchyroll.com', since: sinceDate }, { uid: true });
        for await (const msg of client.fetch(uids.slice(-5), { uid: true, internalDate: true, source: true }, { uid: true })) {
          const msgTime = msg.internalDate ? new Date(msg.internalDate).getTime() : Date.now();
          if (msgTime < cutoffTime) continue;
          const parsed = await PostalMime.parse(msg.source);
          messages.push({
            uid: msg.uid,
            received_at: new Date(msgTime).toISOString(),
            messageId: parsed.messageId || `imap-${account.id}-${msg.uid}`,
            from: parsed.from?.address || '',
            subject: parsed.subject || '',
            text: parsed.text || '',
            html: parsed.html || '',
          });
        }
      } finally {
        mailboxLock.release();
      }
    } finally {
      await client.logout().catch(() => {});
    }

    let ingested = 0;
    for (const msg of messages) {
      if (!trustedSender(msg.from, msg.from)) continue;
      const classified = classifyOtpMail({ subject: msg.subject, text: msg.text, html: msg.html });
      if (classified.kind === 'ignored_other') continue;

      const evidence = mailEvidence({
        ...classified,
        received_at: msg.received_at,
        messageId: msg.messageId,
      });
      if (!evidence) continue;

      if (classified.kind === 'login_otp') {
        const buffered = await db('rpc/buffer_pre_window_otp', {
          method: 'POST',
          body: JSON.stringify({ p_account: account.id, p_data: evidence }),
        }).catch(() => null);
        const bufResult = buffered?.ok ? await buffered.json() : null;
        if (bufResult?.status === 'buffered') {
          ingested++;
          continue;
        }
      }

      await gate(db, 'mail', account.id, null, evidence);
      ingested++;
    }

    return { synced: true, fetched: messages.length, ingested };
  } catch (error) {
    console.error('imap_sync_failed', { accountId, message: String(error?.message || 'unknown').slice(0, 120) });
    return { synced: false, reason: 'error' };
  }
}
