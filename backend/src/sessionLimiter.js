'use strict';

// In-memory per-user session limiter: caps how many concurrent
// sessions one authenticated Firebase user (uid) can hold open, and how
// often they may open new ones, to bound Speech-to-Text cost/abuse from a
// single account. This state is per Cloud Run instance, not global across
// instances/replicas — good enough as a basic first line of defense, not a
// substitute for a shared store (e.g. Firestore/Redis) if the service is
// ever scaled to multiple concurrent instances.
class SessionLimiter {
  constructor({ maxConcurrentPerUid, maxConnectsPerWindow, windowMs, pruneThreshold = 1024 }) {
    this.maxConcurrentPerUid = maxConcurrentPerUid;
    this.maxConnectsPerWindow = maxConnectsPerWindow;
    this.windowMs = windowMs;
    // Once this many uids are being tracked, tryAcquire() sweeps out the
    // ones whose connect history has fully aged out (see _pruneExpired).
    this.pruneThreshold = pruneThreshold;
    this.activeCountByUid = new Map();
    this.connectTimestampsByUid = new Map();
  }

  // Call when a client with this uid is about to be granted a session.
  // Returns { allowed: true } or { allowed: false, reason }.
  tryAcquire(uid, now = Date.now()) {
    const active = this.activeCountByUid.get(uid) || 0;
    if (active >= this.maxConcurrentPerUid) {
      return { allowed: false, reason: 'too_many_concurrent_sessions' };
    }

    const recent = (this.connectTimestampsByUid.get(uid) || [])
      .filter((t) => now - t < this.windowMs);
    if (recent.length >= this.maxConnectsPerWindow) {
      this.connectTimestampsByUid.set(uid, recent);
      return { allowed: false, reason: 'rate_limited' };
    }

    recent.push(now);
    this.connectTimestampsByUid.set(uid, recent);
    this.activeCountByUid.set(uid, active + 1);
    // Anonymous-auth uids are free to mint, so a uid that connects once and
    // never returns would otherwise leave an entry in
    // connectTimestampsByUid forever — an unbounded memory leak under a
    // uid-flooding client. Sweep aged-out entries once the map grows past
    // a size no legitimate user base reaches between windows.
    if (this.connectTimestampsByUid.size > this.pruneThreshold) {
      this._pruneExpired(now);
    }
    return { allowed: true };
  }

  // Call exactly once when a session granted by tryAcquire() ends. Pass
  // `now` (the same clock tryAcquire was given) to also prune aged-out
  // connect history; without it, history is left for the tryAcquire sweep.
  release(uid, now = null) {
    const active = this.activeCountByUid.get(uid) || 0;
    if (active <= 1) {
      this.activeCountByUid.delete(uid);
    } else {
      this.activeCountByUid.set(uid, active - 1);
    }

    // Drop this uid's connect history once it has fully aged out, so the
    // map doesn't accumulate an entry per uid ever seen. History still
    // inside the window is kept — deleting it here would reset the rate
    // limit on every disconnect and defeat it.
    if (now !== null) {
      const recent = (this.connectTimestampsByUid.get(uid) || [])
        .filter((t) => now - t < this.windowMs);
      if (recent.length === 0) {
        this.connectTimestampsByUid.delete(uid);
      } else {
        this.connectTimestampsByUid.set(uid, recent);
      }
    }
  }

  // Deletes every uid whose connect timestamps have all aged out of the
  // rate-limit window. Uids with an active session always have a timestamp
  // inside the window (their own connect), so this never disturbs them.
  _pruneExpired(now) {
    for (const [uid, timestamps] of this.connectTimestampsByUid) {
      const recent = timestamps.filter((t) => now - t < this.windowMs);
      if (recent.length === 0) {
        this.connectTimestampsByUid.delete(uid);
      } else if (recent.length !== timestamps.length) {
        this.connectTimestampsByUid.set(uid, recent);
      }
    }
  }
}

module.exports = SessionLimiter;
