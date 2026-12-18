'use strict';

const http = require('http');
const { URL } = require('url');
const { WebSocketServer } = require('ws');
const { initializeApp } = require('firebase-admin/app');
const { getAuth } = require('firebase-admin/auth');
const { SpeechClient } = require('@google-cloud/speech').v2;
const SpeechSession = require('./speechSession');
const SessionLimiter = require('./sessionLimiter');
const TranslationClient = require('./translationClient');
const LlmTranslationClient = require('./llmTranslationClient');
const TranslationPipeline = require('./translationPipeline');
const { extractBearerToken, createTokenVerifier } = require('./auth');
const { once, resolveTargetLanguage, resolveSpeakerGender, AudioRateLimiter } = require('./connectionGuards');
const config = require('./config');

// On Cloud Run this picks up the attached service account automatically via
// the metadata server (same identity used for Speech-to-Text) — no key file.
const firebaseApp = initializeApp({ projectId: config.firebaseProjectId });
const verifyIdToken = createTokenVerifier(getAuth(firebaseApp));

const speechClient = new SpeechClient({
  apiEndpoint: `${config.speechLocation}-speech.googleapis.com`,
});

// Stateless and safe to share across every connection's TranslationPipeline.
const translationClient = new TranslationClient({ projectId: config.projectId });

// LLM layer for finals (Gemini on Vertex AI). Also stateless/shareable;
// per-connection context lives in each TranslationPipeline. Null when
// disabled by env — finals then use Cloud Translation v2 like partials.
const llmTranslationClient = config.llmTranslationEnabled
  ? new LlmTranslationClient({
    projectId: config.projectId,
    location: config.vertexLocation,
    model: config.geminiModel,
  })
  : null;

const sessionLimiter = new SessionLimiter({
  maxConcurrentPerUid: config.maxConcurrentSessionsPerUid,
  maxConnectsPerWindow: config.maxConnectsPerWindow,
  windowMs: config.rateLimitWindowMs,
});

const httpServer = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/plain' });
  res.end('ok');
});

// noServer + a manual 'upgrade' handler (rather than the `path`/`server`
// shorthand) so an unauthenticated or rate-limited client is rejected
// during the HTTP upgrade itself — before a WebSocket, let alone a Speech
// session, is ever created for it.
// maxPayload caps a single inbound message (the ws default is 100 MB):
// audio arrives in ~3.2 KB chunks (100 ms), so 64 KB is generous headroom while
// keeping one message from ballooning memory. ws closes the connection
// with 1009 if a client exceeds it.
const wss = new WebSocketServer({ noServer: true, maxPayload: config.wsMaxPayloadBytes });

function rejectUpgrade(socket, statusCode, statusText) {
  try {
    socket.write(`HTTP/1.1 ${statusCode} ${statusText}\r\n\r\n`);
  } catch (_ignored) { /* client already gone */ }
  socket.destroy();
}

