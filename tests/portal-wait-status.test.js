import test from 'node:test';
import assert from 'node:assert/strict';
import {waitStatus,windowClock} from '../lib/otp-client.js';

const now=Date.parse('2026-11-01T10:00:00Z');
const windowInfo={window_started_at:'2026-12-30T10:00:00Z',server_now:'2026-12-30T10:00:24Z',expires_at:'2026-12-30T10:03:00Z'};

test('unattributed or missing mail details do not instruct a customer to resend, even on an older server',()=>{
  for(const reason of ['MAIL_DETAILS_UNVERIFIED','NO_RECENT_CODE','UNTRUSTED_MESSAGE',undefined]){
    assert.deepEqual(waitStatus(reason,15,165),waitStatus(undefined,15,165));
    assert.doesNotMatch(waitStatus(reason,15,165).text,/تعذّر التحقق من بيانات|كودًا جديدًا|UNTRUSTED/);
  }
});
test('the current response supersedes earlier errors; persistent waiting offers support',()=>{
  for(const reason of ['RATE_LIMITED','MAIL_SYNC_DELAYED','CHECK_FAILED','MAIL_FRESH_REQUIRED']){
    assert.equal(waitStatus(reason,12,168).help,true);
    assert.notEqual(waitStatus(reason,12,168).text,waitStatus(undefined,13,167).text);
    assert.equal(waitStatus(undefined,13,167).help,false);
    assert.match(waitStatus(reason,180,0).text,/انتهى وقت/);
  }
  assert.equal(waitStatus(undefined,29,151).help,false);
  assert.equal(waitStatus(undefined,30,150).help,true);
  assert.match(waitStatus(undefined,30,150).text,/برقم الطلب/);
});
test('use remaining server duration on a skewed phone and never restart the same waiting interval',()=>{
  const clock=windowClock(windowInfo,now);
  assert.equal(clock.opened,now-24000);
  assert.equal(clock.deadline,now+156000);
  const later=windowClock({...windowInfo,server_now:undefined,seconds:180},now+8000,clock);
  assert.deepEqual(later,clock);
  const expired=windowClock({...windowInfo,server_now:windowInfo.expires_at},now+10000,clock);
  assert.equal(expired.deadline,now+10000);
});
test('a new window starts with independent timing and a prior expired warning cannot carry over',()=>{
  const old=windowClock(windowInfo,now);
  const fresh=windowClock({window_started_at:'2026-12-30T11:00:00Z',seconds:180},now+300000,old);
  assert.equal(fresh.opened,now+300000);
  assert.equal(fresh.deadline,now+480000);
  assert.equal(waitStatus(undefined,0,180).help,false);
  assert.match(waitStatus(undefined,1,179).text,/النافذة مفتوحة.*تطبيق Crunchyroll الرسمي/);
  assert.doesNotMatch(waitStatus(undefined,1,179,true).text,/التطبيق|تطبيق Crunchyroll الرسمي/);
  assert.doesNotMatch(waitStatus(undefined,10,170).text,/اطلب الكود الآن/);
});
