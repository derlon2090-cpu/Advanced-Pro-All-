const latinDigits = value => String(value ?? '').normalize('NFKC')
  .replace(/[٠-٩]/g, digit => String(digit.charCodeAt(0) - 1632))
  .replace(/[۰-۹]/g, digit => String(digit.charCodeAt(0) - 1776))
  .replace(/[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '');

export function normalizeLoyaltyPhone(value) {
  const digits = latinDigits(value).replace(/[\s()+.\-]/g, '');
  return /^(?:(?:00966|966)0?|0)?5\d{8}$/.test(digits) ? '966' + digits.slice(-9) : null;
}

export function normalizeLoyaltyOrder(value) {
  const order = latinDigits(value).replace(/\s/g, '').replace(/^#|#$/g, '');
  return /^\d{1,30}$/.test(order) ? order : null;
}
