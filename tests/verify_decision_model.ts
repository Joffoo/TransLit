import assert from 'node:assert/strict';
import http from 'node:http';
import worker from '../cloudflare/worker';
import {
  DECISION_MODEL_PROFILES_STORAGE_KEY,
  DECISION_MODEL_STORAGE_KEY,
  StorageLike,
  createDecisionProfile,
  deleteDecisionProfile,
  duplicateDecisionProfile,
  getEffectiveDecisionModelConfig,
  hasConfiguredDecisionModel,
  loadDecisionModelConfig,
  loadDecisionModelProfileStore,
  saveDecisionModelConfig,
  saveDecisionModelProfileStore,
  selectDecisionProfile,
} from '../services/apiProfileService';
import {
  DecisionModelService,
  DecisionQuestion,
  buildDecisionsEndpointUrl,
} from '../services/decisionModelService';
import { FetchLike } from '../services/openAiTransport';
import { DecisionModelConfig } from '../types';

function createMemoryStorage(initial: Record<string, string> = {}): StorageLike & { data: Record<string, string> } {
  const data: Record<string, string> = { ...initial };
  return {
    data,
    getItem(key: string) {
      return Object.prototype.hasOwnProperty.call(data, key) ? data[key] : null;
    },
    setItem(key: string, value: string) {
      data[key] = value;
    },
    removeItem(key: string) {
      delete data[key];
    },
  };
}

function testConfigPersistence() {
  const emptyStorage = createMemoryStorage();
  const defaults = loadDecisionModelConfig(emptyStorage);
  assert.deepEqual(defaults, {
    enabled: false,
    provider: 'gemini-decision-2',
    apiKey: '',
    modelName: 'gemini-decision-2',
    baseUrl: '',
  });
  assert.equal(hasConfiguredDecisionModel(emptyStorage), false);
  assert.equal(hasConfiguredDecisionModel(null), false);

  const corruptStorage = createMemoryStorage({
    [DECISION_MODEL_STORAGE_KEY]: '{not-json',
  });
  assert.equal(loadDecisionModelConfig(corruptStorage).enabled, false);
  assert.equal(hasConfiguredDecisionModel(corruptStorage), false);

  const cfg: DecisionModelConfig = {
    enabled: true,
    provider: 'gemini-decision-2',
    apiKey: 'AIza-test-key',
    modelName: 'gemini-decision-2',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
  };
  saveDecisionModelConfig(cfg, emptyStorage);
  const loaded = loadDecisionModelConfig(emptyStorage);
  assert.deepEqual(loaded, cfg);
  assert.equal(hasConfiguredDecisionModel(emptyStorage), true);
  assert.equal(hasConfiguredDecisionModel(cfg), true);

  assert.equal(
    hasConfiguredDecisionModel({ ...cfg, enabled: false }),
    false
  );
  assert.equal(
    hasConfiguredDecisionModel({ ...cfg, apiKey: '   ' }),
    false
  );
}

function testEndpointBuilder() {
  assert.equal(
    buildDecisionsEndpointUrl(),
    'https://generativelanguage.googleapis.com/v1beta/decisions'
  );
  assert.equal(
    buildDecisionsEndpointUrl('   '),
    'https://generativelanguage.googleapis.com/v1beta/decisions'
  );
  assert.equal(
    buildDecisionsEndpointUrl('https://generativelanguage.googleapis.com/'),
    'https://generativelanguage.googleapis.com/v1beta/decisions'
  );
  assert.equal(
    buildDecisionsEndpointUrl('https://generativelanguage.googleapis.com/v1beta'),
    'https://generativelanguage.googleapis.com/v1beta/decisions'
  );
  assert.equal(
    buildDecisionsEndpointUrl('https://generativelanguage.googleapis.com/v1beta/'),
    'https://generativelanguage.googleapis.com/v1beta/decisions'
  );
  assert.equal(
    buildDecisionsEndpointUrl('https://generativelanguage.googleapis.com/v1beta/decisions/'),
    'https://generativelanguage.googleapis.com/v1beta/decisions'
  );
  assert.equal(
    buildDecisionsEndpointUrl('https://proxy.example.com/gemini'),
    'https://proxy.example.com/gemini/v1beta/decisions'
  );
  assert.equal(
    buildDecisionsEndpointUrl('https://proxy.example.com/gemini/v1beta/'),
    'https://proxy.example.com/gemini/v1beta/decisions'
  );
  assert.equal(
    buildDecisionsEndpointUrl('localhost:8080'),
    'http://localhost:8080/v1beta/decisions'
  );

  // TypeSafe AI JEV endpoint normalization
  assert.equal(
    buildDecisionsEndpointUrl(undefined, 'jev'),
    'https://api.typesafe.ai/v1/systemone'
  );
  assert.equal(
    buildDecisionsEndpointUrl('   ', 'jev'),
    'https://api.typesafe.ai/v1/systemone'
  );
  assert.equal(
    buildDecisionsEndpointUrl('https://api.typesafe.ai/', 'jev'),
    'https://api.typesafe.ai/v1/systemone'
  );
  assert.equal(
    buildDecisionsEndpointUrl('https://api.typesafe.ai/v1/', 'jev'),
    'https://api.typesafe.ai/v1/systemone'
  );
  assert.equal(
    buildDecisionsEndpointUrl('https://api.typesafe.ai/v1/systemone/', 'jev'),
    'https://api.typesafe.ai/v1/systemone'
  );
  assert.equal(
    buildDecisionsEndpointUrl('https://openrouter.ai/api/v1', 'jev'),
    'https://openrouter.ai/api/v1/systemone'
  );
  assert.equal(
    buildDecisionsEndpointUrl('https://openrouter.ai/api/v1/decisions', 'jev'),
    'https://openrouter.ai/api/v1/decisions'
  );
  assert.equal(
    buildDecisionsEndpointUrl('localhost:8080', 'jev'),
    'http://localhost:8080/v1/systemone'
  );
}

