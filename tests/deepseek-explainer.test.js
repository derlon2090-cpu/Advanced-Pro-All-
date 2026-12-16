import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { explainIssueWithDeepSeek, sanitizeExplanationInput } from '../lib/deepseek-explainer.js';

test('only allowlisted context reaches DeepSeek and repeated calls use cache', async () => {
  const old = process.env.DEEPSEEK_API_KEY;
  process.env.DEEPSEEK_API_KEY = 'test-key';
  let calls = 0, sent;
  const fetcher = async (_url, options) => {
    calls++; sent = JSON.parse(options.body);
    return { ok: true, json: async () => ({ choices: [{ message: { content: JSON.stringify({ title: 'تم الفحص', message: 'حاول مجددًا.', actionHint: 'أعد المحاولة' }) } }] }) };
  };
  try {
    const input = { code: 'RATE_LIMITED', safeContext: { retryAfterSeconds: 15, email: 'person@example.com', phone: '0501234567', ip: '192.168.1.2', stack: 'Error: secret' } };
    assert.equal((await explainIssueWithDeepSeek(input, { fetcher })).source, 'deepseek');
    assert.equal((await explainIssueWithDeepSeek(input, { fetcher })).source, 'deepseek');
    assert.equal(calls, 1);
    assert.equal(sent.model, 'deepseek-chat');
    assert.equal(sent.max_tokens, 140);
    assert.deepEqual(JSON.parse(sent.messages[1].content), { error_code: 'RATE_LIMITED', context: { retryAfterSeconds: 15 } });
  } finally { if (old === undefined) delete process.env.DEEPSEEK_API_KEY; else process.env.DEEPSEEK_API_KEY = old; }
});

test('missing key, API errors, invalid JSON and timeout return local text', async () => {
  const old = process.env.DEEPSEEK_API_KEY;
  try {
    delete process.env.DEEPSEEK_API_KEY;
    assert.equal((await explainIssueWithDeepSeek({ code: 'VAULT_LOCKED' })).source, 'local_fallback');
    process.env.DEEPSEEK_API_KEY = 'test-key';
    assert.equal((await explainIssueWithDeepSeek({ code: 'ADMIN_LOW_SEATS' }, { fetcher: async () => ({ ok: false, status: 429 }) })).source, 'local_fallback');
    assert.equal((await explainIssueWithDeepSeek({ code: 'TRANSFER_LIMIT_EXHAUSTED' }, { fetcher: async () => ({ ok: false, status: 500 }) })).source, 'local_fallback');
    assert.equal((await explainIssueWithDeepSeek({ code: 'ORDER_NOT_FOUND' }, { fetcher: async () => ({ ok: true, json: async () => ({ choices: [{ message: { content: '{' } }] }) }) })).source, 'local_fallback');
    assert.equal((await explainIssueWithDeepSeek({ code: 'UPSTREAM_TIMEOUT' }, { fetcher: () => new Promise(() => {}) })).source, 'local_fallback');
  } finally { if (old === undefined) delete process.env.DEEPSEEK_API_KEY; else process.env.DEEPSEEK_API_KEY = old; }
});

test('unknown codes and private values are discarded', () => {
  assert.deepEqual(sanitizeExplanationInput('Error: password', { retryAfterSeconds: '15', email: 'x@y.com' }), { error_code: 'UPSTREAM_TIMEOUT', context: {} });
});

test('diagnostic cards retain viewport sizing and vault visibility lock', async () => {
  for (const page of ['chatgpt-portal.html','crunchyroll-portal.html']) {
    const html = await readFile(new URL(`../ui/${page}`, import.meta.url), 'utf8');
    assert.match(html, /100dvh/);
    assert.match(html, /issue-explanation/);
    assert.doesNotMatch(html, /floating-chat|chat-widget|chatWindow/i);
  }
  const vault = await readFile(new URL('../lib/credential-reveal-client.js', import.meta.url), 'utf8');
  assert.match(vault, /visibilitychange/);
});
