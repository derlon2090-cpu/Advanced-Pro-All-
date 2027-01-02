import { createHmac } from 'node:crypto';
import { safeEqualSecret } from './timing-safe.js';
import { getSallaAccessToken } from './salla-oauth.js';
import { sallaRequest } from './salla-reviews.js';
import { sallaTimestamp } from './salla-term.js';

// Fixed rollout boundary. Redeployments and retries must never backfill older reviews.
const enabledAt = Date.parse('2026-12-29T06:16:00Z');
const types = new Set(['product', 'rating', 'store', 'testimonial', 'shipping']);
const idOf = v => ['string','number'].includes(typeof v) && /^[1-9]\d*$/.test(String(v)) && Number.isSafeInteger(+v) ? String(v) : '';
const stars = row => types.has(row?.type) && /^[1-5]$/.test(idOf(row.rating)) ? Number(row.rating) : null;
const shouldUnpublish = rating => rating >= 1 && rating <= 4;
const day = 86400000;
const inScope = row => {
  const at = sallaTimestamp(row?.created_at);
  return idOf(row?.id) && stars(row) && at >= enabledAt && at <= Date.now() + 60000;
};

async function notifications(query, body, signal) {
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const base = process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL;
  const res = await fetch(base + '/rest/v1/admin_notifications?' + query, {
    method:body ? 'POST' : 'GET', signal:signal || AbortSignal.timeout(3500),
    headers:{apikey:key, authorization:'Bearer ' + key, 'content-type':'application/json',
      Prefer:'resolution=merge-duplicates,return=minimal'},
    body:body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) throw new Error('Review audit unavailable');
  if (!body) return res.json();
}

async function record(key, title, message, severity, signal, status = false) {
  await notifications('on_conflict=dedupe_key', {
    dedupe_key:key, title, message, severity, category:'system', action_tab:'reviews',
    source:status ? 'salla_review_status' : 'salla_review', updated_at:new Date().toISOString(),
    // Reopen a previously read warning once when a later retry succeeds.
    ...(status ? (severity === 'success' ? {read_at:new Date().toISOString()} : {}) : {read_at:null,is_read:false}),
  }, signal);
}

const hookUrl = 'https://advpro.app/api/webhooks/salla-reviews';
const hookHeader = 'x-advpro-review-token';

// The dedicated token grants no access to order and app authorization events.
function hookToken() {
  return createHmac('sha256', process.env.SALLA_WEBHOOK_SECRET).update('salla:review.added:v1').digest('hex');
}

export function reviewTokenValid(request) {
  return request.query?._route === 'review-event' && safeEqualSecret(request.headers[hookHeader], hookToken());
}

async function ensureReviewHook(token, prefix) {
  if (process.env.VERCEL_ENV !== 'production' || !token || !process.env.SALLA_WEBHOOK_SECRET) return;
  const key = prefix + 'hook';
  const signal = AbortSignal.timeout(6000);
  const [last] = await notifications(new URLSearchParams({select:'severity,updated_at', dedupe_key:'eq.'+key}), null, signal);
  if (last && Date.now() - Date.parse(last.updated_at) < (last.severity === 'success' ? day : 3600000)) return;
  let message, ok = false;
  try {
    // Never register against the shared order URL. Salla replaces events for a reused URL.
    const {data} = await sallaRequest(token, 'webhooks', 'GET', undefined, signal);
    if (!Array.isArray(data)) throw new Error('Unexpected webhook list');
    const existing = data.find(h => h.url === hookUrl);
    if (existing && existing.event !== 'review.added') throw new Error('Reserved webhook URL');
    const shared = data.find(h => h.url === 'https://advpro.app/api/webhooks/salla' && h.event === 'review.added');
    if (!existing && !shared) {
      const result = await sallaRequest(token, 'webhooks/subscribe', 'POST', {
        name:'Advanced Pro Reviews', event:'review.added', version:2, url:hookUrl,
        headers:[{key:hookHeader, value:hookToken()}],
      }, signal);
      if (result.data?.url !== hookUrl || result.data.event !== 'review.added') throw new Error('Subscription unconfirmed');
    }
    ok = true;
    message = 'تم تأكيد اشتراك إشعارات تقييمات المنتجات في سلة.';
  } catch (error) {
    message = [401,403].includes(error.status)
      ? 'تعذّر تأكيد الإشعار الفوري. يتطلب تسجيل الاشتراك صلاحية webhooks.read_write. الفحص الدوري مستقل.'
      : 'تعذّر تأكيد الاشتراك الفوري في سلة. يستمر الفحص الدوري.';
  }
  await notifications('on_conflict=dedupe_key', {
    dedupe_key:key, title:'إشعارات تقييمات سلة', source:'salla_review_hook', category:'system',
    action_tab:'reviews', message, severity:ok ? 'success' : 'warning',
    read_at:ok ? new Date().toISOString() : null, updated_at:new Date().toISOString(),
  });
}

async function reviewPage(token, rows, prefix, signal, fromList) {
  const candidates = new Map(rows.filter(inScope).map(row=>[prefix + row.id, row]));
  if (!candidates.size) return 0;
  const query = new URLSearchParams({select:'dedupe_key,severity',dedupe_key:'in.(' + [...candidates.keys()].join(',') + ')'});
  const seen = await notifications(query, null, signal);
  const retrying = new Set();
  for (const item of seen) {
    if (item.severity === 'warning') retrying.add(item.dedupe_key);
    // Recheck four-star reviews previously logged as informational under the old policy.
    else if (item.severity !== 'info' || !shouldUnpublish(stars(candidates.get(item.dedupe_key)))) {
      candidates.delete(item.dedupe_key);
    }
  }
  let failure;
  for (const [key, row] of candidates) {
    const path = 'feedbacks/' + row.id;
    let review = row;
    try {
      // Only the latest verified rating can authorize a publication change.
      if (fromList && shouldUnpublish(stars(row)) && row.is_published !== false) {
        review = (await sallaRequest(token, path, 'GET', undefined, signal)).data;
        if (idOf(review?.id) !== idOf(row.id) || !inScope(review)) continue;
      }
      const rating = stars(review);
      const caption = 'تقييم سلة #' + row.id + ' · ' + rating + ' من 5';
      let outcome = 'بقيت حالة النشر كما هي.';
      if (shouldUnpublish(rating)) {
        if (review.is_published === false) {
          outcome = retrying.has(key) ? 'تأكدنا من أن التقييم غير منشور في المتجر.' : 'التقييم غير منشور مسبقًا.';
        } else {
          if (review.is_published !== true) throw new Error('Unknown publication state');
          const {data} = await sallaRequest(token, path, 'PUT', {is_published:false}, signal);
          if (idOf(data?.id) !== idOf(row.id) || data.is_published !== false) throw new Error('Not confirmed');
          outcome = 'تم إلغاء نشر التقييم تلقائيًا. يبقى متاحًا للإدارة في سلة.';
        }
      }
      await record(key, caption, outcome, shouldUnpublish(rating) ? 'success' : 'info', signal);
    } catch (error) {
      if (!shouldUnpublish(stars(row))) throw error;
      if (!retrying.has(key)) {
        await record(key, 'تقييم سلة #' + row.id + ' · ' + stars(row) + ' من 5',
          'تعذّر تأكيد إلغاء النشر. ستُعاد المحاولة تلقائيًا.', 'warning');
      }
      failure ||= error;
      if (signal.aborted || [401,403,429].includes(error.status)) break;
    }
  }
  if (failure) throw failure;
}

// A previously seen review may be absent from the paginated feed.
async function reconcilePriorFourStars(token, prefix, signal) {
  const prior = await notifications(new URLSearchParams({
    select:'dedupe_key', source:'eq.salla_review', severity:'eq.info',
    dedupe_key:'like.' + prefix + '*', title:'like.* · 4 من 5',
    updated_at:'gte.' + new Date(Date.now() - 7 * day).toISOString(), limit:'10',
  }), null, signal);
  for (const {dedupe_key:key} of prior) {
    const id = key.startsWith(prefix) && idOf(key.slice(prefix.length));
    if (!id) continue;
    let data;
    try {
      ({data} = await sallaRequest(token, 'feedbacks/' + id, 'GET', undefined, signal));
    } catch (error) {
      if (error.status !== 404) throw error;
      await record(key, 'تقييم سلة #' + id, 'لم يعد التقييم متاحًا في سلة للتحقق من النشر.', 'info', signal);
      continue;
    }
    if (idOf(data?.id) !== id || !inScope(data)) throw new Error('Unexpected prior review');
    if (stars(data) === 5) {
      await record(key, 'تقييم سلة #' + id + ' · 5 من 5', 'بقيت حالة النشر كما هي.', 'info', signal);
    } else {
      await reviewPage(token, [data], prefix, signal, false);
    }
  }
}

export async function syncSallaReviews({merchant, accessToken, event, scope}) {
  const store = idOf(merchant);
  if (!store || store !== process.env.SALLA_MERCHANT_ID) return {status:403};
  const prefix = 'salla-review:' + store + ':';
  const health = prefix + 'status';
  try {
    const token = process.env.SALLA_REVIEW_ACCESS_TOKEN || accessToken || await getSallaAccessToken();
    if (!token) throw new Error('Review connection unavailable');
    const signal = AbortSignal.timeout(event ? 7000 : 14000);
    const id = idOf(event?.review_id ?? event?.feedback_id ?? event?.review?.id ?? event?.id);
    if (id) {
      const {data} = await sallaRequest(token, 'feedbacks/' + id, 'GET', undefined, signal);
      if (idOf(data?.id) !== id) throw new Error('Unexpected feedback id');
      await reviewPage(token, [data], prefix, signal, false);
    } else {
      // Salla's review.added example has product and order IDs but no feedback ID.
      // Also reconcile store and shipping ratings, including missed webhook deliveries.
      const start = new Date(Math.max(enabledAt, Date.now() - 7 * day) + 3 * 3600000).toISOString().slice(0,10);
      for (let page = 1; page <= 20; page++) {
        const query = new URLSearchParams({start_date:start, page:String(page), per_page:'50'});
        const list = await sallaRequest(token, 'feedbacks?' + query, 'GET', undefined, signal);
        if (!Array.isArray(list.data)) throw new Error('Unexpected feedback list');
        await reviewPage(token, list.data, prefix, signal, true);
        if (!list.data.length || page >= Number(list.pagination?.totalPages ?? list.pagination?.total_pages ?? 1)) break;
        if (page === 20) throw new Error('Incomplete review scan');
      }
      if (!event) {
        await reconcilePriorFourStars(token, prefix, signal);
        await ensureReviewHook(accessToken, prefix).catch(()=>console.warn('salla_review_hook_unavailable'));
        const permission = process.env.SALLA_REVIEW_ACCESS_TOKEN ? 'unknown' : scope;
        const message = permission === 'read' ? 'صلاحية التقييمات للقراءة فقط. يتطلب إلغاء النشر reviews.read_write.'
          : permission === 'write' ? 'اكتمل الفحص بصلاحية قراءة التقييمات وتعديلها.' : 'اكتمل فحص التقييمات الجديدة.';
        await record(health, 'متابعة تقييمات سلة', message, permission === 'read' ? 'warning' : 'success', signal, true);
      }
    }
    return {status:200};
  } catch (error) {
    const denied = [401,403].includes(error.status);
    const message = denied ? 'رفضت سلة الوصول للتقييمات. تحقّق من صلاحية reviews.read_write وأعد ربط التطبيق.'
      : 'تعذّر استكمال فحص التقييمات. ستُعاد المحاولة تلقائيًا.';
    await record(health, 'متابعة تقييمات سلة', message, 'warning', undefined, true).catch(()=>{});
    console.warn('salla_review_sync_failed', error.status || 'unconfirmed');
    return {status:503};
  }
}
