import assert from 'node:assert/strict';
import test from 'node:test';
import { portalSteps } from '../lib/portal-stepper.js';

test('portal progress advances from credentials to device to received result', () => {
  assert.deepEqual(portalSteps(false,false,false),['active','waiting','waiting']);
  assert.deepEqual(portalSteps(true,false,false),['complete','active','waiting']);
  assert.deepEqual(portalSteps(true,true,false),['complete','complete','active']);
  assert.deepEqual(portalSteps(true,true,true),['complete','complete','complete']);
  assert.deepEqual(portalSteps(false,true,false),['active','waiting','waiting']);
});
