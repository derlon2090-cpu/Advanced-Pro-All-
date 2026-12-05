import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

// Longest prefixes first. Unknown and ambiguous numbers remain unclassified.
const dialing = Object.entries({
  '966':'SA','965':'KW','971':'AE','974':'QA','973':'BH','968':'OM','20':'EG','962':'JO',
  '964':'IQ','961':'LB','212':'MA','216':'TN','213':'DZ','967':'YE','249':'SD',
  '970':'PS','972':'IL','218':'LY','963':'SY','252':'SO','222':'MR','253':'DJ',
  '90':'TR','44':'GB','49':'DE','31':'NL','33':'FR','1':'US','61':'AU','64':'NZ',
  '91':'IN','92':'PK','880':'BD','62':'ID','60':'MY','65':'SG','81':'JP','82':'KR',
  '86':'CN','27':'ZA','234':'NG','254':'KE','55':'BR','52':'MX','34':'ES','39':'IT',
  '41':'CH','43':'AT','46':'SE','47':'NO','45':'DK','358':'FI','353':'IE','351':'PT',
  '48':'PL','380':'UA','7':'RU','66':'TH','63':'PH','84':'VN','56':'CL','54':'AR',
}).sort((a,b) => b[0].length-a[0].length);

const englishRegions = new Intl.DisplayNames(['en'], {type:'region'});
const pseudoRegions = new Set(['EU','UN','AC','CP','DG','EA','IC','TA','XK','ZZ','QO']);
export const countryChoices = Object.freeze(Array.from({length:26*26},(_,index)=>
  String.fromCharCode(65+Math.floor(index/26),65+index%26))
  .filter(code=>!pseudoRegions.has(code)&&englishRegions.of(code)!==code).sort());
