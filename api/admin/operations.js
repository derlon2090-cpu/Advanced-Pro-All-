import { protectJson } from '../../lib/proof-redaction.js';
import { proofSummary,seatReport,orderReport } from '../../lib/proof-report.js';
import { clean, sessionProof, signTicket } from '../../lib/session-proof.js';
import { issueLookupTicket } from '../../lib/lookup-ticket.js';
import { crunchyrollRenewalUrl } from '../../lib/subscription-expiry.js';
import { invalidateSeatView } from '../../lib/seat-updates.js';
import { grantSeatLogin, supportSummary } from '../../lib/seat-support.js';
import { seatFields, accessFilters, seatActivity } from '../../lib/seat-activity.js';
import { isAccountService } from '../../lib/service-product.js';
import { PORTAL_URLS } from '../../lib/portal-routing.js';
import { authenticator } from '../../lib/admin-authenticator.js';
﻿import { encryptImapSecret, verifyImapCredentials, decryptImapSecret } from '../../lib/gmail-imap.js';
import { takePublicRateLimit } from '../../lib/shared-rate-limit.js';
import { checkImapEncryption, encryptionKey } from '../../lib/imap-envelope.js';
import { DEFAULT_MAINTENANCE_MESSAGE } from '../../lib/maintenance-mode.js';
import { handleSharedPasswordRotation } from '../../lib/shared-password-rotation.js';
import { dossierTimeline, loadDossierHistory } from '../../lib/customer-evidence-timeline.js';
import { handleCustomerDossiers } from '../../lib/customer-dossier-api.js';
import { handleAdminOrderAction } from '../../lib/admin-order-actions.js';
import { loyaltyRpc } from '../../lib/customer-loyalty.js';
import { syncProductLoyaltyPointsToSalla } from '../../lib/salla-loyalty-badge.js';
import { handleAdminLoyalty, handleSallaPointsSync } from '../../lib/admin-loyalty.js';
import { gate } from '../../lib/otp-gate.js';
import { supabaseConfig, primaryAdminEmail, authenticatedAdmin, clearSession, appendCookie, adminSessionAge } from '../../lib/admin-auth.js';
import { readImapDiagnostic } from '../../lib/otp-diagnostics.js';
import disputeReportHandler from '../../lib/dispute-report-api.js';
import { handleAdminCompensation, handleAdminReview, handleSallaProductSync } from '../../lib/admin-extra-handlers.js';
import { sendRenewalEmail } from '../../lib/renewal-email.js';
import { createHash, randomBytes } from 'node:crypto';
import { buildCustomerReputations } from '../../lib/customer-reputation.js';
import { decryptPassword, encryptPassword } from '../../lib/account-credentials.js';
import { decryptTotpSecret, encryptTotpSecret } from '../../lib/credential-secrets.js';
import { crunchyrollInventoryRow, createCrunchyrollProfiles, crunchyrollProfileName, profileForAssignment } from '../../lib/crunchyroll-seat.js';
import { generateTotp, normalizeTotpSecret } from '../../lib/totp.js';
import { htmlEscape, sendOperationalEmail } from '../../lib/operational-email.js';
import { enforceAdminHost } from '../../lib/host-routing.js';
import { servicePortalUrl } from '../../lib/service-portal.js';
import { pingImapAccount } from '../../lib/inventory-health.js';
import { stockSummary } from '../../lib/stock-alerts.js';
import { systemHealth } from '../../lib/system-health.js';
import { confirmForwarding, publicConfirmations } from '../../lib/gmail-forwarding.js';
import { reparseStoredInboundVerification, revealInboundPayload } from '../../lib/inbound-verification.js';
import { getSallaAccessToken, sallaConnectionStatus } from '../../lib/salla-oauth.js';
import { syncLateSallaOrders } from '../../lib/salla-late-orders.js';
import { adminSecurityRpc, adminSecurityUnavailable, guardAdminRequest, isCrossOriginAdminRequest } from '../../lib/admin-security.js';
import { adminActionSchemas, validateActionBody } from '../../lib/action-schema.js';

const gmailConfirmationFields = 'gmail_forwarding_confirmations?select=email,confirmed_at,confirmed_by&order=email.asc';
const isGmailAddress = email => /^[^\s@]+@(gmail|googlemail)\.com$/i.test(email);
// Only a successful Gmail login can clear an automatic IMAP quarantine.
// Match the original state again at write time so a newer hold wins.
function verifiedImapRecovery(row) {
  if (row.operational_status!=='quarantined' || !row.imap_circuit_opened_at ||
      (row.integrity_status && row.integrity_status!=='healthy') ||
      !/^imap_circuit_open:[a-z_]+$/.test(row.health_failure_reason || '')) return {filter:'',patch:{}};
  const filters=new URLSearchParams({
    operational_status:'eq.quarantined',health_failure_reason:'eq.'+row.health_failure_reason,
    imap_circuit_opened_at:'eq.'+row.imap_circuit_opened_at,
    integrity_status:row.integrity_status?'eq.healthy':'is.null',
    service_type:'eq.crunchyroll',is_active:'eq.true',archived_at:'is.null',mailbox_alias:'eq.'+row.mailbox_alias
  });
  return {filter:'&'+filters,patch:{operational_status:'available',health_failure_reason:null}};
}
async function dashboardList(path) {
  const items = [];
  for (let offset=0;;offset+=500) {
    const response = await db(path + '&limit=500&offset=' + offset);
    if (!response.ok) return { ok:false, items:[] };
    const page = await response.json();
    items.push(...page);
    if (page.length < 500) return { ok:true, items };
  }
}

// Reuse the authenticated alert poll. Only send a change marker to the browser.
async function dashboardRevision(tab) {
  const queries = [
    'orders?select=id,updated_at&order=updated_at.desc,id.desc',
    'order_reviews?select=id,created_at&status=eq.pending&order=created_at.desc,id.desc',
    'compensation_requests?select=id,created_at&status=eq.submitted&order=created_at.desc,id.desc',
  ];
  const extra = {
    settings:'system_settings?select=updated_at&singleton=eq.true',
    renewals:'system_settings?select=updated_at&singleton=eq.true',
    products:'salla_product_mappings?select=id,updated_at&order=updated_at.desc,id.desc',
    referrals:'referral_coupons?select=id,status,created_at&order=created_at.desc,id.desc',
    accounts:'email_accounts?select=id,created_at&archived_at=is.null&order=created_at.desc,id.desc',
    overview:'email_accounts?select=id,created_at&archived_at=is.null&order=created_at.desc,id.desc',
    security:'mail_security_events?select=id,received_at&order=received_at.desc,id.desc',
    dossiers:'device_access_events?select=occurred_at&order=occurred_at.desc',
  };
  if (tab==='accounts') queries.push(extra.dossiers);
  if (Object.hasOwn(extra,tab)) queries.push(extra[tab]);
  const changes = await Promise.all(queries.map(async path => {
    const result = await db(path+'&limit=1', {headers:{Prefer:'count=exact'}});
    if (!result.ok) return null;
    return [result.headers.get('content-range'),await result.json()];
  }));
  return createHash('sha256').update(JSON.stringify(changes)).digest('hex');
}

async function db(path, options = {}) {
  const url = process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL;
  return fetch(`${url}/rest/v1/${path}`, {
    ...options,
    headers: { apikey: process.env.SUPABASE_SERVICE_ROLE_KEY, authorization: `Bearer ${process.env.SUPABASE_SERVICE_ROLE_KEY}`, 'content-type': 'application/json', ...(options.headers || {}) },
  });
}

async function adminWatch(alerts) {
  const response = await db('rpc/admin_watch_state', {
    method:'POST', body:JSON.stringify({p_alerts:alerts}), signal:AbortSignal.timeout(4500)
  });
  if (!response.ok) throw new Error('admin_watch_unavailable');
  return response.json();
}

// Never send service credentials to a browser, even with a misconfigured environment.
export function adminBroadcast(topic) {
  const {url,key}=supabaseConfig();
  const project='tfnhetjuteptcopgwtoj';
  if (!/^[a-f0-9]{64}$/.test(topic)||!key||url?.replace(/\/$/,'')!=='https://'+project+'.supabase.co') return;
  if (!/^sb_publishable_[a-zA-Z0-9_-]+$/.test(key)) {
    try {
      const claims=JSON.parse(Buffer.from(key.split('.')[1],'base64url'));
      if (claims.role!=='anon'||claims.ref!==project) return;
    } catch {return}
  }
  return {topic,key};
}

// During rollout use the same calendar anniversary as the SQL backfill.
// The probe requests zero records. Once migrated, explicit expiry corrections win.
async function needsInventoryBackfill() {
  const result=await db('admin_numbered_accounts?select=has_apple&limit=0',{method:'HEAD'}).catch(()=>null);
  return result?.status===400;
}
export function inventoryParentTerm(account, pending) {
  if(account.service_type!=='crunchyroll'||account.archived_at||account.is_active===false)return account;
  if(!pending&&account.subscription_expires_at)return account;
  const start=Date.parse(account.created_at);
  if(!Number.isFinite(start))return account;
  const anniversary=new Date(start),month=anniversary.getUTCMonth();
  anniversary.setUTCFullYear(anniversary.getUTCFullYear()+1);
  if(anniversary.getUTCMonth()!==month)anniversary.setUTCDate(0);
  if(Date.parse(account.subscription_expires_at)>=anniversary.getTime())return account;
  return {...account,subscription_expires_at:anniversary.toISOString(),annual_term_pending:!!pending};
}

async function manualOrderFailure(response, stage, message, upstream, failure = null) {
  failure ??= await upstream?.json().catch(() => null);
  const code = typeof failure?.code === 'string' && /^(?:[0-9A-Z]{5}|PGRST\d{3})$/.test(failure.code)
    ? failure.code : null;
  console.error('Manual order database failure', { stage, status: upstream?.status, code });
  return response.status(502).json({ code: 'MANUAL_ORDER_DATABASE_ERROR', stage, message });
}

async function encryptLegacyCrunchyrollInventory(storeId, accountMode) {
  if (!process.env.CREDENTIALS_ENCRYPTION_KEY) return false;
  const pinPattern = '^[0-9][0-9][0-9][0-9]$';
  const legacy = [0, 1, 2, 3].map(index => `crunchyroll_profiles->${index}->>pin.match.${pinPattern}`).join(',');
  const filters = {
    store_id: 'eq.' + storeId, account_mode: 'eq.' + accountMode,
    service_type: 'eq.crunchyroll', is_active: 'eq.true', archived_at: 'is.null',
    or: '(' + legacy + ')',
  };
  const accounts = await db('email_accounts?' + new URLSearchParams({ ...filters, select: 'id,crunchyroll_profiles' }));
  if (!accounts.ok) return false;
  const rows = await accounts.json();
  for (const { id, crunchyroll_profiles: profiles } of rows) {
    if (!Array.isArray(profiles) || profiles.length !== 4 || !profiles.every(profile =>
      /^\d{4}$/.test(typeof profile?.pin === 'string' ? profile.pin : decryptPassword(profile?.pin) || ''))) continue;
    const encrypted = profiles.map(profile =>
      typeof profile.pin === 'string' ? { ...profile, pin: encryptPassword(profile.pin) } : profile);
    // An admin may have saved four encrypted PINs after the scan. Preserve that edit.
    const updated = await db('email_accounts?' + new URLSearchParams({ ...filters, id: 'eq.' + id }), {
      method: 'PATCH',
      headers: { Prefer: 'return=minimal' },
      body: JSON.stringify({ crunchyroll_profiles: encrypted }),
    });
    if (!updated.ok) return false;
  }
  return true;
}

async function loadOrderReviews() {
  const fields = 'id,order_id,order_number,customer_name,product_name,rating,comment,suggestion_category,suggestion_text,status,is_negative,salla_shared_at,created_at,reviewed_at';
  const query = 'order_reviews?order=created_at.desc&limit=500&select=';
  const result = await db(query + fields + ',salla_feedback_id,salla_publish_state,salla_publish_note');
  return result.ok ? result : db(query + fields);
}

async function countRows(query) {
  const result = await db(query, { method: 'HEAD', headers: { Prefer: 'count=exact' } });
  const count = result.headers.get('content-range')?.split('/')[1];
  return result.ok && /^\d+$/.test(count) ? Number(count) : null;
}

const uuid = value => /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(String(value || ''));
const one = value => Array.isArray(value) ? value[0] : value;
const productKey = (service, title) => JSON.stringify([service, String(title || '').trim().toLowerCase()]);
const renewalCopyAction = 'renewal_whatsapp_copied';

async function readRows(query) {
  const result = await db(query);
  if (!result.ok) throw new Error('تعذر تحميل بيانات القسم.');
  return result.json();
}

async function productStability() {
  const metrics = {};
  let after = '';
  for (;;) {
    const rows = await readRows('orders?select=id,product_name,service_type,compensation_requests(id)&payment_status=in.(paid,refunded)&order=id.asc&limit=500' + after);
    for (const order of rows) {
      const key = productKey(order.service_type, order.product_name);
      const tally = metrics[key] ||= { total: 0, claims: 0 };
      tally.total++;
      if (order.compensation_requests?.length) tally.claims++;
    }
    if (rows.length < 500) return metrics;
    after = '&id=gt.' + encodeURIComponent(rows.at(-1).id);
  }
}

