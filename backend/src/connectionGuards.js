'use strict';

// Small, dependency-free guards for one client WebSocket connection, split
// out of server.js so they can be unit-tested without standing up Firebase,
// Speech-to-Text, or a real socket (server.js wires them together; the
// rules themselves live here).

// Wraps fn so only the first call runs it. A WebSocket normally emits both
// 'error' and 'close' for the same disconnect, and the connection cleanup
// (stop the Speech session, release the per-uid session slot) must happen
// exactly once — releasing the slot twice can free the slot of a *new*
// session the same uid opened in between the two events.
function once(fn) {
  let called = false;
  return (...args) => {
    if (called) return undefined;
    called = true;
    return fn(...args);
  };
}

// BCP-47-ish language codes Cloud Translation accepts as a target: a 2–3
// letter primary subtag, optionally followed by one region/script subtag
// (he, en, fil, pt-BR, zh-CN, zh-Hans). Anything else — free text, log
// injection attempts, absurdly long values — is rejected rather than
// forwarded to the Translation API and the logs.
const TARGET_LANGUAGE_PATTERN = /^[a-z]{2,3}(-[A-Za-z]{2,4})?$/;

function isValidTargetLanguage(value) {
  return typeof value === 'string' && TARGET_LANGUAGE_PATTERN.test(value);
}

// The client's requested target language if it's a plausible code, else the
// configured default (itself validated, since it comes from an env var),
// else Hebrew.
function resolveTargetLanguage(requested, fallback) {
  if (isValidTargetLanguage(requested)) return requested;
  if (isValidTargetLanguage(fallback)) return fallback;
  return 'he';
}

// Token-bucket limiter for inbound audio bytes on one connection. The app
// sends 16 kHz LINEAR16 mono, i.e. ~32 KB/s; the default ceiling in
// config.js is 4x that, so legitimate clients (including a short catch-up
// burst after a network stall, absorbed by the bucket capacity) never hit
// it, while a client flooding audio to run up Speech-to-Text cost is cut
// off once it sustains more than the refill rate.
class AudioRateLimiter {
  constructor({ bytesPerSecond, burstBytes }) {
    this.bytesPerSecond = bytesPerSecond;
    this.burstBytes = burstBytes;
    this.tokens = burstBytes; // start full: tolerate an initial burst
    this.lastRefillAtMs = null;
  }

  // Returns true (and charges the bucket) if `byteCount` fits within the
  // rate, false if the client is over it. Rejected bytes are not charged,
  // so a client that slows back down recovers instead of digging a hole.
  tryConsume(byteCount, now = Date.now()) {
    if (this.lastRefillAtMs === null) {
      this.lastRefillAtMs = now;
    } else if (now > this.lastRefillAtMs) {
      const refill = ((now - this.lastRefillAtMs) / 1000) * this.bytesPerSecond;
      this.tokens = Math.min(this.burstBytes, this.tokens + refill);
      this.lastRefillAtMs = now;
    }
    if (byteCount > this.tokens) return false;
    this.tokens -= byteCount;
    return true;
  }
}

// Speaker gender, used by the LLM translation layer for grammatical
// gender agreement (e.g. Hebrew זכר/נקבה). A closed allowlist, same
// treatment as targetLanguage: anything else becomes 'unknown', which
// tells the model to infer from context.
const SPEAKER_GENDERS = new Set(['female', 'male', 'unknown']);

function resolveSpeakerGender(value) {
  if (typeof value !== 'string') return 'unknown';
  const normalized = value.trim().toLowerCase();
  return SPEAKER_GENDERS.has(normalized) ? normalized : 'unknown';
}

module.exports = { once, isValidTargetLanguage, resolveTargetLanguage, resolveSpeakerGender, AudioRateLimiter };
