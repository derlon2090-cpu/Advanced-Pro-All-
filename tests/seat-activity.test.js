import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {runInNewContext} from 'node:vm';
import {seatActivity,accessFilters,seatReportRows} from '../lib/seat-activity.js';
import {handleCustomerDossiers} from '../lib/customer-dossier-api.js';

const assigned_at='2025-12-31T19:00:00Z', at='2025-12-31T21:05:09Z';
const seat={assigned_at,profile_number:3,released_at:null};
const id='11111111-1111-4111-8111-111111111111';
const order={id,order_number:'000',service_type:'crunchyroll',product_name:'Crunchyroll',
  portal_access:[{occurred_at:at}],account_assignments:seat};
const history={audits:[{action:'approved',created_at:at},{action:'browser_login_attempt',created_at:at}]};

test('access query limits each order to the most recent accepted verification',()=>{
  const q=new URLSearchParams(accessFilters('account_assignments.orders.').slice(1));
  const key='account_assignments.orders.portal_access.';
  assert.equal(q.get(key+'limit'),'1');
  assert.equal(q.get(key+'order'),'occurred_at.desc');
  assert.match(q.get(key+'decision'),/trusted_strict_browser/);
  assert.doesNotMatch(q.get(key+'decision'),/blocked|reset|intent/);
});

test('portal access and OTP approval are distinct from confirmed provider login',()=>{
  const activity=seatActivity(seat,order,history);
  assert.equal(activity.profile,3);
  assert.equal(activity.confirmed_at,null);
  assert.equal(activity.service_at,null);
  const rows=seatReportRows(activity,true);
  assert.ok(rows.some(([key,value])=>key==='اسم الملف'&&value==='3 P'));
  assert.ok(!seatReportRows(activity,false).some(([key])=>key==='اسم الملف'));
  assert.equal(rows.find(([k])=>k.includes('للبوابة'))[1],'2026-01-01 00:05:09');
  assert.ok(rows.some(([key,value])=>key.includes('تم التأكيد')&&value==='2026-01-01 00:05:09'));
  assert.equal(seatActivity(seat,order,{}).code_received_at,null);
  assert.equal(seatActivity({...seat,email_account_id:'other'},order,{audits:[{action:'approved',created_at:at,metadata:{account_id:'wrong'}}]}).code_received_at,null);
  assert.equal(seatActivity({...seat,released_at:at},order,history),null);
  const old=seatActivity({...seat,assigned_at:'2026-01-02T00:00:00Z'},{...order,otp_confirmed_at:at},
    {audits:[{action:'login_confirmed',created_at:at}]});
  assert.equal(old.confirmed_at,null);
  assert.equal(old.portal_at,null);
});

test('mail timestamp, receipt, server confirmation and vault access remain separate',()=>{
  const entry={action:'login_confirmed',created_at:at,metadata:{confirmed_at:'2025-12-31T21:04:05Z',received_at:'2025-12-31T21:05:08Z'}};
  const result=seatActivity(seat,order,{audits:[{action:'crunchyroll_vault_consent',created_at:assigned_at},entry]});
  assert.equal(result.service_at,'2025-12-31T21:04:05.000Z');
  assert.equal(result.confirmed_at,'2025-12-31T21:05:09.000Z');
  assert.ok(result.vault_at);
  entry.metadata.confirmed_at=entry.metadata.received_at;
  assert.equal(seatActivity(seat,order,{audits:[entry]}).service_at,null);
});

test('dossier copy and print include the active seat and exact Riyadh time',async()=>{
  const db=async path=>{
    if(!path.startsWith('orders?'))return Response.json([]);
    assert.match(path,/portal_access.limit=1/);
    return Response.json([{...order,account_assignments:[{...seat,profile_number:1,released_at:at},seat]}]);
  };
  const res={status(code){this.code=code;return this},setHeader(){return this},json(v){this.body=v},send(v){this.html=v}};
  await handleCustomerDossiers({method:'GET',query:{orderId:id}},res,db);
  assert.equal(res.code,200);
  assert.match(res.body.official_text,/المقعد — 3/);
  assert.match(res.body.official_text,/2026-01-01 00:05:09/);
  await handleCustomerDossiers({method:'GET',query:{orderId:id,format:'print'}},res,db);
  assert.match(res.html,/سجل المقعد بتوقيت الرياض/);
  assert.match(res.html,/2026-01-01 00:05:09/);
  assert.match(res.html,/لم يصل تأكيد/);
});

