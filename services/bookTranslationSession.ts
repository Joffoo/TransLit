import JSZip from 'jszip';
import {
  AppConfig,
  AppStatus,
  BilingualMode,
  BookStyleRoleMap,
  Chapter,
  ExportVersionOption,
  FootnoteNode,
  ProcessingLog,
  SessionState,
  TokenUsage,
  TokenUsageStats
} from '../types';
import { RECOMMENDED_TRANSLATION_PROMPT, TWO_STEP_BASE_PROMPT } from '../prompts';
import { AiService, AiServiceOptions, splitTextIntoChunks } from './geminiService';
import {
  QualityAuditOptions,
  QualityAuditSummary,
  auditBookWithDecisionModel,
  getActiveSourceMarkdown,
  getActiveTranslatedMarkdown,
  splitParagraphs,
  stripLeakedProtocolTags
} from './translationQualityAudit';
import { hasConfiguredDecisionModel } from './apiProfileService';
import { DecisionModelService } from './decisionModelService';
import { parseEpubCssProfiles } from './domMutationEngine';
import { FootnotePool } from './footnotePool';
import { InMemorySessionStore, SessionStore } from './persistenceService';
import {
  GlossaryDriftFix,
  GlossaryEntry,
  PosteriorChunkInput,
  SilentDriftAlert,
  TermChange,
  detectGlossaryChanges,
  filterSafeCascadeChanges,
  glossaryEntriesToOutputStr,
  glossaryEntriesToRecord,
  hydrateGlossaryTiers,
  mergeGlossaryEntries,
  normalizeGlossaryKey,
  orderGlossaryEntriesCoreFirst,
  parseGlossaryEntries,
  reconcileOptimizedGlossary,
  recoverGlossaryOrderFromChapters,
  safeReplaceKeyword
} from '../utils/glossaryUtils';
import {
  PrecomputedChapterChunks,
  buildPosteriorChunksForChapter,
  buildPosteriorTextForChapter,
  buildPrecomputedBookChunks as buildPrecomputedBookChunksFromSplitter,
  isChapterEffectivelyReference,
  isChapterEffectivelySkippable,
  isChapterNonTranslatable,
  isFootnoteSourceChapter,
  isNavDocumentChapter,
  slicePosteriorChunksFromPrecomputed
} from '../utils/chapterUtils';

export type { PrecomputedChapterChunks };
export {
  buildPosteriorChunksForChapter,
  buildPosteriorTextForChapter,
  slicePosteriorChunksFromPrecomputed
};

export const DEFAULT_TRANSLATION_CHUNK_SIZE = 3000;
export const PROOFREADING_TRANSLATION_CHUNK_SIZE = 1800;

export const EMPTY_TOKEN_STATS: TokenUsageStats = {
  promptTokens: 0,
  cachedTokens: 0,
  completionTokens: 0,
  reasoningTokens: 0,
  totalTokens: 0,
  requestCount: 0
};

export const SOURCE_LANG_ZH_MAP: Record<string, string> = {
  English: '英语',
  Japanese: '日语',
  Korean: '韩语',
  French: '法语',
  German: '德语',
  Spanish: '西班牙语',
  Russian: '俄语',
  Italian: '意大利语',
  Portuguese: '葡萄牙语',
  Dutch: '荷兰语',
  Arabic: '阿拉伯语',
  Latin: '拉丁语',
  Greek: '希腊语',
  Chinese: '中文'
};

export const EXPORT_VARIANTS: Array<{
  id: Exclude<ExportVersionOption, 'all_zip'>;
  mode: BilingualMode;
  wereadMode: boolean;
  label: string;
  editionLabel: string;
  suffix: string;
}> = [
  { id: 'weread_none', mode: 'none', wereadMode: true, label: '纯译文版', editionLabel: '微信读书专版', suffix: '【TransLit-微信专版】' },
  { id: 'weread_source_first', mode: 'source_first', wereadMode: true, label: '双语对照·原文在前', editionLabel: '微信读书专版', suffix: '【TransLit-双语-原文在前-微信专版】' },
  { id: 'weread_target_first', mode: 'target_first', wereadMode: true, label: '双语对照·译文在前', editionLabel: '微信读书专版', suffix: '【TransLit-双语-译文在前-微信专版】' },
  { id: 'general_none', mode: 'none', wereadMode: false, label: '纯译文版', editionLabel: '通用电子版', suffix: '【TransLit-通用电子版】' },
  { id: 'general_source_first', mode: 'source_first', wereadMode: false, label: '双语对照·原文在前', editionLabel: '通用电子版', suffix: '【TransLit-双语-原文在前】' },
  { id: 'general_target_first', mode: 'target_first', wereadMode: false, label: '双语对照·译文在前', editionLabel: '通用电子版', suffix: '【TransLit-双语-译文在前】' }
];

export function getExportVariantById(id: Exclude<ExportVersionOption, 'all_zip'>) {
  return EXPORT_VARIANTS.find((v) => v.id === id) || EXPORT_VARIANTS[0];
}

export function getExportVersionLabel(version: ExportVersionOption): string {
  if (version === 'all_zip') {
    return '打包下载全 6 版本 (.zip)';
  }
  const variant = getExportVariantById(version);
  return `${variant.editionLabel} · ${variant.label}`;
}

export function formatUsageTag(usage?: TokenUsage): string {
  if (!usage) return '';
  const inPart =
    usage.cachedTokens > 0
      ? `in ${usage.promptTokens.toLocaleString()} (cache ${usage.cachedTokens.toLocaleString()})`
      : `in ${usage.promptTokens.toLocaleString()}`;
  const outPart = `out ${usage.completionTokens.toLocaleString()}`;
  const thinkPart = usage.reasoningTokens > 0 ? ` | think ${usage.reasoningTokens.toLocaleString()}` : '';
  return ` [${inPart} | ${outPart}${thinkPart}]`;
}

export function buildEffectiveSystemInstruction(
  cfg: Pick<AppConfig, 'sourceLanguage' | 'enableProofreading' | 'useRecommendedPrompts' | 'additionalContext'>
): string {
  const rawSource = cfg.sourceLanguage.trim() || 'English';
  const localizedSource = SOURCE_LANG_ZH_MAP[rawSource] || rawSource;
  let basePrompt = '';
  if (cfg.enableProofreading) {
    basePrompt = TWO_STEP_BASE_PROMPT.replace(/\[SOURCE_LANG\]/g, localizedSource);
  } else if (cfg.useRecommendedPrompts) {
    basePrompt = RECOMMENDED_TRANSLATION_PROMPT.replace(/\[SOURCE_LANG\]/g, localizedSource);
  } else {
    basePrompt = `你是一位专业的文学翻译专家。请把${localizedSource}内容重写为中文，确保译文生动、地道，并保持原有的段落结构与占位符标签，严禁生成任何标题符号（#）或引用块符号（>）。`;
  }

  return cfg.additionalContext
    ? `${basePrompt}\n\n【书籍元信息与特定翻译要求】\n${cfg.additionalContext}`
    : basePrompt;
}

export function resolveTranslationChunkSize(enableProofreading: boolean): number | undefined {
  return enableProofreading ? PROOFREADING_TRANSLATION_CHUNK_SIZE : undefined;
}

export function resolveTranslationChunkLength(enableProofreading: boolean): number {
  return enableProofreading ? PROOFREADING_TRANSLATION_CHUNK_SIZE : DEFAULT_TRANSLATION_CHUNK_SIZE;
}

export function buildPrecomputedBookChunks(
  chaptersList: Chapter[],
  options?: {
    enableProofreading?: boolean;
    splitChunks?: (text: string) => string[];
  }
): Array<PrecomputedChapterChunks | null> {
  const splitFn =
    options?.splitChunks ??
    ((text: string) =>
      splitTextIntoChunks(text, resolveTranslationChunkLength(Boolean(options?.enableProofreading))));
  return buildPrecomputedBookChunksFromSplitter(chaptersList, splitFn);
}

export function resolvePendingTermKeyRename(
  entries: GlossaryEntry[],
  pending: { origKey: string; draft: string } | null
): { entries: GlossaryEntry[]; conflictKey?: string } {
  if (!pending) return { entries };
  const trimmedNew = pending.draft.trim();
  if (!trimmedNew || trimmedNew === pending.origKey) return { entries };
  const normNew = normalizeGlossaryKey(trimmedNew);
  const conflict = entries.some(
    (e) =>
      e.key !== pending.origKey &&
      (e.key === trimmedNew || normalizeGlossaryKey(e.key) === normNew)
  );
  if (conflict) {
    return { entries, conflictKey: trimmedNew };
  }
  return {
    entries: entries.map((e) => (e.key === pending.origKey ? { ...e, key: trimmedNew } : e))
  };
}

export function buildCleanedGlossaryEntries(entries: GlossaryEntry[]): GlossaryEntry[] {
  const cleaned: GlossaryEntry[] = [];
  const indexByExactKey = new Map<string, number>();
  for (const entry of entries) {
    const trimmedK = entry.key.trim();
    const trimmedV = entry.value.trim();
    if (!trimmedK || (!trimmedV && trimmedK.startsWith('新词条_'))) continue;
    const existingIdx = indexByExactKey.get(trimmedK);
    const nextEntry: GlossaryEntry = entry.tier
      ? { key: trimmedK, value: trimmedV, tier: entry.tier }
      : { key: trimmedK, value: trimmedV };
    if (existingIdx !== undefined) {
      cleaned[existingIdx] = nextEntry;
    } else {
      indexByExactKey.set(trimmedK, cleaned.length);
      cleaned.push(nextEntry);
    }
  }
  return orderGlossaryEntriesCoreFirst(cleaned);
}

export function detectChapterFallbacks(
  chapter: Chapter,
  enableProofreading: boolean,
  smartSkip: boolean
): { detectedFallbacks: number[]; detectedProofreadFallbacks: number[] } {
  const explicitFallbacks = chapter.fallbackChunks || [];
  const implicitFallbacks: number[] = [];
  const shouldSkipHeuristic = isChapterEffectivelyReference(chapter, smartSkip);

  if (chapter.translatedMarkdown && chapter.fallbackChunks === undefined && !shouldSkipHeuristic) {
    const sourceChunks = splitTextIntoChunks(
      chapter.markdown || '',
      resolveTranslationChunkLength(enableProofreading)
    );
    if (chapter.translatedChunks && chapter.translatedChunks.length === sourceChunks.length) {
      chapter.translatedChunks.forEach((chunk, i) => {
        if (
          i < sourceChunks.length &&
          chunk &&
          chunk.trim() === sourceChunks[i].trim() &&
          !explicitFallbacks.includes(i)
        ) {
          implicitFallbacks.push(i);
        }
      });
    }
    if (implicitFallbacks.length === 0 && explicitFallbacks.length === 0) {
      sourceChunks.forEach((sChunk, i) => {
        const trimmed = sChunk.trim();
        if (trimmed.length > 40 && chapter.translatedMarkdown!.includes(trimmed)) {
          implicitFallbacks.push(i);
        }
      });
    }
  }

  return {
    detectedFallbacks: [...new Set([...explicitFallbacks, ...implicitFallbacks])].sort((a, b) => a - b),
    detectedProofreadFallbacks: chapter.fallbackProofreadChunks || []
  };
}

