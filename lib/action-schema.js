const fields = (...names) => Object.fromEntries(names.flatMap(n => String(n).split(/\s+/)).filter(Boolean).map(name => [name, 'value']));
const object = shape => ({ object:shape });
const list = item => ({ list:item });
const toggle = object(fields('enabled message'));

export const adminActionSchemas = Object.freeze({
  record_existing_gmail_confirmation:fields('emailAccountId confirmedManually'),
  save_crunchyroll_profiles:{ emailAccountId:'value', pins:list('value') },
  unban_admin_login:fields('banId'), mark_admin_security_alerts_read:{}, mark_notifications_read:{},
  unlock_security_cooldown:fields('orderId'), reset_phone_verification_lock:fields('orderId'),
  test_system_health:{}, reparse_gmail_forwarding:fields('messageId'), confirm_gmail_forwarding:fields('messageId'),
  create_manual_order:{ manualOrder:object(fields('order_number customer_name customer_phone customer_email product_name service_type account_mode status admin_note duration_days has_warranty warranty_days starts_at sallaProductId')) },
  send_renewal_reminder:fields('orderId'),
  save_renewal_settings:{ settings:object({ renewal_reminders_enabled:'value', renewal_reminder_days:list('value') }) },
  save_loyalty_settings:{ settings:object({ review_bonus_points:'value', points_reward_tiers:list(object(fields('id points amount'))) }) },
  save_mapping:{ mapping:object(fields('salla_product_id product_title service_type auth_mode portal_type tier_type renewal_scope duration_days has_warranty warranty_days acknowledgment_text renewal_url renewal_discount_code loyalty_points')) },
  save_delivery_estimate:{ settings:object(fields('default_delivery_estimate')) },
  save_referral_settings:{ settings:object(fields('referral_coupon_type referral_coupon_amount referral_coupon_expiry_days')) },
  save_operational_settings:{ settings:object({ ...fields('maintenance_enabled maintenance_message banner_active banner_message'), maintenance_config:object({home:toggle,anime:toggle,vault:toggle,office:toggle,gpt:toggle,warranty:toggle,loyalty:toggle}), service_notices:object({crunchyroll:toggle,chatgpt:toggle}) }) },
  save_settings:{ settings:object(fields('banner_active banner_message auto_assignment_paused support_whatsapp salla_review_url renewal_store_url crunchyroll_portal_url chatgpt_portal_url default_delivery_estimate maintenance_enabled maintenance_message upsell_enabled upsell_title upsell_description upsell_url upsell_duration_minutes digest_email referral_coupon_enabled referral_coupon_target referral_coupon_code referral_coupon_discount_label referral_coupon_type referral_coupon_amount referral_coupon_expiry_days renewal_reminders_enabled renewal_reminder_days')) },
  check_imap_encryption:fields('accountId'),
  test_imap_connection:fields('accountId'),
  connect_imap:fields('accountId appPassword'),
  verify_imap_credentials:fields('email appPassword'),
  disconnect_imap:fields('accountId'),
  save_imap_settings:{ emailAccountId:'value', settings:object(fields('imap_host imap_user imap_password imap_port')) },
  reset_crunchyroll_seats:fields('emailAccountId sessionsRemoved'),
  reset_crunchyroll_seat:fields('emailAccountId orderId sessionsRemoved'),
  save_account_mode:{ emailAccountId:'value', settings:object(fields('account_mode')) },
  save_account_expiry:{ emailAccountId:'value', settings:object(fields('subscription_expires_at')) },
  test_totp_secret:fields('emailAccountId totpSecret'), save_totp_secret:fields('emailAccountId totpSecret'),
  generate_shared_rotation_password:fields('emailAccountId'),
  sync_shared_rotation_password:fields('emailAccountId newPassword version providerUpdated'),
  save_crunchyroll_cohort_rotation:fields('emailAccountId newPassword providerUpdated sessionsRevoked'),
  rotate_crunchyroll_master:fields('emailAccountId newPassword rotateExpiredPins'),
  rotate_password_notify:fields('emailAccountId newPassword'),
  bulk_import:{ bulk:object(fields('entries storeId serviceType accountMode durationDays credentialScope maxSlots')) },
  archive_expired:{}, archive_order:fields('orderId reason'), restore_order:fields('orderId'),
  archive_email_account:fields('emailAccountId reason'), confirm_password_rotation:fields('emailAccountId'),
  delete_email_account:fields('emailAccountId'),
});

const orderFields = names => fields(`orderNumber ${names}`);
export const orderActionSchemas = Object.freeze({
  cancel:orderFields('orderId reason'), suspend:orderFields('orderId reason'), activate:orderFields('orderId reason'),
  activate_with_account:orderFields('orderId reason accountId'), expire:orderFields('orderId reason'),
  extend_days:orderFields('orderId reason days expiresAt'), reset_device_lock:orderFields('orderId reason'),
  reset_stream_screen:orderFields('orderId reason'), grant_approval_window:orderFields('orderId reason'),
  grant_tv_self_reset:orderFields('orderId reason'), unlock_crunchyroll_device:orderFields('orderId reason'),
  clear_strikes:orderFields('orderId reason'), reassign_account:orderFields('orderId reason accountId'),
});
export const troubleshootActionSchemas = Object.freeze({
  missing_code:fields('token'), credentials:fields('token'), replace:fields('token'),
});

function validate(value, schema, path) {
  if (schema === 'value') return null;
  if (schema?.list) {
    if (!Array.isArray(value)) return path;
    for (let i=0;i<value.length;i++) { const error=validate(value[i],schema.list,`${path}[${i}]`); if(error)return error; }
    return null;
  }
  if (schema?.object) return validateObject(value,schema.object,path);
  return path;
}
function validateObject(value, shape, path) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return path;
  for (const [key, child] of Object.entries(value)) {
    if (!Object.hasOwn(shape,key)) return `${path}.${key}`;
    const error=validate(child,shape[key],`${path}.${key}`);
    if (error) return error;
  }
  return null;
}
export function validateActionBody(body, schemas) {
  if (!body || typeof body !== 'object' || Array.isArray(body) || typeof body.action !== 'string' || !Object.hasOwn(schemas,body.action)) return 'action';
  return validateObject(body,{action:'value',...schemas[body.action]},'body');
}