function testDecisionProfileStoreAndMigration() {
  // Legacy Google config auto-migrates into profile store
  const legacyStorage = createMemoryStorage({
    [DECISION_MODEL_STORAGE_KEY]: JSON.stringify({
      enabled: true,
      provider: 'gemini-decision-2',
      apiKey: 'AIza-legacy-key',
      modelName: 'gemini-decision-2',
      baseUrl: '',
    }),
  });
  let store = loadDecisionModelProfileStore(legacyStorage);
  assert.equal(store.enabled, true);
  assert.equal(store.profiles.length, 1);
  assert.equal(store.profiles[0].provider, 'gemini-decision-2');
  assert.equal(store.profiles[0].apiKey, 'AIza-legacy-key');
  assert.ok(legacyStorage.data[DECISION_MODEL_PROFILES_STORAGE_KEY]);

  // Add a TypeSafe JEV profile alongside Google Decision 2
  const createdJev = createDecisionProfile(store, {
    name: 'TypeSafe JEV',
    provider: 'jev',
    apiKey: 'ts_live_jev_key',
    modelName: 'jev-latest',
    baseUrl: '',
  });
  store = createdJev.store;
  saveDecisionModelProfileStore(store, legacyStorage);
  assert.equal(store.profiles.length, 2);
  assert.equal(getEffectiveDecisionModelConfig(store).provider, 'jev');
  assert.equal(loadDecisionModelConfig(legacyStorage).provider, 'jev');
  assert.equal(loadDecisionModelConfig(legacyStorage).modelName, 'jev-latest');
  assert.equal(hasConfiguredDecisionModel(legacyStorage), true);

  // Switch to 'none' preserves both profiles
  store = selectDecisionProfile(store, 'none');
  saveDecisionModelProfileStore(store, legacyStorage);
  assert.equal(store.enabled, false);
  assert.equal(store.profiles.length, 2);
  assert.equal(hasConfiguredDecisionModel(legacyStorage), false);

  // Switch back to Google profile without losing its key
  const googleId = store.profiles[0].id;
  store = selectDecisionProfile(store, googleId);
  saveDecisionModelProfileStore(store, legacyStorage);
  assert.equal(store.enabled, true);
  assert.equal(loadDecisionModelConfig(legacyStorage).provider, 'gemini-decision-2');
  assert.equal(loadDecisionModelConfig(legacyStorage).apiKey, 'AIza-legacy-key');

  // Duplicate and delete
  const dup = duplicateDecisionProfile(store, createdJev.profile.id);
  assert.ok(dup);
  store = dup.store;
  assert.equal(store.profiles.length, 3);
  assert.equal(dup.profile.provider, 'jev');
  store = deleteDecisionProfile(store, dup.profile.id);
  assert.equal(store.profiles.length, 2);
}

