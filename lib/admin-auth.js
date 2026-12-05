import { createHmac, timingSafeEqual } from 'node:crypto';

const sessionName = '__Host-admin_session';
export const adminSessionAge = 7 * 24 * 60 * 60;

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

export function allowedAdmin(email) {
  return (process.env.ADMIN_EMAILS || '').split(',').map(value => value.trim().replace(/^["']|["']$/g, '').toLowerCase()).filter(Boolean).includes(email.toLowerCase());
}

export function primaryAdminEmail() {
  return (process.env.ADMIN_EMAILS || '').split(',').map(value => value.trim().replace(/^["']|["']$/g, '').toLowerCase()).find(Boolean) || null;
}

export function tokenFromRequest(request) {
  return (request.headers?.cookie || '').split(';').map(value => value.trim()).find(value => value.startsWith(`${sessionName}=`))?.slice(sessionName.length + 1);
}

export function verifyAdminSession(request) {
  try {
    const token = decodeURIComponent(tokenFromRequest(request) || '');
    if (!sessionSecret() || !token) return null;
    const [payload, supplied] = token.split('.');
    if (!payload || !supplied) return null;
    const valid = sessionSecretsForRead().some(secret => {
      const expected = signature(payload, secret);
      return supplied.length === expected.length && timingSafeEqual(Buffer.from(supplied), Buffer.from(expected));
    });
    if (!valid) return null;
    const value = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (value.v !== 1 || !allowedAdmin(value.email || '') || !/^[a-f0-9]{64}$/.test(value.device_id || '') || Number(value.exp) <= Math.floor(Date.now() / 1000)) return null;
    return { email:value.email, role:value.email.toLowerCase() === primaryAdminEmail() ? 'owner' : 'support',
      device_id:value.device_id, expires_at:new Date(Number(value.exp)*1000).toISOString() };
  } catch {
    return null;
  }
}

export async function authenticatedAdmin(request) { return verifyAdminSession(request); }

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
