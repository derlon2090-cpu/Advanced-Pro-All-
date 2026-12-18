import test from 'node:test';
import assert from 'node:assert/strict';
import { orderState, serviceDestination } from '../lib/order-state.js';
import { needsAdminCode } from '../lib/admin-step-up.js';

const order = { portal_type:'crunchyroll', salla_status:'completed', device_verified:true };
const actions = { crunchyrollPortalUrl:'https://anime.advpro.app' };
test('instant delivery uses only a ready official service destination', () => {
  assert.ok(orderState(order).instant);
  assert.equal(serviceDestination(order,actions,'token'),'https://anime.advpro.app/token');
  assert.equal(serviceDestination(order,{crunchyrollPortalUrl:'https://anime.advpro.app@elsewhere.invalid'},'token'),'');
  assert.equal(serviceDestination(order,{},'token'),'');
  assert.equal(serviceDestination({...order,device_verified:false},actions,'token'),'');
});
test('no portal, cancellation, refund or expiry disables service navigation', () => {
  for (const patch of [{portal_type:'none'},{status:'cancelled'},{status:'refunded'},{status:'expired'}])
    assert.equal(serviceDestination({...order,...patch},actions,'token'),'');
});
test('an identified Crunchyroll order can recover a stale no-portal link after device verification', () => {
  const legacy = { ...order, portal_type:'none', service_type:'crunchyroll', product_name:'Crunchyroll Mega Fan' };
  assert.equal(serviceDestination(legacy,actions,'token'),'https://anime.advpro.app/token');
  assert.equal(serviceDestination({...legacy,device_verified:false},actions,'token'),'');
});
test('review overrides local dates and hides delivery actions until completion', () => {
  for (const salla_status of ['pending','in_progress','under_review']) {
    const held = {salla_status, status:'delivered', starts_at:'2020-01-01', expires_at:'2020-02-01'};
    assert.equal(orderState(held).label,'تحت المراجعة');
    assert.equal(orderState(held).instant,false);
    assert.equal(serviceDestination({...order,...held},actions,'token'),'');
  }
});
test('admin verification is scoped to sensitive operations', () => {
  assert.equal(needsAdminCode({query:{_route:'trusted-devices'}}),false);
  assert.equal(needsAdminCode({query:{_route:'revoke-owner-device'}}),true);
  assert.equal(needsAdminCode({body:{action:'generate_shared_rotation_password'}}),true);
  assert.equal(needsAdminCode({body:{action:'save_mapping'}}),true);
});
