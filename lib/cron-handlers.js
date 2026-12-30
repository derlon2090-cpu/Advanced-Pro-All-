import {backfillEvidence} from './evidence-retention.js';
import { safeEqualSecret } from './timing-safe.js';
import { renewalStage, sendRenewalEmail } from './renewal-email.js';
import {mailDiagnostic,safeImapReason} from './otp-diagnostics.js';
import { pingImapAccount, checkTotpAccount } from './inventory-health.js';
import { stockSummary } from './stock-alerts.js';
import { systemHealth } from './system-health.js';
import { runOperationalRecovery } from './resilience-engine.js';
import { staticErrorMessage } from './static-error-messages.js';

const json = (response, status, body) => response.status(status).setHeader('Cache-Control', 'no-store').json(body);
const db = (path, options = {}) => {
  const url = process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL, key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  return fetch(`${url}/rest/v1/${path}`, { ...options, headers: { apikey: key, authorization: `Bearer ${key}`, 'content-type': 'application/json', ...(options.headers || {}) } });
};
export const proofFingerprints=(request,response)=>backfillEvidence(request,response,db);
const authorized = request => Boolean((process.env.CRON_SECRET && safeEqualSecret(request.headers.authorization, `Bearer ${process.env.CRON_SECRET}`)) ||
  (['daily-digest','email-radar-heartbeat'].includes(request.query?.job) && process.env.INBOUND_EMAIL_WEBHOOK_SECRET && safeEqualSecret(request.headers['x-inbound-secret'], process.env.INBOUND_EMAIL_WEBHOOK_SECRET)));
const notifyAdmin = ({ dedupeKey, severity='info', title, message, source='cron', category='system', actionTab='overview', entityType=null, entityId=null }) => db('admin_notifications?on_conflict=dedupe_key', { method:'POST', headers:{ Prefer:'resolution=merge-duplicates,return=minimal' }, body:JSON.stringify({ dedupe_key:dedupeKey, category, severity, title, message, source, entity_type:entityType, entity_id:entityId, action_tab:actionTab, action_ref_id:entityId, is_read:false, read_at:null, updated_at:new Date().toISOString() }) });

export async function emailRadarHeartbeat(request, response) {
  if (request.method !== 'GET') return json(response,405,{ error:'Method not allowed' });
  if (!authorized(request)) return json(response,401,{ error:'Unauthorized' });
  await db('rpc/purge_expired_otp',{method:'POST',body:'{}'}).catch(()=>null);
  const result = await db('email_accounts?select=id,mailbox_alias,encrypted_connection,imap_app_password_enc,health_checked_at,imap_fail_count&service_type=eq.crunchyroll&is_active=eq.true&archived_at=is.null&limit=200');
  if (!result.ok) return json(response,502,{ error:'Radar account query failed' });
  const accounts = await result.json(), failures = [];
  for (let index=0; index<accounts.length; index+=50) {
    const checks = await Promise.all(accounts.slice(index,index+50).map(async account => {
      const check = await pingImapAccount(account).catch(() => ({ ok:false, reason:'connection_failed' }));
      if(check.ok!==true){
        check.reason=safeImapReason(check.reason);
        mailDiagnostic(check.reason==='decrypt_failed'?'decrypt_failed':'imap_sync_failed',check.reason);
      }
      const now = new Date().toISOString();
      const saved = await db(`email_accounts?id=eq.${encodeURIComponent(account.id)}`, { method:'PATCH', body:JSON.stringify({ health_checked_at:now, imap_fail_count:check.ok === true ? 0 : Number(account.imap_fail_count||0)+1, last_imap_error:check.ok === true ? null : check.reason || 'unknown' }) }).catch(() => ({ ok:false }));
      return { account, check, saved };
    }));
    for (const { account, check, saved } of checks) {
      if (!saved.ok) {mailDiagnostic('imap_state_write_failed');failures.push(account.mailbox_alias + ': state_write_failed')}
      if (check.ok !== true) {
        const note=account.mailbox_alias + ': ' + (check.reason || 'not_configured');
        failures.push(note);
      }
    }
  }
  if (!accounts.length) failures.push('لا توجد صناديق استقبال مفعّلة.');
  if (failures.length) {
    const message='تعطل رادار بريد الموافقات\n' + failures.slice(0,20).join('\n');
    const notification = await notifyAdmin({ dedupeKey:'email-radar-heartbeat:'+new Date().toISOString().slice(0,13), severity:'critical', title:'تعطل رادار بريد الموافقات', message, source:'email-radar-heartbeat', actionTab:'accounts' }).catch(()=>null);
    if (!notification?.ok) return json(response,502,{ error:'Radar alert could not be saved', checked:accounts.length, failures });
  }
  const health = await systemHealth();
  if (!health.ok) {
    const broken = Object.entries(health.checks).filter(([, item]) => !item.ok).map(([name, item]) => `${name}: ${item.detail}`);
    await notifyAdmin({ dedupeKey:'synthetic-health:' + health.checkedAt.slice(0,13), severity:'warning',
      title:'فحص الخدمات يحتاج مراجعة', message:broken.join('\n'), source:'synthetic-health', actionTab:'settings' }).catch(()=>null);
  }
  return json(response,failures.length ? 503 : 200,{ ok:!failures.length, checked:accounts.length, failures, dashboardNotification:Boolean(failures.length) });
}

