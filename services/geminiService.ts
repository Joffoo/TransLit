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
  buildCompactFootnotePromptClause,
  extractFootnoteSlots,
  salvageFootnoteDefinitionsIntoTranslation,
  stripFootnoteSlotTokens,
  validateAndRepairSlots
} from "./footnotePool";
import { LightweightPagePayload, LightweightAiVerdict } from "./pageClassifier";
import {
  BookStyleCandidate,
  buildStyleClassificationPrompt,
  parseStyleClassificationResponse
} from "./styleClassifier";
import { encodeBlocksForWire, decodeBlocksFromWire } from "../utils/blockProtocol";
import { stripLeakedProtocolTags } from "./translationQualityAudit";
import {
  OpenAiTransport,
  OpenAiTransportPort,
  FetchLike
} from "./openAiTransport";

export {
  extractTokenUsage,
  buildApiEndpointCandidates,
  canUseSameOriginApiProxy,
  fetchViaProxyOrDirect,
  requestJsonFromCandidates,
  consumeChatCompletionResponse,
  requestChatCompletionFromCandidates,
  OpenAiTransport
} from "./openAiTransport";
export type {
  FetchLike,
  FetchTransportHints,
  FetchTransportOptions,
  ChatCompletionMessage,
  ChatCompletionRequest,
  ChatCompletionResult,
  OpenAiTransportPort,
  OpenAiTransportConfig,
  OpenAiTransportOptions
} from "./openAiTransport";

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

export interface ParsedTranslationXmlResponse {
  translation: string;
  glossary?: string;
}

export function parseTranslationXmlResponse(text: string): ParsedTranslationXmlResponse {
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
      .replace(/(?:<|\[|【)(?:glossary|词汇表|术语表)\b[^>\]】]*\/(?:>|\]|】)/gi, '')
      .replace(/(?:<|\[|【)(?:glossary|词汇表|术语表)(?:\s+[^/>\]】]*)?(?:>|\]|】)[\s\S]*?(?:<|\[|【)\/(?:glossary|词汇表|术语表)(?:>|\]|】)/gi, '')
      .replace(/(?:<|\[|【)(?:glossary|词汇表|术语表)(?:\s+[^/>\]】]*)?(?:>|\]|】)[\s\S]*$/i, '')
      .replace(/(?:<|\[|【)\/(?:glossary|词汇表|术语表)(?:>|\]|】)/gi, '')
      .trim();

  const cleanOutsideDraft = clean.replace(
    /(?:<|\[|【)(?:translation_draft|翻译草稿|译文草稿)(?:\s+[^/>\]】]*)?(?:>|\]|】)[\s\S]*?(?:<|\[|【)\/(?:translation_draft|翻译草稿|译文草稿)(?:>|\]|】)/gi,
    ''
  );
  const glossary = extractGlossaryFrom(cleanOutsideDraft) ?? extractGlossaryFrom(clean);
  const cleanWithoutGlossary = stripGlossaryTags(clean);

  let translationMatch = cleanWithoutGlossary.match(
    /(?:<|\[|【)(?:translations?|翻译|译文)(?:\s+[^/>\]】]*)?(?:>|\]|】)([\s\S]*?)(?:<|\[|【)\/(?:translations?|翻译|译文)(?:>|\]|】)/i
  );

  if (!translationMatch) {
    const unclosedMatch = cleanWithoutGlossary.match(
      /(?:<|\[|【)(?:translations?|翻译|译文)(?:\s+[^/>\]】]*)?(?:>|\]|】)([\s\S]*)$/i
    );
    if (unclosedMatch) {
      translationMatch = [unclosedMatch[0], unclosedMatch[1]];
    } else {
      const draftMatch = cleanWithoutGlossary.match(
        /(?:<|\[|【)(?:translation_draft|翻译草稿|译文草稿)(?:\s+[^/>\]】]*)?(?:>|\]|】)([\s\S]*?)(?:(?:<|\[|【)\/(?:translation_draft|翻译草稿|译文草稿)(?:>|\]|】)|$)/i
      );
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

    translation = salvageFootnoteDefinitionsIntoTranslation(cleanWithoutGlossary, translation);
    translation = stripLeakedProtocolTags(translation, undefined, { stripBlockIds: false }).cleanedText;

    return glossary !== undefined ? { translation, glossary } : { translation };
  }

  let fallback = stripLeakedProtocolTags(cleanWithoutGlossary, undefined, { stripBlockIds: false }).cleanedText;

  fallback = fallback.replace(/^(Here is the translation|Sure|Here is the translated content|Here is the proofread version)[^:\n]*:?\s*/i, '').trim();

  return glossary !== undefined ? { translation: fallback, glossary } : { translation: fallback };
}