export interface ChapterDriftFix extends GlossaryDriftFix {
  chapterTitle: string;
}

export interface TranslateChunkProgressStats {
  originalCount: number;
  filteredCount: number;
  coreCount?: number;
  chunkCount?: number;
  addedEntries?: GlossaryEntry[];
  silentDrifts?: SilentDriftAlert[];
  corruptedCharCount?: number;
  fallbackReason?: string;
}

export interface TranslationAiClient {
  splitTextIntoChunks(text: string, customSize?: number): string[];
  translateContent(
    content: string,
    targetLanguage: string,
    systemInstruction: string,
    onProgress?: (
      current: number,
      total: number,
      chunkResult: string,
      updatedGlossary?: string,
      isFallback?: boolean,
      stats?: TranslateChunkProgressStats,
      chunkFootnotes?: Record<string, string>,
      chunkUsage?: TokenUsage
    ) => Promise<void | string>,
    existingChunks?: string[],
    indicesToRetry?: number[],
    initialGlossary?: string,
    fullPosteriorText?: string,
    internalizedFootnotes?: Record<string, FootnoteNode>,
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
  }>;
  optimizeGlossary(currentGlossary: string): Promise<string>;
  retranslateSingleParagraph?(request: {
    sourceParagraph: string;
    currentTranslatedParagraph?: string;
    prevTranslatedParagraph?: string;
    nextTranslatedParagraph?: string;
    targetLanguage: string;
    systemInstruction: string;
    glossaryText?: string;
    hintTerms?: string[];
  }): Promise<{ translation: string; usage?: TokenUsage }>;
}

export interface ChapterPayloadRefresher {
  refreshChapterPayloadIfNeeded(
    chapter: Chapter,
    cssProfiles?: ReturnType<typeof parseEpubCssProfiles>,
    bookStyleRoles?: BookStyleRoleMap
  ): boolean;
}

export interface BookMetadata {
  fileName: string;
  coverPath?: string;
  opfPath?: string;
  opfDir?: string;
  cssFiles?: string[];
  cssContents: string[];
  bookStyleRoles: BookStyleRoleMap;
  bookStyleRolesAiDone: boolean;
}

export interface EpubExportContext {
  chaptersToPack: Chapter[];
  excludeFileNames: string[];
  zipBuffer: ArrayBuffer;
  opfPath: string;
  opfDir: string;
  cssFiles: string[];
  baseName: string;
}

export interface PrepareEpubExportInput {
  chapters: Chapter[];
  config: Pick<AppConfig, 'smartSkip'>;
  store: Pick<SessionStore, 'loadOriginalZip' | 'saveOriginalZip'>;
  fileName?: string;
  opfPath?: string;
  opfDir?: string;
  cssFiles?: string[];
  fallbackZipProvider?: () => Promise<ArrayBuffer | null>;
  onMissingZip?: () => void;
  onMetadataResolved?: (meta: { opfPath: string; opfDir: string; cssFiles: string[] }) => void;
}

export async function prepareEpubExportContext(
  input: PrepareEpubExportInput
): Promise<EpubExportContext> {
  const chaptersToPack = input.chapters
    .filter((c) => !isChapterEffectivelySkippable(c, input.config.smartSkip))
    .map((c) => {
      const effRef = isChapterEffectivelyReference(c, input.config.smartSkip);
      return effRef
        ? {
            ...c,
            isReference: true,
            translatedMarkdown: undefined,
            proofreadMarkdown: undefined,
            translatedFootnotes: undefined
          }
        : { ...c, isReference: false };
    });
  if (chaptersToPack.length === 0) {
    throw new Error('没有可导出的章节内容。');
  }

  const excludeFileNames = input.chapters
    .filter((c) => isChapterEffectivelySkippable(c, input.config.smartSkip))
    .map((c) => c.fileName);

  let zipBuffer = await input.store.loadOriginalZip();
  if (!zipBuffer && input.fallbackZipProvider) {
    zipBuffer = await input.fallbackZipProvider();
    if (zipBuffer) {
      await input.store.saveOriginalZip(zipBuffer);
    }
  }

  if (!zipBuffer) {
    input.onMissingZip?.();
    throw new Error(
      '当前为恢复的历史翻译进度。打包 EPUB 需要提供一次原始文件以保留原书排版与图片，已为您打开文件选择器。'
    );
  }

  let opfPath = input.opfPath;
  let opfDir = input.opfDir;
  let cssFiles = input.cssFiles;

  if (opfPath == null || opfDir == null) {
    const tempZip = await new JSZip().loadAsync(zipBuffer);
    const containerFile = tempZip.file('META-INF/container.xml');
    if (containerFile) {
      const containerXml = await containerFile.async('string');
      const rootfileMatch = containerXml.match(/full-path="([^"]+)"/);
      if (rootfileMatch) {
        opfPath = rootfileMatch[1];
        const lastSlash = rootfileMatch[1].lastIndexOf('/');
        opfDir = lastSlash >= 0 ? rootfileMatch[1].substring(0, lastSlash + 1) : '';
        const opfFile = tempZip.file(opfPath);
        if (opfFile) {
          const opfContent = await opfFile.async('string');
          const cssMatches = [...opfContent.matchAll(/href="([^"]+\.css)"/g)];
          cssFiles = cssMatches.map((m) => opfDir + m[1]);
        }
        input.onMetadataResolved?.({
          opfPath,
          opfDir,
          cssFiles: cssFiles || []
        });
      }
    }
  }

  if (opfPath == null || opfDir == null) {
    throw new Error('无法读取 EPUB 结构（缺少 OPF 路径），请重新导入电子书。');
  }

  const fileName = input.fileName || 'book';
  const baseName = fileName.replace(/\.epub$/i, '') || 'translated_book';

  return {
    chaptersToPack,
    excludeFileNames,
    zipBuffer,
    opfPath,
    opfDir,
    cssFiles: cssFiles || [],
    baseName
  };
}

export type SessionEvent =
  | { type: 'status'; status: AppStatus }
  | { type: 'progress'; progress: number }
  | { type: 'chapters'; chapters: Chapter[] }
  | { type: 'glossary'; entries: GlossaryEntry[]; liveText: string }
  | { type: 'glossaryCleaning'; isCleaning: boolean }
  | { type: 'tokenStats'; tokenStats: TokenUsageStats }
  | { type: 'activeChapter'; chapterIndex: number; chunkIndex: number }
  | { type: 'chapterSelected'; chapterIndex: number }
  | { type: 'log'; log: ProcessingLog }
  | { type: 'downloadInvalidated'; reason: 'glossary_sync' | 'chapter_skip' | 'chapter_reference' };

export interface BookTranslationSessionOptions {
  store?: SessionStore;
  config: AppConfig;
  epubService?: ChapterPayloadRefresher;
  footnotePool?: FootnotePool;
  aiServiceOptions?: AiServiceOptions;
  createAiService?: (
    config: AppConfig,
    onUsage?: (usage: TokenUsage) => void,
    abortSignal?: AbortSignal
  ) => TranslationAiClient;
  persistLogs?: boolean;
  onEvent?: (event: SessionEvent) => void;
}

export interface TranslateChapterOptions {
  aiService?: TranslationAiClient;
  effectiveSystemInstruction?: string;
  forceTranslateIndices?: number[];
  startGlossary?: string;
  precomputedBookChunks?: Array<PrecomputedChapterChunks | null>;
  persistProgress?: boolean;
  ignoreChapterGuards?: boolean;
  minChapterLength?: number;
}

export interface TranslateChapterResult {
  glossary: string;
  glossaryEntries: GlossaryEntry[];
  translated: boolean;
  skipped: boolean;
  updated: boolean;
}

export interface TranslateBookOptions {
  mode?: 'normal' | 'retry';
  chapterIndices?: number[];
  beforeLoop?: (aiService: TranslationAiClient) => Promise<void>;
  onChapterStart?: (chapter: Chapter, index: number) => void;
  persistSession?: boolean;
  ignoreChapterGuards?: boolean;
  minChapterLength?: number;
  emitStartLogs?: boolean;
  emitCompletionSummary?: boolean;
}

export interface TranslateBookResult {
  paused: boolean;
  chaptersProcessed: number;
  translatedChapterIndices: number[];
  glossary: string;
  glossaryEntries: GlossaryEntry[];
  driftFixes: ChapterDriftFix[];
  tokenStats: TokenUsageStats;
  progress: number;
}

export interface RetryChapterOptions {
  prevStatus?: AppStatus;
  beforeTranslate?: (aiService: TranslationAiClient) => Promise<void>;
}

export interface RetryChapterResult {
  skipped: boolean;
  paused: boolean;
  failed: boolean;
  progress: number;
}

export class BookTranslationSession {
  private readonly store: SessionStore;
  private readonly epubService?: ChapterPayloadRefresher;
  private readonly createAiService: (
    config: AppConfig,
    onUsage?: (usage: TokenUsage) => void,
    abortSignal?: AbortSignal
  ) => TranslationAiClient;
  private readonly persistLogs: boolean;
  private readonly onEvent?: (event: SessionEvent) => void;

  private config: AppConfig;
  private status: AppStatus = AppStatus.IDLE;
  private progress: number = 0;
  private chapters: Chapter[] = [];
  private footnotePool: FootnotePool;
  private tokenStats: TokenUsageStats = { ...EMPTY_TOKEN_STATS };
  private savedGlossaryEntries: GlossaryEntry[] = [];
  private liveGlossary: string = '';
  private isCleaningGlossary: boolean = false;
  private pendingGlossaryQueue: GlossaryEntry[][] = [];
  private driftFixes: ChapterDriftFix[] = [];
  private activeChapterIndex: number = -1;
  private activeChunkIndex: number = 0;
  private isProcessing: boolean = false;
  private isPauseRequested: boolean = false;
  private abortController: AbortController | null = null;
  private lastLogTimestamp: number = 0;

  private fileName: string = '';
  private coverPath?: string;
  private opfPath?: string;
  private opfDir?: string;
  private cssFiles?: string[];
  private cssContents: string[] = [];
  private bookStyleRoles: BookStyleRoleMap = {};
  private bookStyleRolesAiDone: boolean = false;
  private cssProfilesCache: { key: string; profiles: ReturnType<typeof parseEpubCssProfiles> } = {
    key: '',
    profiles: new Map()
  };

