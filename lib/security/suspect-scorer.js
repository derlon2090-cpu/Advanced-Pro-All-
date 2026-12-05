const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

const dateValue = value => {
  const parsed = Date.parse(value || '');
  return Number.isFinite(parsed) ? parsed : null;
};

/**
 * Rank active orders for an account using recorded portal and provider-mail
 * events. This is a triage score, not proof of who performed an external action.
 */
export function analyzeAccountSuspects(accountId, {
  orders = [],
  portalActivity = [],
  mailEvents = [],
  deviceEvents = [],
  incidentTime = new Date().toISOString(),
} = {}) {
  const incident = dateValue(incidentTime) ?? Date.now();
  const candidates = orders.filter(order =>
    order.accountId === accountId && order.active !== false
  );

  return candidates.map(order => {
    let score = 0;
    const reasons = [];
    const orderActivities = portalActivity.filter(event => event.order_id === order.id);
    const inRecentWindow = orderActivities
      .map(event => ({ ...event, at: dateValue(event.occurred_at) }))
      .filter(event => event.at !== null && event.at <= incident && incident - event.at <= 30 * MINUTE);
    const vault = inRecentWindow.filter(event =>
      ['account_details_viewed', 'account_email_copied'].includes(event.activity_type)
    );

    if (vault.length) {
      score += 35;
      const latest = Math.max(...vault.map(event => event.at));
      reasons.push({ code: 'recent_vault_activity', points: 35, at: new Date(latest).toISOString() });
    }

    const normalizeCity = value => String(value || '').trim().toLocaleLowerCase();
    const relatedMail = mailEvents.filter(event =>
      (event.suspected_order_id === order.id
        || (normalizeCity(order.registered_city_name)
          && normalizeCity(event.event_metadata?.city_mentioned) === normalizeCity(order.registered_city_name)))
      && Math.abs(incident - (dateValue(event.received_at) ?? 0)) <= 15 * MINUTE
      && ['unusual_signin', 'web_login', 'password_reset', 'password_changed', 'email_changed',
        'device_management', 'logout_all'].includes(event.event_type)
    );
    if (relatedMail.length) {
      score += 40;
      reasons.push({ code: 'correlated_provider_alert', points: 40, at: relatedMail[0].received_at,
        referenceId: relatedMail[0].id || null,
        cityMentioned: relatedMail[0].event_metadata?.city_mentioned || null,
        browser: relatedMail[0].event_metadata?.browser || null });
    }

    const recentDevices = deviceEvents.filter(event =>
      event.order_id === order.id
      && Math.abs(incident - (dateValue(event.occurred_at) ?? 0)) <= 30 * MINUTE
      && (String(event.decision || '').startsWith('blocked_') || event.decision === 'device_mismatch')
    );
    const fingerprints = new Set(recentDevices.map(event => event.physical_core_hash).filter(Boolean));
    const deniedAttempts = recentDevices.length;
    if (fingerprints.size > 1 || deniedAttempts > 1) {
      score += 25;
      reasons.push({ code: 'multiple_device_or_denied_attempts', points: 25, count: Math.max(fingerprints.size, deniedAttempts) });
    }

    const priorViolations = Number(order.security_strikes || 0);
    if (priorViolations > 0) {
      score += 20;
      reasons.push({ code: 'prior_recorded_violation', points: 20, count: priorViolations });
    }

    const hasRecentPortalActivity = orderActivities.some(event => {
      const at = dateValue(event.occurred_at);
      return at !== null && at <= incident && incident - at <= 48 * HOUR;
    });
    const hasStableDevice = Boolean(order.locked_device_fingerprint_hash);
    if (!hasRecentPortalActivity && hasStableDevice) {
      score -= 25;
      reasons.push({ code: 'stable_device_no_recent_portal_activity', points: -25 });
    }

    const boundedScore = Math.max(0, Math.min(100, score));
    return {
      orderId: order.id,
      orderNumber: order.order_number,
      score: boundedScore,
      reasons,
      reviewRequired: boundedScore >= 75,
      label: boundedScore >= 75 ? 'مرتفع — يحتاج مراجعة' : boundedScore >= 40 ? 'متوسط — راجع الإشارات' : 'منخفض',
    };
  }).sort((a, b) => b.score - a.score || String(a.orderNumber).localeCompare(String(b.orderNumber)));
}

export function suspectReasonsAr(reasons = []) {
  const labels = {
    recent_vault_activity: 'فتح بيانات الحساب مؤخرًا',
    correlated_provider_alert: 'تنبيه أمني متزامن من مزود الخدمة',
    multiple_device_or_denied_attempts: 'محاولات مرفوضة أو أجهزة متعددة',
    prior_recorded_violation: 'سجل مخالفة سابق',
    stable_device_no_recent_portal_activity: 'جهاز مستقر دون نشاط حديث (إشارة مخففة)',
  };
  return reasons.map(reason => {
    const label = labels[reason.code] || 'إشارة أمنية مسجلة';
    if (reason.code !== 'correlated_provider_alert') return label;
    const details = [reason.cityMentioned && `مدينة مذكورة: ${reason.cityMentioned}`, reason.browser && `متصفح: ${reason.browser}`].filter(Boolean);
    return details.length ? `${label} (${details.join('، ')})` : label;
  });
}
