import assert from 'node:assert/strict';
import test from 'node:test';
import { deliveryFailure } from '../lib/salla-portal-delivery.js';

test('Salla write errors expose only allowlisted reasons and distinguish missing write scope from invalid tokens',async()=>{
  for(const [status,message,reason] of [
    [401,'The access token should have access to one of those scopes: orders.read_write','SALLA_ORDERS_WRITE_REQUIRED'],
    [401,'The access token is invalid','SALLA_TOKEN_REJECTED'],
    [403,'IP address not allowed','SALLA_IP_BLOCKED'],
    [401,'unknown','SALLA_DELIVERY_UNAUTHORIZED'],
    [422,'bad field','SALLA_DELIVERY_REJECTED'],
    [429,'rate limit','SALLA_DELIVERY_RATE_LIMIT'],
    [503,'down','SALLA_DELIVERY_TEMPORARY']
  ]) assert.equal(await deliveryFailure(Response.json({error:{message:message+' private@example.test'}},{status})),reason);
  assert.equal(await deliveryFailure(null),'SALLA_DELIVERY_UNCERTAIN');
});
