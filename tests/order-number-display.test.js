import test from 'node:test';
import assert from 'node:assert/strict';
import { displayOrderNumber } from '../lib/order-number.js';

test('customer order number prefers a real reference over internal manual placeholders', () => {
  assert.equal(displayOrderNumber({ order_number:'manual:000', reference_id:'937735309' }), '937735309');
  assert.equal(displayOrderNumber({ order_number:'manual:000', salla_order_id:'937735309' }), '937735309');
  assert.equal(displayOrderNumber({ order_number:'manual:000' }), '');
  assert.equal(displayOrderNumber({ order_number:'manual:12345' }), '12345');
});
