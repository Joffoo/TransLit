import { ReasoningEffort, TokenUsage } from '../types';

export type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

export interface FetchTransportHints {
  preferDirect?: boolean;
  resolvedEndpoint?: string;
}

export interface FetchTransportOptions {
  fetchImpl?: FetchLike;
  canUseProxy?: boolean | (() => boolean);
}

export interface ChatCompletionMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface ChatCompletionRequest {
  messages: ChatCompletionMessage[];
  temperature?: number;
  model?: string;
  reasoningEffort?: ReasoningEffort;
  signal?: AbortSignal;
}

export interface ChatCompletionResult {
  content: string;
  usage?: TokenUsage;
}

export interface OpenAiTransportPort {
  completeChat(request: ChatCompletionRequest): Promise<ChatCompletionResult>;
  listModels(signal?: AbortSignal): Promise<string[]>;
  getLastRateLimitAt?(): number;
}

export interface OpenAiTransportConfig {
  baseUrl: string;
  apiKey: string;
  modelName: string;
  reasoningEffort?: ReasoningEffort;
}

export interface OpenAiTransportOptions extends FetchTransportOptions {
  abortSignal?: AbortSignal;
  maxRetries?: number;
  initialRetryDelayMs?: number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

const STREAM_OPTIONS_REJECT_RE = /stream_options|include_usage/i;
const REASONING_EFFORT_REJECT_RE =
  /reasoning_effort|reasoning.*effort|thinking.*(?:not|unsupported)|invalid.*reasoning/i;
const GENERIC_UNSUPPORTED_PARAM_RE =
  /unrecognized.*(?:arg|param|field)|unknown.*(?:arg|param|field)|extra_forbidden|extra inputs are not permitted|additional properties/i;
const STREAM_REJECT_RE = /\bstream(?:ing)?\b/i;

export function extractTokenUsage(data: any): TokenUsage | undefined {
  const u = data?.usage;
  if (!u || typeof u !== 'object') return undefined;

  const promptTokens = Number(u.prompt_tokens ?? u.input_tokens ?? 0) || 0;
  const cachedTokens =
    Number(
      u.prompt_tokens_details?.cached_tokens ??
        u.prompt_cache_hit_tokens ??
        u.cache_read_input_tokens ??
        u.cached_content_token_count ??
        0
    ) || 0;
  const completionTokens = Number(u.completion_tokens ?? u.output_tokens ?? 0) || 0;
  const reasoningTokens = Number(u.completion_tokens_details?.reasoning_tokens ?? 0) || 0;
  const totalTokens = Number(u.total_tokens ?? promptTokens + completionTokens) || 0;

  return {
    promptTokens,
    cachedTokens,
    completionTokens,
    reasoningTokens,
    totalTokens,
  };
}

export function buildApiEndpointCandidates(
  rawBaseUrl: string,
  endpoint: 'chat/completions' | 'models'
): string[] {
  let cleanBase = rawBaseUrl
    .trim()
    .replace(/\/+$/, '')
    .replace(/\/(chat\/completions|models)$/i, '')
    .replace(/\/+$/, '');

  if (!cleanBase) return [];

  if (!/^[a-zA-Z][a-zA-Z\d+\-.]*:\/\//.test(cleanBase) && !cleanBase.startsWith('/')) {
    const isLocal = /^(?:localhost|127\.\d+\.\d+\.\d+|\[::1\])(?::\d+)?(?:\/|$)/i.test(cleanBase);
    cleanBase = `${isLocal ? 'http' : 'https'}://${cleanBase}`;
  }

  let pathname = '';
  try {
    const parsed = new URL(cleanBase);
    pathname = parsed.pathname.replace(/\/+$/, '');
  } catch {
    return [`${cleanBase}/${endpoint}`];
  }

  if (!pathname) {
    return [`${cleanBase}/v1/${endpoint}`, `${cleanBase}/${endpoint}`];
  }

  if (/\/(?:v\d+[a-z0-9]*|openai)$/i.test(pathname)) {
    return [`${cleanBase}/${endpoint}`];
  }

  return [`${cleanBase}/${endpoint}`, `${cleanBase}/v1/${endpoint}`];
}

export function canUseSameOriginApiProxy(): boolean {
  if (typeof window === 'undefined' || !window.location) return false;
  const proto = window.location.protocol;
  return proto === 'http:' || proto === 'https:';
}

function resolveCanUseProxy(option?: boolean | (() => boolean)): boolean {
  if (typeof option === 'function') return option();
  if (typeof option === 'boolean') return option;
  return canUseSameOriginApiProxy();
}

export async function fetchViaProxyOrDirect(
  targetUrl: string,
  init: RequestInit,
  transportHints?: FetchTransportHints,
  options?: FetchTransportOptions
): Promise<Response> {
  const fetchFn: FetchLike = options?.fetchImpl ?? globalThis.fetch;
  if (!resolveCanUseProxy(options?.canUseProxy) || transportHints?.preferDirect) {
    return fetchFn(targetUrl, init);
  }

  const normalizedHeaders = new Headers(init.headers);
  normalizedHeaders.set('X-Target-Url', targetUrl);
  const proxyHeaders: Record<string, string> = {};
  normalizedHeaders.forEach((value, key) => {
    proxyHeaders[key] = value;
  });

  try {
    const proxyRes = await fetchFn('/__api_proxy', {
      ...init,
      headers: proxyHeaders,
    });
    if (proxyRes.headers.get('x-translit-proxy') === '1') {
      if (proxyRes.status === 502 && proxyRes.headers.get('x-translit-proxy-error') === '1') {
        try {
          const directRes = await fetchFn(targetUrl, init);
          if (transportHints) transportHints.preferDirect = true;
          return directRes;
        } catch (directErr: any) {
          if (init.signal?.aborted || directErr?.name === 'AbortError') {
            throw directErr;
          }
          return proxyRes;
        }
      }
      return proxyRes;
    }

    const directRes = await fetchFn(targetUrl, init);
    if (transportHints) transportHints.preferDirect = true;
    return directRes;
  } catch (err: any) {
    if (init.signal?.aborted || err?.name === 'AbortError') {
      throw err;
    }
    const directRes = await fetchFn(targetUrl, init);
    if (transportHints) transportHints.preferDirect = true;
    return directRes;
  }
}

export async function requestJsonFromCandidates(
  rawBaseUrl: string,
  endpoint: 'chat/completions' | 'models',
  init: RequestInit,
  options?: FetchTransportOptions
): Promise<any> {
  const candidates = buildApiEndpointCandidates(rawBaseUrl, endpoint);
  if (candidates.length === 0) {
    throw new Error('Base URL is required.');
  }

  let lastError: Error | null = null;

  for (let i = 0; i < candidates.length; i++) {
    const candidateUrl = candidates[i];
    const hasNextCandidate = i < candidates.length - 1;
    const response = await fetchViaProxyOrDirect(candidateUrl, init, undefined, options);
    const contentType = (response.headers.get('content-type') || '').toLowerCase();

    if (!response.ok) {
      const errText = await response.text();
      const err = new Error(`API Error ${response.status}: ${errText}`);
      (err as any).status = response.status;
      const isHtmlError =
        contentType.includes('text/html') || /^\s*<(?:!doctype|html)\b/i.test(errText);
      const isRouteMismatchStatus =
        response.status === 404 || response.status === 405 || response.status === 501;
      if (hasNextCandidate && (isRouteMismatchStatus || isHtmlError)) {
        lastError = err;
        continue;
      }
      throw err;
    }

    const rawText = await response.text();
    try {
      return JSON.parse(rawText);
    } catch {
      const snippet = rawText.trim().slice(0, 160);
      const nonJsonErr = new Error(
        `API returned non-JSON response (${contentType || 'unknown content-type'}): ${snippet}`
      );
      if (hasNextCandidate) {
        lastError = nonJsonErr;
        continue;
      }
      throw nonJsonErr;
    }
  }

  throw lastError || new Error('API request failed');
}

class NonJsonResponseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NonJsonResponseError';
  }
}