httpServer.on('upgrade', async (req, socket, head) => {
  const { pathname, searchParams } = new URL(req.url, 'http://localhost');
  if (pathname !== '/stream') {
    rejectUpgrade(socket, 404, 'Not Found');
    return;
  }

  // Lets the client pick a translation target other than the default (e.g.
  // once the Android UI grows a language picker) without any backend
  // change — ?targetLanguage=en alongside the existing /stream URL.
  // Validated against a strict language-code pattern: the raw value would
  // otherwise flow into the Translation API and the logs unchecked.
  // Speaker gender for LLM gender agreement: ?speakerGender=female|male.
  // Allowlist-validated; anything else (including absent) is 'unknown'.
  const requestedSpeakerGender = searchParams.get('speakerGender');
  const speakerGender = resolveSpeakerGender(requestedSpeakerGender);
  if (requestedSpeakerGender && requestedSpeakerGender.trim().toLowerCase() !== speakerGender) {
    console.warn(`ignoring invalid speakerGender param (length=${requestedSpeakerGender.length}); using unknown`);
  }

  const requestedTargetLanguage = searchParams.get('targetLanguage');
  const targetLanguage = resolveTargetLanguage(requestedTargetLanguage, config.defaultTargetLanguage);
  if (requestedTargetLanguage && requestedTargetLanguage !== targetLanguage) {
    // Log only the length, never the raw value (log injection).
    console.warn(`ignoring invalid targetLanguage param (length=${requestedTargetLanguage.length}); using ${targetLanguage}`);
  }

  const token = extractBearerToken(req.headers['authorization']);
  if (!token) {
    rejectUpgrade(socket, 401, 'Unauthorized');
    return;
  }

  let uid;
  try {
    ({ uid } = await verifyIdToken(token));
  } catch (err) {
    console.error('token verification failed:', err.message || err);
    rejectUpgrade(socket, 401, 'Unauthorized');
    return;
  }

  const { allowed, reason } = sessionLimiter.tryAcquire(uid);
  if (!allowed) {
    console.warn(`connection rejected for uid=${uid}: ${reason}`);
    rejectUpgrade(socket, 429, 'Too Many Requests');
    return;
  }

  // The slot is acquired before the upgrade completes, so it must be
  // handed back if the client vanishes mid-upgrade (or the upgrade throws)
  // and the callback below never runs — otherwise the uid's only session
  // slot leaks and every later connection is rejected as a duplicate.
  let upgraded = false;
  const releaseIfNotUpgraded = () => {
    if (!upgraded) sessionLimiter.release(uid, Date.now());
  };
  socket.once('close', releaseIfNotUpgraded);
  try {
    wss.handleUpgrade(req, socket, head, (ws) => {
      upgraded = true;
      socket.removeListener('close', releaseIfNotUpgraded);
      ws.uid = uid;
      ws.targetLanguage = targetLanguage;
      ws.speakerGender = speakerGender;
      wss.emit('connection', ws, req);
    });
  } catch (err) {
    console.error('websocket upgrade failed:', err.message || err);
    releaseIfNotUpgraded();
    socket.destroy();
  }
});

