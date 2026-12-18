'use strict';

function required(name, fallback) {
  const value = process.env[name];
  if (value !== undefined && value !== '') return value;
  if (fallback !== undefined) return fallback;
  throw new Error(`Missing required environment variable: ${name}`);
}

const config = {
  port: parseInt(process.env.PORT || '8080', 10),

  projectId: required('GOOGLE_CLOUD_PROJECT', 'livetranslate-508621'),
  // Chirp 3 is only GA in the "us" and "eu" multi-region locations (not
  // per-region locations like "us-central1") as of the current Speech-to-Text
  // docs. This is independent of which Cloud Run region the service itself
  // runs in.
  // 'eu' (not 'us'): Chirp 3 is GA in both multi-regions, and the app's
  // users are in Israel — the eu endpoint plus a europe-west1 Cloud Run
  // deployment (see README) keeps every network hop short.
  speechLocation: process.env.SPEECH_LOCATION || 'eu',
  speechModel: process.env.SPEECH_MODEL || 'chirp_3',

  // Chirp 3's default endpointing (ENDPOINTING_SENSITIVITY_STANDARD) is
  // tuned for offline-style accuracy, not live captioning, and can take
  // ~2.4s of silence before finalizing even a short utterance. SHORT is the
  // safer of the two faster options (vs. SUPERSHORT, which targets single
  // words/commands and can fragment longer natural sentences) — see
  // speechSession.js for the full rationale.
  speechEndpointingSensitivity: process.env.SPEECH_ENDPOINTING_SENSITIVITY || 'ENDPOINTING_SENSITIVITY_SHORT',
  // How long Chirp 3 waits in silence before finalizing the current
  // utterance.
  speechEndTimeoutSeconds: parseFloat(process.env.SPEECH_END_TIMEOUT_SECONDS || '1'),

  sampleRateHertz: parseInt(process.env.SAMPLE_RATE_HZ || '16000', 10),
  audioChannelCount: 1,
  audioEncoding: 'LINEAR16',

  // Google Cloud Speech-to-Text streaming sessions are capped at 5 minutes
  // (300s) of audio per stream. Restart with a fresh stream well before that
  // limit so the swap is invisible to the client instead of racing the
  // server-side cutoff.
  streamRestartMs: parseInt(process.env.STREAM_RESTART_MS || String(4 * 60 * 1000 + 45 * 1000), 10),

  // Firebase project used to verify ID tokens presented by the Android app.
  // Defaults to the same GCP project (Firebase is added on top of it), so no
  // separate project ID normally needs to be configured.
  firebaseProjectId: process.env.FIREBASE_PROJECT_ID || process.env.GOOGLE_CLOUD_PROJECT || 'livetranslate-508621',

  // Cloud Translation target language. The client can override this per
  // connection via a `?targetLanguage=` query param on the WebSocket URL
  // (see server.js) — this is only the fallback when it doesn't. Hebrew for
  // now; a future UI language picker sends the query param instead of
  // needing any backend change.
  defaultTargetLanguage: process.env.TARGET_LANGUAGE || 'he',

  // How long a partial transcript must stay unchanged before it's sent to
  // Cloud Translation. Every new partial resets this, so a fast run of
  // interim updates collapses into one translation call instead of one per
  // tiny fragment — short enough to still feel live.
  translationPartialDebounceMs: parseInt(process.env.TRANSLATION_PARTIAL_DEBOUNCE_MS || '150', 10),

  // LLM layer for finals (see llmTranslationClient.js): Gemini on Vertex
  // AI with recent-final context and speaker gender, for gender agreement,
  // slang and register that sentence-by-sentence NMT misses. Partials stay
  // on fast Cloud Translation v2; finals fall back to v2 on LLM
  // timeout/error. Set LLM_TRANSLATION_ENABLED=false to disable entirely
  // (e.g. before the Vertex AI API / IAM role are set up in the project).
  llmTranslationEnabled: process.env.LLM_TRANSLATION_ENABLED !== 'false',
  geminiModel: process.env.GEMINI_MODEL || 'gemini-2.5-flash',
  vertexLocation: process.env.VERTEX_LOCATION || 'europe-west1',
  llmTranslationTimeoutMs: parseInt(process.env.LLM_TRANSLATION_TIMEOUT_MS || '2500', 10),
  llmContextSize: parseInt(process.env.LLM_CONTEXT_SIZE || '5', 10),

  // Cost/abuse controls: how many concurrent sessions one authenticated user
  // may hold, how often they may open new ones, and a hard ceiling on how
  // long any single session is allowed to run regardless of activity.
  maxConcurrentSessionsPerUid: parseInt(process.env.MAX_CONCURRENT_SESSIONS_PER_UID || '1', 10),
  maxConnectsPerWindow: parseInt(process.env.MAX_CONNECTS_PER_WINDOW || '10', 10),
  rateLimitWindowMs: parseInt(process.env.RATE_LIMIT_WINDOW_MS || String(5 * 60 * 1000), 10),
  maxSessionDurationMs: parseInt(process.env.MAX_SESSION_DURATION_MS || String(30 * 60 * 1000), 10),

  // Inbound audio guards (see server.js / connectionGuards.js /
  // speechSession.js). The app sends 16 kHz LINEAR16 mono ≈ 32 KB/s in
  // ~3.2 KB chunks (100 ms each, 10 messages/sec), so a 64 KB max
  // WebSocket message and a sustained
  // 128 KB/s ceiling (4x the real rate, with a 256 KB burst allowance for
  // network catch-up) never affect a legitimate client, but stop a
  // flooding one from running up Speech-to-Text cost or memory. The
  // pending-audio cap bounds what queues up while the STT stream is down
  // or applying backpressure (~16 seconds of audio).
  wsMaxPayloadBytes: parseInt(process.env.WS_MAX_PAYLOAD_BYTES || String(64 * 1024), 10),
  maxAudioBytesPerSecond: parseInt(process.env.MAX_AUDIO_BYTES_PER_SECOND || String(128 * 1024), 10),
  audioRateLimitBurstBytes: parseInt(process.env.AUDIO_RATE_LIMIT_BURST_BYTES || String(256 * 1024), 10),
  maxPendingAudioBytes: parseInt(process.env.MAX_PENDING_AUDIO_BYTES || String(512 * 1024), 10),
};

module.exports = config;