export interface AiServiceOptions {
  transport?: OpenAiTransportPort;
  fetchImpl?: FetchLike;
  canUseProxy?: boolean | (() => boolean);
  maxRetries?: number;
  initialRetryDelayMs?: number;
}

export interface TranslateChunkStats {
  originalCount: number;
  filteredCount: number;
  coreCount?: number;
  chunkCount?: number;
  addedEntries?: GlossaryEntry[];
  silentDrifts?: SilentDriftAlert[];
  corruptedCharCount?: number;
  fallbackReason?: string;
}

export type TranslateProgressCallback = (
  current: number,
  total: number,
  chunkResult: string,
  updatedGlossary?: string,
  isFallback?: boolean,
  stats?: TranslateChunkStats,
  chunkFootnotes?: Record<string, string>,
  chunkUsage?: TokenUsage
) => Promise<void | string>;

export interface TranslateContentRequest {
  content: string;
  targetLanguage: string;
  systemInstruction: string;
  onProgress?: TranslateProgressCallback;
  existingChunks?: string[];
  indicesToRetry?: number[];
  initialGlossary?: string;
  fullPosteriorText?: string;
  internalizedFootnotes?: Record<string, FootnoteNode>;
  footnotePool?: FootnotePool;
  initialGlossaryEntries?: GlossaryEntry[];
  posteriorBookChunks?: PosteriorChunkInput[];
  currentChapterIndex?: number;
}

export interface TranslateContentResult {
  content: string;
  glossary: string;
  glossaryEntries: GlossaryEntry[];
  translatedFootnotes: Record<string, string>;
  driftFixes: GlossaryDriftFix[];
  silentDrifts: SilentDriftAlert[];
  corruptedCharCount: number;
}

export class AiService {
  private CHUNK_SIZE = 3000;
  private config: AppConfig;
  private defaultFootnotePool = new FootnotePool();
  private onUsage?: (usage: TokenUsage) => void;
  private abortSignal?: AbortSignal;
  private transport: OpenAiTransportPort;

