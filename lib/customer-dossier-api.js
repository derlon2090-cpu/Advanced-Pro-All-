import { createHash } from 'node:crypto';
import { seatCategories } from './crunchyroll-seat.js';

const uuid = value => /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(String(value || '')) ? String(value) : null;
const esc = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' })[char]);
const arabicDate = value => value ? new Intl.DateTimeFormat('ar-SA-u-ca-gregory',{ dateStyle:'medium', timeStyle:'medium', timeZone:'Asia/Riyadh' }).format(new Date(value)) : '—';
const one = value => Array.isArray(value) ? value[0] : value;

function riskFor(logs, order) {
  const violations = logs.filter(item => item.is_violation).length;
  const transferred = Number(order.free_resets_remaining) === 0 || logs.some(item => item.event_type === 'DEVICE_RESET_USED');
  if (violations >= 2 || logs.some(item => item.event_type === 'STRIKE_COOLDOWN')) return { level:'documented', label:'مخالف موثّق', score:Math.max(0,100-violations*25-(transferred?10:0)) };
  if (violations === 1 || transferred) return { level:'watch', label:'تنبيه متابعة', score:Math.max(45,100-violations*25-(transferred?10:0)) };
  return { level:'healthy', label:'ملتزم (سليم)', score:100 };
}

function canonicalReport(order, logs, tickets, extractedAt) {
  const customer=one(order.customers)||{}, assignment=one(order.account_assignments)||{}, account=one(assignment?.email_accounts)||{};
  return {
    order:{ id:order.id, number:order.order_number, customer_name:customer.name||'عميل أدفانسد برو', phone:order.customer_phone||null, email:order.customer_email||null, product:order.product_name||order.service_type, account_mode:account.account_mode||order.requested_account_mode||'shared', status:order.status, starts_at:order.starts_at, expires_at:order.expires_at, acknowledged_at:order.acknowledged_at, device:order.locked_device_name||null, streaming_device_category:order.bound_stream_device_type||null, streaming_device:order.bound_stream_device_name||null, country:order.registered_country_code||null, reset_remaining:Number(order.free_resets_remaining ?? 1) },
    evidence:logs.map(item=>({ id:item.id,type:item.event_type,title:item.event_title_ar,details:item.event_details_ar,device:item.device_info,ip:item.ip_address,country:item.country,violation:item.is_violation,at:item.created_at,source:item.source_ref })),
    tickets:tickets.map(item=>({ id:item.id,reason:item.reason,note:item.customer_note,status:item.status,evidence_image_url:item.evidence_image_url,evidence_image_hash:item.evidence_image_hash,at:item.created_at })),
    extracted_at:extractedAt,
  };
}

function officialText(report, risk, reference) {
  const o=report.order, violations=report.evidence.filter(item=>item.violation);
  const events=report.evidence.map(item=>`- ${arabicDate(item.at)}: ${item.title}${item.details?` — ${item.details}`:''}${item.violation?' [مخالفة موثقة]':''}`).join('\n');
  return `تقرير توثيق الخدمة الرسمي — بوابة أدفانسد برو | Advanced Pro\n`+
    `رقم الطلب: #${o.number}\nالعميل: ${o.customer_name}\nالخدمة: ${o.product||'—'} (${o.account_mode==='private'?'حساب خاص':'حساب مشترك'})\n`+
    `التفعيل: ${arabicDate(o.starts_at)}\nالانتهاء: ${arabicDate(o.expires_at)}\nإقرار الشروط: ${arabicDate(o.acknowledged_at)}\n`+
    `الجهاز الموثق: ${o.device||'لم يسجل اسم الجهاز'}\nرصيد نقل الجهاز: ${o.reset_remaining}/1\n`+
    (o.streaming_device_category ? `جهاز المشاهدة: ${seatCategories[o.streaming_device_category]} ${o.streaming_device||''}\n` : '')+
    `التصنيف السلوكي: ${risk.label} — ${risk.score}%\nعدد المخالفات الموثقة: ${violations.length}\n\nالسجل الزمني:\n${events||'- لا توجد أحداث مسجلة.'}\n\n`+
    `مرجع التحقق الرقمي: ${reference}\nتاريخ استخراج التقرير: ${arabicDate(report.extracted_at)}\n`+
    `هذا المرجع ناتج من SHA-256 لمحتوى التقرير المستخرج مباشرة من سجلات الخادم.`;
}

