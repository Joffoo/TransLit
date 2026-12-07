import { AppConfig, BookStyleRoleMap, FootnoteNode, TokenUsage } from "../types";
import { 
    TRANSLATION_PROMPT_NOTES, 
    TRANSLATION_PROMPT_GLOSSARY_PRINCIPLES, 
    GLOSSARY_OPTIMIZER_ALL_PROMPT,
    GLOSSARY_OPTIMIZER_INCREMENTAL_PROMPT,
    FMT_ONE_STEP_GLOSSARY,
    FMT_TWO_STEP_GLOSSARY,
    FMT_TWO_STEP_NO_GLOSSARY,
    FMT_ONE_STEP_NO_GLOSSARY
} from "../prompts";
import {
  GlossaryEntry,
  parseGlossaryEntries,
  glossaryEntriesToOutputStr,
  mergeGlossaryEntries,
  reconcileOptimizedGlossary,
  filterGlossaryDeltaByPosterior,
  reconcileGlossaryDrift,
  normalizeTextForGlossarySearch,
  isGlossaryEntryCore,
  matchGlossaryEntriesForChunk,
  auditChunkSilentDrift,
  hydrateGlossaryTiers,
  GlossaryDriftFix,
  PosteriorChunkInput,
  PosteriorSearchInput,
  FilterDeltaResult,
  SilentDriftAlert
} from "../utils/glossaryUtils";
import {
  FootnotePool,
  TranslatedFootnote,
  extractFootnoteSlots,
  validateAndRepairSlots
} from "./footnotePool";
import { LightweightPagePayload, LightweightAiVerdict } from "./pageClassifier";
import {
  BookStyleCandidate,
  buildStyleClassificationPrompt,
  parseStyleClassificationResponse
} from "./styleClassifier";
import { encodeBlocksForWire, decodeBlocksFromWire } from "../utils/blockProtocol";

export function countReplacementChars(text: string): number {
  if (!text) return 0;
  const matches = text.match(/\uFFFD/g);
  return matches ? matches.length : 0;
}

export function splitTextIntoChunks(text: string, customSize: number = 3000): string[] {
  const size = customSize > 0 ? customSize : 3000;
  if (!text || text.length <= size) return [text];

  const isMarkdownHeadingPara = (p: string): boolean => /^#{1,6}\s+\S/.test(p.trim());

  const chunks: string[] = [];
  let currentParagraphs: string[] = [];
  let currentLength = 0;

  const pushOversizedParagraph = (paragraph: string) => {
    const lines = paragraph.split('\n');
    let currentLineChunk = '';

    for (const line of lines) {
      if ((currentLineChunk.length + line.length + 1) > size) {
        if (currentLineChunk) {
          chunks.push(currentLineChunk);
          currentLineChunk = '';
        }
        if (line.length > size) {
          let remaining = line;
          while (remaining.length > 0) {
            chunks.push(remaining.substring(0, size));
            remaining = remaining.substring(size);
          }
        } else {
          currentLineChunk = line;
        }
      } else {
        currentLineChunk += (currentLineChunk ? '\n' : '') + line;
      }
    }
    if (currentLineChunk) chunks.push(currentLineChunk);
  };

  const paragraphs = text.split(/\n\n/);

  for (const paragraph of paragraphs) {
    const addedLen = (currentLength > 0 ? 2 : 0) + paragraph.length;
    const isSingleHeadingWithRoom =
      currentParagraphs.length === 1 &&
      isMarkdownHeadingPara(currentParagraphs[0]) &&
      !isMarkdownHeadingPara(paragraph) &&
      (currentLength + addedLen) <= size * 1.35;

    if (currentLength > 0 && (currentLength + addedLen) > size && !isSingleHeadingWithRoom) {
      let carriedHeading: string | undefined;
      if (
        currentParagraphs.length > 1 &&
        isMarkdownHeadingPara(currentParagraphs[currentParagraphs.length - 1])
      ) {
        carriedHeading = currentParagraphs.pop();
      }

      if (currentParagraphs.length > 0) {
        chunks.push(currentParagraphs.join('\n\n'));
      }
      currentParagraphs = carriedHeading ? [carriedHeading] : [];
      currentLength = carriedHeading ? carriedHeading.length : 0;

      if (carriedHeading) {
        const pairedAddedLen = 2 + paragraph.length;
        if (!isMarkdownHeadingPara(paragraph) && (currentLength + pairedAddedLen) <= size * 1.35) {
          currentParagraphs.push(paragraph);
          currentLength += pairedAddedLen;
          continue;
        }
      }
    }

    if (paragraph.length > size) {
      if (currentParagraphs.length > 0) {
        chunks.push(currentParagraphs.join('\n\n'));
        currentParagraphs = [];
        currentLength = 0;
      }
      pushOversizedParagraph(paragraph);
    } else {
      currentParagraphs.push(paragraph);
      currentLength = currentParagraphs.length === 1 ? paragraph.length : currentLength + 2 + paragraph.length;
    }
  }

  if (currentParagraphs.length > 0) {
    chunks.push(currentParagraphs.join('\n\n'));
  }

  return chunks;
}

