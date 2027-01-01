import test from 'node:test';
import assert from 'node:assert/strict';
import { blockForMaintenance, getMaintenanceMode, maintenanceAppliesTo, normalizeMaintenanceSettings } from '../lib/maintenance-mode.js';
import { insertUnknownSallaProduct, normalizeSallaProduct, upsertSallaProducts } from '../lib/salla-products.js';

test('maintenance blocks public APIs but excludes admin and Salla webhooks', () => {
  assert.equal(maintenanceAppliesTo('/api/public/lookup'), true);
  assert.equal(maintenanceAppliesTo('/api/public/track'), true);
  assert.equal(maintenanceAppliesTo('/api/public/system-settings'), false);
  assert.equal(maintenanceAppliesTo('/api/admin/operations'), false);
  assert.equal(maintenanceAppliesTo('/api/webhooks/salla'), false);
});

test('maintenance state is isolated by portal host and returns 503 only there', async () => {
  const previousUrl = process.env.SUPABASE_URL, previousKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  process.env.SUPABASE_URL = 'https://example.supabase.co';process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-key';
  const fetchImpl = async () => ({ ok: true, json: async () => [{ maintenance_config:{home:{enabled:false,message:'الرئيسية'},anime:{enabled:true,message:'صيانة الأنمي'},gpt:{enabled:false,message:'GPT'},warranty:{enabled:false,message:'الضمان'}} }] });
  const animeRequest={headers:{host:'anime.advpro.app'}};
  const homeRequest={headers:{host:'advpro.app'}};
  assert.equal((await getMaintenanceMode(animeRequest,fetchImpl)).enabled,true);
  assert.equal((await getMaintenanceMode(homeRequest,fetchImpl)).enabled,false);
  const output = { headers: {}, statusCode: 0, body: null };
  const response = { setHeader: (key, value) => { output.headers[key] = value; }, status: code => { output.statusCode = code; return response; }, json: body => { output.body = body; return response; } };
  assert.equal(await blockForMaintenance(animeRequest,response,fetchImpl), true);
  assert.equal(output.statusCode, 503);assert.equal(output.body.maintenance, true);assert.equal(output.body.message, 'صيانة الأنمي');
  if (previousUrl === undefined) delete process.env.SUPABASE_URL; else process.env.SUPABASE_URL = previousUrl;
  if (previousKey === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY; else process.env.SUPABASE_SERVICE_ROLE_KEY = previousKey;
});

test('maintenance remains usable before migration 017 through legacy banner fields', () => {
  const legacy=normalizeMaintenanceSettings({banner_active:true,banner_message:'تحديث سريع'});
  assert.equal(legacy.enabled,true);assert.equal(legacy.portals.home.enabled,true);assert.equal(legacy.portals.anime.message,'تحديث سريع');
  const dedicated=normalizeMaintenanceSettings({maintenance_enabled:false,maintenance_message:'حديث',banner_active:true});
  assert.equal(dedicated.enabled,false);assert.equal(dedicated.portals.gpt.enabled,false);
});

test('a new Salla order product is normalized and inserted with safe defaults', async () => {
  const calls = [];
  const db = async (path, options) => { calls.push({ path, options }); return { ok: true, json: async () => [{ id: 'created' }] }; };
  const item = { product: { id: 4421, name: 'Crunchyroll شهر', urls: { customer: 'https://salla.sa/p4421' } } };
  const normalized = normalizeSallaProduct(item);
  assert.equal(normalized.salla_product_id, '4421');assert.equal(normalized.service_type, 'crunchyroll');assert.equal(normalized.has_warranty, true);assert.equal(normalized.warranty_days, 30);
  const result = await insertUnknownSallaProduct(db, item);
  assert.equal(result.inserted, true);assert.equal(calls.length, 1);assert.match(calls[0].path, /salla_product_mappings/);
  const saved = JSON.parse(calls[0].options.body);assert.equal(saved.product_title, 'Crunchyroll شهر');assert.equal(saved.salla_product_url, 'https://salla.sa/p4421');
});

test('manual Salla sync refreshes title and URL without overwriting warranty policy', async () => {
  const calls = [];
  const db = async (path, options = {}) => {
    calls.push({ path, options });
    if (path.includes('select=salla_product_id')) return { ok: true, json: async () => [{ salla_product_id: '77' }] };
    return { ok: true, json: async () => [] };
  };
  assert.equal(await upsertSallaProducts(db, [{ id: 77, name: 'ChatGPT Plus', url: 'https://salla.sa/p77' }]), 1);
  const patchCall = calls.find(call => call.options.method === 'PATCH');
  const body = JSON.parse(patchCall.options.body);
  assert.equal(body.product_title, 'ChatGPT Plus');assert.equal(body.salla_product_url, 'https://salla.sa/p77');
  assert.equal('has_warranty' in body, false);assert.equal('warranty_days' in body, false);
});


test('loyalty maintenance is independent from home and escapes the custom message', async () => {
  const { portalFromRequest, maintenancePage } = await import('../lib/maintenance-mode.js');
  const portal = portalFromRequest({headers:{host:'my.advpro.app'}});
  assert.equal(portal, 'loyalty');
  const { portals } = normalizeMaintenanceSettings({maintenance_config:{
    home:{enabled:false}, anime:{enabled:true}, loyalty:{enabled:true,message:'نقاطك <test>'},
  }});
  assert.equal(portals.home.enabled, false);
  assert.equal(portals[portal].enabled, true);
  const html = maintenancePage({portal,portals,message:portals[portal].message});
  assert.match(html, /بوابة الولاء قيد الصيانة/);
  assert.match(html, /نقاطك &lt;test&gt;/);
  assert.match(html, /href="https:\/\/advpro.app"/);
  assert.doesNotMatch(html, /href="https:\/\/(my|anime)\.advpro.app"/);
  assert.match(html, /src="\/lib\/maintenance-status.js"/);
  assert.doesNotMatch(html, /onclick=/);
  assert.equal(normalizeMaintenanceSettings({maintenance_config:{home:{enabled:true}}}).portals.loyalty.enabled,false);
});

test('maintenance form reads the loyalty message and reports failed saves before retrying', async () => {
  const { readFile } = await import('node:fs/promises');
  const { runInNewContext } = await import('node:vm');
  const html = await readFile(new URL('../ui/admin-dashboard.html', import.meta.url), 'utf8');
  const render = html.slice(html.indexOf('function renderMaintenanceSettings'), html.indexOf('function renderOperationSettings'));
  const result = {dataset:{}}, button = {}, settings = {};
  const controls = new Map([['[role="status"]',result], ['[type="submit"]',button]]);
  for (const key of ['home','anime','gpt','warranty','loyalty','office','vault']) {
    controls.set('[data-maint="'+key+'"]',{checked:key==='loyalty'});
    controls.set('[data-maint-msg="'+key+'"]',{value:key+' message'});
  }
  for (const key of ['chatgpt','crunchyroll']) controls.set('[data-notice="'+key+'"]',{checked:false});
  const form = {
    global:{checked:false}, message:{value:''}, banner:{checked:false}, bannerText:{value:''},
    addEventListener(type, handler){ this[type]=handler; },
    querySelectorAll(){return [];}, querySelector(selector){return controls.get(selector);},
  };
  let attempts=0;
  const workspace = {querySelector:()=>form};
  runInNewContext(render+';renderMaintenanceSettings(workspace,settings)', {
    workspace, settings, esc:value=>value, toast(){}, setSaving(target,busy){target.disabled=busy;},
    async api(url,options){
      attempts++;
      if(attempts===1) throw new Error('offline');
      const payload=JSON.parse(options.body);
      assert.equal(payload.action,'save_operational_settings');
      assert.deepEqual(payload.settings.maintenance_config.loyalty,{enabled:true,message:'loyalty message'});
    },
  });
  form.input({target:{dataset:{maint:'loyalty'},checked:true}});
  assert.match(result.textContent,/بوابة الولاء بانتظار الحفظ/);
  await form.onsubmit({preventDefault(){}});
  assert.equal(result.dataset.kind,'error');
  assert.equal(button.disabled,false);
  assert.equal(settings.maintenance_config,undefined);
  await form.onsubmit({preventDefault(){}});
  assert.equal(result.dataset.kind,'success');
  assert.equal(settings.maintenance_config.loyalty.enabled,true);
});
