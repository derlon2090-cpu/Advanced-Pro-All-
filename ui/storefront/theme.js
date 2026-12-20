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
    gemini:'/p688666046', chatgpt:'/اشتراكات-الذكاء-الاصطناعي/c1079559716',
    discord:'/إشتراكات-ديسكورد/c1167741861', snap:'/اشتراكات-سناب-بلس/c964390468',
    xbox:'/إشتراكات-قيم-باس/c433067611', crunchyroll:'/اشتراكات-كرانشي-رول/c299711742'
  };
  const sections = {};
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
  sections.home=block('home',__HOME__);
  sections.about=block('about',__ABOUT__);
  sections.notice=block('notice',__NOTICE__);
  const links=document.createElement('nav');
  links.className='ap-links';
  links.setAttribute('aria-label','روابط المتجر');
  for (const [id,title] of Object.entries({home:'الرئيسية',services:'الأقسام',products:'المنتجات',about:'من نحن',faq:'الأسئلة الشائعة',contact:'تواصل معنا'})) {
    const a=document.createElement('a');
    a.textContent=title;
    a.href='#'+id;
    a.onclick=e=>{e.preventDefault();go(id)};
    links.append(a);
  }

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
    if (/\/p\d+\/?$/.test(location.pathname) && one('.product-form')) window.advproProductReady?.();
    const main=one('main#main-content'), header=one('.site-header');
    const home=location.pathname==='/' && main && header && one(homeBlocks,main);
    if (!home){
      document.body.removeAttribute('data-ap-home');
      for (const el of [...Object.values(sections),links]) if(el.isConnected)el.remove();
      reviews(null);
      return;
    }
    if (!sections.home.isConnected) main.prepend(sections.home);
    if (!sections.about.isConnected) main.append(sections.about);
    if (!sections.notice.isConnected) header.before(sections.notice);
    if (!links.isConnected) one('.site-header__mainmenu',header)?.before(links);
    if (!sections.products.isConnected) sections.home.after(sections.products);
    document.body.setAttribute('data-ap-home','');
    reviews(one('.s-testimonials .scroll-carousel__track',main));
  }
  let queued=false;
  new MutationObserver(()=>{
    if (queued) return;
    queued=true;
    requestAnimationFrame(()=>{queued=false;sync()});
  }).observe(document.body,{childList:true,subtree:true});
  window.addEventListener('pageshow',sync);
  window.addEventListener('popstate',sync);
  sync();
})();