async function commandSearch(rawQuery) {
  const query = String(rawQuery || '').trim().slice(0, 100).replace(/^[#＃]/, '')
    .replace(/[٠-٩۰-۹]/g, digit => String(digit.charCodeAt(0) % 16))
    .replace(/[^\p{L}\p{M}\p{N}@._+\- ]/gu, '');
  if (query.length < 2 && !/^\d$/.test(query)) return { orders: [], accounts: [] };
  const term = encodeURIComponent(query.replaceAll('_', '\\_'));
  const columns = 'id,order_number,product_name,service_type,store_id,requested_account_mode,payment_status,customer_device_resets_used,crunchyroll_tv_reset_count,customer_phone,customer_email,status,starts_at,expires_at,has_warranty,warranty_expires_at,tracking_token,locked_device_name,locked_browser_family,locked_os_name,bound_stream_device_type,bound_stream_device_name,crunchyroll_device_permanently_locked,crunchyroll_locked_device_type,crunchyroll_locked_device_label,crunchyroll_locked_device_meta,registered_city_name,registered_country_code,free_resets_remaining,security_strikes,account_assignments(released_at,email_accounts(id,mailbox_alias,integrity_status))';
  const [numbers, names, accounts] = await Promise.all([
    readRows(`orders?select=${columns},customers(name)&archived_at=is.null&order_number=ilike.*${term}*&order=created_at.desc&limit=12`),
    readRows(`orders?select=${columns},customers!inner(name)&archived_at=is.null&customers.name=ilike.*${term}*&order=created_at.desc&limit=12`),
    readRows(`email_accounts?select=id,mailbox_alias,service_type,account_assignments(released_at,orders(id,order_number))&mailbox_alias=ilike.*${term}*&order=created_at.desc&limit=10`),
  ]);
  numbers.sort((a,b) => Number(b.order_number === query) - Number(a.order_number === query));
  return {
    orders: [...new Map([...numbers, ...names].map(order => [order.id, order])).values()].slice(0, 18),
    accounts: accounts.map(({ account_assignments, ...account }) => ({
      ...account,
      orders: account_assignments.filter(assignment => !assignment.released_at && assignment.orders).map(assignment => assignment.orders),
    })),
  };
}

async function renewalCopies(ids) {
  if (!ids.length) return [];
  return readRows(`audit_logs?select=entity_id,metadata,created_at&entity_type=eq.order&action=eq.${renewalCopyAction}&entity_id=in.(${ids.join(',')})&order=created_at.desc&limit=500`);
}

async function recordRenewalCopy(orderId, expectedExpiry, admin, response) {
  if (!uuid(orderId)) return response.status(400).json({ message: 'معرّف الطلب غير صالح.' });
  const [order] = await readRows('orders?select=id,store_id,status,expires_at&id=eq.' + encodeURIComponent(orderId));
  const remaining = Date.parse(order?.expires_at) - Date.now();
  if (!order || !['active', 'delivered'].includes(order.status) || !(remaining > 0 && remaining <= 72 * 3600000) || Date.parse(expectedExpiry) !== Date.parse(order.expires_at)) {
    return response.status(409).json({ message: 'تغيّر موعد انتهاء الطلب. حدّث البيانات قبل المتابعة.' });
  }
  const previous = (await renewalCopies([orderId])).find(item => item.metadata?.expires_at === order.expires_at);
  if (previous) return response.status(200).json({ copiedAt: previous.created_at });
  const result = await db('audit_logs', { method: 'POST', headers: { Prefer: 'return=representation' }, body: JSON.stringify({
    store_id: order.store_id, actor_type: 'admin', actor_id: admin.email, action: renewalCopyAction,
    entity_type: 'order', entity_id: orderId, metadata: { expires_at: order.expires_at },
  }) });
  if (!result.ok) throw new Error('تعذر حفظ سجل نسخ التذكير.');
  const [saved] = await result.json();
  return response.status(200).json({ copiedAt: saved.created_at });
}

async function loadReferralCounts() {
  const counts = new Map();
  let total = 0;
  let after = '';
  for (;;) {
    const result = await db('referral_rewards?select=id,referrer_order_id,orders!referral_rewards_referrer_order_id_fkey(order_number)&order=id.asc&limit=500' + after);
    if (!result.ok) return null;
    const rows = await result.json();
    if (!rows.length) break;
    for (const row of rows) {
      const entry = counts.get(row.referrer_order_id) || { id: row.referrer_order_id, number: one(row.orders)?.order_number, count: 0 };
      entry.count++;
      counts.set(row.referrer_order_id, entry);
    }
    total += rows.length;
    after = '&id=gt.' + encodeURIComponent(rows.at(-1).id);
  }
  const progress = [...counts.values()].sort((a,b) => b.count - a.count);
  const completed = progress.filter(item => item.count >= 5).length;
  return { total, completed, in_progress: counts.size - completed, progress };
}

async function handleTabKpis(request, response) {
  if (request.query.tab === 'referrals') {
    const [issued, referrals] = await Promise.all([
      countRows('referral_coupons?select=id&salla_coupon_id=not.is.null&limit=1'),
      loadReferralCounts(),
    ]);
    return response.status(200).json({ issued, ...referrals });
  }
  if (request.query.tab === 'security') {
    const [banned, denied, screens] = await Promise.all([
      countRows('admin_banned_devices?select=ban_id&limit=1'),
      countRows('device_access_events?select=id&decision=like.blocked_*&limit=1'),
      countRows('customer_evidence_logs?select=id&event_type=in.(EXACT_SCREEN_MISMATCH,STREAM_DEVICE_CATEGORY_MISMATCH)&is_violation=eq.true&limit=1'),
    ]);
    return response.status(200).json({ banned, denied, screens, shieldActive: true });
  }
  return response.status(400).json({ message: 'قسم غير صالح.' });
}


export default async function handler(request, response) {
  protectJson(response);
  const imapAction = ['connect_imap','check_imap_encryption','disconnect_imap','verify_imap_credentials','test_imap_connection'].includes(request.body?.action);
  const privateAction = imapAction || request.body?.action === 'bulk_import';
  if (privateAction) response.setHeader('Cache-Control', 'private, no-store');
  if (enforceAdminHost(request, response)) return;
  if (['POST','PUT','PATCH','DELETE'].includes(request.method) && isCrossOriginAdminRequest(request)) return response.status(403).json({ message: 'طلب غير مسموح.' });
  const identity = await guardAdminRequest(request, response);
  if (!identity) return;
  const admin = authenticatedAdmin(request, identity);
  if (!admin) return response.status(401).json({ message: 'جلسة غير صالحة.' });
  if(request.query?._route==='admin-pulse'){
    response.setHeader('Cache-Control','private, no-store');
    if(request.method!=='GET')return response.status(405).json({message:'الطريقة غير مسموحة.'});
    const marker=String(request.query.alerts||'');
    try{
      const {topic,...state}=await adminWatch(/^\d{1,20}(-\d{1,20})?$/.test(marker)?marker:null);
      return response.status(200).json({...state,broadcast:adminBroadcast(topic)});
    }catch{return response.status(503).json({message:'تعذر فحص تحديثات اللوحة.'})}
  }
  if(request.query?._route==='order-proof' && request.method==='GET' && uuid(request.query.orderId))
    return orderReport(db,request.query.orderId,response);
  if(request.query?._route==='proof-seats')return seatReport(db,request,response);
  if(request.query?._route==='authenticator') return authenticator(request,response,db,admin.email);
  if(request.query?._route==='otp-reset-proof'){
    const id=String(request.query?.id||'');
    if(request.method!=='GET'||!uuid(id))return response.status(400).json({message:'معرّف غير صالح'});
    const found=await db(`compensation_requests?select=proof_image_data,proof_image_mime&id=eq.${encodeURIComponent(id)}&ticket_category=eq.otp_device_reset&limit=1`);
    if(!found.ok)return response.status(503).json({message:'تعذّر تحميل الصورة'});
    const [row]=await found.json();
    if(!row?.proof_image_data)return response.status(404).json({message:'الصورة غير موجودة'});
    const raw=typeof row.proof_image_data==='string'&&row.proof_image_data.includes(',')?row.proof_image_data.split(',')[1]:'';
    if(!raw)return response.status(404).json({message:'الصورة غير موجودة'});
    const allowedProofMimes = ['image/png','image/jpeg','image/webp'];
    if (!allowedProofMimes.includes(row.proof_image_mime)) return response.status(415).json({message:'نوع الصورة غير مدعوم'});
    response.setHeader('Content-Type',row.proof_image_mime);
    response.setHeader('Content-Disposition',request.query.download==='1'?'attachment; filename="otp-reset-proof.'+(row.proof_image_mime==='image/png'?'png':row.proof_image_mime==='image/jpeg'?'jpg':'webp')+'"':'inline');
    response.setHeader('Cache-Control','private, no-store');
    response.setHeader('X-Content-Type-Options','nosniff');
    return response.status(200).send(Buffer.from(raw,'base64'));
  }
  if(request.query?._route==='seat-login-grant'){
    response.setHeader('Cache-Control','private, no-store');
    if(admin.email!==primaryAdminEmail())return response.status(403).json({message:'هذه الصلاحية للمالك فقط.'});
    return grantSeatLogin(request,response,db,admin.email);
  }
  if(request.query?._route==='otp-reset-decision'){
    const id=String(request.query?.id||''),approve=request.body?.decision==='approve',reason=String(request.body?.reason||'').trim();
    const orderId=String(request.body?.orderId||'');
    if(request.method!=='POST'||admin.email!==primaryAdminEmail()||!uuid(id)||!['approve','reject'].includes(request.body?.decision)||approve&&request.body?.confirmed_removed!==true||
      !approve&&(!uuid(orderId)||request.body?.confirm_order_block!==true||reason.length<3||reason.length>250))
      return response.status(400).json({message:'تحقق من القرار وإزالة الجهاز وسبب الرفض.'});
    const resolved=await db(approve?'rpc/review_seat_logout':'rpc/reject_logout_and_suspend_order',{method:'POST',body:JSON.stringify({
      p_id:id,p_actor:admin.email,p_reason:approve?'':reason,...(approve?{p_action:'approve'}:{p_order:orderId})
    })});
    if(!resolved.ok)return response.status(503).json({message:'تعذّر حفظ القرار. حدّث حالة الطلب قبل إعادة المحاولة.'});
    const result=await resolved.json();
    if(!approve&&(!result.blocked||result.orderId!==orderId))return response.status(409).json({message:'لم يتم الحظر. تحقّق من حالة الطلب والمقعد وأن البلاغ ما زال قيد المراجعة.'});
    if(!approve&&result.assignmentId)await invalidateSeatView(orderId,result.assignmentId).catch(()=>false);
    if(result.status!==(approve?'approved_ready':'rejected'))return response.status(409).json({
      message:result.status==='not_pending'?'تمت معالجة الطلب سابقًا.':'تعذّر اعتماد الطلب. تحقّق من صلاحية المقعد والجهاز وإثبات الخروج.'
    });
    return response.status(200).json(result);
  }
  if (request.query?._route==='otp-admin') {
    response.setHeader('Cache-Control','private, no-store');
    const owner=admin.email===primaryAdminEmail();
    const id=request.query.orderId;
    if(id && !uuid(id))return response.status(400).json({message:'رقم غير صالح'});
    if(request.method==='GET'){
      const ownerActions=owner?'viewing_platform_corrected,grant_login,login_grant_consumed,':'';
      const path=id?'audit_logs?select=action,metadata,created_at&entity_type=eq.order&entity_id=eq.'+id+'&action=in.('+ownerActions+'signed_seat_report,code_confirmed_and_logged,manual_logout,logout_link_created,session_correlation,proof_evidence,proof_unlock,crunchyroll_vault_consent,approved,allowed_with_note,blocked,browser_login_attempt,browser_login_notice,forbidden_email_action,login_confirmed,device_mismatch_otp,reset_device_mismatch,otp_unfreeze,otp_exceptional_reset)&order=created_at.desc&limit=100':
        request.query.security?'audit_logs?select=action,metadata,created_at,entity_id&action=in.(unsolicited_hijack_attempt,unsolicited_otp_attempt,browser_login_attempt,browser_login_notice,forbidden_email_action)&order=created_at.desc&limit=100':'otp_policy?select=*';
      const result=await db(path);
      if(!result.ok)return response.status(503).json({message:'تعذّر تحميل سجل الأكواد.'});
      const summary=id?await db('orders?select=order_number,declared_device_normalized,device_locked_at,risk_score,risk_reasons,proof_verdict,proof_reason,primary_login_used,'+(owner?'otp_last_delivery_at,login_grant_until,login_grant_used_at,':'')+'verified_crunchyroll_client&id=eq.'+id+'&limit=1'):null;
      const rows=await result.json(),order=summary?.ok?(await summary.json())[0]:null;
      if(order){
        const last=rows.find(x=>x.action==='session_correlation')?.metadata;
        order.proof_summary=proofSummary(order.order_number,{...last,verdict:order.proof_verdict,decision_reason:order.proof_reason});
      }
      const imap=owner && id && order ? await readImapDiagnostic(db,id) : undefined;
      return response.status(200).json({owner,rows,summary:order,...(imap && {imap})});
    }
    if(request.method==='POST'&&id&&request.body?.action==='logout_link'){
      const result=await db('orders?select=id,tracking_token,device_bind_token_hash,locked_device_fingerprint_hash&id=eq.'+id+'&service_type=eq.crunchyroll&limit=1');
      const [order]=result.ok?await result.json():[];
      const hash=order?.device_bind_token_hash&&sessionProof(order,order.locked_device_fingerprint_hash||order.device_bind_token_hash);
      if(!hash||!order.tracking_token)return response.status(409).json({message:'يلزم توثيق جهاز الطلب أولاً.'});
      const lookup=issueLookupTicket({headers:{}},order.tracking_token,id);
      const invite=signTicket(id,hash,'logout-review');
      const log=await db('audit_logs',{method:'POST',body:JSON.stringify({actor_type:'admin',entity_type:'order',entity_id:id,action:'logout_link_created',metadata:{admin:admin.email}})});
      if(!log.ok)return response.status(503).json({message:'تعذر تسجيل إنشاء الرابط.'});
      return response.status(200).json({url:'https://warranty.advpro.app/#logout='+lookup+'&review='+invite});
    }
    if(!owner||request.method!=='POST')return response.status(403).json({message:'للمالك فقط'});
    const {action,account_mode,allow_browser_login}=request.body||{};
    if(action==='correct_android_platform'&&id){
      const reason=clean(request.body?.reason,250);
      if(reason.length<12)return response.status(400).json({message:'اكتب سبب التصحيح في 12 حرفًا على الأقل.'});
      const result=await db('rpc/correct_android_viewing_platform',{method:'POST',
        body:JSON.stringify({oid:id,actor:admin.email,reason})});
      if(!result.ok)return response.status(503).json({message:'تعذّر تنفيذ التصحيح. أعد فحص سجل الطلب.'});
      if((await result.json()).status!=='ok')return response.status(409).json({message:'لا تنطبق شروط التصحيح. يلزم انتهاء النافذة المحجوبة ووجود إشعار Android مطابق قبل أول تسليم.'});
      return response.status(200).json({ok:true});
    }
    if(action==='unlock_device'&&id){
      const unlock_reason=clean(request.body?.reason,250);
      if(unlock_reason.length<12)return response.status(400).json({message:'اكتب سببًا من 12 حرفًا على الأقل.'});
      const saved=await db('rpc/proof_unlock',{method:'POST',body:JSON.stringify({oid:id,unlock_reason,actor:admin.email})});
      return response.status(saved.ok?200:503).json({ok:saved.ok});
    }
    if(action==='policy'&&['private','shared'].includes(account_mode)&&typeof allow_browser_login==='boolean'){
      const saved=await db('otp_policy?account_mode=eq.'+account_mode,{method:'PATCH',body:JSON.stringify({allow_browser_login})});
      return response.status(saved.ok?200:503).json({ok:saved.ok});
    }
    if(id&&action==='manual_logout'){
      const reason=clean(request.body.reason,250),logout_at=request.body.logout_at||null;
      if(reason.length<6||request.body.checked!==true||(logout_at&&!Number.isFinite(Date.parse(logout_at))))
        return response.status(400).json({message:'أكّد فحص الحساب وسجّل السبب.'});
      const rpc=await db('rpc/manage_login_attempt',{method:'POST',body:JSON.stringify({oid:id,actor:admin.email,operation:action,reason,logout_at})});
      if(!rpc.ok)return response.status(503).json({message:'تعذّر حفظ القرار.'});
      const result=await rpc.json();
      return result.status==='ok'?response.status(200).json({ok:true}):response.status(409).json({message:result.status==='invalid_time'?'وقت الخروج خارج فترة الدخول.':'تعذّر تنفيذ الإجراء أو سبق تسجيله.'});
    }
    if(!id||action!=='unfreeze')return response.status(400).json({message:'إجراء غير صالح'});
    const reason=String(request.body?.reason||'').trim();
    const link=await db('account_assignments?select=email_account_id&order_id=eq.'+id+'&released_at=is.null&limit=1');
    const [seat]=link.ok?await link.json():[];
    if(!seat)return response.status(404).json({message:'لا يوجد حساب مرتبط'});
    const result=await gate(db,action,seat.email_account_id,id,{admin:admin.email,reason});
    return response.status(result.status==='ok'?200:409).json(result);
  }
  if (request.query?._route === 'trusted-devices' && request.method === 'GET') {
    const result = await db('admin_trusted_devices?select=trusted_at,last_seen_at&singleton=eq.true');
    if (!result.ok) return adminSecurityUnavailable(response);
    return response.status(200).json({devices:await result.json(),loginAt:new Date(Date.parse(admin.expires_at)-adminSessionAge*1000).toISOString()});
  }
  if (request.query?._route === 'revoke-owner-device' && request.method === 'POST') {
    const result = await db('admin_trusted_devices?singleton=eq.true&device_hash=eq.' + identity.p_device_hash, {method:'DELETE'});
    if (!result.ok) return adminSecurityUnavailable(response);
    clearSession(response);
    appendCookie(response,'admin_trusted_device=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0');
    return response.status(200).json({ok:true});
  }
  if (request.query?._route === 'health') {
    if (request.method !== 'GET') return response.status(405).json({ message:'الطريقة غير مسموحة.' });
    const health = await systemHealth();
    return response.status(health.ok ? 200 : 503).setHeader('Cache-Control','private, no-store').json(health);
  }
  if (request.query?._route === 'stock-summary') {
    if (request.method !== 'GET') return response.status(405).json({ message:'الطريقة غير مسموحة.' });
    const [capacity, accounts, parentPending] = await Promise.all([
      db('admin_capacity_radar?select=service_type,available_slots'),
      dashboardList('email_accounts?select=id,created_at,mailbox_alias,service_type,subscription_expires_at,account_assignments(released_at,orders(status,expires_at))&is_active=eq.true&archived_at=is.null'),
      needsInventoryBackfill(),
    ]);
    if (!capacity.ok || !accounts.ok) return response.status(502).json({ message:'تعذر حساب تنبيهات المخزون.' });
    return response.status(200).setHeader('Cache-Control','private, no-store').json(stockSummary(await capacity.json(), accounts.items.map(a=>inventoryParentTerm(a,parentPending))));
  }
  if (request.query?._route === 'dispute-report') return disputeReportHandler(request, response);
  const route = request.query?._route;
  if (route === 'inbound-diagnostics' && request.method === 'GET') {
    const result = await db('inbound_diagnostics?select=received_at,from_header,resolved_target_email,classification,matched_order_id,drop_reason&order=received_at.desc,id.desc&limit=20');
    if (!result.ok) return response.status(502).json({ message:'تعذر قراءة سجل البريد الوارد.' });
    return response.status(200).setHeader('Cache-Control','private, no-store').json({ rows:await result.json() });
  }
  if (route === 'inbound-emails' && request.method === 'GET') {
    const [result, accountsResult, assignmentsResult, confirmations, parentPending] = await Promise.all([
      db('inbound_verification_messages?select=id,target_account_email,source_gmail,sender_domain,service_type,message_type,encrypted_payload,auto_confirm_status,auto_confirm_http_status,received_at,confirmed_at&order=received_at.desc&limit=1000'),
      dashboardList('email_accounts?select=id,created_at,mailbox_alias,service_type,account_mode,max_slots,subscription_expires_at,is_active,last_received_at&archived_at=is.null&order=mailbox_alias.asc,id.asc'),
      db('account_assignments?select=email_account_id&released_at=is.null&limit=1000'),
      dashboardList(gmailConfirmationFields), needsInventoryBackfill(),
    ]);
    if (!result.ok || !accountsResult.ok) return response.status(502).json({ message:'تعذر تحديث الحسابات ورسائل الرادار.' });
    const messages = (await result.json()).map(row => ({ ...row, encrypted_payload:undefined, ...revealInboundPayload(row) }));
    const activeSlots = new Map();
    if (assignmentsResult.ok) for (const assignment of await assignmentsResult.json()) activeSlots.set(assignment.email_account_id, (activeSlots.get(assignment.email_account_id) || 0) + 1);
    const accounts = accountsResult.items.map(account => ({ ...inventoryParentTerm(account,parentPending), active_slots:activeSlots.get(account.id) || 0 }));
    return response.status(200).json({ messages, accounts, confirmations:publicConfirmations(confirmations), syncedAt:new Date().toISOString() });
  }
  if (route === 'inbound-email-confirm' && request.method === 'POST') {
    const messageId = String(request.query?.id || '');
    if (!uuid(messageId)) return response.status(400).json({ message:'معرّف رسالة التأكيد غير صالح.' });
    if (request.body?.confirmedManually !== true) return response.status(409).json({message:'تحقّق من إعداد التوجيه في Gmail قبل تسجيله يدويًا.'});
    const outcome = await confirmForwarding(db,messageId,{manual:true,admin:admin.email});
    return response.status(outcome.code).json(outcome.body);
  }
  if (route === 'gmail-account-mode' && request.method === 'POST') {
    const accountId = String(request.query?.id || ''), accountMode = String(request.body?.accountMode || ''), durationDays = Number(request.body?.durationDays || 0);
    if (!uuid(accountId) || !['private','shared'].includes(accountMode)) return response.status(400).json({ message:'بيانات نوع الحساب غير صالحة.' });
    if (![30,90,180,365].includes(durationDays)) return response.status(400).json({ message:'اختر مدة اشتراك صالحة.' });
    const [account] = await readRows(`email_accounts?select=id,service_type,account_mode,max_slots&id=eq.${encodeURIComponent(accountId)}&limit=1`);
    if (!account) return response.status(404).json({ message:'الحساب غير موجود.' });
    const used = await countRows(`account_assignments?select=id&email_account_id=eq.${encodeURIComponent(accountId)}&released_at=is.null&limit=1`);
    if (accountMode !== account.account_mode && Number(used || 0) > 0) return response.status(409).json({ message:'لا يمكن تغيير نوع الحساب قبل تحرير جميع الحجوزات.' });
    const subscriptionExpiresAt = new Date(Date.now() + durationDays * 86400000).toISOString();
    const saved = await db(`email_accounts?id=eq.${encodeURIComponent(accountId)}`, { method:'PATCH', headers:{Prefer:'return=representation'}, body:JSON.stringify({ account_mode:accountMode, max_slots:accountMode==='shared'?4:1, ...(account.service_type!=='crunchyroll' && {subscription_expires_at:subscriptionExpiresAt, operational_status:'available', health_failure_reason:null}) }) });
    if (!saved.ok) return response.status(502).json({ message:'تعذر حفظ نوع الحساب.' });
    return response.status(200).json({ ok:true, account:(await saved.json())[0] });
  }
  if (route === 'loyalty') return handleAdminLoyalty(request, response, db, admin);
  if (route === 'sync-salla-points') return handleSallaPointsSync(request, response, db);
  if (route === 'order-action') return handleAdminOrderAction(request, response, db);
  if (route === 'security-kpi-events' && request.method === 'GET') {
    const queries = {
      denied: 'device_access_events?select=order_id,device_name,decision,occurred_at&decision=like.blocked_*&order=occurred_at.desc&limit=100',
      screens: 'customer_evidence_logs?select=order_id,order_number,event_title_ar,created_at&event_type=in.(EXACT_SCREEN_MISMATCH,STREAM_DEVICE_CATEGORY_MISMATCH)&is_violation=eq.true&order=created_at.desc&limit=100',
    };
    const query = queries[request.query.kind];
    if (!Object.hasOwn(queries, request.query.kind)) return response.status(400).json({ message: 'نوع السجل غير صالح.' });
    try { return response.status(200).json({ rows: await readRows(query) }); }
    catch { return response.status(502).json({ message: 'تعذر تحميل السجل.' }); }
  }
  if (['command-search','product-stability','renewal-copies','record-renewal-copy','recheck-imap'].includes(route)) {
    try {
      if (route === 'command-search' && request.method === 'GET') return response.status(200).json(await commandSearch(request.query.q));
      if (route === 'product-stability' && request.method === 'GET') return response.status(200).json({ products: await productStability() });
      if (route === 'renewal-copies' && request.method === 'GET') {
        const ids = String(request.query.ids || '').split(',').filter(uuid).slice(0,100);
        return response.status(200).json({ copies: await renewalCopies(ids) });
      }
      if (route === 'record-renewal-copy' && request.method === 'POST') return await recordRenewalCopy(request.body?.orderId, request.body?.expiresAt, admin, response);
      if (route === 'recheck-imap' && request.method === 'POST') {
        const id = request.body?.accountId;
        if (!uuid(id)) return response.status(400).json({ message: 'معرّف الحساب غير صالح.' });
        const [account] = await readRows('email_accounts?select=id,mailbox_alias,encrypted_connection,imap_app_password_enc,health_failure_reason,imap_fail_count,operational_status,integrity_status,imap_circuit_opened_at&id=eq.' + encodeURIComponent(id) + '&service_type=eq.crunchyroll&is_active=eq.true&archived_at=is.null');
        if (!account) return response.status(404).json({ message: 'الحساب غير متاح للفحص.' });
        const check = await pingImapAccount(account);
        const failure = String(account.health_failure_reason || '');
        const related = !failure || /imap/i.test(failure);
        const fields = { health_checked_at: new Date().toISOString(), imap_fail_count: check.ok === true ? 0 : check.ok === false ? Number(account.imap_fail_count || 0) + 1 : Number(account.imap_fail_count || 0), last_imap_error: check.ok === true ? null : check.reason };
        if (related && !failure.startsWith('imap_circuit_open:')) fields.health_failure_reason = check.ok === true ? null : 'imap:' + check.reason;
        const recovery=check.ok===true ? verifiedImapRecovery(account) : null;
        if (check.ok===true && (!failure.startsWith('imap_circuit_open:') || recovery.filter)) fields.imap_circuit_opened_at=null;
        const saved = await db('email_accounts?select=id&id=eq.' + encodeURIComponent(id) + (recovery?.filter || ''),
          { method:'PATCH',headers:{Prefer:'return=representation'},body:JSON.stringify({...fields,...recovery?.patch}) });
        if (!saved.ok) throw new Error('تعذر حفظ نتيجة الفحص.');
        if (!(await saved.json()).length) return response.status(409).json({message:'تغيّرت حالة الحساب. أعد الفحص.'});
        return response.status(200).json({ ok: check.ok, message: check.ok === true ? 'IMAP يعمل.' : check.ok === null ? 'إعدادات IMAP غير مكتملة.' : 'تعذر الاتصال عبر IMAP.' });
      }
      return response.status(405).json({ message: 'الطريقة غير مسموحة.' });
    } catch (error) {
      return response.status(502).json({ message: 'تعذر إكمال العملية.' });
    }
  }
  if (request.query?._route === 'tab-kpis' && request.method === 'GET') return handleTabKpis(request, response);
  if (request.query?._route === 'dossiers') return handleCustomerDossiers(request, response, db);
  if (request.query?._route === 'notifications') {
    if (request.method === 'GET' && request.query?.export === '1') {
      const before = String(request.query?.before || '');
      if (before && !/^\d{1,19}$/.test(before)) return response.status(400).json({ message: 'صفحة سجل غير صالحة.' });
      const result = await db('admin_notifications?select=id,category,severity,title,message,source,entity_type,entity_id,read_at,created_at&order=id.desc&limit=200' + (before ? '&id=lt.' + before : ''));
      if (!result.ok) return response.status(502).json({ message: 'تعذر تحميل سجل التنبيهات.' });
      const notifications = await result.json();
      return response.status(200).setHeader('Cache-Control', 'private, no-store').json({ notifications, next: notifications.length === 200 ? notifications.at(-1).id : null });
    }
    if (request.method === 'GET') {
      const [items, unread] = await Promise.all([
        db('admin_notifications?select=id,category,severity,title,message,source,entity_type,entity_id,action_tab,action_ref_id,is_read,read_at,created_at,updated_at&order=id.desc&limit=100'),
        db('admin_notifications?select=id&is_read=eq.false&limit=1', { headers:{ Prefer:'count=exact' } }),
      ]);
      if (!items.ok || !unread.ok) return response.status(502).json({ message:'تعذر تحميل مركز التنبيهات.' });
      const rows=await items.json(),criticalUnread=rows.some(item=>!item.is_read&&item.severity==='critical');
      return response.status(200).setHeader('Cache-Control','private, no-store').json({ notifications:rows,unread_count:Number(unread.headers.get('content-range')?.split('/')[1])||0,critical_unread:criticalUnread });
    }
    if (request.method === 'POST') {
      const markAll=request.body?.mark_all===true,id=String(request.body?.id||'');
      if(!markAll&&!/^\d+$/.test(id))return response.status(400).json({message:'معرّف التنبيه غير صالح.'});
      const path=markAll?'admin_notifications?is_read=eq.false':`admin_notifications?id=eq.${encodeURIComponent(id)}`;
      const saved=await db(path,{method:'PATCH',headers:{Prefer:'return=minimal'},body:JSON.stringify({is_read:true,read_at:new Date().toISOString(),updated_at:new Date().toISOString()})});
      return saved.ok?response.status(200).json({ok:true}):response.status(502).json({message:'تعذر تحديث حالة التنبيه.'});
    }
    return response.status(405).json({message:'الطريقة غير مسموحة.'});
  }
  if (request.query?._route === 'security-alerts' && request.method === 'GET') {
    try {
      const [alerts, notifications, revision] = await Promise.all([
        db('admin_security_alerts?select=id&is_read=eq.false&limit=1', { headers: { Prefer: 'count=exact' } }),
        db('admin_notifications?select=id,severity,title,message,source,read_at,created_at&source=eq.admin_security&order=created_at.desc&limit=100'),
        request.query.watch ? dashboardRevision(request.query.watch).catch(() => undefined) : undefined,
      ]);
      if (!alerts.ok || !notifications.ok) return adminSecurityUnavailable(response);
      const rows = await notifications.json();
      return response.status(200).json({ unread: Number(alerts.headers.get('content-range')?.split('/')[1]) || 0, notifications: rows, revision });
    } catch {
      return adminSecurityUnavailable(response);
    }
  }
  if (request.query?._route === 'security-blocks' && request.method === 'GET') {
    try {
      const offset = Number(request.query?.offset || 0);
      if (!Number.isSafeInteger(offset) || offset < 0) return response.status(400).json({ message: 'صفحة غير صالحة.' });
      const blocks = await db('admin_banned_devices?select=*&order=banned_at.desc,ban_id.asc&limit=26&offset=' + offset);
      if (!blocks.ok) return adminSecurityUnavailable(response);
      const rows = await blocks.json();
      return response.status(200).json({ rows: rows.slice(0, 25), hasMore: rows.length > 25 });
    } catch {
      return adminSecurityUnavailable(response);
    }
  }
  if (request.query?._route === 'reviews') return handleAdminReview(request, response);
  if (request.query?._route === 'compensations') return handleAdminCompensation(request, response);
  if (request.query?._route === 'profile-pins' && request.method === 'GET') {
    const accountId = String(request.query?.accountId || '');
    if (!uuid(accountId)) return response.status(400).json({ message:'معرّف الحساب غير صالح.' });
    const result = await db(`email_accounts?select=mailbox_alias,crunchyroll_profiles&id=eq.${encodeURIComponent(accountId)}&service_type=eq.crunchyroll&limit=1`);
    if (!result.ok) return response.status(503).json({ message:'تعذر تحميل ملفات الحساب.' });
    const [account] = await result.json();
    if (!account) return response.status(404).json({ message:'الحساب غير موجود.' });
    const stored = account.crunchyroll_profiles;
    if (stored == null || (Array.isArray(stored) && stored.length === 0)) {
      return response.status(200).setHeader('Cache-Control','private, no-store').json({ profiles:[] });
    }
    const profiles = Array.isArray(stored) ? stored.map((profile, index) =>
      profileForAssignment({ profile_number:index + 1 }, account)) : null;
    if (profiles?.length !== 4 || profiles.some(profile => !/^\d{4}$/.test(profile?.pin || '')))
      return response.status(503).json({ message:'ملفات الحساب تحتاج ترحيل التشفير.' });
    return response.status(200).setHeader('Cache-Control','private, no-store').json({ mailbox_alias:account.mailbox_alias, profiles });
  }
  if (request.query?._route === 'sync-salla') return handleSallaProductSync(request, response);
  if (request.query?._route === 'sync-salla-orders') {
    if (request.method !== 'POST') return response.status(405).json({ message:'الطريقة غير مسموحة.' });
    const page = Number(request.body?.page || 1);
    if (!Number.isSafeInteger(page) || page < 1 || page > 100) return response.status(400).json({ message:'صفحة غير صالحة.' });
    const orderNumber = request.body?.orderNumber ? String(request.body.orderNumber).trim().replace(/^#/, '') : null;
    if (orderNumber && !/^\d{1,30}$/.test(orderNumber)) return response.status(400).json({ message:'رقم الطلب غير صالح.' });
    try {
      const accessToken = await getSallaAccessToken();
      const merchant = await db('salla_oauth_credentials?select=merchant_id&singleton=eq.true&limit=1');
      const [record] = merchant.ok ? await merchant.json() : [];
      if (!accessToken || !record?.merchant_id) return response.status(409).json({ message:'اتصال سلة غير مكتمل.' });
      let orderId = null;
      if (orderNumber) {
        const local = await db('orders?' + new URLSearchParams({select:'salla_order_id',or:`(order_number.eq.${orderNumber},order_number.eq.#${orderNumber},reference_id.eq.${orderNumber},salla_reference_id.eq.${orderNumber},salla_order_id.eq.${orderNumber})`,limit:'1'}));
        if (!local.ok) return response.status(502).json({ message:'تعذر تحديد طلب سلة.' });
        const [savedOrder] = await local.json();
        if (!savedOrder?.salla_order_id) {
          return response.status(200).json(await syncLateSallaOrders({
            accessToken, merchantId:record.merchant_id, reference:orderNumber,
          }));
        }
        orderId = String(savedOrder.salla_order_id);
      }
      return response.status(200).json(await syncLateSallaOrders({ accessToken, merchantId:record.merchant_id, page, orderId }));
    } catch(error) { console.error('Salla order reconciliation failed',String(error.message||error)); return response.status(502).json({ message:'تعذرت مزامنة طلبات سلة الآن.' }); }
  }
  if (request.query?._route === 'device-history' && request.method === 'GET') {
    const orderId = String(request.query?.orderId || '');
    if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(orderId)) return response.status(400).json({ message: 'معرّف الطلب غير صالح.' });
    const filter = 'order_id=eq.' + orderId;
    const [events, denied, adminResets] = await Promise.all([
      db('device_access_events?select=device_name,occurred_at,decision&' + filter + '&decision=neq.trusted_strict_browser&order=occurred_at.desc&limit=20'),
      db('device_access_events?select=id&' + filter + '&decision=like.blocked_*&limit=1', { headers: { Prefer: 'count=exact' } }),
      db('audit_logs?select=created_at&entity_type=eq.order&entity_id=eq.' + orderId + '&action=eq.strict_browser_device_reset&order=created_at.desc&limit=20'),
    ]);
    if (!events.ok || !denied.ok || !adminResets.ok) return response.status(502).json({ message: 'تعذر تحميل سجل الأجهزة.' });
    const rows = (await events.json()).concat((await adminResets.json()).map(row => ({
      occurred_at: row.created_at, decision: 'admin_device_reset',
    })));
    rows.sort((a, b) => Date.parse(b.occurred_at) - Date.parse(a.occurred_at));
    return response.status(200).json({ events: rows.slice(0, 20), denied: Number(denied.headers.get('content-range')?.split('/')[1]) || 0 });
  }
  if (request.query?._route === 'reset-device') {
    if (request.method !== 'POST') return response.status(405).json({ message: 'الطريقة غير مسموحة.' });
    const orderId = /^[0-9a-f-]{36}$/i.test(String(request.query?.orderId || '')) ? String(request.query.orderId) : null;
    if (!orderId) return response.status(400).json({ message: 'معرّف الطلب غير صالح.' });
    const reset = await db('rpc/admin_reset_order_device', { method: 'POST', body: JSON.stringify({ p_order_id: orderId, p_restore_free_reset: request.body?.restoreFreeReset !== false }) });
    if (!reset.ok) return response.status(502).json({ message: 'تعذر تصفير الجهاز.' });
    const [result] = await reset.json();
    if (result?.success) await db(`orders?id=eq.${encodeURIComponent(orderId)}`, { method:'PATCH', body:JSON.stringify({ cooldown_until:null, updated_at:new Date().toISOString() }) }).catch(()=>null);
    return result?.success ? response.status(200).json({ ok: true, freeResetsRemaining: result.free_resets_remaining }) : response.status(404).json({ message: 'الطلب غير موجود.' });
  }
  if (request.method === 'GET') {
    // Take the baseline before the dashboard queries, so a write during load
    // is caught even if the browser hasn't joined the channel yet.
    const watch=request.headers?.['x-admin-live']==='1' ? await adminWatch('baseline').catch(()=>null) : undefined;
    const [capacity, rotations, mappings, settings, mailLogs, stores, orders, accounts, mailSecurityEvents, reviews, compensations, deviceEvents, reauthSessions, referralCoupons, adminNotifications, directImap, reviewActivity, parentPending] = await Promise.all([
      db('admin_capacity_radar?select=*'), db('admin_password_rotation_queue?select=*'),
      db('salla_product_mappings?select=*&order=created_at.desc'), db('system_settings?select=*&singleton=eq.true'),
      db('mail_delivery_logs?select=recipient_address,category,received_at,email_accounts(mailbox_alias)&order=received_at.desc&limit=5'),
      db('stores?select=id&order=created_at.asc&limit=1'),
      dashboardList('orders?archived_at=is.null&select=id,order_number,product_name,service_type,customer_phone,customer_email,reminder_email,reminder_subscribed_at,payment_status,status,created_at,starts_at,expires_at,auto_provisioned_at,provisioning_source,store_id,requested_account_mode,has_warranty,warranty_days,warranty_expires_at,acknowledgment_text,acknowledged_at,tracking_token,renewal_url,renewal_discount_code,renewal_reminder_3d_sent_at,renewal_reminder_1d_sent_at,renewal_reminder_manual_sent_at,security_strikes,cooldown_until,locked_device_name,locked_browser_family,locked_os_name,bound_stream_device_type,bound_stream_device_name,crunchyroll_device_permanently_locked,crunchyroll_locked_device_type,crunchyroll_locked_device_label,crunchyroll_locked_device_meta,crunchyroll_tv_reset_count,registered_city_name,registered_country_code,free_resets_remaining,customer_device_resets_used,customers(name),account_assignments(released_at,email_accounts(id,mailbox_alias,account_mode,integrity_status,integrity_alerted_at))&order=created_at.desc,id.desc'),
      dashboardList('email_accounts?select=id,store_id,created_at,mailbox_alias,service_type,account_mode,credential_scope,max_slots,is_active,archived_at,archive_reason,password_updated_at,last_rotated_at,needs_rotation,last_provisioned_at,customer_updated_password_at,integrity_status,integrity_alerted_at,operational_status,subscription_expires_at,health_checked_at,health_failure_reason,imap_fail_count,totp_secret,account_assignments(id,email_account_id,assigned_at,released_at,reassigned_at,status,customer_expires_at,profile_number,orders(id,requested_account_mode,archived_at,salla_status,payment_status,primary_login_used,reset_login_used,vault_frozen,proof_verdict,'+(admin.email===primaryAdminEmail()?'otp_last_delivery_at,login_grant_until,login_grant_used_at,':'')+seatFields+',order_number,product_name,service_type,expires_at,status,locked_device_name,locked_browser_family,locked_os_name,bound_stream_device_type,bound_stream_device_name,bound_stream_last_seen_at))&order=created_at.desc,id.asc' + accessFilters('account_assignments.orders.') + (uuid(request.query?.focusAccount) ? '&id=eq.' + encodeURIComponent(request.query.focusAccount) : '')),
      db('mail_security_events?select=id,event_type,received_at,suspected_order_id,attribution_basis,email_accounts(mailbox_alias)&order=received_at.desc&limit=100'),
      loadOrderReviews(),
      dashboardList('compensation_requests?select=id,order_id,reason,customer_note,status,review_mode,strikes_at_request,cumulative_strikes,cumulative_orders,cumulative_compensations,reputation_badge,old_email_account_id,replacement_email_account_id,evidence_image_url,evidence_image_hash,device_mismatch_blocked,customer_email,decision_reason,order_blocked_at,reviewed_at,created_at,ticket_category,proof_image_mime,raw_device_name,raw_os_version,normalized_device_label,normalized_os_version,whatsapp_phone,reset_status,reset_activated_at,reset_approved_expires_at&order=created_at.desc,id.desc'),
      db('device_access_events?select=order_id,physical_core_hash&order=occurred_at.desc&limit=5000'),
      db(`service_reauth_sessions?select=email_account_id,started_at,expires_at,closed_at&started_at=gte.${encodeURIComponent(new Date(Date.now() - 86400000).toISOString())}&limit=5000`),
      db('referral_coupons?select=id,referrer_order_id,milestone,code,salla_coupon_id,status,expiry_date,issued_at,used_at,failure_reason,created_at,orders(order_number,customer_email)&order=created_at.desc&limit=500'),
      db('admin_notifications?select=id,category,severity,title,message,source,entity_type,entity_id,action_tab,action_ref_id,is_read,read_at,created_at,updated_at&order=created_at.desc&limit=30'),
      dashboardList('email_accounts?select=id,imap_last_checked_at&imap_app_password_enc=not.is.null&order=id.asc' +
        (uuid(request.query?.focusAccount) ? '&id=eq.' + encodeURIComponent(request.query.focusAccount) : ''))
        .catch(() => ({ ok:false, items:[] })),
      db('admin_notifications?select=id,source,title,message,severity,updated_at&source=in.(salla_review,salla_review_status,salla_review_hook)&order=updated_at.desc&limit=31').catch(()=>null),
      needsInventoryBackfill(),
    ]);
    if (!capacity.ok || !rotations.ok || !mappings.ok || !settings.ok || !mailLogs.ok || !stores.ok || !orders.ok || !accounts.ok || !mailSecurityEvents.ok || !deviceEvents.ok) return response.status(502).json({ message: 'تعذر تحميل بيانات التشغيل.' });
    const archive=await dashboardList('orders?select=id,order_number,product_name,service_type,customers(name),archived_at,archive_reason,archive_note,purge_at,expires_at,pre_archive_status&archived_at=not.is.null&order=purge_at.asc,id.asc');
    if(!archive.ok)return response.status(502).json({message:'تعذر تحميل أرشيف الطلبات.'});
    const hidden=new Set(archive.items.map(row=>row.id));
    const orderRows=orders.items,deviceRows=await deviceEvents.json();
    const compensationRows=compensations.ok?compensations.items.filter(row=>!hidden.has(row.order_id)):[];
    const streamingIds=new Set(orderRows.filter(row=>row.service_type==='crunchyroll').map(row=>row.id));
    for(const item of compensationRows){
      // Legacy warranty reports without an assignment must never replace the customer's account.
      if(item.ticket_category==='compensation'&&item.reason==='signed_out'&&streamingIds.has(item.order_id)&&item.status==='submitted')
        item.legacy_logout=true;
    }
    const seatTickets=new Map(compensationRows.filter(row=>row.ticket_category==='otp_device_reset').map(row=>[row.order_id,row]));
    const reviewRows=reviews.ok?(await reviews.json()).filter(row=>!hidden.has(row.order_id)):[];
    const reauthRows = reauthSessions.ok ? await reauthSessions.json() : [];
    const reauthCounts = reauthRows.reduce((counts, item) => {
      if (item.email_account_id) counts[item.email_account_id] = (counts[item.email_account_id] || 0) + 1;
      return counts;
    }, {});
    const activeReauthCounts = reauthRows.reduce((counts, item) => {
      if (item.email_account_id && !item.closed_at && Date.parse(item.expires_at) > Date.now())
        counts[item.email_account_id] = (counts[item.email_account_id] || 0) + 1;
      return counts;
    }, {});
    const directChecks = new Map(directImap.items.map(row => [row.id, row.imap_last_checked_at]));
    const accountRows = accounts.items.map(({ totp_secret, encrypted_connection, imap_app_password_enc, ...account }) => {
      const attempts = reauthCounts[account.id] || 0;
      const quarantined = !account.is_active || Boolean(account.archived_at) || account.operational_status === 'quarantined' || (account.integrity_status && account.integrity_status !== 'healthy');
      return {
        ...inventoryParentTerm(account,parentPending),
        totp_configured: Boolean(totp_secret),
        imap_configured: directImap.ok && directChecks.has(account.id),
        imap_status_read_failed: !directImap.ok,
        imap_last_checked_at: directChecks.get(account.id) ?? null,
        active_assignments_count: Array.isArray(account.account_assignments) ? account.account_assignments.filter(a => !a.released_at && !a.reassigned_at && a.orders && !a.orders.archived_at && a.orders.status!=='cancelled' && !['cancelled','refunded'].includes(a.orders.payment_status) && !['cancelled','canceled','refunded','ملغى','مسترد'].includes(String(a.orders.salla_status||'').toLowerCase())).length : 0,
        reauth_attempts_24h: attempts,
        active_reauth_sessions: activeReauthCounts[account.id] || 0,
        health_status: quarantined ? 'quarantined' : attempts > 3 ? 'watch' : 'excellent',
        health_label: quarantined ? 'محجور' : attempts > 3 ? 'تحت المراقبة' : 'ممتاز 100%',
        health_score: quarantined ? 0 : attempts > 3 ? 65 : 100,
      };
    });
    const reputations = buildCustomerReputations(orderRows, compensationRows, deviceRows);
    const orderHistory = await loadDossierHistory(db, orderRows.map(order => order.id), false).catch(() => null);
    for (const account of accountRows) {
      for (const assignment of account.account_assignments || []) {
        const order = assignment.orders;
        if (!order) continue;
        if(account.service_type==='crunchyroll'&&['shared','private'].includes(account.account_mode)){
          const owner=admin.email===primaryAdminEmail();
          const ticket=seatTickets.get(order.id);
          assignment.support=compensations.ok?supportSummary(assignment,order,ticket):null;
          if(!assignment.support&&owner&&!assignment.released_at&&!assignment.reassigned_at){
            assignment.support={owner:true,state:compensations.ok?'unavailable':'read_error'};
          }
          if(assignment.support){
            assignment.support.owner=admin.email===primaryAdminEmail();
            if(assignment.support.owner){
              if(assignment.support.state==='none'&&Date.parse(order.login_grant_until)>Date.now()){
                assignment.support.state='opened';
                assignment.support.until=order.login_grant_until;
              }
              if(ticket){
                ticket.seat_state=assignment.support.state;
                ticket.can_approve=assignment.support.state==='pending'&&assignment.support.eligible&&!!ticket.proof_image_mime;
              }
            }else{
              assignment.support={link:assignment.support.link,ticketId:ticket?.id||null,owner:false,state:ticket?'submitted':'none'};
            }
          }
        }
        assignment.activity = seatActivity(assignment, order, orderHistory?.get(order.id));
        delete order.login_grant_until;
        delete order.login_grant_used_at;
        delete order.otp_last_delivery_at;
        delete order.seat_receipt;
        delete order.portal_access;
        delete order.otp_confirmed_at;
      }
    }
    const loyaltyBalances = await loyaltyRpc(db, 'admin_balances', { p_orders: orderRows.map(order => order.id) }).catch(() => ({}));
    const enrichedOrders = orderRows.map(order => ({
      ...order,
      loyalty_balance: loyaltyBalances[order.id] ?? null,
      customer_reputation: reputations[order.id],
      violation_count: dossierTimeline(order, orderHistory?.get(order.id)).violationCount,
    }));
    const enrichedCompensations = compensationRows.map(item => ({
      ...item, customer_reputation: reputations[item.order_id],
      ...((item.ticket_category==='otp_device_reset'||item.legacy_logout)&&{can_review:admin.email===primaryAdminEmail()}),
    }));
    const [inboundResult, confirmations] = await Promise.all([
      db('inbound_verification_messages?select=id,target_account_email,source_gmail,sender_domain,service_type,message_type,encrypted_payload,auto_confirm_status,auto_confirm_http_status,received_at,confirmed_at&order=received_at.desc&limit=200'),
      dashboardList(gmailConfirmationFields),
    ]);
    const inboundVerificationMessages = inboundResult.ok ? (await inboundResult.json()).map(row => ({ ...row, encrypted_payload: undefined, ...revealInboundPayload(row) })) : [];
    const sallaConnection = await sallaConnectionStatus().catch(() => ({ connected:false, source:'unavailable' }));
    const lastSallaWebhookResponse = await db('webhook_receipts?select=received_at&source=eq.salla&order=received_at.desc&limit=1').catch(() => null);
    const lastSallaWebhook = lastSallaWebhookResponse?.ok ? (await lastSallaWebhookResponse.json())[0]?.received_at || null : null;
    const migrationStatusResponse = await db('rpc/launch_schema_status', {method:'POST',body:'{}'}).catch(() => null);
    const migrationStatus = migrationStatusResponse?.ok ? await migrationStatusResponse.json() : {ready:false};
    const couponRows=referralCoupons.ok?await referralCoupons.json():[],notificationRows=adminNotifications.ok?await adminNotifications.json():[],deliveredOrders=orderRows.filter(order=>['delivered','active'].includes(order.status)),activeOrders=deliveredOrders.filter(order=>!order.expires_at||new Date(order.expires_at)>new Date()),claimedOrders=new Set(compensationRows.map(item=>item.order_id)),now=Date.now();
    const kpis={instant_delivery_percent:deliveredOrders.length?Math.round(deliveredOrders.filter(order=>order.auto_provisioned_at).length/deliveredOrders.length*100):0,zero_claim_rate_percent:activeOrders.length?Math.round(activeOrders.filter(order=>!claimedOrders.has(order.id)).length/activeOrders.length*100):100,accounts_expiring_72h:accountRows.filter(account=>account.subscription_expires_at&&new Date(account.subscription_expires_at)>new Date()&&new Date(account.subscription_expires_at).getTime()-now<=72*3600000).length,referral_coupons_issued:couponRows.filter(item=>['active','used'].includes(item.status)).length};
    return response.status(200).json({ watch, capacity: await capacity.json(), rotations: await rotations.json(), mappings: await mappings.json(), settings: (await settings.json())[0] || {}, mailLogs: await mailLogs.json(), storeId: (await stores.json())[0]?.id || null, orders: enrichedOrders, archivedOrders:archive.items, accounts: accountRows, mailSecurityEvents: await mailSecurityEvents.json(), inboundVerificationMessages, inboundVerificationConfirmations:publicConfirmations(confirmations), sallaConnection, lastSallaWebhook, migrationStatus, reviews: reviewRows, sallaReviewActivity:reviewActivity?.ok ? await reviewActivity.json() : [], compensations: enrichedCompensations, referralCoupons:couponRows, notifications:notificationRows, unreadNotifications:notificationRows.filter(item=>!item.read_at).length, kpis });
  }
  if (request.method === 'POST') {
    if (['connect_imap','check_imap_encryption','verify_imap_credentials','disconnect_imap','test_imap_connection'].includes(request.body?.action)) {
      const actionName = request.body.action;
      const connecting = actionName === 'connect_imap';
      const verifying = actionName === 'verify_imap_credentials';
      const disconnecting = actionName === 'disconnect_imap';
      const testingConn = actionName === 'test_imap_connection';
      const allowed = await takePublicRateLimit({
        db, request, subject:admin.email, scope:connecting ? 'admin_imap_connect' : verifying ? 'admin_imap_verify' : disconnecting ? 'admin_imap_disconnect' : testingConn ? 'admin_imap_test_conn' : 'admin_imap_check',
        limit:connecting ? 5 : (verifying || disconnecting || testingConn) ? 10 : 20, windowSeconds:60,
      });
      if (allowed !== true) {
        response.setHeader('Retry-After', '60');
        return response.status(allowed === false ? 429 : 503).json({ message:'تعذّر تنفيذ الطلب الآن. أعد المحاولة بعد دقيقة.' });
      }
    }
    if (request.body?.action === 'connect_imap') {
      const value = request.body.appPassword;
      if (typeof value !== 'string' || !/^[a-zA-Z0-9]{16}$/.test(value.replace(/\s+/g, ''))) {
        return response.status(400).json({ code:'INVALID_IMAP_INPUT', message:'بيانات الربط غير صالحة.' });
      }
    }
    if (request.body?.action === 'verify_imap_credentials') {
      const emailVal = request.body.email;
      const passVal = request.body.appPassword;
      if (typeof emailVal !== 'string' || !/^[^\s@]+@(gmail|googlemail)\.com$/i.test(emailVal.trim()) ||
          typeof passVal !== 'string' || !/^[a-zA-Z0-9]{16}$/.test(passVal.replace(/\s+/g, ''))) {
        return response.status(400).json({ ok:false, verified:false, code:'invalid_format', message:'البريد الإلكتروني أو كلمة مرور التطبيق غير صالحة.' });
      }
    }
    const invalidField=validateActionBody(request.body,adminActionSchemas);
    if (invalidField) return response.status(400).json({ code:'INVALID_ACTION_BODY', message:privateAction ? 'بيانات الطلب غير صالحة.' : 'حقل غير معروف أو بنية غير صالحة: '+invalidField });
    const { action, emailAccountId, orderId, mapping, settings, bulk, manualOrder, newPassword, totpSecret } = request.body || {};
    let result;
    if (action === 'check_imap_encryption') {
      response.setHeader('Cache-Control', 'private, no-store');
      const { accountId } = request.body;
      if (typeof accountId !== 'string' || !uuid(accountId)) return response.status(400).json({ message:'معرّف الحساب غير صالح.' });
      try {
        const result = await db('email_accounts?select=imap_app_password_enc&id=eq.' + encodeURIComponent(accountId) + '&limit=1', { method:'GET', cache:'no-store' });
        if (result.ok) {
          const rows = await result.json();
          if (Array.isArray(rows) && !rows.length) return response.status(404).json({ message:'الحساب غير موجود.' });
          if (Array.isArray(rows) && rows.length === 1 && Object.hasOwn(rows[0], 'imap_app_password_enc')) {
            const status = checkImapEncryption(rows[0].imap_app_password_enc);
            if (status === 'unavailable') return response.status(503).json({ message:'تعذّر التحقق من التشفير.' });
            return response.status(200).json({ status, checked_at:new Date().toISOString() });
          }
        }
      } catch { /* Do not forward database or cryptographic error details. */ }
      return response.status(502).json({ message:'تعذّر قراءة حالة التشفير.' });
    }
    if (action === 'test_imap_connection') {
      response.setHeader('Cache-Control', 'private, no-store');
      const { accountId } = request.body || {};
      if (typeof accountId !== 'string' || !uuid(accountId)) return response.status(400).json({ ok:false, verified:false, code:'invalid_account', message:'معرّف الحساب غير صالح.' });
      const encKey = process.env.IMAP_ENCRYPTION_KEY;
      try { encryptionKey(encKey).fill(0); }
      catch { return response.status(503).json({ ok:false, verified:false, code:'missing_key', message:'مفتاح التشفير غير مهيّأ على الخادم.' }); }
      try {
        const lookup = await db('email_accounts?select=mailbox_alias,service_type,is_active,archived_at,imap_app_password_enc&id=eq.' + encodeURIComponent(accountId) + '&limit=1', { method:'GET', cache:'no-store' });
        if (lookup.ok) {
          const rows = await lookup.json();
          if (Array.isArray(rows) && !rows.length) return response.status(404).json({ ok:false, verified:false, code:'not_found', message:'الحساب غير موجود.' });
          if (Array.isArray(rows) && rows.length === 1) {
            const row = rows[0];
            if (!row.imap_app_password_enc) {
              return response.status(200).json({ ok:true, verified:false, code:'disabled', checked_at:new Date().toISOString() });
            }
            if (!row.is_active || row.archived_at || row.service_type !== 'crunchyroll' || !isGmailAddress(String(row.mailbox_alias || '').trim())) {
              return response.status(200).json({ ok:true, verified:false, code:'invalid_format', checked_at:new Date().toISOString() });
            }
            if (checkImapEncryption(row.imap_app_password_enc) !== 'valid') {
              return response.status(200).json({ ok:true, verified:false, code:'decrypt_failed', checked_at:new Date().toISOString() });
            }
            const plainPass = decryptImapSecret(row.imap_app_password_enc, encKey);
            if (!plainPass) {
              return response.status(200).json({ ok:true, verified:false, code:'decrypt_failed', checked_at:new Date().toISOString() });
            }
            const check = await verifyImapCredentials(row.mailbox_alias, plainPass);
            return response.status(200).json({ ok:true, verified:Boolean(check.verified), code:check.code, checked_at:check.checkedAt });
          }
        }
      } catch { /* Never echo database, crypto, or IMAP errors. */ }
      return response.status(502).json({ ok:false, verified:false, code:'connection_failed', message:'تعذّر فحص الاتصال الفعلي حالياً.' });
    }
    if (action === 'verify_imap_credentials') {
      response.setHeader('Cache-Control', 'private, no-store');
      const { email, appPassword } = request.body || {};
      const normalizedEmail = typeof email === 'string' ? email.trim().toLowerCase() : '';
      const cleanPass = typeof appPassword === 'string' ? appPassword.replace(/\s+/g, '') : '';
      if (!/^[^\s@]+@(gmail|googlemail)\.com$/.test(normalizedEmail) || !/^[a-zA-Z0-9]{16}$/.test(cleanPass)) {
        return response.status(400).json({ ok:false, verified:false, code:'invalid_format', message:'صيغة البريد أو كلمة مرور التطبيق غير صالحة.' });
      }
      const encKey = process.env.IMAP_ENCRYPTION_KEY;
      try { encryptionKey(encKey).fill(0); }
      catch { return response.status(503).json({ ok:false, verified:false, code:'missing_key', message:'مفتاح التشفير غير مهيّأ على الخادم.' }); }
      try {
        const check = await verifyImapCredentials(normalizedEmail, cleanPass);
        return response.status(200).json({ ok:true, verified:Boolean(check.verified), code:check.code, checked_at:check.checkedAt });
      } catch {
        return response.status(502).json({ ok:false, verified:false, code:'connection_failed', message:'تعذّر فحص الاتصال حالياً.' });
      }
    }
    if (action === 'connect_imap') {
      const { accountId, appPassword } = request.body || {};
      response.setHeader('Cache-Control', 'private, no-store');
      if (typeof accountId !== 'string' || !uuid(accountId)) return response.status(400).json({ message:'معرّف الحساب غير صالح.' });
      const encKey = process.env.IMAP_ENCRYPTION_KEY;
      try { encryptionKey(encKey).fill(0); }
      catch { return response.status(503).json({ message:'خدمة الربط غير متاحة حالياً.' }); }
      try {
        const lookup = await db('email_accounts?select=id,mailbox_alias,service_type,is_active,archived_at,operational_status,integrity_status,health_failure_reason,imap_circuit_opened_at&id=eq.' + encodeURIComponent(accountId) + '&limit=1', { method:'GET', cache:'no-store' });
        if (!lookup.ok) return response.status(502).json({ message:'تعذّر قراءة بيانات الحساب للتحقق.' });
        const found = await lookup.json();
        if (Array.isArray(found) && !found.length) return response.status(404).json({ message:'الحساب غير موجود.' });
        const row = Array.isArray(found) && found.length === 1 ? found[0] : null;
        if (row && (!row.is_active || row.archived_at || row.service_type !== 'crunchyroll')) {
          return response.status(400).json({ code:'INVALID_IMAP_ACCOUNT', message:'يمكن ربط IMAP فقط لحسابات Crunchyroll النشطة.' });
        }
        const alias = row && typeof row.mailbox_alias === 'string' ? row.mailbox_alias.trim().toLowerCase() : '';
        if (!alias || !isGmailAddress(alias)) return response.status(400).json({ code:'INVALID_IMAP_ACCOUNT', message:'الحساب لا يحتوي على بريد Gmail صالح للربط.' });
        const verifyResult = await verifyImapCredentials(alias, appPassword);
        if (!verifyResult.verified) {
          if (verifyResult.code === 'auth_failed') {
            return response.status(400).json({ code:'IMAP_AUTH_FAILED', message:'فشل التحقق: كلمة مرور التطبيق لا تطابق بريد هذا الحساب أو أن IMAP غير مفعّل.' });
          }
          if (verifyResult.code === 'invalid_format') {
            return response.status(400).json({ code:'INVALID_IMAP_INPUT', message:'بريد الحساب أو كلمة مرور التطبيق غير صالحة.' });
          }
          if (verifyResult.code === 'timeout') {
            return response.status(504).json({ code:'IMAP_TIMEOUT', message:'انتهت مهلة الاتصال بخادم Google IMAP. أعد المحاولة.' });
          }
          return response.status(502).json({ code:'IMAP_CONNECT_FAILED', message:'تعذّر التحقق من الاتصال بخادم Google IMAP حالياً.' });
        }
        const encrypted = encryptImapSecret(appPassword, encKey);
        const recovery=verifiedImapRecovery(row);
        const saved = await db('email_accounts?select=id&id=eq.' + encodeURIComponent(accountId) + recovery.filter, {
          method:'PATCH', headers:{ Prefer:'return=representation' },
          // A successful login validates the connection, not the last mailbox sync.
          body:JSON.stringify({ imap_app_password_enc:encrypted, imap_last_checked_at:null,
            health_checked_at:new Date().toISOString(), imap_fail_count:0,
            last_imap_error:null, imap_circuit_opened_at:null, ...recovery.patch }),
        });
        if (saved.ok) {
          const rows = await saved.json();
          if (Array.isArray(rows) && !rows.length) return response.status(409).json({ message:'تغيّرت حالة الحساب. أعد التحقق من الربط.' });
          if (Array.isArray(rows) && rows.length === 1 && rows[0].id === accountId.toLowerCase()) {
            return response.status(200).json({ imap_configured:true, imap_last_checked_at:null, imap_status_read_failed:false });
          }
        }
      } catch { /* Never echo database or crypto errors. */ }
      return response.status(502).json({ message:'تعذر حفظ ربط IMAP. حدّث الصفحة للتحقق.' });
    }
    if (action === 'disconnect_imap') {
      const { accountId } = request.body;
      response.setHeader('Cache-Control', 'private, no-store');
      if (typeof accountId !== 'string' || !uuid(accountId)) return response.status(400).json({ message:'معرّف الحساب غير صالح.' });
      try {
        const saved = await db('email_accounts?select=id&id=eq.' + encodeURIComponent(accountId), {
          method:'PATCH', headers:{ Prefer:'return=representation' },
          body:JSON.stringify({ imap_app_password_enc:null, imap_last_checked_at:null }),
        });
        if (saved.ok) {
          const rows = await saved.json();
          if (Array.isArray(rows) && !rows.length) return response.status(404).json({ message:'الحساب غير موجود.' });
          if (Array.isArray(rows) && rows.length === 1 && rows[0].id === accountId.toLowerCase()) {
            return response.status(200).json({ imap_configured:false, imap_last_checked_at:null, imap_status_read_failed:false });
          }
        }
      } catch { /* Never echo database errors. */ }
      return response.status(502).json({ message:'تعذر تأكيد إلغاء الربط. حدّث الصفحة للتحقق.' });
    }
    if (action === 'record_existing_gmail_confirmation') {
      if (!uuid(emailAccountId) || request.body?.confirmedManually !== true)
        return response.status(400).json({ message:'أكّد إتمام التوجيه في Gmail وحدّد الحساب المحفوظ.' });
      const found = await db('email_accounts?' + new URLSearchParams({select:'mailbox_alias',id:'eq.'+emailAccountId,archived_at:'is.null',limit:'1'}));
      if (!found.ok) return response.status(502).json({ message:'تعذر تحميل حساب المخزون.' });
      const [account] = await found.json();
      const email = String(account?.mailbox_alias || '').trim().toLowerCase();
      if (!isGmailAddress(email)) return response.status(404).json({ message:'حساب Gmail غير متاح في المخزون.' });
      const saved = await db('gmail_forwarding_confirmations?on_conflict=email', {
        method:'POST', headers:{Prefer:'resolution=ignore-duplicates,return=minimal'}, body:JSON.stringify({email,confirmed_by:admin.email}),
      });
      return saved.ok ? response.status(200).json({ ok:true }) : response.status(503).json({ message:'تعذر حفظ التأكيد الدائم.' });
    }
    if (action === 'save_crunchyroll_profiles') {
      const pins = request.body?.pins;
      if (!uuid(emailAccountId) || !Array.isArray(pins) || pins.length !== 4 ||
          pins.some(pin => typeof pin !== 'string' || !/^\d{4}$/.test(pin)) || new Set(pins).size !== 4)
        return response.status(400).json({ message:'أدخل أربعة أرقام PIN مختلفة، كل رقم من أربع خانات.' });
      const found = await db(`email_accounts?select=id&id=eq.${encodeURIComponent(emailAccountId)}&service_type=eq.crunchyroll&limit=1`);
      if (!found.ok) return response.status(503).json({ message:'تعذر التحقق من الحساب.' });
      if (!(await found.json()).length) return response.status(404).json({ message:'الحساب غير موجود.' });
      let profiles;
      try { profiles = pins.map((pin, index) => ({ name:crunchyrollProfileName(index + 1), pin:encryptPassword(pin) })); }
      catch { return response.status(503).json({ message:'تشفير الملفات غير متاح.' }); }
      const saved = await db(`email_accounts?id=eq.${encodeURIComponent(emailAccountId)}`, {
        method:'PATCH', headers:{Prefer:'return=minimal'}, body:JSON.stringify({ crunchyroll_profiles:profiles }),
      });
      return saved.ok ? response.status(200).json({ ok:true }) : response.status(503).json({ message:'تعذر حفظ أرقام الملفات.' });
    }
    if (action === 'unban_admin_login' || action === 'mark_admin_security_alerts_read') {
      try {
        if (action === 'mark_admin_security_alerts_read') {
          await adminSecurityRpc('read_admin_security_alerts', {});
          return response.status(200).json({ ok: true });
        }
        const banId = String(request.body?.banId || '');
        if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(banId)) {
          return response.status(400).json({ message: 'معرّف الحظر غير صالح.' });
        }
        const lifted = await adminSecurityRpc('unban_admin_login', { p_ban_id: banId, p_actor: admin.email });
        return lifted ? response.status(200).json({ ok: true }) : response.status(404).json({ message: 'الحظر غير موجود أو رُفع مسبقًا.' });
      } catch {
        return adminSecurityUnavailable(response);
      }
    }
    if (action === 'mark_notifications_read') {
      try { await adminSecurityRpc('read_admin_security_alerts', {}); }
      catch { return adminSecurityUnavailable(response); }
      result = await db('admin_notifications?read_at=is.null&source=neq.admin_security', { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify({ read_at: new Date().toISOString(), updated_at: new Date().toISOString() }) });
      return result.ok ? response.status(200).json({ ok: true }) : response.status(502).json({ message: 'تعذر تحديث حالة التنبيهات.' });
    } else if (action === 'unlock_security_cooldown') {
      if (!/^[0-9a-f-]{36}$/i.test(String(orderId || ''))) return response.status(400).json({ message:'معرّف الطلب غير صالح.' });
      const unlocked = await db('rpc/admin_unlock_order_cooldown', { method:'POST', body:JSON.stringify({ p_order_id:orderId }) });
      const unlockedPayload = unlocked.ok ? await unlocked.json() : false;
      if (!unlocked.ok || unlockedPayload !== true) return response.status(502).json({ message:'تعذر فك التجميد الأمني.' });
      return response.status(200).json({ ok:true });
    } else if (action === 'reset_phone_verification_lock') {
      if (!/^[0-9a-f-]{36}$/i.test(String(orderId || ''))) return response.status(400).json({ message:'معرّف الطلب غير صالح.' });
      const found = await db(`orders?select=id,order_number,customer_phone&id=eq.${encodeURIComponent(orderId)}&limit=1`);
      const [order] = found.ok ? await found.json() : [];
      if (!order) return response.status(404).json({ message:'لم يتم العثور على الطلب.' });
      const digits = String(order.customer_phone || '').replace(/[^0-9٠-٩۰-۹]/g,'').replace(/[٠-٩۰-۹]/g, digit => String(digit.charCodeAt(0) % 16));
      if (digits.length < 4) return response.status(409).json({ message:'لا يوجد رقم جوال صالح مسجل لهذا الطلب.' });
      const cleared = await db(`order_phone_verification_locks?order_id=eq.${encodeURIComponent(order.id)}`, { method:'DELETE', headers:{ Prefer:'return=minimal' } });
      if (!cleared.ok) return response.status(502).json({ message:'تعذر إعادة ضبط قفل التحقق.' });
      const updatedAt = new Date().toISOString();
      await db('admin_notifications?on_conflict=dedupe_key', { method:'POST', headers:{ Prefer:'resolution=merge-duplicates,return=minimal' }, body:JSON.stringify({
        dedupe_key:`phone-last4-admin-reset:${order.id}:${updatedAt.slice(0,16)}`, category:'security', severity:'info',
        title:'أُعيد ضبط قفل تحقق الجوال', message:`الطلب #${String(order.order_number || '').replace(/^#/,'')}`,
        source:'phone-verification-admin', entity_type:'order', entity_id:order.id, action_tab:'orders', action_ref_id:order.id,
        is_read:true, read_at:updatedAt, updated_at:updatedAt,
      }) }).catch(() => null);
      return response.status(200).json({ ok:true, phoneLast4:digits.slice(-4) });
    } else if (action === 'test_system_health') {
      const checkedAt = new Date().toISOString();
      const databaseCheck = await db('stores?select=id&limit=1').then(result=>({ ok:result.ok, detail:result.ok?'متصل':'تعذر الاتصال' })).catch(()=>({ ok:false, detail:'تعذر الاتصال' }));
      const sallaToken = await getSallaAccessToken().catch(()=>null);
      const sallaCheck = !sallaToken ? { ok:false, configured:false, detail:'لم يكتمل ربط OAuth' } : await fetch('https://api.salla.dev/admin/v2/orders?per_page=1&page=1',{ headers:{ authorization:`Bearer ${sallaToken}`, accept:'application/json' } }).then(result=>({ ok:result.ok, configured:true, detail:result.ok?'اتصال OAuth صالح':`رفض API (${result.status})` })).catch(()=>({ ok:false, configured:true, detail:'تعذر الاتصال' }));
      const resendCheck = !process.env.RESEND_API_KEY ? { ok:false, configured:false, detail:'مفتاح الإرسال غير مضبوط' } : await fetch('https://api.resend.com/domains',{ headers:{ authorization:`Bearer ${process.env.RESEND_API_KEY}` } }).then(result=>({ ok:result.ok, configured:true, detail:result.ok?'الإرسال متصل':`رفض Resend (${result.status})` })).catch(()=>({ ok:false, configured:true, detail:'تعذر الاتصال بخدمة الإرسال' }));
      const imapResult = await db('email_accounts?select=health_checked_at,imap_fail_count,imap_circuit_opened_at,last_imap_error,operational_status&service_type=eq.crunchyroll&is_active=eq.true&archived_at=is.null&imap_app_password_enc=not.is.null&limit=500');
      const mailboxes = imapResult.ok ? await imapResult.json() : [];
      const ready=mailboxes.filter(a=>a.health_checked_at&&!a.imap_fail_count&&!a.imap_circuit_opened_at&&!a.last_imap_error&&a.operational_status!=='quarantined').length;
      const imapCheck = {ok:ready>0,configured:!imapResult.ok||mailboxes.length>0,detail:imapResult.ok?`جاهز عند الطلب ${ready} من ${mailboxes.length}`:'تعذرت قراءة حالة البريد'};
      const checks = { database:databaseCheck, salla:sallaCheck, mail:{ ok:resendCheck.ok && (imapCheck.ok || !imapCheck.configured), detail:`إرسال: ${resendCheck.detail} — IMAP: ${imapCheck.detail}`, resend:resendCheck, imap:imapCheck }, alerts:{ ok:true, detail:'جرس لوحة الإدارة جاهز' } };
      const allOk = Object.values(checks).every(item=>item.ok);
      await db('admin_notifications?on_conflict=dedupe_key',{ method:'POST', headers:{ Prefer:'resolution=merge-duplicates,return=minimal' }, body:JSON.stringify({ dedupe_key:`health-test:${checkedAt.slice(0,13)}`, severity:allOk?'success':'warning', title:allOk?'فحص الأنظمة ناجح':'فحص الأنظمة يحتاج مراجعة', message:Object.entries(checks).map(([name,item])=>`${name}: ${item.detail}`).join('\n'), source:'manual-health-check', read_at:null, updated_at:checkedAt }) }).catch(()=>null);
      return response.status(200).json({ ok:allOk, checkedAt, checks });
    } else if (action === 'reparse_gmail_forwarding') {
      const messageId = String(request.body?.messageId || '');
      if (!uuid(messageId)) return response.status(400).json({ message:'معرّف رسالة التأكيد غير صالح.' });
      const found = await db(`inbound_verification_messages?select=id,target_account_email,sender_domain,encrypted_payload,message_type&id=eq.${encodeURIComponent(messageId)}&limit=1`);
      const [message] = found.ok ? await found.json() : [];
      if (!message || message.message_type !== 'forwarding_confirmation') return response.status(404).json({ message:'رسالة التأكيد غير موجودة.' });
      const reparsed = reparseStoredInboundVerification(message);
      if (!reparsed.parsed) return response.status(409).json({ message:'لا يوجد نص محفوظ لهذه الرسالة القديمة لإعادة التحليل.' });
      const saved = await db(`inbound_verification_messages?id=eq.${encodeURIComponent(messageId)}`, { method:'PATCH', headers:{Prefer:'return=representation'}, body:JSON.stringify({ encrypted_payload:reparsed.encryptedPayload }) });
      if (!saved.ok) return response.status(502).json({ message:'تعذر حفظ نتيجة إعادة التحليل.' });
      return response.status(200).json({ ok:true, confirmation_link:reparsed.parsed.confirmationLink, confirmationLink:reparsed.parsed.confirmationLink, code:reparsed.parsed.code });
    } else if (action === 'confirm_gmail_forwarding') {
      const messageId = String(request.body?.messageId || '');
      if (!uuid(messageId)) return response.status(400).json({ message:'معرّف رسالة التأكيد غير صالح.' });
      const outcome = await confirmForwarding(db,messageId);
      return response.status(outcome.code).json(outcome.body);
    } else if (action === 'create_manual_order') {
      const clean = {
        orderNumber: String(manualOrder?.order_number || '').trim().slice(0, 80),
        customerName: String(manualOrder?.customer_name || 'عميل واتساب').trim().slice(0, 120),
        customerPhone: String(manualOrder?.customer_phone || '').replace(/[^0-9+]/g, '').slice(0, 20),
        customerEmail: String(manualOrder?.customer_email || '').trim().toLowerCase().slice(0, 254),
        productName: String(manualOrder?.product_name || '').trim().slice(0, 180),
        serviceType: String(manualOrder?.service_type || ''),
        accountMode: manualOrder?.account_mode || 'shared',
        status: manualOrder?.status || 'active',
        note: String(manualOrder?.admin_note || '').trim().slice(0, 1000),
        durationDays: Number(manualOrder?.duration_days ?? 30),
        hasWarranty: manualOrder?.has_warranty !== false,
        warrantyDays: Math.min(Math.max(Number(manualOrder?.warranty_days) || 30, 1), 3660),
      };
      if (!clean.orderNumber || !clean.productName || !['crunchyroll', 'chatgpt', 'general_subscription', 'vault', 'office'].includes(clean.serviceType)) {
        return response.status(400).json({ message: 'أكمل رقم الطلب والمنتج والخدمة.' });
      }
      if (isAccountService(clean.serviceType) && clean.accountMode === 'shared') clean.accountMode = 'private';
      if (!['shared', 'private', 'unassigned'].includes(clean.accountMode) || !['active', 'suspended'].includes(clean.status)
        || !Number.isInteger(clean.durationDays) || clean.durationDays < 1 || clean.durationDays > 3660) {
        return response.status(400).json({ message: 'راجع الحالة ونوع الحساب ومدة الاشتراك.' });
      }
      const start = manualOrder?.starts_at ? new Date(manualOrder.starts_at) : new Date();
      const expires = new Date(start.getTime() + clean.durationDays * 86400000);
      if (!Number.isFinite(expires.getTime()) || expires <= new Date()) return response.status(400).json({ message: 'يجب أن ينتهي الطلب في تاريخ مستقبلي.' });
      if (clean.customerEmail && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(clean.customerEmail)) return response.status(400).json({ message: 'البريد الإلكتروني غير صالح.' });
      const storesResult = await db('stores?select=id&order=created_at.asc&limit=1');
      if (!storesResult.ok) return manualOrderFailure(response, 'store_lookup', 'تعذر تحديد المتجر.', storesResult);
      let [store] = await storesResult.json();
      if (!store?.id) {
        const createdStore = await db('stores?on_conflict=salla_merchant_id', {
          method: 'POST',
          headers: { Prefer: 'resolution=merge-duplicates,return=representation' },
          body: JSON.stringify({ salla_merchant_id: 'manual-admin-store', name: 'Advanced Pro Portal' }),
        });
        if (!createdStore.ok) return manualOrderFailure(response, 'store_create', 'تعذر تهيئة متجر الطلبات اليدوية.', createdStore);
        [store] = await createdStore.json();
      }
      if (!store?.id) return manualOrderFailure(response, 'store_create', 'تعذر تهيئة متجر الطلبات اليدوية.');
      const duplicate = await db(`orders?select=id&store_id=eq.${encodeURIComponent(store.id)}&order_number=eq.${encodeURIComponent(clean.orderNumber)}&limit=1`);
      if (!duplicate.ok) return manualOrderFailure(response, 'order_lookup', 'تعذر التحقق من رقم الطلب.', duplicate);
      if ((await duplicate.json()).length) return response.status(409).json({ message: 'رقم الطلب موجود مسبقًا.' });
      const customerKey = `manual:${clean.customerPhone.replace(/\D/g, '') || clean.orderNumber}`;
      const customerResult = await db('customers?on_conflict=store_id,salla_customer_id', {
        method: 'POST',
        headers: { Prefer: 'resolution=merge-duplicates,return=representation' },
        body: JSON.stringify({ store_id: store.id, salla_customer_id: customerKey, name: clean.customerName, email: clean.customerEmail || null }),
      });
      if (!customerResult.ok) return manualOrderFailure(response, 'customer_save', 'تعذر حفظ بيانات العميل.', customerResult);
      const [customer] = await customerResult.json();
      if (!customer?.id) return manualOrderFailure(response, 'customer_save', 'تعذر حفظ بيانات العميل.');
      const warrantyExpires = clean.hasWarranty ? new Date(start.getTime() + clean.warrantyDays * 86400000) : null;
      const trackingToken = randomBytes(24).toString('hex');
      const accessTokenHash = createHash('sha256').update(randomBytes(32)).digest('hex');
      const acknowledgment = clean.hasWarranty
        ? 'يشمل الضمان التوقف المفاجئ طوال المدة المحددة.\nيُلغى الضمان عند تغيير البريد أو كلمة المرور أو مشاركة الحساب.\nيتم التعويض بعد التحقق من الالتزام بشروط الاستخدام.'
        : 'يُسلّم المنتج بحالة سليمة وقت الشراء.\nهذا المنتج تسليم لمرة واحدة ولا يشمله التعويض بعد التسليم.\nيتحمل العميل مسؤولية حفظ بيانات المنتج بعد استلامه.';
      const orderRequest = {
        method: 'POST',
        body: JSON.stringify({
          p_assign: clean.accountMode !== 'unassigned',
          p_note: clean.note,
          p_product_id: String(request.body?.manualOrder?.sallaProductId ?? '').trim().slice(0, 100) || null,
          p_fields: {
            store_id: store.id, customer_id: customer.id, salla_order_id: 'manual:' + clean.orderNumber,
            order_number: clean.orderNumber, product_name: clean.productName, service_type: clean.serviceType,
            requested_account_mode: clean.accountMode === 'private' ? 'private' : 'shared',
            customer_phone: clean.customerPhone || null, customer_email: clean.customerEmail || null, status: clean.status,
            access_token_hash: accessTokenHash, access_token_expires_at: new Date(Date.now() + 30 * 86400000).toISOString(),
            tracking_token: trackingToken, duration_days: clean.durationDays, starts_at: start.toISOString(),
            expires_at: expires.toISOString(), has_warranty: clean.hasWarranty, warranty_days: clean.hasWarranty ? clean.warrantyDays : 0,
            warranty_expires_at: warrantyExpires?.toISOString() || null, acknowledgment_text: acknowledgment,
          },
        }),
      };
      const createOrder = () => db('rpc/loyalty_create_manual_order', orderRequest);
      let orderResult = await createOrder();
      if (!orderResult.ok) {
        const failure = await orderResult.json().catch(() => ({}));
        if (clean.serviceType === 'crunchyroll' && clean.accountMode !== 'unassigned'
          && failure?.code === '23514' && failure.message?.includes('email_accounts_crunchyroll_pins_encrypted')
          && await encryptLegacyCrunchyrollInventory(store.id, clean.accountMode).catch(() => false)) {
          // PostgreSQL rolled back the failed order and seat claim as one transaction.
          orderResult = await createOrder();
        } else {
          return manualOrderFailure(response, 'order_create', 'تعذر إنشاء الطلب اليدوي.', orderResult, failure);
        }
      }
      if (!orderResult.ok) return manualOrderFailure(response, 'order_create', 'تعذر إنشاء الطلب اليدوي.', orderResult);
      const created = await orderResult.json();
      if (created.code === 'INVALID_PRODUCT') return response.status(400).json({ message: 'منتج الولاء المحدد غير موجود.' });
      if (created.code === 'DUPLICATE_ORDER') return response.status(409).json({ message: 'رقم الطلب موجود مسبقًا.' });
      if (created.code !== 'OK') return response.status(400).json({ message: 'راجع تاريخ انتهاء الاشتراك.' });
      const deliveryUrl = servicePortalUrl(clean.serviceType, trackingToken);
      const modeLabel = { private: 'خاص', shared: 'مشترك', unassigned: 'بدون تسكين' }[clean.accountMode];
      const opening = clean.status === 'suspended' ? 'تم تسجيل طلبك وهو موقوف مؤقتًا للمراجعة.'
        : created.assigned ? 'تم تجهيز اشتراكك بنجاح.' : 'تم تسجيل طلبك.';
      const deliveryMessage = [opening, 'رقم الطلب: #' + clean.orderNumber,
        'الباقة: ' + clean.productName + ' (' + modeLabel + ')', 'رابط الطلب: ' + deliveryUrl].join('\n');
      return response.status(201).json({ ok: true, orderId: created.id, orderNumber: clean.orderNumber,
        accountMode: clean.accountMode, status: clean.status, trackingToken, assigned: created.assigned, deliveryUrl, deliveryMessage });
    } else if (action === 'send_renewal_reminder') {
      if (!/^[0-9a-f-]{36}$/i.test(String(orderId || ''))) return response.status(400).json({ message: 'معرّف الطلب غير صالح.' });
      const orderResult = await db(`orders?select=id,order_number,service_type,requested_account_mode,product_name,customer_email,reminder_email,expires_at,tracking_token,renewal_url,renewal_discount_code,customers(name)&id=eq.${encodeURIComponent(orderId)}&limit=1`);
      const settingsResult = await db('system_settings?select=renewal_store_url&singleton=eq.true&limit=1');
      if (!orderResult.ok || !settingsResult.ok) return response.status(502).json({ message: 'تعذر تحميل بيانات التجديد.' });
      const [order] = await orderResult.json(), [portalSettings] = await settingsResult.json();
      if (!order) return response.status(404).json({ message: 'الطلب غير موجود.' });
      order.customer_name = Array.isArray(order.customers) ? order.customers[0]?.name : order.customers?.name;
      order.customer_email = order.reminder_email || order.customer_email;
      order.renewal_store_url = portalSettings?.renewal_store_url || null;
      if(order.service_type==='crunchyroll'){
        order.renewal_url=await crunchyrollRenewalUrl(db,order.requested_account_mode);
        if(!order.renewal_url)return response.status(409).json({message:'صنّف منتج التجديد وأضف رابط سلة أولًا.'});
        if(Date.parse(order.expires_at)+48*3600000<=Date.now())return response.status(409).json({message:'انتهت مهلة التجديد لهذا الطلب.'});
      }
      const remaining = order.expires_at ? Math.ceil((new Date(order.expires_at) - Date.now()) / 86400000) : 0;
      await sendRenewalEmail({ order, daysRemaining: remaining, baseUrl: process.env.APP_BASE_URL || process.env.PUBLIC_APP_URL || process.env.NEXT_PUBLIC_APP_URL || 'https://advpro.app' });
      const sentAt = new Date().toISOString();
      const saved = await db(`orders?id=eq.${encodeURIComponent(order.id)}`, { method: 'PATCH', body: JSON.stringify({ renewal_reminder_manual_sent_at: sentAt, updated_at: sentAt }) });
      return saved.ok ? response.status(200).json({ ok: true, sentAt }) : response.status(502).json({ message: 'أُرسل البريد لكن تعذر تسجيل حالته.' });
    } else if (action === 'save_renewal_settings') {
      const days = [...new Set((Array.isArray(settings?.renewal_reminder_days) ? settings.renewal_reminder_days : [3, 1]).map(Number).filter(day => day === 3 || day === 1))].sort((a, b) => b - a);
      result = await db('system_settings?singleton=eq.true', { method: 'PATCH', body: JSON.stringify({ renewal_reminders_enabled: Boolean(settings?.renewal_reminders_enabled), renewal_reminder_days: days.length ? days : [3, 1], updated_at: new Date().toISOString() }) });
    } else if (action === 'save_loyalty_settings') {
      const tiers = settings?.points_reward_tiers, bonus = settings?.review_bonus_points;
      if (!Number.isInteger(bonus) || bonus < 0 || bonus > 1000000 || !Array.isArray(tiers) || tiers.length !== 3 ||
        tiers.some((tier, i) => tier?.id !== 'tier-' + (i + 1) || !Number.isInteger(tier.points) || tier.points < 1 || tier.points > 1000000 ||
          typeof tier.amount !== 'number' || !Number.isFinite(tier.amount) || tier.amount < 0.01 || tier.amount > 100000 ||
          (i > 0 && (tier.points <= tiers[i - 1].points || tier.amount <= tiers[i - 1].amount)))) {
        return response.status(400).json({ message: 'أدخل ثلاثة مستويات تتزايد فيها النقاط وقيمة الخصم، ومكافأة تقييم صحيحة.' });
      }
      result = await db('system_settings?singleton=eq.true', { method: 'PATCH', body: JSON.stringify({
        points_reward_tiers: tiers.map(tier => ({ id: tier.id, points: tier.points, amount: Math.round(tier.amount * 100) / 100 })),
        review_bonus_points: bonus, updated_at: new Date().toISOString(),
      }) });
    } else if (action === 'save_mapping') {
      if (!mapping?.salla_product_id || !mapping?.service_type) return response.status(400).json({ message: 'رقم المنتج والخدمة مطلوبان.' });
      if (!Object.hasOwn(PORTAL_URLS, mapping.portal_type)) return response.status(400).json({ message: 'اختر بوابة تسليم صالحة.' });
      if ((isAccountService(mapping.portal_type) || isAccountService(mapping.service_type)) &&
          (mapping.service_type !== mapping.portal_type || mapping.auth_mode === 'otp'))
        return response.status(400).json({message:'اختر الخدمة المطابقة لبوابة الحساب وطريقة الدخول بكلمة مرور.'});
      if (!['shared_profile','private_account'].includes(mapping.tier_type)) return response.status(400).json({ message: 'اختر نوع مقعد كرانشي رول صالحًا.' });
      const renewalScope=mapping.renewal_scope || null;
      if (renewalScope && (!['private','shared','both'].includes(renewalScope) || mapping.portal_type!=='crunchyroll' || mapping.service_type!=='crunchyroll'))
        return response.status(400).json({message:'اختر خدمة كرانشي رول وبوابتها لمنتج التجديد.'});
      const hasWarranty = mapping.has_warranty !== false;
      const warrantyDays = hasWarranty ? Math.min(Math.max(Number(mapping.warranty_days) || 30, 1), 3660) : 0;
      const defaultAcknowledgment = hasWarranty
        ? 'يشمل الضمان التوقف المفاجئ طوال المدة المحددة.\nيُلغى الضمان عند تغيير البريد أو كلمة المرور أو مشاركة الحساب.\nيتم التعويض بعد التحقق من الالتزام بشروط الاستخدام.'
        : 'يُسلّم المنتج بحالة سليمة وقت الشراء.\nهذا المنتج تسليم لمرة واحدة ولا يشمله التعويض بعد التسليم.\nيتحمل العميل مسؤولية حفظ بيانات المنتج بعد استلامه.';
      let renewalUrl = null;
      if (mapping.renewal_url) {
        try { const parsed = new URL(String(mapping.renewal_url)); renewalUrl = parsed.protocol === 'https:' ? parsed.toString() : null; } catch {}
        if (!renewalUrl) return response.status(400).json({ message: 'رابط التجديد يجب أن يكون رابط HTTPS صالحًا.' });
      }
      const points = mapping.loyalty_points;
      if (points !== undefined && (!Number.isInteger(points) || points < 0 || points > 1000000)) return response.status(400).json({ message: 'نقاط المنتج يجب أن تكون عددًا صحيحًا بين صفر ومليون.' });
      result = await db('salla_product_mappings?on_conflict=salla_product_id', { method: 'POST', headers: { Prefer: 'resolution=merge-duplicates,return=representation' }, body: JSON.stringify({ loyalty_points: 5, salla_product_id: String(mapping.salla_product_id), product_title: mapping.product_title || null, service_type: mapping.service_type, auth_mode: mapping.service_type==='crunchyroll'||mapping.auth_mode==='otp'?'otp':'password', portal_type: mapping.portal_type, portal_url: PORTAL_URLS[mapping.portal_type], renewal_scope:renewalScope, tier_type: mapping.tier_type, duration_days: Math.min(Math.max(Number(mapping.duration_days) || 30, 1), 3660), has_warranty: hasWarranty, warranty_days: warrantyDays, acknowledgment_text: String(mapping.acknowledgment_text || defaultAcknowledgment).trim().slice(0, 4000), renewal_url: renewalUrl, renewal_discount_code: String(mapping.renewal_discount_code || '').trim().slice(0, 80) || null, updated_at: new Date().toISOString() }) });
      if(result.status===409 && renewalScope)return response.status(409).json({message:'يوجد منتج تجديد لهذه الباقة. غيّر تصنيفه أولًا أو عدّل المنتج الحالي.'});
      if (result.ok) {
        const [saved] = await result.json();
        if (!/^\d+$/.test(saved.salla_product_id)) return response.status(200).json({ ok: true, sync: 'sku' });
        try {
          const updated = await syncProductLoyaltyPointsToSalla(saved.salla_product_id, saved.loyalty_points);
          return response.status(200).json({ ok: true, sync: updated ? 'updated' : 'unchanged' });
        } catch (error) { return response.status(200).json({ ok: true, sync: 'failed', sync_message: error.message }); }
      }
    } else if (action === 'save_delivery_estimate') {
      const defaultDeliveryEstimate = String(settings?.default_delivery_estimate || 'فوري خلال 5 – 18 ساعة').trim().slice(0, 160);
      if (!defaultDeliveryEstimate) return response.status(400).json({ message: 'أدخل الوقت المتوقع للتسليم.' });
      result = await db('system_settings?singleton=eq.true', { method: 'PATCH', body: JSON.stringify({ default_delivery_estimate: defaultDeliveryEstimate, updated_at: new Date().toISOString() }) });
    } else if (action === 'save_referral_settings') {
      const type=settings?.referral_coupon_type==='fixed'?'fixed':'percentage',amount=Math.min(Math.max(Number(settings?.referral_coupon_amount)||25,.01),type==='percentage'?100:100000),expiryDays=Math.min(Math.max(Number(settings?.referral_coupon_expiry_days)||14,1),365);
      result=await db('system_settings?singleton=eq.true',{method:'PATCH',body:JSON.stringify({referral_coupon_type:type,referral_coupon_amount:amount,referral_coupon_expiry_days:expiryDays,updated_at:new Date().toISOString()})});
    } else if (action === 'save_operational_settings') {
      const cleanToggle=(entry,fallback)=>({enabled:Boolean(entry?.enabled),message:String(entry?.message||fallback).trim().slice(0,1000)});
      const maintenance_config={home:cleanToggle(settings?.maintenance_config?.home,'تحديث مجدول للبوابة الرئيسية.'),vault:cleanToggle(settings?.maintenance_config?.vault,'تحديث مجدول لخزنة الحسابات.'),office:cleanToggle(settings?.maintenance_config?.office,'تحديث مجدول لبوابة أوفيس.'),anime:cleanToggle(settings?.maintenance_config?.anime,'تحديث مجدول لبوابة الأنمي.'),gpt:cleanToggle(settings?.maintenance_config?.gpt,'تحديث مجدول لبوابة ChatGPT.'),warranty:cleanToggle(settings?.maintenance_config?.warranty,'تحديث مجدول لبوابة الضمان.'),loyalty:cleanToggle(settings?.maintenance_config?.loyalty,'نحدّث خدمات النقاط والمكافآت. يمكنك متابعة رصيدك واستبدال نقاطك بعد انتهاء الصيانة.')};
      const service_notices={crunchyroll:cleanToggle(settings?.service_notices?.crunchyroll,'تحديث تقني جارٍ — قد يتأخر رمز التحقق دقيقتين، اشتراكك سارٍ ومضمون.'),chatgpt:cleanToggle(settings?.service_notices?.chatgpt,'تحديث تقني جارٍ — قد يتأخر رمز التحقق دقيقتين، اشتراكك سارٍ ومضمون.')};
      const update = { maintenance_config, service_notices, updated_at: new Date().toISOString() };
      for (const key of ['maintenance_enabled', 'banner_active']) {
        if (typeof settings?.[key] === 'boolean') update[key] = settings[key];
      }
      for (const key of ['maintenance_message', 'banner_message']) {
        if (typeof settings?.[key] === 'string') update[key] = settings[key].trim().slice(0, key === 'banner_message' ? 500 : 1000) || (key === 'banner_message' ? null : DEFAULT_MAINTENANCE_MESSAGE);
      }
      result = await db('system_settings?singleton=eq.true', {method:'PATCH', body:JSON.stringify(update)});
    } else if (action === 'save_settings') {
      const optionalHttps = (value, label) => {
        const clean = String(value || '').trim();
        if (!clean) return null;
        try { const parsed = new URL(clean); if (parsed.protocol === 'https:') return parsed.toString(); } catch {}
        throw new Error(`${label} يجب أن يكون رابط HTTPS صالحًا.`);
      };
      const portalUrl = (value, label, fallback) => {
        const clean = String(value || fallback || '').trim();
        if (/^\/[a-zA-Z0-9/_-]*$/.test(clean)) return clean;
        return optionalHttps(clean, label);
      };
      let supportWhatsapp, sallaReviewUrl, renewalStoreUrl, crunchyrollPortalUrl, chatgptPortalUrl, upsellUrl;
      try {
        supportWhatsapp = String(settings?.support_whatsapp || '').replace(/[^0-9+]/g, '').slice(0, 20) || null;
        sallaReviewUrl = optionalHttps(settings?.salla_review_url, 'رابط تقييم سلة');
        renewalStoreUrl = optionalHttps(settings?.renewal_store_url, 'رابط المتجر');
        crunchyrollPortalUrl = optionalHttps(settings?.crunchyroll_portal_url, 'رابط بوابة كرانشي رول');
        chatgptPortalUrl = portalUrl(settings?.chatgpt_portal_url, 'رابط بوابة ChatGPT', 'https://gpt.advpro.app');
        upsellUrl = optionalHttps(settings?.upsell_url, 'رابط عرض الترقية');
      } catch (error) { return response.status(400).json({ message: error.message }); }
      const digestEmail=String(settings?.digest_email||'').trim().toLowerCase();if(digestEmail&&!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(digestEmail))return response.status(400).json({message:'بريد التقرير اليومي غير صالح.'});
      const couponType=settings?.referral_coupon_type==='fixed'?'fixed':'percentage',couponAmount=Math.min(Math.max(Number(settings?.referral_coupon_amount)||25,.01),couponType==='percentage'?100:100000),couponExpiryDays=Math.min(Math.max(Number(settings?.referral_coupon_expiry_days)||14,1),365);
      const settingsUpdate = { banner_active: Boolean(settings?.banner_active), banner_message: String(settings?.banner_message || '').trim().slice(0, 500) || null, auto_assignment_paused: Boolean(settings?.auto_assignment_paused), support_whatsapp: supportWhatsapp, salla_review_url: sallaReviewUrl, renewal_store_url: renewalStoreUrl, crunchyroll_portal_url: crunchyrollPortalUrl, default_delivery_estimate: String(settings?.default_delivery_estimate || 'فوري خلال 5 – 18 ساعة').trim().slice(0, 160) || 'فوري خلال 5 – 18 ساعة', maintenance_enabled: Boolean(settings?.maintenance_enabled), maintenance_message: String(settings?.maintenance_message || 'نقوم حاليًا بإجراء تحديثات تقنية لتحسين جودة الخدمة في بوابة أدفانسد برو، سنعود للعمل خلال دقائق معدودة.').trim().slice(0, 1000), upsell_enabled:Boolean(settings?.upsell_enabled),upsell_title:String(settings?.upsell_title||'').trim().slice(0,160)||null,upsell_description:String(settings?.upsell_description||'').trim().slice(0,500)||null,upsell_url:upsellUrl,upsell_duration_minutes:Math.min(Math.max(Number(settings?.upsell_duration_minutes)||30,1),1440),digest_email:digestEmail||null,referral_coupon_enabled:settings?.referral_coupon_enabled!==false,referral_coupon_target:Math.min(Math.max(Number(settings?.referral_coupon_target)||5,1),100),referral_coupon_code:String(settings?.referral_coupon_code||'ADVVIP5').trim().slice(0,80),referral_coupon_discount_label:String(settings?.referral_coupon_discount_label||'خصم خاص 25% لعملائنا السفراء').trim().slice(0,160),referral_coupon_type:couponType,referral_coupon_amount:couponAmount,referral_coupon_expiry_days:couponExpiryDays, updated_at: new Date().toISOString() };
      settingsUpdate.chatgpt_portal_url = chatgptPortalUrl;
      if (typeof settings?.renewal_reminders_enabled === 'boolean') settingsUpdate.renewal_reminders_enabled = settings.renewal_reminders_enabled;
      if (Array.isArray(settings?.renewal_reminder_days)) settingsUpdate.renewal_reminder_days = [...new Set(settings.renewal_reminder_days.map(Number).filter(day => day >= 1 && day <= 30))].sort((a, b) => b - a).slice(0, 5);
      // Each tab submits a partial update. Never reset values belonging to another form.
      for (const field of Object.keys(settingsUpdate)) {
        if (field !== 'updated_at' && !Object.hasOwn(settings ?? {}, field)) delete settingsUpdate[field];
      }
      result = await db('system_settings?singleton=eq.true', { method: 'PATCH', body: JSON.stringify(settingsUpdate) });
      if (!result.ok) {
        const failure = await result.clone().json().catch(() => ({}));
        const missingMaintenanceColumns = /maintenance_(enabled|message)/i.test(String(failure.message || failure.details || '')) || failure.code === 'PGRST204';
        if (missingMaintenanceColumns) {
          const { maintenance_enabled, maintenance_message, default_delivery_estimate, ...legacyUpdate } = settingsUpdate;
          if (maintenance_enabled !== undefined) legacyUpdate.banner_active = maintenance_enabled;
          if (maintenance_message !== undefined) legacyUpdate.banner_message = maintenance_message;
          result = await db('system_settings?singleton=eq.true', { method: 'PATCH', body: JSON.stringify(legacyUpdate) });
        }
      }
    } else if (action === 'save_imap_settings') {
      response.setHeader('Cache-Control', 'private, no-store');
      return response.status(410).json({ code:'LEGACY_IMAP_DISABLED', message:'تم إيقاف إعدادات IMAP القديمة؛ استخدم ربط IMAP الموثّق والمشفّر في قسم الحسابات.' });
    } else if (action === 'reset_crunchyroll_seats'||action === 'reset_crunchyroll_seat') {
      const single=action==='reset_crunchyroll_seat';
      if(single&&!uuid(orderId))return response.status(400).json({message:'حدّد طلب المقعد المطلوب.'});
      if (!uuid(emailAccountId) || request.body.sessionsRemoved!==true)
        return response.status(400).json({message:'أكّد إزالة الأجهزة السابقة من كرانشي رول أولًا.'});
      const reset=await db('rpc/reset_crunchyroll_seats',{method:'POST',body:JSON.stringify({
        p_account_id:emailAccountId,p_admin:admin.email,p_sessions_removed:true,p_order_id:single?orderId:null
      })});
      if(!reset.ok)return response.status(503).json({message:'تعذّر التحقق من حالة المقاعد. لم يتم تأكيد التصفير.'});
      const result=await reset.json();
      if(result.code==='OK')return response.status(200).json({ok:true,cleared:result.cleared});
      const messages={
        ACTIVE_SEATS:'ما زال على الحساب اشتراك سارٍ. لم يتم التصفير.',
        RENEWAL_HOLD:'المقاعد محجوزة للتجديد حتى مرور 48 ساعة على آخر انتهاء.',
        BUSY:'يجري تحديث اشتراك على هذا الحساب. حدّث الصفحة ثم أعد المحاولة.',
        EMPTY:'لا توجد مقاعد تحتاج إلى تصفير.'
      };
      return response.status(409).json({code:result.code,message:messages[result.code]||'الحساب غير متاح للتصفير.'});
    } else if (action === 'save_account_mode') {
      if(!/^[0-9a-f-]{36}$/i.test(String(emailAccountId||'')))return response.status(400).json({message:'معرّف الحساب غير صالح.'});
      const accountMode=settings?.account_mode;
      if(!['private','shared'].includes(accountMode))return response.status(400).json({message:'نوع الحساب غير صالح.'});
      const assignments=await db(`account_assignments?select=id&email_account_id=eq.${encodeURIComponent(emailAccountId)}&released_at=is.null&limit=1`);
      if(!assignments.ok)return response.status(502).json({message:'تعذر التحقق من المقاعد الحالية.'});
      if((await assignments.json()).length)return response.status(409).json({message:'لا يمكن تغيير نوع الحساب قبل تحرير جميع الحجوزات.'});
      result=await db(`email_accounts?id=eq.${encodeURIComponent(emailAccountId)}`,{method:'PATCH',body:JSON.stringify({account_mode:accountMode,max_slots:accountMode==='private'?1:4})});
    } else if (action === 'save_account_expiry') {
      if(!/^[0-9a-f-]{36}$/i.test(String(emailAccountId||'')))return response.status(400).json({message:'معرّف الحساب غير صالح.'});
      const expiry=String(settings?.subscription_expires_at||'').trim();let parsed=null;if(expiry){parsed=new Date(expiry);if(Number.isNaN(parsed.getTime()))return response.status(400).json({message:'تاريخ الانتهاء غير صالح.'})}
      const found=await db(`email_accounts?select=service_type&id=eq.${encodeURIComponent(emailAccountId)}&limit=1`);
      if(!found.ok)return response.status(502).json({message:'تعذر التحقق من نوع الحساب.'});
      const [account]=await found.json();if(!account)return response.status(404).json({message:'الحساب غير موجود.'});
      if(account.service_type==='crunchyroll'&&!parsed)return response.status(400).json({message:'أدخل تاريخ انتهاء الحساب الأم.'});
      const expired=account.service_type!=='crunchyroll'&&parsed&&parsed<=new Date();
      result=await db(`email_accounts?id=eq.${encodeURIComponent(emailAccountId)}`,{method:'PATCH',body:JSON.stringify({subscription_expires_at:parsed?parsed.toISOString():null,...(account.service_type!=='crunchyroll' && {operational_status:expired?'quarantined':'available',health_failure_reason:expired?'subscription_expired':null})})});
    } else if (action === 'test_totp_secret') {
      let candidate = String(totpSecret || '');
      if (!candidate && emailAccountId) {
        const found = await db(`email_accounts?select=totp_secret&id=eq.${encodeURIComponent(emailAccountId)}&limit=1`);
        if (!found.ok) return response.status(502).json({ message: 'تعذر تحميل إعداد 2FA.' });
        candidate = decryptTotpSecret((await found.json())[0]?.totp_secret) || '';
      }
      try {
        const normalized = normalizeTotpSecret(candidate);
        if (!normalized) return response.status(400).json({ message: 'أدخل مفتاح 2FA أولًا.' });
        return response.status(200).setHeader('Cache-Control', 'private, no-store').json(generateTotp(normalized));
      } catch (error) { return response.status(400).json({ message: error.message }); }
    } else if (action === 'save_totp_secret') {
      if (!/^[0-9a-f-]{36}$/i.test(String(emailAccountId || ''))) return response.status(400).json({ message: 'معرّف الحساب غير صالح.' });
      let normalized = null;
      try { normalized = String(totpSecret || '').trim() ? normalizeTotpSecret(totpSecret) : null; }
      catch (error) { return response.status(400).json({ message: error.message }); }
      let encryptedTotp = null;
      try { encryptedTotp = normalized ? encryptTotpSecret(normalized) : null; }
      catch { return response.status(503).json({ message: 'تشفير مفتاح 2FA غير متاح حاليًا.' }); }
      result = await db(`email_accounts?id=eq.${encodeURIComponent(emailAccountId)}&service_type=eq.chatgpt`, { method: 'PATCH', headers: { Prefer: 'return=representation' }, body: JSON.stringify({ totp_secret: encryptedTotp }) });
      if (!result.ok) return response.status(502).json({ message: 'تعذر حفظ مفتاح 2FA.' });
      if (!(await result.json()).length) return response.status(404).json({ message: 'حساب ChatGPT غير موجود.' });
      return response.status(200).json({ ok: true, configured: Boolean(normalized) });
    } else if (['generate_shared_rotation_password', 'sync_shared_rotation_password'].includes(action)) {
      return handleSharedPasswordRotation({ request, response, db, action });
    } else if (action === 'save_crunchyroll_cohort_rotation') {
      if (!uuid(emailAccountId) || typeof newPassword !== 'string' || newPassword.length < 6 || newPassword.length > 200 ||
          request.body?.providerUpdated !== true || request.body?.sessionsRevoked !== true) {
        return response.status(400).json({message:'أكّد تغيير كلمة المرور وإنهاء الجلسات في Crunchyroll ثم أدخل كلمة المرور الجديدة.'});
      }
      let encrypted;
      try { encrypted=encryptPassword(newPassword); }
      catch { return response.status(503).json({message:'تعذر تشفير كلمة المرور.'}); }
      const saved=await db('rpc/store_crunchyroll_cohort_rotation',{method:'POST',body:JSON.stringify({
        p_account_id:emailAccountId,p_encrypted_password:encrypted,p_admin:admin.email,
      })});
      if (!saved.ok) return response.status(503).json({message:'تعذر حفظ تدوير الحساب.'});
      const outcome=await saved.json();
      return outcome.code==='OK' ? response.status(200).json({ok:true}) :
        response.status(409).json({message:'الحساب غير جاهز للتدوير أو لا يزال عليه مشترك سارٍ أو مقعد محجوز.'});
    } else if (action === 'rotate_crunchyroll_master') {
      if (!uuid(emailAccountId) || String(newPassword || '').length < 10 || String(newPassword || '').length > 200)
        return response.status(400).json({message:'أدخل كلمة مرور جديدة من 10 أحرف على الأقل.'});
      let password, pins = null;
      try {
        password = encryptPassword(String(newPassword));
        if (request.body?.rotateExpiredPins === true) pins = createCrunchyrollProfiles().map(profile => profile.pin);
      } catch { return response.status(503).json({message:'تعذر تشفير بيانات الحساب.'}); }
      const saved = await db('rpc/rotate_crunchyroll_master_credentials', {method:'POST',body:JSON.stringify({
        p_account_id:emailAccountId,p_password:password,p_pins:pins,p_admin:admin.email,
      })});
      if (!saved.ok) return response.status(503).json({message:'تعذر حفظ بيانات الحساب.'});
      const outcome = await saved.json();
      return outcome?.code === 'OK' ? response.status(200).json({ok:true,expiredPinsRotated:outcome.expiredPinsRotated})
        : response.status(409).json({message:'الحساب غير صالح لهذا الإجراء.'});
    } else if (action === 'rotate_password_notify') {
      if(!emailAccountId||String(newPassword||'').length<6||String(newPassword).length>200)return response.status(400).json({message:'أدخل كلمة مرور جديدة من 6 أحرف على الأقل.'});
      let encrypted;try{encrypted=encryptPassword(String(newPassword))}catch{return response.status(503).json({message:'تعذّر تشفير كلمة المرور؛ تأكد من تهيئة مفتاح التشفير على الخادم.'})}
      const accountResult=await db(`email_accounts?select=id,mailbox_alias,service_type,account_mode,credential_scope,encrypted_connection&id=eq.${encodeURIComponent(emailAccountId)}&limit=1`);if(!accountResult.ok)return response.status(502).json({message:'تعذر تحميل الحساب.'});const [target]=await accountResult.json();if(!target)return response.status(404).json({message:'الحساب غير موجود.'});
      if(target.account_mode!=='private'||target.service_type!=='crunchyroll'||target.credential_scope!=='crunchyroll_native')return response.status(403).json({message:'تغيير كلمة المرور متاح لحساب Crunchyroll الخاص فقط. الحسابات المشتركة وGoogle وChatGPT محمية من التغيير.'});
      const updatedConnection={...(target.encrypted_connection||{}),password:encrypted};
      result=await db(`email_accounts?id=eq.${encodeURIComponent(emailAccountId)}`,{method:'PATCH',headers:{Prefer:'return=minimal'},body:JSON.stringify({encrypted_connection:updatedConnection,password_updated_at:new Date().toISOString(),integrity_status:'healthy',integrity_alerted_at:null})});if(!result.ok)return response.status(502).json({message:'تعذر حفظ كلمة المرور المشفرة.'});
      const subscribers=await db(`account_assignments?select=orders(id,order_number,status,expires_at,customer_email,reminder_email,security_strikes,tracking_token,customers(name))&email_account_id=eq.${encodeURIComponent(emailAccountId)}&released_at=is.null`);const rows=subscribers.ok?await subscribers.json():[];let notified=0;
      await Promise.allSettled(rows.filter(row => row.orders?.id && ['active','delivered'].includes(row.orders.status) && Date.parse(row.orders.expires_at)>Date.now()).map(row => db('audit_logs', {method:'POST',body:JSON.stringify({
        actor_type:'system',action:'order_password_rotated',entity_type:'order',entity_id:row.orders.id,
        metadata:{account_id:emailAccountId},
      })})));
      for(const row of rows){const o=row.orders;if(!o||Number(o.security_strikes||0)>0)continue;const to=o.reminder_email||o.customer_email;if(!to)continue;const name=Array.isArray(o.customers)?o.customers[0]?.name:o.customers?.name,portal=servicePortalUrl(target.service_type,o.tracking_token);try{await sendOperationalEmail({to,subject:`تم تحديث بيانات دخول اشتراكك — الطلب #${o.order_number}`,html:`<div dir="rtl"><h2>مرحبًا ${htmlEscape(name||'عميلنا العزيز')}</h2><p>تم تحديث بيانات الدخول لضمان استمرارية الخدمة. يمكنك نسخها الآن من بوابتك.</p><p><a href="${htmlEscape(portal)}">فتح بوابة الخدمة</a></p></div>`,text:`تم تحديث بيانات دخول الطلب #${o.order_number}. انسخها من بوابتك: ${portal}`});notified++}catch{}
      }
      return response.status(200).json({ok:true,notified,excluded:rows.length-notified});
    } else if (action === 'bulk_import') {
      const uniqueEntries = new Map();
      for (const rawLine of String(bulk?.entries || '').split(/\r?\n/).slice(0, 1000)) {
        const line = rawLine.trim(), match = line.match(/^([^@\s:;,|\t]+@[^@\s:;,|\t]+\.[^@\s:;,|\t]+)(?:\s*[:;,|\t]\s*([^;,|\t]*))?(?:\s*[;,|\t]\s*(.*))?$/);
        if (!match) continue;
        const entry = { email:match[1].toLowerCase(), password:String(match[2]||'').trim(), secret:String(match[3]||'').trim() };
        if (!uniqueEntries.has(entry.email)) uniqueEntries.set(entry.email, entry);
      }
      const entries = [...uniqueEntries.values()];
      const aliases = entries.map(item => item.email);
      if (!bulk?.storeId || !aliases.length) return response.status(400).json({ message: 'أدخل بريدًا صالحًا واحدًا على الأقل.' });
      if (!['crunchyroll','chatgpt','general_subscription','vault','office'].includes(bulk.serviceType)) return response.status(400).json({ message:'نوع الخدمة غير صالح.' });
      if (bulk.serviceType !== 'chatgpt' && entries.some(item => item.secret)) return response.status(400).json({ message: 'مفتاح 2FA متاح لحسابات ChatGPT فقط.' });
      if (!process.env.CREDENTIALS_ENCRYPTION_KEY && (bulk.serviceType === 'crunchyroll' || entries.some(item => item.password || item.secret)))
        return response.status(503).json({ message:'تشفير بيانات الحسابات غير مهيأ.' });
      const dedicated = isAccountService(bulk.serviceType);
      if (dedicated && entries.some(item => !item.password)) return response.status(400).json({message:'أدخل البريد وكلمة المرور لكل حساب.'});
      const accountMode=dedicated || bulk?.accountMode==='private'?'private':'shared';
      const durationDays=[30,90,180,365].includes(Number(bulk?.durationDays))?Number(bulk.durationDays):30;
      const expires=new Date();
      if(bulk.serviceType==='crunchyroll'){
        const month=expires.getUTCMonth();
        expires.setUTCFullYear(expires.getUTCFullYear()+1);
        if(expires.getUTCMonth()!==month)expires.setUTCDate(0);
      }else expires.setTime(expires.getTime()+durationDays*86400000);
      const subscriptionExpiresAt=expires.toISOString();
      const credentialScope=accountMode==='shared'?'managed_external':bulk.serviceType==='crunchyroll'?'crunchyroll_native':bulk?.credentialScope==='google_identity'?'google_identity':bulk?.credentialScope==='service_account'?'service_account':'managed_external';
      const accountSettings={ account_mode:accountMode,credential_scope:credentialScope,max_slots:accountMode==='private'?1:4,
        subscription_expires_at:subscriptionExpiresAt,operational_status:'available',health_failure_reason:null };
      if (dedicated) {
        // Publish only complete, encrypted rows. A duplicate import must not change an existing login.
        const accounts = entries.map(entry => ({
          ...accountSettings, store_id:bulk.storeId, mailbox_alias:entry.email,
          service_type:bulk.serviceType, auth_mode:'password', is_active:true,
          encrypted_connection:{password:encryptPassword(entry.password)}, password_updated_at:new Date().toISOString(),
        }));
        const inserted = await db('email_accounts?on_conflict=mailbox_alias&select=id', {
          method:'POST', headers:{Prefer:'resolution=ignore-duplicates,return=representation'}, body:JSON.stringify(accounts),
        });
        if (!inserted.ok) return response.status(502).json({message:'تعذّر حفظ حسابات الخدمة.'});
        const count = (await inserted.json()).length;
        return response.status(200).json({report:{inserted_count:count,duplicate_count:accounts.length-count}, credentialsUpdated:count});
      }
      if (bulk.serviceType === 'crunchyroll') {
        let accounts;
        try {
          accounts = entries.map(entry=>crunchyrollInventoryRow(entry,accountSettings,bulk.storeId));
        } catch { return response.status(503).json({ message:'تشفير ملفات Crunchyroll غير متاح.' }); }
        result = await db('email_accounts?on_conflict=mailbox_alias&select=id', {
          method:'POST', headers:{Prefer:'resolution=ignore-duplicates,return=representation'}, body:JSON.stringify(accounts),
        });
      } else {
        result = await db('rpc/bulk_import_email_accounts', { method:'POST', body:JSON.stringify({
          p_store_id:bulk.storeId,p_service_type:bulk.serviceType,p_max_slots:Number(bulk.maxSlots)||1,p_aliases:aliases,
        }) });
      }
      if (result.ok) {
        const rows = await result.json();
        const report = bulk.serviceType === 'crunchyroll' ? {inserted_count:rows.length,duplicate_count:aliases.length-rows.length} : rows[0];
        for (const alias of aliases) {
          if (bulk.serviceType==='crunchyroll' && !report.duplicate_count) break;
          const filter = new URLSearchParams({
            mailbox_alias:'eq.'+alias,service_type:'eq.'+bulk.serviceType,
            store_id:'eq.'+bulk.storeId,...(bulk.serviceType==='crunchyroll' && {account_mode:'eq.'+accountMode}),archived_at:'is.null',select:'id'
          });
          // A repeat import must never renew or unquarantine a parent.
          const saved=bulk.serviceType==='crunchyroll'?await db('email_accounts?'+filter,{method:'GET'}):await db('email_accounts?'+filter,{method:'PATCH',headers:{Prefer:'return=representation'},body:JSON.stringify(accountSettings)});
          if(!saved.ok)return response.status(502).json({message:'تعذّر تحديث إعدادات الحساب.'});
          if(!(await saved.json()).length)return response.status(409).json({message:'البريد مسجل بنوع مختلف أو مؤرشف. راجع الحساب في المخزون قبل استيراده.'});
        }
        let credentialsUpdated = 0;
        for (const entry of entries.filter(item => item.password || item.secret)) {
          const found = await db(`email_accounts?select=id,encrypted_connection&mailbox_alias=eq.${encodeURIComponent(entry.email)}&service_type=eq.${encodeURIComponent(bulk.serviceType)}&store_id=eq.${encodeURIComponent(bulk.storeId)}&account_mode=eq.${accountMode}&limit=1`);
          if (!found.ok) continue;
          const [account] = await found.json();
          if (!account || (bulk.serviceType==='crunchyroll' && !rows.some(inserted=>inserted.id===account.id))) continue;
          const update = {};
          if (entry.password) {
            try { update.encrypted_connection = { ...(account.encrypted_connection || {}), password: encryptPassword(entry.password) }; update.password_updated_at = new Date().toISOString(); }
            catch { continue; }
          }
          if (entry.secret) {
            try { update.totp_secret = encryptTotpSecret(entry.secret); }
            catch { continue; }
          }
          const saved = await db(`email_accounts?id=eq.${encodeURIComponent(account.id)}`, { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify(update) });
          if (saved.ok) credentialsUpdated++;
        }
        return response.status(200).json({ report, credentialsUpdated });
      }
      return response.status(502).json({ message:'تعذر حفظ المخزون.' });
    } else if (action === 'archive_order' || action === 'restore_order') {
      if (!uuid(orderId)) return response.status(400).json({message:'معرّف الطلب غير صالح.'});
      const reason=String(request.body.reason||'').trim().slice(0,240);
      const saved=await db('rpc/admin_order_archive',{method:'POST',body:JSON.stringify({
        p_id:orderId,p_action:action==='archive_order'?'archive':'restore',p_reason:reason
      })});
      if(!saved.ok)return response.status(502).json({message:'تعذّر تحديث أرشيف الطلبات. لم يتم تأكيد العملية.'});
      const outcome=await saved.json();
      if(!['archived','restored'].includes(outcome))return response.status(409).json({
        message:outcome==='too_late'?'انتهت مهلة الاسترجاع.':'تغيّرت حالة الطلب. تحقّق من قائمة الأرشيف.'
      });
      return response.status(200).json({outcome});
    } else if (action === 'archive_email_account') {
      if (!uuid(emailAccountId)) return response.status(400).json({message:'معرّف الحساب غير صالح.'});
      const path='email_accounts?id=eq.'+emailAccountId;
      const lookup=await db(path+'&select=is_active,archived_at,archive_reason');
      if (!lookup.ok) return response.status(502).json({message:'تعذر التحقق من حالة الحساب.'});
      const [account]=await lookup.json();
      if (!account) return response.status(404).json({message:'الحساب غير موجود.'});
      if (account.archived_at) return response.status(200).json({archived:true});
      const conflict={message:'الحساب مرتبط بمقاعد لم تُحرّر بعد. انقل المشتركين أو حرّر المقاعد أولًا.'};
      const occupied=async()=>{
        const check=await db('account_assignments?select=id&email_account_id=eq.'+emailAccountId+'&released_at=is.null&limit=1');
        if(!check.ok) throw new Error('Assignment check failed');
        return (await check.json()).length>0;
      };
      const patch=(filter,body)=>db(path+filter+'&select=id',{method:'PATCH',headers:{Prefer:'return=representation'},body:JSON.stringify(body)});
      const stamp=new Date().toISOString();
      try {
        if(await occupied()) return response.status(409).json(conflict);
        const saved=await patch('&archived_at=is.null&is_active=eq.'+account.is_active,{archived_at:stamp,is_active:false,archive_reason:String(request.body.reason||'').trim().slice(0,240)||'manual_admin'});
        if(!saved.ok||!(await saved.json()).length) return response.status(409).json({message:'لم تتم الأرشفة. تحقّق من حالة الحساب.'});
      } catch {
        return response.status(502).json({message:'تعذر التحقق من الحساب والمقاعد.'});
      }
      // Catch an assignment that finished while the account was being withdrawn.
      try {
        if(!await occupied()) {
          await db(path+'&archived_at=eq.'+encodeURIComponent(stamp),{method:'PATCH',body:JSON.stringify({archived_at:stamp,is_active:false,imap_app_password_enc:null})}).catch(()=>{});
          return response.status(200).json({archived:true});
        }
      } catch { conflict.message='تعذر تأكيد خلو الحساب من المقاعد. أُلغيت الأرشفة.'; }
      const reverted=await patch('&archived_at=eq.'+encodeURIComponent(stamp),account);
      if(!reverted.ok||!(await reverted.json()).length) return response.status(502).json({message:'تعذّر التراجع عن الأرشفة. راجع الحساب والمقاعد فورًا.'});
      return response.status(409).json(conflict);
    } else if (action === 'delete_email_account') {
      if (!uuid(emailAccountId)) return response.status(400).json({ message: 'معرّف الحساب غير صالح.' });
      const accPath = 'email_accounts?id=eq.' + emailAccountId;
      const lookup = await db(accPath + '&select=id,is_active,archived_at,archive_reason');
      if (!lookup.ok) return response.status(502).json({ message: 'تعذر التحقق من حالة الحساب.' });
      const [account] = await lookup.json();
      if (!account) return response.status(404).json({ message: 'الحساب غير موجود.' });
      const occupiedCheck = await db('account_assignments?select=id&email_account_id=eq.' + emailAccountId + '&released_at=is.null&limit=1');
      if (!occupiedCheck.ok) return response.status(502).json({ message: 'تعذر التحقق من المقاعد النشطة.' });
      if ((await occupiedCheck.json()).length > 0) {
        return response.status(409).json({ message: 'الحساب مرتبط بمقاعد نشطة لم تُحرّر بعد. انقل المشتركين أو حرّر المقاعد أولاً.' });
      }
      if (!account.archived_at) {
        const delConflict = { message: 'الحساب مرتبط بمقاعد نشطة لم تُحرّر بعد. انقل المشتركين أو حرّر المقاعد أولاً.' };
        const stamp = new Date().toISOString();
        const patchDel = (filter, body) => db(accPath + filter + '&select=id', {
          method: 'PATCH',
          headers: { Prefer: 'return=representation' },
          body: JSON.stringify(body)
        });
        const archived = await patchDel('&archived_at=is.null&is_active=eq.' + account.is_active, {
          archived_at: stamp,
          is_active: false,
          archive_reason: 'manual_admin'
        });
        if (!archived.ok || !(await archived.json()).length) {
          return response.status(409).json({ message: 'تعذرت أرشفة الحساب قبل الحذف. تحقّق من حالته.' });
        }
        let stillEmpty = false;
        try {
          const recheck = await db('account_assignments?select=id&email_account_id=eq.' + emailAccountId + '&released_at=is.null&limit=1');
          if (!recheck.ok) throw new Error('Assignment recheck failed');
          stillEmpty = (await recheck.json()).length === 0;
        } catch {
          delConflict.message = 'تعذر تأكيد خلو الحساب من المقاعد. أُلغيت الأرشفة.';
        }
        if (stillEmpty) {
          await db(accPath + '&archived_at=eq.' + encodeURIComponent(stamp), {
            method: 'PATCH',
            body: JSON.stringify({ archived_at: stamp, is_active: false, imap_app_password_enc: null })
          }).catch(() => {});
          return response.status(200).json({
            archived: true,
            deleted: false,
            message: 'تمت أرشفة الحساب وإيقاف ربطه أولاً للأمان. أعد تأكيد الحذف لإزالته نهائياً.'
          });
        }
        const reverted = await patchDel('&archived_at=eq.' + encodeURIComponent(stamp), {
          is_active: account.is_active,
          archived_at: account.archived_at,
          archive_reason: account.archive_reason
        });
        if (!reverted.ok || !(await reverted.json()).length) {
          return response.status(502).json({ message: 'تعذّر التراجع عن الأرشفة. راجع الحساب والمقاعد فورًا.' });
        }
        return response.status(409).json(delConflict);
      }
      try { await db(accPath + '&archived_at=eq.' + encodeURIComponent(account.archived_at), { method: 'PATCH', body: JSON.stringify({ archived_at: account.archived_at, is_active: false, imap_app_password_enc: null }) }); } catch {}
      const removed = await db(accPath + '&archived_at=eq.' + encodeURIComponent(account.archived_at) + '&select=id', {
        method: 'DELETE',
        headers: { Prefer: 'return=representation' }
      });
      if (!removed.ok) {
        const errBody = await removed.json().catch(() => ({}));
        const isFk = removed.status === 409 || String(errBody?.code || '') === '23503';
        if (isFk) {
          return response.status(409).json({
            archived: true,
            deleted: false,
            code: 'DELETE_CONSTRAINT',
            message: 'الحساب مرتبط بسجلات طلبات أو تعيينات سابقة، لذلك بقي في الأرشيف بأمان بعد إزالة بيانات IMAP.'
          });
        }
        return response.status(502).json({ message: 'تعذر حذف الحساب الأم.' });
      }
      const deletedRows = await removed.json().catch(() => []);
      if (!deletedRows.length) return response.status(409).json({ message: 'لم يتم حذف الحساب. تحقّق من حالته.' });
      return response.status(200).json({ archived: false, deleted: true, message: 'تم حذف الحساب الأم نهائياً.' });
    } else if (action === 'archive_expired') {
      result = await db('rpc/archive_expired_email_accounts', { method: 'POST', body: '{}' });
      if (result.ok) return response.status(200).json({ archived: await result.json() });
    } else {
      if (!emailAccountId) return response.status(400).json({ message: 'معرّف الحساب مطلوب.' });
      result = await db('rpc/confirm_password_rotation', { method: 'POST', body: JSON.stringify({ p_email_account_id: emailAccountId }) });
    }
    if (result.ok) return response.status(204).end();
    const failure = await result.json().catch(() => ({}));
    return response.status(502).json({ message: failure.message ? `تعذر حفظ الإعدادات: ${String(failure.message).slice(0, 220)}` : 'تعذر تأكيد التحديث.' });
  }
  return response.status(405).json({ message: 'الطريقة غير مسموحة.' });
}
