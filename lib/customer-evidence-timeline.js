
const violationActions = new Set([
  'browser_login_attempt','forbidden_email_action','blocked',
  'auto_security_strike', 'confirmed_device_abuse', 'critical_blocked_strike', 'compensation_rejected_with_strike',
  'chatgpt_totp_browser_blocked', 'self_referral_blocked', 'security_cooldown_started',
  'approval_rate_limit_blocked', 'verification_code_rate_limit_blocked',
]);

export const otpTitles = {
  browser_login_attempt:'حُجبت محاولة دخول من المتصفح',forbidden_email_action:'محاولة تغيير بيانات الحساب',
  approved:'قبول كود الدخول',allowed_with_note:'قبول مع اختلاف المدينة',blocked:'حجب لاختلاف الدولة أو الجهاز',
  crunchyroll_vault_consent:'إقرار الدخول بالكود',otp_unfreeze:'فك تجميد الخزنة',otp_exceptional_reset:'تصفير إداري استثنائي',
  login_confirmed:'تأكيد الدخول',device_mismatch_otp:'حجب كود لجهاز مختلف',reset_device_mismatch:'رفض التصفير لجهاز مختلف'
};
const titles = { ...otpTitles,
  DEVICE_MISMATCH: 'محاولة دخول من جهاز أو متصفح غير موثّق',
  BROWSER_LOGIN_BLOCKED: 'محاولة دخول من متصفح غير معتمد',
  DUPLICATE_COMPENSATION_EVIDENCE: 'رُصد تكرار صورة إثبات التعويض',
  compensation_rejected_with_strike: 'رُفض طلب التعويض وسُجّلت مخالفة',
  chatgpt_totp_browser_blocked: 'محاولة دخول من متصفح غير معتمد',
  self_referral_blocked: 'حظر إحالة ذاتية',
  security_cooldown_started: 'تفعيل تجميد أمني مؤقت',
  security_cooldown_unlocked: 'رفع التجميد الأمني من الإدارة',
  approval_rate_limit_blocked: 'تجاوز حد طلب الموافقات',
  verification_code_rate_limit_blocked: 'تجاوز حد طلب رموز التحقق',
  device_reset: 'إعادة تعيين الجهاز الموثّق من الإدارة',
  strict_browser_device_reset: 'إعادة تعيين المتصفح الموثّق من الإدارة',
  customer_device_reset: 'استخدام فرصة نقل الجهاز',
  chatgpt_2fa_requested: 'طلب رمز تحقق ثنائي',
  automatic_compensation: 'تعويض آلي',
  compensation_approved: 'اعتماد التعويض',
  salla_order_revoked: 'إلغاء صلاحية الطلب من سلة',
  renewal_whatsapp_copied: 'نسخ تذكير التجديد للواتساب',
};

const timestamp = value => Date.parse(value) || 0;
const auditSource = audit => 'audit_logs:' + audit.id;
const elapsed = (a,b) => Math.abs(timestamp(a.created_at) - timestamp(b.created_at));

function auditEvent(audit, captured) {
  const metadata = audit.metadata || {};
  const title = titles[metadata.reason] || titles[audit.action];
  const isViolation = violationActions.has(audit.action);
  const details = [audit.action,...(otpTitles[audit.action] ? [metadata.classification,metadata.subject,metadata.reported_device_os,
    metadata.reported_location,metadata.received_at,metadata.consent_version && 'الإصدار '+metadata.consent_version,
    metadata.consent_text_hash,metadata.consent_accepted_at,metadata.consent_ip,metadata.device_fingerprint,metadata.message_id] : []), metadata.reason, metadata.cooldown_until && 'التجميد حتى ' + metadata.cooldown_until].filter(Boolean).join(' · ');
  return {
    ...captured,
    id: captured?.id ?? auditSource(audit), source_ref: auditSource(audit), created_at: audit.created_at,
    event_type: audit.action === 'customer_device_reset' ? 'DEVICE_RESET_USED' : String(metadata.reason || audit.action).toUpperCase(),
    event_title_ar: title || (isViolation ? 'تسجيل مخالفة أمنية على الطلب' : captured?.event_title_ar || 'حدث مسجّل في سجل التدقيق'),
    event_details_ar: details, is_violation: isViolation,
    device_info: {...captured?.device_info, ...metadata},
    ip_address: metadata.ip || metadata.ip_address || captured?.ip_address || null,
    country: metadata.country || metadata.country_code || captured?.country || null,
  };
}

function orderEvent(order, type, title, at, details) {
  const source = 'orders:' + type.toLowerCase();
  return {
    id: source, source_ref: source, event_type: type, event_title_ar: title,
    event_details_ar: details || null, created_at: at || null, is_violation: false,
    device_info: { device_name: order.locked_device_name || null, browser: order.locked_browser_family || null, os: order.locked_os_name || null },
    country: order.registered_country_code || null,
  };
}

