// Only check the URL shape here. Authentication, expiry and device ownership
// are checked on the server by resolveLookupTicket and device verification.
export const isLookupTicket = value => typeof value === 'string' && /^lt_[A-Za-z0-9_-]{70,420}$/.test(value);
export const isTrackingToken = value => typeof value === 'string' && /^[A-Za-z0-9_-]{16,128}$/.test(value);
export const isOrderLinkToken = value => typeof value === 'string' &&
  (value.startsWith('lt_') ? isLookupTicket(value) : isTrackingToken(value));