async function loadDetail(db, orderId) {
  const select='id,order_number,product_name,service_type,requested_account_mode,status,starts_at,expires_at,acknowledged_at,customer_phone,customer_email,locked_device_name,bound_stream_device_type,bound_stream_device_name,registered_country_code,free_resets_remaining,customers(name),account_assignments(email_accounts(mailbox_alias,account_mode))';
  const [orderRes,logsRes,ticketsRes]=await Promise.all([
    db(`orders?select=${select}&id=eq.${encodeURIComponent(orderId)}&limit=1`),
    db(`customer_evidence_logs?select=*&order_id=eq.${encodeURIComponent(orderId)}&order=created_at.asc,id.asc&limit=1000`),
    db(`compensation_requests?select=id,reason,customer_note,status,evidence_image_url,evidence_image_hash,created_at&order_id=eq.${encodeURIComponent(orderId)}&order=created_at.asc&limit=200`),
  ]);
  if(!orderRes.ok||!logsRes.ok||!ticketsRes.ok) throw new Error('تعذر تحميل ملف الأدلة الكامل.');
  const order=(await orderRes.json())[0];
  if(!order) return null;
  const logs=await logsRes.json(),tickets=await ticketsRes.json(),extractedAt=new Date().toISOString();
  const report=canonicalReport(order,logs,tickets,extractedAt);
  const fullHash=createHash('sha256').update(JSON.stringify(report)).digest('hex');
  const reference=`ADV-${fullHash.slice(0,16).toUpperCase()}`;
  const risk=riskFor(logs,order);
  return { order,logs,tickets,risk,reference,verification_hash:fullHash,extracted_at:extractedAt,official_text:officialText(report,risk,reference) };
}

function printHtml(dossier) {
  const o=dossier.order, customer=one(o.customers)||{}, account=one(one(o.account_assignments)?.email_accounts)||{};
  const rows=dossier.logs.map(item=>`<tr class="${item.is_violation?'violation':''}"><td>${esc(arabicDate(item.created_at))}</td><td>${esc(item.event_title_ar)}</td><td>${esc(item.event_details_ar||'—')}</td><td>${item.is_violation?'مخالفة شروط الاستخدام':'حدث موثّق'}</td></tr>`).join('');
  return `<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><title>ملف أدلة #${esc(o.order_number)}</title><style>@page{size:A4;margin:18mm}*{box-sizing:border-box}body{font-family:Tahoma,Arial;color:#111827;line-height:1.7;margin:0}.head{border-bottom:4px solid #ea580c;padding-bottom:14px;margin-bottom:20px}.brand{color:#ea580c;font-size:24px;font-weight:800}.meta{display:grid;grid-template-columns:repeat(2,1fr);gap:8px 18px;background:#f8fafc;padding:16px;border-radius:12px}.badge{display:inline-block;padding:4px 10px;border-radius:99px;background:#fff7ed;color:#c2410c;font-weight:700}table{width:100%;border-collapse:collapse;margin-top:18px;font-size:12px}th,td{border:1px solid #d1d5db;padding:8px;text-align:right;vertical-align:top}th{background:#111827;color:#fff}.violation td{background:#fff1f2}.footer{margin-top:24px;padding-top:12px;border-top:1px solid #d1d5db;font-size:11px}.hash{font-family:monospace;direction:ltr;text-align:left;word-break:break-all}@media print{button{display:none}}</style></head><body><div class="head"><div class="brand">بوابة أدفانسد برو | Advanced Pro</div><h1>تقرير التوثيق والأدلة الرسمي</h1><span class="badge">${esc(dossier.risk.label)} — ${dossier.risk.score}%</span></div><div class="meta"><div><b>رقم الطلب:</b> #${esc(o.order_number)}</div><div><b>العميل:</b> ${esc(customer.name||'عميل أدفانسد برو')}</div><div><b>الخدمة:</b> ${esc(o.product_name||o.service_type||'—')}</div><div><b>نوع الحساب:</b> ${account.account_mode==='private'?'خاص':'مشترك'}</div><div><b>التفعيل:</b> ${esc(arabicDate(o.starts_at))}</div><div><b>الانتهاء:</b> ${esc(arabicDate(o.expires_at))}</div><div><b>الجهاز الموثق:</b> ${esc(o.locked_device_name||'—')}</div><div><b>نقل الجهاز:</b> ${Number(o.free_resets_remaining??1)}/1</div></div><table><thead><tr><th>التاريخ والوقت</th><th>الحدث</th><th>التفاصيل</th><th>التصنيف</th></tr></thead><tbody>${rows||'<tr><td colspan="4">لا توجد أحداث.</td></tr>'}</tbody></table><div class="footer"><b>مرجع التحقق:</b> ${esc(dossier.reference)}<div class="hash">SHA-256: ${esc(dossier.verification_hash)}</div><div>استخرج من الخادم: ${esc(arabicDate(dossier.extracted_at))}</div><p>يتيح هذا المرجع التحقق من ثبات محتوى النسخة وقت استخراجها، ولا يشكل توقيعًا حكوميًا أو اعتمادًا من جهة دفع.</p></div><script>window.addEventListener('load',()=>setTimeout(()=>window.print(),250))</script></body></html>`;
}