async function testDecisionRequestsBatchingAndProxy() {
  const capturedRequests: Array<{
    url: string;
    apiKey: string | undefined;
    body: any;
  }> = [];

  const upstreamServer = http.createServer(async (req, res) => {
    if (req.headers['origin']) {
      res.writeHead(403, { 'content-type': 'text/plain' });
      res.end('CORS Origin rejected');
      return;
    }

    const apiKeyHeader = req.headers['x-goog-api-key'];
    const apiKey = Array.isArray(apiKeyHeader) ? apiKeyHeader[0] : apiKeyHeader;
    if (apiKey !== 'goog-valid-key') {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 401, message: 'Unauthorized' } }));
      return;
    }

    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf-8') || '{}');

    capturedRequests.push({
      url: req.url || '',
      apiKey,
      body: parsed,
    });

    if (req.method === 'POST' && req.url === '/v1beta/decisions') {
      const answers: Record<string, any> = {};
      const entries = Object.entries<any>(parsed.questions || {});
      for (const [qid, q] of entries) {
        if (qid === 'q_uncalibrated') {
          answers[qid] = {
            type: 'choice',
            probabilities: { translate: 0.15, keep_original: 0.72, skip: 0.13 },
          };
        } else if (q.type === 'choice') {
          answers[qid] = {
            type: 'choice',
            choice: 'translate',
            probabilities: { translate: 0.91, keep_original: 0.06, skip: 0.03 },
            confidence: 0.91,
          };
        } else {
          answers[qid] = {
            type: 'noul',
            noul: qid === 'q_leak' ? 0.87 : 0.08,
            confidence: qid === 'q_leak' ? 0.87 : 0.92,
          };
        }
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          answers,
          usage: {
            total_input_tokens: entries.length * 10,
            total_output_tokens: 0,
            total_tokens: entries.length * 10,
          },
        })
      );
      return;
    }

    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not Found' }));
  });

  await new Promise<void>((resolve) => upstreamServer.listen(0, '127.0.0.1', resolve));
  const addr = upstreamServer.address();
  assert.ok(addr && typeof addr === 'object');
  const upstreamOrigin = `http://127.0.0.1:${addr.port}`;

  try {
    const workerProxyFetch: FetchLike = async (input, init) => {
      if (typeof input === 'string' && input.startsWith('/__api_proxy')) {
        const req = new Request(`https://translit.joffoo.workers.dev${input}`, {
          ...init,
          headers: {
            ...(init?.headers as Record<string, string>),
            Origin: 'https://translit.joffoo.workers.dev',
          },
        });
        return worker.fetch(req);
      }
      return fetch(input, init);
    };

    const service = new DecisionModelService(
      {
        enabled: true,
        provider: 'gemini-decision-2',
        apiKey: 'goog-valid-key',
        modelName: 'gemini-decision-2',
        baseUrl: `${upstreamOrigin}/v1beta/`,
      },
      {
        fetchImpl: workerProxyFetch,
        canUseProxy: true,
      }
    );

    const connected = await service.testConnection();
    assert.equal(connected, true);
    assert.equal(capturedRequests.length, 1);
    assert.equal(capturedRequests[0].url, '/v1beta/decisions');
    assert.equal(capturedRequests[0].apiKey, 'goog-valid-key');
    assert.equal(capturedRequests[0].body.model, 'gemini-decision-2');

    capturedRequests.length = 0;

    const mixedResult = await service.decide({
      input: 'Sample text',
      questions: {
        q_choice: {
          type: 'choice',
          instructions: 'Classify page',
          criteria: { translate: 'Book prose', keep_original: 'Index', skip: 'Copyright' },
        },
        q_uncalibrated: {
          type: 'choice',
          instructions: 'Infer choice from probabilities',
          criteria: { translate: 'Book prose', keep_original: 'Index', skip: 'Copyright' },
        },
        q_leak: {
          type: 'noul',
          instructions: 'Is there a leak?',
          criteria: { true_description: 'Yes', false_description: 'No' },
        },
        q_clean: {
          type: 'noul',
          instructions: 'Is there a leak?',
          criteria: { true_description: 'Yes', false_description: 'No' },
        },
      },
    });

    assert.equal(mixedResult.batchCount, 1);
    assert.deepEqual(mixedResult.answers.q_choice, {
      type: 'choice',
      choice: 'translate',
      probabilities: { translate: 0.91, keep_original: 0.06, skip: 0.03 },
      confidence: 0.91,
    });
    assert.deepEqual(mixedResult.answers.q_uncalibrated, {
      type: 'choice',
      choice: 'keep_original',
      probabilities: { translate: 0.15, keep_original: 0.72, skip: 0.13 },
      confidence: 0.72,
    });
    assert.deepEqual(mixedResult.answers.q_leak, {
      type: 'noul',
      noul: 0.87,
      confidence: 0.87,
    });
    assert.deepEqual(mixedResult.answers.q_clean, {
      type: 'noul',
      noul: 0.08,
      confidence: 0.92,
    });
    assert.deepEqual(mixedResult.usage, {
      totalInputTokens: 40,
      totalOutputTokens: 0,
      totalTokens: 40,
    });

    capturedRequests.length = 0;

    const largeQuestions: Record<string, DecisionQuestion> = {};
    for (let i = 0; i < 205; i++) {
      largeQuestions[`q_${i}`] = {
        type: 'noul',
        instructions: `Check ${i}`,
        criteria: { true_description: 'Leak', false_description: 'Clean' },
      };
    }

    const batchedResult = await service.decide({
      input: 'Batch input',
      questions: largeQuestions,
    });

    assert.equal(batchedResult.batchCount, 3);
    assert.equal(capturedRequests.length, 3);
    assert.equal(Object.keys(capturedRequests[0].body.questions).length, 100);
    assert.equal(Object.keys(capturedRequests[1].body.questions).length, 100);
    assert.equal(Object.keys(capturedRequests[2].body.questions).length, 5);
    assert.equal(Object.keys(batchedResult.answers).length, 205);
    assert.equal(batchedResult.usage.totalInputTokens, 2050);
    assert.equal(batchedResult.usage.totalTokens, 2050);

    const emptyResult = await service.decide({
      input: 'Nothing',
      questions: {},
    });
    assert.equal(emptyResult.batchCount, 0);
    assert.deepEqual(emptyResult.answers, {});
    assert.deepEqual(emptyResult.usage, {
      totalInputTokens: 0,
      totalOutputTokens: 0,
      totalTokens: 0,
    });

    const badKeyService = new DecisionModelService(
      {
        enabled: true,
        provider: 'gemini-decision-2',
        apiKey: 'wrong-key',
        modelName: 'gemini-decision-2',
        baseUrl: upstreamOrigin,
      },
      {
        fetchImpl: workerProxyFetch,
        canUseProxy: true,
        maxRetries: 2,
        initialRetryDelayMs: 10,
      }
    );
    await assert.rejects(() => badKeyService.testConnection(), /401/);

    let proxyAttempts = 0;
    let directAttempts = 0;
    const directFallbackFetch: FetchLike = async (input, init) => {
      if (typeof input === 'string' && input.startsWith('/__api_proxy')) {
        proxyAttempts += 1;
        return new Response('Method Not Allowed', { status: 405 });
      }
      directAttempts += 1;
      return fetch(input, init);
    };
    const directFallbackService = new DecisionModelService(
      {
        enabled: true,
        provider: 'gemini-decision-2',
        apiKey: 'goog-valid-key',
        modelName: 'gemini-decision-2',
        baseUrl: upstreamOrigin,
      },
      {
        fetchImpl: directFallbackFetch,
        canUseProxy: true,
      }
    );
    assert.equal(await directFallbackService.testConnection(), true);
    assert.equal(proxyAttempts, 1);
    assert.equal(directAttempts, 1);
  } finally {
    await new Promise<void>((resolve) => upstreamServer.close(() => resolve()));
  }
}