  constructor(options: BookTranslationSessionOptions) {
    this.store = options.store ?? new InMemorySessionStore();
    this.config = { ...options.config };
    this.epubService = options.epubService;
    this.footnotePool = options.footnotePool ?? new FootnotePool();
    this.createAiService =
      options.createAiService ??
      ((cfg, onUsage, signal) => new AiService(cfg, onUsage, signal, options.aiServiceOptions));
    this.persistLogs = options.persistLogs ?? true;
    this.onEvent = options.onEvent;
  }

  getStore(): SessionStore {
    return this.store;
  }

  getConfig(): AppConfig {
    return this.config;
  }

  setConfig(nextConfig: AppConfig): void {
    this.config = { ...nextConfig };
  }

  getStatus(): AppStatus {
    return this.status;
  }

  setStatus(nextStatus: AppStatus): void {
    this.status = nextStatus;
    this.emit({ type: 'status', status: nextStatus });
  }

  getProgress(): number {
    return this.progress;
  }

  setProgress(val: number): void {
    this.progress = val;
    this.emit({ type: 'progress', progress: val });
  }

  getChapters(): Chapter[] {
    return this.chapters;
  }

  setChapters(nextChapters: Chapter[]): void {
    this.chapters = nextChapters;
    this.emit({ type: 'chapters', chapters: [...this.chapters] });
  }

  updateChapterAt(index: number, chapter: Chapter, persist: boolean = false): void {
    if (index < 0 || index >= this.chapters.length) return;
    this.chapters[index] = chapter;
    this.emit({ type: 'chapters', chapters: [...this.chapters] });
    if (persist) {
      this.store.updateChapter(chapter).catch(() => {});
    }
  }

  getFootnotePool(): FootnotePool {
    return this.footnotePool;
  }

  resetFootnotePool(restoreFromCurrentChapters: boolean = false): void {
    this.footnotePool = new FootnotePool();
    if (restoreFromCurrentChapters && this.chapters.length > 0) {
      this.footnotePool.restoreFromChapters(this.chapters);
    }
  }

  getTokenStats(): TokenUsageStats {
    return { ...this.tokenStats };
  }

  setTokenStats(stats: TokenUsageStats): void {
    this.tokenStats = { ...stats };
    this.emit({ type: 'tokenStats', tokenStats: { ...this.tokenStats } });
  }

  recordTokenUsage = (usage: TokenUsage): void => {
    this.tokenStats = {
      promptTokens: this.tokenStats.promptTokens + usage.promptTokens,
      cachedTokens: this.tokenStats.cachedTokens + usage.cachedTokens,
      completionTokens: this.tokenStats.completionTokens + usage.completionTokens,
      reasoningTokens: this.tokenStats.reasoningTokens + usage.reasoningTokens,
      totalTokens: this.tokenStats.totalTokens + usage.totalTokens,
      requestCount: this.tokenStats.requestCount + 1
    };
    this.emit({ type: 'tokenStats', tokenStats: { ...this.tokenStats } });
  };

  getSavedGlossaryEntries(): GlossaryEntry[] {
    return this.savedGlossaryEntries.map((e) => ({ ...e }));
  }

  getLiveGlossary(): string {
    return this.liveGlossary;
  }

  isGlossaryCleaning(): boolean {
    return this.isCleaningGlossary;
  }

  getPendingGlossaryQueueLength(): number {
    return this.pendingGlossaryQueue.length;
  }

  getDriftFixes(): ChapterDriftFix[] {
    return [...this.driftFixes];
  }

  getActiveChapterIndex(): number {
    return this.activeChapterIndex;
  }

  getActiveChunkIndex(): number {
    return this.activeChunkIndex;
  }

  isBusy(): boolean {
    return this.isProcessing;
  }

  isPausedRequested(): boolean {
    return this.isPauseRequested;
  }

  getBookMetadata(): BookMetadata {
    return {
      fileName: this.fileName,
      coverPath: this.coverPath,
      opfPath: this.opfPath,
      opfDir: this.opfDir,
      cssFiles: this.cssFiles ? [...this.cssFiles] : undefined,
      cssContents: [...this.cssContents],
      bookStyleRoles: { ...this.bookStyleRoles },
      bookStyleRolesAiDone: this.bookStyleRolesAiDone
    };
  }

  setBookMetadata(partial: Partial<BookMetadata>): void {
    if (partial.fileName !== undefined) this.fileName = partial.fileName;
    if (partial.coverPath !== undefined) this.coverPath = partial.coverPath;
    if (partial.opfPath !== undefined) this.opfPath = partial.opfPath;
    if (partial.opfDir !== undefined) this.opfDir = partial.opfDir;
    if (partial.cssFiles !== undefined) this.cssFiles = partial.cssFiles;
    if (partial.cssContents !== undefined) this.cssContents = partial.cssContents;
    if (partial.bookStyleRoles !== undefined) this.bookStyleRoles = partial.bookStyleRoles;
    if (partial.bookStyleRolesAiDone !== undefined) this.bookStyleRolesAiDone = partial.bookStyleRolesAiDone;
  }

  setLastLogTimestamp(ts: number): void {
    this.lastLogTimestamp = ts;
  }

  getCachedCssProfiles(cssTexts: string[] = this.cssContents) {
    if (!cssTexts || cssTexts.length === 0) return undefined;
    const key = cssTexts.join('\u0001');
    if (this.cssProfilesCache.key !== key) {
      this.cssProfilesCache = {
        key,
        profiles: parseEpubCssProfiles(cssTexts)
      };
    }
    return this.cssProfilesCache.profiles;
  }

  emitLog(message: string, type: ProcessingLog['type'] = 'info'): ProcessingLog {
    const timestamp = Math.max(Date.now(), this.lastLogTimestamp + 1);
    this.lastLogTimestamp = timestamp;
    const log: ProcessingLog = { timestamp, message, type };
    this.emit({ type: 'log', log });
    if (this.persistLogs) {
      this.store.saveLog(log).catch(() => {});
    }
    return log;
  }

  computeProgress(chaptersList: Chapter[] = this.chapters, smartSkip: boolean = this.config.smartSkip): number {
    if (chaptersList.length === 0) return 0;
    const doneCount = chaptersList.reduce((acc, c) => {
      if (isChapterNonTranslatable(c, smartSkip)) return acc + 1;
      return acc + (c.translatedMarkdown ? 1 : 0);
    }, 0);
    return Math.min(100, (doneCount / chaptersList.length) * 100);
  }

  async saveSessionState(
    currentStatus: AppStatus = this.status,
    progressOverride?: number
  ): Promise<void> {
    if (!this.fileName) return;
    const state: SessionState = {
      status: currentStatus,
      config: { ...this.config },
      progress: progressOverride ?? this.progress,
      fileName: this.fileName,
      coverPath: this.coverPath,
      lastUpdated: Date.now(),
      opfPath: this.opfPath,
      opfDir: this.opfDir,
      cssFiles: this.cssFiles,
      cssContents: this.cssContents,
      bookStyleRoles: this.bookStyleRoles,
      bookStyleRolesAiDone: this.bookStyleRolesAiDone,
      tokenStats: { ...this.tokenStats }
    };
    await this.store.saveSession(state);
  }

  async loadGlossaryFromStore(options?: { recoverLegacyOrder?: boolean }): Promise<GlossaryEntry[]> {
    const { entries: loadedEntries, isLegacyUnordered } = await this.store.loadGlossaryEntriesWithMeta();
    let entries = loadedEntries;
    if (options?.recoverLegacyOrder && isLegacyUnordered && loadedEntries.length > 0) {
      entries = recoverGlossaryOrderFromChapters(loadedEntries, this.chapters);
      await this.store.replaceGlossary(entries);
    }
    this.savedGlossaryEntries = entries.map((e) => ({ ...e }));
    this.liveGlossary = glossaryEntriesToOutputStr(entries);
    this.emitGlossaryState();
    return entries;
  }

  async hydrateBook(input: {
    fileName: string;
    chapters: Chapter[];
    coverPath?: string;
    opfPath?: string;
    opfDir?: string;
    cssFiles?: string[];
    cssContents?: string[];
    bookStyleRoles?: BookStyleRoleMap;
    bookStyleRolesAiDone?: boolean;
    originalZip?: ArrayBuffer;
    images?: Record<string, Blob>;
    persist?: boolean;
  }): Promise<void> {
    this.fileName = input.fileName;
    this.coverPath = input.coverPath;
    this.opfPath = input.opfPath;
    this.opfDir = input.opfDir;
    this.cssFiles = input.cssFiles;
    this.cssContents = input.cssContents || [];
    this.bookStyleRoles = input.bookStyleRoles || {};
    this.bookStyleRolesAiDone = Boolean(input.bookStyleRolesAiDone);
    this.chapters = input.chapters;
    this.footnotePool = new FootnotePool();
    this.footnotePool.restoreFromChapters(this.chapters);
    this.emit({ type: 'chapters', chapters: [...this.chapters] });

    if (input.persist) {
      const tasks: Array<Promise<unknown>> = [this.store.saveChapters(this.chapters)];
      if (input.originalZip) {
        tasks.push(this.store.saveOriginalZip(input.originalZip));
      }
      if (input.images) {
        tasks.push(this.store.saveImages(input.images));
      }
      await Promise.all(tasks);
    }
  }

  async reset(options?: { clearStore?: boolean }): Promise<void> {
    this.abortController?.abort();
    this.abortController = null;
    this.isProcessing = false;
    this.isPauseRequested = false;

    if (options?.clearStore !== false) {
      await this.store.clearSession();
    }

    this.lastLogTimestamp = 0;
    this.savedGlossaryEntries = [];
    this.liveGlossary = '';
    this.isCleaningGlossary = false;
    this.pendingGlossaryQueue = [];
    this.activeChapterIndex = -1;
    this.activeChunkIndex = 0;
    this.driftFixes = [];
    this.footnotePool = new FootnotePool();
    this.chapters = [];
    this.fileName = '';
    this.coverPath = undefined;
    this.opfPath = undefined;
    this.opfDir = undefined;
    this.cssFiles = undefined;
    this.cssContents = [];
    this.bookStyleRoles = {};
    this.bookStyleRolesAiDone = false;
    this.cssProfilesCache = { key: '', profiles: new Map() };
    this.progress = 0;
    this.status = AppStatus.IDLE;
    this.tokenStats = { ...EMPTY_TOKEN_STATS };

    this.emit({ type: 'chapters', chapters: [] });
    this.emitGlossaryState();
    this.emit({ type: 'glossaryCleaning', isCleaning: false });
    this.emit({ type: 'progress', progress: 0 });
    this.emit({ type: 'status', status: AppStatus.IDLE });
    this.emit({ type: 'tokenStats', tokenStats: { ...this.tokenStats } });
    this.emit({ type: 'activeChapter', chapterIndex: -1, chunkIndex: 0 });
  }

