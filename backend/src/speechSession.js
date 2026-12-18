'use strict';

const EventEmitter = require('events');

// Wraps one logical, indefinitely-long transcription session on top of the
// Cloud Speech-to-Text V2 streamingRecognize bidi stream, which itself is
// capped at 5 minutes of audio. Emits 'partial'/'final' transcript events
// with the auto-detected language, and transparently swaps to a fresh
// underlying stream before the cap is hit so the caller never has to care.
class SpeechSession extends EventEmitter {
  constructor({
    speechClient,
    projectId,
    location,
    model,
    sampleRateHertz,
    audioChannelCount,
    audioEncoding,
    restartMs,
    // Chirp 3's default endpointing (ENDPOINTING_SENSITIVITY_STANDARD) is
    // tuned for offline-style accuracy, not live captioning — it can take
    // ~2.4s of silence before finalizing even a one-word utterance. SHORT
    // cuts that down for short sentences/conversational speech without the
    // fragmentation risk SUPERSHORT carries for longer natural phrases.
    endpointingSensitivity = 'ENDPOINTING_SENSITIVITY_SHORT',
    // How long Chirp 3 waits in silence before finalizing the current
    // utterance. Only takes effect together with endpointingSensitivity /
    // enableVoiceActivityEvents above.
    speechEndTimeoutSeconds = 1,
    // How much recently-*sent* audio (already written to a live stream, not
    // just queued) to keep around for replay into the next stream if the
    // current one dies before finishing recognition on it — see
    // _recordSentAudio()/_openStream(). Deliberately shorter than
    // speechEndTimeoutSeconds: a server-initiated close only ever happens
    // after that many seconds of confirmed silence, so a window this much
    // shorter can never contain the tail of an utterance that already got a
    // 'final' — only trailing silence (harmless to replay) or a new
    // utterance's un-transcribed onset (exactly what needs recovering).
    audioReplayWindowMs = 3000,
    // Cap on audio queued while no stream is accepting writes (stream down
    // between reconnects, or applying backpressure). At ~32 KB/s for
    // 16 kHz LINEAR16 mono, 512 KB is ~16 seconds — far longer than any
    // reconnect gap; beyond that the oldest queued audio is dropped rather
    // than letting a stuck stream or a flooding client grow memory without
    // bound. Dropping the *oldest* (not the newest) keeps the captions as
    // close to live as possible when the stream comes back.
    maxPendingAudioBytes = 512 * 1024,
    // Diagnostic-only tag (e.g. the caller's uid) prefixed to this session's
    // log lines so concurrent sessions can be told apart in Cloud Run logs.
    // Never read back for any logic decision.
    label,
  }) {
    super();
    this.speechClient = speechClient;
    this.recognizer = `projects/${projectId}/locations/${location}/recognizers/_`;
    this.model = model;
    this.sampleRateHertz = sampleRateHertz;
    this.audioChannelCount = audioChannelCount;
    this.audioEncoding = audioEncoding;
    this.restartMs = restartMs;
    this.endpointingSensitivity = endpointingSensitivity;
    this.speechEndTimeoutSeconds = speechEndTimeoutSeconds;
    this.audioReplayWindowMs = audioReplayWindowMs;
    this.maxPendingAudioBytes = maxPendingAudioBytes;
    this.label = label || 'session';

    this.currentStream = null;
    this.restartTimer = null;
    // Pending reconnect-after-error timer, if any. Tracked (rather than a
    // bare setTimeout) so a scheduled restart or stop() can cancel it —
    // otherwise the restart timer firing during error backoff opens one
    // stream and the backoff timer then opens a second, leaking the first.
    this.retryTimer = null;
    // True while the current stream's write() has returned false and we're
    // waiting for its 'drain' event; audio queues in pendingAudio meanwhile
    // instead of piling into the stream's internal buffer unboundedly.
    this.streamBackpressured = false;
    this.pendingAudio = [];
    this.pendingAudioBytes = 0;
    // Rolling window of { buffer, atMs } for audio already written to
    // whichever stream was current at the time — NOT audio still waiting in
    // pendingAudio. Replayed into a new stream on reconnect (see
    // _openStream()) since a dead stream may have never finished recognizing
    // it. Cleared on every 'final' (that audio is confirmed safe) and
    // trimmed by age otherwise — see _recordSentAudio().
    this.recentSentAudio = [];
    this.closed = false;
    this.restartAttempts = 0;

    // Diagnostic-only counters, never read back for any logic decision.
    this.streamOpenCount = 0;
    this.frameCount = 0;
    // Wall-clock time the current underlying stream was opened — word
    // offsets (WordInfo.startOffset/endOffset) are relative to this, not to
    // epoch time, so this is what converts them back to a wall-clock ms
    // for logging. Diagnostic-only.
    this.currentStreamStartedAtMs = null;
    // Set from SPEECH_ACTIVITY_BEGIN/END voice-activity events and attached
    // to every partial/final of the utterance they precede, then cleared
    // once a final is emitted (see _handleResponse) so they can't leak into
    // the next, unrelated utterance. Diagnostic-only — never read back for
    // any logic/routing decision.
    this.pendingSpeechBeginAtMs = null;
    this.pendingSpeechEndAtMs = null;
  }

