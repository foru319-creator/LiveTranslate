'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const LlmTranslationClient = require('../src/llmTranslationClient');
const { buildTranslationPrompt } = LlmTranslationClient;

test('prompt carries context pairs, gender instruction, and output-only rule', () => {
  const { systemInstruction, contents } = buildTranslationPrompt({
    text: 'I am so done with this',
    sourceLanguage: 'en-US',
    targetLanguage: 'he',
    speakerGender: 'female',
    context: [
      { sourceText: 'You would not believe my day', translatedText: 'לא תאמיני איזה יום עבר עליי' },
    ],
  });

  assert.match(systemInstruction, /into Hebrew/);
  assert.match(systemInstruction, /speaker is a woman/);
  assert.match(systemInstruction, /feminine grammatical gender/);
  assert.match(systemInstruction, /slang/i);
  assert.match(systemInstruction, /Output ONLY the translation/);
  // Context is present but marked as not-to-retranslate, and the line to
  // translate comes last.
  assert.match(contents, /for context only/);
  assert.match(contents, /You would not believe my day -> לא תאמיני/);
  assert.ok(contents.trimEnd().endsWith('I am so done with this'));
});

test('male and unknown speaker gender produce the matching instruction', () => {
  const male = buildTranslationPrompt({ text: 'hi', targetLanguage: 'he', speakerGender: 'male' });
  assert.match(male.systemInstruction, /speaker is a man/);
  assert.match(male.systemInstruction, /masculine grammatical gender/);

  const unknown = buildTranslationPrompt({ text: 'hi', targetLanguage: 'he', speakerGender: 'unknown' });
  assert.match(unknown.systemInstruction, /infer it from the context/);
  // No context block when there is no history yet.
  assert.doesNotMatch(unknown.contents, /Previous lines/);
});

test('translateFinal posts to the Vertex endpoint and returns trimmed text', async () => {
  const requests = [];
  const client = new LlmTranslationClient({
    projectId: 'demo-project',
    location: 'europe-west1',
    model: 'gemini-2.5-flash',
    auth: { getClient: async () => ({ getAccessToken: async () => ({ token: 'test-token' }) }) },
    fetchImpl: async (url, options) => {
      requests.push({ url, options });
      return {
        ok: true,
        json: async () => ({
          candidates: [{ content: { parts: [{ text: '  נמאס לי מזה  ' }] } }],
        }),
      };
    },
  });

  const translated = await client.translateFinal({
    text: 'I am so done with this',
    sourceLanguage: 'en-US',
    targetLanguage: 'he',
    speakerGender: 'female',
    context: [],
  });

  assert.equal(translated, 'נמאס לי מזה');
  assert.equal(requests.length, 1);
  assert.match(requests[0].url, /^https:\/\/europe-west1-aiplatform\.googleapis\.com\/v1\/projects\/demo-project\/locations\/europe-west1\/publishers\/google\/models\/gemini-2\.5-flash:generateContent$/);
  assert.equal(requests[0].options.headers.Authorization, 'Bearer test-token');
  const body = JSON.parse(requests[0].options.body);
  assert.match(body.systemInstruction.parts[0].text, /professional live-subtitle translator/);
  assert.equal(body.generationConfig.thinkingConfig.thinkingBudget, 0);
});

test('translateFinal throws on HTTP error and on empty response (pipeline falls back)', async () => {
  const auth = { getClient: async () => ({ getAccessToken: async () => ({ token: 't' }) }) };

  const httpError = new LlmTranslationClient({
    projectId: 'p', auth,
    fetchImpl: async () => ({ ok: false, status: 403, json: async () => ({}) }),
  });
  await assert.rejects(
    httpError.translateFinal({ text: 'hi', targetLanguage: 'he' }),
    /HTTP 403/,
  );

  const empty = new LlmTranslationClient({
    projectId: 'p', auth,
    fetchImpl: async () => ({ ok: true, json: async () => ({ candidates: [] }) }),
  });
  await assert.rejects(
    empty.translateFinal({ text: 'hi', targetLanguage: 'he' }),
    /empty translation/,
  );
});