export function extractTokenUsage(data: any): TokenUsage | undefined {
  const u = data?.usage;
  if (!u || typeof u !== 'object') return undefined;

  const promptTokens = Number(u.prompt_tokens ?? u.input_tokens ?? 0) || 0;
  const cachedTokens = Number(
    u.prompt_tokens_details?.cached_tokens ??
    u.prompt_cache_hit_tokens ??
    u.cache_read_input_tokens ??
    u.cached_content_token_count ??
    0
  ) || 0;
  const completionTokens = Number(u.completion_tokens ?? u.output_tokens ?? 0) || 0;
  const reasoningTokens = Number(u.completion_tokens_details?.reasoning_tokens ?? 0) || 0;
  const totalTokens = Number(u.total_tokens ?? (promptTokens + completionTokens)) || 0;

  return {
    promptTokens,
    cachedTokens,
    completionTokens,
    reasoningTokens,
    totalTokens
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

export interface FetchTransportHints {
  preferDirect?: boolean;
  resolvedEndpoint?: string;
}

export async function fetchViaProxyOrDirect(
  targetUrl: string,
  init: RequestInit,
  transportHints?: FetchTransportHints
): Promise<Response> {
  if (!canUseSameOriginApiProxy() || transportHints?.preferDirect) {
    return fetch(targetUrl, init);
  }

  const normalizedHeaders = new Headers(init.headers);
  normalizedHeaders.set('X-Target-Url', targetUrl);
  const proxyHeaders: Record<string, string> = {};
  normalizedHeaders.forEach((value, key) => {
    proxyHeaders[key] = value;
  });

  try {
    const proxyRes = await fetch('/__api_proxy', {
      ...init,
      headers: proxyHeaders,
    });
    if (proxyRes.headers.get('x-translit-proxy') === '1') {
      if (proxyRes.status === 502 && proxyRes.headers.get('x-translit-proxy-error') === '1') {
        try {
          const directRes = await fetch(targetUrl, init);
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

    const directRes = await fetch(targetUrl, init);
    if (transportHints) transportHints.preferDirect = true;
    return directRes;
  } catch (err: any) {
    if (init.signal?.aborted || err?.name === 'AbortError') {
      throw err;
    }
    const directRes = await fetch(targetUrl, init);
    if (transportHints) transportHints.preferDirect = true;
    return directRes;
  }
}

export async function requestJsonFromCandidates(
  rawBaseUrl: string,
  endpoint: 'chat/completions' | 'models',
  init: RequestInit
): Promise<any> {
  const candidates = buildApiEndpointCandidates(rawBaseUrl, endpoint);
  if (candidates.length === 0) {
    throw new Error('Base URL is required.');
  }

  let lastError: Error | null = null;

  for (let i = 0; i < candidates.length; i++) {
    const candidateUrl = candidates[i];
    const hasNextCandidate = i < candidates.length - 1;
    const response = await fetchViaProxyOrDirect(candidateUrl, init);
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

export interface ChatCompletionResult {
  content: string;
  usage?: TokenUsage;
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
  const totalTokens = next.totalTokens || prev.totalTokens || (promptTokens + completionTokens);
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
        errObj?.message ||
        (typeof errObj === 'string' ? errObj : JSON.stringify(errObj));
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
        errObj?.message ||
        (typeof errObj === 'string' ? errObj : JSON.stringify(errObj));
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
  transportHints?: FetchTransportHints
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
    const response = await fetchViaProxyOrDirect(candidateUrl, init, transportHints);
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

export class AiService {
  private CHUNK_SIZE = 3000;
  private config: AppConfig;
  private defaultFootnotePool = new FootnotePool();
  private onUsage?: (usage: TokenUsage) => void;
  private supportsStreamOptions = true;
  private supportsStreaming = true;
  private supportsReasoningEffort = true;
  private lastRateLimitAt = 0;
  private transportHints: FetchTransportHints = {};
  private abortSignal?: AbortSignal;

  constructor(config: AppConfig, onUsage?: (usage: TokenUsage) => void, abortSignal?: AbortSignal) {
    this.config = config;
    this.onUsage = onUsage;
    this.abortSignal = abortSignal;
  }

  async classifyBookStyles(candidates: BookStyleCandidate[]): Promise<BookStyleRoleMap> {
    if (!candidates || candidates.length === 0) return {};
    const { systemPrompt, userPrompt } = buildStyleClassificationPrompt(candidates);
    const result = await this.generate(userPrompt, systemPrompt, 0.1);
    return parseStyleClassificationResponse(result.translation, candidates);
  }

  async classifyPageSnippet(payload: LightweightPagePayload): Promise<LightweightAiVerdict> {
    const safePayload: LightweightPagePayload = {
      title: payload.title,
      wordCount: payload.wordCount,
      snippet: (payload.snippet || '').slice(0, 200)
    };
    const systemPrompt =
      'You are an EPUB book structure classifier. Respond ONLY in JSON: {"category":"front_matter|back_matter|copyright|content","disposition":"translate|skip|keep_original","reason":"short reason"}';
    const userPrompt = JSON.stringify(safePayload);
    const result = await this.generate(userPrompt, systemPrompt, 0.1);
    try {
      const jsonMatch = result.translation.match(/\{[\s\S]*\}/);
      const parsed = JSON.parse(jsonMatch ? jsonMatch[0] : result.translation);
      return {
        category: parsed.category || 'front_matter',
        disposition: parsed.disposition || 'translate',
        reason: parsed.reason || 'Classified by lightweight AI',
        confidence: 0.9
      };
    } catch {
      return {
        category: 'front_matter',
        disposition: 'translate',
        reason: 'Fallback to translate',
        confidence: 0.7
      };
    }
  }

  async optimizeGlossary(glossaryText: string): Promise<string> {
      try {
          const originalEntries = parseGlossaryEntries(glossaryText);
          if (originalEntries.length === 0) {
              return '';
          }
          const result = await this.generate(`Current Glossary:\n${glossaryText}`, GLOSSARY_OPTIMIZER_ALL_PROMPT, 0.2);
          const rawOptimized = result.glossary || result.translation;
          const reconciled = reconcileOptimizedGlossary(originalEntries, rawOptimized);
          return glossaryEntriesToOutputStr(reconciled);
      } catch (error) {
          console.error("Glossary optimization API call failed:", error);
          throw error;
      }
  }

  async optimizeIncrementalGlossary(newTermsText: string, _masterGlossaryText?: string): Promise<string> {
      try {
          const originalEntries = parseGlossaryEntries(newTermsText);
          if (originalEntries.length === 0) {
              return '';
          }
          const prompt = `NEW CANDIDATES:\n${newTermsText}`;
          const result = await this.generate(prompt, GLOSSARY_OPTIMIZER_INCREMENTAL_PROMPT, 0.2);
          const rawOptimized = result.glossary || result.translation;
          const reconciled = reconcileOptimizedGlossary(originalEntries, rawOptimized);
          return glossaryEntriesToOutputStr(reconciled);
      } catch (error) {
          console.error("Incremental glossary optimization failed:", error);
          throw error;
      }
  }

  private async retry<T>(
    operation: () => Promise<T>, 
    retries: number = 3, 
    delay: number = 2000
  ): Promise<T> {
    try {
      return await operation();
    } catch (error: any) {
      if (this.abortSignal?.aborted || error?.name === 'AbortError') {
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

      if (isNonRetryableError) throw error; // Never retry auth or route-not-found errors

      const isRateLimit =
        status === 429 ||
        /\b(?:API Error|HTTP|status)\s*[:=]?\s*429\b/i.test(errString);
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
          console.warn(`Rate limit exceeded (429). Pausing for ${nextDelay}ms... (${retries} attempts left)`);
      } else {
          nextDelay = delay * 2;
          console.warn(`API call failed. Retrying in ${nextDelay}ms... (${retries} attempts left).`, error);
      }
      
      if (this.abortSignal) {
        await new Promise<void>((resolve, reject) => {
          if (this.abortSignal?.aborted) {
            const abortErr = new Error('Aborted');
            abortErr.name = 'AbortError';
            reject(abortErr);
            return;
          }
          const timer = setTimeout(() => {
            this.abortSignal?.removeEventListener('abort', onAbort);
            resolve();
          }, nextDelay);
          const onAbort = () => {
            clearTimeout(timer);
            const abortErr = new Error('Aborted');
            abortErr.name = 'AbortError';
            reject(abortErr);
          };
          this.abortSignal.addEventListener('abort', onAbort, { once: true });
        });
      } else {
        await new Promise(resolve => setTimeout(resolve, nextDelay));
      }
      return this.retry(operation, retries - 1, nextDelay);
    }
  }

  private detectTranslationCollapse(
    sourceChunk: string,
    sourceBlockCount: number,
    rawTranslation: string,
    decodedBody: string
  ): { collapsed: boolean; reason?: string } {
    const trimmedBody = decodedBody.trim();
    if (!trimmedBody) {
      return { collapsed: true, reason: 'Empty translated body' };
    }

    const srcTrimmed = sourceChunk.trim();
    const srcLen = srcTrimmed.length;
    const wireCheck = decodeBlocksFromWire(rawTranslation, sourceBlockCount);
    const bodyWithoutSlots = trimmedBody.replace(/__FN_REF_[a-zA-Z0-9_-]+__/g, '').replace(/\s+/g, ' ').trim();
    const snippet = bodyWithoutSlots.slice(0, 80);

    const ASSISTANT_META_RESPONSE_RE =
      /(?:^\s*(?:hi|hello|hey|greetings)\b[\s!,.:;]*(?:there\b[\s!,.:;]*)?(?:how\s+(?:can|may)\s+i\s+(?:help|assist)\s+you|what\s+can\s+i\s+(?:help|do)\s+for\s+you)|\b(?:did\s+not|didn['’]?t|haven['’]?t|have\s+not)\s+receive(?:d)?\s+(?:any\s+)?(?:text|content|message|input|passage|paragraph)\b|\bno\s+(?:text|content|input)\s+(?:was\s+)?(?:provided|received|included|found)\b|\bit\s+(?:looks|seems)\s+like\s+you\s+(?:didn['’]?t|did\s+not)\s+(?:include|provide|send|paste)\b|\bplease\s+(?:provide|send|paste|share|enter)\s+(?:the\s+)?(?:text|content|passage)\s+(?:you\s+would\s+like|to\s+(?:be\s+)?translat)|(?:你好|您好)[\s！!，,。.]*(?:请问)?有什么(?:可以|能)(?:帮您|帮助您|为您|帮到您)|(?:没有|未|没能?)\s*收到(?:任何)?(?:需要翻译的)?(?:文本|内容|文字|原文|正文)|(?:您|你)?(?:没有|未|似乎没有)(?:提供|发送|附上|输入)(?:任何)?(?:需要翻译的)?(?:文本|内容|文字|原文)|请(?:提供|发送|粘贴|输入)(?:需要|要|待)?翻译的(?:文本|内容|文字|原文))/i;

    if ((!wireCheck.usedBlockProtocol || wireCheck.matchedIds.length === 0) && bodyWithoutSlots.length <= 240) {
      if (ASSISTANT_META_RESPONSE_RE.test(bodyWithoutSlots) && !ASSISTANT_META_RESPONSE_RE.test(srcTrimmed)) {
        return { collapsed: true, reason: `Anomalous assistant meta-response ("${snippet}")` };
      }
    }

    if (wireCheck.usedBlockProtocol) {
      if (
        sourceBlockCount >= 4 &&
        wireCheck.matchedIds.length <= Math.floor(sourceBlockCount * 0.35) &&
        trimmedBody.length < srcLen * 0.18
      ) {
        return {
          collapsed: true,
          reason: `Severe block drop (${wireCheck.matchedIds.length}/${sourceBlockCount} blocks, "${snippet}")`
        };
      }
      return { collapsed: false };
    }

    if (srcLen < 200) {
      return { collapsed: false };
    }

    const outParagraphs = trimmedBody.split(/\r?\n\s*\r?\n/).filter((p) => p.trim().length > 0).length;
    if (sourceBlockCount >= 3 && outParagraphs <= 2 && trimmedBody.length < Math.max(100, srcLen * 0.14)) {
      return {
        collapsed: true,
        reason: `Protocol lost and content collapsed (${trimmedBody.length}/${srcLen} chars, "${snippet}")`
      };
    }
    if (srcLen >= 400 && trimmedBody.length < srcLen * 0.10) {
      return {
        collapsed: true,
        reason: `Severe length collapse (${trimmedBody.length}/${srcLen} chars, "${snippet}")`
      };
    }

    return { collapsed: false };
  }

  public splitTextIntoChunks(text: string, customSize?: number): string[] {
    return splitTextIntoChunks(text, customSize || this.CHUNK_SIZE);
  }

  private parseResponse(text: string): { translation: string; glossary?: string } {
    if (!text) return { translation: "" };

    let clean = text.replace(/<think>[\s\S]*?<\/think>/g, '').trim();

    const outerFenceMatch = clean.match(/^```(?:xml|markdown|md)?\r?\n([\s\S]*?)\r?\n```$/i);
    if (outerFenceMatch) {
      clean = outerFenceMatch[1].trim();
    }

    const extractGlossaryFrom = (source: string): string | undefined => {
      const normalizedSource = source.replace(/<glossary\b[^>]*\/>/gi, '');
      const closedRe = /<glossary(?:\s+[^/>]*)?>([\s\S]*?)<\/glossary>/gi;
      const closedMatches = Array.from(normalizedSource.matchAll(closedRe));
      const closedParts = closedMatches.map((m) => m[1].trim()).filter(Boolean);
      const remainingSource = normalizedSource.replace(closedRe, '');
      const unclosedGlossaryMatch = remainingSource.match(/<glossary(?:\s+[^/>]*)?>([\s\S]*)$/i);
      if (unclosedGlossaryMatch) {
        const tail = unclosedGlossaryMatch[1]
          .replace(/<\/glossary>/gi, '')
          .replace(/<\/translation(?:_draft)?>\s*$/i, '')
          .trim();
        if (tail) {
          closedParts.push(tail);
        }
      }
      return closedParts.length > 0 ? closedParts.join('\n') : undefined;
    };

    const stripGlossaryTags = (source: string): string =>
      source
        .replace(/<glossary\b[^>]*\/>/gi, '')
        .replace(/<glossary(?:\s+[^/>]*)?>[\s\S]*?<\/glossary>/gi, '')
        .replace(/<glossary(?:\s+[^/>]*)?>[\s\S]*$/i, '')
        .replace(/<\/glossary>/gi, '')
        .trim();

    const cleanOutsideDraft = clean.replace(/<translation_draft>[\s\S]*?<\/translation_draft>/gi, '');
    const glossary = extractGlossaryFrom(cleanOutsideDraft) ?? extractGlossaryFrom(clean);
    const cleanWithoutGlossary = stripGlossaryTags(clean);

    let translationMatch = cleanWithoutGlossary.match(/<translation>([\s\S]*?)<\/translation>/i);

    if (!translationMatch) {
      const unclosedMatch = cleanWithoutGlossary.match(/<translation>([\s\S]*)$/i);
      if (unclosedMatch) {
        translationMatch = [unclosedMatch[0], unclosedMatch[1]];
      } else {
        const draftMatch = cleanWithoutGlossary.match(/<translation_draft>([\s\S]*?)(?:<\/translation_draft>|$)/i);
        if (draftMatch) {
          translationMatch = draftMatch;
        }
      }
    }

    if (translationMatch) {
      let translation = stripGlossaryTags(translationMatch[1]);
      
      translation = translation.replace(/^(?:#+\s*|\*+|\[)?第一步[:：\s]*[\s\S]*?(?:#+\s*|\*+|\[)?第二步[:：\s]*[^\n]*\n/i, '').trim();
      translation = translation.replace(/^(?:#+\s*|\*+|\[)?第二步[:：\s]*[^\n]*\n/i, '').trim();
      translation = translation.replace(/^\[第二步：最终审校润色后的内容\]\s*\n?/i, '').trim();
      
      const salvagedMap = new Map<string, string>();

      const fnDefRegex = /(?:\[|【)\s*FN_DEF[:：]\s*([^\]】]+?)\s*(?:\]|】)([\s\S]*?)(?:(?:\[|【)\s*[\/／]\s*FN_DEF\s*(?:\]|】)|(?=(?:\[|【)\s*FN_DEF[:：])|(?:<\/translation(?:_draft)?>)|$)/gi;
      let fnMatch: RegExpExecArray | null;
      while ((fnMatch = fnDefRegex.exec(cleanWithoutGlossary)) !== null) {
        const fnId = fnMatch[1].trim();
        const fnBody = fnMatch[2].trim();
        const escapedId = fnId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const alreadyInTranslation = new RegExp(`(?:\\[|【)\\s*FN_DEF[:：]\\s*${escapedId}\\s*(?:\\]|】)`, 'i').test(translation);
        if (!alreadyInTranslation && fnBody) {
          salvagedMap.set(fnId.toLowerCase(), `[FN_DEF:${fnId}]\n${fnBody}\n[/FN_DEF]`);
        }
      }

      const mdDefRegex = /(?:^|\n)((?:\[|【|〔)\s*\^\s*(?:fn-)?([^\]】〕]+?)\s*(?:\]|】|〕)[:：][ \t]*([\s\S]*?)(?=(?:\n(?:\[|【|〔)\s*\^\s*(?:fn-)?)|(?:\n\n(?!\s{2,}))|(?:<\/translation(?:_draft)?>)|$))/g;
      let mdMatch: RegExpExecArray | null;
      while ((mdMatch = mdDefRegex.exec(cleanWithoutGlossary)) !== null) {
        const fullMdBlock = mdMatch[1].trim();
        const mdId = mdMatch[2].trim();
        const escapedId = mdId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const alreadyInTranslation =
          new RegExp(`(?:^|\\n)(?:\\[|【|〔)\\s*\\^\\s*(?:fn-)?${escapedId}\\s*(?:\\]|】|〕)[:：]`, 'i').test(translation) ||
          new RegExp(`(?:\\[|【)\\s*FN_DEF[:：]\\s*${escapedId}\\s*(?:\\]|】)`, 'i').test(translation);
        if (!alreadyInTranslation && fullMdBlock) {
          salvagedMap.set(mdId.toLowerCase(), fullMdBlock);
        }
      }

      if (salvagedMap.size > 0) {
        translation = `${translation}\n\n${Array.from(salvagedMap.values()).join('\n\n')}`;
      }

      return glossary !== undefined ? { translation, glossary } : { translation };
    }

    let fallback = cleanWithoutGlossary
      .replace(/<\/?translation(?:_draft)?>/gi, '')
      .trim();

    fallback = fallback.replace(/^(Here is the translation|Sure|Here is the translated content|Here is the proofread version)[^:\n]*:?\s*/i, '').trim();

    return glossary !== undefined ? { translation: fallback, glossary } : { translation: fallback };
  }

  private async generate(
      prompt: string, 
      systemInstruction: string, 
      temperature: number = 0.3
  ): Promise<{ translation: string; glossary?: string; usage?: TokenUsage }> {
      const STREAM_OPTIONS_REJECT_RE = /stream_options|include_usage/i;
      const REASONING_EFFORT_REJECT_RE =
        /reasoning_effort|reasoning.*effort|thinking.*(?:not|unsupported)|invalid.*reasoning/i;
      const GENERIC_UNSUPPORTED_PARAM_RE =
        /unrecognized.*(?:arg|param|field)|unknown.*(?:arg|param|field)|extra_forbidden|extra inputs are not permitted|additional properties/i;
      const STREAM_REJECT_RE = /\bstream(?:ing)?\b/i;

      const operation = async () => {
        if (!this.config.apiKey) throw new Error("API Key is required.");
        if (!this.config.baseUrl) throw new Error("Base URL is required.");

        const buildInit = (
          useStream: boolean,
          useStreamOptions: boolean,
          useReasoningEffort: boolean
        ): RequestInit => {
          const body: Record<string, unknown> = {
            model: this.config.modelName,
            messages: [
              { role: "system", content: systemInstruction },
              { role: "user", content: prompt }
            ],
            temperature: temperature
          };
          const effort = this.config.reasoningEffort;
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
            "Content-Type": "application/json",
            "Authorization": `Bearer ${this.config.apiKey}`
          };
          if (useStream) {
            headers["Accept"] = "text/event-stream, application/json";
          }

          const init: RequestInit = {
            method: "POST",
            headers,
            body: JSON.stringify(body)
          };
          if (this.abortSignal) {
            init.signal = this.abortSignal;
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
              this.transportHints
            );
            break;
          } catch (err: any) {
            if (this.abortSignal?.aborted || err?.name === 'AbortError') {
              throw err;
            }
            const status = typeof err?.status === 'number' ? err.status : undefined;
            const msg = String(err?.message || err || '');
            const isBadParamStatus = status === 400 || status === 422;
            if (!isBadParamStatus || attempt === 3) {
              throw err;
            }

            if (useReasoningEffort && this.config.reasoningEffort && this.config.reasoningEffort !== 'default' && REASONING_EFFORT_REJECT_RE.test(msg)) {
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
              if (useReasoningEffort && this.config.reasoningEffort && this.config.reasoningEffort !== 'default') {
                useReasoningEffort = false;
                this.supportsReasoningEffort = false;
                continue;
              }
            }
            throw err;
          }
        }

        const { content, usage } = result;
        if (!content) {
          throw new Error("Received empty response from API");
        }

        if (usage && this.onUsage) {
          this.onUsage(usage);
        }

        return { ...this.parseResponse(content), usage };
      };

      return this.retry(operation);
  }

  async fetchModels(): Promise<string[]> {
    if (!this.config.apiKey) throw new Error("API Key is required.");
    if (!this.config.baseUrl) throw new Error("Base URL is required.");

    const headers: Record<string, string> = {
      "Authorization": `Bearer ${this.config.apiKey}`
    };

    const data = await requestJsonFromCandidates(
      this.config.baseUrl,
      'models',
      { method: "GET", headers }
    );
    const list: any[] = Array.isArray(data?.data)
      ? data.data
      : Array.isArray(data)
        ? data
        : [];

    const ids = list
      .map((item) => (typeof item === 'string' ? item : item?.id))
      .filter((id): id is string => typeof id === 'string' && id.trim().length > 0);

    return Array.from(new Set(ids)).sort((a, b) => a.localeCompare(b));
  }

  async testConnection(): Promise<boolean> {
      try {
          const testPrompt = "Ping";
          const testSystem = "Reply with 'Pong' only.";
          const result = await this.generate(testPrompt, testSystem, 0.1);
          return result.translation.toLowerCase().includes('pong') || result.translation.length > 0;
      } catch (e: any) {
          console.error("Connection Test Failed:", e);
          throw e;
      }
  }

  private filterDeltaByPosterior(
    deltaGlossaryText: string,
    currentGlossaryText: string,
    posteriorTextOrPrecomputed: string | PosteriorSearchInput
  ): FilterDeltaResult {
    return filterGlossaryDeltaByPosterior(
      deltaGlossaryText,
      currentGlossaryText,
      posteriorTextOrPrecomputed
    );
  }

  async translateContent(
    content: string, 
    targetLanguage: string, 
    systemInstruction: string,
    onProgress?: (
      current: number,
      total: number,
      chunkResult: string,
      updatedGlossary?: string,
      isFallback?: boolean,
      stats?: {
        originalCount: number;
        filteredCount: number;
        coreCount?: number;
        chunkCount?: number;
        addedEntries?: GlossaryEntry[];
        silentDrifts?: SilentDriftAlert[];
        corruptedCharCount?: number;
        fallbackReason?: string;
      },
      chunkFootnotes?: Record<string, string>,
      chunkUsage?: TokenUsage
    ) => Promise<void | string>,
    existingChunks: string[] = [],
    indicesToRetry: number[] = [],
    initialGlossary: string = "",
    fullPosteriorText: string = "",
    internalizedFootnotes: Record<string, FootnoteNode> = {},
    footnotePool?: FootnotePool,
    options?: {
      initialGlossaryEntries?: GlossaryEntry[];
      posteriorBookChunks?: PosteriorChunkInput[];
      currentChapterIndex?: number;
    }
  ): Promise<{
    content: string;
    glossary: string;
    glossaryEntries: GlossaryEntry[];
    translatedFootnotes: Record<string, string>;
    driftFixes: GlossaryDriftFix[];
    silentDrifts: SilentDriftAlert[];
    corruptedCharCount: number;
  }> {
    
    const activePool = footnotePool || this.defaultFootnotePool;
    const customChunkSize = this.config.enableProofreading ? 1800 : this.CHUNK_SIZE;
    const chunks = this.splitTextIntoChunks(content, customChunkSize);
    const normalizedChunks = chunks.map(c => normalizeTextForGlossarySearch(c));
    const lowerChunks = normalizedChunks.map(c => c.toLowerCase());
    const chunkSlotIds = chunks.map(c => extractFootnoteSlots(c));
    let rawFullPosteriorCache: string | null = null;
    let lowerFullPosteriorCache: string | null = null;
    const getFullPosteriorStrings = () => {
      if (rawFullPosteriorCache === null) {
        rawFullPosteriorCache = fullPosteriorText
          ? normalizeTextForGlossarySearch(fullPosteriorText).trim()
          : '';
        lowerFullPosteriorCache = rawFullPosteriorCache.toLowerCase();
      }
      return { raw: rawFullPosteriorCache, lower: lowerFullPosteriorCache! };
    };
    const translatedChunks: string[] = [...existingChunks];
    const chapterTranslatedFootnotes: Record<string, string> = {};
    const chapterDriftFixes: GlossaryDriftFix[] = [];
    const chapterSilentDrifts: SilentDriftAlert[] = [];
    let totalCorruptedChars = 0;

    while (translatedChunks.length < chunks.length) {
        translatedChunks.push("");
    }

    let currentGlossaryEntries: GlossaryEntry[] = options?.initialGlossaryEntries
      ? options.initialGlossaryEntries.map(e => ({ ...e }))
      : parseGlossaryEntries(initialGlossary);
    let currentGlossary = glossaryEntriesToOutputStr(currentGlossaryEntries);

    const isCombinedMode = this.config.enableProofreading;
    
    let glossaryPart = '';
    if (this.config.enableGlossary) {
        glossaryPart = `\n\n${TRANSLATION_PROMPT_GLOSSARY_PRINCIPLES}`;
    }

    let formatInstruction = '';
    if (isCombinedMode) {
        if (this.config.enableGlossary) {
            formatInstruction = FMT_TWO_STEP_GLOSSARY;
        } else {
            formatInstruction = FMT_TWO_STEP_NO_GLOSSARY;
        }
    } else {
        if (this.config.enableGlossary) {
            formatInstruction = FMT_ONE_STEP_GLOSSARY;
        } else {
            formatInstruction = FMT_ONE_STEP_NO_GLOSSARY;
        }
    }

    const baseSystemInstruction = `${systemInstruction}\n\n${TRANSLATION_PROMPT_NOTES}${glossaryPart}\n\n${formatInstruction}`;

    const translateChunk = async (i: number) => {
        if (this.abortSignal?.aborted) {
            throw new Error("PAUSE_SIGNAL");
        }
        if (i > 0 && this.lastRateLimitAt > 0 && (Date.now() - this.lastRateLimitAt) < 60000) {
            await new Promise(resolve => setTimeout(resolve, 500));
        }
        if (this.abortSignal?.aborted) {
            throw new Error("PAUSE_SIGNAL");
        }

        const chunk = chunks[i];
        const coreEntries = currentGlossaryEntries.filter(isGlossaryEntryCore);
        const chunkTierEntries = currentGlossaryEntries.filter(e => !isGlossaryEntryCore(e));
        const coreGlossaryText = glossaryEntriesToOutputStr(coreEntries);
        let glossaryPrompt = "";
        if (this.config.enableGlossary) {
            if (coreGlossaryText) {
                glossaryPrompt = `\n\nCURRENT GLOSSARY:\n${coreGlossaryText}`;
            } else {
                glossaryPrompt = "\n\nCURRENT GLOSSARY: (Empty)";
            }
        }

        const chunkInstruction = `${baseSystemInstruction}${glossaryPrompt}`;

        const slotIds = Array.from(new Set(extractFootnoteSlots(chunk)));
        const pendingFootnotes: FootnoteNode[] = [];
        const referenceOnlyFootnotes: TranslatedFootnote[] = [];
        const chunkFootnotes: Record<string, string> = {};

        for (const fnId of slotIds) {
            const cleanId = fnId.replace(/^fn-/, '');
            const fnNode = internalizedFootnotes[cleanId] || internalizedFootnotes[fnId] || internalizedFootnotes[`fn-${cleanId}`];
            if (!fnNode) continue;

            const cached = activePool.getTranslatedFootnote(fnId, fnNode.key);
            if (cached) {
                referenceOnlyFootnotes.push(cached);
                chapterTranslatedFootnotes[fnId] = cached.translatedText;
                chunkFootnotes[fnId] = cached.translatedText;
                continue;
            }

            if (activePool.isOversizedFootnote(fnNode)) {
                const shunted = await activePool.translateOversizedFootnote(
                    fnNode,
                    async (subPayload: string) => {
                        const subRes = await this.generate(
                            `Translate the following footnote segment into ${targetLanguage}.\n\nCONTENT:\n${subPayload}`,
                            chunkInstruction,
                            0.3
                        );
                        return subRes.translation;
                    }
                );
                referenceOnlyFootnotes.push(shunted);
                chapterTranslatedFootnotes[fnId] = shunted.translatedText;
                chunkFootnotes[fnId] = shunted.translatedText;
                continue;
            }

            pendingFootnotes.push(fnNode);
        }

        const { encodedText: encodedChunk, blockCount: chunkBlockCount } = encodeBlocksForWire(chunk);
        const effectiveChunkPayload = activePool.formatDualChannelPayload(
            encodedChunk,
            pendingFootnotes,
            referenceOnlyFootnotes
        );

        const chunkPartNote = chunks.length > 1
            ? `[Note: This is part ${i + 1} of ${chunks.length} of the chapter. Maintain strict terminology and stylistic consistency with previous parts.]\n\n`
            : '';

        const chunkScanParts = [
            chunk,
            ...pendingFootnotes.map(fn => fn.plainText || ''),
            ...referenceOnlyFootnotes.map(fn => fn.originalText || '')
        ].filter(Boolean);
        const chunkScanText = chunkScanParts.join('\n');

        let chunkGlossaryBlock = '';
        if (this.config.enableGlossary && chunkTierEntries.length > 0) {
            const matchedChunkEntries = matchGlossaryEntriesForChunk(chunkScanText, chunkTierEntries);
            if (matchedChunkEntries.length > 0) {
                chunkGlossaryBlock = `CHUNK GLOSSARY:\n${glossaryEntriesToOutputStr(matchedChunkEntries.map(m => m.entry))}\n\n`;
            }
        }

        const prompt = `${chunkPartNote}Translate the following text into ${targetLanguage}. Return clean paragraph prose without markdown headings or blockquote markers. Preserve every [B1], [B2], ... block ID prefix at the start of its block 1-to-1 in order—never merge, drop, split across blank lines, or reorder blocks.\n\n${chunkGlossaryBlock}CONTENT:\n${effectiveChunkPayload}`;

        try {
            let result = await this.generate(prompt, chunkInstruction, 0.3);
            let parsedDual = activePool.parseDualChannelResponse(
                result.translation,
                chunk,
                pendingFootnotes
            );
            let candidateBody = (pendingFootnotes.length > 0 || referenceOnlyFootnotes.length > 0)
                ? parsedDual.translatedBody
                : decodeBlocksFromWire(result.translation, chunkBlockCount).decodedText;

            const collapseCheck = this.detectTranslationCollapse(chunk, chunkBlockCount, result.translation, candidateBody);
            if (collapseCheck.collapsed) {
                console.warn(`Chunk ${i + 1}/${chunks.length} failed integrity check (${collapseCheck.reason}); retrying with compact self-contained prompt...`);
                const refNoteGuard = referenceOnlyFootnotes.length > 0 ? ' Do NOT repeat [FOOTNOTES_REFERENCE_ONLY] entries.' : '';
                const compactUserPrompt = `${chunkPartNote}Translate the following text into ${targetLanguage}. Preserve every [B1], [B2], ... block ID prefix at the start of its block 1-to-1 in order, and preserve any __FN_REF_{id}__ / [FN_DEF:{id}] tags.${refNoteGuard} Wrap the output in <translation>...</translation>.\n\nCONTENT:\n${effectiveChunkPayload}`;
                result = await this.generate(compactUserPrompt, `You are a professional translator translating into ${targetLanguage}.`, 0.2);
                parsedDual = activePool.parseDualChannelResponse(
                    result.translation,
                    chunk,
                    pendingFootnotes
                );
                candidateBody = (pendingFootnotes.length > 0 || referenceOnlyFootnotes.length > 0)
                    ? parsedDual.translatedBody
                    : decodeBlocksFromWire(result.translation, chunkBlockCount).decodedText;

                const retryCheck = this.detectTranslationCollapse(chunk, chunkBlockCount, result.translation, candidateBody);
                if (retryCheck.collapsed) {
                    throw new Error(`Translation integrity check failed: ${retryCheck.reason}`);
                }
            }

            for (const fnNode of pendingFootnotes) {
                const cleanId = (fnNode.namespaceId || fnNode.originalId).replace(/^fn-/, '');
                const trText = parsedDual.translatedFootnotes[cleanId] || fnNode.plainText;
                activePool.setTranslatedFootnote({
                    footnoteId: cleanId,
                    canonicalKey: fnNode.key,
                    originalText: fnNode.plainText,
                    translatedText: trText,
                    translatedParagraphs: trText
                        .split(/\n{2,}/)
                        .map((p) => p.trim())
                        .filter(Boolean),
                    wasOversizedShunted: false
                });
                chapterTranslatedFootnotes[cleanId] = trText;
                chunkFootnotes[cleanId] = trText;
            }

            let finalChunkText: string;
            if (pendingFootnotes.length > 0 || referenceOnlyFootnotes.length > 0) {
                finalChunkText = parsedDual.translatedBody;
            } else {
                finalChunkText = validateAndRepairSlots(chunk, candidateBody).repairedText;
            }

            let deltaGlossary = result.glossary || "";
            let keptDeltaEntries: GlossaryEntry[] = [];
            let stats: {
                originalCount: number;
                filteredCount: number;
                coreCount?: number;
                chunkCount?: number;
                addedEntries?: GlossaryEntry[];
                silentDrifts?: SilentDriftAlert[];
            } = { originalCount: 0, filteredCount: 0 };
            
            if (this.config.enableGlossary && currentGlossary) {
                const driftRes = reconcileGlossaryDrift(finalChunkText, deltaGlossary, currentGlossary, chunkFootnotes);
                if (driftRes.fixes.length > 0) {
                    finalChunkText = driftRes.fixedText;
                    for (const [fnId, fixedNoteText] of Object.entries(chunkFootnotes)) {
                        chapterTranslatedFootnotes[fnId] = fixedNoteText;
                        const fnNode = internalizedFootnotes[fnId] || internalizedFootnotes[`fn-${fnId}`];
                        const existingPoolEntry = activePool.getTranslatedFootnote(fnId, fnNode?.key);
                        activePool.setTranslatedFootnote({
                            footnoteId: fnId,
                            canonicalKey: existingPoolEntry?.canonicalKey || fnNode?.key,
                            originalText: existingPoolEntry?.originalText || fnNode?.plainText || fixedNoteText,
                            translatedText: fixedNoteText,
                            translatedParagraphs: fixedNoteText
                                .split(/\n{2,}/)
                                .map((p) => p.trim())
                                .filter(Boolean),
                            wasOversizedShunted: existingPoolEntry?.wasOversizedShunted || false
                        });
                    }
                    chapterDriftFixes.push(...driftRes.fixes);
                }
            }

            let chunkSilentDrifts: SilentDriftAlert[] = [];
            if (this.config.enableGlossary && currentGlossaryEntries.length > 0) {
                const auditMatches = matchGlossaryEntriesForChunk(chunkScanText, currentGlossaryEntries);
                chunkSilentDrifts = auditChunkSilentDrift(finalChunkText, chunkFootnotes, auditMatches);
                if (chunkSilentDrifts.length > 0) {
                    chapterSilentDrifts.push(...chunkSilentDrifts);
                }
            }

            if (this.config.enableGlossary && deltaGlossary) {
                const seenFnKeys = new Set<string>();
                for (let prev = 0; prev <= i; prev++) {
                    for (const fnId of chunkSlotIds[prev]) {
                        const cleanId = fnId.replace(/^fn-/, '');
                        const node = internalizedFootnotes[cleanId] || internalizedFootnotes[fnId] || internalizedFootnotes[`fn-${cleanId}`];
                        seenFnKeys.add(node?.key || cleanId);
                    }
                }
                const posteriorChapterFnTexts: string[] = [];
                const chapterPosteriorChunks: PosteriorChunkInput[] = [];
                const chapterIdx = options?.currentChapterIndex ?? -1;
                for (let next = i + 1; next < chunks.length; next++) {
                    const nextChunkFns: string[] = [];
                    for (const fnId of chunkSlotIds[next]) {
                        const cleanId = fnId.replace(/^fn-/, '');
                        const node = internalizedFootnotes[cleanId] || internalizedFootnotes[fnId] || internalizedFootnotes[`fn-${cleanId}`];
                        if (!node?.plainText) continue;
                        const normFn = normalizeTextForGlossarySearch(node.plainText);
                        nextChunkFns.push(normFn);
                        const dedupeKey = node.key || cleanId;
                        if (seenFnKeys.has(dedupeKey)) continue;
                        seenFnKeys.add(dedupeKey);
                        posteriorChapterFnTexts.push(normFn);
                    }
                    if (options?.posteriorBookChunks !== undefined) {
                        const combinedNext = nextChunkFns.length > 0
                            ? `${normalizedChunks[next]}\n${nextChunkFns.join('\n')}`
                            : normalizedChunks[next];
                        if (combinedNext.trim()) {
                            chapterPosteriorChunks.push({ chapterIndex: chapterIdx, text: combinedNext });
                        }
                    }
                }

                const allPosteriorChunks = options?.posteriorBookChunks !== undefined
                    ? [...chapterPosteriorChunks, ...options.posteriorBookChunks]
                    : undefined;

                const useStructuredPosterior = Boolean(allPosteriorChunks && allPosteriorChunks.length > 0);
                let rawTextsArg: string[] = [];
                let lowerTextsArg: string[] = [];
                if (!useStructuredPosterior) {
                    const rawChapterPosteriorParts = [
                        ...normalizedChunks.slice(i + 1),
                        ...posteriorChapterFnTexts
                    ].filter(Boolean);
                    const rawChapterPosterior = rawChapterPosteriorParts.join('\n');
                    const lowerChapterPosterior = posteriorChapterFnTexts.length > 0
                        ? rawChapterPosterior.toLowerCase()
                        : lowerChunks.slice(i + 1).join('\n');
                    const fullPost = getFullPosteriorStrings();
                    rawTextsArg = [rawChapterPosterior, fullPost.raw];
                    lowerTextsArg = [lowerChapterPosterior, fullPost.lower];
                }

                const chunkSourceText = pendingFootnotes.length > 0
                    ? [
                        normalizedChunks[i],
                        ...pendingFootnotes.map(fn => normalizeTextForGlossarySearch(fn.plainText || ''))
                      ].filter(Boolean).join('\n')
                    : normalizedChunks[i];

                const filterRes = this.filterDeltaByPosterior(deltaGlossary, currentGlossary, {
                    rawTexts: rawTextsArg,
                    lowerTexts: lowerTextsArg,
                    sourceText: chunkSourceText,
                    ...(allPosteriorChunks !== undefined ? { posteriorChunks: allPosteriorChunks } : {})
                });
                deltaGlossary = filterRes.filteredText;
                keptDeltaEntries = filterRes.keptEntries || parseGlossaryEntries(deltaGlossary);
                stats = {
                    originalCount: filterRes.originalCount,
                    filteredCount: filterRes.filteredCount,
                    coreCount: filterRes.coreCount,
                    chunkCount: filterRes.chunkCount,
                    addedEntries: keptDeltaEntries,
                    silentDrifts: chunkSilentDrifts
                };
            } else if (chunkSilentDrifts.length > 0) {
                stats.silentDrifts = chunkSilentDrifts;
            }

            const chunkCorrupted =
                countReplacementChars(finalChunkText) +
                Object.values(chunkFootnotes).reduce((acc, txt) => acc + countReplacementChars(txt || ''), 0);
            if (chunkCorrupted > 0) {
                totalCorruptedChars += chunkCorrupted;
                console.warn(`Detected ${chunkCorrupted} Unicode replacement character(s) (\\uFFFD) in translated chunk ${i + 1}/${chunks.length}.`);
            }

            translatedChunks[i] = finalChunkText;

            if (keptDeltaEntries.length > 0) {
                currentGlossaryEntries = mergeGlossaryEntries(currentGlossaryEntries, keptDeltaEntries);
                currentGlossary = glossaryEntriesToOutputStr(currentGlossaryEntries);
            } else if (deltaGlossary) {
                currentGlossaryEntries = mergeGlossaryEntries(currentGlossaryEntries, parseGlossaryEntries(deltaGlossary));
                currentGlossary = glossaryEntriesToOutputStr(currentGlossaryEntries);
            }
            
            if (onProgress) {
                const syncedGlossary = await onProgress(
                    i + 1,
                    chunks.length,
                    finalChunkText,
                    deltaGlossary,
                    false,
                    { ...stats, corruptedCharCount: chunkCorrupted },
                    chunkFootnotes,
                    result.usage
                );
                if (typeof syncedGlossary === 'string') {
                    const parsedSynced = parseGlossaryEntries(syncedGlossary);
                    currentGlossaryEntries = hydrateGlossaryTiers(parsedSynced, currentGlossaryEntries);
                    currentGlossary = glossaryEntriesToOutputStr(currentGlossaryEntries);
                }
            }
        } catch (error) {

            if (
                this.abortSignal?.aborted ||
                (error as any)?.name === 'AbortError' ||
                (error instanceof Error && error.message === "PAUSE_SIGNAL")
            ) {
                throw new Error("PAUSE_SIGNAL");
            }
            console.error(`Error translating chunk ${i + 1}/${chunks.length}:`, error);
            translatedChunks[i] = chunk;
            if (onProgress) {
                const fallbackReason = error instanceof Error ? error.message : String(error);
                await onProgress(i + 1, chunks.length, chunk, "", true, {
                    originalCount: 0,
                    filteredCount: 0,
                    fallbackReason
                });
            }
        }
    };

    const startIndex = existingChunks.length > 0 ? existingChunks.findIndex(c => !c) : 0;
    const start = startIndex === -1 ? existingChunks.length : startIndex;
    const translatedThisPass = new Set<number>();

    for (let i = start; i < chunks.length; i++) {
        if (i >= existingChunks.length || !existingChunks[i]) {
            translatedThisPass.add(i);
            await translateChunk(i);
        }
    }

    for (const i of indicesToRetry) {
        if (i >= 0 && i < chunks.length && !translatedThisPass.has(i)) {
            translatedThisPass.add(i);
            await translateChunk(i);
        }
    }

    return { 
        content: translatedChunks.join('\n\n'),
        glossary: currentGlossary,
        glossaryEntries: currentGlossaryEntries,
        translatedFootnotes: chapterTranslatedFootnotes,
        driftFixes: chapterDriftFixes,
        silentDrifts: chapterSilentDrifts,
        corruptedCharCount: totalCorruptedChars
    };
  }
}
