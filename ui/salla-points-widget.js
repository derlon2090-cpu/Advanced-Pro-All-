(function start(){
 if(document.readyState==="loading")return document.addEventListener("DOMContentLoaded",start,{once:true})
 const d=document,s=window.salla,q=x=>d.querySelector(x),key='advpro-salla-points-root'
 if(window.location?.origin==='https://advanced-pro.com'&&!d.getElementById('advpro-account-menu')){
  const menu=d.createElement('script')
  menu.id='advpro-account-menu'
  menu.src='https://advpro.app/lib/salla-account-menu.js'
  d.head.append(menu)
 }
 const form=q('.product-form'),btn=form?.querySelector('salla-add-product-button')||q('salla-add-product-button')||q('.add-to-cart')
 let page
 try{page=s?.url?.is_page?.('product.single')}catch{}
 if(d.getElementById(key)||!page&&!form&&!btn?.matches('salla-add-product-button'))return
 const id=String(form?.querySelector('[name=product_id]')?.value||btn?.getAttribute('product-id')||form?.dataset.productId||location.pathname.match(/\/p(\d+)/)?.[1]||s?.config?.get?.('page.id')||'')
 const cache='advpro-points-v2'
 async function settings(){
  try{
   const a=JSON.parse(sessionStorage.getItem(cache))
   if(a?.until>Date.now())return a.data
  }catch{}
  const r=await fetch('https://advpro.app/api/public/lookup?action=storefront_points_config',{credentials:'omit'})
  if(!r.ok)return
  const data=await r.json()
  try{sessionStorage.setItem(cache,JSON.stringify({data,until:Date.now()+300000}))}catch{}
  return data
 }
 const num=x=>Number(String(x?.amount??x??'').replace(/[٠-٩]/g,c=>c.charCodeAt(0)-1632).replace(/٫/g,'.').replace(/[,٬\s]/g,'').match(/-?\d+(?:\.\d+)?/)?.[0])
 const visible=x=>x.getClientRects().length&&getComputedStyle(x).visibility!='hidden'
 const active=x=>[...d.querySelectorAll(x)].find(visible)
 const price=()=>active('.total-price')||active('.sale-price,[data-product-price]')||active('.product-single__price,.product-price,.price-wrapper')
 settings().then(c=>{
  if(!c?.enabled||c.excludedProductIds.map(String).includes(id)||d.getElementById(key))return
  const box=price()?.closest?.('.price-wrapper')||q('.price-wrapper')||price()
  if(!btn&&!box)return
  const el=t=>d.createElement(t),root=el('div'),bar=el('div'),style=el('style'),b=el('b'),label=el('span')
  root.id=key
  bar.dir='rtl'
  bar.setAttribute('role','status')
  const svg=t=>d.createElementNS('http://www.w3.org/2000/svg',t),icon=svg('svg'),star=svg('path')
  icon.setAttribute('viewBox','0 0 24 24')
  icon.setAttribute('aria-hidden','true')
  star.setAttribute('d','M12 3l3 6 6.5 1-4.8 4.6 1.2 6.4-5.9-3.1L6.1 21l1.2-6.4L2.5 10 9 9Z')
  icon.append(star)
  let bg=getComputedStyle(d.body).backgroundColor
  if(bg==='rgba(0, 0, 0, 0)')bg=getComputedStyle(d.documentElement).backgroundColor
  const [r,g,a]=bg.match(/\d+/g)||[]
  const light=bg==='rgba(0, 0, 0, 0)'||r*.3+g*.59+a*.11>145
  style.textContent=':host{display:block;min-width:0;width:100%}div{display:flex;align-items:center;gap:10px;margin:12px 0;padding:10px 12px;border-radius:14px;border:1px solid rgba(244,117,33,.25);backdrop-filter:blur(10px);font:500 14px/1.7 Tahoma,Arial;overflow-wrap:anywhere;background:'+(light?'#fff7efed;color:#29201d':'#101723db;color:#f4f5f7')+'}svg{box-sizing:border-box;flex:none;width:28px;height:28px;padding:4px;border-radius:9px;background:#f475211a;stroke:#F47521;stroke-width:1.75;stroke-linejoin:round;fill:none}b{font:800 16px Arial;font-variant-numeric:tabular-nums;transition:opacity .2s;color:'+(light?'#a23e08':'#ffab72')+'}'
  const [pre,post]=(c.pointsPerItem?'ستحصل على {points} نقاط ولاء عند الشراء':c.labelTemplate).split('{points}')
  label.textContent=pre
  label.append(b,post)
  bar.append(icon,label)
  root.attachShadow({mode:'open'}).append(style,bar)
  const anchor=form?.querySelector('.sticky-product-bar')||btn?.closest?.('.sticky-product-bar__quantity')||btn
  anchor?anchor.before(root):box.after(root)
  const quantity=q('salla-quantity-input,[name=quantity]')
  let timer,sale,unit
  function draw(){
   const p=price(),qty=num(quantity?.querySelector?.('input')?.value||quantity?.value)||1
   const raw=unit??num(p?.textContent?.trim()||p?.dataset?.productPrice||s?.product?.price)
   const value=unit==null&&p?.matches?.('.total-price')?raw:raw*qty
   const n=c.pointsPerItem?qty*c.pointsPerItem:Math.floor(value/c.currencyUnit*c.pointsPerCurrency)
   const off=sale??(!!active('.before-price,.sale-price,del.product-price')||s?.product?.is_on_sale)
   root.style.display=(c.pointsPerItem||value>=c.minProductPrice)&&n>=1&&Number.isFinite(n)&&(c.includeSaleProducts||!off)?'block':'none'
   if(b.textContent!=n){
    b.textContent=n
    b.style.opacity='.6'
    requestAnimationFrame(()=>b.style.opacity='1')
   }
  }
  draw()
  function later(){
   clearTimeout(timer)
   timer=setTimeout(draw,120)
  }
  if(quantity)new MutationObserver(later).observe(quantity,{attributes:true,attributeFilter:['value']})
  for(const type of ['change','input','changed','quantityChanged','click'])quantity?.addEventListener(type,later)
  if(c.pointsPerItem&&c.includeSaleProducts)return
  if(box)new MutationObserver(()=>{unit=null;later()}).observe(box,{childList:true,characterData:true,subtree:true,attributes:true})
  function listen(){window.salla?.product?.event?.onPriceUpdated?.(e=>{
   const x=e.data??e
   if(x.product_id&&id&&x.product_id!=id)return
   const v=num(x.price??x)
   if(Number.isFinite(v))unit=v
   sale=x.is_on_sale??(x.regular_price!=null?num(x.regular_price)>v:undefined)
   draw()
  })}
  if(s?.product?.event?.onPriceUpdated)listen()
  else d.addEventListener('salla::ready',listen,{once:true})
 }).catch(()=>{})
})()
