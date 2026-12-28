import { DecisionModelConfig, DecisionModelProvider } from '../types';
import {
  FetchTransportHints,
  FetchTransportOptions,
  fetchViaProxyOrDirect,
} from './openAiTransport';

export const DEFAULT_DECISION_BASE_URL = 'https://generativelanguage.googleapis.com';
export const DEFAULT_DECISION_MODEL = 'gemini-decision-2';
export const DEFAULT_JEV_BASE_URL = 'https://api.typesafe.ai';
export const DEFAULT_JEV_MODEL = 'jev-latest';
export const MAX_DECISION_QUESTIONS_PER_BATCH = 100;

export function getDecisionProviderDefaults(provider: DecisionModelProvider = 'gemini-decision-2'): {
  baseUrl: string;
  modelName: string;
} {
  if (provider === 'jev') {
    return {
      baseUrl: DEFAULT_JEV_BASE_URL,
      modelName: DEFAULT_JEV_MODEL,
    };
  }
  return {
    baseUrl: DEFAULT_DECISION_BASE_URL,
    modelName: DEFAULT_DECISION_MODEL,
  };
}

export interface DecisionChoiceQuestion {
  type: 'choice';
  instructions: string;
  criteria: Record<string, string>;
}

export interface DecisionNoulQuestion {
  type: 'noul';
  instructions: string;
  criteria: {
    true_description: string;
    false_description: string;
  };
}

export type DecisionQuestion = DecisionChoiceQuestion | DecisionNoulQuestion;

export interface DecisionChoiceAnswer {
  type: 'choice';
  choice: string;
  probabilities: Record<string, number>;
  confidence: number;
}

export interface DecisionNoulAnswer {
  type: 'noul';
  noul: number;
  confidence: number;
}

export type DecisionAnswer = DecisionChoiceAnswer | DecisionNoulAnswer;

export interface DecisionsUsage {
  totalInputTokens: number;
  totalOutputTokens: number;
  totalTokens: number;
}

export interface DecisionBatchRequest {
  input: string;
  questions: Record<string, DecisionQuestion>;
  model?: string;
  signal?: AbortSignal;
}

export interface DecisionBatchResult {
  answers: Record<string, DecisionAnswer>;
  usage: DecisionsUsage;
  batchCount: number;
}

export interface DecisionModelServiceOptions extends FetchTransportOptions {
  abortSignal?: AbortSignal;
  maxRetries?: number;
  initialRetryDelayMs?: number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  maxQuestionsPerBatch?: number;
}

export function buildDecisionsEndpointUrl(
  rawBaseUrl?: string,
  provider: DecisionModelProvider = 'gemini-decision-2'
): string {
  let cleanBase = (rawBaseUrl || '').trim().replace(/\/+$/, '');
  if (!cleanBase) {
    return provider === 'jev'
      ? `${DEFAULT_JEV_BASE_URL}/v1/systemone`
      : `${DEFAULT_DECISION_BASE_URL}/v1beta/decisions`;
  }
  if (!/^[a-zA-Z][a-zA-Z\d+\-.]*:\/\//.test(cleanBase) && !cleanBase.startsWith('/')) {
    const isLocal = /^(?:localhost|127\.\d+\.\d+\.\d+|\[::1\])(?::\d+)?(?:\/|$)/i.test(cleanBase);
    cleanBase = `${isLocal ? 'http' : 'https'}://${cleanBase}`;
  }

  if (provider === 'jev') {
    if (
      /\/v1\/systemone$/i.test(cleanBase) ||
      /\/systemone$/i.test(cleanBase) ||
      /\/decisions$/i.test(cleanBase)
    ) {
      return cleanBase;
    }
    if (/\/v1$/i.test(cleanBase)) {
      return `${cleanBase}/systemone`;
    }
    return `${cleanBase}/v1/systemone`;
  }

  if (/\/v1beta\/decisions$/i.test(cleanBase) || /\/decisions$/i.test(cleanBase)) {
    return cleanBase;
  }
  if (/\/v1beta$/i.test(cleanBase)) {
    return `${cleanBase}/decisions`;
  }
  return `${cleanBase}/v1beta/decisions`;
}

function serializeQuestionsForProvider(
  questions: Record<string, DecisionQuestion>,
  provider: DecisionModelProvider
): Record<string, unknown> {
  if (provider !== 'jev') {
    return questions;
  }
  const mapped: Record<string, unknown> = {};
  for (const [qid, q] of Object.entries(questions)) {
    if (q.type === 'noul') {
      mapped[qid] = {
        type: 'noul',
        instructions: q.instructions,
        criteria: {
          true: q.criteria.true_description,
          false: q.criteria.false_description,
        },
      };
    } else {
      mapped[qid] = {
        type: 'choice',
        instructions: q.instructions,
        criteria: q.criteria,
      };
    }
  }
  return mapped;
}

function clampUnitInterval(value: unknown, fallback = 0): number {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(1, Math.max(0, num));
}

