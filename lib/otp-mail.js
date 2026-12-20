const domain = /^[^@\s<>]+@(?:[\w-]+\.)*crunchyroll\.com$/i;
export function trustedSender(envelope, author, results) {
  if (!domain.test(envelope) || !domain.test(author)) return false;
  if (!results) return true;
  const checks = results.toLowerCase().split(';').filter(x=>/\b(spf|dkim)=/.test(x));
  return checks.length > 0 && checks.every(x=>/\b(spf|dkim)=pass\b/.test(x)) &&
    checks.some(x=>/(?:header\.[di]|smtp\.mailfrom)=(?:[^\s;]*@)?(?:[\w-]+\.)*crunchyroll\.com(?=\s|;|$)/.test(x));
}

const forbidden = /(?:reset|forgot(?:ten)?|change[d]?|update[d]?|recover|verify|confirm|delete|cancel)[\s_/-]*(?:(?:your|the|my|account|crunchyroll|a|new)[\s_/-]+)*(?:password|e-?mail|account|subscription|membership)|(?:password|e-?mail(?: address)?|account)[\s_/-]+(?:(?:has been|was|is) )?(?:reset|changed|updated|deleted|verification|recovery)|billing|(?:تغيير|تعديل|تأكيد|تحديث|التحقق من|نسيت|استعادة|إعادة تعيين|إعادة ضبط|حذف|إلغاء)\s+(?:عنوان )?(?:كلم[ةه] (?:المرور|السر)|بريد|البريد|الحساب|العضوية|الاشتراك)|الفوترة|الفواتير/i;
const clean = value => value.replace(/https?:\S+/gi,'').replace(/[<>]/g,'').trim().slice(0,120);
export function classifyOtpMail({subject='',text='',html=''}) {
  const body = (text+'\n'+html.replace(/<\/(?:p|div|tr|li)>|<br\s*\/?>/gi,'\n').replace(/<[^>]*>/g,' '))
    .normalize('NFKC').replace(/&nbsp;|&#160;/gi,' ').replace(/[ \t]+/g,' ').replace(/\r/g,'');
  const field = labels => clean(body.match(new RegExp('(?:^|\\n) *(?:'+labels+') *[:：]?\\s*([^\\n]+)','i'))?.[1] || '');
  const data = {reported_device_os:field('device(?:\\s*/\\s*os)?|operating system|os|الجهاز|نظام التشغيل|نوع الجهاز'),
    reported_location:field('location|الموقع|الموقع الجغرافي') || [field('city|المدينة'),field('country|الدولة')].filter(Boolean).join(', ')};
  if (forbidden.test([subject,body,html.replace(/%2[fF]|%20/g,' ')].join('\n')))
    return {...data,kind:'forbidden_account_action',subject:clean(subject).replace(/\b\d{4,10}\b/g,'***')};
  const ignore = {kind:'ignored_other'};
  if (/^(?:(?:new|successful|confirmed) (?:login|sign[ -]?in)(?: to your (?:crunchyroll )?account)?|new device (?:has )?(?:logged|signed) in|تم تسجيل الدخول(?: إلى حسابك)?(?: بنجاح)?|تسجيل دخول جديد ناجح)[.!]?$/i.test(subject.trim()) && data.reported_device_os && data.reported_location) {
    const time=field('time|date|الوقت|التاريخ');
    return {...data,kind:'login_confirmed',...(Number.isFinite(Date.parse(time)) ? {confirmed_at:new Date(time).toISOString()} : {})};
  }
  const flat=(subject+' '+body).replace(/\s+/g,' ');
  const arabic=flat.match(/تسجيل الدخول لمرة واحدة هو\s*[:：]?\s*(\d{6})\s+حدثت محاولة تسجيل دخول من الموقع التالي\s*[:：]?\s*قريب\s+([^،,]{1,70}[،,]\s*[a-z]{2})\s+(.{1,90}?)\s+لإكمال تسجيل الدخول إلى حسابك في Crunchyroll،?\s*يرجى إدخال الكود\s*\((\d{6})\)\s*في حقل كود الدخول لمرة واحدة/i);
  if (arabic && arabic[1]===arabic[4]) return {kind:'login_otp',otp_code:arabic[1],
    reported_device_os:clean(arabic[3]),reported_location:clean(arabic[2])};
  if (!/^(?:(?:your )?(?:crunchyroll )?(?:log[ -]?in|sign[ -]?in|one[ -]?time (?:login|sign-in)) code(?: for crunchyroll)?|(?:رمز|كود) (?:تسجيل )?الدخول(?: (?:إلى |الخاص بك في )?crunchyroll)?)[.!]?$/i.test(subject.trim())) return ignore;
  const codes = new Set([...body.matchAll(/(?:\b(?:login|log in|sign[- ]?in|one[- ]time|verification) code|(?:كود|رمز) (?:تسجيل )?الدخول)(?: is| هو)?[\s:：-]+([A-Z0-9]{6,8})(?![\w])/gi)].map(m=>m[1]));
  if (!codes.size) for (const m of body.matchAll(/^\s*(\d{6})\s*$/gm)) codes.add(m[1]);
  const [otp_code] = codes;
  if (codes.size!==1 || !/\d/.test(otp_code) || !data.reported_device_os || !data.reported_location) return ignore;
  return {...data,kind:'login_otp',otp_code};
}
