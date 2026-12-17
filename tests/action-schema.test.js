import test from 'node:test';
import assert from 'node:assert/strict';
import { adminActionSchemas, orderActionSchemas, troubleshootActionSchemas, validateActionBody } from '../lib/action-schema.js';

test('every declared admin action rejects an unknown top-level field', () => {
  for (const action of Object.keys(adminActionSchemas)) {
    assert.equal(validateActionBody({action},adminActionSchemas),null,action);
    assert.equal(validateActionBody({action,unexpected:true},adminActionSchemas),'body.unexpected',action);
  }
  assert.equal(validateActionBody({action:'unknown'},adminActionSchemas),'action');
});

test('nested action payloads reject surplus fields', () => {
  assert.equal(validateActionBody({action:'save_mapping',mapping:{service_type:'crunchyroll',surplus:'secret'}},adminActionSchemas),'body.mapping.surplus');
  assert.equal(validateActionBody({action:'save_loyalty_settings',settings:{points_reward_tiers:[{id:'tier-1',points:5,amount:2,extra:1}]}},adminActionSchemas),'body.settings.points_reward_tiers[0].extra');
  assert.equal(validateActionBody({action:'create_manual_order',manualOrder:{order_number:'1',extra:true}},adminActionSchemas),'body.manualOrder.extra');
  assert.equal(validateActionBody({action:'save_operational_settings',settings:{maintenance_config:{anime:{enabled:true,message:'ok',extra:1}}}},adminActionSchemas),'body.settings.maintenance_config.anime.extra');
});

test('order and public troubleshooting actions reject extra fields', () => {
  for (const action of Object.keys(orderActionSchemas)) assert.equal(validateActionBody({action,unexpected:1},orderActionSchemas),'body.unexpected',action);
  for (const action of Object.keys(troubleshootActionSchemas)) assert.equal(validateActionBody({action,token:'abc',unexpected:1},troubleshootActionSchemas),'body.unexpected',action);
});