  requestPause(): void {
    if (
      this.status === AppStatus.TRANSLATING ||
      this.status === AppStatus.PARSING ||
      this.isProcessing
    ) {
      this.isPauseRequested = true;
      this.abortController?.abort();
      this.emitLog('Pause requested. Stopping active request and saving progress...', 'info');
    }
  }

  async syncGlossaryChangesToChapters(
    changes: TermChange[],
    options?: { caseInsensitive?: boolean }
  ): Promise<number> {
    if (changes.length === 0) return 0;

    let totalReplaced = 0;
    let chaptersAffected = 0;
    const updatedChapters = [...this.chapters];

    for (let i = 0; i < updatedChapters.length; i++) {
      const ch = updatedChapters[i];
      if (!ch.translatedMarkdown) continue;

      let chapterChanged = false;
      let chapterCount = 0;

      for (const change of changes) {
        const res = safeReplaceKeyword(ch.translatedMarkdown, change.oldTarget, change.newTarget, options);
        if (res.count > 0) {
          ch.translatedMarkdown = res.replacedText;
          chapterCount += res.count;
          chapterChanged = true;
        }

        if (ch.proofreadMarkdown) {
          const pRes = safeReplaceKeyword(ch.proofreadMarkdown, change.oldTarget, change.newTarget, options);
          if (pRes.count > 0) {
            ch.proofreadMarkdown = pRes.replacedText;
            chapterChanged = true;
          }
        }

        if (ch.translatedChunks && ch.translatedChunks.length > 0) {
          ch.translatedChunks = ch.translatedChunks.map((chunk) => {
            if (!chunk) return chunk;
            const cRes = safeReplaceKeyword(chunk, change.oldTarget, change.newTarget, options);
            return cRes.replacedText;
          });
        }

        if (ch.proofreadChunks && ch.proofreadChunks.length > 0) {
          ch.proofreadChunks = ch.proofreadChunks.map((chunk) => {
            if (!chunk) return chunk;
            const pRes = safeReplaceKeyword(chunk, change.oldTarget, change.newTarget, options);
            return pRes.replacedText;
          });
        }

        if (ch.translatedFootnotes) {
          for (const fnKey of Object.keys(ch.translatedFootnotes)) {
            const raw = ch.translatedFootnotes[fnKey];
            if (raw) {
              const fnRes = safeReplaceKeyword(raw, change.oldTarget, change.newTarget, options);
              if (fnRes.count > 0) {
                ch.translatedFootnotes[fnKey] = fnRes.replacedText;
                chapterChanged = true;
              }
            }
          }
        }
      }

      if (chapterChanged) {
        chaptersAffected++;
        totalReplaced += chapterCount;
        await this.store.updateChapter(ch);
      }
    }

    if (chaptersAffected > 0) {
      this.chapters = updatedChapters;
      this.emit({ type: 'chapters', chapters: [...updatedChapters] });
      this.footnotePool.restoreFromChapters(updatedChapters);
      if (this.status === AppStatus.COMPLETED) {
        this.emit({ type: 'downloadInvalidated', reason: 'glossary_sync' });
        this.emitLog('术语已更新至章节内容，点击「下载电子书」可导出最新版本。', 'info');
      }
    }

    return totalReplaced;
  }

  async mergeLiveGlossaryDelta(
    rawDeltaEntries: GlossaryEntry[],
    currentGlossaryText: string
  ): Promise<{ currentGlossary: string; addedCount: number; cascadedCount: number }> {
    let currentGlossary = currentGlossaryText;
    if (rawDeltaEntries.length === 0) {
      return { currentGlossary, addedCount: 0, cascadedCount: 0 };
    }

    const existingLower = new Set([
      ...this.savedGlossaryEntries.map((e) => normalizeGlossaryKey(e.key)),
      ...parseGlossaryEntries(currentGlossary).map((e) => normalizeGlossaryKey(e.key))
    ]);
    const trulyNewEntries: GlossaryEntry[] = [];
    for (const entry of rawDeltaEntries) {
      const lower = normalizeGlossaryKey(entry.key);
      if (!lower || existingLower.has(lower)) continue;
      existingLower.add(lower);
      trulyNewEntries.push(entry);
    }

    if (trulyNewEntries.length === 0) {
      return { currentGlossary, addedCount: 0, cascadedCount: 0 };
    }

    if (this.isCleaningGlossary) {
      this.pendingGlossaryQueue.push(trulyNewEntries);
      const mergedEntries = mergeGlossaryEntries(
        parseGlossaryEntries(currentGlossary),
        trulyNewEntries
      );
      currentGlossary = glossaryEntriesToOutputStr(mergedEntries);
      return { currentGlossary, addedCount: trulyNewEntries.length, cascadedCount: 0 };
    }

    const addedCount = await this.store.saveGlossaryTerms(trulyNewEntries);
    let cascadedCount = 0;
    if (addedCount > 0) {
      const masterEntries = mergeGlossaryEntries(this.savedGlossaryEntries, trulyNewEntries);
      this.savedGlossaryEntries = masterEntries.map((e) => ({ ...e }));
      const fullStr = glossaryEntriesToOutputStr(masterEntries);
      this.liveGlossary = fullStr;
      currentGlossary = fullStr;
      this.emitGlossaryState();

      const cascadeChanges = filterSafeCascadeChanges(
        detectGlossaryChanges({}, glossaryEntriesToRecord(trulyNewEntries))
      );
      if (cascadeChanges.length > 0) {
        cascadedCount = await this.syncGlossaryChangesToChapters(cascadeChanges, {
          caseInsensitive: true
        });
        if (cascadedCount > 0) {
          this.emitLog(`  > [术语回溯] 新增术语已回溯统一前文 ${cascadedCount} 处未译残留`, 'info');
        }
      }
    }

    return { currentGlossary, addedCount, cascadedCount };
  }

  async flushPendingGlossaryQueue(): Promise<{ addedCount: number; cascadedCount: number }> {
    if (this.pendingGlossaryQueue.length === 0) {
      return { addedCount: 0, cascadedCount: 0 };
    }

    const queuedDeltaEntries: GlossaryEntry[] = [];
    const seenLower = new Set<string>();
    while (this.pendingGlossaryQueue.length > 0) {
      const batch = this.pendingGlossaryQueue.shift();
      if (batch) {
        for (const entry of batch) {
          const lower = normalizeGlossaryKey(entry.key);
          if (!lower || seenLower.has(lower)) continue;
          seenLower.add(lower);
          queuedDeltaEntries.push(entry);
        }
      }
    }

    if (queuedDeltaEntries.length === 0) {
      return { addedCount: 0, cascadedCount: 0 };
    }

    let addedCount = 0;
    let cascadedCount = 0;
    try {
      const prevEntries = [...this.savedGlossaryEntries];
      addedCount = await this.store.saveGlossaryTerms(queuedDeltaEntries);
      if (addedCount > 0) {
        const masterEntries = await this.store.loadGlossaryEntries();
        this.savedGlossaryEntries = masterEntries.map((e) => ({ ...e }));
        this.liveGlossary = glossaryEntriesToOutputStr(masterEntries);
        this.emitGlossaryState();

        const prevLower = new Set(prevEntries.map((e) => normalizeGlossaryKey(e.key)));
        const newlyAddedFromQueue = masterEntries.filter(
          (e) => !prevLower.has(normalizeGlossaryKey(e.key))
        );
        const cascadeChanges = filterSafeCascadeChanges(
          detectGlossaryChanges({}, glossaryEntriesToRecord(newlyAddedFromQueue))
        );
        if (cascadeChanges.length > 0) {
          cascadedCount = await this.syncGlossaryChangesToChapters(cascadeChanges, {
            caseInsensitive: true
          });
          if (cascadedCount > 0) {
            this.emitLog(`  > [术语回溯] 队列新词已回溯统一前文 ${cascadedCount} 处未译残留`, 'info');
          }
        }
      }
    } catch (err) {
      console.error('Failed to flush pending glossary queue:', err);
    }

    return { addedCount, cascadedCount };
  }

  async optimizeGlossary(options?: {
    overrideEntries?: GlossaryEntry[];
  }): Promise<{ kept: number; total: number; skipped?: boolean }> {
    if (this.isCleaningGlossary) {
      return { kept: 0, total: 0, skipped: true };
    }

    let currentEntries: GlossaryEntry[];
    if (options?.overrideEntries) {
      currentEntries = options.overrideEntries;
    } else {
      const { entries: rawEntries, isLegacyUnordered } = await this.store.loadGlossaryEntriesWithMeta();
      currentEntries =
        isLegacyUnordered && rawEntries.length > 0
          ? recoverGlossaryOrderFromChapters(rawEntries, this.chapters)
          : rawEntries;
    }

    const currentGlossaryText = glossaryEntriesToOutputStr(currentEntries);
    const termCount = currentEntries.length;
    if (termCount === 0) {
      return { kept: 0, total: 0, skipped: true };
    }

    this.isCleaningGlossary = true;
    this.emit({ type: 'glossaryCleaning', isCleaning: true });

    try {
      const aiService = this.createAiService(this.config, this.recordTokenUsage);
      this.emitLog(`[Agent] Smart Cleanup: Performing deep analysis on ${termCount} terms...`, 'process');

      const optimizedText = await aiService.optimizeGlossary(currentGlossaryText);
      const finalEntries = reconcileOptimizedGlossary(currentEntries, optimizedText);
      if (termCount > 0 && finalEntries.length === 0) {
        this.emitLog(
          `[Agent] Smart Cleanup skipped: optimizer returned empty result, preserved existing ${termCount} terms.`,
          'error'
        );
        return { kept: termCount, total: termCount, skipped: true };
      }

      await this.store.replaceGlossary(finalEntries);
      this.savedGlossaryEntries = finalEntries.map((e) => ({ ...e }));
      this.liveGlossary = glossaryEntriesToOutputStr(finalEntries);
      this.emitGlossaryState();

      const finalCount = finalEntries.length;
      this.emitLog(
        `[Agent] Smart Cleanup finished. Result: ${finalCount} / ${termCount} terms kept.`,
        'success'
      );
      return { kept: finalCount, total: termCount };
    } catch (e) {
      if (e instanceof Error && e.message === 'PAUSE_SIGNAL') {
        throw e;
      }
      console.error('Glossary optimization failed:', e);
      this.emitLog(
        `[Agent] Glossary optimization failed: ${e instanceof Error ? e.message : 'Unknown error'}`,
        'error'
      );
      return { kept: termCount, total: termCount, skipped: true };
    } finally {
      while (this.pendingGlossaryQueue.length > 0) {
        await this.flushPendingGlossaryQueue();
      }
      this.isCleaningGlossary = false;
      this.emit({ type: 'glossaryCleaning', isCleaning: false });
    }
  }