export function dossierTimeline(order, {logs=[],audits=[],tickets=[]}={}) {
  const captured = new Map(logs.filter(item=>item.source_ref).map(item=>[item.source_ref,item]));
  const auditRefs = new Set(audits.map(auditSource));
  const timeline = logs.filter(item=>!auditRefs.has(item.source_ref)).map(item=>({...item}));
  const usedDeviceEvents = new Set();
  const seenAlerts = new Set();
  const alertStrikes = new Set(audits.filter(audit=>audit.action==='auto_security_strike'&&audit.metadata?.source_alert_id).map(audit=>audit.metadata.source_alert_id));
  for (const audit of audits) {
    const event = auditEvent(audit,captured.get(auditSource(audit)));
    const metadata = audit.metadata || {};
    const deviceEvent = audit.action === 'auto_security_strike' && metadata.reason === 'DEVICE_MISMATCH' && timeline.find(item=>
      !usedDeviceEvents.has(item.id) && item.is_violation && item.source_ref?.startsWith('device_access_events:') &&
      (metadata.device_access_event_id
        ? item.source_ref === 'device_access_events:' + metadata.device_access_event_id
        : metadata.decision && item.event_details_ar?.endsWith(metadata.decision) && elapsed(event,item)<10000));
    if (deviceEvent) {
      usedDeviceEvents.add(deviceEvent.id);
      event.is_violation = false;
    }
    if (metadata.evidence_source_ref && captured.get(metadata.evidence_source_ref)?.is_violation) event.is_violation = false;
    if (audit.action === 'chatgpt_totp_browser_blocked' && metadata.source_alert_id) {
      if (alertStrikes.has(metadata.source_alert_id) || seenAlerts.has(metadata.source_alert_id)) event.is_violation = false;
      seenAlerts.add(metadata.source_alert_id);
    }
    if (audit.action === 'customer_device_reset' && timeline.some(item=>item.event_type==='DEVICE_RESET_USED'&&item.source_ref?.startsWith('device_access_events:')&&elapsed(event,item)<10000)) continue;
    timeline.push(event);
  }

  for (const ticket of tickets) {
    const source = 'compensation_requests:' + ticket.id;
    if (!captured.has(source)) {
      timeline.push({ id: source, source_ref: source, event_type: 'WARRANTY_TICKET_CREATED',
        event_title_ar: 'فتح تذكرة ضمان أو تعويض', event_details_ar: [ticket.reason, ticket.customer_note].filter(Boolean).join(' · '),
        created_at: ticket.created_at, is_violation: false, device_info: {ticket_id: ticket.id} });
    }
  }
  if (order.starts_at && !timeline.some(item=>item.event_type==='ACTIVATED') &&
    (['active','delivered','expired'].includes(order.status) || order.auto_provisioned_at)) {
    timeline.push(orderEvent(order,'ACTIVATED','تفعيل الاشتراك',order.auto_provisioned_at || order.starts_at));
  }
  if (order.acknowledged_at && !timeline.some(item=>item.event_type==='CONSENT_SEALED')) {
    timeline.push(orderEvent(order,'CONSENT_SEALED','إقرار العميل بشروط الاستخدام',order.acknowledged_at));
  }
  if ((order.locked_device_name || order.locked_os_name || order.locked_browser_family) &&
    !timeline.some(item=>item.event_type==='DEVICE_BOUND'||item.event_type==='DEVICE_RESET_USED')) {
    const details = [order.locked_device_name, order.locked_os_name, order.locked_browser_family].filter(Boolean).join(' / ');
    timeline.push(orderEvent(order,'DEVICE_BOUND','الجهاز أو المتصفح الموثّق في الطلب',null,details));
  }

  // A cooldown or companion audit may describe the same strike. The order counter
  // still establishes a lower bound when the original incident can't be recovered.
  const floor = Math.max(0,Number(order.security_strikes)||0);
  const events = timeline;
  const missing = Math.max(0,floor-events.filter(item=>item.is_violation).length);
  for (let i=0;i<missing;i++) {
    const source = 'orders:unrecovered-strike:' + (i+1);
    events.push({ id:source,source_ref:source,event_type:'ORDER_STRIKE_RECONCILED',event_title_ar:'مخالفة مسجّلة في عدّاد الطلب',
      event_details_ar:'سجل مستعاد من عدّاد الطلب. وقت المخالفة وتفاصيلها الأصلية غير متاحة.',
      device_info:{occurred_at_unknown:true},created_at:null,is_violation:true });
  }
  events.sort((a,b)=>timestamp(a.device_info?.occurred_at_unknown?null:a.created_at)-
    timestamp(b.device_info?.occurred_at_unknown?null:b.created_at)||String(a.id).localeCompare(String(b.id)));
  const violationCount = Math.max(floor, events.filter(item=>item.is_violation).length);
  return {events,violationCount};
}

export async function loadDossierHistory(db, ids, includeTickets=true) {
  const history = new Map(ids.map(id=>[id,{logs:[],audits:[],tickets:[]}]));
  const sources = [
    ['logs','customer_evidence_logs?select='+ (includeTickets?'*':'id,order_id,event_type,is_violation,source_ref,created_at,event_details_ar'),'order_id'],
    ['audits','audit_logs?select=id,entity_id,action,metadata,created_at&entity_type=eq.order','entity_id'],
  ];
  if(includeTickets)sources.push(['tickets','compensation_requests?select=id,order_id,reason,customer_note,status,evidence_image_url,evidence_image_hash,created_at','order_id']);
  const batches=[];
  for(let offset=0;offset<ids.length;offset+=100)batches.push(ids.slice(offset,offset+100));
  await Promise.all(batches.flatMap(batch=>sources.map(async ([key,path,orderField])=>{
    for(let offset=0;;offset+=500) {
      const result=await db(path+'&'+orderField+'=in.('+batch.join(',')+')&order=created_at.asc,id.asc&limit=500&offset='+offset);
      if(!result.ok)throw new Error('تعذر تحميل سجل الأدلة.');
      const rows=await result.json();
      for(const row of rows) {
        const group=history.get(row[orderField]);
        if(group)group[key].push(row);
      }
      if(rows.length<500)break;
    }
  })));
  return history;
}