export async function renewalReminders(request, response) {
  if (request.method !== 'GET') return json(response, 405, { error: 'Method not allowed' });
  if (!authorized(request)) return json(response, 401, { error: 'Unauthorized' });
  if (!(process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL) || !process.env.SUPABASE_SERVICE_ROLE_KEY) return json(response, 503, { error: 'Server is not configured' });
  const settingsResponse = await db('system_settings?select=renewal_reminders_enabled,renewal_reminder_days,renewal_store_url&singleton=eq.true&limit=1');
  if (!settingsResponse.ok) return json(response, 502, { error: 'Settings query failed' });
  const [settings] = await settingsResponse.json();
  if (!settings?.renewal_reminders_enabled) return json(response, 200, { processed: 0, sent: 0, skipped: true, reason: 'disabled' });
  const stages = Array.isArray(settings.renewal_reminder_days) ? settings.renewal_reminder_days.map(Number).filter(day => day === 3 || day === 1) : [3, 1];
  const maxDays = Math.max(...stages, 1), now = new Date(), end = new Date(now.getTime() + (maxDays + 1) * 86400000);
  const params = new URLSearchParams({ select: 'id,order_number,product_name,customer_email,reminder_email,expires_at,tracking_token,renewal_url,renewal_discount_code,renewal_reminder_3d_sent_at,renewal_reminder_1d_sent_at,customers(name)', status: 'in.(active,delivered)', or: '(customer_email.not.is.null,reminder_email.not.is.null)', expires_at: `gte.${now.toISOString()}` });
  params.append('expires_at', `lt.${end.toISOString()}`);
  const ordersResponse = await db(`orders?${params}`);
  if (!ordersResponse.ok) return json(response, 502, { error: 'Renewal query failed' });
  const orders = await ordersResponse.json(), results = [];
  for (const order of orders) {
    if (order.reminder_email === '') continue;
    const daysRemaining = Math.max(0, Math.ceil((new Date(order.expires_at) - now) / 86400000)), stage = renewalStage(daysRemaining), stageDay = stage === '3d' ? 3 : stage === '1d' ? 1 : 0;
    if (!stages.includes(stageDay)) continue;
    const column = stage === '3d' ? 'renewal_reminder_3d_sent_at' : 'renewal_reminder_1d_sent_at';
    if (order[column]) { results.push({ orderNumber: order.order_number, stage, status: 'already_sent' }); continue; }
    try {
      order.customer_name = Array.isArray(order.customers) ? order.customers[0]?.name : order.customers?.name; order.customer_email = order.reminder_email || order.customer_email; order.renewal_store_url = settings.renewal_store_url || null;
      await sendRenewalEmail({ order, daysRemaining, baseUrl: process.env.APP_BASE_URL || process.env.PUBLIC_APP_URL || process.env.NEXT_PUBLIC_APP_URL || 'https://advpro.app' });
      const sentAt = new Date().toISOString(), saved = await db(`orders?id=eq.${encodeURIComponent(order.id)}&${column}=is.null`, { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify({ [column]: sentAt, updated_at: sentAt }) });
      if (!saved.ok) throw new Error('Delivery state could not be saved');
      results.push({ orderNumber: order.order_number, stage, status: 'sent' });
    } catch (error) { results.push({ orderNumber: order.order_number, stage, status: 'failed', error: String(error.message || error).slice(0, 180) }); }
  }
  return json(response, 200, { processed: orders.length, sent: results.filter(item => item.status === 'sent').length, failed: results.filter(item => item.status === 'failed').length, results });
}

