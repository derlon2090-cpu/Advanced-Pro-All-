import { createHash, randomInt } from 'node:crypto';
import { getCountries } from 'libphonenumber-js';
import { classifyOfficialAppClient } from './official-app-policy.js';
import { decryptPassword, encryptPassword } from './account-credentials.js';

export const seatCategories = Object.freeze({
  tv: 'شاشة تلفاز ذكية',
  apple: 'أجهزة آبل',
  android: 'جوال / تابلت أندرويد',
  windows: 'تطبيق Crunchyroll على Windows',
  linux: 'جهاز Linux',
  chromeos: 'جهاز ChromeOS',
  other: 'جهاز بنظام آخر',
  console: 'جهاز ألعاب',
});

export function crunchyrollProfileName(number) {
  return number + ' P';
}

export function createCrunchyrollProfiles() {
  const used = new Set();
  return Array.from({ length: 4 }, (_, index) => {
    let pin;
    do { pin = String(randomInt(0, 10000)).padStart(4, '0'); } while (used.has(pin));
    used.add(pin);
    return { name: crunchyrollProfileName(index + 1), pin: encryptPassword(pin) };
  });
}

export function profileForAssignment(assignment, account) {
  const number = Number(assignment?.profile_number);
  if (!Number.isInteger(number) || number < 1 || number > 4) return null;
  if (!Array.isArray(account?.crunchyroll_profiles) || account.crunchyroll_profiles.length !== 4) return null;
  const profile = account?.crunchyroll_profiles?.[number - 1];
  // Legacy accounts and PIN rotations can store the numeric name. Never accept a different seat.
  const name = crunchyrollProfileName(number);
  if (String(profile?.name) !== String(number) && profile?.name !== name) return null;
  // Existing rows remain readable until the data migration encrypts their PINs.
  const pin = typeof profile?.pin === 'string' ? profile.pin : decryptPassword(profile?.pin);
  return /^\d{4}$/.test(pin || '') ? { name, pin } : null;
}

