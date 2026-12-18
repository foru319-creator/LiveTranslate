'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  once,
  isValidTargetLanguage,
  resolveTargetLanguage,
  resolveSpeakerGender,
  AudioRateLimiter,
} = require('../src/connectionGuards');

test('once() runs the wrapped cleanup only on the first call (error + close both fire)', () => {
  let releases = 0;
  const cleanup = once(() => { releases += 1; });

  cleanup(); // e.g. ws 'error'
  cleanup(); // e.g. ws 'close' right after

  assert.equal(releases, 1);
});

test('isValidTargetLanguage accepts real language codes and rejects everything else', () => {
  for (const ok of ['he', 'en', 'fil', 'pt-BR', 'zh-CN', 'zh-Hans']) {
    assert.equal(isValidTargetLanguage(ok), true, ok);
  }
  for (const bad of ['', 'h', 'hebrew', 'en-US-x', 'he\nFAKE LOG LINE', '../../etc', 'he; DROP', null, undefined, 42]) {
    assert.equal(isValidTargetLanguage(bad), false, String(bad));
  }
});

test('resolveTargetLanguage falls back to the configured default, then to he', () => {
  assert.equal(resolveTargetLanguage('en', 'he'), 'en');
  assert.equal(resolveTargetLanguage('not-a-language!!', 'en'), 'en');
  assert.equal(resolveTargetLanguage(null, 'he'), 'he');
  assert.equal(resolveTargetLanguage(null, 'also invalid!!'), 'he');
});

test('AudioRateLimiter allows the expected ~32 KB/s plus a burst, then cuts off a flood', () => {
  const limiter = new AudioRateLimiter({ bytesPerSecond: 128 * 1024, burstBytes: 256 * 1024 });
  const chunk = 16 * 1024; // one 500 ms audio chunk from the app
  let now = 1_000_000;

  // Burst allowance: 256 KB up front (e.g. catch-up after a network stall).
  for (let i = 0; i < 16; i++) {
    assert.equal(limiter.tryConsume(chunk, now), true, `burst chunk ${i}`);
  }
  assert.equal(limiter.tryConsume(chunk, now), false); // bucket empty

  // One second later only 128 KB has refilled: 8 chunks pass, the 9th doesn't.
  now += 1000;
  for (let i = 0; i < 8; i++) {
    assert.equal(limiter.tryConsume(chunk, now), true, `refilled chunk ${i}`);
  }
  assert.equal(limiter.tryConsume(chunk, now), false);
});

test('AudioRateLimiter never throttles a well-behaved client at the real audio rate', () => {
  const limiter = new AudioRateLimiter({ bytesPerSecond: 128 * 1024, burstBytes: 256 * 1024 });
  const chunk = 16 * 1024;
  let now = 1_000_000;

  // 10 minutes of audio at one 16 KB chunk every 500 ms (~32 KB/s).
  for (let i = 0; i < 1200; i++) {
    assert.equal(limiter.tryConsume(chunk, now), true, `chunk ${i}`);
    now += 500;
  }
});

test('AudioRateLimiter does not charge rejected bytes, so a client that slows down recovers', () => {
  const limiter = new AudioRateLimiter({ bytesPerSecond: 1000, burstBytes: 1000 });
  const now = 1_000_000;

  assert.equal(limiter.tryConsume(1000, now), true);
  assert.equal(limiter.tryConsume(1000, now), false);
  assert.equal(limiter.tryConsume(1000, now), false);
  // Half a second of refill is enough for 500 bytes — the two rejections
  // above didn't push the bucket negative.
  assert.equal(limiter.tryConsume(500, now + 500), true);
});

test('resolveSpeakerGender allowlists female/male/unknown and rejects anything else', () => {
  assert.equal(resolveSpeakerGender('female'), 'female');
  assert.equal(resolveSpeakerGender('male'), 'male');
  assert.equal(resolveSpeakerGender('unknown'), 'unknown');
  assert.equal(resolveSpeakerGender(' Female '), 'female');
  assert.equal(resolveSpeakerGender(''), 'unknown');
  assert.equal(resolveSpeakerGender(null), 'unknown');
  assert.equal(resolveSpeakerGender(undefined), 'unknown');
  assert.equal(resolveSpeakerGender('female\nINJECTED'), 'unknown');
  assert.equal(resolveSpeakerGender('x'.repeat(5000)), 'unknown');
});