  _log(message) {
    console.log(`[SpeechSession:${this.label}] ${message}`);
  }

  start() {
    if (this.closed) return;
    this._openStream();
    this._armRestartTimer();
  }

  pushAudio(buffer) {
    if (this.closed) return;
    this.frameCount += 1;
    // Log every 20th frame rather than every one, so a live session doesn't
    // flood Cloud Run logs.
    if (this.frameCount % 20 === 0) {
      this._log(`received ${this.frameCount} audio frames so far (last frame ${buffer.length} bytes)`);
    }
    if (this.currentStream && !this.streamBackpressured) {
      this._writeAudio(this.currentStream, buffer);
    } else {
      this._queuePendingAudio(buffer);
    }
  }

  // Writes one audio chunk to a live stream and records it for possible
  // replay. Honors stream backpressure: if write() returns false the
  // stream's internal buffer is full, so further audio queues in
  // pendingAudio (capped, see _queuePendingAudio) until 'drain' fires.
  _writeAudio(stream, buffer) {
    const accepted = stream.write({ audio: buffer });
    this._recordSentAudio(buffer);
    if (accepted === false && this.currentStream === stream) {
      this.streamBackpressured = true;
      stream.once('drain', () => {
        if (this.currentStream !== stream) return; // stale stream; a newer one owns the queue now
        this.streamBackpressured = false;
        this._flushPendingAudio();
      });
    }
  }

  // Queues audio that can't be written yet, dropping the oldest queued
  // chunks once over maxPendingAudioBytes (see the constructor comment for
  // why oldest-first). A single chunk larger than the whole cap is dropped
  // outright — it can never fit.
  _queuePendingAudio(buffer) {
    if (buffer.length > this.maxPendingAudioBytes) {
      this._log(`dropping oversized audio chunk (${buffer.length} bytes > pending cap ${this.maxPendingAudioBytes})`);
      return;
    }
    this.pendingAudio.push(buffer);
    this.pendingAudioBytes += buffer.length;
    while (this.pendingAudioBytes > this.maxPendingAudioBytes && this.pendingAudio.length > 0) {
      const dropped = this.pendingAudio.shift();
      this.pendingAudioBytes -= dropped.length;
      this._log(`pending audio over cap; dropped oldest queued chunk (${dropped.length} bytes)`);
    }
  }

  // Writes queued audio to the current stream, in order, stopping (and
  // keeping the remainder queued) if the stream applies backpressure
  // mid-flush — the 'drain' handler registered by _writeAudio resumes it.
  _flushPendingAudio() {
    while (this.currentStream && !this.streamBackpressured && this.pendingAudio.length > 0) {
      const buffer = this.pendingAudio.shift();
      this.pendingAudioBytes -= buffer.length;
      this._writeAudio(this.currentStream, buffer);
    }
  }