const clean = (value, max = 100) => String(value ?? '').replace(/[\p{C}<>]/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
const normalize = value => value.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

const countryNameKey = value => String(value || '').normalize('NFKC').trim().toLowerCase();
const screenCountries = new Map();
const isoCountries = getCountries();
for (const locale of ['en', 'ar', 'fr', 'es']) {
  const names = new Intl.DisplayNames([locale], { type:'region', fallback:'none' });
  for (const code of isoCountries) {
    const name = countryNameKey(names.of(code));
    if (name) screenCountries.set(name, screenCountries.has(name) && screenCountries.get(name) !== code ? null : code);
  }
}
for (const code of isoCountries) screenCountries.set(code.toLowerCase(), code);
for (const [name, code] of [
  ['kingdom of saudi arabia','SA'], ['المملكة العربية السعودية','SA'], ['السعودية','SA'],
  ['الإمارات','AE'], ['الامارات','AE'], ['أمريكا','US'], ['usa','US'],
  ['uk','GB'], ['بريطانيا','GB'], ['turkey','TR'], ['uae','AE'],
]) screenCountries.set(name, code);

export function screenCountryCode(location) {
  const parts = countryNameKey(location).split(/[,،]/);
  return screenCountries.get(parts.at(-1).trim()) || null;
}

const deviceCategories = [
  ['apple', /\b(?:iphone|ipad|ipados|ios|macos|macintosh|apple\s*tv|tvos)\b/i],
  ['console', /\b(?:play\s*station(?:\s*[345])?|ps[345]|xbox)\b/i],
  ['android', /\b(?:samsung galaxy|google pixel|xiaomi)\b/i],
  ['tv', /\b(?:samsung|lg|tizen|web[o0]s|smart\s*tv|android\s*tv|google\s*tv|roku|fire\s*tv|bravia|hisense|tcl)\b/i],
  ['chromeos', /\b(?:chrome\s*os|chromeos|chromebook|cros)\b/i],
  ['windows', /\bwindows\b/i],
  ['android', /\b(?:android|fire\s*(?:os|tablet))\b/i],
  ['linux', /\b(?:linux|ubuntu|debian|fedora|mint)\b/i],
];

export function currentStreamCategory(userAgent) {
  const ua = String(userAgent || '');
  if (!ua.trim()) return null;
  if (/play\s*station|\bPS[345]\b|xbox/i.test(ua)) return 'console';
  if (/smart[ -]?tv|hbbtv|tizen|web[o0]s|android[ -]?tv|google[ -]?tv|roku|fire[ -]?tv/i.test(ua)) return 'tv';
  if (/apple[ -]?tv|\btvOS\b|iPhone|iPad|iPod|iOS|iPadOS|macOS|Macintosh|Mac OS X/i.test(ua)) return 'apple';
  if (/\bCrOS\b|Chrome\s*OS|Chromebook/i.test(ua)) return 'chromeos';
  if (/Android/i.test(ua)) return 'android';
  if (/Windows/i.test(ua)) return 'windows';
  if (/Linux|Ubuntu|Debian|Fedora|Mint/i.test(ua)) return 'linux';
  return 'other';
}

export function parseCrunchyrollScreen(subject = '', body) {
  const decoded = String(body ?? '').replace(/=\r?\n/g, '').replace(/(?:=[\da-f]{2})+/gi, run =>
    Buffer.from(run.replace(/=/g, ''), 'hex').toString('utf8'));
  const text = decoded.replace(/<\/?(?:div|p|tr|li|br|td|th)\b[^>]*>/gi, '\n')
    .replace(/<[^>]*>/g, '').replace(/&nbsp;|&#160;/gi, ' ').replace(/&amp;/gi, '&');
  const field = names => clean(text.match(new RegExp('(?:^|\\n)[ \\t]*(?:' + names + ')\\s*[:：][ \\t\\r\\n]*([^\\r\\n]+)', 'im'))?.[1]);
  const namedDevice = field('device(?: name| model| type)?|platform|الجهاز|نوع الجهاز|اسم الجهاز');
  const country = field('country|الدولة');
  const location = field('(?:approximate )?location|(?:موقع|الموقع)(?: التقريبي)?') ||
    [field('city|المدينة'), country].filter(Boolean).join(', ');
  const os = field('operating system|os|نظام التشغيل');
  const client = classifyOfficialAppClient([namedDevice, os, field('browser|client|المتصفح'),
    subject.match(/\b(?:login|sign[ -]?in)\s+(?:from|on)\s+(.+)$/i)?.[1]].filter(Boolean).join(' '));
  const name = namedDevice || (client.browserBlocked ? client.clientAgent : null);
  const category = deviceCategories.find(([, pattern]) => pattern.test(name + ' ' + os))?.[0] ??
    (name && client.type === 'official_app' ? 'other' : null);
  // Only a device-scoped provider identifier is stable across login messages.
  // Never use the approval URL, a login code or a message ID as device proof.
  const providerId = field('device id|device identifier|معرف الجهاز|معرّف الجهاز');
  const stableId = /^[A-Za-z0-9_-]{8,96}$/.test(providerId) ? providerId : null;
  const identity = stableId ? ['device-v1', category, stableId] : [category, normalize(name || ''), normalize(location)];
  const fingerprint = category && name && location && !client.browserBlocked
    ? createHash('sha256').update(JSON.stringify(identity)).digest('hex')
    : null;
  const login = /\b(?:new (?:login|sign[ -]?in|device)|login|sign[ -]?in|device (?:activation|activated|verification)|verify (?:your )?(?:device|login|sign[ -]?in)|(?:verification|security|one.time) code)\b|تسجيل الدخول|تفعيل الجهاز|جهاز جديد|رمز التحقق/i.test(subject);
  const approval = login && /\b(?:approve|confirm|verify|verification|security code|one.time code)\b|رمز التحقق|رمز التأكيد|تأكيد الدخول/i.test(subject);
  return { name: name || null, location: location || null, countryCode: screenCountryCode(country || location), category, fingerprint, login, approval, ...client };
}

export function viewingDeviceId(orderId, fingerprint) {
  if (!orderId || !fingerprint) return null;
  return createHash('sha256').update('viewing:' + orderId + ':' + fingerprint).digest('hex').slice(0,16).toUpperCase();
}

export function seatStatus(order) {
  return {
    deviceId: viewingDeviceId(order.id, order.bound_stream_device_fingerprint),
    category: order.bound_stream_device_type ?? null,
    name: order.bound_stream_device_name ?? null,
    verified: Boolean(order.bound_stream_device_fingerprint || (order.bound_stream_device_type && order.primary_login_used === true)),
    swaps_remaining: order.customer_screen_swaps_used === 0 ? 1 : 0,
  };
}

export function crunchyrollInventoryRow(entry,settings,storeId) {
  return {...settings,store_id:storeId,mailbox_alias:entry.email,service_type:'crunchyroll',auth_mode:'otp',
    is_active:true,crunchyroll_profiles:createCrunchyrollProfiles(),
    encrypted_connection:entry.password?{password:encryptPassword(entry.password)}:{},
    password_updated_at:entry.password?new Date().toISOString():null};
}