export async function mailRetention(request, response) {
  if (!authorized(request)) return response.status(401).json({ error: 'Unauthorized' });
  const url = process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL, key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) return response.status(503).json({ error: 'Server is not configured' });
  await runOperationalRecovery({ type: 'expired_reauth_sessions', db }).catch(() => null);
  const options = { method: 'POST', headers: { apikey: key, authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: '{}' };
  const cutoff = new Date(Date.now()-30*86400000).toISOString();
  await db('iso_conversations?hidden_by_user=eq.false&updated_at=lt.'+encodeURIComponent(cutoff), {
    method:'PATCH', body:JSON.stringify({hidden_by_user:true,messages:[]})
  }).catch(()=>null);
  const [mail, nonces, loyalty] = await Promise.all([
    fetch(`${url}/rest/v1/rpc/cleanup_expired_mail_metadata`, options),
    fetch(`${url}/rest/v1/rpc/cleanup_expired_device_nonces`, options),
    fetch(`${url}/rest/v1/rpc/loyalty_cleanup_login_limits`, options).catch(() => null),
  ]);
  return mail.ok && nonces.ok ? response.status(200).json({ cleanedMail: await mail.json(), cleanedDeviceNonces: await nonces.json(), ...(loyalty?.ok && { cleanedLoyaltyLimits: await loyalty.json() }) }) : response.status(502).json({ error: 'Cleanup failed' });
}

