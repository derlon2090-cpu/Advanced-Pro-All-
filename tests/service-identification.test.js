import test from 'node:test';
import assert from 'node:assert/strict';
import { identifiedService } from '../lib/service-product.js';
import { orderState, serviceDestination } from '../lib/order-state.js';
import { serviceMeta } from '../lib/service-meta.js';
import { subscriptionLabel } from '../lib/customer-security-log.js';

test('Gemini product title takes precedence over stale Crunchyroll mapping', () => {
  const order = {product_name:'Google Gemini – رابط تفعيل عرض 18 شهرًا', service_type:'crunchyroll', portal_type:'crunchyroll', status:'delivered', device_verified:true};
  assert.equal(identifiedService(order),'gemini');
  assert.equal(serviceMeta(order).id,'gemini');
  assert.equal(subscriptionLabel(order),'على إيميلك - خاص');
  assert.equal(orderState(order).instant,false);
  assert.equal(serviceDestination(order,{crunchyrollPortalUrl:'https://anime.advpro.app'},'test-token-1234567890'),'');
});

test('Crunchyroll keeps its portal while DeepSeek has its own service presentation', () => {
  assert.equal(identifiedService({product_name:'اشتراك كرانشي رول'}),'crunchyroll');
  assert.equal(subscriptionLabel({product_name:'اشتراك كرانشي رول - ملف خاص',account_mode:'shared'}),'ملف خاص');
  const deepseek={product_name:'DeepSeek Pro',service_type:'crunchyroll',portal_type:'crunchyroll',status:'delivered',device_verified:true};
  assert.equal(serviceMeta(deepseek).id,'deepseek');
  assert.equal(subscriptionLabel(deepseek),'على إيميلك - خاص');
  assert.equal(orderState(deepseek).instant,false);
});
