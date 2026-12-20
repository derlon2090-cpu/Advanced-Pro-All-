import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { storefrontConfig } from '../lib/storefront-config.js';
import { storefrontBalance } from '../lib/storefront-balance.js';

test('menu checks the account, mobile and recent order before returning only the balance', async t => {
  const secret = process.env.DEVICE_BINDING_SECRET;
  process.env.DEVICE_BINDING_SECRET = 'fixture';
  t.after(() => {
    if (secret == null) delete process.env.DEVICE_BINDING_SECRET;
    else process.env.DEVICE_BINDING_SECRET = secret;
  });
  const request = {method:'POST', headers:{origin:'https://advanced-pro.com','content-type':'application/json',
    'x-vercel-forwarded-for':'127.0.0.1'},body:{customerId:'123',mobile:'0500000000',orders:[456]}};
  const headers = {};
  const response = {setHeader(k,v){headers[k]=v},status(code){this.code=code;return this},json(data){return data}};
  let points = 0, matched = true, reads = 0;
  const db = async path => {
    if (path === 'rpc/take_public_rate_limit') return Response.json(true);
    if (path.startsWith('orders?')) {
      assert.ok(path.includes('loyalty_phone=eq.966500000000'));
      assert.ok(path.includes('customers.salla_customer_id=eq.123'));
      assert.ok(path.includes('salla_order_id.in.(456)'));
      return Response.json(matched ? [{id:1}] : []);
    }
    assert.equal(path,'rpc/loyalty_balance');
    reads++;
    return Response.json(points);
  };
  let remote = false;
  const run = () => storefrontBalance(request,response,db,async (order,id,phone) =>
    remote && order === '456' && id === '123' && phone === '966500000000');
  assert.deepEqual(await run(),{points:0});
  assert.equal(headers['Cache-Control'],'private, no-store');
  points = 25;
  assert.deepEqual(await run(),{points:25});
  matched = false;
  assert.deepEqual(await run(),{points:null});
  assert.equal(response.code,403);
  remote = true;
  points = 0;
  assert.deepEqual(await run(),{points:0});
  request.body.orders = [];
  await run();
  assert.equal(response.code,400);
  request.headers.origin = 'https://other.example';
  await run();
  assert.equal(response.code,403);
  assert.equal(reads,3);
});

