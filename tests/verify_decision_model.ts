import assert from 'node:assert/strict';
import http from 'node:http';
import worker from '../cloudflare/worker';
import {
  DECISION_MODEL_STORAGE_KEY,
  StorageLike,
  hasConfiguredDecisionModel,
  loadDecisionModelConfig,
  saveDecisionModelConfig,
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

async function main() {
  testConfigPersistence();
  testEndpointBuilder();
  await testDecisionRequestsBatchingAndProxy();
  console.log('ALL DecisionModelService tests passed!');
}

main().catch((err) => {
  console.error('verify_decision_model failed:', err);
  process.exit(1);
});