function extractMessageText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    let out = '';
    for (const item of value) {
      if (typeof item === 'string') {
        out += item;
      } else if (item && typeof item === 'object' && typeof (item as any).text === 'string') {
        out += (item as any).text;
      }
    }
    return out;
  }
  return '';
}

function mergeTokenUsage(
  prev: TokenUsage | undefined,
  next: TokenUsage | undefined
): TokenUsage | undefined {
  if (!next) return prev;
  if (!prev) return { ...next };
  const promptTokens = next.promptTokens || prev.promptTokens;
  const cachedTokens = next.cachedTokens || prev.cachedTokens;
  const completionTokens = next.completionTokens || prev.completionTokens;
  const reasoningTokens = next.reasoningTokens || prev.reasoningTokens;
  const totalTokens = next.totalTokens || prev.totalTokens || promptTokens + completionTokens;
  return {
    promptTokens,
    cachedTokens,
    completionTokens,
    reasoningTokens,
    totalTokens,
  };
}

function looksLikeSsePrefix(text: string): boolean {
  return /^(?:data:|event:|:)/.test(text);
}

function createSseEventProcessor() {
  const contentParts: string[] = [];
  let sawDeltaContent = false;
  let fallbackMessageContent = '';
  let mergedUsage: TokenUsage | undefined;
  let sawDone = false;
  let finishReason: string | null = null;
  let lineBuffer = '';
  let eventDataLines: string[] = [];

  const processDataPayload = (payload: string) => {
    const trimmed = payload.trim();
    if (!trimmed) return;
    if (trimmed === '[DONE]') {
      sawDone = true;
      return;
    }

    let chunkObj: any;
    try {
      chunkObj = JSON.parse(trimmed);
    } catch {
      return;
    }

    if (chunkObj?.error) {
      const errObj = chunkObj.error;
      const msg =
        errObj?.message || (typeof errObj === 'string' ? errObj : JSON.stringify(errObj));
      const err = new Error(`API Stream Error: ${msg}`);
      const numericStatus = Number(errObj?.code ?? errObj?.status);
      if (Number.isInteger(numericStatus) && numericStatus >= 400 && numericStatus < 600) {
        (err as any).status = numericStatus;
      }
      throw err;
    }

    mergedUsage = mergeTokenUsage(mergedUsage, extractTokenUsage(chunkObj));

    const choice = Array.isArray(chunkObj?.choices) ? chunkObj.choices[0] : undefined;
    if (choice) {
      if (typeof choice.finish_reason === 'string' && choice.finish_reason.length > 0) {
        finishReason = choice.finish_reason;
      }
      const deltaText = extractMessageText(choice?.delta?.content);
      if (deltaText.length > 0) {
        sawDeltaContent = true;
        contentParts.push(deltaText);
      } else if (!sawDeltaContent) {
        const msgText = extractMessageText(choice?.message?.content);
        if (msgText.length > 0) {
          fallbackMessageContent = msgText;
        }
      }
    }
  };

  const feedLine = (rawLine: string) => {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (line === '') {
      if (eventDataLines.length > 0) {
        processDataPayload(eventDataLines.join('\n'));
        eventDataLines = [];
      }
      return;
    }
    if (line.startsWith(':')) return;
    if (line.startsWith('data:')) {
      eventDataLines.push(line.slice(5).replace(/^ /, ''));
    }
  };

  const feedChunk = (text: string) => {
    lineBuffer += text;
    let nlIdx: number;
    while ((nlIdx = lineBuffer.indexOf('\n')) !== -1) {
      const line = lineBuffer.slice(0, nlIdx);
      lineBuffer = lineBuffer.slice(nlIdx + 1);
      feedLine(line);
    }
  };

  const finish = (): ChatCompletionResult => {
    if (lineBuffer.length > 0) {
      feedLine(lineBuffer);
      lineBuffer = '';
    }
    if (eventDataLines.length > 0) {
      processDataPayload(eventDataLines.join('\n'));
      eventDataLines = [];
    }
    if (!sawDone && !finishReason) {
      throw new Error('API stream ended unexpectedly before completion');
    }
    return {
      content: sawDeltaContent ? contentParts.join('') : fallbackMessageContent,
      usage: mergedUsage,
    };
  };

  return { feedChunk, finish };
}