  async saveGlossaryFromText(newText: string): Promise<{ entries: GlossaryEntry[]; replacedCount: number }> {
    const newEntries = orderGlossaryEntriesCoreFirst(
      hydrateGlossaryTiers(parseGlossaryEntries(newText), this.savedGlossaryEntries)
    );
    const changes = detectGlossaryChanges(
      glossaryEntriesToRecord(this.savedGlossaryEntries),
      glossaryEntriesToRecord(newEntries)
    );
    await this.store.replaceGlossary(newEntries);
    const updated = await this.store.loadGlossaryEntries();
    this.savedGlossaryEntries = updated.map((e) => ({ ...e }));
    this.liveGlossary = glossaryEntriesToOutputStr(updated);
    this.emitGlossaryState();

    let replacedCount = 0;
    if (changes.length > 0) {
      replacedCount = await this.syncGlossaryChangesToChapters(changes);
      const changeSummaries = changes.map((c) => `「${c.oldTarget}」→「${c.newTarget}」`).join('、');
      this.emitLog(
        `[术语联动] 纯文本术语库已保存，并联动替换已译章节：${changeSummaries}（共更新 ${replacedCount} 处）。`,
        'success'
      );
    } else {
      this.emitLog('全书术语库已手动更新。', 'success');
    }
    return { entries: updated, replacedCount };
  }

  async saveGlossaryEntries(
    cleanEntries: GlossaryEntry[]
  ): Promise<{ entries: GlossaryEntry[]; replacedCount: number }> {
    const changes = detectGlossaryChanges(
      glossaryEntriesToRecord(this.savedGlossaryEntries),
      glossaryEntriesToRecord(cleanEntries)
    );
    await this.store.replaceGlossary(cleanEntries);
    this.savedGlossaryEntries = cleanEntries.map((e) => ({ ...e }));
    this.liveGlossary = glossaryEntriesToOutputStr(cleanEntries);
    this.emitGlossaryState();

    let replacedCount = 0;
    if (changes.length > 0) {
      replacedCount = await this.syncGlossaryChangesToChapters(changes);
      const changeSummaries = changes.map((c) => `「${c.oldTarget}」→「${c.newTarget}」`).join('、');
      this.emitLog(
        `[术语联动] 已保存术语库，并联动替换已译章节：${changeSummaries}（共更新 ${replacedCount} 处）。`,
        'success'
      );
    } else {
      this.emitLog('全书术语库已保存。', 'success');
    }
    return { entries: cleanEntries, replacedCount };
  }

  async manualSyncGlossary(
    cleanEntries: GlossaryEntry[]
  ): Promise<{ changed: boolean; replacedCount: number }> {
    const changes = detectGlossaryChanges(
      glossaryEntriesToRecord(this.savedGlossaryEntries),
      glossaryEntriesToRecord(cleanEntries)
    );
    if (changes.length === 0) {
      this.emitLog(
        '[术语联动] 当前术语表未检测到新旧译法变更。如需按最新术语重写上下文，可在章节列表中点击「重新翻译」。',
        'info'
      );
      return { changed: false, replacedCount: 0 };
    }
    await this.store.replaceGlossary(cleanEntries);
    this.savedGlossaryEntries = cleanEntries.map((e) => ({ ...e }));
    this.liveGlossary = glossaryEntriesToOutputStr(cleanEntries);
    this.emitGlossaryState();
    const replacedCount = await this.syncGlossaryChangesToChapters(changes);
    this.emitLog(`[术语联动] 手动触发联动完成，共更新已译章节 ${replacedCount} 处。`, 'success');
    return { changed: true, replacedCount };
  }

  async toggleChapterSkip(index: number): Promise<boolean> {
    const target = this.chapters[index];
    if (!target || isFootnoteSourceChapter(target) || isNavDocumentChapter(target)) return false;

    const updatedChapters = [...this.chapters];
    const nextSkippable = !isChapterEffectivelySkippable(target, this.config.smartSkip);
    updatedChapters[index] = {
      ...target,
      isSkippable: nextSkippable,
      isReference: false,
      classification: {
        category: target.classification?.category || (nextSkippable ? 'front_matter' : 'content'),
        disposition: nextSkippable ? 'skip' : 'translate',
        confidence: target.classification?.confidence ?? 1,
        reason: target.classification?.reason || '用户手动设置',
        stage: 'user_override',
        isSystemProtected: target.classification?.isSystemProtected
      }
    };
    this.chapters = updatedChapters;
    this.emit({ type: 'chapters', chapters: [...updatedChapters] });
    this.setProgress(this.computeProgress(updatedChapters, this.config.smartSkip));

    await this.store.updateChapter(updatedChapters[index]);
    this.emitLog(
      `Chapter "${updatedChapters[index].title}" marked as ${nextSkippable ? 'Skipped (Excluded from EPUB)' : 'Included'}.`,
      'info'
    );

    if (this.status === AppStatus.COMPLETED) {
      this.emit({ type: 'downloadInvalidated', reason: 'chapter_skip' });
      this.emitLog('章节跳过状态已更新，点击「下载电子书」可导出最新版本。', 'info');
    }
    return nextSkippable;
  }

  async toggleChapterReference(index: number): Promise<boolean> {
    const target = this.chapters[index];
    if (!target || isFootnoteSourceChapter(target) || isNavDocumentChapter(target)) return false;

    const updatedChapters = [...this.chapters];
    const nextReference = !isChapterEffectivelyReference(target, this.config.smartSkip);
    updatedChapters[index] = {
      ...target,
      isReference: nextReference,
      isSkippable: false,
      ...(nextReference
        ? {
            translatedMarkdown: undefined,
            proofreadMarkdown: undefined,
            translatedChunks: undefined,
            proofreadChunks: undefined,
            fallbackChunks: undefined,
            fallbackProofreadChunks: undefined,
            translatedFootnotes: undefined
          }
        : {}),
      classification: {
        category: target.classification?.category || (nextReference ? 'back_matter' : 'content'),
        disposition: nextReference ? 'keep_original' : 'translate',
        confidence: target.classification?.confidence ?? 1,
        reason: target.classification?.reason || '用户手动设置',
        stage: 'user_override',
        isSystemProtected: target.classification?.isSystemProtected
      }
    };
    this.chapters = updatedChapters;
    this.emit({ type: 'chapters', chapters: [...updatedChapters] });
    this.setProgress(this.computeProgress(updatedChapters, this.config.smartSkip));

    await this.store.updateChapter(updatedChapters[index]);
    this.emitLog(
      `Chapter "${updatedChapters[index].title}" marked as ${nextReference ? 'Reference (Keep original, no translation)' : 'To Translate'}.`,
      'info'
    );

    if (this.status === AppStatus.COMPLETED) {
      this.emit({ type: 'downloadInvalidated', reason: 'chapter_reference' });
      this.emitLog('章节参考状态已更新，点击「下载电子书」可导出最新版本。', 'info');
    }
    return nextReference;
  }

  async setChapterDisposition(
    index: number,
    disposition: 'translate' | 'reference' | 'skip'
  ): Promise<boolean> {
    const target = this.chapters[index];
    if (!target || isFootnoteSourceChapter(target) || isNavDocumentChapter(target)) return false;

    const nextSkippable = disposition === 'skip';
    const nextReference = disposition === 'reference';
    const updatedChapters = [...this.chapters];
    updatedChapters[index] = {
      ...target,
      isSkippable: nextSkippable,
      isReference: nextReference,
      ...(nextReference
        ? {
            translatedMarkdown: undefined,
            proofreadMarkdown: undefined,
            translatedChunks: undefined,
            proofreadChunks: undefined,
            fallbackChunks: undefined,
            fallbackProofreadChunks: undefined,
            translatedFootnotes: undefined
          }
        : {}),
      classification: {
        category:
          target.classification?.category ||
          (nextSkippable ? 'front_matter' : nextReference ? 'back_matter' : 'content'),
        disposition: nextSkippable ? 'skip' : nextReference ? 'keep_original' : 'translate',
        confidence: target.classification?.confidence ?? 1,
        reason: target.classification?.reason || '用户手动设置',
        stage: 'user_override',
        isSystemProtected: target.classification?.isSystemProtected
      }
    };
    this.chapters = updatedChapters;
    this.emit({ type: 'chapters', chapters: [...updatedChapters] });
    this.setProgress(this.computeProgress(updatedChapters, this.config.smartSkip));

    await this.store.updateChapter(updatedChapters[index]);
    const label =
      disposition === 'skip'
        ? 'Skipped (Excluded from EPUB)'
        : disposition === 'reference'
          ? 'Reference (Keep original, no translation)'
          : 'To Translate';
    this.emitLog(`Chapter "${updatedChapters[index].title}" marked as ${label}.`, 'info');

    if (this.status === AppStatus.COMPLETED) {
      this.emit({
        type: 'downloadInvalidated',
        reason: nextSkippable ? 'chapter_skip' : 'chapter_reference'
      });
      this.emitLog('章节处理策略已更新，点击「导出电子书」可导出最新版本。', 'info');
    }
    return true;
  }

