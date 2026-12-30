const domain = /^[^@\s<>]+@(?:[\w-]+\.)*crunchyroll\.com$/i;
export function trustedSender(envelope, author, results, forwarded = false) {
  if (!domain.test(author) || (!forwarded && !domain.test(envelope))) return false;
  if (forwarded) return !results || /\bdkim=pass\b[^;]*\bheader\.d=(?:[\w-]+\.)*crunchyroll\.com\b/i.test(results);
  if (!results) return true;
  const checks = results.toLowerCase().split(';').filter(x=>/\b(spf|dkim)=/.test(x));
  return checks.length > 0 && checks.every(x=>/\b(spf|dkim)=pass\b/.test(x)) &&
    checks.some(x=>/(?:header\.[di]|smtp\.mailfrom)=(?:[^\s;]*@)?(?:[\w-]+\.)*crunchyroll\.com(?=\s|;|$)/.test(x));
}

const forbidden = /(?:reset|forgot(?:ten)?|change[d]?|update[d]?|recover|verify|confirm|delete|cancel)[\s_/-]*(?:(?:your|the|my|account|crunchyroll|a|new)[\s_/-]+)*(?:password|e-?mail|account|subscription|membership)|(?:password|e-?mail(?: address)?|account)[\s_/-]+(?:(?:has been|was|is) )?(?:reset|changed|updated|deleted|verification|recovery)|billing|(?:تغيير|تعديل|تأكيد|تحديث|التحقق من|نسيت|استعادة|إعادة تعيين|إعادة ضبط|حذف|إلغاء)\s+(?:عنوان )?(?:كلم[ةه] (?:المرور|السر)|بريد|البريد|الحساب|العضوية|الاشتراك)|الفوترة|الفواتير/i;
const clean = value => value.replace(/https?:\S+/gi,'').replace(/[<>]/g,'').trim().slice(0,120);
const htmlText = value => String(value || '').replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi,' ')
  .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi,' ')
  .replace(/<\/?(?:p|div|tr|li|td|th|br)\b[^>]*>/gi,'\n').replace(/<[^>]*>/g,' ')
  .replace(/&nbsp;|&#160;|&#xa0;/gi,' ').replace(/&#(\d+);/g,(_,n)=>String.fromCodePoint(Number(n)))
  .replace(/&#x([\da-f]+);/gi,(_,n)=>String.fromCodePoint(Number.parseInt(n,16)))
  .replace(/&(?:amp|lt|gt|quot|apos);/gi,x=>({'&amp;':'&','&lt;':'<','&gt;':'>','&quot;':'"','&apos;':"'"})[x.toLowerCase()]||x);
// Crunchyroll also prints a location and a client on consecutive lines, without
// field labels. Read only an explicit pair. Never infer either from the order.
function noticeDetails(body) {
  const lines=body.split('\n').map(line=>line.trim()).filter(Boolean);
  const pairs=new Map();
  for (let i=0;i+1<lines.length;i++) {
    const place=lines[i].match(/^(?:near|قريب(?: من)?|بالقرب من)\s+([^،,]{1,70}[،,]\s*[a-z]{2})$/i);
    if(!place)continue;
    const device=lines[i+1].replace(/^(?:device(?: name| type)?|platform|الجهاز|نوع الجهاز)\s*[:：]\s*/i,'');
    if(device.length>90 || /https?:|www\.|@|\d{3}[ -]?\d{3}/i.test(device))continue;
    if(!/^(?:crunchyroll(?: for)? )?(?:ios|ipados|iphone|ipad|macos|macintosh|android|windows|linux|ubuntu|chromeos|cros|tizen|webos|tv|tvos|apple tv|fire tv|google tv|smart tv|xbox|playstation|roku|chrome|safari|firefox|edge)\b/i.test(device))continue;
    const pair={reported_location:clean(place[1]),reported_device_os:clean(device)};
    pairs.set(JSON.stringify(pair).toLowerCase(),pair);
  }
  return pairs.size===1 ? pairs.values().next().value : null;
}

export function classifyOtpMail({subject='',text='',html=''}) {
  const body = (text+'\n'+htmlText(html))
    .normalize('NFKC').replace(/&nbsp;|&#160;/gi,' ').replace(/[\u200b-\u200f\u061c\u202a-\u202e\u2066-\u2069]/g,'')
    .replace(/[ \t]+/g,' ').replace(/\r\n?/g,'\n');
  const field = labels => clean(body.match(new RegExp('(?:^|\\n) *(?:'+labels+')(?=[:：\\s]) *[:：]?\\s*([^\\n]+)','i'))?.[1] || '');
  const data = {reported_device_os:field('device(?:\\s*/\\s*os| name| type| model)?|platform|operating system|os|اسم الجهاز|الجهاز|نظام التشغيل|نوع الجهاز'),
    reported_location:field('(?:approximate )?location|الموقع الجغرافي|الموقع التقريبي|الموقع') || [field('city|المدينة'),field('country|الدولة')].filter(Boolean).join(', ')};
  if (forbidden.test([subject,body,html.replace(/%2[fF]|%20/g,' ')].join('\n')))
    return {...data,kind:'forbidden_account_action',subject:clean(subject).replace(/\b\d{4,10}\b/g,'***')};
  const ignore = {kind:'ignored_other'};
  const title=subject.normalize('NFKC').replace(/[\u200e\u200f\u061c]/g,'').replace(/\s+/g,' ').trim();
  const subjectCode=title.match(/^Your Crunchyroll Sign-in Code:\s*(\d{6})$/i)?.[1];
  if(subjectCode && (!data.reported_device_os || !data.reported_location)){
    const pair=noticeDetails(body);
    const labeledPlace=data.reported_location.replace(/^(?:near|قريب(?: من)?|بالقرب من)\s+/i,'');
    if(pair && (!labeledPlace || labeledPlace===pair.reported_location) &&
      (!data.reported_device_os || data.reported_device_os===pair.reported_device_os))Object.assign(data,pair);
  }
  const success=/^(?:(?:new|successful(?: new)?|confirmed) (?:log[ -]?in|sign[ -]?in)(?: (?:to|on) your (?:crunchyroll )?account)?|new device (?:has )?(?:logged|signed) in|(?:تم تسجيل الدخول|تسجيل دخول جديد(?: ناجح)?)(?: إلى حسابك(?: (?:في|على) Crunchyroll)?)?(?: بنجاح)?)[.!]?$/i;
  if (success.test(title) && !/(?:\b\d{3}[ -]?\d{3}\b|one[ -]time (?:login )?code|لمرة واحدة|محاولة تسجيل دخول|login attempt|sign[ -]?in attempt|login failed|فشل تسجيل الدخول)/i.test(body)) {
    // Some notices list the location and client on separate lines without field names.
    if (!data.reported_device_os && !data.reported_location) {
      const pair=body.match(/(?:^|\n) *(?:قريب(?: من)?|near) +([^،,\n]{1,70}[،,] *[a-z]{2}) *\n+ *([^\n]{1,90}) *(?:\n|$)/i);
      if(pair){data.reported_location=clean(pair[1]);data.reported_device_os=clean(pair[2])}
    }
    if (!data.reported_device_os || !data.reported_location) return {...ignore,drop_reason:'device_or_location_missing'};
    const time=field('time|date|الوقت|التاريخ');
    return {...data,kind:'login_confirmed',...(Number.isFinite(Date.parse(time)) ? {confirmed_at:new Date(time).toISOString()} : {})};
  }
  const flat=(subject+' '+body).replace(/\s+/g,' ');
  const arabic=flat.match(/تسجيل الدخول لمرة واحدة هو\s*[:：]?\s*(\d{6})\s+حدثت محاولة تسجيل دخول من الموقع التالي\s*[:：]?\s*قريب\s+([^،,]{1,70}[،,]\s*[a-z]{2})\s+(.{1,90}?)\s+لإكمال تسجيل الدخول إلى حسابك في Crunchyroll،?\s*يرجى إدخال الكود\s*\((\d{6})\)\s*في حقل كود الدخول لمرة واحدة/i);
  if (arabic && subjectCode && (subjectCode!==arabic[1] || subjectCode!==arabic[4]))
    return {...ignore,drop_reason:'otp_code_conflict'};
  if (arabic && arabic[1]===arabic[4]) return {kind:'login_otp',otp_code:arabic[1],
    reported_device_os:clean(arabic[3]),reported_location:clean(arabic[2])};
  if (!/(?:log[ -]?in|sign[ -]?in|one[ -]?time|verification|security|تسجيل الدخول|رمز التحقق|كود الدخول)/i.test(subject)) return ignore;
  const codes = new Set([...body.matchAll(/(?:\b(?:login|log in|sign[- ]?in|one[- ]time|verification) code|(?:كود|رمز) (?:تسجيل )?الدخول)(?: is| هو)?[\s:：-]+(\d{3}[ -]?\d{3})(?!\d)/gi)].map(m=>m[1].replace(/[ -]/g,'')));
  if (!codes.size || subjectCode) for (const m of body.matchAll(/^\s*(\d{3}[ -]?\d{3})\s*$/gm)) codes.add(m[1].replace(/[ -]/g,''));
  if (subjectCode) {
    codes.add(subjectCode);
    if (codes.size!==1) return {...ignore,drop_reason:'otp_code_conflict'};
  }
  const [otp_code] = codes;
  if (codes.size!==1 || !/^\d{6}$/.test(otp_code)) return {...ignore,drop_reason:'otp_regex_miss'};
  if (!data.reported_device_os || !data.reported_location) return {
    ...ignore,drop_reason:'device_or_location_missing',code_parsed:true,
    ...(data.reported_device_os ? {missing_field:'location_missing'} :
      data.reported_location ? {missing_field:'device_missing'} : {})
  };
  return {...data,kind:'login_otp',otp_code};
}
