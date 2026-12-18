'use strict';

// Context-aware translation of *final* utterances with a Gemini model on
// Vertex AI. Cloud Translation v2 (translationClient.js) still handles
// partials for speed and is the fallback here; this layer exists because
// sentence-by-sentence NMT has no conversation context and no idea who is
// speaking, so it guesses Hebrew gender agreement and flattens slang and
// register. A language model given the previous lines and the speaker's
// gender does all three noticeably better.
//
// Auth: google-auth-library with Application Default Credentials — on
// Cloud Run that's the attached service account (needs
// roles/aiplatform.user and the Vertex AI API enabled), locally it's
// `gcloud auth application-default login`. No keys in code, same pattern
// as the Speech/Translation clients.
//
// Plain REST + global fetch (Node >= 20) instead of the Vertex SDK: one
// generateContent call is all we need, and this keeps the dependency
// surface to google-auth-library, which the other Google clients already
// pull in transitively.

const LANGUAGE_NAMES = {
  he: 'Hebrew', en: 'English', es: 'Spanish', fr: 'French', de: 'German',
  it: 'Italian', pt: 'Portuguese', ru: 'Russian', ar: 'Arabic',
  tr: 'Turkish', zh: 'Chinese', ja: 'Japanese', ko: 'Korean',
  nl: 'Dutch', pl: 'Polish', uk: 'Ukrainian', hi: 'Hindi', fa: 'Persian',
  ur: 'Urdu', id: 'Indonesian', vi: 'Vietnamese', th: 'Thai',
};

function languageName(code) {
  const short = String(code || '').split(/[-_]/)[0].toLowerCase();
  return LANGUAGE_NAMES[short] || code || 'the target language';
}

// Builds the { systemInstruction, contents } pair for one final. Pure and
// exported so tests can pin the prompt contract (context included, gender
// instruction present, output-only rule) without any network.
function buildTranslationPrompt({ text, sourceLanguage, targetLanguage, speakerGender = 'unknown', context = [] }) {
  const target = languageName(targetLanguage);
  const source = sourceLanguage ? languageName(sourceLanguage) : 'the detected source language';

  const genderInstruction = speakerGender === 'female'
    ? 'The speaker is a woman: use feminine grammatical gender for the speaker in the translation.'
    : speakerGender === 'male'
      ? 'The speaker is a man: use masculine grammatical gender for the speaker in the translation.'
      : 'The speaker\'s gender is not specified: infer it from the context when the source text or previous lines reveal it; otherwise choose the most natural reading.';

  const systemInstruction = [
    `You are a professional live-subtitle translator. Translate the user's line from ${source} into ${target}.`,
    'Translate naturally, the way a native speaker would actually say it — never word-for-word.',
    'Preserve slang, idioms, humor, profanity and register: render their meaning and tone in equivalent natural phrasing, do not sanitize or formalize.',
    'Keep names, numbers and quoted terms as they are.',
    genderInstruction,
    'Also match grammatical gender for anyone addressed or referred to, using the context.',
    'The previous lines are context only — do not re-translate or repeat them.',
    'Output ONLY the translation of the final line: no explanations, no quotes, no labels.',
  ].join(' ');

  const contextBlock = context.length
    ? 'Previous lines (source -> translation), for context only:\n'
      + context.map((pair) => `${pair.sourceText} -> ${pair.translatedText}`).join('\n')
      + '\n\n'
    : '';

  return {
    systemInstruction,
    contents: `${contextBlock}Translate this line:\n${text}`,
  };
}

class LlmTranslationClient {
  constructor({ projectId, location = 'europe-west1', model = 'gemini-2.5-flash', auth = null, fetchImpl = null } = {}) {
    if (!projectId) throw new Error('LlmTranslationClient requires a projectId');
    this.projectId = projectId;
    this.location = location;
    this.model = model;
    // Injectable for tests; in production these resolve lazily so merely
    // constructing the client (e.g. with the LLM layer disabled by env in
    // a test) never touches credentials or the network.
    this._auth = auth;
    this._fetch = fetchImpl || ((...args) => fetch(...args));
  }

  _endpoint() {
    const host = this.location === 'global'
      ? 'aiplatform.googleapis.com'
      : `${this.location}-aiplatform.googleapis.com`;
    return `https://${host}/v1/projects/${this.projectId}/locations/${this.location}`
      + `/publishers/google/models/${this.model}:generateContent`;
  }

  async _accessToken() {
    if (!this._auth) {
      // Required lazily: keeps module load (and unit tests that only use
      // buildTranslationPrompt) free of credential machinery.
      const { GoogleAuth } = require('google-auth-library');
      this._auth = new GoogleAuth({ scopes: ['https://www.googleapis.com/auth/cloud-platform'] });
    }
    const client = await this._auth.getClient();
    const { token } = await client.getAccessToken();
    if (!token) throw new Error('could not obtain a Google access token');
    return token;
  }

  // Translates one final utterance. Throws on any failure (HTTP error,
  // empty/blocked response) — the pipeline catches and falls back to
  // Cloud Translation v2, so a subtitle is never lost to this layer.
  async translateFinal({ text, sourceLanguage, targetLanguage, speakerGender, context, signal }) {
    const { systemInstruction, contents } = buildTranslationPrompt({
      text, sourceLanguage, targetLanguage, speakerGender, context,
    });
    const token = await this._accessToken();
    const response = await this._fetch(this._endpoint(), {
      method: 'POST',
      signal,
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: systemInstruction }] },
        contents: [{ role: 'user', parts: [{ text: contents }] }],
        generationConfig: {
          // Translation wants fidelity, not creativity; thinking off keeps
          // first-token latency minimal on Flash models.
          temperature: 0.2,
          maxOutputTokens: 1024,
          thinkingConfig: { thinkingBudget: 0 },
        },
      }),
    });
    if (!response.ok) {
      // Status only — never log the request/response text (transcripts).
      throw new Error(`Vertex AI generateContent failed: HTTP ${response.status}`);
    }
    const data = await response.json();
    const parts = data?.candidates?.[0]?.content?.parts || [];
    const translated = parts.map((part) => part.text || '').join('').trim();
    if (!translated) throw new Error('Vertex AI returned an empty translation');
    return translated;
  }
}

module.exports = LlmTranslationClient;
module.exports.buildTranslationPrompt = buildTranslationPrompt;
module.exports.languageName = languageName;
