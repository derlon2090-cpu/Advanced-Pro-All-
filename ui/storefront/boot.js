(() => {
  const d=document, w=window;
  function load(id,file){
    if(d.getElementById(id))return;
    const script=d.createElement('script');
    script.id=id;
    script.fetchPriority='high';
    script.src='https://advpro.app/lib/'+file;
    d.head.append(script);
  }
  const points=()=>load('advpro-product-points',__POINTS_FILE__);
  if(w.location.origin!=='https://advanced-pro.com')return points();
  if(w.advproHeader)return;
  load('advpro-account-menu',__MENU_FILE__);
  w.advproProductReady=points;
  if(/\/p\d+\/?$/.test(w.location.pathname)||d.querySelector('.product-single .product-form,.product-form .sticky-product-bar'))points();
  else try{if(w.salla?.url?.is_page?.('product.single'))points()}catch{}
  const style=d.createElement('style');
  style.textContent=__CHROME_CSS__;
  d.head.append(style);
  d.fonts?.load('700 15px APCairo','أ').catch(()=>{});
  const notice=d.createElement('div');
  notice.id='ap-notice';
  notice.dir='rtl';
  notice.innerHTML=__NOTICE__;
  const links=d.createElement('nav');
  links.className='ap-links';
  links.setAttribute('aria-label','روابط المتجر');
  for(const [text,url] of [['الرئيسية','/'],['المنتجات','/products'],['الأكثر مبيعًا','/products?source=sales'],['من نحن','/من-نحن/page-2036645964'],['المدونة','/blog']]){
    const a=d.createElement('a');
    a.textContent=text;
    a.href=url;
    links.append(a);
  }
  let last;
  function mount(){
    const header=d.querySelector('.site-header');
    if(!header)return;
    const path=w.location.pathname.replace(/\/$/,'')||'/';
    // Only the mobile product gallery has its own overlay navigation.
    if(/\/p\d+$/.test(path) && w.innerWidth<1024){
      notice.remove();
      links.remove();
      return;
    }
    const active=path==='/products' && new URLSearchParams(w.location.search).get('source')==='sales'
      ? '/products?source=sales'
      : /\/(?:[pc]\d+|search)$/.test(path) ? '/products'
      : path.startsWith('/blog/') ? '/blog' : path;
    if(last!==active){
      last=active;
      for(const a of links.children){
        if(a.href===w.location.origin+active)a.setAttribute('aria-current','page');
        else a.removeAttribute('aria-current');
      }
    }
    if(header.previousElementSibling!==notice)header.before(notice);
    const menu=header.querySelector('.site-header__mainmenu');
    if(menu && menu.previousElementSibling!==links)menu.before(links);
  }
  w.advproHeader=mount;
  w.addEventListener?.('popstate',mount);
  w.navigation?.addEventListener('currententrychange',mount);
  w.matchMedia?.('(min-width:1024px)').addEventListener?.('change',mount);
  mount();
  // Salla can replace the entire header before the full theme arrives.
  if(d.body){
    const observer=new MutationObserver(()=>{
      if(w.advproThemeReady)return observer.disconnect();
      if(!notice.isConnected || !links.isConnected && w.innerWidth>=1024)mount();
    });
    observer.observe(d.body,{childList:true,subtree:true});
  }
  if(d.readyState==='loading')d.addEventListener('DOMContentLoaded',mount,{once:true});
})();
