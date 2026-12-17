import test from 'node:test';
import assert from 'node:assert/strict';
import { mountCredentialReveal } from '../lib/credential-reveal-client.js';

class EventTargetStub {
  listeners = new Map();
  addEventListener(type, listener) {
    const listeners = this.listeners.get(type) || new Set();
    listeners.add(listener);
    this.listeners.set(type, listeners);
  }
  removeEventListener(type, listener) { this.listeners.get(type)?.delete(listener); }
  dispatch(type) { for (const listener of [...(this.listeners.get(type) || [])]) listener({ type }); }
  listenerCount(type) { return this.listeners.get(type)?.size || 0; }
}

function element() {
  return {
    hidden: false, disabled: false, checked: false, value: '', textContent: '',
    querySelector() { return null; },
  };
}

function setup(t) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const previous = {
    document: globalThis.document, window: globalThis.window,
    localStorage: globalThis.localStorage,
  };
  const document = Object.assign(new EventTargetStub(), {
    hidden: false,
    head: { appendChild() {} },
    getElementById() { return null; },
    createElement() { return { id: '', textContent: '' }; },
  });
  const window = new EventTargetStub();
  globalThis.document = document;
  globalThis.window = window;
  globalThis.localStorage = { getItem() { return ''; }, setItem() {}, removeItem() {} };
  t.after(() => {
    globalThis.document = previous.document;
    globalThis.window = previous.window;
    globalThis.localStorage = previous.localStorage;
  });
  t.mock.method(globalThis, 'fetch', async () => Response.json({
    account_email: 'fixture@example.test', account_password: 'fixture-password',
    profile_name: 'Fixture', profile_pin: '1234', expiresIn: 60,
  }));

  const gate = element(), fields = element(), form = element(), input = element();
  const status = element(), timer = element(), submit = element(), countdown = element();
  submit.textContent = 'فتح بيانات الحساب';
  form.querySelector = selector => selector === 'button[type="submit"]' ? submit : null;
  gate.querySelector = selector => ({
    '[data-credential-unlock]': form,
    '[data-phone-last4]': input,
    '[data-credential-status]': status,
    '[data-credential-timer]': timer,
  })[selector] || null;
  fields.querySelector = selector => selector === '[data-credential-countdown]' ? countdown : null;
  const displayedSecrets = { email: '', password: '', pin: '' };
  let revealedCredentials = null;
  const stop = mountCredentialReveal({
    gate, fields, token: 'fixture-token',
    deviceProof: async () => ({ physicalCoreDna:'a'.repeat(64), browserDna:'b'.repeat(64), hardware:{ screen:'1920x1080' } }),
    onReveal(credentials) {
      revealedCredentials = credentials;
      displayedSecrets.email = credentials.account_email;
      displayedSecrets.password = credentials.account_password;
      displayedSecrets.pin = credentials.profile_pin;
    },
    onHide() {
      displayedSecrets.email = '';
      displayedSecrets.password = '';
      displayedSecrets.pin = '';
    },
  });
  input.value = '1234';
  input.oninput();
  return { document, window, gate, fields, form, input, status, timer, submit, countdown, displayedSecrets, get revealedCredentials() { return revealedCredentials; }, stop };
}

async function reveal(ui) {
  await ui.form.onsubmit({ preventDefault() {} });
  assert.equal(ui.fields.hidden, false);
  assert.equal(ui.gate.hidden, true);
  assert.equal(ui.displayedSecrets.password, 'fixture-password');
}

test('credential reveal clears secrets and locks immediately when the document becomes hidden', async t => {
  const ui = setup(t);
  await reveal(ui);
  assert.equal(ui.document.listenerCount('visibilitychange'), 1);
  assert.equal(ui.window.listenerCount('pagehide'), 1);

  ui.document.hidden = true;
  ui.document.dispatch('visibilitychange');

  assert.equal(ui.fields.hidden, true);
  assert.equal(ui.gate.hidden, false);
  assert.deepEqual(ui.displayedSecrets, { email: '', password: '', pin: '' });
  assert.equal(ui.revealedCredentials.account_email, null);
  assert.equal(ui.revealedCredentials.account_password, null);
  assert.equal(ui.revealedCredentials.profile_pin, null);
  assert.equal(ui.input.value, '');
  assert.equal(ui.input.disabled, false);
  assert.equal(ui.submit.textContent, 'فتح بيانات الحساب');
  assert.equal(ui.submit.disabled, true);
  assert.equal(ui.countdown.textContent, '');
  assert.equal(ui.document.listenerCount('visibilitychange'), 0);
  assert.equal(ui.window.listenerCount('pagehide'), 0);
});

test('credential reveal locks and clears secrets after the 60-second timer', async t => {
  const ui = setup(t);
  await reveal(ui);

  t.mock.timers.tick(59_999);
  assert.equal(ui.fields.hidden, false);
  t.mock.timers.tick(1);

  assert.equal(ui.fields.hidden, true);
  assert.equal(ui.gate.hidden, false);
  assert.deepEqual(ui.displayedSecrets, { email: '', password: '', pin: '' });
  assert.equal(ui.revealedCredentials.account_password, null);
  assert.equal(ui.document.listenerCount('visibilitychange'), 0);
  assert.equal(ui.window.listenerCount('pagehide'), 0);
});

test('pagehide locks the vault immediately and removes lifecycle listeners', async t => {
  const ui = setup(t);
  await reveal(ui);

  ui.window.dispatch('pagehide');

  assert.equal(ui.fields.hidden, true);
  assert.equal(ui.gate.hidden, false);
  assert.deepEqual(ui.displayedSecrets, { email: '', password: '', pin: '' });
  assert.equal(ui.window.listenerCount('pagehide'), 0);
  assert.equal(ui.document.listenerCount('visibilitychange'), 0);
  ui.stop();
  assert.equal(ui.window.listenerCount('pagehide'), 0);
});