const boot = readFileSync(new URL('../public/salla-points-widget.js', import.meta.url),'utf8');
const js = readFileSync(new URL('../public/lib/salla-product-points.js', import.meta.url),'utf8');
test('store chrome is ready before the menu download and product points load on demand',()=>{
  assert.ok(Buffer.byteLength(boot)<6000);
  for(const pathname of ['/','/about/page-123','/blog','/product/p123','/products','/snap/c123','/search']){
    const nodes=[], scripts=[], menu={before:x=>{menu.previousElementSibling=x}};
    const header={before:x=>{header.previousElementSibling=x},querySelector:()=>menu};
    const document={
      head:{append:x=>{nodes.push(x);if(x.src)scripts.push(x)}},
      getElementById:id=>nodes.find(x=>x.id===id),
      createElement:()=>({children:[],append(x){this.children.push(x)},remove(){},
        set href(value){this.url=new URL(value,'https://advanced-pro.com').href},get href(){return this.url},
        setAttribute(k,v){this[k]=v},removeAttribute(k){delete this[k]}}),
      querySelector:s=>s==='.site-header'?header:null
    };
    const events={};
    const window={innerWidth:1280,location:{origin:'https://advanced-pro.com',pathname},
      navigation:{addEventListener:(name,fn)=>{events[name]=fn}},
      addEventListener:(name,fn)=>{events[name]=fn}};
    runInNewContext(boot,{document,window,URLSearchParams});
    assert.equal(scripts[0].id,'advpro-account-menu');
    assert.match(nodes.find(x=>x.textContent)?.textContent,/\.store-footer\{background:#081e3b/);
    if(pathname.endsWith('/p123'))assert.equal(scripts.length,2);
    else{
      assert.equal(scripts.length,1);
      assert.equal(header.previousElementSibling.id,'ap-notice');
      assert.equal(menu.previousElementSibling.children.length,5);
    }
    const links=menu.previousElementSibling;
    for(const [path,search,title] of [
      ['/products','?source=latest','المنتجات'],
      ['/products','?sort=desc&source=sales','الأكثر مبيعًا'],
      ['/snap/c123/','','المنتجات'],['/search','?q=test','المنتجات'],
      ['/product/p123','','المنتجات'],['/','','الرئيسية']
    ]){
      Object.assign(window.location,{pathname:path,search});
      if(path==='/')events.popstate();
      else events.currententrychange();
      assert.equal(menu.previousElementSibling,links);
      assert.deepEqual(links.children.filter(a=>a['aria-current']).map(a=>a.textContent),[title]);
    }
    window.location.pathname='/product/p123';
    window.advproProductReady();
    window.advproProductReady();
    assert.equal(scripts.length,2);
    assert.match(scripts[1].src,/^https:\/\/advpro\.app\/lib\/salla-product-points\.js\?v=[a-f0-9]{12}$/);
    assert.match(scripts[0].src,/salla-account-menu\.js\?v=[a-f0-9]{12}$/);
  }
});
test('Salla menu resolves nested orders and delayed profile before showing the balance', async () => {
  const menu = readFileSync(new URL('../ui/salla-account-menu.js',import.meta.url),'utf8');
  const badge = {dataset:{}};
  const noop = () => {};
  const document = {
    body:{nodeType:1,closest:noop,querySelectorAll:()=>[]},head:{append:noop},
    createElement:()=>({}),addEventListener:noop,querySelector:()=>true,querySelectorAll:()=>[badge]
  };
  let sent;
  const window = {addEventListener:noop,salla:{
    config:{get:key=>key==='user'?{id:321,type:'user',mobile:'05***'}:null},
    order:{fetch:async()=>({data:{orders:{data:[{order:{id:456,reference_id:'#987'}}]}}})},
    profile:{info:async()=>({data:{data:{id:321,mobile:{number:'+966 50 000 0000'}}}})}
  }};
  let restore;
  window.addEventListener = (name,fn)=>{if(name==='pageshow') restore=fn};
  let removed;
  const sessionStorage = {
    getItem:()=>JSON.stringify({owner:'321',balance:50,until:Date.now()+240000}),
    removeItem:key=>{removed=key}
  };
  runInNewContext(menu,{window,document,sessionStorage,location:{origin:'https://advanced-pro.com'},
    MutationObserver:class {observe(){}},AbortController,setTimeout:noop,clearTimeout:noop,
    fetch:async (_,opts)=>{sent=JSON.parse(opts.body);return Response.json({points:35})}});
  restore();
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(removed,'advpro-verified-points-v1');
  assert.deepEqual(sent,{customerId:'321',mobile:'966500000000',orders:['456','987']});
  assert.equal(badge.textContent,'35 نقطة');
});
function config(env={}, origin='https://advanced-pro.com'){
  const headers={};
  const response={
    setHeader(k,v){headers[k]=v},
    status(code){this.code=code;return this},
    end(){return this.code},
    json(data){return {headers,data}},
  };
  return storefrontConfig({method:'GET',headers:{origin}},response,env);
}
test('storefront config limits origin, normalizes settings and omits secrets',()=>{
  const {data,headers}=config({SALLA_POINTS_UNIT:'0',SALLA_POINTS_EXCLUDED_IDS:'123, 24',SECRET:'private'});
  assert.equal(data.currencyUnit,1);
  assert.deepEqual(data.excludedProductIds,['123','24']);
  assert.equal(headers['Access-Control-Allow-Origin'],'https://advanced-pro.com');
  assert.match(headers['Cache-Control'],/s-maxage=300/);
  assert.equal(JSON.stringify(data).includes('private'),false);
  assert.equal(config({},'https://advanced-pro.com.example.org'),403);
  assert.ok(Buffer.byteLength(js)<6000);
});

test('home, category and search grids never receive the detail badge, even with a buy form',()=>{
  for(const pathname of ['/','/category/c1079559716','/search']){
    for(const page of [false,undefined]){
      let menu, reads=0, observers=0;
      const card={};
      runInNewContext(js,{
        window:{location:{origin:'https://advanced-pro.com',pathname},salla:{url:{is_page:()=>page}}},
        document:{getElementById:()=>null,head:{append:node=>{menu=node}},createElement:()=>({}),
          querySelector:selector=>['salla-add-product-button','.product-form','.add-to-cart'].includes(selector)?card:null},
        MutationObserver:class{constructor(){observers++}},
        fetch:()=>{reads++},setTimeout(){}
      });
      assert.equal(menu,undefined);
      assert.equal(reads,0);
      assert.equal(observers,0);
    }
  }
});
test('Salla can activate points after a same-document product navigation only once',async()=>{
  const window={location:{pathname:'/'},salla:{url:{is_page:()=>false}}};
  let reads=0;
  runInNewContext(js,{
    window,document:{querySelector:()=>null},setTimeout(){},
    fetch:async()=>{reads++;return {ok:true,json:async()=>({enabled:false,excludedProductIds:[],pointsPerItem:5})}}
  });
  assert.equal(reads,0);
  const start=window.advproProductReady;
  window.location.pathname='/product/p123';
  start();
  start();
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(reads,1);
});

async function mount(options={},text='١٬٢٣٤٫٩٥ ر.س',failure){
  const state={};
  function element(tag){
    const node={style:{},append(){},setAttribute(){},attachShadow(){return this},getClientRects:()=>[{}]};
    if(tag==='b')state.number=node;
    return node;
  }
  const price={...element(),textContent:text};
  const quantity={value:1,addEventListener(type,fn){state.quantity=v=>{quantity.value=v;fn()}}};
  const button={getAttribute:()=>'123',before:root=>{state.root=root;root.isConnected=true}};
  const form={querySelector:q=>q==='salla-add-product-button'||q==='.sticky-product-bar'?button:null};
  const description={before:root=>{state.aboveDescription=true;button.before(root)}};
  const body={};
  let ready=failure!=='delayed';
  state.redraw=()=>{ready=true;state.mutate()};
  const location={pathname:'/product/p123'};
  state.leave=()=>{location.pathname='/';state.redraw()};
  runInNewContext(js,{
    AbortController,
    window:{location,salla:{url:{is_page:()=>false},product:{event:{onPriceUpdated:fn=>state.update=fn}}}},
    document:{body,getElementById:()=>state.root,createElement:element,createElementNS:element,
      querySelector:q=>!ready?null:failure==='sticky'&&q==='.product-form'?form:
        q==='.product__description'?description:q.includes('salla-add-product-button')?button:q.includes("quantity")?quantity:null,
      querySelectorAll:q=>ready&&q.includes('.total-price')?[price]:[]},
    getComputedStyle:()=>({backgroundColor:'rgb(0, 0, 0)'}),
    fetch:async()=>{
      if(failure==='offline')throw Error('offline');
      if(failure==='timeout')return new Promise(()=>{});
      if(failure==='malformed')return Response.json({});
      return {ok:true,json:async()=>({...config().data,pointsPerItem:null,...options})};
    },
    MutationObserver:class{
      constructor(fn){this.fn=fn}
      observe(target){
        if(target===body)state.mutate=this.fn;
        if(target===price)state.change=v=>{price.textContent=v;this.fn()};
      }
      disconnect(){}
    },
    requestAnimationFrame:fn=>fn(),setTimeout:(fn,ms)=>{if(ms<1000||failure==='timeout')fn()},clearTimeout(){},
  });
  await new Promise(resolve=>setImmediate(resolve));
  return state;
}
test('built widget survives unavailable config and missing or replaced product controls', async()=>{
  assert.equal((await mount(config().data,'','sticky')).aboveDescription,true);
  for(const failure of ['offline','timeout','malformed']){
    const widget=await mount({},'',failure);
    assert.equal(+widget.number.textContent,5);
    widget.quantity('٢');
    assert.equal(+widget.number.textContent,10);
  }
  const widget=await mount(config().data,'','delayed');
  assert.equal(widget.root,undefined);
  widget.redraw();
  const first=widget.root;
  widget.redraw();
  assert.equal(widget.root,first);
  first.isConnected=false;
  first.remove=()=>{};
  widget.redraw();
  assert.notEqual(widget.root,first);
  assert.equal(+widget.number.textContent,5);
  widget.root.remove=()=>{widget.root.isConnected=false};
  widget.leave();
  assert.equal(widget.root.isConnected,false);
});
test('fixed points follow quantity without requiring a visible price',async()=>{
  const w=await mount(config().data,'');
  assert.equal(+w.number.textContent,5);
  w.quantity('٣');
  assert.equal(+w.number.textContent,15);
});
test('Arabic decimal price, variant events, sale filter and DOM fallback',async()=>{
  const w=await mount({currencyUnit:2,pointsPerCurrency:3,includeSaleProducts:false});
  assert.equal(+w.number.textContent,1852);
  w.update({data:{price:{amount:21.9},regular_price:30}});
  assert.equal(w.root.style.display,'none');
  w.update({data:{price:11.9,is_on_sale:false}});
  assert.equal(w.root.style.display,'block');
  assert.equal(+w.number.textContent,17);
  w.change('٤٢٫٥٠');
  assert.equal(+w.number.textContent,63);
});
test('excluded, disabled, below minimum and fractional awards stay hidden',async()=>{
  assert.equal((await mount({excludedProductIds:[123]})).root,undefined);
  assert.equal((await mount({enabled:false})).root,undefined);
  assert.equal((await mount({minProductPrice:10},'9.99')).root.style.display,'none');
  assert.equal((await mount({currencyUnit:10},'2')).root.style.display,'none');
});