function parseDecisionAnswer(
  raw: any,
  question: DecisionQuestion
): DecisionAnswer {
  const rawType = raw?.type === 'choice' || raw?.type === 'noul' ? raw.type : question.type;

  if (rawType === 'choice') {
    const probabilities: Record<string, number> = {};
    const rawProbs = raw?.probabilities ?? raw?.probs;
    if (Array.isArray(rawProbs) && question.type === 'choice') {
      const optionKeys = Object.keys(question.criteria);
      optionKeys.forEach((label, idx) => {
        if (idx < rawProbs.length) {
          probabilities[label] = clampUnitInterval(rawProbs[idx], 0);
        }
      });
    } else if (rawProbs && typeof rawProbs === 'object') {
      for (const [label, prob] of Object.entries(rawProbs)) {
        probabilities[label] = clampUnitInterval(prob, 0);
      }
    }

    let choice = typeof raw?.choice === 'string' && raw.choice.trim() ? raw.choice.trim() : '';
    let bestProb = choice && Object.prototype.hasOwnProperty.call(probabilities, choice)
      ? probabilities[choice]
      : 0;

    if (!choice) {
      let maxProb = -1;
      for (const [label, prob] of Object.entries(probabilities)) {
        if (prob > maxProb) {
          maxProb = prob;
          choice = label;
        }
      }
      bestProb = maxProb >= 0 ? maxProb : 0;
    }

    const confidence =
      raw?.confidence !== undefined && Number.isFinite(Number(raw.confidence))
        ? clampUnitInterval(raw.confidence, bestProb)
        : bestProb;

    return {
      type: 'choice',
      choice,
      probabilities,
      confidence,
    };
  }

  const noul = clampUnitInterval(raw?.noul, 0);
  const confidence =
    raw?.confidence !== undefined && Number.isFinite(Number(raw.confidence))
      ? clampUnitInterval(raw.confidence, Math.max(noul, 1 - noul))
      : Math.max(noul, 1 - noul);

  return {
    type: 'noul',
    noul,
    confidence,
  };
}

function parseUsage(rawUsage: any): DecisionsUsage {
  if (!rawUsage || typeof rawUsage !== 'object') {
    return { totalInputTokens: 0, totalOutputTokens: 0, totalTokens: 0 };
  }
  const totalInputTokens = Number(rawUsage.total_input_tokens ?? rawUsage.input_tokens ?? 0) || 0;
  const totalOutputTokens = Number(rawUsage.total_output_tokens ?? rawUsage.output_tokens ?? 0) || 0;
  const totalTokens =
    Number(rawUsage.total_tokens ?? totalInputTokens + totalOutputTokens) || 0;
  return {
    totalInputTokens,
    totalOutputTokens,
    totalTokens,
  };
}

