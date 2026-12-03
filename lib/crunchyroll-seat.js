import { createHash } from 'node:crypto';
import { classifyOfficialAppClient } from './official-app-policy.js';
import { decryptPassword, encryptPassword } from './account-credentials.js';

export const seatCategories = Object.freeze({
  tv: 'شاشة تلفاز ذكية',
  apple: 'أجهزة آبل',
  android: 'جوال / تابلت أندرويد',
  console: 'جهاز ألعاب',
});

export const profilePins = Object.freeze(['1723', '4321', '9827', '3957']);

export function createCrunchyrollProfiles() {
  return profilePins.map((pin, index) => ({ name: String(index + 1), pin: encryptPassword(pin) }));
}

export function profileForAssignment(assignment, account) {
  const number = Number(assignment?.profile_number);
  if (!Number.isInteger(number) || number < 1 || number > 4) return null;
  const profile = account?.crunchyroll_profiles?.[number - 1];
  const pin = decryptPassword(profile?.pin);
  return String(profile?.name) === String(number) && /^\d{4}$/.test(pin || '')
    ? { name: String(number), pin } : null;
}

const clean = (value, max = 100) => String(value ?? '').replace(/[\p{C}<>]/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
const normalize = value => value.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

const deviceCategories = [
  ['apple', /\b(?:iphone|ipad|ipados|ios|apple\s*tv|tvos)\b/i],
  ['console', /\b(?:play\s*station|ps[345]|xbox)\b/i],
  ['tv', /\b(?:samsung|lg|tizen|web[o0]s|smart\s*tv|android\s*tv|google\s*tv|roku|fire\s*tv)\b/i],
  ['android', /\bandroid\b/i],
];

export function parseCrunchyrollScreen(subject = '', body) {
  const decoded = String(body ?? '').replace(/=\r?\n/g, '').replace(/(?:=[\da-f]{2})+/gi, run =>
    Buffer.from(run.replace(/=/g, ''), 'hex').toString('utf8'));
  const text = decoded.replace(/<\/?(?:div|p|tr|li|br|td|th)\b[^>]*>/gi, '\n')
    .replace(/<[^>]*>/g, '').replace(/&nbsp;|&#160;/gi, ' ').replace(/&amp;/gi, '&');
  const field = names => clean(text.match(new RegExp('(?:^|\\n)[ \\t]*(?:' + names + ')\\s*[:：][ \\t\\r\\n]*([^\\r\\n]+)', 'im'))?.[1]);
  const namedDevice = field('device(?: name| model| type)?|platform|الجهاز|نوع الجهاز|اسم الجهاز');
  const location = field('(?:approximate )?location|(?:موقع|الموقع)(?: التقريبي)?') ||
    [field('city|المدينة'), field('country|الدولة')].filter(Boolean).join(', ');
  const os = field('operating system|os|نظام التشغيل');
  const client = classifyOfficialAppClient([namedDevice, os, field('browser|client|المتصفح'),
    subject.match(/\b(?:login|sign[ -]?in)\s+(?:from|on)\s+(.+)$/i)?.[1]].filter(Boolean).join(' '));
  const name = namedDevice || (client.browserBlocked ? client.clientAgent : null);
  const category = deviceCategories.find(([, pattern]) => pattern.test(name + ' ' + os))?.[0] ?? null;
  const fingerprint = category && name && location && !client.browserBlocked
    ? createHash('sha256').update(JSON.stringify([category, normalize(name), normalize(location)])).digest('hex')
    : null;
  const login = /\b(?:new (?:login|sign[ -]?in|device)|login|sign[ -]?in|device (?:activation|activated|verification)|verify (?:your )?(?:device|login|sign[ -]?in)|(?:verification|security|one.time) code)\b|تسجيل الدخول|تفعيل الجهاز|جهاز جديد|رمز التحقق/i.test(subject);
  const approval = login && /\b(?:approve|confirm|verify|verification|security code|one.time code)\b|رمز التحقق|رمز التأكيد|تأكيد الدخول/i.test(subject);
  return { name: name || null, location: location || null, category, fingerprint, login, approval, ...client };
}

export function seatStatus(order) {
  return {
    category: order.bound_stream_device_type ?? null,
    name: order.bound_stream_device_name ?? null,
    verified: Boolean(order.bound_stream_device_fingerprint),
    swaps_remaining: order.customer_screen_swaps_used === 0 ? 1 : 0,
  };
}