export async function inventoryHealth(request, response) {
  if (request.method !== 'GET') return json(response, 405, { error: 'Method not allowed' });
  if (!authorized(request)) return json(response, 401, { error: 'Unauthorized' });
  await db('rpc/expire_crunchyroll_seats', { method:'POST', body:'{}' }).catch(() => null);
  const reclaimedResponse = await db('rpc/reclaim_expired_account_slots', { method: 'POST', body: '{}' });
  await db('rpc/fill_crunchyroll_waitlist', { method:'POST', body:'{}' }).catch(() => null);
  const reclaimed = reclaimedResponse.ok ? await reclaimedResponse.json() : [];
  const reconciliationResponse=await db('rpc/reconcile_account_assignments',{method:'POST',body:'{}'});
  const [reconciliation]=reconciliationResponse.ok?await reconciliationResponse.json():[];
  if (reclaimed.length) {
    const summary = reclaimed.map(item => item.mailbox_alias + ': تحرر ' + item.released_slots + '، المتبقي ' + item.active_slots).join('\n');
    await notifyAdmin({
      dedupeKey: 'slot-reclamation:' + new Date().toISOString().slice(0, 10),
      severity: 'warning',
      title: 'تم تحرير مقاعد اشتراكات منتهية',
      message: summary,
      source: 'inventory-health',
      category: 'inventory',
      actionTab: 'accounts',
    }).catch(() => null);
  }
  const accountsResponse=await db('email_accounts?select=id,mailbox_alias,service_type,is_active,operational_status,subscription_expires_at,encrypted_connection,imap_app_password_enc,totp_secret,imap_fail_count,last_imap_error,imap_circuit_opened_at,account_assignments(released_at,orders(status,expires_at))&is_active=eq.true&archived_at=is.null&limit=500');
  if(!accountsResponse.ok)return json(response,502,{error:'Inventory query failed'});
  const accounts=await accountsResponse.json(),results=[],alerts=[];
  for(const account of accounts){
    let reason=null,status='healthy';
    if(account.service_type!=='crunchyroll'&&account.subscription_expires_at&&new Date(account.subscription_expires_at)<=new Date())reason='subscription_expired';
    if(!reason&&account.service_type==='chatgpt'){const totp=checkTotpAccount(account);if(totp.ok===false)reason=totp.reason}
    let imapPatch={};
    if(!reason&&account.service_type==='crunchyroll'){
      const imap=await pingImapAccount(account).catch(()=>({ok:false,reason:'connection_failed'}));
      if(imap.ok!==true)imap.reason=safeImapReason(imap.reason);
      if(imap.ok===false){const failures=Number(account.imap_fail_count||0)+1;imapPatch={imap_fail_count:failures,last_imap_error:imap.reason,imap_circuit_opened_at:failures>=3?new Date().toISOString():null};if(failures>=3)reason=`imap_circuit_open:${imap.reason}`;else status=`imap_retry_${failures}_of_3`}
      else if(imap.ok===null){status='imap_not_configured';imapPatch={last_imap_error:status}}
      else imapPatch={imap_fail_count:0,last_imap_error:null,imap_circuit_opened_at:null};
    }
    const quarantine=Boolean(reason),now=new Date().toISOString();
    const saved=await db(`email_accounts?id=eq.${encodeURIComponent(account.id)}`,{method:'PATCH',body:JSON.stringify({operational_status:quarantine?'quarantined':'available',health_checked_at:now,health_failure_reason:reason||(status==='imap_not_configured'?status:null),...imapPatch})});
    if(quarantine){
      alerts.push(`${account.mailbox_alias}: ${reason}`);
      await db('audit_logs',{method:'POST',body:JSON.stringify({actor_type:'cron',action:'inventory_account_quarantined',entity_type:'email_account',entity_id:account.id,metadata:{reason}})}).catch(()=>null);
      await notifyAdmin({dedupeKey:`inventory:${account.id}:${reason}`,severity:'critical',title:'تم حجر حساب من المخزون',message:`${account.mailbox_alias} — ${reason}`,source:'inventory-health',category:'inventory',actionTab:'accounts',entityType:'email_account',entityId:account.id}).catch(()=>null);
    }
    results.push({account:account.mailbox_alias,status:quarantine?'quarantined':status,saved:saved.ok});
  }
  const since=new Date(Date.now()-86400000).toISOString(),[capacityResponse,salesResponse]=await Promise.all([db('admin_capacity_radar?select=service_type,available_slots'),db(`orders?select=service_type&created_at=gte.${encodeURIComponent(since)}&payment_status=eq.paid`)]);
  const capacity=capacityResponse.ok?await capacityResponse.json():[],sales=salesResponse.ok?await salesResponse.json():[],stockAlerts=[];
  for(const item of capacity){const sold=sales.filter(order=>order.service_type===item.service_type).length,available=Number(item.available_slots||0);if(sold>0&&available<=sold){const message=`مخزون ${item.service_type}: ${available} مقاعد فقط مقابل ${sold} طلبات خلال 24 ساعة.`;stockAlerts.push(message);await notifyAdmin({dedupeKey:`stock:${item.service_type}:${new Date().toISOString().slice(0,10)}`,severity:'warning',title:'تنبيه انخفاض المخزون',message,source:'inventory-health',category:'inventory',actionTab:'accounts'}).catch(()=>null)}}
  const smart = stockSummary(capacity, accounts, { threshold:Math.max(1,Number(process.env.STOCK_ALERT_THRESHOLD)||5) });
  for (const item of smart.lowServices) {
    const explanation=await staticErrorMessage({code:'ADMIN_LOW_SEATS',safeContext:{availableSeats:item.availableSlots}});
    const message=`مقاعد ${item.serviceType} الجاهزة: ${item.availableSlots}، أقل من حد ${smart.threshold}. ${explanation.message}`;
    stockAlerts.push(message);
    await notifyAdmin({ dedupeKey:`stock-threshold:${item.serviceType}:${new Date().toISOString().slice(0,10)}`,
      severity:'warning', title:explanation.title, message, source:'inventory-health', category:'inventory', actionTab:'accounts' }).catch(()=>null);
  }
  for (const item of smart.expiringAccounts) {
    const message=`${item.mailboxAlias}: ينتهي الحساب الأم خلال 72 ساعة ولديه ${item.affectedSeats} مقعدًا لعميل اشتراكه يتجاوز أسبوعًا.`;
    stockAlerts.push(message);
    await notifyAdmin({ dedupeKey:`parent-expiry:${item.id}:${item.expiresAt}`,
      severity:'critical', title:'حساب أم يسبق انتهاء عملائه', message, source:'inventory-health', category:'inventory',
      actionTab:'accounts', entityType:'email_account', entityId:item.id }).catch(()=>null);
  }
  return json(response,200,{checked:accounts.length,quarantined:alerts.length,reconciled:reconciliation||null,reclaimedSlots:reclaimed.reduce((sum,item)=>sum+Number(item.released_slots||0),0),reclaimed,stockAlerts,results});
}

