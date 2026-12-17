export const infoPages = {
  status: {
    title: 'حالة الخوادم',
    eyebrow: 'مراقبة الخدمة',
    description: 'فحص مباشر لاتصال بوابة الاستعلام بقاعدة الطلبات. تُفحص سلة عند استعلام الطلب، وتخضع الخدمات الخارجية لمراقبة مستقلة.',
    body: `<section class="status-overview" aria-live="polite"><span class="info-icon">◉</span><div><h2 data-health-result>جارٍ فحص حالة الخدمة…</h2><p>آخر فحص: <time data-health-checked>لم يكتمل بعد</time></p></div></section><section><h2>مكونات الخدمة</h2><div class="status-components"><div><span>◈</span><strong>بوابة الاستعلام والتسليم</strong><small data-component="portal">جارٍ الفحص</small></div><div><span>▤</span><strong>اتصال قاعدة الطلبات</strong><small data-component="database">جارٍ الفحص</small></div><div><span>↻</span><strong>مزامنة طلبات سلة</strong><small>تُفحص مباشرة عند الاستعلام</small></div><div><span>◇</span><strong>حماية الجلسات والأجهزة</strong><small>مفعّلة</small></div></div></section><button class="info-action" type="button" data-health-refresh>↻ تحديث الفحص الآن</button>`,
  },
  'privacy-security': {
    title: 'جمع البيانات والخصوصية',
    eyebrow: 'سياسات البوابة',
    description: 'البيانات اللازمة للتحقق من الطلب وحماية الوصول.',
    body: `<section id="data"><span class="info-icon">▤</span><h2>البيانات التي نجمعها</h2><p>يُستخدم رقم الطلب للتحقق من طلب سلة المرتبط بالبوابة. وتُستخدم إشارات الجهاز والجلسة للتحقق من الوصول وحماية الاشتراك.</p></section><section id="encryption"><span class="info-icon">◈</span><h2>تشفير الخزنة والقفل التلقائي</h2><p>لا تُعرض بيانات الاشتراك قبل اكتمال التحقق من الجهاز. تبقى عمليات الكشف مقيدة بمسار التوثيق الآمن.</p></section><section><span class="info-icon">◇</span><h2>توثيق الجهاز</h2><p>يرتبط الوصول بالجهاز والمتصفح الموثّقين لحماية الاشتراك.</p></section><section id="privacy"><span class="info-icon">◉</span><h2>الحد من مشاركة البيانات</h2><p>عند عدم تطابق الجهاز، تعرض البوابة وصفًا عامًا للجهاز الموثّق فقط، دون رقم جوال المالك أو بريده أو عنوان IP.</p></section><p class="info-note">لا تطلب بوابة الاستعلام بيانات بطاقتك البنكية.</p>`,
  },
  'terms-warranty': {
    title: 'الشروط والضمان',
    eyebrow: 'سياسات البوابة',
    description: 'حقوق المشتري وضوابط استخدام بوابة التسليم.',
    body: `<p class="info-note">تظهر حالة الضمان ومدته المعتمدتان داخل صفحة الطلب بعد التحقق من الجهاز.</p><section id="terms"><span class="info-icon">01</span><h2>شروط الاستخدام</h2><p>أدخل رقم الطلب الوارد في فاتورة سلة، وأكمل تحقق الجهاز لعرض تفاصيل التسليم. لا تشارك رمز الوصول أو بيانات الاشتراك مع الآخرين.</p></section><section id="warranty"><span class="info-icon">02</span><h2>سياسة الضمان والاستبدال</h2><p>تظهر حالة الضمان ومدته المعتمدتان داخل صفحة الطلب بعد التحقق. عند وجود مشكلة، استخدم بوابة الدعم واذكر رقم الطلب.</p></section><section id="rules"><span class="info-icon">03</span><h2>قواعد التفعيل ونقل الجهاز</h2><p>يرتبط الطلب بجهاز ومتصفح موثّقين. إذا تغيّر جهازك، قد تتاح فرصة نقل واحدة بعد تأكيد آخر 4 أرقام من الجوال المسجل في سلة.</p></section>`,
  },
  support: {
    title: 'الدعم الفني',
    eyebrow: 'مركز المساعدة',
    description: 'جهّز رقم طلبك ثم تواصل معنا عبر قناة الدعم المتاحة.',
    body: `<p class="info-note">انسخ رقم الطلب من فاتورة سلة قبل التواصل. لا ترسل كلمة مرورك أو رمز الوصول.</p><section><span class="info-icon">↗</span><h2>طلب مراجعة</h2><p>أدخل رقم الطلب لتجهيز رسالة الدعم.</p><label for="supportOrder">رقم الطلب</label><input id="supportOrder" data-support-order inputmode="numeric" maxlength="30" placeholder="رقم الطلب"><a class="info-action" data-support-whatsapp href="https://wa.me/" target="_blank" rel="noopener">التواصل عبر واتساب ←</a></section><section><h2>الأسئلة الشائعة</h2><details><summary>أين أجد رقم الطلب؟</summary><p>تجده في فاتورة سلة أو رسالة تأكيد الشراء.</p></details><details><summary>تأخر وصول الطلب، ماذا أفعل؟</summary><p>افتح بوابة الاستعلام برقم الطلب، ثم أرسل الرقم للدعم إذا استمرت المشكلة.</p></details><details><summary>كيف أنقل الاشتراك إلى جهاز آخر؟</summary><p>قد تتاح فرصة نقل واحدة بعد تأكيد آخر 4 أرقام من الجوال المسجل في سلة، وفق حالة طلبك.</p></details><details><summary>ماذا لو انتهت مهلة الخزنة؟</summary><p>أعد التحقق من الطلب والجهاز. إن تعذر الوصول، أرسل رقم الطلب للدعم.</p></details><details><summary>ما الفرق بين البوابات؟</summary><p>بوابة الاستعلام تعرض حالة الطلب وتوجهك إلى بوابة التسليم المناسبة لمنتجك.</p></details></section>`,
  },
};