wss.on('connection', (ws) => {
  console.log(`client connected uid=${ws.uid} targetLanguage=${ws.targetLanguage} speakerGender=${ws.speakerGender}`);

  const session = new SpeechSession({
    speechClient,
    projectId: config.projectId,
    location: config.speechLocation,
    model: config.speechModel,
    sampleRateHertz: config.sampleRateHertz,
    audioChannelCount: config.audioChannelCount,
    audioEncoding: config.audioEncoding,
    restartMs: config.streamRestartMs,
    endpointingSensitivity: config.speechEndpointingSensitivity,
    speechEndTimeoutSeconds: config.speechEndTimeoutSeconds,
    maxPendingAudioBytes: config.maxPendingAudioBytes,
    label: ws.uid,
  });

  const translationPipeline = new TranslationPipeline({
    translationClient,
    llmTranslationClient,
    speakerGender: ws.speakerGender,
    llmTimeoutMs: config.llmTranslationTimeoutMs,
    llmContextSize: config.llmContextSize,
    targetLanguage: ws.targetLanguage,
    partialDebounceMs: config.translationPartialDebounceMs,
    label: ws.uid,
  });

  const send = (payload) => {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(payload));
  };

  // Chirp 3's raw transcripts feed the translation pipeline instead of
  // going straight to the client — see translationPipeline.js for the
  // debounce/sequence/passthrough rules that turn them into Hebrew (or
  // whatever targetLanguage is) partial/final events below.
  session.on('partial', ({ text, languageCode, sttReceivedAtMs, speechBeginAtMs, speechEndAtMs }) =>
    translationPipeline.handleTranscript(text, languageCode, false, sttReceivedAtMs, { speechBeginAtMs, speechEndAtMs }));
  session.on('final', ({ text, languageCode, sttReceivedAtMs, speechBeginAtMs, speechEndAtMs }) =>
    translationPipeline.handleTranscript(text, languageCode, true, sttReceivedAtMs, { speechBeginAtMs, speechEndAtMs }));

  translationPipeline.on('translated', ({ translatedText, sourceLanguage, targetLanguage, isFinal, sttReceivedAtMs, speechBeginAtMs, speechEndAtMs }) => {
    const sentAtMs = Date.now();
    const sinceSttMs = sttReceivedAtMs ? sentAtMs - sttReceivedAtMs : null;
    // speechBeginToSentMs/speechEndToSentMs: end-to-end latency from the
    // *person's own speech* (voice-activity events) to this message
    // leaving the server — see speechSession.js for where these originate.
    const beginToSentMs = speechBeginAtMs ? sentAtMs - speechBeginAtMs : null;
    const endToSentMs = speechEndAtMs ? sentAtMs - speechEndAtMs : null;
    console.log(`[uid=${ws.uid}] sending ${isFinal ? 'final' : 'partial'} to client (translated, sourceLanguage=${sourceLanguage || '(none)'}, targetLanguage=${targetLanguage}, length=${translatedText.length}`
      + `${sinceSttMs !== null ? `, totalSinceSttMs=${sinceSttMs}` : ''}`
      + `${beginToSentMs !== null ? `, speechBeginToSentMs=${beginToSentMs}` : ''}`
      + `${endToSentMs !== null ? `, speechEndToSentMs=${endToSentMs}` : ''})`);
    send({
      type: isFinal ? 'final' : 'partial', text: translatedText, languageCode: sourceLanguage, targetLanguage, translated: true,
      // Wall-clock (epoch) ms, forwarded so the Android client can compute
      // its own "speech begin -> displayed" latency — approximate, since it
      // depends on the phone's clock being reasonably in sync (unlike
      // SystemClock.elapsedRealtime()-based on-device measurements, which
      // are exact but can't cross devices).
      speechBeginAtMs, speechEndAtMs,
    });
  });
  // Translation failed: fall back to sending the original, untranslated
  // transcript with translated:false so the client can fall back to its
  // own (ML Kit) translation rather than showing nothing.
  translationPipeline.on('translationError', ({ text, sourceLanguage, targetLanguage, isFinal, error }) => {
    console.error(`[uid=${ws.uid}] translation error:`, error.message || error);
    send({ type: isFinal ? 'final' : 'partial', text, languageCode: sourceLanguage, targetLanguage, translated: false });
  });

  session.on('streamError', (err) => console.error('speech stream error:', err.message || err));
  session.on('fatal', (err) => {
    console.error('speech session fatal error:', err.message || err);
    send({ type: 'error', message: 'speech_session_failed' });
    ws.close();
  });

  session.start();

  // Hard ceiling on session lifetime, independent of the internal 5-minute
  // Speech-to-Text stream restarts, so a forgotten/stuck client can't rack
  // up cost indefinitely.
  const maxDurationTimer = setTimeout(() => {
    console.warn(`closing session uid=${ws.uid}: max session duration exceeded`);
    send({ type: 'error', message: 'session_duration_exceeded' });
    ws.close();
  }, config.maxSessionDurationMs);

  // Per-connection inbound audio rate ceiling (see config.js): the app
  // sends ~32 KB/s, so anything sustaining 4x that is flooding — close it
  // rather than forwarding unbounded audio to Speech-to-Text at our cost.
  const audioRateLimiter = new AudioRateLimiter({
    bytesPerSecond: config.maxAudioBytesPerSecond,
    burstBytes: config.audioRateLimitBurstBytes,
  });
  let audioRateExceeded = false;

  ws.on('message', (data, isBinary) => {
    if (isBinary) {
      if (!audioRateLimiter.tryConsume(data.length)) {
        if (!audioRateExceeded) {
          audioRateExceeded = true;
          console.warn(`closing session uid=${ws.uid}: inbound audio rate exceeded`);
          send({ type: 'error', message: 'audio_rate_exceeded' });
          ws.close(1008, 'audio rate exceeded');
        }
        return;
      }
      session.pushAudio(data);
    }
    // Non-binary (text/JSON) control messages are reserved for future use
    // (e.g. renegotiating sample rate); ignored for now.
  });

  // once(): ws normally emits both 'error' and 'close' for one disconnect,
  // and releasing the session slot twice could free the slot of a new
  // session this uid opened in between (see connectionGuards.js).
  const cleanup = once(() => {
    clearTimeout(maxDurationTimer);
    session.stop();
    translationPipeline.stop();
    sessionLimiter.release(ws.uid, Date.now());
  });

  ws.on('close', () => {
    console.log(`client disconnected uid=${ws.uid}`);
    cleanup();
  });

  ws.on('error', (err) => {
    console.error('websocket error:', err.message || err);
    cleanup();
  });
});

// Cloud Run requires the ingress container to listen on 0.0.0.0 (not
// 127.0.0.1) on the port given by the PORT env var.
httpServer.listen(config.port, '0.0.0.0', () => {
  console.log(`LiveTranslate backend listening on port ${config.port}`);
});
