const artwork = {
  records: '<rect x="4" y="3" width="16" height="18" rx="3"/><path d="M8 8h8m-8 4h8m-8 4h4"/><path class="accent" d="M16 16h.1"/>',
  vault: '<rect x="2" y="3" width="20" height="18" rx="3"/><circle cx="11" cy="12" r="4"/><path d="M11 8V6m0 12v-2m-4-4H5m12 0h-2m4-3v6"/><circle class="accent" cx="11" cy="12" r="1"/>',
  device: '<rect x="5" y="2" width="14" height="20" rx="3"/><path d="M10.5 18.5h3"/><path class="accent" d="m8.5 11 2.5 2.5 4.5-5"/>',
  private: '<path d="M12 2 3.5 5.5V11c0 5.3 4.1 9.3 8.5 11 4.4-1.7 8.5-5.7 8.5-11V5.5Z"/><circle class="accent" cx="12" cy="9.5" r="2.2"/><path class="accent" d="M8.5 15.3a3.8 3.8 0 0 1 7 0"/>',
  terms: '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Zm0 0v6h6M8 8h2m-2 4h8"/><path class="accent" d="m8 16 2 2 3-3"/>',
  warranty: '<path d="M12 2 3.5 5.5V11c0 5.3 4.1 9.3 8.5 11 4.4-1.7 8.5-5.7 8.5-11V5.5Z"/><path class="accent" d="m8 11.5 2.7 2.7L16 9"/>',
  transfer: '<rect x="2" y="3" width="8" height="13" rx="2"/><rect x="14" y="8" width="8" height="13" rx="2"/><path class="accent" d="M14 4h6m-2-2 2 2-2 2M10 20H4m2-2-2 2 2 2"/>',
  support: '<path d="M3 13v-2a9 9 0 0 1 18 0v5a5 5 0 0 1-5 5h-3"/><rect x="3" y="11" width="4" height="7" rx="1.5"/><rect x="17" y="11" width="4" height="7" rx="1.5"/><path class="accent" d="M11 21h3"/>',
  faq: '<path d="M21 11a9 9 0 0 1-12 8.5L3 21l1.4-5A9 9 0 1 1 21 11Z"/><path class="accent" d="M9.5 8.5a2.6 2.6 0 1 1 4 2.2c-1 .6-1.5 1-1.5 2.3m0 3h.01"/>',
  pulse: '<rect x="2" y="4" width="20" height="16" rx="4"/><path d="M5 12h3l2-5 4 10 2-5h3"/>',
  services: '<rect x="3" y="3" width="7" height="7" rx="2"/><rect x="14" y="3" width="7" height="7" rx="2"/><rect x="3" y="14" width="7" height="7" rx="2"/><rect class="accent" x="14" y="14" width="7" height="7" rx="2"/>',
  portal: '<rect x="2" y="4" width="20" height="16" rx="3"/><path d="M2 9h20M6 6.5h.01m3 0h.01"/><path class="accent" d="m9 14 2 2 4-4"/>',
  database: '<ellipse cx="12" cy="5.5" rx="8.5" ry="3.5"/><path d="M3.5 5.5v13a8.5 3.5 0 0 0 17 0v-13M3.5 12a8.5 3.5 0 0 0 17 0"/>',
  sync: '<path d="M20 4v5h-5M4 20v-5h5M4 9a8.5 8.5 0 0 1 14-3l2 3m0 6a8.5 8.5 0 0 1-14 3l-2-3"/>',
  lock: '<rect x="4" y="10" width="16" height="12" rx="3"/><path d="M7 10V7a5 5 0 1 1 10 0v3m-5 5v2"/>',
};

function icon(name) {
  if (!artwork[name]) throw new Error('Unknown information icon: ' + name);
  // Quick views can load new markup into a tab with an older stylesheet.
  return `<svg class="info-symbol" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="#ffab68" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${artwork[name]}</svg>`;
}

function heading(name, text) {
  return `<h2 class="info-heading"><span class="info-icon">${icon(name)}</span>${text}</h2>`;
}