  // Remembers a chunk just written to the (now current) stream, in case that
  // stream dies before Chirp 3 finishes recognizing it — see the
  // audioReplayWindowMs constructor comment and _openStream().
  _recordSentAudio(buffer) {
    const now = Date.now();
    this.recentSentAudio.push({ buffer, atMs: now });
    const cutoff = now - this.audioReplayWindowMs;
    while (this.recentSentAudio.length > 0 && this.recentSentAudio[0].atMs < cutoff) {
      this.recentSentAudio.shift();
    }
  }

  stop() {
    if (this.closed) return;
    this.closed = true;
    this._clearRestartTimer();
    this._clearRetryTimer();
    this.streamBackpressured = false;
    if (this.currentStream) {
      try { this.currentStream.end(); } catch (_ignored) { /* already closed */ }
      this.currentStream = null;
    }
    this.pendingAudio = [];
    this.pendingAudioBytes = 0;
    this.recentSentAudio = [];
  }

  _buildInitialRequest() {
    return {
      recognizer: this.recognizer,
      streamingConfig: {
        config: {
          explicitDecodingConfig: {
            encoding: this.audioEncoding,
            sampleRateHertz: this.sampleRateHertz,
            audioChannelCount: this.audioChannelCount,
          },
          languageCodes: ['auto'],
          model: this.model,
          features: {
            enableAutomaticPunctuation: true,
            // NOT enableWordTimeOffsets: Chirp 3 streaming rejects it
            // outright — "Chirp 3 only supports word timestamps in
            // Recognize and BatchRecognize requests" (confirmed via a live
            // INVALID_ARGUMENT from the API, 2026-09-16). Word-level
            // offsets (see _extractWordOffsets()) are simply unavailable in
            // streaming mode for this model; that function now always
            // returns null, which is correct, not a bug.
          },
        },
        streamingFeatures: {
          interimResults: true,
          // See the constructor comment: SHORT (not the STANDARD default)
          // is what actually cuts Chirp 3's finalization latency down for
          // live captioning, per Google's own V2 StreamingRecognitionFeatures
          // config.
          endpointingSensitivity: this.endpointingSensitivity,
          enableVoiceActivityEvents: true,
          voiceActivityTimeout: {
            speechEndTimeout: secondsToDuration(this.speechEndTimeoutSeconds),
          },
        },
      },
    };
  }

  // `replay` is true only when reopening after the previous stream *died*
  // (error/unexpected end): that stream may never have finished recognizing
  // the last few seconds sent to it, so they are replayed into the new one.
  // A planned restart (see _restart) closes the old stream cleanly, and
  // replaying there would duplicate ~3s of speech the old stream already
  // transcribed — duplicate captions and double translation cost every
  // restart interval.
  _openStream({ replay = false } = {}) {
    this.streamOpenCount += 1;
    this.currentStreamStartedAtMs = Date.now();
    this._log(`opening STT stream (#${this.streamOpenCount})`);
    const stream = this.speechClient._streamingRecognize();

    stream.on('data', (response) => this._handleResponse(response, stream));
    stream.on('error', (err) => this._handleStreamError(err, stream));
    stream.on('end', () => this._handleStreamEnd(stream));

    stream.write(this._buildInitialRequest());

    this.currentStream = stream;
    this.streamBackpressured = false;

    // Written directly via stream.write(), not pushAudio(), so it doesn't
    // re-enter pendingAudio or get double-recorded into recentSentAudio.
    // Goes *before* pendingAudio to preserve chronological order: this is
    // older audio (sent to the dead stream) than whatever queued up after it
    // died.
    if (replay && this.recentSentAudio.length > 0) {
      this._log(`replaying ${this.recentSentAudio.length} recently-sent audio chunk(s) into the new stream (previous stream may not have finished recognizing them)`);
      let backpressured = false;
      for (const { buffer } of this.recentSentAudio) {
        // write() returning false still means the chunk was accepted into
        // the stream's buffer, so the whole (bounded, ~3s) replay is
        // written; backpressure only pauses *new* audio until 'drain'.
        if (stream.write({ audio: buffer }) === false) backpressured = true;
      }
      if (backpressured) {
        this.streamBackpressured = true;
        stream.once('drain', () => {
          if (this.currentStream !== stream) return;
          this.streamBackpressured = false;
          this._flushPendingAudio();
        });
      }
    }

    this._flushPendingAudio();

    this._log(`stream ready (#${this.streamOpenCount})`);
    this.emit('ready');
  }