async function testJevDecisionProtocolAndProxy() {
  const capturedRequests: Array<{
    url: string;
    auth: string | undefined;
    googKey: string | undefined;
    body: any;
  }> = [];

  const upstreamServer = http.createServer(async (req, res) => {
    if (req.headers['origin']) {
      res.writeHead(403, { 'content-type': 'text/plain' });
      res.end('CORS Origin rejected');
      return;
    }

    const authHeader = req.headers['authorization'];
    const auth = Array.isArray(authHeader) ? authHeader[0] : authHeader;
    const googHeader = req.headers['x-goog-api-key'];
    const googKey = Array.isArray(googHeader) ? googHeader[0] : googHeader;
    if (auth !== 'Bearer ts-valid-jev-key') {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 401, message: 'Invalid TypeSafe token' } }));
      return;
    }

    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf-8') || '{}');

    capturedRequests.push({
      url: req.url || '',
      auth,
      googKey,
      body: parsed,
    });

    if (req.method === 'POST' && req.url === '/v1/systemone') {
      const answers: Record<string, any> = {};
      for (const [qid, q] of Object.entries<any>(parsed.questions || {})) {
        if (qid === 'q_choice_array_probs') {
          answers[qid] = {
            type: 'choice',
            choice: 'keep_original',
            probs: [0.05, 0.91, 0.04],
          };
        } else if (q.type === 'choice') {
          answers[qid] = {
            type: 'choice',
            choice: 'skip',
            probabilities: { translate: 0.02, keep_original: 0.06, skip: 0.92 },
            confidence: 0.92,
          };
        } else {
          answers[qid] = {
            type: 'noul',
            noul: 0.14,
          };
        }
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          model: 'jev-1.16.0',
          answers,
          usage: {
            input_tokens: 88,
            output_tokens: 6,
          },
        })
      );
      return;
    }

    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not Found' }));
  });

  await new Promise<void>((resolve) => upstreamServer.listen(0, '127.0.0.1', resolve));
  const addr = upstreamServer.address();
  assert.ok(addr && typeof addr === 'object');
  const upstreamOrigin = `http://127.0.0.1:${addr.port}`;

  try {
    const workerProxyFetch: FetchLike = async (input, init) => {
      if (typeof input === 'string' && input.startsWith('/__api_proxy')) {
        const req = new Request(`https://translit.joffoo.workers.dev${input}`, {
          ...init,
          headers: {
            ...(init?.headers as Record<string, string>),
            Origin: 'https://translit.joffoo.workers.dev',
          },
        });
        return worker.fetch(req);
      }
      return fetch(input, init);
    };

    const jevService = new DecisionModelService(
      {
        enabled: true,
        provider: 'jev',
        apiKey: 'ts-valid-jev-key',
        modelName: 'jev-latest',
        baseUrl: upstreamOrigin,
      },
      {
        fetchImpl: workerProxyFetch,
        canUseProxy: true,
      }
    );

    const connected = await jevService.testConnection();
    assert.equal(connected, true);
    assert.equal(capturedRequests.length, 1);
    assert.equal(capturedRequests[0].url, '/v1/systemone');
    assert.equal(capturedRequests[0].auth, 'Bearer ts-valid-jev-key');
    assert.equal(capturedRequests[0].googKey, undefined);
    assert.equal(capturedRequests[0].body.model, 'jev-latest');
    assert.equal(capturedRequests[0].body.state, 'Connection health check.');
    assert.equal(capturedRequests[0].body.input, undefined);
    assert.deepEqual(capturedRequests[0].body.questions.ping.criteria, {
      true: 'Yes, this is a health check prompt.',
      false: 'No.',
    });

    capturedRequests.length = 0;

    const result = await jevService.decide({
      input: 'Copyright © 2025 Example Press',
      questions: {
        q_choice: {
          type: 'choice',
          instructions: 'Classify page',
          criteria: { translate: 'Prose', keep_original: 'Index', skip: 'Copyright' },
        },
        q_choice_array_probs: {
          type: 'choice',
          instructions: 'Classify page with array probs',
          criteria: { translate: 'Prose', keep_original: 'Index', skip: 'Copyright' },
        },
        q_noul: {
          type: 'noul',
          instructions: 'Is there an untranslated leak?',
          criteria: { true_description: 'Leak exists', false_description: 'Clean' },
        },
      },
    });

    assert.equal(result.answers.q_choice.type, 'choice');
    if (result.answers.q_choice.type === 'choice') {
      assert.equal(result.answers.q_choice.choice, 'skip');
      assert.equal(result.answers.q_choice.confidence, 0.92);
    }
    assert.equal(result.answers.q_choice_array_probs.type, 'choice');
    if (result.answers.q_choice_array_probs.type === 'choice') {
      assert.equal(result.answers.q_choice_array_probs.choice, 'keep_original');
      assert.equal(result.answers.q_choice_array_probs.probabilities.keep_original, 0.91);
      assert.equal(result.answers.q_choice_array_probs.confidence, 0.91);
    }
    assert.deepEqual(result.answers.q_noul, {
      type: 'noul',
      noul: 0.14,
      confidence: 0.86,
    });
    assert.deepEqual(result.usage, {
      totalInputTokens: 88,
      totalOutputTokens: 6,
      totalTokens: 94,
    });

    const badJevService = new DecisionModelService(
      {
        enabled: true,
        provider: 'jev',
        apiKey: 'wrong-jev-key',
        modelName: 'jev-latest',
        baseUrl: upstreamOrigin,
      },
      {
        fetchImpl: workerProxyFetch,
        canUseProxy: true,
        maxRetries: 1,
        initialRetryDelayMs: 10,
      }
    );
    await assert.rejects(() => badJevService.testConnection(), /401/);
  } finally {
    await new Promise<void>((resolve) => upstreamServer.close(() => resolve()));
  }
}

async function main() {
  testConfigPersistence();
  testEndpointBuilder();
  testDecisionProfileStoreAndMigration();
  await testDecisionRequestsBatchingAndProxy();
  await testJevDecisionProtocolAndProxy();
  console.log('ALL DecisionModelService tests passed!');
}

main().catch((err) => {
  console.error('verify_decision_model failed:', err);
  process.exit(1);
});