export const cleanCountry = value => /^[A-Z]{2}$/.test(String(value || '').toUpperCase()) ? String(value).toUpperCase() : null;
export function normalizeSallaPhone(phone, mobileCode = '') {
  let digits = String(phone || '').replace(/[^\d+]/g, '');
  if (digits.startsWith('00')) digits = digits.slice(2);
  else if (digits.startsWith('+')) digits = digits.slice(1);
  else if (mobileCode) {
    const code = String(mobileCode).replace(/\D/g, '');
    if (code && !digits.startsWith(code)) digits = code + digits.replace(/^0+/, '');
  } else if (/^05\d{8}$/.test(digits)) digits = '966' + digits.slice(1);
  return /^\d{7,15}$/.test(digits) ? digits : null;
}
export function extractCountryFromWhatsApp(phone, mobileCode = '') {
  const digits = normalizeSallaPhone(phone, mobileCode);
  return digits ? dialing.find(([prefix]) => digits.startsWith(prefix))?.[1] || null : null;
}
export function networkLocation(request) {
  const headers = request.headers || {};
  const secret = process.env.NETWORK_GEO_EDGE_SECRET;
  const proof = headers['x-advpro-network-geo'];
  const signature = headers['x-advpro-network-geo-signature'];
  const host = String(headers['x-forwarded-host'] || headers.host || '').trim().toLowerCase();
  if (host === 'anime.advpro.app' && secret?.length >= 32 &&
      typeof proof === 'string' && proof.length <= 2000 &&
      typeof signature === 'string' && /^[a-f0-9]{64}$/.test(signature)) {
    const expected = createHmac('sha256', secret).update(proof).digest();
    if (timingSafeEqual(Buffer.from(signature, 'hex'), expected)) {
      try {
        const data = JSON.parse(decodeURIComponent(proof));
        if (data.host === host && data.method === request.method &&
            Number.isSafeInteger(data.timestamp) && Math.abs(Date.now() - data.timestamp) <= 45_000 &&
            countryChoices.includes(data.country)) {
          return { country:data.country, city:typeof data.city === 'string' ? data.city : '', source:'cloudflare_ip' };
        }
      } catch {
        // An invalid edge payload leaves Vercel as the fallback.
      }
    }
  }
  const country = cleanCountry(headers['x-vercel-ip-country']);
  const recognized = countryChoices.includes(country);
  let city = recognized ? String(headers['x-vercel-ip-city'] || '').slice(0, 300) : '';
  try { city = decodeURIComponent(city); } catch { city = ''; }
  return { country:recognized ? country : null, city, source:recognized ? 'vercel_ip' : null };
}
export const detectedCountry = request => networkLocation(request).country;
export const geoCountries = order => ({
  phone: cleanCountry(order.phone_country) || extractCountryFromWhatsApp(order.customer_phone),
  bound: cleanCountry(order.bound_country) || cleanCountry(order.registered_country_code),
});
export function needsGeoGate(order, country, verifiedCountry = null) {
  if (!country) return false;
  const { phone, bound } = geoCountries(order);
  return Boolean((phone || bound) && country !== phone && country !== bound && country !== verifiedCountry);
}
const timezones = {
  SA:['Asia/Riyadh'],KW:['Asia/Kuwait'],AE:['Asia/Dubai'],QA:['Asia/Qatar'],BH:['Asia/Bahrain'],
  OM:['Asia/Muscat'],EG:['Africa/Cairo'],JO:['Asia/Amman'],IQ:['Asia/Baghdad'],LB:['Asia/Beirut'],
  TR:['Europe/Istanbul'],GB:['Europe/London'],DE:['Europe/Berlin'],NL:['Europe/Amsterdam'],
  FR:['Europe/Paris'],SG:['Asia/Singapore'],MA:['Africa/Casablanca'],TN:['Africa/Tunis'],
  DZ:['Africa/Algiers'],YE:['Asia/Aden'],SD:['Africa/Khartoum'],
};
export function assessGeoRisk(order, detected, timezone, recentFailures = 0) {
  const { phone, bound } = geoCountries(order);
  const mismatch = Boolean(detected && (phone || bound) && detected !== phone && detected !== bound);
  const expected = timezones[phone] || timezones[bound] || null;
  const timezoneMismatch = Boolean(mismatch && expected && timezone &&
    /^[A-Za-z_]+\/[A-Za-z_+\-]+(?:\/[A-Za-z_+\-]+)?$/.test(timezone) && !expected.includes(timezone));
  const repeated = mismatch && Number(recentFailures) > 2;
  const score = Math.min(100, (mismatch ? 40 : 0) + (timezoneMismatch ? 30 : 0) + (repeated ? 20 : 0));
  return { score, level:score >= 70 ? 'high' : score >= 31 ? 'verify' : 'low',
    timezone_mismatch:timezoneMismatch, phone_last4_required:score >= 75,
    admin_review_required:score >= 70 };
}
export async function recentGeoFailures(db, orderId) {
  const params = new URLSearchParams({select:'id',entity_type:'eq.order',entity_id:`eq.${orderId}`,
    action:'eq.geo_country_selection_mismatch',created_at:`gte.${new Date(Date.now()-15*60_000).toISOString()}`,limit:'4'});
  const response=await db(`audit_logs?${params}`).catch(()=>null);
  return response?.ok ? (await response.json()).length : 0;
}
export async function notifyHighGeoRisk(db, order, country, score) {
  if(score<70)return;
  const window=Math.floor(Date.now()/900000);
  await db('admin_notifications?on_conflict=dedupe_key',{method:'POST',headers:{Prefer:'resolution=ignore-duplicates'},
    body:JSON.stringify({dedupe_key:`geo-risk:${order.id}:${window}`,category:'security',severity:'warning',
      title:'محاولة دخول جغرافي عالية المخاطرة',
      message:`الطلب #${order.order_number}: اتصال ${country} بدرجة مخاطرة ${score}/100.`,
      source:'geo_gate_security',entity_type:'order',entity_id:order.id,action_tab:'security',action_ref_id:order.id})}).catch(()=>null);
}
export async function requireGeoReview(db, order, country, risk) {
  if (!risk.admin_review_required) return true;
  const approvedAt=Date.parse(order.geo_review_resolved_at || '');
  if (!order.geo_review_required && order.geo_review_country === country &&
      Number(order.geo_review_score) >= risk.score && Number.isFinite(approvedAt) &&
      approvedAt > Date.now()-30*60_000) return true;
  const updated=await db(`orders?id=eq.${encodeURIComponent(order.id)}`,{
    method:'PATCH',headers:{Prefer:'return=minimal'},body:JSON.stringify({
      geo_review_required:true,geo_review_score:risk.score,geo_review_country:country,
      geo_review_started_at:new Date().toISOString(),geo_review_resolved_at:null,
    }),
  }).catch(()=>null);
  return Boolean(updated?.ok);
}
export function approvalCountryDecision(messageCountry, phoneCountry, boundCountry, verifiedCountry, declared = false) {
  const usualCountry = phoneCountry || boundCountry;
  if (!usualCountry && !verifiedCountry) return 'allow_legacy';
  if (!messageCountry || (messageCountry !== usualCountry && messageCountry !== verifiedCountry))
    return 'hold';
  if (messageCountry === verifiedCountry && messageCountry !== usualCountry && !declared)
    return 'declaration_required';
  return 'allow';
}
export function countryName(country) {
  try { return new Intl.DisplayNames(['ar'], { type:'region' }).of(country) || country; }
  catch { return country; }
}

