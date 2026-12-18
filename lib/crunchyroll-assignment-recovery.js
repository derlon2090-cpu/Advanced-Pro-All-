import { decryptPassword } from './account-credentials.js';

// The inventory RPC in older deployments cannot allocate a seat to an order
// that is already active. Reuse the existing atomic lifecycle action there.
export async function recoverActiveCrunchyrollAssignment(db, order) {
  if (!order?.id || !order.store_id || !order.order_number ||
      !['active', 'delivered'].includes(order.status) || order.payment_status !== 'paid' ||
      !['shared', 'private'].includes(order.requested_account_mode) ||
      !order.expires_at || Date.parse(order.expires_at) <= Date.now()) return { assigned:false };
  const params = new URLSearchParams({
    select:'id,account_mode,is_active,archived_at,integrity_status,operational_status,encrypted_connection,subscription_expires_at',
    store_id:`eq.${order.store_id}`, service_type:'eq.crunchyroll',
    order:'subscription_expires_at.asc', limit:'100',
  });
  const inventory = await db(`email_accounts?${params}`).catch(() => null);
  if (!inventory?.ok) return { assigned:false, unavailable:true };
  const accounts = await inventory.json().catch(() => []);
  let reason = accounts.length ? 'mode_mismatch' : 'inventory_missing';
  for (const account of accounts) {
    if (!account?.id || account.account_mode !== order.requested_account_mode) continue;
    reason = 'inventory_unavailable';
    if (account.is_active === false || account.archived_at ||
        !['healthy',null,undefined].includes(account.integrity_status) ||
        !['available',null,undefined].includes(account.operational_status)) continue;
    reason = 'term_mismatch';
    if (!account.subscription_expires_at || Date.parse(account.subscription_expires_at) < Date.parse(order.expires_at)) continue;
    reason = 'credentials_missing';
    if (!decryptPassword(account.encrypted_connection?.password)) continue;
    reason = 'capacity_unavailable';
    const action = await db('rpc/admin_order_lifecycle_action', { method:'POST', body:JSON.stringify({
      p_order_number:order.order_number, p_order_id:order.id, p_action:'reassign_account',
      p_account_id:account.id, p_reason:'تخصيص تلقائي لمقعد كرانشي رول بعد تعافي الطلب',
    }) }).catch(() => null);
    if (!action?.ok) return { assigned:false, unavailable:true };
    const result = await action.json().catch(() => null);
    if (result?.code === 'OK') return { assigned:true, accountId:result.account_id };
    if (!['ACCOUNT_UNAVAILABLE','INVALID_ACCOUNT'].includes(result?.code)) return { assigned:false, unavailable:true };
  }
  return { assigned:false, reason };
}
