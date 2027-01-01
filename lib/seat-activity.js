// Query only the latest successful portal access per order, including on the inventory list.
export const seatFields = 'otp_confirmed_at,portal_access:device_access_events(occurred_at),seat_receipt:device_access_events(otp_delivered_at,otp_expires_at,account_id)';
export function accessFilters(prefix = '') {
  const key = prefix + 'portal_access.';
  const receipt=prefix+'seat_receipt.';
  return '&'+receipt+'otp_delivered_at=not.is.null&'+receipt+'order=otp_delivered_at.desc&'+receipt+'limit=1&' + key + 'decision=in.(trusted_strict_browser,trusted_cooldown_recovered,registered_strict_browser,first_device_claimed)' +
    '&' + key + 'order=occurred_at.desc&' + key + 'limit=1';
}

const validProfile = value => /^[1-4]$/.test(String(value)) ? Number(value) : null;
export function seatActivity(assignment, order, history) {
  const start = Date.parse(assignment?.assigned_at);
  if (!Number.isFinite(start) || assignment.released_at || !order) return null;
  const inSeat = value => {
    const at = Date.parse(value);
    return at >= start && at <= Date.now() ? at : 0;
  };
  const iso = value => value ? new Date(value).toISOString() : null;
  const portal = inSeat(order.portal_access?.[0]?.occurred_at);
  const receipt=order.seat_receipt?.[0];
  const delivered=receipt?.account_id===assignment.email_account_id?inSeat(receipt?.otp_delivered_at):0;
  const expires=Date.parse(receipt?.otp_expires_at);
  let confirmed = inSeat(order.otp_confirmed_at);
  let service = 0, code = 0;
  let vault = 0;
  for (const audit of history?.audits || []) {
    const at = inSeat(audit.created_at);
    if (!at) continue;
    if (['crunchyroll_vault_consent','customer_credential_reveal'].includes(audit.action)) vault = Math.max(vault, at);
    if (['approved','allowed_with_note','otp_code_updated'].includes(audit.action)) {
      const arrived = audit.metadata?.received_at;
      if (!audit.metadata?.account_id || !assignment.email_account_id || audit.metadata.account_id===assignment.email_account_id)
        code = Math.max(code, arrived ? inSeat(arrived) : at);
    }
    if (!['login_confirmed','crunchyroll_login_confirmed_by_mail'].includes(audit.action)) continue;
    // The mail parser falls back to receipt time when no provider timestamp is present.
    const reported = inSeat(audit.metadata?.confirmed_at);
    if (at >= confirmed - 1000) {
      service = reported && reported !== Date.parse(audit.metadata?.received_at) ? reported : 0;
      confirmed = Math.max(confirmed, at);
    }
  }
  return {
    delivered_at:iso(delivered),code_expires_at:iso(delivered&&expires>delivered?expires:0),
    profile:validProfile(assignment.profile_number), assigned_at:iso(start),
    portal_at:iso(portal), vault_at:iso(vault), code_received_at:iso(code), confirmed_at:iso(confirmed), service_at:iso(service)
  };
}

const clock = new Intl.DateTimeFormat('sv-SE', {
  timeZone:'Asia/Riyadh', year:'numeric', month:'2-digit', day:'2-digit',
  hour:'2-digit', minute:'2-digit', second:'2-digit', hourCycle:'h23',
});

export function seatReportRows(seat, streaming) {
  if (!seat) return [];
  const stamp = value => value ? clock.format(new Date(value)) : 'لا يوجد سجل';
  const rows = [];
  if (seat.profile) rows.push(['المقعد', String(seat.profile)]);
  if (streaming && validProfile(seat.profile)) rows.push(['اسم الملف', seat.profile + ' P']);
  rows.push(['تخصيص المقعد', stamp(seat.assigned_at)], ['آخر دخول للبوابة', stamp(seat.portal_at)]);
  if (seat.vault_at) rows.push(['آخر فتح للخزنة', stamp(seat.vault_at)]);
  if (streaming) {
    if (seat.service_at) rows.push(['وقت الدخول من رسالة كرانشي رول', stamp(seat.service_at)]);
    if (seat.code_received_at) rows.push(['تم التأكيد • وصول الكود',stamp(seat.code_received_at)]);
    if(seat.delivered_at)rows.push([Date.parse(seat.code_expires_at)<=Date.now()?'تم تأكيد الاستلام':'تم تأكيد الكود',stamp(seat.delivered_at)]);
    if (seat.confirmed_at || !seat.code_received_at&&!seat.delivered_at)
      rows.push(['آخر تأكيد دخول كرانشي رول', seat.confirmed_at ? stamp(seat.confirmed_at) : 'لم يصل تأكيد']);
  }
  return rows;
}
