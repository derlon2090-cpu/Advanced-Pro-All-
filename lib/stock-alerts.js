const DAY = 24 * 60 * 60 * 1000;

export function stockSummary(capacity = [], accounts = [], { now = Date.now(), threshold = 5 } = {}) {
  const lowServices = capacity.filter(row => Number(row.available_slots) < threshold).map(row => ({
    serviceType: String(row.service_type || ''), availableSlots: Math.max(0, Number(row.available_slots) || 0),
  }));
  const expiringAccounts = accounts.flatMap(account => {
    const expires = Date.parse(account.subscription_expires_at);
    if (!Number.isFinite(expires) || expires <= now || expires > now + 72 * 60 * 60 * 1000) return [];
    const assignments = Array.isArray(account.account_assignments) ? account.account_assignments : [];
    const affectedSeats = assignments.filter(item => {
      const order = Array.isArray(item.orders) ? item.orders[0] : item.orders;
      return !item.released_at && order && ['active', 'delivered'].includes(order.status)
        && Date.parse(order.expires_at) > Math.max(now + 7 * DAY, expires);
    }).length;
    return affectedSeats ? [{ id:account.id, mailboxAlias:account.mailbox_alias,
      serviceType:account.service_type, expiresAt:account.subscription_expires_at, affectedSeats }] : [];
  });
  return { threshold, lowServices, expiringAccounts };
}