  async translateChapter(
    index: number,
    options?: TranslateChapterOptions
  ): Promise<TranslateChapterResult> {
    const chapter = this.chapters[index];
    if (!chapter) {
      return {
        glossary: options?.startGlossary || this.liveGlossary,
        glossaryEntries: this.getSavedGlossaryEntries(),
        translated: false,
        skipped: true,
        updated: false
      };
    }

    const persistProgress = options?.persistProgress !== false;
    const minChapterLength = options?.minChapterLength ?? 10;
    const ignoreChapterGuards = Boolean(options?.ignoreChapterGuards);
    const forceTranslateIndices = options?.forceTranslateIndices ?? [];
    const startGlossary = options?.startGlossary ?? '';

    const activeCssProfiles = this.getCachedCssProfiles();
    if (
      this.epubService &&
      this.epubService.refreshChapterPayloadIfNeeded(
        chapter,
        activeCssProfiles,
        this.bookStyleRoles
      )
    ) {
      if (persistProgress) {
        await this.store.updateChapter(chapter);
      }
      this.emit({ type: 'chapters', chapters: [...this.chapters] });
    }

    let updated = false;
    const freshEntries = await this.store.loadGlossaryEntries();
    this.savedGlossaryEntries = freshEntries.map((e) => ({ ...e }));
    const effectiveEntries =
      this.pendingGlossaryQueue.length > 0
        ? mergeGlossaryEntries(freshEntries, this.pendingGlossaryQueue.flat())
        : freshEntries;
    let currentGlossary = glossaryEntriesToOutputStr(effectiveEntries);
    if (!currentGlossary && startGlossary) {
      currentGlossary = startGlossary;
    }

    const sourceText = chapter.slottedMarkdown || chapter.markdown || '';
    if (!sourceText || sourceText.trim().length < minChapterLength) {
      if (!chapter.translatedMarkdown) {
        this.emitLog(`Skipping empty/short chapter: ${chapter.title}`, 'info');
      }
      return {
        glossary: currentGlossary,
        glossaryEntries: effectiveEntries,
        translated: false,
        skipped: true,
        updated: false
      };
    }

    if (
      !ignoreChapterGuards &&
      (isFootnoteSourceChapter(chapter) || isChapterEffectivelySkippable(chapter, this.config.smartSkip))
    ) {
      return {
        glossary: currentGlossary,
        glossaryEntries: effectiveEntries,
        translated: false,
        skipped: true,
        updated: false
      };
    }

    if (!ignoreChapterGuards && isChapterEffectivelyReference(chapter, this.config.smartSkip)) {
      const hasStaleTranslation = Boolean(
        chapter.translatedMarkdown !== undefined ||
          chapter.proofreadMarkdown !== undefined ||
          (chapter.translatedChunks && chapter.translatedChunks.length > 0) ||
          (chapter.proofreadChunks && chapter.proofreadChunks.length > 0) ||
          (chapter.translatedFootnotes && Object.keys(chapter.translatedFootnotes).length > 0)
      );
      if (hasStaleTranslation) {
        this.emitLog(`Keeping "${chapter.title}" as original (Reference mode)...`, 'info');
        chapter.translatedMarkdown = undefined;
        chapter.proofreadMarkdown = undefined;
        chapter.translatedChunks = undefined;
        chapter.proofreadChunks = undefined;
        chapter.fallbackChunks = undefined;
        chapter.fallbackProofreadChunks = undefined;
        chapter.translatedFootnotes = undefined;
        chapter.chunkGlossaries = undefined;
        chapter.glossary = undefined;
        updated = true;
        if (persistProgress) {
          await this.store.updateChapter(chapter);
        }
        this.emit({ type: 'chapters', chapters: [...this.chapters] });
      }
      return {
        glossary: currentGlossary,
        glossaryEntries: effectiveEntries,
        translated: false,
        skipped: true,
        updated
      };
    }

    const needsProofread = this.config.enableProofreading && !chapter.proofreadMarkdown;
    if (chapter.translatedMarkdown && !needsProofread && forceTranslateIndices.length === 0) {
      return {
        glossary: currentGlossary,
        glossaryEntries: effectiveEntries,
        translated: false,
        skipped: true,
        updated: false
      };
    }

    const aiService =
      options?.aiService ??
      this.createAiService(this.config, this.recordTokenUsage, this.abortController?.signal);
    const effectiveSystemInstruction =
      options?.effectiveSystemInstruction ?? buildEffectiveSystemInstruction(this.config);

    this.setStatus(AppStatus.TRANSLATING);
    this.emit({ type: 'chapterSelected', chapterIndex: index });
    this.emitLog(
      `Translating [${index + 1}/${this.chapters.length}]: ${chapter.title}${forceTranslateIndices.length ? ' (Retrying failed parts)' : ''}`,
      'process'
    );

    if (!chapter.translatedChunks) chapter.translatedChunks = [];
    if (!chapter.fallbackChunks) chapter.fallbackChunks = [];
    if (!chapter.chunkGlossaries) chapter.chunkGlossaries = [];

    const initialGlossaryForChapter = currentGlossary;
    const chunkSize = resolveTranslationChunkSize(this.config.enableProofreading);
    const activePrecomputed =
      options?.precomputedBookChunks ||
      buildPrecomputedBookChunks(this.chapters, {
        enableProofreading: this.config.enableProofreading,
        splitChunks: (txt) => aiService.splitTextIntoChunks(txt, chunkSize)
      });
    const posteriorBookChunks = slicePosteriorChunksFromPrecomputed(
      activePrecomputed,
      this.chapters,
      index,
      this.config.smartSkip
    );

    const result = await aiService.translateContent(
      sourceText,
      'Chinese (Simplified)',
      effectiveSystemInstruction,
      async (
        current,
        total,
        chunkResult,
        updatedGlossary,
        isFallback,
        stats,
        chunkFootnotes,
        chunkUsage
      ) => {
        this.activeChapterIndex = index;
        this.activeChunkIndex = current;
        this.emit({ type: 'activeChapter', chapterIndex: index, chunkIndex: current });

        if (this.isPauseRequested) {
          throw new Error('PAUSE_SIGNAL');
        }

        if (isFallback) {
          const reasonSuffix = stats?.fallbackReason ? ` (${stats.fallbackReason})` : '';
          this.emitLog(
            `  > ⚠️ API returned empty/error for part ${current}/${total} of "${chapter.title}"${reasonSuffix}. Kept original.`,
            'error'
          );
          if (!chapter.fallbackChunks!.includes(current - 1)) {
            chapter.fallbackChunks!.push(current - 1);
          }
        } else {
          const rawDeltaEntries =
            stats?.addedEntries && stats.addedEntries.length > 0
              ? stats.addedEntries
              : updatedGlossary
                ? parseGlossaryEntries(updatedGlossary)
                : [];
          if (rawDeltaEntries.length > 0) {
            const deltaRes = await this.mergeLiveGlossaryDelta(rawDeltaEntries, currentGlossary);
            currentGlossary = deltaRes.currentGlossary;
          }

          let glossaryInfo = '';
          if (stats && stats.originalCount > 0) {
            const dropped = stats.originalCount - stats.filteredCount;
            const hasTierBreakdown = (stats.coreCount ?? 0) + (stats.chunkCount ?? 0) > 0;
            const tierDetail = hasTierBreakdown
              ? ` [${stats.coreCount ?? 0} core, ${stats.chunkCount ?? 0} chunk]`
              : '';
            glossaryInfo = `(Glossary: ${stats.filteredCount} kept${tierDetail}, ${dropped} dropped)`;
          } else {
            const termCount = updatedGlossary
              ? updatedGlossary
                  .trim()
                  .split('\n')
                  .filter((l) => l.trim()).length
              : 0;
            glossaryInfo = `(New Glossary: ${termCount} entries)`;
          }

          const actionWord = this.config.enableProofreading ? 'Translated & Reviewed' : 'Translated';
          this.emitLog(
            `  > ${actionWord} part ${current}/${total} of "${chapter.title}"... ${glossaryInfo}${formatUsageTag(chunkUsage)}`,
            'info'
          );
          if (stats?.silentDrifts && stats.silentDrifts.length > 0) {
            for (const d of stats.silentDrifts) {
              this.emitLog(
                `  > [术语审计] "${chapter.title}" 第 ${current}/${total} 部分原文命中 "${d.key}" (${d.sourceHits} 处)，译文未见标准译名 "${d.expectedTarget}"`,
                'info'
              );
            }
          }
          if (stats?.corruptedCharCount && stats.corruptedCharCount > 0) {
            this.emitLog(
              `  > ⚠️ 检测到模型返回 ${stats.corruptedCharCount} 处编码乱码字符（\uFFFD），建议在章节列表中手动重译「${chapter.title}」第 ${current}/${total} 部分。`,
              'error'
            );
          }

          if (chapter.fallbackChunks) {
            chapter.fallbackChunks = chapter.fallbackChunks.filter((idx) => idx !== current - 1);
          }
        }

        if (chunkFootnotes && Object.keys(chunkFootnotes).length > 0) {
          chapter.translatedFootnotes = {
            ...(chapter.translatedFootnotes || {}),
            ...chunkFootnotes
          };
        }

        if (chapter.translatedChunks) {
          chapter.translatedChunks[current - 1] = chunkResult;
          if (!isFallback) {
            if (!chapter.chunkGlossaries) chapter.chunkGlossaries = [];
            chapter.chunkGlossaries[current - 1] = updatedGlossary || '';
          }
          chapter.translatedMarkdown = chapter.translatedChunks.filter(Boolean).join('\n\n');
          this.emit({ type: 'chapters', chapters: [...this.chapters] });
          if (persistProgress) {
            await Promise.all([
              this.store.updateChapter(chapter),
              this.saveSessionState(AppStatus.TRANSLATING)
            ]);
          }
        }

        return currentGlossary;
      },
      chapter.translatedChunks,
      forceTranslateIndices,
      initialGlossaryForChapter,
      '',
      chapter.internalizedFootnotes || {},
      this.footnotePool,
      {
        initialGlossaryEntries: effectiveEntries,
        posteriorBookChunks,
        currentChapterIndex: chapter.index ?? index
      }
    );

    chapter.translatedMarkdown = result.content;
    chapter.translatedFootnotes = {
      ...(chapter.translatedFootnotes || {}),
      ...(result.translatedFootnotes || {})
    };
    chapter.glossary = result.glossary;
    if (result.driftFixes && result.driftFixes.length > 0) {
      for (const fix of result.driftFixes) {
        this.driftFixes.push({ chapterTitle: chapter.title, ...fix });
        this.emitLog(
          `  > [术语修正] "${chapter.title}" 中 "${fix.key}" 的漂移译名 "${fix.newVal}" 已统一为 "${fix.oldVal}" (${fix.count} 处)`,
          'info'
        );
      }
    }

    currentGlossary = result.glossary;

    if (this.config.enableProofreading) {
      chapter.proofreadMarkdown = result.content;
      chapter.proofreadChunks = [...(chapter.translatedChunks || [])];
      chapter.fallbackProofreadChunks = [...(chapter.fallbackChunks || [])];
    } else {
      chapter.proofreadMarkdown = undefined;
      chapter.proofreadChunks = undefined;
      chapter.fallbackProofreadChunks = undefined;
    }

    updated = true;
    this.emit({ type: 'chapters', chapters: [...this.chapters] });

    if (updated && persistProgress) {
      await this.store.updateChapter(chapter);
    }

    return {
      glossary: currentGlossary,
      glossaryEntries: result.glossaryEntries || this.getSavedGlossaryEntries(),
      translated: true,
      skipped: false,
      updated
    };
  }