async function defaultAbortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (!signal) {
    await new Promise((resolve) => setTimeout(resolve, ms));
    return;
  }
  await new Promise<void>((resolve, reject) => {
    if (signal.aborted) {
      const abortErr = new Error('Aborted');
      abortErr.name = 'AbortError';
      reject(abortErr);
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      const abortErr = new Error('Aborted');
      abortErr.name = 'AbortError';
      reject(abortErr);
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export class DecisionModelService {
  private config: DecisionModelConfig;
  private abortSignal?: AbortSignal;
  private fetchOptions: FetchTransportOptions;
  private maxRetries: number;
  private initialRetryDelayMs: number;
  private sleepFn: (ms: number, signal?: AbortSignal) => Promise<void>;
  private maxQuestionsPerBatch: number;
  private transportHints: FetchTransportHints = {};

  constructor(config: DecisionModelConfig, options?: DecisionModelServiceOptions) {
    this.config = config;
    this.abortSignal = options?.abortSignal;
    this.fetchOptions = {
      fetchImpl: options?.fetchImpl,
      canUseProxy: options?.canUseProxy,
    };
    this.maxRetries = options?.maxRetries ?? 2;
    this.initialRetryDelayMs = options?.initialRetryDelayMs ?? 1500;
    this.sleepFn = options?.sleep ?? defaultAbortableSleep;
    const requestedBatch = options?.maxQuestionsPerBatch ?? MAX_DECISION_QUESTIONS_PER_BATCH;
    this.maxQuestionsPerBatch = Math.min(
      MAX_DECISION_QUESTIONS_PER_BATCH,
      Math.max(1, Math.floor(requestedBatch))
    );
  }

  private async retry<T>(
    operation: () => Promise<T>,
    signal?: AbortSignal,
    retries: number = this.maxRetries,
    delay: number = this.initialRetryDelayMs
  ): Promise<T> {
    try {
      return await operation();
    } catch (error: any) {
      if (signal?.aborted || error?.name === 'AbortError' || retries <= 0) {
        throw error;
      }
      const status = typeof error?.status === 'number' ? error.status : undefined;
      if (status === 400 || status === 401 || status === 403 || status === 404 || status === 405) {
        throw error;
      }
      const nextDelay = status === 429 ? Math.max(delay * 1.5, 3000) : delay * 2;
      await this.sleepFn(nextDelay, signal);
      return this.retry(operation, signal, retries - 1, nextDelay);
    }
  }

  private async executeSingleBatch(
    provider: DecisionModelProvider,
    endpointUrl: string,
    apiKey: string,
    model: string,
    input: string,
    questions: Record<string, DecisionQuestion>,
    signal?: AbortSignal
  ): Promise<{ answers: Record<string, DecisionAnswer>; usage: DecisionsUsage }> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      ...(provider === 'jev'
        ? { Authorization: `Bearer ${apiKey}` }
        : { 'x-goog-api-key': apiKey }),
    };

    const payload =
      provider === 'jev'
        ? {
            model,
            state: input,
            questions: serializeQuestionsForProvider(questions, provider),
          }
        : {
            model,
            input,
            questions,
          };

    const init: RequestInit = {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
    };
    if (signal) {
      init.signal = signal;
    }

    const response = await fetchViaProxyOrDirect(
      endpointUrl,
      init,
      this.transportHints,
      this.fetchOptions
    );

    const rawText = await response.text();
    if (!response.ok) {
      const err = new Error(`Decisions API Error ${response.status}: ${rawText}`);
      (err as any).status = response.status;
      throw err;
    }

    let data: any;
    try {
      data = JSON.parse(rawText);
    } catch {
      throw new Error(`Decisions API returned non-JSON response: ${rawText.trim().slice(0, 160)}`);
    }

    if (data?.error) {
      const errObj = data.error;
      const msg = errObj?.message || (typeof errObj === 'string' ? errObj : JSON.stringify(errObj));
      const err = new Error(`Decisions API Error: ${msg}`);
      const numericStatus = Number(errObj?.code ?? errObj?.status);
      if (Number.isInteger(numericStatus) && numericStatus >= 400 && numericStatus < 600) {
        (err as any).status = numericStatus;
      }
      throw err;
    }

    const rawAnswers = data?.answers;
    if (!rawAnswers || typeof rawAnswers !== 'object') {
      throw new Error('Decisions API response missing answers object');
    }

    const answers: Record<string, DecisionAnswer> = {};
    for (const [qid, question] of Object.entries(questions)) {
      if (!Object.prototype.hasOwnProperty.call(rawAnswers, qid)) {
        throw new Error(`Decisions API response missing answer for question "${qid}"`);
      }
      answers[qid] = parseDecisionAnswer(rawAnswers[qid], question);
    }

    return {
      answers,
      usage: parseUsage(data.usage),
    };
  }

  async decide(request: DecisionBatchRequest): Promise<DecisionBatchResult> {
    const entries = Object.entries(request.questions);
    if (entries.length === 0) {
      return {
        answers: {},
        usage: { totalInputTokens: 0, totalOutputTokens: 0, totalTokens: 0 },
        batchCount: 0,
      };
    }

    const apiKey = this.config.apiKey.trim();
    if (!apiKey) {
      throw new Error('Decision Model API Key is required.');
    }

    const provider: DecisionModelProvider =
      this.config.provider === 'jev' ? 'jev' : 'gemini-decision-2';
    const providerDefaults = getDecisionProviderDefaults(provider);
    const endpointUrl = buildDecisionsEndpointUrl(this.config.baseUrl, provider);
    const model =
      (request.model || this.config.modelName || providerDefaults.modelName).trim() ||
      providerDefaults.modelName;
    const effectiveSignal = request.signal ?? this.abortSignal;

    const allAnswers: Record<string, DecisionAnswer> = {};
    const totalUsage: DecisionsUsage = {
      totalInputTokens: 0,
      totalOutputTokens: 0,
      totalTokens: 0,
    };
    let batchCount = 0;

    for (let i = 0; i < entries.length; i += this.maxQuestionsPerBatch) {
      const slice = entries.slice(i, i + this.maxQuestionsPerBatch);
      const chunkQuestions = Object.fromEntries(slice);
      const batchResult = await this.retry(
        () =>
          this.executeSingleBatch(
            provider,
            endpointUrl,
            apiKey,
            model,
            request.input,
            chunkQuestions,
            effectiveSignal
          ),
        effectiveSignal
      );
      Object.assign(allAnswers, batchResult.answers);
      totalUsage.totalInputTokens += batchResult.usage.totalInputTokens;
      totalUsage.totalOutputTokens += batchResult.usage.totalOutputTokens;
      totalUsage.totalTokens += batchResult.usage.totalTokens;
      batchCount += 1;
    }

    return {
      answers: allAnswers,
      usage: totalUsage,
      batchCount,
    };
  }

  async testConnection(signal?: AbortSignal): Promise<boolean> {
    const result = await this.decide({
      input: 'Connection health check.',
      questions: {
        ping: {
          type: 'noul',
          instructions: 'Is this a valid API health check prompt?',
          criteria: {
            true_description: 'Yes, this is a health check prompt.',
            false_description: 'No.',
          },
        },
      },
      signal,
    });
    const answer = result.answers.ping;
    return Boolean(answer && answer.type === 'noul' && Number.isFinite(answer.noul));
  }
}
