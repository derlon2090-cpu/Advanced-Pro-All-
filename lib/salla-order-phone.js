import { parseDigits, parsePhoneNumberFromString } from 'libphonenumber-js';
import { getSallaAccessToken } from './salla-oauth.js';

function parseOrderPhone(value, callingCode = '') {
  const raw = String(value || '').trim();
  if (!raw || raw.length > 40 || !/^[+\d٠-٩۰-۹\s().-]+$/.test(raw)) return null;
  const digits = parseDigits(raw);
  const code = parseDigits(String(callingCode || '')).replace(/^00/, '');
  if (code && !/^[1-9]\d{0,2}$/.test(code)) return null;
  const international = raw.startsWith('+') ? '+' + digits : digits.startsWith('00') ? '+' + digits.slice(2) : null;
  if (!international && !code) return null;
  const phone = parsePhoneNumberFromString(international || digits, { defaultCallingCode:code || undefined, extract:false });
  if (!phone?.isPossible() || (code && phone.countryCallingCode !== code)) return null;
  return phone;
}

export function sallaCustomerPhone(customer) {
  const raw = customer?.mobile || customer?.phone || '';
  return parseOrderPhone(raw, customer?.mobile_code || customer?.mobile_code_country)?.number || String(raw);
}

const countryCache = new Map();
async function fetchSallaOrderCountry(orderId) {
  const token = await getSallaAccessToken();
  if (!token) return null;
  const response = await fetch('https://api.salla.dev/admin/v2/orders/' + orderId + '?format=light', {
    headers:{ authorization:'Bearer ' + token, accept:'application/json' },
    signal:AbortSignal.timeout(1800),
  });
  if (!response.ok) return null;
  const {data} = await response.json();
  if (String(data?.id) !== orderId) return null;
  return parseOrderPhone(sallaCustomerPhone(data.customer))?.country || null;
}

async function waitForOrderCountry(result) {
  let timer;
  try {
    return await Promise.race([result, new Promise(resolve => { timer = setTimeout(resolve, 2300, null); })]);
  } finally { clearTimeout(timer); }
}

export async function sallaOrderPhoneCountry(order) {
  const orderId = String(order.salla_order_id || '');
  if (!/^[1-9]\d{0,19}$/.test(orderId)) return null;
  const country = parseOrderPhone(order.customer_phone)?.country;
  if (country) return country;
  const now = Date.now();
  const cached = countryCache.get(orderId);
  if (cached?.expires > now) return waitForOrderCountry(cached.result);
  if (countryCache.size >= 256) countryCache.delete(countryCache.keys().next().value);
  const result = fetchSallaOrderCountry(orderId).catch(() => null);
  countryCache.set(orderId, { expires:now+60000, result });
  return waitForOrderCountry(result);
}
