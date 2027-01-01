import {earlyMailReason,mailDiagnostic,recordImapSync} from './otp-diagnostics.js';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

import { PREFIX, IV_BYTES, TAG_BYTES, encryptionKey } from './imap-envelope.js';
export { checkImapEncryption } from './imap-envelope.js';

export function encryptImapSecret(plainText, secret = process.env.IMAP_ENCRYPTION_KEY) {
  const normalized = typeof plainText === 'string' ? plainText.replace(/\s+/g, '') : '';
  if (!normalized) throw new TypeError('Missing IMAP secret');
  const iv = randomBytes(IV_BYTES);
  const key = encryptionKey(secret);
  try {
    const cipher = createCipheriv('aes-256-gcm', key, iv, { authTagLength: TAG_BYTES });
    cipher.setAAD(Buffer.from(PREFIX));
    const ciphertext = Buffer.concat([cipher.update(normalized, 'utf8'), cipher.final()]);
    return PREFIX + Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString('base64url');
  } finally {
    if (key !== secret) key.fill(0);
  }
}

export function decryptImapSecret(payload, secret = process.env.IMAP_ENCRYPTION_KEY) {
  if (typeof payload !== 'string' || !payload.startsWith(PREFIX)) return null;
  let key = null;
  try {
    const encoded = payload.slice(PREFIX.length);
    const bytes = Buffer.from(encoded, 'base64url');
    const offset = IV_BYTES + TAG_BYTES;
    if (bytes.length <= offset || bytes.toString('base64url') !== encoded) return null;
    key = encryptionKey(secret);
    const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, IV_BYTES), {
      authTagLength: TAG_BYTES,
    });
    decipher.setAAD(Buffer.from(PREFIX));
    decipher.setAuthTag(bytes.subarray(IV_BYTES, offset));
    return Buffer.concat([decipher.update(bytes.subarray(offset)), decipher.final()]).toString('utf8');
  } catch {
    return null;
  } finally {
    if (key && key !== secret) key.fill(0);
  }
}

import { classifyOtpMail, trustedSender } from './otp-mail.js';
import { gate, mailEvidence, otpMailVerdict } from './otp-gate.js';

const IMAP_LOOKBACK_MS = 86_400_000;
const rejectMail = reason => console.warn('imap_otp_rejected', { reason });

