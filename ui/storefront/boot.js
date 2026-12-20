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
  const points=()=>load('advpro-product-points','salla-product-points.js');
  if(w.location.origin!=='https://advanced-pro.com')return points();
  if(w.advproHeader)return;
  load('advpro-account-menu','salla-account-menu.js?v=2');
  w.advproProductReady=points;
  if(/\/p\d+\/?$/.test(w.location.pathname)||d.querySelector('.product-single .product-form,.product-form .sticky-product-bar'))points();
  else try{if(w.salla?.url?.is_page?.('product.single'))points()}catch{}
  const style=d.createElement('style');
  style.textContent=__CHROME_CSS__;
  d.head.append(style);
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
    const path=w.location.pathname;
    const show=path==='/' || /\/page-\d+\/?$|^\/blog\/?$/.test(path) ||
      (/\/p\d+\/?$/.test(path) && w.innerWidth>=1024);
    if(!show){
      notice.remove();
      links.remove();
      return;
    }
    if(last!==path){
      last=path;
      for(const a of links.children){
        if(a.pathname===path || (a.href.endsWith('/products') && /\/p\d+\/?$/.test(path)))a.setAttribute('aria-current','page');
        else a.removeAttribute('aria-current');
      }
    }
    if(header.previousElementSibling!==notice)header.before(notice);
    const menu=header.querySelector('.site-header__mainmenu');
    if(menu && menu.previousElementSibling!==links)menu.before(links);
  }
  w.advproHeader=mount;
  w.matchMedia?.('(min-width:1024px)').addEventListener?.('change',mount);
  mount();
  if(d.readyState==='loading')d.addEventListener('DOMContentLoaded',mount,{once:true});
})();
