import tls from 'node:tls';
import { decryptPassword } from './account-credentials.js';
import { decryptImapSecret } from './gmail-imap.js';
import { encryptionKey } from './imap-envelope.js';
import { generateTotp } from './totp.js';
import { decryptTotpSecret } from './credential-secrets.js';

const MAX_IMAP_BUFFER = 65536;
const ALLOWED_IMAP_HOSTS = new Set(['imap.gmail.com', 'imap.googlemail.com']);
const GMAIL_ALIAS = /^[^\s@]+@(gmail|googlemail)\.com$/i;
const KNOWN_IMAP_ERRORS = new Set([
  'timeout',
  'connection_closed',
  'connection_failed',
  'auth_failed',
  'imap_rejected',
  'imap_response_too_large',
]);

const imapCommand = (socket, command, tag, timeoutMs = 8000) => new Promise((resolve, reject) => {
  let buffer = '';
  let settled = false;
  const tagReply = new RegExp(`(?:^|\\r?\\n)${tag} (OK|NO|BAD)\\b`, 'i');
  const done = (error, result) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    socket.off('data', onData);
    socket.off('close', onClose);
    socket.off('error', onError);
    error ? reject(error) : resolve(result);
  };
  const timer = setTimeout(() => done(new Error('timeout')), timeoutMs);
  const onClose = () => done(new Error('connection_closed'));
  const onError = () => done(new Error('connection_failed'));
  const onData = chunk => {
    buffer += chunk.toString('utf8');
    if (buffer.length > MAX_IMAP_BUFFER) return done(new Error('imap_response_too_large'));
    const match = buffer.match(tagReply);
    if (match) {
      done(match[1].toUpperCase() === 'OK' ? null : new Error(command.startsWith('LOGIN ') ? 'auth_failed' : 'imap_rejected'), buffer);
    }
  };
  socket.on('data', onData);
  socket.once('close', onClose);
  socket.once('error', onError);
  socket.write(`${tag} ${command}\r\n`);
});

function resolveImapCredentials(account) {
  const modernEnc = account?.imap_app_password_enc;
  if (typeof modernEnc === 'string' && modernEnc.trim()) {
    const secret = process.env.IMAP_ENCRYPTION_KEY;
    if (!secret) return { ok: false, reason: 'missing_key' };
    let key = null;
    try {
      key = encryptionKey(secret);
    } catch {
      return { ok: false, reason: 'missing_key' };
    } finally {
      if (key && key !== secret) key.fill(0);
    }
    const password = decryptImapSecret(modernEnc, secret);
    if (!password) return { ok: false, reason: 'decrypt_failed' };
    const user = String(account?.mailbox_alias || '').trim();
    if (!GMAIL_ALIAS.test(user)) return { ok: false, reason: 'imap_host_blocked' };
    return { host: 'imap.gmail.com', port: 993, user, password };
  }

  const connection = account?.encrypted_connection || {}, imap = connection.imap || {};
  const host = String(imap.host || connection.imap_host || '').trim().toLowerCase();
  const user = String(imap.user || connection.imap_user || account?.mailbox_alias || '').trim();
  const encryptedPassword = imap.password || connection.imap_password;
  const password = decryptPassword(encryptedPassword);
  if (!host || !user || !password) return { ok: null, reason: 'imap_not_configured' };
  const port = Math.min(Math.max(Number(imap.port || connection.imap_port) || 993, 1), 65535);
  return { host, port, user, password };
}

export async function pingImapAccount(account) {
  const creds = resolveImapCredentials(account);
  if ('ok' in creds) return creds;
  const { host, port, user, password } = creds;
  if (!ALLOWED_IMAP_HOSTS.has(host) || port !== 993) return { ok: false, reason: 'imap_host_blocked' };
  if (/[\r\n\0]/.test(user) || /[\r\n\0]/.test(password)) return { ok: false, reason: 'imap_invalid_chars' };
  const socket = tls.connect({ host, port: 993, servername: host, rejectUnauthorized: true, minVersion: 'TLSv1.2' });
  socket.on('error', () => {});
  let deadline;
  try {
    const work = (async () => {
      await new Promise((resolve, reject) => {
        const onConnect = () => { socket.off('error', onErr); socket.off('close', onClose); resolve(); };
        const onErr = () => { socket.off('secureConnect', onConnect); socket.off('close', onClose); reject(new Error('connection_failed')); };
        const onClose = () => { socket.off('secureConnect', onConnect); socket.off('error', onErr); reject(new Error('connection_closed')); };
        socket.once('secureConnect', onConnect);
        socket.once('error', onErr);
        socket.once('close', onClose);
      });
      const escaped = value => `"${String(value).replace(/(["\\])/g, '\\$1')}"`;
      await imapCommand(socket, `LOGIN ${escaped(user)} ${escaped(password)}`, 'A001');
      await imapCommand(socket, 'NOOP', 'A002');
      socket.write('A003 LOGOUT\r\n');
    })();
    work.catch(() => {});
    await Promise.race([
      work,
      new Promise((_, reject) => {
        deadline = setTimeout(() => { socket.destroy(); reject(new Error('timeout')); }, 8000);
      }),
    ]);
    return { ok: true };
  } catch (error) {
    const msg = String(error?.message || '');
    return { ok: false, reason: KNOWN_IMAP_ERRORS.has(msg) ? msg : 'connection_failed' };
  } finally {
    clearTimeout(deadline);
    socket.destroy();
  }
}

export function checkTotpAccount(account) {
  if (account?.service_type !== 'chatgpt') return { ok: null, reason: 'not_chatgpt' };
  if (!account.totp_secret) return { ok: false, reason: 'totp_not_configured' };
  try { const secret=decryptTotpSecret(account.totp_secret); if (!secret) return {ok:false,reason:'totp_invalid'}; const result=generateTotp(secret); return /^\d{6}$/.test(result.code) ? { ok: true } : { ok: false, reason: 'totp_invalid' }; }
  catch { return { ok: false, reason: 'totp_invalid' }; }
}