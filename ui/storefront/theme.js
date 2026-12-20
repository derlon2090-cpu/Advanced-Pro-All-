// All template constants are bundled at build time. Never interpolate store or customer data into HTML.
(() => {
  if (location.origin !== 'https://advanced-pro.com' || document.getElementById('advpro-theme')) return;
  const one = (s, scope = document) => scope.querySelector(s);
  const style = document.createElement('style');
  style.id = 'advpro-theme';
  style.textContent = __NATIVE_CSS__;
  document.head.append(style);
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  const homeBlocks = '.s-block--products-slider,.s-block--custom-testimonials,.s-block--photos-slider,.s-block--fixed-banner';
  const services = {
    gemini:'/search?q=جيمني', chatgpt:'/search?q=ChatGPT',
    discord:'/إشتراكات-ديسكورد/c1167741861', snap:'/اشتراكات-سناب-بلس/c964390468',
    xbox:'/إشتراكات-قيم-باس/c433067611', crunchyroll:'/اشتراكات-كرانشي-رول/c299711742'
  };
  const sections = {};
  const guides = [
    ['about','من نحن','/من-نحن/page-2036645964'],
    ['gemini','مميزات جيمني برو','/مميزات-جيمني-برو/page-603902484'],
    ['subscriptions','سياسة الاشتراكات','/سياسة-الاشتراكات/page-1895871447'],
    ['refunds','سياسة الاستبدال والاسترجاع','/سياسة-الإستبدال-والإسترجاع/page-807047199'],
    ['blog','المدونة','/blog']
  ];
  // Keep the same destinations usable while Salla loads its footer menu.
  const quick = document.createElement('nav');
  quick.className='ap-quick';
  quick.setAttribute('aria-label','روابط مهمة');
  for (const [,title,url] of guides) {
    const link=document.createElement('a');
    link.textContent=title;
    link.href=url;
    quick.append(link);
  }
  function element(tag,cls,text){
    const node=document.createElement(tag);
    node.className=cls;
    if(text)node.textContent=text;
    return node;
  }
  // Keep Salla's published copy, links, comments and future blog entries intact.
  function guidePage(main){
    const path=location.pathname.replace(/\/$/,'');
    const guide=guides.find(([, ,url])=>path.endsWith(url.slice(url.lastIndexOf('/'))));
    if(!guide || !main)return;
    const [key]=guide;
    const blog=key==='blog';
    if(blog && document.readyState!=='complete')return;
    const wrap=one(blog?'.main-content:has(.blog-category__title)':'.content--single-page',main);
    const entry=wrap && one(blog?'.no-content-placeholder':'.content-entry',wrap);
    if(!entry || wrap.dataset.apGuide===key && one('.ap-guide-links',wrap))return;
    wrap.dataset.apGuide=key;
    for(const n of wrap.querySelectorAll('.ap-guide-links,.ap-toc,.ap-guide-action'))n.remove();
    const nav=element('nav','ap-guide-links');
    nav.setAttribute('aria-label','روابط سريعة');
    for(const [id,title,url] of guides){
      const link=element('a','',title);
      link.href=url;
      if(id===key)link.setAttribute('aria-current','page');
      nav.append(link);
    }
    entry.before(nav);
    if(blog)return;
    const headings=[];
    const normalize=s=>s.trim().replace(/[إأآ]/g,'ا').replace(/\s+/g,' ');
    const first=entry.firstElementChild;
    if(key==='refunds' && first && normalize(first.textContent)===normalize(guide[1])){
      first.classList.add('ap-duplicate-title');
    }
    for(const part of entry.children){
      const label=part.textContent.trim();
      if(!label)continue;
      const title=part.matches('h2') || (key==='subscriptions' && /^\d+\.\s/.test(label))
        || (key==='refunds' && /^[\u0600-\u06ff ]{2,14}[:：]/.test(label) && label.length<94 && !label.startsWith('مثال'));
      if(!title)continue;
      part.classList.add('ap-guide-heading');
      if(!part.matches('h2')){
        part.setAttribute('role','heading');
        part.setAttribute('aria-level','2');
      }
      headings.push(part);
    }
    if(headings.length>2){
      const toc=element('details','ap-toc');
      toc.append(element('summary','','في هذه الصفحة'));
      for(const target of headings){
        const button=element('button','',target.textContent.trim());
        button.type='button';
        button.onclick=()=>{
          toc.open=false;
          target.tabIndex=-1;
          target.focus({preventScroll:true});
          target.scrollIntoView({behavior:reduced.matches?'instant':'smooth'});
        };
        toc.append(button);
      }
      entry.before(toc);
    }
    const policy=key==='subscriptions' || key==='refunds';
    const action=element('a','ap-guide-action',policy?'تواصل مع الدعم':key==='gemini'?'تصفّح باقات جيمني':'تصفّح المنتجات');
    action.href=policy?'mailto:help.advancedpro@gmail.com':key==='gemini'?services.gemini:'/products';
    entry.after(action);
  }
  // Salla's keyword search includes unrelated products. Keep only named Go plans.
  async function chatPlans(e){
    if(e.ctrlKey || e.shiftKey || e.metaKey || !window.salla?.product?.fetch || !window.HTMLDialogElement)return;
    e.preventDefault();
    const panel=element('dialog','ap-plans');
    const close=element('button','','إغلاق ×');
    close.type='button';
    close.onclick=()=>panel.close();
    panel.dir='rtl';
    panel.setAttribute('aria-label','باقات ChatGPT Go');
    panel.append(close,element('h2','','باقات ChatGPT Go'));
    const state=element('p','','جارٍ تحميل الباقات…');
    state.setAttribute('role','status');
    panel.append(state);
    document.body.append(panel);
    panel.onclose=()=>panel.remove();
    panel.showModal();
    try{
      const results=await Promise.race([
        window.salla.product.fetch({source:'search',source_value:'ChatGPT',sourceValue:'ChatGPT',q:'ChatGPT'}),
        new Promise((_,reject)=>setTimeout(reject,7000))
      ]);
      if(!panel.open)return;
      const seen=new Set();
      for(const item of results.data){
        if(!/chatgpt\s*go|شات جي بي تي قو/i.test(item.name) || seen.has(item.id))continue;
        const url=new URL(item.url,location.origin);
        if(url.origin!==location.origin)continue;
        const link=element('a','');
        link.href=url.href;
        const thumb=item.image?.url;
        if(thumb?.startsWith('https://')){
          const img=element('img','');
          img.alt='';
          img.src=thumb;
          link.append(img);
        }
        link.append(element('span','',item.name),element('b','',item.is_out_of_stock?'نفدت الكمية':'عرض ←'));
        panel.append(link);
        seen.add(item.id);
      }
      if(!seen.size)throw Error('No Go products');
      state.remove();
    }catch{
      state.textContent='تعذّر عرض الباقات الآن.';
      const all=element('a','','تصفّح جميع المنتجات ←');
      all.href='/products';
      panel.append(all);
    }
  }
  function go(name) {
    const el = name === 'products' ? sections.products : name === 'contact' ? one('.store-footer')
      : one('#'+name,sections.home.shadowRoot) || one('#'+name,sections.about.shadowRoot);
    if (el) window.scrollBy({top:el.getBoundingClientRect().top - (one('.site-header__bar')?.offsetHeight || 72) - 12,
      behavior:reduced.matches ? 'instant' : 'smooth'});
  }
  function block(name, markup) {
    const host = document.createElement('div');
    host.dir = 'rtl';
    host.id = 'ap-'+name;
    const shadow = host.attachShadow({mode:'open'});
    const css = document.createElement('style');
    css.textContent = __SECTION_CSS__;
    const template = document.createElement('template');
    template.innerHTML = markup;
    shadow.append(css,template.content);
    for (const tile of shadow.querySelectorAll('[data-service]')) {
      const link = document.createElement('a');
      link.className = 'cat';
      link.dataset.service = tile.dataset.service;
      if(tile.dataset.service==='chatgpt')link.onclick=chatPlans;
      link.href = services[tile.dataset.service] || 'mailto:help.advancedpro@gmail.com?subject=' +
        encodeURIComponent('استفسار عن توفر ' + one('b',tile).textContent);
      link.append(...tile.childNodes);
      tile.replaceWith(link);
    }
    shadow.addEventListener('click',e=>{
      const a=e.target.closest('a[href^="#"]');
      if (a) {e.preventDefault(); go(a.hash.slice(1));}
    });
    return host;
  }
  function prepareHome(){
    sections.home=block('home',__HOME__);
    sections.about=block('about',__ABOUT__);
    // Let Salla rank the products and render current prices, stock and cart actions.
    sections.products=document.createElement('section');
    sections.products.id='ap-products';
    sections.products.setAttribute('aria-labelledby','ap-sales-title');
    const head=document.createElement('div');
    const heading=document.createElement('h2');
    heading.id='ap-sales-title';
    const accent=document.createElement('strong');
    accent.textContent='مبيعًا';
    heading.append('الأكثر ',accent);
    const more=document.createElement('a');
    more.href='/products?source=sales';
    more.textContent='عرض الكل';
    more.setAttribute('aria-label','عرض كل المنتجات الأكثر مبيعًا');
    head.append(heading,more);
    const sales=document.createElement('salla-products-list');
    sales.setAttribute('source','sales');
    sales.setAttribute('limit','4');
    sections.products.append(head,sales);
  }

  function showSections(event){
    if(document.body.hasAttribute('data-ap-home') && event.target.closest?.('[data-testid="mobile-bottom-bar-categories"]')){
      event.preventDefault();
      event.stopPropagation();
      go('services');
    }
  }
  document.addEventListener('click',showSections,true);

  // Scroll the original Salla testimonials, preserving all native content and controls.
  let currentTrack, interval;
  function reviews(track) {
    if (currentTrack===track) return;
    clearInterval(interval);
    currentTrack=track;
    if (!track) return;
    const carousel=track.closest('.scroll-carousel');
    const nav=one('.scroll-carousel__nav',carousel);
    if (!nav) return;
    const control=document.createElement('button');
    control.className='ap-pause';
    control.type='button';
    let paused=reduced.matches,hover=false,until=0;
    function label(){
      control.setAttribute('aria-label',paused?'تشغيل حركة التقييمات':'إيقاف حركة التقييمات');
      control.textContent=paused?'▶':'Ⅱ';
    }
    label();
    control.onclick=()=>{paused=!paused;label()};
    one('.ap-pause',nav)?.remove();
    nav.prepend(control);
    track.onmouseenter=()=>hover=true;
    track.onmouseleave=()=>hover=false;
    track.onpointerdown=()=>until=Date.now()+9000;
    interval=setInterval(()=>{
      if (!track.isConnected || paused || hover || document.hidden || Date.now()<until || track.matches(':focus-within')) return;
      const r=track.getBoundingClientRect();
      if (r.top>innerHeight || r.bottom<0 || track.children.length<2) return;
      const max=track.scrollWidth-track.clientWidth;
      if (max<3) return;
      const step=Math.abs(track.children[1].offsetLeft-track.children[0].offsetLeft);
      const left=Math.abs(track.scrollLeft);
      const dir=getComputedStyle(track).direction==='rtl'?-1:1;
      track.scrollTo({left:left>=max-3?0:dir*Math.min(max,left+step),behavior:reduced.matches?'instant':'smooth'});
    },4100);
  }
  function sync(){
    if (/\/p\d+\/?$/.test(location.pathname)) window.advproProductReady?.();
    const main=one('main#main-content'), header=one('.site-header');
    window.advproHeader?.();
    const footer=one('.store-footer__links');
    if(footer && !quick.isConnected && !one('a[href]',footer))footer.append(quick);
    guidePage(main);
    const home=location.pathname==='/' && main && header && one(homeBlocks,main);
    if (!home){
      document.body.removeAttribute('data-ap-home');
      for (const el of Object.values(sections)) if(el.isConnected)el.remove();
      reviews(null);
      return;
    }
    if (!sections.home)prepareHome();
    if (!sections.home.isConnected) main.prepend(sections.home);
    if (!sections.about.isConnected) main.append(sections.about);
    if (!sections.products.isConnected) sections.home.after(sections.products);
    document.body.setAttribute('data-ap-home','');
    reviews(one('.s-testimonials .scroll-carousel__track',main));
  }
  let queued=false;
  window.advproThemeReady=true;
  new MutationObserver(()=>{
    if (queued) return;
    if (!document.getElementById('ap-notice') && !/\/p\d+\/?$/.test(location.pathname)) window.advproHeader?.();
    queued=true;
    requestAnimationFrame(()=>{queued=false;sync()});
  }).observe(document.body,{childList:true,subtree:true});
  window.addEventListener('pageshow',sync);
  window.addEventListener('popstate',sync);
  sync();
})();