test('inventory preserves profile gaps, order numbers and the report target after sorting',async()=>{
  const html=await readFile(new URL('../ui/admin-dashboard.html',import.meta.url),'utf8');
  new Function(html.split('<script>')[1].split('</script>')[0]);
  let clicked;
  const buttons=[];
  const cell={dataset:{},querySelectorAll(selector){
    if(selector!=='[data-seat-report]')return [];
    for(const m of this.innerHTML.matchAll(/data-seat-report="([^"]+)"/g))buttons.push({dataset:{seatReport:m[1]}});
    return buttons;
  }};
  const context={openDossier:v=>clicked=v,esc:String,cell,items:[4,1,3].map(n=>({...seat,profile_number:n,
    orders:{...order,id:'id-'+n,order_number:n===3?'000':String(n),bound_stream_device_type:'windows',bound_stream_device_name:n===3?'Windows 11 • Edge':'جهاز Windows'},
    activity:seatActivity({...seat,profile_number:n},order,history)}))};
  const code=html.slice(html.indexOf('const renewalWindow='),html.indexOf('const accountAvailable='))+html.slice(html.indexOf('function isStreamingOrder('),html.indexOf('function enhanceExistingAccountModes('));
  runInNewContext(code+";renderSeatList(cell,{service_type:'crunchyroll',max_slots:4},items)",context);
  assert.deepEqual(buttons.map(b=>b.dataset.seatReport),['id-1','id-3','id-4']);
  assert.match(cell.innerHTML,/#000/);
  assert.match(cell.innerHTML,/غير محجوز/);
  assert.match(cell.innerHTML,/تم التأكيد/);
  assert.doesNotMatch(cell.innerHTML,/جهاز Windows · (?:جهاز )?Windows/);
  assert.deepEqual([...cell.innerHTML.matchAll(/المقعد <bdi dir="ltr">(\d P)<\/bdi>/g)].map(m=>m[1]),['1 P','2 P','3 P','4 P']);
  assert.match(cell.innerHTML,/جهاز Windows 11 • Edge/);
  assert.equal(cell.innerHTML.match(/class="ap-seat-device"/g).length,3);
  const runtime=html.slice(html.indexOf('function enhanceInventoryDurationAndRuntime('),html.indexOf('function enhanceRotationFlags('));
  assert.match(runtime,/esc\(expiryText\)/);
  assert.doesNotMatch(runtime,/<details|تفاصيل الأجهزة|جهاز نشط من/);
  assert.match(cell.innerHTML,/2026-01-01 00:05:09/);
  buttons[1].onclick();
  assert.equal(clicked,'id-3');
});

test('opening another seat prevents a delayed report from replacing the new order',async()=>{
  const html=await readFile(new URL('../ui/admin-dashboard.html',import.meta.url),'utf8');
  const source=html.split('\n').find(line=>line.includes('async function openDossier('));
  const body={};
  const elements={apModalBody:body,apCopyDossier:{},apPrintDossier:{}};
  const pending=[];
  const context={
    openModal(){if(body.firstElementChild)body.firstElementChild.isConnected=false;body.firstElementChild={isConnected:true}},
    document:{getElementById:key=>elements[key]},api:()=>new Promise(resolve=>pending.push(resolve)),
    fmt:String,esc:String,verifiedDeviceLabel:()=>'',isStreamingOrder:()=>false,dossierSeatSection:()=>'',mountDossierLoyalty:()=>{},
  };
  runInNewContext(source,context);
  const first=context.openDossier('one'), second=context.openDossier('two');
  const report=(id,order_number)=>({order:{id,order_number},risk:{},logs:[],reference:id});
  pending[1](report('two','002'));await second;
  pending[0](report('one','001'));await first;
  assert.match(body.innerHTML,/#002/);
  assert.doesNotMatch(body.innerHTML,/#001/);
});

test('a confirmed receipt is scoped to the current assignment and preserves delivery and expiry times',()=>{
  const receipt={account_id:'parent',otp_delivered_at:at,otp_expires_at:'2025-12-31T21:07:09Z'};
  const target={...seat,email_account_id:'parent'};
  const snapshot={...order,seat_receipt:[receipt]};
  const activity=seatActivity(target,snapshot,{});
  assert.equal(Date.parse(activity.delivered_at),Date.parse(at));
  assert.equal(Date.parse(activity.code_expires_at),Date.parse(receipt.otp_expires_at));
  assert.equal(activity.confirmed_at,null);
  assert.ok(seatReportRows(activity,true).some(([label])=>label==='تم تأكيد الاستلام'));
  assert.equal(seatActivity({...target,email_account_id:'other'},snapshot,{}).delivered_at,null);
  assert.equal(seatActivity({...target,assigned_at:'2026-01-01T00:00:00Z'},snapshot,{}).delivered_at,null);
});