  _handleResponse(response, stream) {
    // Responses from a retired stream (planned restart, or one replaced
    // after an error) must not be emitted: the replacement stream is
    // already transcribing the same speech, so a late final from the old
    // one would surface as a duplicate caption. Same identity check
    // _handleStreamError already applies to errors.
    if (stream && this.currentStream !== stream) return;
    // A real response proves the stream recovered; only now is it safe to
    // reset the crash-loop counter (resetting merely on stream *open* would
    // let a stream that fails immediately after each reopen retry forever).
    this.restartAttempts = 0;
    const sttReceivedAtMs = Date.now();

    // enableVoiceActivityEvents (see _buildInitialRequest) makes Chirp 3
    // send separate response messages carrying only a speechEventType, no
    // results — these mark when the *person* actually started/stopped
    // talking, distinct from when a transcript result arrives. Stashed on
    // the session and attached to every partial/final of the utterance
    // that follows (see below), so "speech begin/end -> STT result" is
    // measurable per utterance, not just "STT result -> STT result".
    const eventType = normalizeSpeechEventType(response && response.speechEventType);
    if (eventType === 'SPEECH_ACTIVITY_BEGIN') {
      this.pendingSpeechBeginAtMs = sttReceivedAtMs;
      this.pendingSpeechEndAtMs = null; // a new utterance is starting
      this._log('SPEECH_ACTIVITY_BEGIN');
    } else if (eventType === 'SPEECH_ACTIVITY_END') {
      this.pendingSpeechEndAtMs = sttReceivedAtMs;
      this._log('SPEECH_ACTIVITY_END');
    } else if (eventType === 'END_OF_SINGLE_UTTERANCE') {
      this._log('END_OF_SINGLE_UTTERANCE');
    }

    const results = (response && response.results) || [];
    const hasResults = results.length > 0;
    // TEMPORARY diagnostic logging (partials/lost-utterance investigation):
    // confirms whether Chirp 3 ever sends isFinal=false results at all in
    // this config, and surfaces results with no transcript alternative that
    // the loop below would otherwise silently `continue` past unlogged.
    // Remove once that question is settled.
    this.rawResponseCount = (this.rawResponseCount || 0) + 1;
    if (hasResults) {
      this._log(`RAW STT response #${this.rawResponseCount}: resultCount=${results.length} `
        + `[${results.map((r, i) => `#${i}:isFinal=${!!r.isFinal},hasAlternative=${!!(r.alternatives && r.alternatives.length)}`
          + `,stability=${r.stability !== undefined ? r.stability : '(n/a)'}`).join('; ')}]`);
    }

    this._log(`STT response received (hasResults=${hasResults}, resultCount=${results.length}${eventType ? `, speechEventType=${eventType}` : ''})`);
    if (!hasResults) return;
    for (const result of results) {
      const alternative = result.alternatives && result.alternatives[0];
      if (!alternative) {
        this._log(`RAW STT result with no alternative: isFinal=${!!result.isFinal} keys=${Object.keys(result).join(',')}`);
        continue;
      }

      const wordOffsets = this._extractWordOffsets(alternative);
      const speechBeginAtMs = this.pendingSpeechBeginAtMs;
      const speechEndAtMs = this.pendingSpeechEndAtMs;

      const payload = {
        text: alternative.transcript || '',
        languageCode: result.languageCode || '',
        // Latency-diagnostic only: lets downstream stages (translation,
        // send-to-client) log elapsed time since Chirp 3 actually returned
        // this result, without needing a shared clock object.
        sttReceivedAtMs,
        // Also diagnostic-only — wall-clock ms (Date.now()-based, so
        // comparable to sttReceivedAtMs), null if no corresponding
        // voice-activity event has been seen yet for this utterance.
        speechBeginAtMs,
        speechEndAtMs,
        wordsStartAtMs: wordOffsets ? wordOffsets.startAtMs : null,
        wordsEndAtMs: wordOffsets ? wordOffsets.endAtMs : null,
      };

      let timingLog = '';
      if (speechBeginAtMs) timingLog += ` speechBeginToSttMs=${sttReceivedAtMs - speechBeginAtMs}`;
      if (speechEndAtMs) timingLog += ` speechEndToSttMs=${sttReceivedAtMs - speechEndAtMs}`;
      if (wordOffsets) {
        // Independent cross-check for speechBeginToSttMs/speechEndToSttMs
        // above, derived from Chirp 3's own audio-relative word timing
        // instead of wall-clock voice-activity events — see requirement 4.
        timingLog += ` wordsStartToSttMs=${Math.round(sttReceivedAtMs - wordOffsets.startAtMs)}`
          + ` wordsEndToSttMs=${Math.round(sttReceivedAtMs - wordOffsets.endAtMs)}`;
      }

      this._log(`result: isFinal=${!!result.isFinal} languageCode=${payload.languageCode || '(none)'} transcript="${payload.text}"${timingLog}`);
      this.emit(result.isFinal ? 'final' : 'partial', payload);

      if (result.isFinal) {
        // This utterance is done. Clearing here (rather than the instant a
        // result consumes it) is what lets *every* partial and the final
        // final of one utterance share the same speechBeginAtMs/
        // speechEndAtMs, instead of only the first result after the event.
        this.pendingSpeechBeginAtMs = null;
        this.pendingSpeechEndAtMs = null;
        // Everything sent up to this confirmed final is safely transcribed —
        // nothing left that a dead stream could have lost, so there's
        // nothing left worth replaying into a future reconnect.
        this.recentSentAudio = [];
      }
    }
  }

  // Converts WordInfo.startOffset/endOffset (protobuf Duration, relative to
  // this stream's start) into wall-clock ms comparable to sttReceivedAtMs —
  // an independent check on speechBeginAtMs/speechEndAtMs, which instead
  // come from voice-activity events. Diagnostic-only.
  _extractWordOffsets(alternative) {
    if (!alternative.words || !alternative.words.length || this.currentStreamStartedAtMs == null) return null;
    const first = alternative.words[0];
    const last = alternative.words[alternative.words.length - 1];
    const startAtMs = this._durationToWallClockMs(first.startOffset);
    const endAtMs = this._durationToWallClockMs(last.endOffset);
    if (startAtMs == null || endAtMs == null) return null;
    return { startAtMs, endAtMs };
  }

  _durationToWallClockMs(duration) {
    if (!duration) return null;
    return this.currentStreamStartedAtMs + toNumber(duration.seconds) * 1000 + toNumber(duration.nanos) / 1e6;
  }

  _handleStreamError(err, stream) {
    if (this.currentStream !== stream) return; // stale stream from a completed restart
    this.currentStream = null;
    this.streamBackpressured = false;
    this._log(`stream error (restart attempt ${this.restartAttempts + 1}): ${err.message || err}`);
    this.emit('streamError', err);

    if (this.closed) return;

    // Transient network/session errors: retry a few times with backoff
    // instead of killing the whole session over one hiccup.
    this.restartAttempts += 1;
    if (this.restartAttempts > 5) {
      this._log('giving up after too many restart attempts');
      this.emit('fatal', err);
      return;
    }
    const delay = Math.min(500 * this.restartAttempts, 5000);
    // Tracked in this.retryTimer so _restart()/stop() can cancel it: if
    // the scheduled-restart timer fires during this backoff, it opens the
    // replacement stream itself, and this timer must not then open a
    // second one and leak the first.
    this._clearRetryTimer();
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (this.closed || this.currentStream) return;
      // The previous stream died, so replay the unconfirmed tail into the
      // new one (see _openStream). The new stream also gets a full
      // restart interval of its own, rather than inheriting whatever was
      // left of the dead stream's.
      this._openStream({ replay: true });
      this._armRestartTimer();
    }, delay);
  }

  _handleStreamEnd(stream) {
    if (this.currentStream === stream) {
      // The active stream ended on its own (not as part of a planned
      // restart) — treat it the same as an error so we reconnect.
      this._handleStreamError(new Error('stream ended unexpectedly'), stream);
    }
  }

  _armRestartTimer() {
    this._clearRestartTimer();
    this.restartTimer = setTimeout(() => this._restart(), this.restartMs);
  }

  _clearRestartTimer() {
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
  }

  _clearRetryTimer() {
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
  }

  // Retires the old stream before opening its replacement, matching Google's
  // own documented "infinite streaming" restart pattern for this API (close
  // fully, then reopen) rather than briefly overlapping two live streams on
  // the same client, which streamingRecognize is not documented to support.
  // Audio arriving during the gap is queued (via pushAudio) and flushed as
  // soon as the new stream opens, so nothing is dropped.
  _restart() {
    if (this.closed) return;
    this._log(`scheduled restart (closing stream #${this.streamOpenCount})`);
    // If a reconnect-after-error is still in its backoff, this restart
    // supersedes it: cancel the retry so it can't open a second stream
    // alongside the one opened here. The previous stream died by error in
    // that case, so its unconfirmed tail still gets replayed; a clean
    // planned restart of a live stream replays nothing (see _openStream).
    const retryWasPending = this.retryTimer !== null;
    this._clearRetryTimer();
    const old = this.currentStream;
    this.currentStream = null;
    this.streamBackpressured = false;
    if (old) {
      try { old.end(); } catch (_ignored) { /* already closed */ }
    }
    if (!retryWasPending) {
      // Audio sent to the cleanly-retired stream is either transcribed or
      // superseded by what the new stream hears next; keeping it would let
      // a later error replay speech from before this restart.
      this.recentSentAudio = [];
    }
    this._openStream({ replay: retryWasPending });
    this._armRestartTimer();
  }
}

