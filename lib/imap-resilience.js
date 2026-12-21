/**
 * IMAP Resilience Utilities:
 * - App password normalization & validation
 * - Standardized error codes for UI & ISO AI diagnostics
 * - Strict timeout wrapper for Vercel Serverless
 * - Per-account circuit breaker (3 consecutive failures)
 */

export const IMAP_ERROR_CODES = Object.freeze({
  NOT_CONFIGURED: 'imap_not_configured',
  AUTH_FAILED: 'auth_failed',
  DECRYPT_FAILED: 'decrypt_failed',
  TIMEOUT: 'timeout',
  RATE_LIMITED: 'rate_limited',
  UNKNOWN: 'imap_sync_failed'
});

export function normalizeAppPassword(raw) {
  const cleaned = String(raw || '').replace(/\s+/g, '').trim();
  if (!cleaned) {
    return { ok: false, code: IMAP_ERROR_CODES.NOT_CONFIGURED, value: '' };
  }
  if (cleaned.length !== 16 || !/^[a-zA-Z0-9]{16}$/.test(cleaned)) {
    return {
      ok: false,
      code: IMAP_ERROR_CODES.AUTH_FAILED,
      value: '',
      message: 'كلمة مرور التطبيق يجب أن تتكون من 16 حرفاً (بدون مسافات).'
    };
  }
  return { ok: true, value: cleaned };
}

export function classifyImapError(err) {
  const msg = String(err?.message || err || '').toLowerCase();
  if (msg.includes('not_configured') || msg.includes('missing app password')) {
    return IMAP_ERROR_CODES.NOT_CONFIGURED;
  }
  if (msg.includes('decrypt') || msg.includes('bad decrypt') || msg.includes('unsupported state')) {
    return IMAP_ERROR_CODES.DECRYPT_FAILED;
  }
  if (msg.includes('auth') || msg.includes('invalid credentials') || msg.includes('application-specific password')) {
    return IMAP_ERROR_CODES.AUTH_FAILED;
  }
  if (msg.includes('timeout') || msg.includes('timed out') || msg.includes('etimedout')) {
    return IMAP_ERROR_CODES.TIMEOUT;
  }
  if (msg.includes('rate') || msg.includes('too many') || msg.includes('throttl')) {
    return IMAP_ERROR_CODES.RATE_LIMITED;
  }
  return IMAP_ERROR_CODES.UNKNOWN;
}

export async function withStrictTimeout(promiseFn, ms = 7500) {
  let timer;
  try {
    return await Promise.race([
      Promise.resolve().then(promiseFn),
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          const e = new Error('IMAP operation timed out after ' + ms + 'ms');
          e.code = IMAP_ERROR_CODES.TIMEOUT;
          reject(e);
        }, ms);
      })
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export function evaluateCircuitBreaker(account, maxFailures = 3, cooldownMinutes = 30) {
  const failures = Number(account?.imap_consecutive_failures || 0);
  if (failures < maxFailures) {
    return { open: false, failures };
  }
  const lastFailedTs = Date.parse(account?.imap_last_failed_at || '');
  if (!Number.isFinite(lastFailedTs)) {
    return { open: true, failures, reason: 'needs_attention' };
  }
  const elapsedMin = (Date.now() - lastFailedTs) / 60000;
  return {
    open: elapsedMin < cooldownMinutes,
    failures,
    retryAfterMinutes: Math.max(0, Math.ceil(cooldownMinutes - elapsedMin)),
    reason: elapsedMin < cooldownMinutes ? 'circuit_open' : 'half_open'
  };
}
