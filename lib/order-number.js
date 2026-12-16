export function normalizeOrderNumber(input) {
  const normalized = String(input ?? '')
    .replace(/[٠-٩]/g, digit => String(digit.charCodeAt(0) - 1632))
    .replace(/[۰-۹]/g, digit => String(digit.charCodeAt(0) - 1776));
  const hashNumber = normalized.match(/#[ \u00a0\u202f]*(\d(?:[ \u00a0\u202f]*\d){0,29})/);
  const plainNumber = normalized.match(/\d(?:[ \u00a0\u202f]*\d){0,29}/);
  return (hashNumber?.[1] || plainNumber?.[0] || '').replace(/[^0-9]/g, '').slice(0, 30);
}