const cookieName = id => `ap_geo_${String(id || '').replace(/-/g, '').slice(0,16)}`;
const signSecret = () => process.env.GEO_GATE_SECRET || process.env.DEVICE_BINDING_SECRET;
const uaHash = request => createHash('sha256').update(String(request.headers?.['user-agent'] || '')).digest('hex').slice(0,24);
export function readGeoTicket(request, order, stage, country = null) {
  const secret = signSecret();
  if (!secret) return null;
  const prefix = cookieName(order.id) + '=';
  const raw = String(request.headers?.cookie || '').split(';').map(x=>x.trim()).find(x=>x.startsWith(prefix))?.slice(prefix.length);
  const [payload, signature] = String(raw || '').split('.');
  if (!payload || !/^[a-f\d]{64}$/.test(signature || '')) return null;
  const expected = createHmac('sha256', secret).update(payload).digest('hex');
  if (!timingSafeEqual(Buffer.from(signature), Buffer.from(expected))) return null;
  let data;
  try { data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')); } catch { return null; }
  return data.id === order.id && data.stage === stage && data.ua === uaHash(request) &&
    data.binding === (order.device_bind_token_hash || null) &&
    Number.isInteger(data.exp) && data.exp > Date.now() && (!country || data.country === country) ? data : null;
}
export function setGeoTicket(response, request, order, stage, country, anchor = '', { networkOnly = false } = {}) {
  const secret = signSecret();
  if (!secret) throw new Error('Geo signing secret is missing');
  const data = { id:order.id, stage, country, networkOnly, ua:uaHash(request), binding:order.device_bind_token_hash || null,
    anchor:createHash('sha256').update(String(anchor || '')).digest('hex'), exp:Date.now()+1800000 };
  const payload = Buffer.from(JSON.stringify(data)).toString('base64url');
  const signature = createHmac('sha256', secret).update(payload).digest('hex');
  const cookie = `${cookieName(order.id)}=${payload}.${signature}; Path=/; Max-Age=1800; HttpOnly; Secure; SameSite=Lax`;
  const old = response.getHeader?.('Set-Cookie');
  response.setHeader('Set-Cookie', old ? [...(Array.isArray(old)?old:[old]),cookie] : cookie);
}
export function anchorMatches(ticket, anchor) {
  return Boolean(ticket && anchor && ticket.anchor === createHash('sha256').update(String(anchor)).digest('hex'));
}