export async function consumeChatCompletionResponse(
  response: Response
): Promise<ChatCompletionResult> {
  const contentType = (response.headers.get('content-type') || '').toLowerCase();

  const parseJsonPayload = (rawText: string): ChatCompletionResult => {
    let data: any;
    try {
      data = JSON.parse(rawText);
    } catch {
      const snippet = rawText.trim().slice(0, 160);
      throw new NonJsonResponseError(
        `API returned non-JSON response (${contentType || 'unknown content-type'}): ${snippet}`
      );
    }

    if (data?.error) {
      const errObj = data.error;
      const msg =
        errObj?.message || (typeof errObj === 'string' ? errObj : JSON.stringify(errObj));
      const err = new Error(`API Error: ${msg}`);
      const numericStatus = Number(errObj?.code ?? errObj?.status);
      if (Number.isInteger(numericStatus) && numericStatus >= 400 && numericStatus < 600) {
        (err as any).status = numericStatus;
      }
      throw err;
    }

    return {
      content: extractMessageText(data?.choices?.[0]?.message?.content),
      usage: extractTokenUsage(data),
    };
  };

  if (response.body) {
    const reader = response.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let mode: 'sse' | 'json' | 'detect' = contentType.includes('text/event-stream')
      ? 'sse'
      : 'detect';
    let detectBuffer = '';
    const sse = createSseEventProcessor();

    try {
      while (true) {
        const { done, value } = await reader.read();
        const piece = done ? decoder.decode() : decoder.decode(value, { stream: true });

        if (mode === 'sse') {
          if (piece) sse.feedChunk(piece);
        } else if (mode === 'detect') {
          detectBuffer += piece;
          const trimmedStart = detectBuffer.trimStart();
          if (trimmedStart.length > 0) {
            if (looksLikeSsePrefix(trimmedStart)) {
              mode = 'sse';
              sse.feedChunk(detectBuffer);
              detectBuffer = '';
            } else if (
              trimmedStart.startsWith('{') ||
              trimmedStart.startsWith('[') ||
              trimmedStart.startsWith('<') ||
              detectBuffer.length >= 64
            ) {
              mode = 'json';
            }
          }
        } else {
          detectBuffer += piece;
        }

        if (done) break;
      }
    } finally {
      reader.releaseLock();
    }

    if (mode === 'sse') {
      return sse.finish();
    }
    if (looksLikeSsePrefix(detectBuffer.trimStart())) {
      sse.feedChunk(detectBuffer);
      return sse.finish();
    }
    return parseJsonPayload(detectBuffer);
  }

  const rawText = await response.text();
  if (contentType.includes('text/event-stream') || looksLikeSsePrefix(rawText.trimStart())) {
    const sse = createSseEventProcessor();
    sse.feedChunk(rawText);
    return sse.finish();
  }
  return parseJsonPayload(rawText);
}

