const day = 86400000;

function parseTerm(value) {
  const text = String(value || '').toLowerCase().replace(/[٠-٩۰-۹]/g,d=>String(d.charCodeAt(0)%16))
    .replace(/[\u064b-\u065fـ]/g,'').replace(/[أإآ]/g,'ا');
  const match = text.match(/(?:^|[^\d.])(\d{1,4})\s*(ايام|يوم|days?|اسابيع|اسبوع|weeks?|اشهر|شهور|شهر|months?|mo|سنوات|سنة|عام|years?)(?![a-z])/);
  if (match) {
    const n = Number(match[1]), unit = match[2];
    const days = /^(ايام|يوم|day)/.test(unit) ? n : /^(اس|week)/.test(unit) ? n*7
      : /^(سن|عام|year)/.test(unit) ? n*365 : n===12 ? 365 : n*30;
    return days>0 && days<=3660 ? days : null;
  }
  if (/نصف سنة|ستة اشهر/.test(text)) return 180;
  if (/ثلاثة اشهر/.test(text)) return 90;
  if (/شهرين|شهران/.test(text)) return 60;
  if (/سنوي|سنة|yearly/.test(text)) return 365;
  if (/(?:^|[^ا-ي])شهر(?:ي|يا)?(?:$|[^ا-ي])|monthly/.test(text)) return 30;
  return null;
}

export function subscriptionDays(item = {}) {
  const fromTitle = parseTerm(item.product?.name) || parseTerm(item.name);
  if (fromTitle) return fromTitle;
  for (const option of Array.isArray(item.options) ? item.options : []) {
    const name = String(option?.name || '');
    if (/ضمان|warranty|بريد|ميل|email|ملاحظ/i.test(name)) continue;
    const value = option?.value;
    for (const v of Array.isArray(value) ? value : [value]) {
      const term = parseTerm(v?.name || v?.value || v?.label || v);
      if (term) return term;
    }
  }
  return null;
}

export function sallaTimestamp(start) {
  const value = String(start?.date || start || '').replace(' ','T');
  const timestamp = Date.parse(/(?:Z|[+-]\d\d:\d\d)$/i.test(value) ? value :
    value + (start?.timezone === 'UTC' ? 'Z' : '+03:00'));
  return Number.isFinite(timestamp) ? timestamp : null;
}

export function termDates(start, days, warrantyDays) {
  const timestamp = sallaTimestamp(start);
  if (!days || timestamp === null) return null;
  return { starts_at:new Date(timestamp).toISOString(),duration_days:days,
    expires_at:new Date(timestamp+days*day).toISOString(),warranty_days:warrantyDays,
    has_warranty:warrantyDays>0,warranty_expires_at:warrantyDays>0 ? new Date(timestamp+warrantyDays*day).toISOString() : null };
}