export async function dailyDigest(request, response) {
  if (request.method !== 'GET') return response.status(405).json({ error: 'Method not allowed' });
  if (!authorized(request)) return response.status(401).json({ error: 'Unauthorized' });
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Riyadh', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date()), start = new Date(`${today}T00:00:00+03:00`).toISOString();
  const end48 = new Date(Date.now()+48*3600000).toISOString();
  const [orders, events, reviews, compensations, coupons, capacity, expiring, blockedEvents] = await Promise.all([db(`orders?select=id,status,service_type,auto_provisioned_at,security_strikes,created_at,renewal_reminder_3d_sent_at,renewal_reminder_1d_sent_at,renewal_reminder_manual_sent_at&created_at=gte.${encodeURIComponent(start)}`), db(`mail_security_events?select=id,event_type,received_at&received_at=gte.${encodeURIComponent(start)}`), db(`order_reviews?select=id&status=eq.pending&created_at=gte.${encodeURIComponent(start)}`),db(`compensation_requests?select=id,status,review_mode&created_at=gte.${encodeURIComponent(start)}`),db(`referral_coupons?select=id&created_at=gte.${encodeURIComponent(start)}`),db('admin_capacity_radar?select=service_type,available_slots'),db(`account_assignments?select=order_id,orders!inner(expires_at,status)&released_at=is.null&orders.expires_at=gte.${encodeURIComponent(new Date().toISOString())}&orders.expires_at=lte.${encodeURIComponent(end48)}&limit=1000`),db(`device_access_events?select=id&decision=like.blocked_*&occurred_at=gte.${encodeURIComponent(start)}&limit=1000`)]);
  if (!orders.ok || !expiring.ok || !blockedEvents.ok) return json(response,502,{ error:'Executive digest data unavailable' });
  const orderRows = await orders.json(), eventRows = events.ok ? await events.json() : [], compensationRows=compensations.ok?await compensations.json():[],couponRows=coupons.ok?await coupons.json():[],capacityRows=capacity.ok?await capacity.json():[];
  const strikes = orderRows.reduce((count, order) => count + Number(order.security_strikes || 0), 0), securityTotal = eventRows.length + strikes;
  const autoDelivered=orderRows.filter(order=>order.auto_provisioned_at).length,autoClaims=compensationRows.filter(item=>item.status==='approved'&&item.review_mode==='auto_approved').length,pendingClaims=compensationRows.filter(item=>item.status==='submitted').length,stock=capacityRows.map(item=>`${item.service_type}: ${Number(item.available_slots||0)}`).join('، ');
  const expiringSeats=expiring.ok?(await expiring.json()).length:0,blockedAttempts=blockedEvents.ok?(await blockedEvents.json()).length:0;
  const immediateRate=orderRows.length?Math.round(autoDelivered/orderRows.length*100):0;
  const text = `الملخص التنفيذي ${today}\nالطلبات الجديدة: ${orderRows.length}\nنسبة التفعيل الفوري: ${immediateRate}% (${autoDelivered}/${orderRows.length})\nالمقاعد التي تنتهي خلال 48 ساعة: ${expiringSeats}\nالمحاولات المشبوهة المحجوبة: ${blockedAttempts}\nالتعويضات: ${autoClaims} آلي / ${pendingClaims} قيد المراجعة\nالمخزون: ${stock||'غير متاح'}\nتنبيهات الأمان: ${securityTotal}`;
  const notification = await notifyAdmin({dedupeKey:`daily-digest:${today}`,severity:'info',title:`الملخص التنفيذي — ${today}`,message:text,source:'daily-digest'}).catch(()=>null);
  if (!notification?.ok) return json(response,502,{ error:'Executive digest could not be saved' });
  return response.status(200).json({ sent:true,dashboardNotification:true,newOrders:orderRows.length,immediateRate,expiringSeats,blockedAttempts,autoDelivered,autoClaims,pendingClaims,coupons:couponRows.length,stock });
}