export const infoPages = {
  status: {
    title: 'حالة الخوادم',
    eyebrow: 'مراقبة الخدمة',
    description: 'فحص مباشر لاتصال بوابة الاستعلام بقاعدة الطلبات. تُفحص سلة عند استعلام الطلب، وتخضع الخدمات الخارجية لمراقبة مستقلة.',
    body: `<section class="status-overview" aria-live="polite"><span class="info-icon">${icon('pulse')}</span><div><h2 data-health-result>جارٍ فحص حالة الخدمة…</h2><p>آخر فحص: <time data-health-checked>لم يكتمل بعد</time></p></div></section>
      <section>${heading('services', 'مكونات الخدمة')}<div class="status-components"><div>${icon('portal')}<strong>بوابة الاستعلام والتسليم</strong><small data-component="portal">جارٍ الفحص</small></div><div>${icon('database')}<strong>اتصال قاعدة الطلبات</strong><small data-component="database">جارٍ الفحص</small></div><div>${icon('sync')}<strong>مزامنة طلبات سلة</strong><small>تُفحص مباشرة عند الاستعلام</small></div><div>${icon('lock')}<strong>حماية الجلسات والأجهزة</strong><small>مفعّلة</small></div></div></section>
      <button class="info-action" type="button" data-health-refresh>${icon('sync')}<span>تحديث الفحص الآن</span></button>`,
  },
  'privacy-security': {
    title: 'جمع البيانات والخصوصية',
    eyebrow: 'سياسات البوابة',
    description: 'البيانات اللازمة للتحقق من الطلب وحماية الوصول.',
    body: `<section id="data">${heading('records', 'البيانات التي نجمعها')}<p>يُستخدم رقم الطلب للتحقق من طلب سلة المرتبط بالبوابة. وتُستخدم إشارات الجهاز والجلسة للتحقق من الوصول وحماية الاشتراك.</p></section>
      <section id="encryption">${heading('vault', 'تشفير الخزنة والقفل التلقائي')}<p>لا تُعرض بيانات الاشتراك قبل اكتمال التحقق من الجهاز. تبقى عمليات الكشف مقيدة بمسار التوثيق الآمن.</p></section>
      <section>${heading('device', 'توثيق الجهاز')}<p>يرتبط الوصول بالجهاز والمتصفح الموثّقين لحماية الاشتراك.</p></section>
      <section id="privacy">${heading('private', 'الحد من مشاركة البيانات')}<p>عند عدم تطابق الجهاز، تعرض البوابة وصفًا عامًا للجهاز الموثّق فقط، دون رقم جوال المالك أو بريده أو عنوان IP.</p></section><p class="info-note">لا تطلب بوابة الاستعلام بيانات بطاقتك البنكية.</p>`,
  },
  'terms-warranty': {
    title: 'الشروط والضمان',
    eyebrow: 'سياسات البوابة',
    description: 'حقوق المشتري وضوابط استخدام بوابة التسليم.',
    body: `<p class="info-note">تظهر حالة الضمان ومدته المعتمدتان داخل صفحة الطلب بعد التحقق من الجهاز.</p>
      <section id="terms">${heading('terms', 'شروط الاستخدام')}<p>أدخل رقم الطلب الوارد في فاتورة سلة، وأكمل تحقق الجهاز لعرض تفاصيل التسليم. لا تشارك رمز الوصول أو بيانات الاشتراك مع الآخرين.</p></section>
      <section id="warranty">${heading('warranty', 'سياسة الضمان والاستبدال')}<p>تظهر حالة الضمان ومدته المعتمدتان داخل صفحة الطلب بعد التحقق. عند وجود مشكلة، استخدم بوابة الدعم واذكر رقم الطلب.</p></section>
      <section id="rules">${heading('transfer', 'قواعد التفعيل ونقل الجهاز')}<p>يرتبط الطلب بجهاز ومتصفح موثّقين. إذا تغيّر جهازك، قد تتاح فرصة نقل واحدة بعد تأكيد آخر 4 أرقام من الجوال المسجل في سلة.</p></section>`,
  },
  support: {
    title: 'الدعم الفني',
    eyebrow: 'مركز المساعدة',
    description: 'جهّز رقم طلبك ثم تواصل معنا عبر قناة الدعم المتاحة.',
    body: `<p class="info-note">انسخ رقم الطلب من فاتورة سلة قبل التواصل. لا ترسل كلمة مرورك أو رمز الوصول.</p>
      <section>${heading('support', 'طلب مراجعة')}<p>أدخل رقم الطلب لتجهيز رسالة الدعم.</p><label for="supportOrder">رقم الطلب</label><input id="supportOrder" data-support-order inputmode="numeric" maxlength="30" placeholder="رقم الطلب"><a class="info-action" data-support-whatsapp href="https://wa.me/966556915980" target="_blank" rel="noopener noreferrer">التواصل عبر واتساب ←</a></section>
      <section>${heading('faq', 'الأسئلة الشائعة')}<details><summary>أين أجد رقم الطلب؟</summary><p>تجده في فاتورة سلة أو رسالة تأكيد الشراء.</p></details><details><summary>تأخر وصول الطلب، ماذا أفعل؟</summary><p>افتح بوابة الاستعلام برقم الطلب، ثم أرسل الرقم للدعم إذا استمرت المشكلة.</p></details><details><summary>كيف أنقل الاشتراك إلى جهاز آخر؟</summary><p>قد تتاح فرصة نقل واحدة بعد تأكيد آخر 4 أرقام من الجوال المسجل في سلة، وفق حالة طلبك.</p></details><details><summary>ماذا لو انتهت مهلة الخزنة؟</summary><p>أعد التحقق من الطلب والجهاز. إن تعذر الوصول، أرسل رقم الطلب للدعم.</p></details><details><summary>ما الفرق بين البوابات؟</summary><p>بوابة الاستعلام تعرض حالة الطلب وتوجهك إلى بوابة التسليم المناسبة لمنتجك.</p></details></section>`,
  },
};
