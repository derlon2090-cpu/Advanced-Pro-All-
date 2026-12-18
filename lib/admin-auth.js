import { createHmac, timingSafeEqual } from 'node:crypto';

const sessionName = '__Host-admin_session';
export const adminSessionAge = 365 * 24 * 60 * 60;

// ADMIN_SESSION_SECRET is deliberately separate from database credentials.  The
// old browser secret is accepted only when reading an existing session so a
// rotation does not log every administrator out at once.
const sessionSecret = () => process.env.ADMIN_SESSION_SECRET;
const legacySessionSecret = () => process.env.ADMIN_BROWSER_SECRET;
const sessionSecretsForRead = () => [sessionSecret(), legacySessionSecret()].filter(Boolean);
const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
const signature = (value, secret = sessionSecret()) => createHmac('sha256', secret).update(value).digest('base64url');

export function configured() {
  return Boolean(supabaseConfig().url && supabaseConfig().key && process.env.ADMIN_EMAILS);
}

export function supabaseConfig() {
  return {
    url: process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL,
    key: process.env.SUPABASE_ANON_KEY || process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY,
  };
}

function adminEmails() {
  const parse = raw => (raw || '').split(',').map(value => value.trim().replace(/^["']|["']$/g, '').toLowerCase()).filter(Boolean);
  const base = parse(process.env.ADMIN_EMAILS);
  return base.length ? base.concat(parse(process.env.ADMIN_ADDITIONAL_EMAILS)) : [];
}

export function allowedAdmin(email) {
  return typeof email === 'string' && adminEmails().includes(email.toLowerCase());
}

export function primaryAdminEmail() {
  return adminEmails()[0] || null;
}

export function tokenFromRequest(request) {
  return (request.headers?.cookie || '').split(';').map(value => value.trim()).find(value => value.startsWith(`${sessionName}=`))?.slice(sessionName.length + 1);
}

export function verifyAdminSession(request) {
  if (!sessionSecret()) return null;
  try {
    const token = decodeURIComponent(tokenFromRequest(request) || '');
    const match = /^([A-Za-z0-9_-]{1,1024})\.([A-Za-z0-9_-]{43})$/.exec(token);
    if (!match) return null;
    const [, payload, supplied] = match;
    const valid = sessionSecretsForRead().some(secret => {
      const expected = signature(payload, secret);
      return supplied.length === expected.length && timingSafeEqual(Buffer.from(supplied), Buffer.from(expected));
    });
    if (!valid) return null;
    const value = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (value.v !== 1 || !allowedAdmin(value.email || '') || !/^[a-f0-9]{64}$/.test(value.device_id || '') || Number(value.exp) <= Math.floor(Date.now() / 1000)) return null;
    return { email:value.email, device_id:value.device_id, expires_at:new Date(Number(value.exp)*1000).toISOString() };
  } catch {
    return null;
  }
}

export function authenticatedAdmin(request, identity) {
  const session = verifyAdminSession(request);
  return session && identity?.owner_state === 'trusted' && session.device_id === identity.p_device_hash ? session : null;
}

export function appendCookie(response, value) {
  const previous = response.getHeader('Set-Cookie');
  response.setHeader('Set-Cookie', previous ? [].concat(previous, value) : value);
}

export function setSession(response, { email, deviceHash }) {
  if (!sessionSecret()) throw new Error('ADMIN_SESSION_SECRET is not configured');
  const now=Math.floor(Date.now()/1000),payload=encode({v:1,email:String(email).toLowerCase(),device_id:deviceHash,iat:now,exp:now+adminSessionAge});
  appendCookie(response, `${sessionName}=${encodeURIComponent(payload+'.'+signature(payload))}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${adminSessionAge}`);
}

export function clearSession(response) {
  appendCookie(response, `${sessionName}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`);
}