  async translateBook(options?: TranslateBookOptions): Promise<TranslateBookResult> {
    if (this.isProcessing) {
      return {
        paused: false,
        chaptersProcessed: 0,
        translatedChapterIndices: [],
        glossary: this.liveGlossary,
        glossaryEntries: this.getSavedGlossaryEntries(),
        driftFixes: [...this.driftFixes],
        tokenStats: this.getTokenStats(),
        progress: this.progress
      };
    }

    const mode = options?.mode ?? 'normal';
    const persistSession = options?.persistSession !== false;
    const emitStartLogs = options?.emitStartLogs !== false;
    const emitCompletionSummary = options?.emitCompletionSummary !== false;
    const ignoreChapterGuards = Boolean(options?.ignoreChapterGuards);

    this.isProcessing = true;
    this.isPauseRequested = false;
    const controller = new AbortController();
    this.abortController = controller;

    try {
      const aiService = this.createAiService(this.config, this.recordTokenUsage, controller.signal);
      const effectiveSystemInstruction = buildEffectiveSystemInstruction(this.config);

      if (emitStartLogs) {
        const modelDisplay = this.config.enableProofreading
          ? `${this.config.modelName} (Two-Step)`
          : this.config.modelName;
        this.emitLog(`Starting translation using ${modelDisplay}...`, 'info');
        if (this.config.smartSkip) {
          this.emitLog(
            'Smart Skip enabled: Title pages, Copyright, TOC will be REMOVED. References will be KEPT (untranslated).',
            'info'
          );
        }
      }

      const initialGlossaryEntries = await this.store.loadGlossaryEntries();
      this.savedGlossaryEntries = initialGlossaryEntries.map((e) => ({ ...e }));
      let runningGlossary = glossaryEntriesToOutputStr(initialGlossaryEntries);
      this.liveGlossary = runningGlossary;
      this.emitGlossaryState();

      this.isPauseRequested = false;
      this.driftFixes = [];
      this.footnotePool.restoreFromChapters(this.chapters);
      this.setStatus(AppStatus.TRANSLATING);

      if (options?.beforeLoop) {
        await options.beforeLoop(aiService);
        if (this.isPauseRequested) {
          this.emitLog('Process paused by user.', 'info');
          this.setStatus(AppStatus.PAUSED);
          if (persistSession) {
            await this.saveSessionState(AppStatus.PAUSED);
          }
          return {
            paused: true,
            chaptersProcessed: 0,
            translatedChapterIndices: [],
            glossary: runningGlossary,
            glossaryEntries: this.getSavedGlossaryEntries(),
            driftFixes: [...this.driftFixes],
            tokenStats: this.getTokenStats(),
            progress: this.progress
          };
        }
      }

      const chunkSize = resolveTranslationChunkSize(this.config.enableProofreading);
      const precomputedBookChunks = buildPrecomputedBookChunks(this.chapters, {
        enableProofreading: this.config.enableProofreading,
        splitChunks: (txt) => aiService.splitTextIntoChunks(txt, chunkSize)
      });

      const targetIndices =
        options?.chapterIndices ?? this.chapters.map((_, i) => i);
      let chaptersProcessed = 0;
      const translatedChapterIndices: number[] = [];

      for (const i of targetIndices) {
        if (this.isPauseRequested) {
          this.emitLog('Process paused by user.', 'info');
          this.setStatus(AppStatus.PAUSED);
          if (persistSession) {
            await this.saveSessionState(AppStatus.PAUSED);
          }
          return {
            paused: true,
            chaptersProcessed,
            translatedChapterIndices,
            glossary: runningGlossary,
            glossaryEntries: this.getSavedGlossaryEntries(),
            driftFixes: [...this.driftFixes],
            tokenStats: this.getTokenStats(),
            progress: this.progress
          };
        }

        const currentChapter = this.chapters[i];
        if (!currentChapter) continue;
        if (!ignoreChapterGuards && isChapterEffectivelySkippable(currentChapter, this.config.smartSkip)) {
          continue;
        }

        let chapterFallbacks: number[] = [];
        if (mode === 'retry') {
          chapterFallbacks = [...(currentChapter.fallbackChunks || [])];
          if (this.config.enableProofreading && currentChapter.fallbackProofreadChunks) {
            currentChapter.fallbackProofreadChunks.forEach((idx) => {
              if (!chapterFallbacks.includes(idx)) chapterFallbacks.push(idx);
            });
          }
          chapterFallbacks.sort((a, b) => a - b);
        }

        options?.onChapterStart?.(currentChapter, i);
        const chapterRes = await this.translateChapter(i, {
          aiService,
          effectiveSystemInstruction,
          forceTranslateIndices: chapterFallbacks,
          startGlossary: runningGlossary,
          precomputedBookChunks,
          persistProgress: persistSession,
          ignoreChapterGuards,
          minChapterLength: options?.minChapterLength
        });
        runningGlossary = chapterRes.glossary;
        chaptersProcessed++;
        if (chapterRes.translated) {
          translatedChapterIndices.push(currentChapter.index ?? i);
        }
        if (emitStartLogs) {
          this.emitLog(`Finished Chapter ${i + 1}`, 'success');
        }

        const newProgress = this.computeProgress(this.chapters, this.config.smartSkip);
        this.setProgress(newProgress);
        if (persistSession) {
          await this.saveSessionState(AppStatus.TRANSLATING, newProgress);
        }
      }

      this.setProgress(100);
      if (emitCompletionSummary) {
        this.emitLog('----------------------------------------', 'info');
        this.emitLog('Translation Completed!', 'success');
        this.emitLog(`Chapters Processed: ${chaptersProcessed}`, 'info');
        if (this.driftFixes.length > 0) {
          const totalReplaced = this.driftFixes.reduce((sum, f) => sum + f.count, 0);
          this.emitLog(
            `[术语一致性修复汇总] 共在 ${this.driftFixes.length} 项记录、${totalReplaced} 处正文中将新译名统一回旧译名：`,
            'info'
          );
          for (const fix of this.driftFixes) {
            this.emitLog(
              `  · [${fix.chapterTitle}] ${fix.key}: "${fix.newVal}" → "${fix.oldVal}" (${fix.count} 处)`,
              'info'
            );
          }
        }
        this.emitLog('----------------------------------------', 'info');
      }

      return {
        paused: false,
        chaptersProcessed,
        translatedChapterIndices,
        glossary: runningGlossary,
        glossaryEntries: this.getSavedGlossaryEntries(),
        driftFixes: [...this.driftFixes],
        tokenStats: this.getTokenStats(),
        progress: this.progress
      };
    } catch (error) {
      if (error instanceof Error && error.message === 'PAUSE_SIGNAL') {
        this.emitLog('Process paused immediately.', 'info');
        this.setStatus(AppStatus.PAUSED);
        if (persistSession) {
          await this.saveSessionState(AppStatus.PAUSED);
        }
        return {
          paused: true,
          chaptersProcessed: 0,
          translatedChapterIndices: [],
          glossary: this.liveGlossary,
          glossaryEntries: this.getSavedGlossaryEntries(),
          driftFixes: [...this.driftFixes],
          tokenStats: this.getTokenStats(),
          progress: this.progress
        };
      }
      this.setStatus(AppStatus.ERROR);
      if (persistSession) {
        await this.saveSessionState(AppStatus.ERROR);
      }
      this.emitLog(`Error: ${error instanceof Error ? error.message : 'Unknown error'}`, 'error');
      throw error;
    } finally {
      this.isProcessing = false;
      if (this.abortController === controller) {
        this.abortController = null;
      }
    }
  }

  async retryChapter(
    index: number,
    options?: RetryChapterOptions
  ): Promise<RetryChapterResult> {
    if (this.isProcessing) {
      return { skipped: true, paused: false, failed: false, progress: this.progress };
    }
    const prevStatus = options?.prevStatus ?? this.status;
    if (
      prevStatus !== AppStatus.IDLE &&
      prevStatus !== AppStatus.ERROR &&
      prevStatus !== AppStatus.COMPLETED &&
      prevStatus !== AppStatus.PAUSED
    ) {
      return { skipped: true, paused: false, failed: false, progress: this.progress };
    }

    this.isProcessing = true;
    this.isPauseRequested = false;
    const controller = new AbortController();
    this.abortController = controller;
    this.setStatus(AppStatus.TRANSLATING);

    try {
      const aiService = this.createAiService(this.config, this.recordTokenUsage, controller.signal);
      const chapter = this.chapters[index];
      if (!chapter) {
        this.setStatus(prevStatus);
        return { skipped: true, paused: false, failed: false, progress: this.progress };
      }

      const activeCssProfiles = this.getCachedCssProfiles();
      if (
        this.epubService &&
        this.epubService.refreshChapterPayloadIfNeeded(
          chapter,
          activeCssProfiles,
          this.bookStyleRoles
        )
      ) {
        await this.store.updateChapter(chapter);
        this.emit({ type: 'chapters', chapters: [...this.chapters] });
      }
      this.footnotePool.restoreFromChapters(this.chapters);

      if (isChapterNonTranslatable(chapter, this.config.smartSkip)) {
        this.emitLog(
          `Chapter "${chapter.title}" is marked as skipped/reference/footnote-source and does not need translation.`,
          'info'
        );
        this.setStatus(prevStatus);
        return { skipped: true, paused: false, failed: false, progress: this.progress };
      }

      if (options?.beforeTranslate) {
        await options.beforeTranslate(aiService);
      }

      const activeChapter = this.chapters[index];
      const chunkSize = resolveTranslationChunkSize(this.config.enableProofreading);
      const sourceText = activeChapter.slottedMarkdown || activeChapter.markdown || '';
      const sourceChunks = aiService.splitTextIntoChunks(sourceText, chunkSize);

      const explicit = activeChapter.fallbackChunks || [];
      const implicit: number[] = [];
      sourceChunks.forEach((sChunk, i) => {
        const trimmed = sChunk.trim();
        if (trimmed.length > 20 && activeChapter.translatedMarkdown?.includes(trimmed)) {
          implicit.push(i);
        }
      });
      activeChapter.fallbackChunks = [...new Set([...explicit, ...implicit])].sort((a, b) => a - b);

      if (
        !activeChapter.translatedChunks ||
        activeChapter.translatedChunks.length !== sourceChunks.length
      ) {
        activeChapter.translatedChunks = new Array(sourceChunks.length).fill(null);
        activeChapter.chunkGlossaries = new Array(sourceChunks.length).fill('');
      }

      const effectiveSystemInstruction = buildEffectiveSystemInstruction(this.config);

      let failedIndices = [...(activeChapter.fallbackChunks || [])];
      if (this.config.enableProofreading && activeChapter.fallbackProofreadChunks) {
        activeChapter.fallbackProofreadChunks.forEach((idx) => {
          if (!failedIndices.includes(idx)) failedIndices.push(idx);
        });
      }
      failedIndices.sort((a, b) => a - b);

      if (
        failedIndices.length === 0 &&
        (activeChapter.translatedMarkdown || activeChapter.proofreadMarkdown)
      ) {
        this.emitLog(`Chapter "${activeChapter.title}" requested for full re-translation.`, 'info');
        failedIndices = sourceChunks.map((_, i) => i);
        activeChapter.chunkGlossaries = new Array(sourceChunks.length).fill('');
      }

      const freshEntries = await this.store.loadGlossaryEntries();
      const runningGlossary = glossaryEntriesToOutputStr(freshEntries);

      await this.translateChapter(index, {
        aiService,
        effectiveSystemInstruction,
        forceTranslateIndices: failedIndices,
        startGlossary: runningGlossary
      });

      const currentProgress = this.computeProgress(this.chapters, this.config.smartSkip);
      this.setProgress(currentProgress);
      return { skipped: false, paused: false, failed: false, progress: currentProgress };
    } catch (e) {
      if (e instanceof Error && e.message === 'PAUSE_SIGNAL') {
        this.emitLog('Process paused by user.', 'info');
        this.setStatus(AppStatus.PAUSED);
        await this.saveSessionState(AppStatus.PAUSED);
        return { skipped: false, paused: true, failed: false, progress: this.progress };
      }
      this.emitLog(`Retry failed: ${e instanceof Error ? e.message : 'Unknown error'}`, 'error');
      this.setStatus(AppStatus.ERROR);
      return { skipped: false, paused: false, failed: true, progress: this.progress };
    } finally {
      this.isProcessing = false;
      if (this.abortController === controller) {
        this.abortController = null;
      }
    }
  }