export async function syncAccountImapIfDue(db, accountId, diagnosticWindow={}) {
  if (typeof accountId!=='string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(accountId))
    return {synced:false,reason:mailDiagnostic('order_mismatch')};
  const scan={started:new Date().toISOString(),status:'ok'};
  const result=await scanMailbox(db,accountId,diagnosticWindow,scan);
  if (!['throttled','concurrent_skip'].includes(result.reason)) {
    if (!result.synced) scan.status=scan.rejection=result.reason;
    await recordImapSync(db,diagnosticWindow.orderId,accountId,scan);
  }
  return result;
}

async function scanMailbox(db,accountId,diagnosticWindow,scan) {
  let stage='lock_failed';
  let checkedAt;
  const markHealth=async reason=>{
    if(!checkedAt)return;
    try{
      // A late result must not overwrite newer credentials or a manual pause.
      const result=await db('email_accounts?id=eq.'+accountId+'&imap_last_checked_at=eq.'+encodeURIComponent(checkedAt)+
        '&imap_circuit_opened_at=is.null&operational_status=neq.quarantined',{
        method:'PATCH',signal:AbortSignal.timeout(2500),
        body:JSON.stringify({health_checked_at:checkedAt,last_imap_error:reason,...(!reason&&{imap_fail_count:0})})
      });
      if(!result.ok)mailDiagnostic('imap_state_write_failed');
    }catch{mailDiagnostic('imap_state_write_failed')}
  };
  const failure=reason=>({synced:false,reason:mailDiagnostic(reason)});
  try {
    // The DB clock and account row lock are shared by all Vercel instances.
    // Only the winner gets credentials. Failed logins also consume the cooldown.
    const res=await db('rpc/claim_imap_sync_slot',{method:'POST',signal:AbortSignal.timeout(3000),
      body:JSON.stringify({p_account_id:accountId,p_cooldown_seconds:diagnosticWindow.cooldown===9?9:15})});
    if (!res?.ok) return failure('lock_failed');
    const claimed=await res.json();
    if (claimed===false) return {synced:false,reason:'throttled'};
    if (claimed!==true) return failure('lock_failed');
    const secret=process.env.IMAP_ENCRYPTION_KEY;
    if (!secret) return failure('missing_key');
    try { const k = encryptionKey(secret); if (k !== secret) k.fill(0); } catch { return failure('missing_key'); }

    // Recheck the exact order/window after claiming the account-wide slot.
    stage='lookup_failed';
    const query=new URLSearchParams({
      select:'id,mailbox_alias,imap_app_password_enc,imap_last_checked_at,otp_sessions!inner(order_id)',
      id:'eq.'+accountId,is_active:'eq.true',archived_at:'is.null',service_type:'eq.crunchyroll',
      imap_circuit_opened_at:'is.null',operational_status:'neq.quarantined',
      'otp_sessions.order_id':'eq.'+diagnosticWindow.orderId,'otp_sessions.started_at':'eq.'+diagnosticWindow.start,
      'otp_sessions.status':'eq.waiting','otp_sessions.expires_at':'gt.now','otp_sessions.code_received_at':'is.null'
    });
    const lookup=await db('email_accounts?'+query,{signal:AbortSignal.timeout(3000)});
    if(!lookup?.ok)return failure(stage);
    const [account]=await lookup.json();
    if(!account)return {synced:false,reason:'concurrent_skip'};
    if (account.id!==accountId) return failure('order_mismatch');
    checkedAt=account.imap_last_checked_at;
    if (!Number.isFinite(Date.parse(checkedAt))) return failure('lock_failed');
    if (!account.imap_app_password_enc || !account.mailbox_alias) {
      return failure('no_imap_link');
    }
    if (!/^[^\s@]+@(gmail|googlemail)\.com$/i.test(String(account.mailbox_alias).trim())) {
      return failure('ineligible_account');
    }

    const pass = decryptImapSecret(account.imap_app_password_enc, secret);
    if (!pass) {
      await markHealth('decrypt_failed');
      return failure('decrypt_failed');
    }
    stage='imap_connect_failed';
    const [{ImapFlow},{default:PostalMime}]=await Promise.all([import('imapflow'),import('postal-mime')]);
    const client = new ImapFlow({
      host: 'imap.gmail.com',
      port: 993,
      secure: true,
      tls: { rejectUnauthorized: true, minVersion: 'TLSv1.2' },
      logger: false,
      connectionTimeout: 5000,
      greetingTimeout: 4000,
      socketTimeout: 8000,
      auth: { user: account.mailbox_alias.trim(), pass },
    });

    client.on('error', () => rejectMail('imap_socket_error'));
    const cutoffTime = Date.now() - IMAP_LOOKBACK_MS;
    const sinceDate = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const messages = [];
    let complete = true;

    let syncTimer;
    const syncDeadline = new Promise((_, reject) => { syncTimer = setTimeout(() => reject(new Error('imap_total_timeout')), 10_000); });
    const work = (async () => {
      await client.connect();
      stage='imap_folder_unavailable';
      const mailboxLock = await client.getMailboxLock('[Gmail]/All Mail', { readOnly: true });
      try {
        stage='imap_search_failed';
        const uids = await client.search({ from: 'crunchyroll.com', since: sinceDate }, { uid: true });
        if (!Array.isArray(uids)) throw Error('imap_search_failed');
        if (!uids.length) return;
        // A partial fetch must never count as a clean post-expiry check.
        stage='imap_fetch_failed';
        const pending=new Set(uids.slice(-30));
        if(pending.size!==uids.length)complete=false;
        for await (const msg of client.fetch([...pending], { uid: true, internalDate: true, source: true }, { uid: true })) {
          pending.delete(msg.uid);
          if(!msg.source){complete=false;continue}
          if (msg.source && msg.source.length > 2 * 1024 * 1024) { complete=false; rejectMail('oversized_message'); continue; }

          const msgTime = msg.internalDate ? new Date(msg.internalDate).getTime() : NaN;
          if (!Number.isFinite(msgTime) || msgTime > Date.now()) {
            complete=false; rejectMail('invalid_or_future_arrival');
            continue;
          }
          if (msgTime < cutoffTime) continue;
          stage='imap_message_invalid';
          const parsed = await PostalMime.parse(msg.source);
          stage='imap_fetch_failed';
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
        if(pending.size)complete=false;
      } finally {
        mailboxLock.release();
      }
    })();
    work.catch(() => {});
    try {
      await Promise.race([work, syncDeadline]);
    } finally {
      clearTimeout(syncTimer);
      let logoutTimer;
      try {
        await Promise.race([client.logout().catch(() => {}), new Promise(r => { logoutTimer = setTimeout(r, 500); })]);
      } finally {
        clearTimeout(logoutTimer);
      }
      try { client.close(); } catch {}
    }

    // A real authenticated scan supplies fresh evidence after long idle periods.
    await markHealth(null);
    stage='gate_unavailable';
    let ingested = 0, rejectedReason, formatFailure;
    messages.sort((a,b)=>Date.parse(a.received_at)-Date.parse(b.received_at)||a.uid-b.uid);
    for (const msg of messages) {
      if (!trustedSender(msg.from, msg.from)) {
        if (!scan.received) scan.rejection='untrusted_sender';
        continue;
      }
      const classified = classifyOtpMail({ subject: msg.subject, text: msg.text, html: msg.html });
      if (classified.kind === 'ignored_other') {
        if (classified.drop_reason) {
          rejectMail(classified.drop_reason);
          scan.rejection=classified.drop_reason;
          if (classified.code_parsed) {
            scan.received=msg.received_at;
            scan.result=classified.missing_field || classified.drop_reason;
          }
          if(['device_or_location_missing','otp_regex_miss','otp_code_conflict'].includes(classified.drop_reason)&&
            Date.parse(msg.received_at)>=Date.parse(diagnosticWindow.start))formatFailure=classified.drop_reason;
        }
        if(classified.drop_reason||/login (?:failed|denied|rejected)|sign[ -]?in (?:failed|denied)|فشل تسجيل الدخول|رفض تسجيل الدخول/i.test(msg.subject))
          complete=false;
        continue;
      }

      const isCode=classified.kind==='login_otp';
      if (isCode) {
        scan.received=msg.received_at;
        scan.result='sealing_failed';
        stage='sealing_failed';
      }
      const evidence = mailEvidence({
        ...classified,
        received_at: msg.received_at,
        messageId: msg.messageId,
      });
      stage='gate_unavailable';
      if (!evidence) {
        if (isCode) scan.result=scan.rejection=Date.now()-Date.parse(msg.received_at)>300000?'outside_window':'invalid_evidence';
        rejectMail('invalid_or_stale_evidence');
        continue;
      }

      const result = await gate(db, 'mail', account.id, null, {...evidence, imap_uid:msg.uid});
      if (isCode) {
        scan.result=otpMailVerdict(result,diagnosticWindow.orderId);
        scan.rejection=['approved','allowed_with_note'].includes(scan.result)?null:scan.result;
      }
      if (result.status==='unavailable') {complete=false;mailDiagnostic('imap_sync_failed','gate_unavailable')}
      // This is a diagnostic for already rejected mail. Never buffer or retry its contents.
      if(result.status==='unsolicited_otp_attempt' && classified.kind==='login_otp'){
        const reason=earlyMailReason({start:diagnosticWindow.start,now:diagnosticWindow.now,
          observed:diagnosticWindow.observed,received:msg.received_at,family:evidence.family});
        if(reason!=='no_recent_code')rejectedReason=reason;
      }
      if (['duplicate','older_code'].includes(result.status)) continue;
      if (!['approved','allowed_with_note','login_confirmed','forbidden_email_action'].includes(result.status)) {
        rejectMail(({blocked:'device_or_country_mismatch', unsolicited_otp_attempt:'outside_matching_window',
          browser_login_attempt:'browser_blocked', device_mismatch_otp:'reset_device_mismatch',
          otp_resend_mismatch:'resend_mismatch',otp_confirmation_mismatch:'confirmation_mismatch'})[result.status] || 'gate_rejected');
        continue;
      }
      ingested++;
    }

    // Only publish the start of a successfully completed scan. A newer scan owns its own lock.
    if (!complete) scan.status='partial_scan';
    if (complete) {
      stage='heartbeat_failed';
      const saved=await db('email_accounts?id=eq.'+accountId+'&imap_last_checked_at=eq.'+encodeURIComponent(checkedAt),
        {method:'PATCH',body:JSON.stringify({imap_last_success_at:checkedAt})});
      if (!saved.ok) {
        scan.status=mailDiagnostic('heartbeat_failed');
        return {synced:true,reason:scan.status};
      }
    }
    const reason=formatFailure||(complete?rejectedReason:mailDiagnostic('partial_scan'));
    return { synced: true, fetched: messages.length, ingested, ...(reason&&{reason}) };
  } catch(error) {
    const detail=error?.message==='imap_total_timeout'?'imap_total_timeout':
      error?.authenticationFailed===true || (stage==='imap_connect_failed' &&
        /AUTHENTICATIONFAILED|invalid credentials|application-specific password/i.test(
          [error?.code,error?.serverResponseCode,error?.responseText,error?.message].join(' ')))?'auth_failed':stage;
    if(detail==='auth_failed')await markHealth(detail);
    return failure(detail);
  }
}

export async function verifyImapCredentials(email, appPassword) {
  const checkedAt = new Date().toISOString();
  const normalizedEmail = typeof email === 'string' ? email.trim().toLowerCase() : '';
  const normalizedPass = typeof appPassword === 'string' ? appPassword.replace(/\s+/g, '') : '';
  if (!/^[^\s@]+@(gmail|googlemail)\.com$/.test(normalizedEmail) || !/^[a-zA-Z0-9]{16}$/.test(normalizedPass)) {
    return { verified: false, code: 'invalid_format', checkedAt };
  }
  const {ImapFlow}=await import('imapflow');
  const client = new ImapFlow({
    host: 'imap.gmail.com',
    port: 993,
    secure: true,
    tls: { rejectUnauthorized: true, minVersion: 'TLSv1.2' },
    logger: false,
    connectionTimeout: 5000,
    greetingTimeout: 4000,
    socketTimeout: 8000,
    auth: { user: normalizedEmail, pass: normalizedPass },
  });
  client.on('error', () => {});
  let timer;
  const connectPromise = client.connect();
  connectPromise.catch(() => {});
  const timeoutGuard = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const err = new Error('IMAP_TIMEOUT');
      err.code = 'ETIMEDOUT';
      try { client.close(); } catch { /* ignore */ }
      reject(err);
    }, 9000);
  });
  try {
    await Promise.race([connectPromise, timeoutGuard]);
    let logoutTimer;
    try {
      await Promise.race([client.logout().catch(() => {}), new Promise(resolve => { logoutTimer = setTimeout(resolve, 1500); })]);
    } finally {
      clearTimeout(logoutTimer);
    }
    return { verified: true, code: 'ok', checkedAt: new Date().toISOString() };
  } catch (error) {
    const code = String(error?.code || '').toUpperCase();
    const responseText = String(error?.responseText || '');
    const msg = String(error?.message || '');
    if (error?.authenticationFailed === true || /auth|credential|login|invalid|app[- ]?password|application-specific/i.test(responseText + ' ' + msg)) {
      return { verified: false, code: 'auth_failed', checkedAt: new Date().toISOString() };
    }
    if (code === 'ETIMEDOUT' || code === 'TIMEOUT' || /timeout/i.test(code + ' ' + msg)) {
      return { verified: false, code: 'timeout', checkedAt: new Date().toISOString() };
    }
    return { verified: false, code: 'connection_failed', checkedAt: new Date().toISOString() };
  } finally {
    clearTimeout(timer);
    try { client.close(); } catch { /* ignore */ }
  }
}
