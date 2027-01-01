import { attemptGoogleForwardingConfirmation, revealInboundPayload } from './inbound-verification.js';

const gmail = value => {
  const email = String(value || '').trim().toLowerCase();
  return /^[^\s@]+@(gmail|googlemail)\.com$/.test(email) ? email : null;
};
const result = (code, body) => ({code, body});
const failure = message => result(502,{message});
const success = manual => result(200,{ok:true,status:'confirmed',manual});

export function publicConfirmations(response) {
  if (!response.ok) return null;
  return response.items.map(({email,confirmed_at,confirmed_by})=>({email,confirmed_at,manual:Boolean(confirmed_by)}));
}

async function existing(db, email) {
  const response = await db('gmail_forwarding_confirmations?' + new URLSearchParams({
    select:'confirmed_by',email:'eq.'+email,limit:'1',
  }));
  if (!response.ok) throw new Error('Confirmation lookup failed');
  return (await response.json())[0];
}

// Only use the stored message for the address. Never take an arbitrary email
// from the client or update every mailbox forwarding to the same destination.
export async function confirmForwarding(db, messageId, {manual=false, admin, verify=attemptGoogleForwardingConfirmation}={}) {
  try {
    const filter = 'id=eq.'+encodeURIComponent(messageId)+'&message_type=eq.forwarding_confirmation';
    const found = await db('inbound_verification_messages?select=id,source_gmail,target_account_email,message_type,encrypted_payload,auto_confirm_status,confirmed_at&'+filter+'&limit=1');
    if (!found.ok) return failure('تعذر قراءة رسالة التأكيد. أعد المحاولة.');
    const [row] = await found.json();
    if (!row || row.message_type!=='forwarding_confirmation') return result(404,{message:'انتهت صلاحية الرسالة أو لم تعد متاحة. حدّث القائمة.'});
    const email = gmail(row.source_gmail || row.target_account_email);
    if (!email) return result(409,{message:'لم نتمكن من تحديد حساب Gmail المرسل. اطلب رسالة تأكيد جديدة من الحساب.'});
    if (row.auto_confirm_status==='confirmed'||row.confirmed_at) return success(false);
    const saved = await existing(db,email);
    if (saved) return success(Boolean(saved.confirmed_by));
    if (manual) {
      if (!admin) return result(403,{message:'يتطلب التسجيل حساب إدارة موثّقًا.'});
      const write = await db('gmail_forwarding_confirmations?on_conflict=email',{
        method:'POST',headers:{Prefer:'resolution=ignore-duplicates,return=minimal'},
        body:JSON.stringify({email,confirmed_by:admin}),
      });
      if (!write.ok) return failure('تعذر حفظ تأكيد التوجيه. أعد المحاولة.');
      const persisted = await existing(db,email);
      return persisted ? success(Boolean(persisted.confirmed_by)) : failure('تعذر التحقق من حفظ التأكيد.');
    }
    const payload = revealInboundPayload(row);
    const confirmation = await verify(payload.confirmationUrl || payload.confirmation_link);
    const confirmed = confirmation.status==='confirmed';
    const update = await db('inbound_verification_messages?'+filter+'&confirmed_at=is.null&auto_confirm_status=neq.confirmed&select=id',{
      method:'PATCH',headers:{Prefer:'return=representation'},
      body:JSON.stringify({auto_confirm_status:confirmation.status,auto_confirm_http_status:confirmation.httpStatus,
        ...(confirmed ? {confirmed_at:new Date().toISOString()} : {})}),
    });
    if (!update.ok) return failure('تعذّر حفظ نتيجة التحقق. حدّث القائمة قبل إعادة المحاولة.');
    const changed = await update.json();
    if (confirmed && changed.length===1) return success(false);
    const concurrent = await existing(db,email);
    if (concurrent) return success(Boolean(concurrent.confirmed_by));
    if (!changed.length) return result(409,{message:'تغيّرت حالة الرسالة. حدّث القائمة للتحقق.'});
    return result(200,{ok:false,status:confirmation.status,httpStatus:confirmation.httpStatus});
  } catch {
    return failure('تعذّر الاتصال بسجل تأكيدات Gmail. أعد المحاولة.');
  }
}