export async function handleCustomerDossiers(request,response,db) {
  if(request.method!=='GET') return response.status(405).json({message:'الطريقة غير مسموحة.'});
  const orderId=uuid(request.query?.orderId);
  if(orderId){
    try{
      const dossier=await loadDetail(db,orderId);
      if(!dossier)return response.status(404).json({message:'ملف الطلب غير موجود.'});
      if(request.query?.format==='print')return response.status(200).setHeader('Content-Type','text/html; charset=utf-8').setHeader('Cache-Control','private, no-store').send(printHtml(dossier));
      return response.status(200).setHeader('Cache-Control','private, no-store').json(dossier);
    }catch(error){return response.status(502).json({message:error.message});}
  }
  const search=String(request.query?.search||'').trim().slice(0,120),filter=String(request.query?.filter||'all');
  const select='id,customer_id,order_number,product_name,service_type,requested_account_mode,status,starts_at,expires_at,acknowledged_at,customer_phone,customer_email,locked_device_name,bound_stream_device_type,bound_stream_device_name,registered_country_code,free_resets_remaining,customers(name)';
  const ordersRes=await db(`orders?select=${select}&order=created_at.desc&limit=500`);
  if(!ordersRes.ok)return response.status(502).json({message:'تعذر تحميل ملفات التوثيق.'});
  const orders=await ordersRes.json(),ids=orders.map(item=>item.id);
  const byOrder=new Map();
  const batches = [];
  for (let start = 0; start < ids.length; start += 100) batches.push(ids.slice(start, start + 100));
  try {
    await Promise.all(batches.map(async batch => {
      const query = `customer_evidence_logs?select=order_id,event_type,is_violation,created_at&order_id=in.(${batch.join(',')})&order=created_at.desc,id.desc&limit=500`;
      for (let offset = 0;; offset += 500) {
        const result = await db(query + '&offset=' + offset);
        if (!result.ok) throw new Error('تعذر تحميل سجل الأدلة.');
        const logs = await result.json();
        for (const item of logs) {
          const list = byOrder.get(item.order_id) || [];
          list.push(item);
          byOrder.set(item.order_id, list);
        }
        if (logs.length < 500) break;
      }
    }));
  } catch {
    return response.status(502).json({message:'تعذر تحميل سجل الأدلة.'});
  }
  const now=Date.now();
  const customerRisk = new Map();
  const levels = ['healthy', 'watch', 'documented'];
  const customerKeys = new Map();
  const dossiers = orders.map(({customer_id, ...order}) => {
    const customer = one(order.customers) || {}, items = byOrder.get(order.id) || [], risk = riskFor(items, order);
    const key = customer_id || order.id;
    customerKeys.set(order.id, key);
    customerRisk.set(key, Math.max(customerRisk.get(key) ?? 0, levels.indexOf(risk.level)));
    return {...order,customer_name:customer.name||'عميل أدفانسد برو',evidence_count:items.length,violation_count:items.filter(x=>x.is_violation).length,last_evidence_at:items[0]?.created_at||null,risk};
  });
  const summary = {total: dossiers.length, healthy: 0, watch: 0, documented: 0};
  for (const level of customerRisk.values()) summary[levels[level]]++;
  const rows=dossiers.filter(item=>{
    const haystack=`${item.order_number} ${item.customer_name} ${item.customer_phone||''} ${item.customer_email||''}`.toLowerCase();
    if(search&&!haystack.includes(search.toLowerCase()))return false;
    if(levels.includes(filter)&&levels[customerRisk.get(customerKeys.get(item.id))]!==filter)return false;
    if(filter==='violations'&&item.violation_count===0)return false;
    if(filter==='active'&&(!item.expires_at||Date.parse(item.expires_at)<=now))return false;
    if(filter==='expired'&&(!item.expires_at||Date.parse(item.expires_at)>now))return false;
    return true;
  });
  return response.status(200).setHeader('Cache-Control','private, no-store').json({dossiers:rows,summary});
}