// Converts a plain seconds number into the protobuf Duration shape the V2
// API's voiceActivityTimeout.speechEndTimeout field expects.
function secondsToDuration(seconds) {
  const whole = Math.floor(seconds);
  return { seconds: whole, nanos: Math.round((seconds - whole) * 1e9) };
}

const SPEECH_EVENT_TYPE_NAMES = {
  0: 'SPEECH_EVENT_TYPE_UNSPECIFIED',
  1: 'END_OF_SINGLE_UTTERANCE',
  2: 'SPEECH_ACTIVITY_BEGIN',
  3: 'SPEECH_ACTIVITY_END',
};

// The gRPC client may hand back speechEventType as either the numeric enum
// value or its string name depending on protobuf.js's decoding path — this
// normalizes to the string name either way.
function normalizeSpeechEventType(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') return value;
  return SPEECH_EVENT_TYPE_NAMES[value] || String(value);
}

// protobuf Duration's seconds field is an int64, which protobuf.js may hand
// back as a plain number, a numeric string, or a Long-like object depending
// on configuration — this normalizes any of those to a plain number.
function toNumber(value) {
  if (value === null || value === undefined) return 0;
  if (typeof value === 'number') return value;
  if (typeof value.toNumber === 'function') return value.toNumber();
  return Number(value) || 0;
}

module.exports = SpeechSession;
