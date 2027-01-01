const timeout = 4000;
const portalTimeout = 4000;
const check = async (action, success) => {
  try { return success(await action()); } catch { return { ok:false, detail:'تعذر الاتصال' }; }
};

// The customer lookup depends on the orders database. Admin radar and edge
// checks remain in systemHealth, but must not turn a working lookup portal red.
export async function publicPortalHealth({ fetcher = fetch, now = Date.now() } = {}) {
  const url = process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const database = !url || !key || !process.env.DEVICE_BINDING_SECRET ? { ok:false, detail:'إعدادات الاستعلام غير مكتملة' } : await check(
    () => fetcher(`${url}/rest/v1/orders?select=id&limit=1`, {
      headers:{ apikey:key, authorization:`Bearer ${key}` }, signal:AbortSignal.timeout(portalTimeout),
    }),
    result => ({ ok:result.ok, detail:result.ok?'متصل':'تعذر قراءة قاعدة الطلبات' }),
  );
  return { ok:database.ok, checkedAt:new Date(now).toISOString(), checks:{ database } };
}

export async function systemHealth({ fetcher = fetch, now = Date.now() } = {}) {
  const url = process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const headers = { apikey:key, authorization:`Bearer ${key}` };
  const database = !url || !key ? { ok:false, detail:'قاعدة البيانات غير مهيأة' } : await check(
    () => fetcher(`${url}/rest/v1/stores?select=id&limit=1`, { headers, signal:AbortSignal.timeout(timeout) }),
    result => ({ ok:result.ok, detail:result.ok?'متصل':'رفض قاعدة البيانات' }),
  );
  const worker = await check(
    () => fetcher('https://anime.advpro.app/api/public/network-status', { method:'HEAD', redirect:'manual', signal:AbortSignal.timeout(timeout) }),
    result => ({ ok:result.status === 204 && result.headers.get('x-advpro-network-edge') === 'cloudflare',
      detail:result.status === 204 && result.headers.get('x-advpro-network-edge') === 'cloudflare' ? 'متصل' : 'تعذر إثبات اتصال Cloudflare' }),
  );
  const mail = !url || !key ? { ok:false, detail:'رادار البريد غير مهيأ' } : await check(
    async () => {
      const result = await fetcher(`${url}/rest/v1/email_accounts?select=health_checked_at,imap_fail_count,operational_status,imap_circuit_opened_at,last_imap_error&service_type=eq.crunchyroll&is_active=eq.true&archived_at=is.null&imap_app_password_enc=not.is.null&limit=500`,
        { headers, signal:AbortSignal.timeout(timeout) });
      if (!result.ok) return null;
      return result.json();
    },
    rows => {
      if (!rows) return { ok:false, detail:'تعذر قراءة حالة الرادار' };
      if (!rows.length) return { ok:false, detail:'لا توجد حسابات بريد مفعّلة' };
      // Idle mailboxes have no freshness deadline. Only a real scan can renew evidence.
      const ready=rows.filter(row=>row.operational_status!=='quarantined' && !row.imap_circuit_opened_at &&
        !row.last_imap_error && Number(row.imap_fail_count??0)===0 && Date.parse(row.health_checked_at)<=now).length;
      return {ok:ready>0,detail:ready? `${ready} من ${rows.length} جاهز للفحص عند طلب الرمز`:'لا يوجد بريد جاهز. راجع الربط في المخزون.',
        ready,total:rows.length};
    },
  );
  return { ok:database.ok && worker.ok && mail.ok, checkedAt:new Date(now).toISOString(), checks:{ database, worker, mail } };
}
