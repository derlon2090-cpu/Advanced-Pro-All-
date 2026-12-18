export function normalizeOrderNumber(input) {
  const normalized = String(input ?? '')
    .replace(/[٠-٩]/g, digit => String(digit.charCodeAt(0) - 1632))
    .replace(/[۰-۹]/g, digit => String(digit.charCodeAt(0) - 1776));
  const hashNumber = normalized.match(/#[ \u00a0\u202f]*(\d(?:[ \u00a0\u202f]*\d){0,29})/);
  const plainNumber = normalized.match(/\d(?:[ \u00a0\u202f]*\d){0,29}/);
  return (hashNumber?.[1] || plainNumber?.[0] || '').replace(/[^0-9]/g, '').slice(0, 30);
}

export function displayOrderNumber(order) {
  const values = [order.order_number, order.reference_id, order.salla_reference_id, order.salla_order_id]
    .map(value => String(value ?? '').trim().replace(/^#/, ''))
    .map(value => /^manual:(\d+)$/i.test(value) ? value.slice(7) : value)
    .filter(value => value && !/^0+$/.test(value) && !/^manual:/i.test(value));
  return values.find(value => /^[0-9]+$/.test(value)) || values[0] || (/^#?0+$/.test(order.order_number) ? normalizeOrderNumber(order.order_number) : '');
}
