import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { classifyOfficialAppClient } from '../lib/official-app-policy.js';

test('blocks browser approval messages and recognizes official apps', () => {
  for (const browser of ['Chrome', 'Safari', 'Firefox', 'Edge', 'Opera', 'Web Browser', 'Desktop Browser']) {
    const result = classifyOfficialAppClient(`New Crunchyroll login from ${browser} on Windows`);
    assert.equal(result.type, 'browser', browser);
    assert.equal(result.browserBlocked, true, browser);
  }
  for (const app of ['Crunchyroll App • iOS', 'Android App', 'Apple TV', 'Android TV', 'ChatGPT Mobile App', 'ChatGPT Desktop App']) {
    const result = classifyOfficialAppClient(`New sign-in from ${app}`);
    assert.equal(result.type, 'official_app', app);
    assert.equal(result.browserBlocked, false, app);
  }
});

test('browser signal wins and protected APIs never expose approval or TOTP automatically', async () => {
  assert.equal(classifyOfficialAppClient('iOS App using Safari').browserBlocked, true);
  const [crunchyroll, chatgpt, gptUi] = await Promise.all([
    readFile(new URL('../api/public/crunchyroll.js', import.meta.url), 'utf8'),
    readFile(new URL('../api/public/chatgpt.js', import.meta.url), 'utf8'),
    readFile(new URL('../ui/chatgpt-portal.html', import.meta.url), 'utf8'),
  ]);
  assert.match(crunchyroll, /OTP_ONLY/);
  assert.doesNotMatch(crunchyroll, /safeApprovalUrl|decryptSensitivePayload|response.redirect/);
  assert.match(chatgpt, /officialAppConfirmed !== true/);
  assert.match(chatgpt, /app_only_browser_login_detected/);
  assert.match(gptUi, /أؤكد الدخول من جهازي الموثّق وتطبيق ChatGPT الرسمي — أظهر الرمز/);
  assert.match(gptUi, /method:'POST'/);
});