export async function requestChatCompletionFromCandidates(
  rawBaseUrl: string,
  init: RequestInit,
  transportHints?: FetchTransportHints,
  options?: FetchTransportOptions
): Promise<ChatCompletionResult> {
  const rawCandidates = buildApiEndpointCandidates(rawBaseUrl, 'chat/completions');
  if (rawCandidates.length === 0) {
    throw new Error('Base URL is required.');
  }

  const cachedEndpoint = transportHints?.resolvedEndpoint;
  const candidates =
    cachedEndpoint && rawCandidates.includes(cachedEndpoint)
      ? [cachedEndpoint, ...rawCandidates.filter((u) => u !== cachedEndpoint)]
      : rawCandidates;

  let lastError: Error | null = null;

  for (let i = 0; i < candidates.length; i++) {
    const candidateUrl = candidates[i];
    const hasNextCandidate = i < candidates.length - 1;
    const response = await fetchViaProxyOrDirect(candidateUrl, init, transportHints, options);
    const contentType = (response.headers.get('content-type') || '').toLowerCase();

    if (!response.ok) {
      const errText = await response.text();
      const err = new Error(`API Error ${response.status}: ${errText}`);
      (err as any).status = response.status;
      const isHtmlError =
        contentType.includes('text/html') || /^\s*<(?:!doctype|html)\b/i.test(errText);
      const isRouteMismatchStatus =
        response.status === 404 || response.status === 405 || response.status === 501;
      if (hasNextCandidate && (isRouteMismatchStatus || isHtmlError)) {
        if (transportHints && transportHints.resolvedEndpoint === candidateUrl) {
          transportHints.resolvedEndpoint = undefined;
        }
        lastError = err;
        continue;
      }
      throw err;
    }

    try {
      const result = await consumeChatCompletionResponse(response);
      if (transportHints) {
        transportHints.resolvedEndpoint = candidateUrl;
      }
      return result;
    } catch (err: any) {
      if (hasNextCandidate && err instanceof NonJsonResponseError) {
        if (transportHints && transportHints.resolvedEndpoint === candidateUrl) {
          transportHints.resolvedEndpoint = undefined;
        }
        lastError = err;
        continue;
      }
      throw err;
    }
  }

  throw lastError || new Error('API request failed');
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

export class OpenAiTransport implements OpenAiTransportPort {
  private config: OpenAiTransportConfig;
  private abortSignal?: AbortSignal;
  private fetchOptions: FetchTransportOptions;
  private maxRetries: number;
  private initialRetryDelayMs: number;
  private sleepFn: (ms: number, signal?: AbortSignal) => Promise<void>;
  private supportsStreamOptions = true;
  private supportsStreaming = true;
  private supportsReasoningEffort = true;
  private lastRateLimitAt = 0;
  private transportHints: FetchTransportHints = {};

  constructor(config: OpenAiTransportConfig, options?: OpenAiTransportOptions) {
    this.config = config;
    this.abortSignal = options?.abortSignal;
    this.fetchOptions = {
      fetchImpl: options?.fetchImpl,
      canUseProxy: options?.canUseProxy,
    };
    this.maxRetries = options?.maxRetries ?? 3;
    this.initialRetryDelayMs = options?.initialRetryDelayMs ?? 2000;
    this.sleepFn = options?.sleep ?? defaultAbortableSleep;
  }

  getLastRateLimitAt(): number {
    return this.lastRateLimitAt;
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
      if (signal?.aborted || error?.name === 'AbortError') {
        throw error;
      }
      if (retries <= 0) {
        throw error;
      }

      const status = typeof error?.status === 'number' ? error.status : undefined;
      let errDetail = '';
      try {
        errDetail = typeof error === 'object' ? JSON.stringify(error) : '';
      } catch {
        errDetail = '';
      }
      const errString = `${error?.message || String(error)} ${errDetail}`;
      const isNonRetryableError =
        status === 401 ||
        status === 403 ||
        status === 404 ||
        status === 405 ||
        /\b(?:API Error|HTTP|status)\s*[:=]?\s*(?:401|403|404|405)\b/i.test(errString);

      if (isNonRetryableError) throw error;

      const isRateLimit =
        status === 429 || /\b(?:API Error|HTTP|status)\s*[:=]?\s*429\b/i.test(errString);
      const isEmptyOrBadRequest =
        status === 400 ||
        /\b(?:API Error|HTTP|status)\s*[:=]?\s*400\b/i.test(errString) ||
        errString.toLowerCase().includes('empty response');

      if (isEmptyOrBadRequest && retries <= 2) {
        throw error;
      }

      let nextDelay = delay;

      if (isRateLimit) {
        this.lastRateLimitAt = Date.now();
        nextDelay = Math.max(delay * 1.5, 5000);
        console.warn(
          `Rate limit exceeded (429). Pausing for ${nextDelay}ms... (${retries} attempts left)`
        );
      } else {
        nextDelay = delay * 2;
        console.warn(
          `API call failed. Retrying in ${nextDelay}ms... (${retries} attempts left).`,
          error
        );
      }

      await this.sleepFn(nextDelay, signal);
      return this.retry(operation, signal, retries - 1, nextDelay);
    }
  }

  async completeChat(request: ChatCompletionRequest): Promise<ChatCompletionResult> {
    const effectiveSignal = request.signal ?? this.abortSignal;
    const temperature = request.temperature ?? 0.3;
    const effort = request.reasoningEffort ?? this.config.reasoningEffort;

    const operation = async (): Promise<ChatCompletionResult> => {
      if (!this.config.apiKey) throw new Error('API Key is required.');
      if (!this.config.baseUrl) throw new Error('Base URL is required.');

      const buildInit = (
        useStream: boolean,
        useStreamOptions: boolean,
        useReasoningEffort: boolean
      ): RequestInit => {
        const body: Record<string, unknown> = {
          model: request.model ?? this.config.modelName,
          messages: request.messages,
          temperature,
        };
        if (useReasoningEffort && effort && effort !== 'default') {
          body.reasoning_effort = effort;
        }
        if (useStream) {
          body.stream = true;
          if (useStreamOptions) {
            body.stream_options = { include_usage: true };
          }
        }

        const headers: Record<string, string> = {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.config.apiKey}`,
        };
        if (useStream) {
          headers['Accept'] = 'text/event-stream, application/json';
        }

        const init: RequestInit = {
          method: 'POST',
          headers,
          body: JSON.stringify(body),
        };
        if (effectiveSignal) {
          init.signal = effectiveSignal;
        }
        return init;
      };

      let result!: ChatCompletionResult;
      let useStream = this.supportsStreaming;
      let useStreamOptions = this.supportsStreamOptions;
      let useReasoningEffort = this.supportsReasoningEffort;

      for (let attempt = 0; attempt < 4; attempt++) {
        try {
          result = await requestChatCompletionFromCandidates(
            this.config.baseUrl,
            buildInit(useStream, useStreamOptions, useReasoningEffort),
            this.transportHints,
            this.fetchOptions
          );
          break;
        } catch (err: any) {
          if (effectiveSignal?.aborted || err?.name === 'AbortError') {
            throw err;
          }
          const status = typeof err?.status === 'number' ? err.status : undefined;
          const msg = String(err?.message || err || '');
          const isBadParamStatus = status === 400 || status === 422;
          if (!isBadParamStatus || attempt === 3) {
            throw err;
          }

          if (
            useReasoningEffort &&
            effort &&
            effort !== 'default' &&
            REASONING_EFFORT_REJECT_RE.test(msg)
          ) {
            useReasoningEffort = false;
            this.supportsReasoningEffort = false;
            continue;
          }
          if (useStream && useStreamOptions && STREAM_OPTIONS_REJECT_RE.test(msg)) {
            useStreamOptions = false;
            this.supportsStreamOptions = false;
            continue;
          }
          if (useStream && STREAM_REJECT_RE.test(msg)) {
            useStream = false;
            useStreamOptions = false;
            this.supportsStreaming = false;
            this.supportsStreamOptions = false;
            continue;
          }
          if (GENERIC_UNSUPPORTED_PARAM_RE.test(msg)) {
            if (useStream && useStreamOptions) {
              useStreamOptions = false;
              this.supportsStreamOptions = false;
              continue;
            }
            if (useReasoningEffort && effort && effort !== 'default') {
              useReasoningEffort = false;
              this.supportsReasoningEffort = false;
              continue;
            }
          }
          throw err;
        }
      }

      if (!result.content) {
        throw new Error('Received empty response from API');
      }

      return result;
    };

    return this.retry(operation, effectiveSignal);
  }

  async listModels(signal?: AbortSignal): Promise<string[]> {
    if (!this.config.apiKey) throw new Error('API Key is required.');
    if (!this.config.baseUrl) throw new Error('Base URL is required.');

    const effectiveSignal = signal ?? this.abortSignal;
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.config.apiKey}`,
    };
    const init: RequestInit = {
      method: 'GET',
      headers,
      ...(effectiveSignal ? { signal: effectiveSignal } : {}),
    };

    const data = await requestJsonFromCandidates(
      this.config.baseUrl,
      'models',
      init,
      this.fetchOptions
    );
    const list: any[] = Array.isArray(data?.data) ? data.data : Array.isArray(data) ? data : [];

    const ids = list
      .map((item) => (typeof item === 'string' ? item : item?.id))
      .filter((id): id is string => typeof id === 'string' && id.trim().length > 0);

    return Array.from(new Set(ids)).sort((a, b) => a.localeCompare(b));
  }
}