  async updateChapterParagraph(
    chapterIndex: number,
    paragraphIndex: number,
    newParagraphText: string
  ): Promise<boolean> {
    const ch = this.chapters[chapterIndex];
    if (!ch) return false;

    const targetField: 'proofreadMarkdown' | 'translatedMarkdown' = ch.proofreadMarkdown
      ? 'proofreadMarkdown'
      : 'translatedMarkdown';
    const currentMd = ch[targetField];
    if (!currentMd) return false;

    const paragraphs = splitParagraphs(currentMd);
    if (paragraphIndex < 0 || paragraphIndex >= paragraphs.length) return false;

    const oldPara = paragraphs[paragraphIndex];
    const trimmedNew = newParagraphText.trim();
    if (oldPara === trimmedNew) return false;

    if (trimmedNew === '') {
      paragraphs.splice(paragraphIndex, 1);
    } else {
      paragraphs[paragraphIndex] = trimmedNew;
    }
    const joined = paragraphs.join('\n\n');
    const updated: Chapter = {
      ...ch,
      [targetField]: joined
    };
    if (targetField === 'proofreadMarkdown' && ch.translatedMarkdown) {
      const trParas = splitParagraphs(ch.translatedMarkdown);
      if (paragraphIndex < trParas.length) {
        if (trimmedNew === '') {
          trParas.splice(paragraphIndex, 1);
        } else {
          trParas[paragraphIndex] = trimmedNew;
        }
        updated.translatedMarkdown = trParas.join('\n\n');
      }
    }

    const replaceInChunks = (chunks?: string[]) => {
      if (!chunks || chunks.length === 0) return chunks;
      let replaced = false;
      return chunks.map((chunk) => {
        if (replaced || !chunk) return chunk;
        const cParas = splitParagraphs(chunk);
        const matchIdx = cParas.indexOf(oldPara);
        if (matchIdx !== -1) {
          if (trimmedNew === '') {
            cParas.splice(matchIdx, 1);
          } else {
            cParas[matchIdx] = trimmedNew;
          }
          replaced = true;
          return cParas.join('\n\n');
        }
        return chunk;
      });
    };

    if (updated.translatedChunks) {
      updated.translatedChunks = replaceInChunks(updated.translatedChunks);
    }
    if (updated.proofreadChunks) {
      updated.proofreadChunks = replaceInChunks(updated.proofreadChunks);
    }

    const nextChapters = [...this.chapters];
    nextChapters[chapterIndex] = updated;
    this.chapters = nextChapters;
    await this.store.updateChapter(updated);
    this.emit({ type: 'chapters', chapters: [...this.chapters] });
    return true;
  }

  async cleanAllLeakedProtocolTags(): Promise<{ cleanedParagraphs: number; cleanedChapters: number }> {
    let cleanedParagraphs = 0;
    let cleanedChapters = 0;
    const nextChapters = [...this.chapters];

    for (let i = 0; i < nextChapters.length; i++) {
      const ch = nextChapters[i];
      if (isChapterNonTranslatable(ch, this.config.smartSkip)) continue;
      const trMd = getActiveTranslatedMarkdown(ch);
      if (!trMd.trim()) continue;

      const srcParas = splitParagraphs(getActiveSourceMarkdown(ch));
      const trParas = splitParagraphs(trMd);
      let chapterDirty = false;

      const cleanedParas = trParas.map((para, pIdx) => {
        const srcPara = pIdx < srcParas.length ? srcParas[pIdx] : '';
        const res = stripLeakedProtocolTags(para, srcPara);
        if (res.removedTags.length > 0 && res.cleanedText !== para) {
          cleanedParagraphs++;
          chapterDirty = true;
          return res.cleanedText;
        }
        return para;
      });

      if (chapterDirty) {
        cleanedChapters++;
        const joined = cleanedParas.filter((p) => p.length > 0).join('\n\n');
        const updated: Chapter = {
          ...ch,
          translatedMarkdown: ch.proofreadMarkdown ? ch.translatedMarkdown : joined,
          proofreadMarkdown: ch.proofreadMarkdown ? joined : ch.proofreadMarkdown
        };
        if (ch.proofreadMarkdown && ch.translatedMarkdown) {
          const baseParas = splitParagraphs(ch.translatedMarkdown);
          updated.translatedMarkdown = baseParas
            .map((p, pIdx) => stripLeakedProtocolTags(p, pIdx < srcParas.length ? srcParas[pIdx] : '').cleanedText)
            .filter((p) => p.length > 0)
            .join('\n\n');
        }
        if (ch.translatedChunks && ch.translatedChunks.length > 0) {
          updated.translatedChunks = ch.translatedChunks.map((chunk) =>
            chunk ? stripLeakedProtocolTags(chunk).cleanedText : chunk
          );
        }
        if (ch.proofreadChunks && ch.proofreadChunks.length > 0) {
          updated.proofreadChunks = ch.proofreadChunks.map((chunk) =>
            chunk ? stripLeakedProtocolTags(chunk).cleanedText : chunk
          );
        }
        nextChapters[i] = updated;
        await this.store.updateChapter(updated);
      }
    }

    if (cleanedChapters > 0) {
      this.chapters = nextChapters;
      this.emit({ type: 'chapters', chapters: [...this.chapters] });
      this.emitLog(
        `已自动清理 ${cleanedChapters} 个章节中的 ${cleanedParagraphs} 处残留协议标记。`,
        'success'
      );
    }

    return { cleanedParagraphs, cleanedChapters };
  }

  async retranslateChapterParagraph(
    chapterIndex: number,
    paragraphIndex: number,
    options?: { hintTerms?: string[] }
  ): Promise<{ success: boolean; translatedParagraph?: string; error?: string }> {
    const ch = this.chapters[chapterIndex];
    if (!ch) return { success: false, error: 'Chapter not found' };

    const trMd = getActiveTranslatedMarkdown(ch);
    const srcMd = getActiveSourceMarkdown(ch);
    const trParas = splitParagraphs(trMd);
    const srcParas = splitParagraphs(srcMd);

    if (paragraphIndex < 0 || paragraphIndex >= trParas.length) {
      return { success: false, error: 'Paragraph index out of range' };
    }

    const currentTranslated = trParas[paragraphIndex];
    const sourceParagraph = paragraphIndex < srcParas.length ? srcParas[paragraphIndex] : '';
    const prevTranslated = paragraphIndex > 0 ? trParas[paragraphIndex - 1] : undefined;
    const nextTranslated = paragraphIndex + 1 < trParas.length ? trParas[paragraphIndex + 1] : undefined;

    try {
      const aiService = this.createAiService(this.config, this.recordTokenUsage);
      const effectiveSystemInstruction = buildEffectiveSystemInstruction(this.config);
      const glossaryText = this.config.enableGlossary
        ? glossaryEntriesToOutputStr(this.savedGlossaryEntries)
        : '';

      if (!aiService.retranslateSingleParagraph) {
        return { success: false, error: '当前 AI 客户端不支持单段重译' };
      }

      const res = await aiService.retranslateSingleParagraph({
        sourceParagraph,
        currentTranslatedParagraph: currentTranslated,
        prevTranslatedParagraph: prevTranslated,
        nextTranslatedParagraph: nextTranslated,
        targetLanguage: 'Chinese (Simplified)',
        systemInstruction: effectiveSystemInstruction,
        glossaryText,
        hintTerms: options?.hintTerms
      });

      if (!res.translation) {
        return { success: false, error: '模型返回为空' };
      }

      await this.updateChapterParagraph(chapterIndex, paragraphIndex, res.translation);
      this.emitLog(
        `已重译「${ch.title}」第 ${paragraphIndex + 1} 段${formatUsageTag(res.usage)}`,
        'success'
      );
      return { success: true, translatedParagraph: res.translation };
    } catch (e: any) {
      const errMsg = e instanceof Error ? e.message : String(e);
      this.emitLog(`单段重译失败（「${ch.title}」第 ${paragraphIndex + 1} 段）：${errMsg}`, 'error');
      return { success: false, error: errMsg };
    }
  }

  async auditQuality(
    options?: QualityAuditOptions & {
      decisionService?: Pick<DecisionModelService, 'decide'> | null;
    }
  ): Promise<QualityAuditSummary> {
    const decisionService =
      options?.decisionService !== undefined
        ? options.decisionService
        : hasConfiguredDecisionModel(this.config.decisionModel)
          ? new DecisionModelService(this.config.decisionModel!)
          : null;

    return auditBookWithDecisionModel(this.chapters, decisionService, {
      targetLanguage: options?.targetLanguage ?? 'Chinese (Simplified)',
      smartSkip: options?.smartSkip ?? this.config.smartSkip,
      glossaryEntries: options?.glossaryEntries ?? this.savedGlossaryEntries,
      ignoredTerms: options?.ignoredTerms,
      ignoredIssueIds: options?.ignoredIssueIds
    });
  }

  async prepareEpubExportContext(options?: {
    chaptersList?: Chapter[];
    sessionConfig?: AppConfig;
    fileName?: string;
    fallbackZipProvider?: () => Promise<ArrayBuffer | null>;
    onMissingZip?: () => void;
  }): Promise<EpubExportContext> {
    return prepareEpubExportContext({
      chapters: options?.chaptersList ?? this.chapters,
      config: options?.sessionConfig ?? this.config,
      store: this.store,
      fileName: options?.fileName ?? this.fileName,
      opfPath: this.opfPath,
      opfDir: this.opfDir,
      cssFiles: this.cssFiles,
      fallbackZipProvider: options?.fallbackZipProvider,
      onMissingZip: options?.onMissingZip,
      onMetadataResolved: (meta) => {
        this.opfPath = meta.opfPath;
        this.opfDir = meta.opfDir;
        this.cssFiles = meta.cssFiles;
      }
    });
  }

  private emit(event: SessionEvent): void {
    this.onEvent?.(event);
  }

  private emitGlossaryState(): void {
    this.emit({
      type: 'glossary',
      entries: this.savedGlossaryEntries.map((e) => ({ ...e })),
      liveText: this.liveGlossary
    });
  }
}