  constructor(
    config: AppConfig,
    onUsage?: (usage: TokenUsage) => void,
    abortSignal?: AbortSignal,
    options?: AiServiceOptions
  ) {
    this.config = config;
    this.onUsage = onUsage;
    this.abortSignal = abortSignal;
    this.transport =
      options?.transport ??
      new OpenAiTransport(config, {
        abortSignal,
        fetchImpl: options?.fetchImpl,
        canUseProxy: options?.canUseProxy,
        maxRetries: options?.maxRetries,
        initialRetryDelayMs: options?.initialRetryDelayMs
      });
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
    const bodyWithoutSlots = stripFootnoteSlotTokens(trimmedBody).replace(/\s+/g, ' ').trim();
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

  private parseResponse(text: string): ParsedTranslationXmlResponse {
    return parseTranslationXmlResponse(text);
  }

  private async generate(
    prompt: string,
    systemInstruction: string,
    temperature: number = 0.3
  ): Promise<{ translation: string; glossary?: string; usage?: TokenUsage }> {
    const { content, usage } = await this.transport.completeChat({
      messages: [
        { role: "system", content: systemInstruction },
        { role: "user", content: prompt }
      ],
      temperature,
      model: this.config.modelName,
      reasoningEffort: this.config.reasoningEffort,
      signal: this.abortSignal
    });

    if (!content) {
      throw new Error("Received empty response from API");
    }

    if (usage && this.onUsage) {
      this.onUsage(usage);
    }

    return { ...this.parseResponse(content), usage };
  }

  async fetchModels(): Promise<string[]> {
    return this.transport.listModels(this.abortSignal);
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

  async translateChapterContent(request: TranslateContentRequest): Promise<TranslateContentResult> {
    return this.translateContent(
      request.content,
      request.targetLanguage,
      request.systemInstruction,
      request.onProgress,
      request.existingChunks ?? [],
      request.indicesToRetry ?? [],
      request.initialGlossary ?? "",
      request.fullPosteriorText ?? "",
      request.internalizedFootnotes ?? {},
      request.footnotePool,
      {
        initialGlossaryEntries: request.initialGlossaryEntries,
        posteriorBookChunks: request.posteriorBookChunks,
        currentChapterIndex: request.currentChapterIndex
      }
    );
  }

  async translateContent(
    content: string, 
    targetLanguage: string, 
    systemInstruction: string,
    onProgress?: TranslateProgressCallback,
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
  ): Promise<TranslateContentResult> {
    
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
        const lastRateLimitAt = this.transport.getLastRateLimitAt?.() ?? 0;
        if (i > 0 && lastRateLimitAt > 0 && (Date.now() - lastRateLimitAt) < 60000) {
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
                const footnoteClause = buildCompactFootnotePromptClause(referenceOnlyFootnotes.length > 0);
                const compactUserPrompt = `${chunkPartNote}Translate the following text into ${targetLanguage}. Preserve every [B1], [B2], ... block ID prefix at the start of its block 1-to-1 in order, and ${footnoteClause} Wrap the output in <translation>...</translation>.\n\nCONTENT:\n${effectiveChunkPayload}`;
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

  async retranslateSingleParagraph(request: {
    sourceParagraph: string;
    currentTranslatedParagraph?: string;
    prevTranslatedParagraph?: string;
    nextTranslatedParagraph?: string;
    targetLanguage: string;
    systemInstruction: string;
    glossaryText?: string;
    hintTerms?: string[];
  }): Promise<{ translation: string; usage?: TokenUsage }> {
    const hasSource = Boolean(request.sourceParagraph && request.sourceParagraph.trim());
    const contextParts: string[] = [];
    if (request.prevTranslatedParagraph) {
      contextParts.push(`PREVIOUS PARAGRAPH (read-only context, do not repeat):\n${request.prevTranslatedParagraph}`);
    }
    if (request.nextTranslatedParagraph) {
      contextParts.push(`NEXT PARAGRAPH (read-only context, do not repeat):\n${request.nextTranslatedParagraph}`);
    }
    const contextBlock = contextParts.length > 0 ? `${contextParts.join('\n\n')}\n\n` : '';
    const glossaryBlock = request.glossaryText && request.glossaryText.trim()
      ? `GLOSSARY:\n${request.glossaryText.trim()}\n\n`
      : '';
    const hintBlock = request.hintTerms && request.hintTerms.length > 0
      ? `Do NOT leave these terms untranslated in the output; translate them naturally into ${request.targetLanguage}: ${request.hintTerms.join(', ')}.\n\n`
      : '';

    const taskPayload = hasSource
      ? `SOURCE PARAGRAPH TO TRANSLATE:\n${request.sourceParagraph}`
      : `CURRENT PARAGRAPH TO FIX AND TRANSLATE COMPLETELY INTO ${request.targetLanguage}:\n${request.currentTranslatedParagraph || ''}`;

    const retranslateSystemInstruction = `你是一位严谨的出版级文学翻译与审校专家，当前正在执行“单段质检重译”任务。
核心铁律：
1. 100% 纯正简体中文：除术语表明确要求保留的专名或既定缩写外，严禁在中文句子中夹杂任何未译的外文单词、副词、形容词或短语，所有普通实词与虚词必须彻底意译融入中文。
2. 忠实自然：脱离原文语序，准确传达原意，与前后文语境自然衔接。
3. 占位符与格式：原样保留 __FN_REF_*__、__IMG_*__、__MATH_*__ 等占位符及行内 <b>/<i> 标签；严禁输出 #、> 等 Markdown 块级符号或 [B1] 等块编号。
4. 仅输出 <translation>...</translation> 包裹的最终译文，不要任何解释。`;

    const prompt = `Translate ONLY the target paragraph into natural, publication-grade ${request.targetLanguage}. Preserve any __FN_REF_*__ or __IMG_*__ slots verbatim. Output ONLY the translated paragraph wrapped in <translation>...</translation> with no extra tags, brackets, or explanations.\n\n${hintBlock}${glossaryBlock}${contextBlock}${taskPayload}`;

    const result = await this.generate(prompt, retranslateSystemInstruction, 0.2);
    const cleaned = stripLeakedProtocolTags(result.translation, request.sourceParagraph).cleanedText;
    const repaired = hasSource
      ? validateAndRepairSlots(request.sourceParagraph, cleaned).repairedText
      : cleaned;

    return {
      translation: repaired.trim(),
      usage: result.usage
    };
  }
}
