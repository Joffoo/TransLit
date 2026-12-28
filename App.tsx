import React, { useState, useRef, useEffect, useMemo } from 'react';
import JSZip from 'jszip';
import { zipSync } from 'fflate';
import {
  FileCheck,
  Loader2,
  Download,
  AlertTriangle,
  Save,
  Info,
  Plus,
  X,
  CheckCircle2,
  Pause,
  Sparkles,
  Tag,
  Search,
  ChevronDown,
  BookOpen,
  Terminal,
  ChevronUp,
  ChevronLeft,
  ChevronRight,
  FileText,
  Settings,
  PanelLeft,
  Filter,
  ArrowLeftRight,
  Table,
  Maximize2,
  Minimize2
} from 'lucide-react';
import ReactMarkdown from 'react-markdown';
import FileUpload from './components/FileUpload';
import SettingsPanel from './components/SettingsPanel';
import { QualityAuditPanel } from './components/QualityAuditPanel';
import {
  EpubFinishedPreview,
  MarkdownImage,
  LogoWatermark,
  formatMarkdownForPreview
} from './components/EpubFinishedPreview';
import logoUrl from './logo.svg';
import {
  EpubService,
  splitMarkdownIntoBlocks,
  alignMarkdownBlocks
} from './services/epubService';
import {
  DomMutationEngine,
  parseEpubCssProfiles,
  restoreHeadingPrefixesFromSource
} from './services/domMutationEngine';
import { AiService, splitTextIntoChunks } from './services/geminiService';
import {
  auditBookTranslationQuality,
  auditBookWithDecisionModel,
  QualityAuditIssue,
  QualityAuditSummary,
  stripLeakedProtocolTags
} from './services/translationQualityAudit';
import { PersistenceService } from './services/persistenceService';
import {
  loadApiProfileStore,
  getActiveProfile,
  hasValidApiProfileStore,
  loadDecisionModelConfig,
  saveDecisionModelConfig,
  hasConfiguredDecisionModel
} from './services/apiProfileService';
import { DecisionModelService } from './services/decisionModelService';
import { LanguageDetectionSource } from './services/languageDetectionService';
import { PageClassifier } from './services/pageClassifier';
import { StyleClassifier } from './services/styleClassifier';
import {
  BookTranslationSession,
  EMPTY_TOKEN_STATS,
  EXPORT_VARIANTS,
  SOURCE_LANG_ZH_MAP,
  buildCleanedGlossaryEntries,
  detectChapterFallbacks,
  resolvePendingTermKeyRename,
  resolveTranslationChunkLength
} from './services/bookTranslationSession';
import {
  AppStatus,
  AppConfig,
  Chapter,
  ProcessingLog,
  BilingualMode,
  BookStyleRoleMap,
  SessionState,
  TokenUsageStats
} from './types';
import {
  GlossaryEntry,
  parseGlossaryEntries,
  glossaryEntriesToOutputStr,
  parseGlossaryValue,
  mergeChunkGlossaries,
  normalizeGlossaryKey,
  isGlossaryEntryCore,
  orderGlossaryEntriesCoreFirst,
  hydrateGlossaryTiers
} from './utils/glossaryUtils';
import {
  isFootnoteSourceChapter,
  isNavDocumentChapter,
  isChapterEffectivelySkippable,
  isChapterEffectivelyReference,
  isChapterNonTranslatable
} from './utils/chapterUtils';

const formatTokenCount = (n: number): string => {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
};

const DEFAULT_CONFIG: AppConfig = {
  apiKey: '',
  baseUrl: '',
  modelName: '',
  reasoningEffort: 'default',
  sourceLanguage: 'English',
  additionalContext: '',
  enableProofreading: false,
  useRecommendedPrompts: true,
  smartSkip: true,
  enableGlossary: true
};

const App: React.FC = () => {
  const [status, setStatus] = useState<AppStatus>(AppStatus.IDLE);
  const [config, setConfig] = useState<AppConfig>(DEFAULT_CONFIG);
  const [detectedLanguageInfo, setDetectedLanguageInfo] = useState<{
    language: string;
    source: LanguageDetectionSource;
  } | null>(null);
  const [logs, setLogs] = useState<ProcessingLog[]>([]);
  const [progress, setProgress] = useState(0);
  const [currentFile, setCurrentFile] = useState<File | null>(null);
  const [downloadUrl, setDownloadUrl] = useState<string | null>(null);
  const [isDownloadDropdownOpen, setIsDownloadDropdownOpen] = useState<boolean>(false);
  const [isPackagingBilingual, setIsPackagingBilingual] = useState<boolean>(false);
  const downloadDropdownRef = useRef<HTMLDivElement>(null);
  const pendingExportRef = useRef<
    { kind: 'all' } | { kind: 'single'; mode: BilingualMode; wereadMode: boolean } | null
  >(null);
  const [restoredSession, setRestoredSession] = useState<boolean>(false);
  const [showConfirmReset, setShowConfirmReset] = useState<boolean>(false);
  const [viewMode, setViewMode] = useState<'preview' | 'chapters' | 'glossary' | 'audit'>('preview');
  const [isRailExpanded, setIsRailExpanded] = useState(false);
  useEffect(() => {
    setIsRailExpanded(false);
  }, [viewMode, currentFile]);
  const [ignoredAuditTerms, setIgnoredAuditTerms] = useState<string[]>([]);
  const [ignoredAuditIssueIds, setIgnoredAuditIssueIds] = useState<string[]>([]);
  const [restoredAuditIssueIds, setRestoredAuditIssueIds] = useState<string[]>([]);
  const [selectedChapterIndex, setSelectedChapterIndex] = useState<number>(0);
  const [previewDisplayMode, setPreviewDisplayMode] = useState<'translation' | 'bilingual' | 'source'>(
    'translation'
  );
  const [isRailOpen, setIsRailOpen] = useState<boolean>(true);
  const [isSettingsOpen, setIsSettingsOpen] = useState<boolean>(false);
  const [settingsInitialTab, setSettingsInitialTab] = useState<'api' | 'prefs'>('api');
  const [showGlossaryHelp, setShowGlossaryHelp] = useState<boolean>(false);
  const [isLogDrawerOpen, setIsLogDrawerOpen] = useState<boolean>(false);
  const [tokenStats, setTokenStats] = useState<TokenUsageStats>(EMPTY_TOKEN_STATS);
  const [liveGlossary, setLiveGlossary] = useState<string>('');
  const [glossaryEntries, setGlossaryEntries] = useState<GlossaryEntry[]>([]);
  const [glossarySearch, setGlossarySearch] = useState('');
  const [editingTermKey, setEditingTermKey] = useState<{ origKey: string; draft: string } | null>(null);
  const [isBulkEdit, setIsBulkEdit] = useState(false);
  const [previewChapter, setPreviewChapter] = useState<Chapter | null>(null);
  const [chapters, setChapters] = useState<Chapter[]>([]);
  const [bookCssTexts, setBookCssTexts] = useState<string[]>([]);
  const [bookStyleRoles, setBookStyleRoles] = useState<BookStyleRoleMap>({});
  const [isCleaningGlossary, setIsCleaningGlossary] = useState(false);
  const [isMissingZip, setIsMissingZip] = useState(false);
  const [activeChapterIndex, setActiveChapterIndex] = useState<number>(-1);
  const [exportNotification, setExportNotification] = useState<{
    type: 'success' | 'error' | 'process';
    message: string;
    downloadUrl?: string;
    fileName?: string;
  } | null>(null);
  const missingZipInputRef = useRef<HTMLInputElement>(null);
  const lastDownloadUrlRef = useRef<string | null>(null);
  const liveGlossaryRef = useRef<string>('');
  const lastSavedConfigJsonRef = useRef<string>(JSON.stringify(DEFAULT_CONFIG));
  const decisionModelInitDoneRef = useRef<boolean>(false);
  const [decisionAuditState, setDecisionAuditState] = useState<{
    key: string;
    summary: QualityAuditSummary;
  } | null>(null);

  const epubService = useRef(new EpubService());
  const persistenceService = useRef(new PersistenceService());
  const pageClassifierRef = useRef(new PageClassifier());
  const styleClassifierRef = useRef(new StyleClassifier());
  const isClassifyingStylesRef = useRef<boolean>(false);
  const logsEndRef = useRef<HTMLDivElement>(null);
  const sessionRef = useRef<BookTranslationSession | null>(null);

  const openSettings = (tab: 'api' | 'prefs' = 'api') => {
    setSettingsInitialTab(tab);
    setIsSettingsOpen(true);
  };

  const revokeDownloadUrl = () => {
    if (lastDownloadUrlRef.current) {
      URL.revokeObjectURL(lastDownloadUrlRef.current);
      lastDownloadUrlRef.current = null;
    }
    setDownloadUrl(null);
  };

  const getSession = (): BookTranslationSession => {
    if (!sessionRef.current) {
      sessionRef.current = new BookTranslationSession({
        store: persistenceService.current,
        config: DEFAULT_CONFIG,
        epubService: epubService.current,
        onEvent: (event) => {
          switch (event.type) {
            case 'status':
              setStatus(event.status);
              break;
            case 'progress':
              setProgress(event.progress);
              break;
            case 'chapters':
              setChapters(event.chapters);
              break;
            case 'glossary':
              setGlossaryEntries(event.entries);
              liveGlossaryRef.current = event.liveText;
              setLiveGlossary(event.liveText);
              break;
            case 'glossaryCleaning':
              setIsCleaningGlossary(event.isCleaning);
              break;
            case 'tokenStats':
              setTokenStats(event.tokenStats);
              break;
            case 'activeChapter':
              setActiveChapterIndex(event.chapterIndex);
              break;
            case 'chapterSelected':
              setSelectedChapterIndex(event.chapterIndex);
              break;
            case 'log':
              setLogs((prev) => [...prev, event.log]);
              break;
            case 'downloadInvalidated':
              revokeDownloadUrl();
              break;
          }
        }
      });
    }
    return sessionRef.current;
  };

  const updateBookStyleRoles = (roles: BookStyleRoleMap) => {
    getSession().setBookMetadata({ bookStyleRoles: roles });
    setBookStyleRoles(roles);
  };

  const updateProgress = (val: number) => {
    getSession().setProgress(val);
  };

  const updateLiveGlossary = (val: string) => {
    liveGlossaryRef.current = val;
    setLiveGlossary(val);
  };

  const addLog = (message: string, type: ProcessingLog['type'] = 'info') => {
    getSession().emitLog(message, type);
  };

  useEffect(() => {
    getSession().setConfig(config);
  }, [config]);

  useEffect(() => {
    return () => {
      sessionRef.current?.requestPause();
      if (lastDownloadUrlRef.current) {
        URL.revokeObjectURL(lastDownloadUrlRef.current);
        lastDownloadUrlRef.current = null;
      }
    };
  }, []);

  const isWorking = [AppStatus.PARSING, AppStatus.TRANSLATING, AppStatus.PACKAGING].includes(status);

  useEffect(() => {
    const init = async () => {
      const bookSession = getSession();
      try {
        await persistenceService.current.init();

        const localDecisionModelConfig = loadDecisionModelConfig();
        const profileStore = loadApiProfileStore();
        const activeProfile = getActiveProfile(profileStore);
        const hasSavedProfilesStore = hasValidApiProfileStore();
        const localApiConfig: Partial<AppConfig> = activeProfile
          ? {
              baseUrl: activeProfile.baseUrl,
              apiKey: activeProfile.apiKey,
              modelName: activeProfile.modelName,
              reasoningEffort: activeProfile.reasoningEffort ?? 'default'
            }
          : hasSavedProfilesStore
            ? {
                baseUrl: '',
                apiKey: '',
                modelName: '',
                reasoningEffort: 'default'
              }
            : {};

        const session = await persistenceService.current.loadSession();

        if (session && session.fileName) {
          const savedChapters = await persistenceService.current.loadChapters();
          const savedLogs = await persistenceService.current.loadLogs();

          if (savedChapters.length > 0) {
            let anyRefreshed = false;
            const restoredCssProfiles =
              session.cssContents && session.cssContents.length > 0
                ? parseEpubCssProfiles(session.cssContents)
                : undefined;
            for (const ch of savedChapters) {
              if (
                epubService.current.refreshChapterPayloadIfNeeded(
                  ch,
                  restoredCssProfiles,
                  session.bookStyleRoles
                )
              ) {
                anyRefreshed = true;
                persistenceService.current.updateChapter(ch).catch(() => {});
              }
            }
            if (anyRefreshed) {
              addLog('已自动净化历史缓存中残留的 Markdown 格式标记与图片标签。', 'info');
            }

            const sortedChapters = savedChapters.sort((a, b) => a.index - b.index);
            await bookSession.hydrateBook({
              fileName: session.fileName,
              chapters: sortedChapters,
              coverPath: session.coverPath,
              opfPath: session.opfPath,
              opfDir: session.opfDir,
              cssFiles: session.cssFiles,
              cssContents: session.cssContents || [],
              bookStyleRoles: session.bookStyleRoles || {},
              bookStyleRolesAiDone: Boolean(session.bookStyleRolesAiDone)
            });

            if (session.cssContents && session.cssContents.length > 0) {
              setBookCssTexts(session.cssContents);
            } else {
              persistenceService.current
                .loadOriginalZip()
                .then(async (zipBuf) => {
                  if (!zipBuf) return;
                  try {
                    const zip = await new JSZip().loadAsync(zipBuf);
                    const cssPaths =
                      session.cssFiles && session.cssFiles.length > 0
                        ? session.cssFiles
                        : Object.keys(zip.files).filter((p) => /\.css$/i.test(p));
                    const loadedCss: string[] = [];
                    for (const p of cssPaths) {
                      const f = zip.file(p);
                      if (f) loadedCss.push(await f.async('string'));
                    }
                    if (loadedCss.length > 0) {
                      bookSession.setBookMetadata({ cssContents: loadedCss });
                      setBookCssTexts(loadedCss);
                      if (Object.keys(bookSession.getBookMetadata().bookStyleRoles).length === 0) {
                        runBookStyleClassification(
                          bookSession.getChapters(),
                          loadedCss,
                          { ...session.config, ...localApiConfig },
                          { allowAi: false, sessionSnapshot: session }
                        ).catch(() => {});
                      }
                    }
                  } catch {}
                })
                .catch(() => {});
            }

            await bookSession.loadGlossaryFromStore({ recoverLegacyOrder: true });

            const mergedRestoredConfig = {
              ...session.config,
              ...localApiConfig,
              decisionModel: localDecisionModelConfig
            };
            lastSavedConfigJsonRef.current = JSON.stringify(mergedRestoredConfig);
            bookSession.setConfig(mergedRestoredConfig);
            setConfig(mergedRestoredConfig);
            decisionModelInitDoneRef.current = true;

            if (session.bookStyleRoles && Object.keys(session.bookStyleRoles).length > 0) {
              updateBookStyleRoles(session.bookStyleRoles);
            } else {
              const cssForCensus =
                session.cssContents && session.cssContents.length > 0
                  ? session.cssContents
                  : bookSession.getBookMetadata().cssContents;
              runBookStyleClassification(
                bookSession.getChapters(),
                cssForCensus,
                mergedRestoredConfig,
                { allowAi: false, sessionSnapshot: session }
              ).catch(() => {});
            }

            bookSession.setLastLogTimestamp(
              savedLogs.reduce((max, l) => Math.max(max, l.timestamp || 0), 0)
            );
            setLogs(savedLogs);
            bookSession.setProgress(session.progress);
            bookSession.setTokenStats(session.tokenStats || EMPTY_TOKEN_STATS);

            if (session.status === AppStatus.COMPLETED) {
              bookSession.setStatus(AppStatus.COMPLETED);
              addLog('已恢复上次已完成的翻译会话。点击「导出电子书」可重新生成电子书。', 'info');
            } else if (session.status !== AppStatus.IDLE) {
              bookSession.setStatus(AppStatus.ERROR);
              addLog('已恢复中断的翻译会话。点击「继续翻译」即可继续。', 'info');
            }

            setRestoredSession(true);
            const dummyFile = { name: session.fileName } as File;
            setCurrentFile(dummyFile);
          }
        } else {
          setConfig((prev) => {
            const merged = {
              ...prev,
              ...localApiConfig,
              decisionModel: localDecisionModelConfig
            };
            lastSavedConfigJsonRef.current = JSON.stringify(merged);
            bookSession.setConfig(merged);
            return merged;
          });
          decisionModelInitDoneRef.current = true;
        }
      } catch (e) {
        console.error('Failed to initialize persistence:', e);
        addLog('自动持久化缓存初始化失败。', 'error');
        decisionModelInitDoneRef.current = true;
      }
    };
    init();
  }, []);

  useEffect(() => {
    if (!decisionModelInitDoneRef.current || !config.decisionModel) return;
    saveDecisionModelConfig(config.decisionModel);
  }, [config.decisionModel]);

  useEffect(() => {
    if (
      getSession().getChapters().length === 0 ||
      !currentFile ||
      status === AppStatus.PARSING ||
      status === AppStatus.TRANSLATING ||
      status === AppStatus.PACKAGING
    ) {
      return;
    }
    const serialized = JSON.stringify(config);
    if (serialized === lastSavedConfigJsonRef.current) return;
    const timer = setTimeout(() => {
      lastSavedConfigJsonRef.current = serialized;
      saveSessionState(status).catch(() => {});
    }, 400);
    return () => clearTimeout(timer);
  }, [config, status, currentFile]);

  useEffect(() => {
    if (chapters.length === 0 || status === AppStatus.PARSING || status === AppStatus.TRANSLATING) {
      return;
    }
    updateProgress(getSession().computeProgress(chapters, config.smartSkip));
  }, [config.smartSkip]);

  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      if (downloadDropdownRef.current && !downloadDropdownRef.current.contains(event.target as Node)) {
        setIsDownloadDropdownOpen(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  useEffect(() => {
    if (exportNotification?.type === 'success') {
      const timer = setTimeout(() => {
        setExportNotification(null);
      }, 30000);
      return () => clearTimeout(timer);
    }
  }, [exportNotification]);

  const optimizeGlossary = async () => {
    const bookSession = getSession();
    bookSession.setConfig(config);
    if (bookSession.isGlossaryCleaning()) return;

    const pendingResolved = resolvePendingTermKeyRename(glossaryEntries, editingTermKey);
    if (pendingResolved.conflictKey) {
      addLog(`术语「${pendingResolved.conflictKey}」已存在，已取消覆盖。`, 'error');
    }
    const uiEntries = isBulkEdit
      ? hydrateGlossaryTiers(parseGlossaryEntries(liveGlossaryRef.current), glossaryEntries)
      : buildCleanedGlossaryEntries(pendingResolved.entries);
    const hasUnsavedUiEdits =
      glossaryEntriesToOutputStr(uiEntries) !==
      glossaryEntriesToOutputStr(bookSession.getSavedGlossaryEntries());

    if (hasUnsavedUiEdits) {
      setEditingTermKey(null);
      await bookSession.optimizeGlossary({ overrideEntries: uiEntries });
    } else {
      await bookSession.optimizeGlossary();
    }
  };

  useEffect(() => {
    if (isLogDrawerOpen && logsEndRef.current) {
      logsEndRef.current.scrollIntoView({ behavior: 'smooth' });
    }
  }, [logs, isLogDrawerOpen]);

  const runBookStyleClassification = async (
    chaptersList: Chapter[],
    cssTexts: string[],
    activeCfg: AppConfig,
    options?: { allowAi?: boolean; sessionSnapshot?: SessionState }
  ): Promise<BookStyleRoleMap> => {
    const bookSession = getSession();
    const meta = bookSession.getBookMetadata();
    const bodyChaptersHtml = chaptersList
      .filter((c) => !c.isFootnoteSource && Boolean(c.content))
      .map((c) => c.content);
    if (bodyChaptersHtml.length === 0) {
      return meta.bookStyleRoles;
    }

    const { candidates, roles: localRoles } = styleClassifierRef.current.classifyLocal(
      bodyChaptersHtml,
      cssTexts
    );
    if (
      !meta.bookStyleRolesAiDone &&
      Object.keys(meta.bookStyleRoles).length === 0 &&
      Object.keys(localRoles).length > 0
    ) {
      updateBookStyleRoles(localRoles);
    }

    if (
      !options?.allowAi ||
      bookSession.getBookMetadata().bookStyleRolesAiDone ||
      !activeCfg.apiKey ||
      !activeCfg.baseUrl ||
      candidates.length === 0 ||
      isClassifyingStylesRef.current
    ) {
      return bookSession.getBookMetadata().bookStyleRoles;
    }

    isClassifyingStylesRef.current = true;
    try {
      const aiStyleService = new AiService(activeCfg, bookSession.recordTokenUsage);
      let aiSucceeded = false;
      const { roles: mergedRoles } = await styleClassifierRef.current.classifyBookStylesAi(
        bodyChaptersHtml,
        cssTexts,
        (cands) =>
          aiStyleService.classifyBookStyles(cands).then((res) => {
            aiSucceeded = true;
            return res;
          })
      );

      if (aiSucceeded) {
        bookSession.setBookMetadata({ bookStyleRolesAiDone: true });
      }

      if (Object.keys(mergedRoles).length > 0) {
        updateBookStyleRoles(mergedRoles);

        const cssProfiles = bookSession.getCachedCssProfiles(cssTexts);
        const domEngine = new DomMutationEngine();
        let updatedAnyChapter = false;
        const nextChapters = bookSession.getChapters().map((ch) => {
          if (ch.translatedMarkdown || ch.proofreadMarkdown || ch.isFootnoteSource || !ch.content) {
            return ch;
          }
          const extracted = domEngine.extractTranslatablePayload(
            ch.content,
            ch.internalizedFootnotes,
            cssProfiles,
            mergedRoles
          );
          if (extracted.payloadText && extracted.payloadText !== ch.markdown) {
            updatedAnyChapter = true;
            const refreshed = {
              ...ch,
              markdown: extracted.payloadText,
              slottedMarkdown: extracted.payloadText
            };
            persistenceService.current.updateChapter(refreshed).catch(() => {});
            return refreshed;
          }
          return ch;
        });

        if (updatedAnyChapter) {
          bookSession.setChapters(nextChapters);
        }

        const latestSession = await persistenceService.current.loadSession();
        const baseSession = latestSession || options?.sessionSnapshot;
        if (baseSession && baseSession.fileName) {
          await persistenceService.current.saveSession({
            ...baseSession,
            cssContents: cssTexts.length > 0 ? cssTexts : baseSession.cssContents,
            bookStyleRoles: mergedRoles,
            bookStyleRolesAiDone: bookSession.getBookMetadata().bookStyleRolesAiDone,
            tokenStats: bookSession.getTokenStats(),
            lastUpdated: Date.now()
          });
        }

        addLog(
          `[StyleClassifier] 全书样式语义识别完成（${Object.keys(mergedRoles).length} 个样式类），已应用于赫蹏精排。`,
          'info'
        );
        return mergedRoles;
      }
    } catch {
    } finally {
      isClassifyingStylesRef.current = false;
    }

    return bookSession.getBookMetadata().bookStyleRoles;
  };

  const handleFileSelect = async (file: File) => {
    const bookSession = getSession();
    try {
      await bookSession.reset({ clearStore: true });
    } catch (e) {
      console.error('Failed to clear background session:', e);
      await bookSession.reset({ clearStore: false });
    }

    setCurrentFile(file);
    revokeDownloadUrl();
    setLogs([]);
    setPreviewChapter(null);
    setIsMissingZip(false);
    setExportNotification(null);
    setBookCssTexts([]);
    setBookStyleRoles({});
    setIgnoredAuditTerms([]);
    setIgnoredAuditIssueIds([]);
    setRestoredAuditIssueIds([]);
    isClassifyingStylesRef.current = false;
    setRestoredSession(false);
    addLog(`Selected file: ${file.name}`, 'info');

    try {
      bookSession.setStatus(AppStatus.PARSING);
      addLog('Parsing EPUB and converting XHTML to Markdown...', 'process');
      const {
        chapters: extractedChapters,
        images,
        coverPath,
        opfPath,
        opfDir,
        cssFiles,
        cssContents,
        detectedLanguage,
        detectedLanguageSource
      } = await epubService.current.parseEpub(file);

      setBookCssTexts(cssContents || []);

      const nextConfig: AppConfig = {
        ...config,
        sourceLanguage: detectedLanguage || config.sourceLanguage
      };
      bookSession.setConfig(nextConfig);
      setConfig(nextConfig);
      setDetectedLanguageInfo({
        language: detectedLanguage,
        source: detectedLanguageSource
      });

      const originalZip = await file.arrayBuffer().catch((zipError) => {
        console.error('Failed to save original ZIP:', zipError);
        return undefined;
      });
      await bookSession.hydrateBook({
        fileName: file.name,
        chapters: extractedChapters,
        coverPath,
        opfPath,
        opfDir,
        cssFiles,
        cssContents: cssContents || [],
        originalZip,
        images,
        persist: true
      });

      const initialSession: SessionState = {
        status: AppStatus.IDLE,
        config: nextConfig,
        progress: 0,
        fileName: file.name,
        coverPath,
        lastUpdated: Date.now(),
        opfPath,
        opfDir,
        cssFiles,
        cssContents: cssContents || []
      };
      lastSavedConfigJsonRef.current = JSON.stringify(nextConfig);
      await persistenceService.current.saveSession(initialSession);

      const totalInternalizedNotes = extractedChapters.reduce(
        (sum, c) => sum + Object.keys(c.internalizedFootnotes || {}).length,
        0
      );
      const fnSourceCount = extractedChapters.filter((c) => c.isFootnoteSource).length;
      addLog(
        `Extracted ${extractedChapters.length} chapters and ${Object.keys(images).length} images.`,
        'success'
      );
      addLog(`Detected source language: ${detectedLanguage} (via ${detectedLanguageSource}).`, 'info');
      if (totalInternalizedNotes > 0) {
        addLog(
          `Internalized ${totalInternalizedNotes} cross-file/same-page footnotes (${fnSourceCount} source file(s) protected with 0-Offset).`,
          'info'
        );
      }
      if (coverPath) {
        addLog('Cover image detected.', 'info');
      }

      const runLightweightPageClassification = () => {
        if (
          nextConfig.apiKey &&
          nextConfig.baseUrl &&
          extractedChapters.some((c) => c.classification?.category === 'ambiguous')
        ) {
          const aiClassifier = new AiService(nextConfig, bookSession.recordTokenUsage);
          pageClassifierRef.current
            .classifyAmbiguousPagesAi(
              extractedChapters,
              (payload) => aiClassifier.classifyPageSnippet(payload),
              (updatedCh, idx) => {
                const current = bookSession.getChapters()[idx];
                if (
                  !current ||
                  current.classification?.stage === 'user_override' ||
                  current.isSystemProtected
                ) {
                  return;
                }
                bookSession.updateChapterAt(idx, updatedCh, true);
              }
            )
            .catch(() => {});
        }
      };

      if (nextConfig.smartSkip && hasConfiguredDecisionModel(nextConfig.decisionModel)) {
        const decisionService = new DecisionModelService(nextConfig.decisionModel!);
        pageClassifierRef.current
          .classifyChaptersWithDecisionModel(
            extractedChapters,
            decisionService,
            (updatedCh, idx) => {
              const current = bookSession.getChapters()[idx];
              if (
                !current ||
                current.classification?.stage === 'user_override' ||
                current.isSystemProtected
              ) {
                return;
              }
              bookSession.updateChapterAt(idx, updatedCh, true);
            }
          )
          .then(() => {
            addLog('已完成 Decision Model 全书页面智能分类。', 'info');
          })
          .catch(() => {
            runLightweightPageClassification();
          });
      } else {
        runLightweightPageClassification();
      }

      runBookStyleClassification(extractedChapters, cssContents || [], nextConfig, {
        allowAi: false,
        sessionSnapshot: initialSession
      }).catch(() => {});

      setSelectedChapterIndex(0);
      setViewMode('preview');
      bookSession.setStatus(AppStatus.IDLE);
    } catch (parseError) {
      console.error('Auto-parse failed:', parseError);
      addLog(
        `Failed to parse EPUB: ${parseError instanceof Error ? parseError.message : 'Unknown error'}`,
        'error'
      );
      bookSession.setStatus(AppStatus.ERROR);
    }
  };

  const handleReset = async () => {
    const bookSession = getSession();
    addLog('Clearing all cache and state...', 'info');
    try {
      await bookSession.reset({ clearStore: true });
      addLog('Database cleared successfully.', 'success');
    } catch (e) {
      console.error('Failed to clear session from DB:', e);
      await bookSession.reset({ clearStore: false });
      addLog('Failed to clear database cache. Some data may persist.', 'error');
    }
    revokeDownloadUrl();
    setLogs([]);
    setEditingTermKey(null);
    setSelectedChapterIndex(0);
    setPreviewChapter(null);
    setIsMissingZip(false);
    setExportNotification(null);
    setBookCssTexts([]);
    setBookStyleRoles({});
    isClassifyingStylesRef.current = false;
    setCurrentFile(null);
    setDetectedLanguageInfo(null);
    setRestoredSession(false);
    setShowConfirmReset(false);
    setIgnoredAuditTerms([]);
    setIgnoredAuditIssueIds([]);
    setRestoredAuditIssueIds([]);
    lastSavedConfigJsonRef.current = JSON.stringify(config);
    addLog('Workflow reset.', 'info');
  };

  const hasTranslatedContent = useMemo(
    () => chapters.some((ch) => Boolean(ch.proofreadMarkdown || ch.translatedMarkdown)),
    [chapters]
  );

  const localQualityAuditSummary = useMemo(
    () =>
      auditBookTranslationQuality(chapters, {
        targetLanguage: 'Chinese (Simplified)',
        smartSkip: config.smartSkip,
        glossaryEntries,
        ignoredTerms: ignoredAuditTerms,
        ignoredIssueIds: ignoredAuditIssueIds
      }),
    [chapters, config.smartSkip, glossaryEntries, ignoredAuditTerms, ignoredAuditIssueIds]
  );

  const decisionAuditKey = useMemo(() => {
    if (!hasTranslatedContent || !hasConfiguredDecisionModel(config.decisionModel)) {
      return '';
    }
    const chapterSig = chapters
      .map(
        (ch) =>
          `${ch.index}:${Boolean(ch.isSkippable)}:${Boolean(ch.isReference)}:${
            (ch.proofreadMarkdown || ch.translatedMarkdown || '').length
          }`
      )
      .join('|');
    return JSON.stringify({
      chapterSig,
      smartSkip: config.smartSkip,
      glossaryLen: glossaryEntries.length,
      ignoredTerms: ignoredAuditTerms,
      ignoredIssueIds: ignoredAuditIssueIds,
      dm: config.decisionModel
    });
  }, [
    hasTranslatedContent,
    chapters,
    config.smartSkip,
    config.decisionModel,
    glossaryEntries.length,
    ignoredAuditTerms,
    ignoredAuditIssueIds
  ]);

  useEffect(() => {
    if (!decisionAuditKey || !hasConfiguredDecisionModel(config.decisionModel)) {
      setDecisionAuditState(null);
      return;
    }
    let cancelled = false;
    const controller = new AbortController();
    const decisionService = new DecisionModelService(config.decisionModel!, {
      abortSignal: controller.signal
    });
    auditBookWithDecisionModel(chapters, decisionService, {
      targetLanguage: 'Chinese (Simplified)',
      smartSkip: config.smartSkip,
      glossaryEntries,
      ignoredTerms: ignoredAuditTerms,
      ignoredIssueIds: ignoredAuditIssueIds
    })
      .then((summary) => {
        if (!cancelled) {
          setDecisionAuditState({ key: decisionAuditKey, summary });
        }
      })
      .catch(() => {
        if (!cancelled) {
          setDecisionAuditState(null);
        }
      });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [decisionAuditKey]);

  const qualityAuditSummary = useMemo(() => {
    const base =
      decisionAuditState && decisionAuditState.key === decisionAuditKey
        ? decisionAuditState.summary
        : localQualityAuditSummary;
    if (
      !base.clearedIssues ||
      base.clearedIssues.length === 0 ||
      restoredAuditIssueIds.length === 0
    ) {
      return base;
    }
    const restoredSet = new Set(restoredAuditIssueIds);
    const ignoredSet = new Set(ignoredAuditIssueIds);
    const movedIssues: QualityAuditIssue[] = [];
    const remainingCleared: QualityAuditIssue[] = [];
    for (const item of base.clearedIssues) {
      if (restoredSet.has(item.id) && !ignoredSet.has(item.id)) {
        movedIssues.push({
          ...item,
          decisionReason: '已人工撤销放行'
        });
      } else {
        remainingCleared.push(item);
      }
    }
    if (movedIssues.length === 0) return base;

    const mergedIssues = [...base.issues, ...movedIssues].sort(
      (a, b) => a.chapterIndex - b.chapterIndex || a.paragraphIndex - b.paragraphIndex
    );
    let protocolLeakCount = 0;
    let mixedInlineCount = 0;
    let untranslatedCount = 0;
    let corruptedCharCount = 0;
    let autoCleanableCount = 0;
    for (const issue of mergedIssues) {
      if (issue.kind === 'protocol_tag_leak') protocolLeakCount++;
      else if (issue.kind === 'mixed_inline_word') mixedInlineCount++;
      else if (issue.kind === 'untranslated_segment') untranslatedCount++;
      else if (issue.kind === 'corrupted_char') corruptedCharCount++;
      if (issue.autoCleanable) autoCleanableCount++;
    }
    return {
      ...base,
      totalIssues: mergedIssues.length,
      protocolLeakCount,
      mixedInlineCount,
      untranslatedCount,
      corruptedCharCount,
      autoCleanableCount,
      issues: mergedIssues,
      clearedIssues: remainingCleared
    };
  }, [decisionAuditState, decisionAuditKey, localQualityAuditSummary, restoredAuditIssueIds, ignoredAuditIssueIds]);

  const invalidateStaleExport = () => {
    revokeDownloadUrl();
    setExportNotification(null);
  };

  const handleCleanAllProtocolTags = async () => {
    const bookSession = getSession();
    bookSession.setConfig(config);
    const res = await bookSession.cleanAllLeakedProtocolTags();
    if (res.cleanedParagraphs > 0) {
      invalidateStaleExport();
    }
  };

  const handleCleanSingleProtocolTag = async (issue: QualityAuditIssue) => {
    const bookSession = getSession();
    bookSession.setConfig(config);
    const cleaned = stripLeakedProtocolTags(issue.translatedParagraph, issue.sourceParagraph).cleanedText;
    const changed = await bookSession.updateChapterParagraph(
      issue.chapterIndex,
      issue.paragraphIndex,
      cleaned
    );
    if (changed) {
      addLog(`已清理「${issue.chapterTitle}」第 ${issue.paragraphIndex + 1} 段的残留协议标记。`, 'success');
      invalidateStaleExport();
    }
  };

  const handleRetranslateAuditIssue = async (issue: QualityAuditIssue) => {
    const bookSession = getSession();
    bookSession.setConfig(config);
    const res = await bookSession.retranslateChapterParagraph(issue.chapterIndex, issue.paragraphIndex, {
      hintTerms: issue.kind === 'mixed_inline_word' ? issue.matchedTerms : undefined
    });
    if (res.success) {
      invalidateStaleExport();
    }
  };

  const handleRetranslateAllAuditIssues = async (issues: QualityAuditIssue[]) => {
    const bookSession = getSession();
    bookSession.setConfig(config);
    let fixedCount = 0;
    const visited = new Set<string>();
    for (const issue of issues) {
      const key = `${issue.chapterIndex}:${issue.paragraphIndex}`;
      if (visited.has(key)) continue;
      visited.add(key);
      const res = await bookSession.retranslateChapterParagraph(issue.chapterIndex, issue.paragraphIndex, {
        hintTerms: issue.kind === 'mixed_inline_word' ? issue.matchedTerms : undefined
      });
      if (res.success) fixedCount++;
    }
    if (fixedCount > 0) {
      addLog(`批量单段重译完成，共更新 ${fixedCount} 个段落。`, 'success');
      invalidateStaleExport();
    }
  };

  const handleSaveAuditManualEdit = async (issue: QualityAuditIssue, nextText: string) => {
    const bookSession = getSession();
    bookSession.setConfig(config);
    const changed = await bookSession.updateChapterParagraph(
      issue.chapterIndex,
      issue.paragraphIndex,
      nextText
    );
    if (changed) {
      addLog(`已保存「${issue.chapterTitle}」第 ${issue.paragraphIndex + 1} 段的手动修改。`, 'success');
      invalidateStaleExport();
    }
  };

  const handleRetryChapter = async (index: number) => {
    const bookSession = getSession();
    bookSession.setConfig(config);
    const prevStatus = status;

    const res = await bookSession.retryChapter(index, {
      prevStatus,
      beforeTranslate: async () => {
        if (!bookSession.getBookMetadata().bookStyleRolesAiDone) {
          if (config.apiKey && config.baseUrl) {
            addLog('正在使用大模型识别全书 CSS 排版语义（1-Shot）...', 'process');
          }
          await runBookStyleClassification(
            bookSession.getChapters(),
            bookSession.getBookMetadata().cssContents,
            config,
            { allowAi: true }
          ).catch(() => {});
        }
      }
    });

    if (res.skipped || res.paused || res.failed) {
      return;
    }

    if ((prevStatus === AppStatus.COMPLETED || Math.floor(res.progress) >= 100) && currentFile) {
      await rebuildEpub(bookSession.getChapters(), config, currentFile.name);
    } else {
      bookSession.setStatus(prevStatus !== AppStatus.COMPLETED ? AppStatus.IDLE : prevStatus);
    }
  };

  const saveSessionState = async (currentStatus: AppStatus, progressOverride?: number) => {
    if (!currentFile) return;
    const bookSession = getSession();
    bookSession.setConfig(config);
    bookSession.setBookMetadata({ fileName: currentFile.name });
    lastSavedConfigJsonRef.current = JSON.stringify(config);
    await bookSession.saveSessionState(currentStatus, progressOverride);
  };

  const handleUpdateGlossary = async (newText: string) => {
    const bookSession = getSession();
    bookSession.setConfig(config);
    await bookSession.saveGlossaryFromText(newText);
  };

  const commitTermKeyRename = (oldKey: string, rawNewKey: string) => {
    setEditingTermKey(null);
    const { entries: nextEntries, conflictKey } = resolvePendingTermKeyRename(glossaryEntries, {
      origKey: oldKey,
      draft: rawNewKey
    });
    if (conflictKey) {
      addLog(`术语「${conflictKey}」已存在，已取消覆盖。`, 'error');
      return;
    }
    if (nextEntries === glossaryEntries) return;
    setGlossaryEntries(nextEntries);
    updateLiveGlossary(glossaryEntriesToOutputStr(nextEntries));
  };

  const handleToggleBulkEdit = () => {
    if (isBulkEdit) {
      const parsed = orderGlossaryEntriesCoreFirst(
        hydrateGlossaryTiers(parseGlossaryEntries(liveGlossaryRef.current), glossaryEntries)
      );
      setEditingTermKey(null);
      setGlossaryEntries(parsed);
      updateLiveGlossary(glossaryEntriesToOutputStr(parsed));
      setIsBulkEdit(false);
    } else {
      const { entries: resolved, conflictKey } = resolvePendingTermKeyRename(
        glossaryEntries,
        editingTermKey
      );
      if (conflictKey) {
        addLog(`术语「${conflictKey}」已存在，已取消覆盖。`, 'error');
      }
      const ordered = orderGlossaryEntriesCoreFirst(resolved);
      setEditingTermKey(null);
      setGlossaryEntries(ordered);
      updateLiveGlossary(glossaryEntriesToOutputStr(ordered));
      setIsBulkEdit(true);
    }
  };

  const handleDeleteTerm = (key: string) => {
    if (editingTermKey?.origKey === key) {
      setEditingTermKey(null);
    }
    const nextEntries = glossaryEntries.filter((e) => e.key !== key);
    setGlossaryEntries(nextEntries);
    updateLiveGlossary(glossaryEntriesToOutputStr(nextEntries));
  };

  const handleAddTerm = () => {
    const existingKeys = new Set(glossaryEntries.map((e) => e.key));
    let index = glossaryEntries.length + 1;
    let newKey = `新词条_${index}`;
    while (existingKeys.has(newKey)) {
      index++;
      newKey = `新词条_${index}`;
    }
    const nextEntries = orderGlossaryEntriesCoreFirst([
      ...glossaryEntries,
      { key: newKey, value: '', tier: 'core' }
    ]);
    setGlossaryEntries(nextEntries);
    updateLiveGlossary(glossaryEntriesToOutputStr(nextEntries));
  };

  const handleUpdateTermTarget = (key: string, newTarget: string) => {
    const nextEntries = glossaryEntries.map((e) => (e.key === key ? { ...e, value: newTarget } : e));
    setGlossaryEntries(nextEntries);
    updateLiveGlossary(glossaryEntriesToOutputStr(nextEntries));
  };

  const handleSaveGlossaryMap = async () => {
    const { entries: resolved, conflictKey } = resolvePendingTermKeyRename(
      glossaryEntries,
      editingTermKey
    );
    if (conflictKey) {
      addLog(`术语「${conflictKey}」已存在，已取消覆盖。`, 'error');
    }
    setEditingTermKey(null);
    const cleanEntries = buildCleanedGlossaryEntries(resolved);
    const bookSession = getSession();
    bookSession.setConfig(config);
    await bookSession.saveGlossaryEntries(cleanEntries);
  };

  const handleManualSyncGlossary = async () => {
    let cleanEntries: GlossaryEntry[];
    if (isBulkEdit) {
      cleanEntries = hydrateGlossaryTiers(
        parseGlossaryEntries(liveGlossaryRef.current),
        glossaryEntries
      );
    } else {
      const { entries: resolved, conflictKey } = resolvePendingTermKeyRename(
        glossaryEntries,
        editingTermKey
      );
      if (conflictKey) {
        addLog(`术语「${conflictKey}」已存在，已取消覆盖。`, 'error');
      }
      setEditingTermKey(null);
      cleanEntries = buildCleanedGlossaryEntries(resolved);
    }
    const bookSession = getSession();
    bookSession.setConfig(config);
    await bookSession.manualSyncGlossary(cleanEntries);
  };

  const toggleChapterSkip = async (index: number) => {
    const bookSession = getSession();
    bookSession.setConfig(config);
    await bookSession.toggleChapterSkip(index);
  };

  const toggleChapterReference = async (index: number) => {
    const bookSession = getSession();
    bookSession.setConfig(config);
    await bookSession.toggleChapterReference(index);
  };

  const setChapterDisposition = async (
    index: number,
    disposition: 'translate' | 'reference' | 'skip'
  ) => {
    const bookSession = getSession();
    bookSession.setConfig(config);
    await bookSession.setChapterDisposition(index, disposition);
  };

  const handlePause = () => {
    getSession().requestPause();
  };

  const triggerFileDownload = (blob: Blob, downloadFileName: string) => {
    try {
      revokeDownloadUrl();
      const url = URL.createObjectURL(blob);
      lastDownloadUrlRef.current = url;
      setDownloadUrl(url);

      const a = document.createElement('a');
      a.style.display = 'none';
      a.href = url;
      a.setAttribute('download', downloadFileName);
      document.body.appendChild(a);
      a.click();

      setTimeout(() => {
        try {
          if (document.body.contains(a)) {
            document.body.removeChild(a);
          }
        } catch {}
      }, 10000);
      return { success: true, url };
    } catch (err) {
      console.error('Failed to trigger file download via anchor:', err);
      return { success: false, url: '' };
    }
  };

  const handleMissingZipFileSelect = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const bookSession = getSession();
    if (bookSession.getChapters().length === 0) {
      await handleFileSelect(file);
      return;
    }
    try {
      addLog('正在恢复原始 EPUB 缓存...', 'process');
      setExportNotification({
        type: 'process',
        message: '正在恢复原始 EPUB 缓存并继续导出...'
      });
      const arrayBuffer = await file.arrayBuffer();
      await persistenceService.current.saveOriginalZip(arrayBuffer);

      const parsed = await epubService.current.parseEpub(file);
      bookSession.setBookMetadata({
        fileName: file.name,
        opfPath: parsed.opfPath,
        opfDir: parsed.opfDir,
        cssFiles: parsed.cssFiles,
        cssContents: parsed.cssContents || []
      });
      setBookCssTexts(parsed.cssContents || []);

      setCurrentFile(file);
      setIsMissingZip(false);
      addLog('原始 EPUB 缓存恢复成功，正在自动执行导出...', 'success');

      const pending = pendingExportRef.current;
      pendingExportRef.current = null;
      if (pending && pending.kind === 'single') {
        await handleDownloadWithMode(pending.mode, pending.wereadMode);
      } else {
        await handleDownloadAllZip();
      }
    } catch (err: any) {
      console.error('Failed to restore zip:', err);
      addLog(`恢复 EPUB 缓存失败：${err.message}`, 'error');
      setExportNotification({
        type: 'error',
        message: `恢复 EPUB 缓存失败：${err.message}`
      });
    } finally {
      e.target.value = '';
    }
  };

  const rebuildEpub = async (chaptersList: Chapter[], sessionConfig: AppConfig, fileName: string) => {
    const bookSession = getSession();
    bookSession.setStatus(AppStatus.PACKAGING);
    addLog('Recompiling EPUB...', 'process');
    setExportNotification({
      type: 'process',
      message: '正在编译并生成 EPUB 电子书...'
    });

    try {
      const ctx = await prepareEpubExportContext(
        { kind: 'single', mode: 'none', wereadMode: true },
        { chaptersList, sessionConfig, fileName }
      );
      const blob = await epubService.current.generateEpubFromBuffer(
        ctx.chaptersToPack,
        ctx.zipBuffer,
        ctx.opfPath,
        ctx.opfDir,
        ctx.cssFiles,
        ctx.baseName,
        'Chinese (Simplified)',
        undefined,
        ctx.excludeFileNames,
        'none',
        true,
        bookSession.getBookMetadata().bookStyleRoles
      );

      const downloadFileName = `${ctx.baseName}【TransLit-微信专版】.epub`;
      const { success: triggered, url } = triggerFileDownload(blob, downloadFileName);
      bookSession.setStatus(AppStatus.COMPLETED);
      addLog(`EPUB 导出成功：${downloadFileName}`, 'success');
      if (triggered) {
        setExportNotification({
          type: 'success',
          message: `《${downloadFileName}》导出成功，浏览器已发起下载！`,
          downloadUrl: url,
          fileName: downloadFileName
        });
      }
      await saveSessionState(AppStatus.COMPLETED);
    } catch (e: any) {
      addLog(`Packaging failed: ${e instanceof Error ? e.message : 'Unknown error'}`, 'error');
      bookSession.setStatus(AppStatus.ERROR);
      setExportNotification({
        type: 'error',
        message: `导出失败：${e?.message || '未知错误'}`
      });
    }
  };

  const prepareEpubExportContext = async (
    pendingAction: { kind: 'all' } | { kind: 'single'; mode: BilingualMode; wereadMode: boolean },
    overrides?: { chaptersList?: Chapter[]; sessionConfig?: AppConfig; fileName?: string }
  ) => {
    const bookSession = getSession();
    bookSession.setConfig(config);
    const ctx = await bookSession.prepareEpubExportContext({
      chaptersList: overrides?.chaptersList,
      sessionConfig: overrides?.sessionConfig,
      fileName: overrides?.fileName || currentFile?.name,
      fallbackZipProvider:
        currentFile && typeof (currentFile as any).arrayBuffer === 'function'
          ? () => (currentFile as any).arrayBuffer()
          : undefined,
      onMissingZip: () => {
        pendingExportRef.current = pendingAction;
        setIsMissingZip(true);
        if (missingZipInputRef.current) {
          missingZipInputRef.current.click();
        }
      }
    });
    setIsMissingZip(false);
    return ctx;
  };

  const handleDownloadAllZip = async () => {
    setIsDownloadDropdownOpen(false);
    setIsPackagingBilingual(true);

    addLog(`正在打包全部 ${EXPORT_VARIANTS.length} 个版本的 EPUB 合集压缩包...`, 'process');
    setExportNotification({
      type: 'process',
      message: `正在编译并打包全版本合集 (0/${EXPORT_VARIANTS.length})，请稍候...`
    });

    try {
      const ctx = await prepareEpubExportContext({ kind: 'all' });
      const variantResults = await epubService.current.generateEpubVariantsFromBuffer(
        ctx.chaptersToPack,
        ctx.zipBuffer,
        ctx.opfPath,
        ctx.opfDir,
        ctx.cssFiles,
        ctx.baseName,
        'Chinese (Simplified)',
        undefined,
        ctx.excludeFileNames,
        EXPORT_VARIANTS.map((v) => ({
          mode: v.mode,
          wereadMode: v.wereadMode,
          suffix: v.suffix
        })),
        getSession().getBookMetadata().bookStyleRoles
      );

      setExportNotification({
        type: 'process',
        message: '正在生成 ZIP 压缩包，请稍候...'
      });

      const bundleInput: Record<string, [Uint8Array, { level: 0 }]> = {};
      for (const item of variantResults) {
        const epubFileName = `${ctx.baseName}${item.suffix}.epub`;
        bundleInput[epubFileName] = [item.data, { level: 0 }];
      }
      const bundleBytes = zipSync(bundleInput, { level: 0 });
      const zipBlob = new Blob([bundleBytes.slice()], { type: 'application/zip' });

      const downloadFileName = `${ctx.baseName}【TransLit-全版本合集】.zip`;
      const { success: triggered, url } = triggerFileDownload(zipBlob, downloadFileName);
      if (triggered) {
        addLog(`合集导出成功：${downloadFileName}`, 'success');
        setExportNotification({
          type: 'success',
          message: `《${downloadFileName}》导出成功，已包含全部 ${EXPORT_VARIANTS.length} 个版本！`,
          downloadUrl: url,
          fileName: downloadFileName
        });
      } else {
        throw new Error('浏览器拦截了自动下载，请允许本页下载文件。');
      }
    } catch (e: any) {
      console.error('Bundle export error:', e);
      addLog(`合集导出失败：${e?.message || '未知错误'}`, 'error');
      setExportNotification({
        type: 'error',
        message: `导出失败：${e?.message || '未知错误'}`
      });
    } finally {
      setIsPackagingBilingual(false);
    }
  };

  const handleDownloadWithMode = async (mode: BilingualMode = 'none', wereadMode: boolean = true) => {
    setIsDownloadDropdownOpen(false);
    setIsPackagingBilingual(true);

    const variant =
      EXPORT_VARIANTS.find((v) => v.mode === mode && v.wereadMode === wereadMode) ||
      EXPORT_VARIANTS[0];
    addLog(`正在编译并导出 EPUB (${variant.editionLabel}·${variant.label})...`, 'process');
    setExportNotification({
      type: 'process',
      message: `正在编译并导出《${variant.editionLabel}·${variant.label}》，请稍候...`
    });

    try {
      const ctx = await prepareEpubExportContext({ kind: 'single', mode, wereadMode });
      const blob = await epubService.current.generateEpubFromBuffer(
        ctx.chaptersToPack,
        ctx.zipBuffer,
        ctx.opfPath,
        ctx.opfDir,
        ctx.cssFiles,
        ctx.baseName,
        'Chinese (Simplified)',
        undefined,
        ctx.excludeFileNames,
        mode,
        wereadMode,
        getSession().getBookMetadata().bookStyleRoles
      );

      const downloadFileName = `${ctx.baseName}${variant.suffix}.epub`;

      const { success: triggered, url } = triggerFileDownload(blob, downloadFileName);
      if (triggered) {
        addLog(`导出成功：${downloadFileName}`, 'success');
        setExportNotification({
          type: 'success',
          message: `《${downloadFileName}》导出成功，浏览器已发起下载！`,
          downloadUrl: url,
          fileName: downloadFileName
        });
      } else {
        throw new Error('浏览器拦截了自动下载，请允许本页下载文件。');
      }
    } catch (e: any) {
      console.error('Export error:', e);
      addLog(`导出失败：${e?.message || '未知错误'}`, 'error');
      setExportNotification({
        type: 'error',
        message: `导出失败：${e?.message || '未知错误'}`
      });
    } finally {
      setIsPackagingBilingual(false);
    }
  };

  const startProcessing = async (mode: 'normal' | 'retry' = 'normal') => {
    const bookSession = getSession();
    bookSession.setConfig(config);
    if (bookSession.isBusy()) return;
    if (!currentFile && !bookSession.getChapters().length) return;

    try {
      if (bookSession.getChapters().length === 0 && currentFile) {
        bookSession.setStatus(AppStatus.PARSING);
        addLog('Parsing EPUB and converting XHTML to Markdown...', 'process');
        const {
          chapters: extractedChapters,
          images,
          coverPath,
          opfPath,
          opfDir,
          cssFiles,
          cssContents
        } = await epubService.current.parseEpub(currentFile);

        setBookCssTexts(cssContents || []);

        const originalZip = await currentFile.arrayBuffer().catch((zipError) => {
          console.error('Failed to save original ZIP in startProcessing:', zipError);
          return undefined;
        });
        await bookSession.hydrateBook({
          fileName: currentFile.name,
          chapters: extractedChapters,
          coverPath,
          opfPath,
          opfDir,
          cssFiles,
          cssContents: cssContents || [],
          originalZip,
          images,
          persist: true
        });
        await bookSession.saveSessionState(AppStatus.PARSING, 0);

        addLog(
          `Extracted ${extractedChapters.length} chapters and ${Object.keys(images).length} images.`,
          'success'
        );
        if (coverPath) {
          addLog('Cover image detected.', 'info');
        }
      }

      const result = await bookSession.translateBook({
        mode,
        beforeLoop: async () => {
          if (!bookSession.getBookMetadata().bookStyleRolesAiDone) {
            if (config.apiKey && config.baseUrl) {
              addLog('正在使用大模型识别全书 CSS 排版语义（1-Shot）...', 'process');
            }
            await runBookStyleClassification(
              bookSession.getChapters(),
              bookSession.getBookMetadata().cssContents,
              config,
              { allowAi: true }
            ).catch(() => {});
          }
        }
      });

      if (result.paused) {
        return;
      }

      if (currentFile) {
        await rebuildEpub(bookSession.getChapters(), config, currentFile.name);
      } else {
        addLog('Missing file context for packaging.', 'error');
        bookSession.setStatus(AppStatus.ERROR);
      }
    } catch (error) {
      console.error(error);
    }
  };

  const getActionText = () => {
    const hasPendingTranslation = chapters.some(
      (c) =>
        c.markdown &&
        c.markdown.trim().length >= 10 &&
        !isChapterNonTranslatable(c, config.smartSkip) &&
        !c.translatedMarkdown
    );
    const hasPendingProofread =
      config.enableProofreading &&
      chapters.some(
        (c) =>
          c.markdown &&
          c.markdown.trim().length >= 10 &&
          !isChapterNonTranslatable(c, config.smartSkip) &&
          c.translatedMarkdown &&
          !c.proofreadMarkdown
      );
    const hasAnyFallbacks = chapters.some(
      (c) =>
        !isChapterNonTranslatable(c, config.smartSkip) &&
        ((c.fallbackChunks && c.fallbackChunks.length > 0) ||
          (config.enableProofreading &&
            c.fallbackProofreadChunks &&
            c.fallbackProofreadChunks.length > 0))
    );

    if (status === AppStatus.COMPLETED) {
      if (hasPendingTranslation) return hasTranslatedContent ? '继续翻译' : '开始翻译';
      if (hasPendingProofread) return '开始润色';
      if (hasAnyFallbacks) return '重试失败片段';
      return '重新导出';
    }

    if (status === AppStatus.ERROR || status === AppStatus.PAUSED || status === AppStatus.IDLE) {
      if (hasPendingTranslation) return hasTranslatedContent ? '继续翻译' : '开始翻译';
      if (hasPendingProofread) return '继续润色';
      if (hasAnyFallbacks) return '重试失败片段';
      return chapters.length > 0 ? '重新导出' : '开始翻译';
    }

    return '开始处理';
  };

  const handleMainActionClick = () => {
    const text = getActionText();
    if (text === '重新导出') {
      handleDownloadAllZip();
    } else {
      startProcessing(text.includes('重试') ? 'retry' : 'normal');
    }
  };

  const chapterFallbacksMap = useMemo(() => {
    const map = new Map<
      string,
      { detectedFallbacks: number[]; detectedProofreadFallbacks: number[] }
    >();
    for (const chapter of chapters) {
      map.set(
        chapter.id,
        detectChapterFallbacks(chapter, config.enableProofreading, config.smartSkip)
      );
    }
    return map;
  }, [chapters, config.enableProofreading, config.smartSkip]);

  const activeApiProfile = getActiveProfile(loadApiProfileStore());
  const apiStatusLabel = config.apiKey
    ? activeApiProfile
      ? `${activeApiProfile.name.trim() || '未命名配置'}${
          config.modelName ? ` · ${config.modelName}` : ''
        }${
          config.reasoningEffort && config.reasoningEffort !== 'default'
            ? ` · 思考:${config.reasoningEffort}`
            : ''
        }`
      : config.modelName
        ? `${config.modelName}${
            config.reasoningEffort && config.reasoningEffort !== 'default'
              ? ` · 思考:${config.reasoningEffort}`
              : ''
          }`
        : 'API：已配置'
    : activeApiProfile
      ? `${activeApiProfile.name.trim() || '未命名配置'} · 未填密钥`
      : 'API：未配置';

  const isDecisionConfigured = hasConfiguredDecisionModel(config.decisionModel);
  const decisionModelName = config.decisionModel?.modelName || 'gemini-decision-2';

  const strategyLabel = config.enableProofreading
    ? '两步翻译'
    : config.useRecommendedPrompts
      ? 'Lit 单步精译'
      : '标准直译';

  const sourceLanguageSummaryLabel = detectedLanguageInfo
    ? `自动识别 (${SOURCE_LANG_ZH_MAP[config.sourceLanguage] || config.sourceLanguage})`
    : SOURCE_LANG_ZH_MAP[config.sourceLanguage] || config.sourceLanguage || '未指定';

  const doneChapterCount = chapters.filter(
    (c) => c.translatedMarkdown || isChapterNonTranslatable(c, config.smartSkip)
  ).length;

  const isGlossaryDirty = useMemo(() => {
    const savedText = glossaryEntriesToOutputStr(getSession().getSavedGlossaryEntries());
    if (isBulkEdit) {
      return liveGlossary !== savedText;
    }
    if (editingTermKey && editingTermKey.draft.trim() !== editingTermKey.origKey) {
      return true;
    }
    const cleaned = buildCleanedGlossaryEntries(glossaryEntries);
    return glossaryEntriesToOutputStr(cleaned) !== savedText;
  }, [isBulkEdit, liveGlossary, editingTermKey, glossaryEntries]);

  const actionText = getActionText();
  const isReadyToExport = actionText === '重新导出';

  const renderExportDropdownMenu = () =>
    isDownloadDropdownOpen && (
      <div className="absolute right-0 mt-1 w-60 bg-white border border-black shadow-lg z-50 py-1 font-mono text-xs divide-y divide-neutral-100">
        {[
          { wereadMode: true, title: '微信读书专版', recommended: true },
          { wereadMode: false, title: '通用电子版', recommended: false }
        ].map((group) => {
          const groupVariants = EXPORT_VARIANTS.filter((v) => v.wereadMode === group.wereadMode);
          return (
            <div key={group.title}>
              <div
                className={`px-3 py-1.5 bg-neutral-100 text-[10px] font-bold uppercase tracking-wider flex items-center justify-between ${
                  group.recommended ? 'text-teal-900' : 'text-neutral-600'
                }`}
              >
                <span>{group.title}</span>
                {group.recommended && (
                  <span className="text-[9px] bg-teal-800 text-white px-1.5 py-0.5 rounded-none font-bold">
                    推荐
                  </span>
                )}
              </div>
              {groupVariants.map((variant, idx) => (
                <button
                  key={`${variant.wereadMode}-${variant.mode}`}
                  type="button"
                  onClick={() => handleDownloadWithMode(variant.mode, variant.wereadMode)}
                  className={`w-full text-left px-4 py-2 hover:bg-neutral-100 transition-colors font-medium text-black ${
                    idx < groupVariants.length - 1 ? 'border-b border-neutral-100' : ''
                  }`}
                >
                  {variant.label}
                </button>
              ))}
            </div>
          );
        })}
        <div>
          <button
            type="button"
            onClick={handleDownloadAllZip}
            className="w-full text-left px-4 py-2 hover:bg-neutral-100 transition-colors font-bold text-black"
          >
            打包下载全 6 版本 (.zip)
          </button>
        </div>
      </div>
    );

  return (
    <div className="flex flex-col h-full bg-white text-black overflow-hidden">
      <input
        id="missing-zip-input"
        data-testid="missing-zip-input"
        type="file"
        ref={missingZipInputRef}
        accept=".epub"
        className="hidden"
        onChange={handleMissingZipFileSelect}
      />

      {!currentFile ? (
        <div className="relative flex-1 flex flex-col min-h-0 bg-white">
          <header className="h-14 px-4 md:px-6 bg-white border-b border-black flex items-center justify-between gap-3 shrink-0">
            <div className="flex items-center gap-3 min-w-0">
              <img src={logoUrl} alt="TransLit Logo" className="w-8 h-8 object-contain shrink-0" />
              <div className="min-w-0">
                <div className="font-mono text-sm font-bold tracking-widest uppercase text-black leading-none">
                  TRANSLIT
                </div>
                <div className="font-mono text-[11px] text-neutral-500 truncate mt-1">
                  电子书 AI 翻译与排版引擎
                </div>
              </div>
            </div>

            <button
              type="button"
              onClick={() => openSettings('api')}
              aria-label="打开 API 与模型设置"
              className="h-9 px-3 border border-black bg-white hover:bg-neutral-100 text-xs font-mono font-bold text-black inline-flex items-center gap-2 shrink-0 max-w-[60%] transition-colors"
            >
              <span
                className={`w-2 h-2 shrink-0 ${config.apiKey ? 'bg-emerald-600' : 'bg-neutral-400'}`}
              />
              <span className="truncate">{apiStatusLabel}</span>
              <Settings className="w-3.5 h-3.5 text-neutral-700 shrink-0" />
            </button>
          </header>

          {exportNotification && (
            <div
              className={`px-4 md:px-6 py-2.5 flex items-center justify-between text-xs font-mono shrink-0 ${
                exportNotification.type === 'error'
                  ? 'bg-red-50 text-red-900 border-b border-red-300'
                  : exportNotification.type === 'success'
                    ? 'bg-emerald-50 text-emerald-900 border-b border-emerald-300'
                    : 'bg-neutral-100 text-neutral-900 border-b border-neutral-300'
              }`}
            >
              <span>{exportNotification.message}</span>
              <button
                type="button"
                onClick={() => setExportNotification(null)}
                className="text-neutral-500 hover:text-black p-1"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          )}

          <div
            aria-hidden="true"
            className="absolute inset-x-0 top-14 bottom-0 overflow-hidden pointer-events-none flex items-center justify-center"
          >
            <img src={logoUrl} alt="" className="w-[440px] h-[440px] opacity-[0.03] select-none" />
          </div>

          <main className="relative flex-1 overflow-y-auto flex flex-col items-center justify-center p-4 sm:p-6 md:p-10 bg-neutral-50/40">
            <div className="w-full max-w-[620px] space-y-5">
              <FileUpload onFileSelect={handleFileSelect} disabled={isWorking} />

              <div className="bg-white border border-neutral-300 px-4 py-3 flex flex-wrap items-center justify-between gap-3 text-xs">
                <div className="flex flex-wrap items-center gap-1.5 text-neutral-700 font-mono">
                  <span className="font-bold text-black">当前配置：</span>
                  <span className="px-2 py-0.5 bg-neutral-100 border border-neutral-200">
                    {sourceLanguageSummaryLabel}
                  </span>
                  <span className="px-2 py-0.5 bg-neutral-100 border border-neutral-200">
                    {strategyLabel}
                  </span>
                  {config.enableGlossary && (
                    <span className="px-2 py-0.5 bg-neutral-100 border border-neutral-200">
                      术语库
                    </span>
                  )}
                  {config.smartSkip && (
                    <span className="px-2 py-0.5 bg-neutral-100 border border-neutral-200">
                      智能跳页
                    </span>
                  )}
                  <span className="px-2 py-0.5 bg-neutral-100 border border-neutral-200">
                    {isDecisionConfigured ? `决策模型：${decisionModelName}` : '决策模型：未配置'}
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => openSettings('prefs')}
                  className="font-mono font-bold text-black hover:underline shrink-0 inline-flex items-center gap-1"
                >
                  <span>调整设置</span>
                  <ChevronRight className="w-3.5 h-3.5" />
                </button>
              </div>
            </div>
          </main>
        </div>
      ) : (
        <div className="flex-1 flex flex-col min-h-0 bg-white">
          <header className="px-3 md:px-5 py-2.5 bg-white border-b border-black flex flex-wrap items-center justify-between gap-2 shrink-0">
            <div className="flex items-center gap-2 min-w-0">
              <img src={logoUrl} alt="TransLit Logo" className="w-7 h-7 object-contain shrink-0" />
              <span
                className="font-mono text-xs font-bold text-black uppercase tracking-wider truncate max-w-[130px] sm:max-w-[200px]"
                title={currentFile.name}
              >
                {currentFile.name.replace(/\.epub$/i, '')}
              </span>
              {!isWorking &&
                (showConfirmReset ? (
                  <div className="flex items-center gap-1 bg-white border border-black px-1.5 py-0.5 text-[11px] font-mono shrink-0">
                    <button
                      type="button"
                      onClick={handleReset}
                      className="px-1.5 py-0.5 bg-black text-white font-bold"
                    >
                      确认换书
                    </button>
                    <button
                      type="button"
                      onClick={() => setShowConfirmReset(false)}
                      className="px-1.5 py-0.5 text-neutral-600 hover:text-black"
                    >
                      取消
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    onClick={() => (hasTranslatedContent ? setShowConfirmReset(true) : handleReset())}
                    className="px-2 py-1 border border-neutral-300 hover:border-black bg-white text-xs text-neutral-700 hover:text-black shrink-0 transition-colors"
                  >
                    换书
                  </button>
                ))}
              {restoredSession && status !== AppStatus.TRANSLATING && (
                <span className="hidden lg:inline-flex items-center gap-1 px-2 py-0.5 bg-neutral-100 border border-black text-[10px] font-mono font-bold text-black shrink-0">
                  已恢复进度
                </span>
              )}
            </div>

            <nav className="hidden md:flex items-center border border-neutral-300 bg-neutral-50 p-0.5 gap-0.5">
              <button
                type="button"
                onClick={() => setViewMode('preview')}
                className={`px-3 py-1.5 text-xs font-mono transition-colors inline-flex items-center gap-1.5 whitespace-nowrap ${
                  viewMode === 'preview'
                    ? 'bg-black text-white font-bold'
                    : 'text-neutral-600 hover:text-black'
                }`}
              >
                <BookOpen className="w-3.5 h-3.5" />
                <span>排版预览</span>
              </button>

              {config.enableGlossary && (
                <button
                  type="button"
                  onClick={() => setViewMode('glossary')}
                  className={`px-3 py-1.5 text-xs font-mono transition-colors inline-flex items-center gap-1.5 whitespace-nowrap ${
                    viewMode === 'glossary'
                      ? 'bg-black text-white font-bold'
                      : 'text-neutral-600 hover:text-black'
                  }`}
                >
                  <Tag className="w-3.5 h-3.5" />
                  <span>全书术语库 ({glossaryEntries.length})</span>
                </button>
              )}
              <button
                type="button"
                onClick={() => setViewMode('audit')}
                className={`px-3 py-1.5 text-xs font-mono transition-colors inline-flex items-center gap-1.5 whitespace-nowrap ${
                  viewMode === 'audit'
                    ? 'bg-black text-white font-bold'
                    : 'text-neutral-600 hover:text-black'
                }`}
              >
                <FileCheck className="w-3.5 h-3.5" />
                <span>质量检查</span>
                {hasTranslatedContent && (
                  <span
                    className={`px-1.5 py-0.2 text-[10px] font-bold ${
                      qualityAuditSummary.totalIssues === 0
                        ? viewMode === 'audit'
                          ? 'bg-emerald-500 text-white'
                          : 'bg-emerald-100 text-emerald-700'
                        : viewMode === 'audit'
                          ? 'bg-amber-400 text-black'
                          : 'bg-amber-100 text-amber-800'
                    }`}
                  >
                    {qualityAuditSummary.totalIssues}
                  </span>
                )}
              </button>
            </nav>

            <div className="flex items-center gap-2 shrink-0 relative">
              <button
                type="button"
                onClick={() => openSettings('api')}
                aria-label="设置"
                className="h-9 px-2.5 sm:px-3 border border-neutral-300 hover:border-black bg-white text-xs font-mono font-bold text-black inline-flex items-center gap-1.5 transition-colors"
              >
                <Settings className="w-3.5 h-3.5" />
                <span className="hidden sm:inline">设置</span>
              </button>

              {status === AppStatus.TRANSLATING || status === AppStatus.PARSING ? (
                <button
                  type="button"
                  onClick={handlePause}
                  className="h-9 px-3.5 bg-white hover:bg-black text-black hover:text-white border border-black text-xs font-mono font-bold tracking-wider inline-flex items-center gap-1.5 transition-colors"
                >
                  <Pause className="w-3.5 h-3.5" />
                  <span>暂停翻译</span>
                </button>
              ) : status === AppStatus.PACKAGING || isPackagingBilingual ? (
                <button
                  type="button"
                  disabled
                  className="h-9 px-3.5 bg-black text-white border border-black text-xs font-mono font-bold tracking-wider inline-flex items-center gap-1.5 opacity-60 cursor-not-allowed"
                >
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  <span>正在打包...</span>
                </button>
              ) : (
                <div className="relative" ref={downloadDropdownRef}>
                  {isReadyToExport ? (
                    <div className="inline-flex h-9 border border-black divide-x divide-neutral-700 bg-black">
                      <button
                        type="button"
                        onClick={handleDownloadAllZip}
                        className="h-full px-3.5 bg-black hover:bg-neutral-800 text-white text-xs font-mono font-bold tracking-wider inline-flex items-center gap-1.5 whitespace-nowrap"
                      >
                        <Download className="w-3.5 h-3.5" />
                        <span>导出电子书</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => setIsDownloadDropdownOpen((prev) => !prev)}
                        aria-label="选择导出版本"
                        className="h-full px-2 bg-black hover:bg-neutral-800 text-white flex items-center justify-center"
                      >
                        <ChevronDown className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  ) : hasTranslatedContent || downloadUrl ? (
                    <div className="inline-flex h-9 border border-black divide-x divide-neutral-700 bg-black">
                      <button
                        type="button"
                        onClick={handleMainActionClick}
                        className="h-full px-3.5 bg-black hover:bg-neutral-800 text-white text-xs font-mono font-bold tracking-wider inline-flex items-center gap-1.5 whitespace-nowrap"
                      >
                        <Sparkles className="w-3.5 h-3.5" />
                        <span>{actionText}</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => setIsDownloadDropdownOpen((prev) => !prev)}
                        aria-label="选择导出版本"
                        title="导出当前进度"
                        className="h-full px-2 bg-black hover:bg-neutral-800 text-white flex items-center justify-center"
                      >
                        <ChevronDown className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      onClick={handleMainActionClick}
                      className="h-9 px-3.5 bg-black hover:bg-neutral-800 text-white border border-black text-xs font-mono font-bold tracking-wider inline-flex items-center gap-1.5 whitespace-nowrap"
                    >
                      <Sparkles className="w-3.5 h-3.5" />
                      <span>{actionText}</span>
                    </button>
                  )}

                  {renderExportDropdownMenu()}
                </div>
              )}
            </div>
          </header>

          <div className="flex md:hidden items-center gap-1 px-3 py-2 bg-neutral-50 border-b border-neutral-300 overflow-x-auto whitespace-nowrap shrink-0">
            <button
              type="button"
              onClick={() => setViewMode('preview')}
              className={`px-2.5 py-1 text-xs font-mono shrink-0 ${
                viewMode === 'preview' ? 'bg-black text-white font-bold' : 'text-neutral-600'
              }`}
            >
              排版预览
            </button>
            <button
              type="button"
              onClick={() => setIsRailExpanded((prev) => !prev)}
              className={`px-2.5 py-1 text-xs font-mono shrink-0 ${
                isRailExpanded ? 'bg-black text-white font-bold' : 'text-neutral-600'
              }`}
            >
              目录 ({chapters.length})
            </button>
            {config.enableGlossary && (
              <button
                type="button"
                onClick={() => setViewMode('glossary')}
                className={`px-2.5 py-1 text-xs font-mono shrink-0 ${
                  viewMode === 'glossary' ? 'bg-black text-white font-bold' : 'text-neutral-600'
                }`}
              >
                术语 ({glossaryEntries.length})
              </button>
            )}
            <button
              type="button"
              onClick={() => setViewMode('audit')}
              className={`px-2.5 py-1 text-xs font-mono shrink-0 inline-flex items-center gap-1 ${
                viewMode === 'audit' ? 'bg-black text-white font-bold' : 'text-neutral-600'
              }`}
            >
              <span>质检</span>
              {hasTranslatedContent && (
                <span className="px-1 bg-amber-100 text-amber-900 font-bold">
                  {qualityAuditSummary.totalIssues}
                </span>
              )}
            </button>
          </div>

          {isMissingZip && (
            <div className="bg-amber-50 border-b border-amber-300 px-4 md:px-6 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs font-mono text-amber-900 shrink-0">
              <div className="flex items-center gap-2">
                <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0" />
                <span>当前为恢复的历史翻译进度。打包 EPUB 需要原始文件以保留内嵌图片与原书排版：</span>
              </div>
              <label className="cursor-pointer bg-black text-white px-3 py-1.5 hover:bg-neutral-800 transition-colors uppercase font-bold text-[11px] shrink-0">
                选取原始 EPUB 并自动导出
                <input
                  id="banner-missing-zip-input"
                  data-testid="banner-missing-zip-input"
                  type="file"
                  accept=".epub"
                  className="hidden"
                  onChange={handleMissingZipFileSelect}
                />
              </label>
            </div>
          )}

          {exportNotification && (
            <div
              className={`px-4 md:px-6 py-2.5 flex items-center justify-between text-xs font-mono shrink-0 ${
                exportNotification.type === 'error'
                  ? 'bg-red-50 text-red-900 border-b border-red-300'
                  : exportNotification.type === 'success'
                    ? 'bg-emerald-50 text-emerald-900 border-b border-emerald-300'
                    : 'bg-neutral-100 text-neutral-900 border-b border-neutral-300'
              }`}
            >
              <div className="flex items-center gap-3 flex-wrap">
                {exportNotification.type === 'error' ? (
                  <AlertTriangle className="w-4 h-4 text-red-600 shrink-0" />
                ) : exportNotification.type === 'success' ? (
                  <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
                ) : (
                  <Loader2 className="w-4 h-4 animate-spin text-neutral-600 shrink-0" />
                )}
                <span className="font-medium">{exportNotification.message}</span>
                {exportNotification.downloadUrl && (
                  <a
                    href={exportNotification.downloadUrl}
                    download={exportNotification.fileName || 'book.epub'}
                    className="ml-2 px-3 py-1 bg-black hover:bg-neutral-800 text-white font-bold text-[11px] uppercase tracking-wider inline-flex items-center gap-1.5 transition-colors shrink-0"
                  >
                    <Download className="w-3.5 h-3.5 text-white" />
                    <span>点此直接保存文件</span>
                  </a>
                )}
              </div>
              <button
                type="button"
                onClick={() => setExportNotification(null)}
                className="text-neutral-500 hover:text-black p-1 cursor-pointer"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          )}

          {(status === AppStatus.PAUSED || status === AppStatus.ERROR) && (
            <div className="bg-neutral-100 border-b border-neutral-300 px-4 md:px-6 py-2 flex flex-wrap items-center justify-between gap-2 text-xs font-mono text-black shrink-0">
              <div className="flex items-center gap-2">
                {status === AppStatus.ERROR ? (
                  <AlertTriangle className="w-4 h-4 text-red-600 shrink-0" />
                ) : (
                  <Info className="w-4 h-4 text-black shrink-0" />
                )}
                <span>
                  {status === AppStatus.PAUSED
                    ? `翻译已暂停，进度已保存。点击右上角「${actionText}」即可从断点继续。`
                    : `处理遇到异常或曾中断，进度已保存。点击右上角「${actionText}」即可继续。`}
                </span>
              </div>
            </div>
          )}

          <main className="relative flex-1 flex flex-row min-h-0 overflow-hidden">
            {viewMode === 'preview' ? (
              chapters.length === 0 ? (
                <div className="flex-1 bg-neutral-50 flex flex-col items-center justify-center p-8 text-center">
                  <div className="w-12 h-12 bg-white border border-neutral-300 flex items-center justify-center mb-3 text-neutral-400">
                    <BookOpen className="w-5 h-5 stroke-[1.5]" />
                  </div>
                  <p className="font-mono text-xs text-neutral-400 uppercase tracking-widest">
                    等待解析章节
                  </p>
                </div>
              ) : (
                <div className={`${isRailExpanded && isRailOpen ? 'hidden md:flex' : 'flex'} flex-1 min-h-0 overflow-hidden`}>
                  {isRailOpen && !isRailExpanded && (
                    <aside className="hidden md:flex w-64 shrink-0 border-r border-neutral-300 bg-neutral-50/50 flex-col min-h-0">
                      <div className="p-4 border-b border-neutral-300 bg-white space-y-2 shrink-0">
                        <div className="flex items-center justify-between text-xs font-mono">
                          <span className="text-neutral-600">全书进度</span>
                          <span className="font-bold text-black">
                            {Math.round(progress)}% ({doneChapterCount}/{chapters.length} 章)
                          </span>
                          <button
                            type="button"
                            onClick={() => setIsRailExpanded(true)}
                            aria-label="展开章节目录管理"
                            title="展开章节目录管理"
                            className="p-1 border border-neutral-300 hover:border-black bg-white text-black"
                          >
                            <Maximize2 className="w-3 h-3" />
                          </button>
                        </div>
                        <div className="h-1.5 bg-neutral-200 w-full overflow-hidden">
                          <div
                            className="h-full bg-black transition-all duration-300"
                            style={{ width: `${Math.min(100, progress)}%` }}
                          />
                        </div>
                      </div>

                      <div className="flex-1 p-2 space-y-1 overflow-y-auto custom-scrollbar text-xs">
                        {chapters.map((ch, idx) => {
                          const isFn = isFootnoteSourceChapter(ch);
                          const isNav = isNavDocumentChapter(ch);
                          const isSkip = isChapterEffectivelySkippable(ch, config.smartSkip);
                          const isRef = isChapterEffectivelyReference(ch, config.smartSkip);
                          const isActive = selectedChapterIndex === idx;
                          const badgeLabel = isFn
                            ? '注释源'
                            : isNav
                              ? '导航'
                              : isSkip
                                ? '跳过'
                                : isRef
                                  ? '原文'
                                  : ch.translatedMarkdown
                                    ? '已译'
                                    : '待译';
                          return (
                            <button
                              key={ch.id}
                              type="button"
                              onClick={() => setSelectedChapterIndex(idx)}
                              className={`w-full text-left px-3 py-2 border flex items-center justify-between gap-2 transition-colors ${
                                isActive
                                  ? 'border-black bg-white text-black font-bold'
                                  : 'border-transparent hover:border-neutral-300 text-neutral-700'
                              }`}
                            >
                              <span className="truncate">
                                {idx + 1}. {ch.title || ch.fileName}
                              </span>
                              <span
                                className={`px-1.5 py-0.5 font-mono text-[10px] shrink-0 ${
                                  isFn
                                    ? 'bg-amber-50 text-amber-900 border border-amber-200'
                                    : isNav || isRef
                                      ? 'bg-sky-50 text-sky-900 border border-sky-200'
                                      : isSkip
                                        ? 'bg-neutral-100 text-neutral-500'
                                        : ch.translatedMarkdown
                                          ? 'text-black font-bold'
                                          : 'bg-neutral-100 text-neutral-600'
                                }`}
                              >
                                {badgeLabel}
                              </span>
                            </button>
                          );
                        })}
                      </div>
                    </aside>
                  )}

                  {(() => {
                    const activeChapter = chapters[selectedChapterIndex] || chapters[0];
                    const activeIsFn = isFootnoteSourceChapter(activeChapter);
                    const activeIsNav = isNavDocumentChapter(activeChapter);
                    const activeIsSkip = isChapterEffectivelySkippable(activeChapter, config.smartSkip);
                    const activeIsRef = isChapterEffectivelyReference(activeChapter, config.smartSkip);

                    return (
                      <div className="flex-1 flex flex-col min-w-0 min-h-0 bg-neutral-100/80">
                        <div className="px-3 md:px-4 py-2 bg-white border-b border-neutral-300 flex flex-wrap items-center justify-between gap-2 shrink-0">
                          <div className="flex items-center gap-2">
                            <button
                              type="button"
                              onClick={() => setIsRailOpen((prev) => !prev)}
                              className="hidden md:inline-flex items-center gap-1.5 px-2.5 py-1 border border-neutral-300 hover:border-black bg-white text-xs text-black"
                            >
                              <PanelLeft className="w-3.5 h-3.5" />
                              <span>目录</span>
                            </button>

                            <div className="inline-flex border border-neutral-300 bg-white p-0.5 text-xs font-mono">
                              <button
                                type="button"
                                onClick={() => setPreviewDisplayMode('translation')}
                                className={`px-2.5 py-1 transition-colors ${
                                  previewDisplayMode === 'translation'
                                    ? 'bg-black text-white font-bold'
                                    : 'text-neutral-600 hover:text-black'
                                }`}
                              >
                                译文
                              </button>
                              <button
                                type="button"
                                onClick={() => setPreviewDisplayMode('bilingual')}
                                className={`px-2.5 py-1 transition-colors ${
                                  previewDisplayMode === 'bilingual'
                                    ? 'bg-black text-white font-bold'
                                    : 'text-neutral-600 hover:text-black'
                                }`}
                              >
                                双语
                              </button>
                              <button
                                type="button"
                                onClick={() => setPreviewDisplayMode('source')}
                                className={`px-2.5 py-1 transition-colors ${
                                  previewDisplayMode === 'source'
                                    ? 'bg-black text-white font-bold'
                                    : 'text-neutral-600 hover:text-black'
                                }`}
                              >
                                原文
                              </button>
                            </div>
                          </div>

                          <div className="flex items-center gap-2 text-xs font-mono">
                            <div className="flex items-center border border-neutral-300 bg-white">
                              <button
                                type="button"
                                onClick={() =>
                                  setSelectedChapterIndex((prev) => Math.max(0, prev - 1))
                                }
                                disabled={selectedChapterIndex === 0}
                                className="p-1 hover:bg-neutral-100 disabled:opacity-30 text-black border-r border-neutral-200"
                                title="上一章"
                              >
                                <ChevronLeft className="w-3.5 h-3.5" />
                              </button>
                              <select
                                aria-label="选择预览章节"
                                value={selectedChapterIndex}
                                onChange={(e) => setSelectedChapterIndex(Number(e.target.value))}
                                className="text-[11px] font-mono px-2 py-1 bg-transparent text-black outline-none max-w-[140px] sm:max-w-[180px] truncate cursor-pointer"
                              >
                                {chapters.map((ch, idx) => {
                                  const tag = isChapterEffectivelySkippable(ch, config.smartSkip)
                                    ? '[跳过]'
                                    : isChapterEffectivelyReference(ch, config.smartSkip)
                                      ? '[原文]'
                                      : ch.translatedMarkdown
                                        ? '[已译]'
                                        : '';
                                  return (
                                    <option key={ch.id} value={idx}>
                                      {idx + 1}. {ch.title} {tag}
                                    </option>
                                  );
                                })}
                              </select>
                              <button
                                type="button"
                                onClick={() =>
                                  setSelectedChapterIndex((prev) =>
                                    Math.min(chapters.length - 1, prev + 1)
                                  )
                                }
                                disabled={selectedChapterIndex >= chapters.length - 1}
                                className="p-1 hover:bg-neutral-100 disabled:opacity-30 text-black border-l border-neutral-200"
                                title="下一章"
                              >
                                <ChevronRight className="w-3.5 h-3.5" />
                              </button>
                            </div>

                            <span className="hidden sm:inline text-neutral-500">
                              第 {selectedChapterIndex + 1} / {chapters.length} 章
                            </span>

                            {!isWorking &&
                              !activeIsSkip &&
                              !activeIsRef &&
                              !activeIsFn &&
                              !activeIsNav && (
                                <button
                                  type="button"
                                  onClick={() => handleRetryChapter(selectedChapterIndex)}
                                  className="px-2.5 py-1 border border-neutral-300 hover:border-black bg-white text-black"
                                >
                                  {activeChapter.translatedMarkdown ? '重译本章' : '翻译本章'}
                                </button>
                              )}
                          </div>
                        </div>

                        <div className="flex-1 p-4 md:p-8 overflow-y-auto custom-scrollbar">
                          <article className="max-w-2xl mx-auto bg-white border border-neutral-300 shadow-sm p-6 md:p-12 min-h-[540px] flex flex-col justify-between">
                            <div>
                              <div className="border-b border-neutral-200 pb-3 mb-7 text-[11px] font-mono uppercase tracking-widest text-neutral-400 flex items-center justify-between gap-4 select-none">
                                <span className="truncate max-w-[200px]">
                                  {currentFile.name.replace(/\.epub$/i, '')}
                                </span>
                                <span className="truncate max-w-[220px] normal-case tracking-normal text-neutral-500">
                                  {activeChapter.title || activeChapter.fileName}
                                </span>
                              </div>

                              {status === AppStatus.TRANSLATING &&
                              activeChapterIndex === selectedChapterIndex ? (
                                <div className="mb-6 p-3 bg-emerald-50 border border-emerald-300 text-emerald-800 text-xs font-mono flex items-center justify-between animate-pulse">
                                  <div className="flex items-center gap-2">
                                    <Loader2 className="w-3.5 h-3.5 animate-spin text-emerald-700" />
                                    <span className="font-bold">正在实时流式翻译本章中...</span>
                                  </div>
                                  <span>片段流式更新中</span>
                                </div>
                              ) : activeIsSkip ? (
                                <div className="mb-6 p-3 bg-neutral-100 border border-neutral-300 text-neutral-600 text-xs font-mono flex items-center justify-between gap-3">
                                  <span>此章节已标记为跳过（不包含在导出 EPUB 中）</span>
                                  {!isWorking && (
                                    <button
                                      type="button"
                                      onClick={() => toggleChapterSkip(selectedChapterIndex)}
                                      className="px-2.5 py-1 bg-white text-black border border-neutral-300 hover:border-black text-[10px] font-bold uppercase tracking-wider shrink-0"
                                    >
                                      恢复包含
                                    </button>
                                  )}
                                </div>
                              ) : activeIsFn ? (
                                <div className="mb-6 p-3 bg-amber-50 border border-amber-300 text-amber-900 text-xs font-mono">
                                  系统注释源文件 · 0偏移保护已启用（导出时转换为标准锚点）
                                </div>
                              ) : activeIsNav ? (
                                <div className="mb-6 p-3 bg-sky-50 border border-sky-300 text-sky-900 text-xs font-mono">
                                  系统导航目录 · 仅用于阅读器侧栏目录同步，不参与正文翻译
                                </div>
                              ) : activeIsRef ? (
                                <div className="mb-6 p-3 bg-sky-50 border border-sky-300 text-sky-900 text-xs font-mono flex items-center justify-between gap-3">
                                  <span>此章节已标记为保持原文（不翻译 · 保留在导出 EPUB 中）</span>
                                  {!isWorking && (
                                    <button
                                      type="button"
                                      onClick={() => toggleChapterReference(selectedChapterIndex)}
                                      className="px-2.5 py-1 bg-white text-sky-900 border border-sky-300 hover:border-sky-700 text-[10px] font-bold uppercase tracking-wider shrink-0"
                                    >
                                      恢复翻译
                                    </button>
                                  )}
                                </div>
                              ) : !activeChapter.translatedMarkdown ? (
                                <div className="mb-6 p-3 bg-neutral-100 border border-neutral-200 text-neutral-600 text-xs font-mono flex items-center justify-between">
                                  <span>本章尚未翻译 · 当前展示 EPUB 原文</span>
                                  {!isWorking && (
                                    <button
                                      type="button"
                                      onClick={() => handleRetryChapter(selectedChapterIndex)}
                                      className="px-2.5 py-1 bg-black text-white hover:bg-neutral-800 text-[10px] font-bold uppercase tracking-wider"
                                    >
                                      单独翻译本章
                                    </button>
                                  )}
                                </div>
                              ) : null}

                              {(() => {
                                const hasRichHtmlContent = Boolean(
                                  activeChapter.content && /<[a-z][\s\S]*>/i.test(activeChapter.content)
                                );

                                if (hasRichHtmlContent) {
                                  return (
                                    <EpubFinishedPreview
                                      chapter={activeChapter}
                                      displayMode={previewDisplayMode}
                                      bookCssTexts={bookCssTexts}
                                      bookStyleRoles={bookStyleRoles}
                                      opfDir={getSession().getBookMetadata().opfDir}
                                      persistence={persistenceService.current}
                                      isStreamingCurrentChapter={
                                        status === AppStatus.TRANSLATING &&
                                        activeChapterIndex === selectedChapterIndex
                                      }
                                      forceOriginal={activeIsRef || activeIsNav}
                                    />
                                  );
                                }

                                const markdownPreviewComponents = {
                                  img: ({ src, alt }: { src?: string; alt?: string }) => (
                                    <MarkdownImage
                                      src={src}
                                      alt={alt}
                                      chapterPath={activeChapter.fileName}
                                      persistence={persistenceService.current}
                                    />
                                  ),
                                  a: ({ href, title, children }: any) => {
                                    if (href?.startsWith('#fn-')) {
                                      const fnId = href.slice(1);
                                      return (
                                        <a
                                          href={href}
                                          title={title ? `注释：${title}` : '查看本章注释'}
                                          onClick={(e) => {
                                            e.preventDefault();
                                            const el = document.getElementById(fnId);
                                            if (el) {
                                              el.scrollIntoView({ behavior: 'smooth', block: 'center' });
                                              el.classList.add('bg-amber-100', 'ring-2', 'ring-amber-400');
                                              setTimeout(() => {
                                                el.classList.remove(
                                                  'bg-amber-100',
                                                  'ring-2',
                                                  'ring-amber-400'
                                                );
                                              }, 2000);
                                            }
                                          }}
                                          className="inline-flex items-center justify-center align-super text-[11px] font-mono font-bold text-teal-900 bg-teal-50 hover:bg-teal-100 border border-teal-300 px-1 py-0.2 mx-0.5 rounded-none cursor-pointer transition-all shadow-none select-none hover:border-teal-600"
                                        >
                                          {children}
                                        </a>
                                      );
                                    }
                                    return (
                                      <a
                                        href={href}
                                        target="_blank"
                                        rel="noopener noreferrer"
                                        className="text-neutral-700 underline hover:text-black"
                                      >
                                        {children}
                                      </a>
                                    );
                                  },
                                  p: ({ children }: any) => (
                                    <p className="text-[15.5px] font-serif leading-[1.9] text-justify text-[#2c2a29] mb-5 tracking-wide">
                                      {children}
                                    </p>
                                  ),
                                  h1: ({ children }: any) => (
                                    <h1 className="text-2xl font-serif font-bold text-neutral-900 mt-8 mb-4 border-b border-neutral-200 pb-2">
                                      {children}
                                    </h1>
                                  ),
                                  h2: ({ children }: any) => (
                                    <h2 className="text-xl font-serif font-bold text-neutral-900 mt-6 mb-3">
                                      {children}
                                    </h2>
                                  ),
                                  h3: ({ children }: any) => (
                                    <h3 className="text-lg font-serif font-bold text-neutral-800 mt-5 mb-2">
                                      {children}
                                    </h3>
                                  ),
                                  blockquote: ({ children }: any) => (
                                    <blockquote className="border-l-2 border-neutral-400 pl-4 py-1 my-4 italic text-neutral-600 font-serif">
                                      {children}
                                    </blockquote>
                                  )
                                };

                                const forceOriginalPreview = activeIsRef || activeIsNav;

                                if (previewDisplayMode === 'bilingual') {
                                  const src = activeChapter.slottedMarkdown || activeChapter.markdown || '';
                                  const transRaw = forceOriginalPreview
                                    ? ''
                                    : activeChapter.proofreadMarkdown || activeChapter.translatedMarkdown || '';
                                  const trans = transRaw
                                    ? restoreHeadingPrefixesFromSource(src, transRaw)
                                    : '';

                                  if (!src && !trans) {
                                    return (
                                      <div className="text-neutral-400 font-mono text-xs py-8 text-center">
                                        本章无文本内容
                                      </div>
                                    );
                                  }

                                  const sBlocks = splitMarkdownIntoBlocks(src);
                                  const tBlocks = trans ? splitMarkdownIntoBlocks(trans) : [];
                                  const pairs = alignMarkdownBlocks(sBlocks, tBlocks);

                                  if (pairs.length === 0) {
                                    return (
                                      <div className="text-neutral-400 font-mono text-xs py-8 text-center">
                                        本章无文本内容
                                      </div>
                                    );
                                  }

                                  return (
                                    <div className="space-y-6">
                                      {pairs.map((pair, pIdx) => {
                                        const formattedSrc = formatMarkdownForPreview(
                                          pair.sourceContent || '',
                                          activeChapter.internalizedFootnotes,
                                          forceOriginalPreview ? undefined : activeChapter.translatedFootnotes
                                        );
                                        const formattedTrans = formatMarkdownForPreview(
                                          pair.targetContent || '',
                                          activeChapter.internalizedFootnotes,
                                          forceOriginalPreview ? undefined : activeChapter.translatedFootnotes,
                                          { isTranslation: true }
                                        );

                                        if (pair.type === 'hr') {
                                          return <hr key={pIdx} className="my-6 border-neutral-300" />;
                                        }

                                        return (
                                          <div key={pIdx} className="border-b border-neutral-200/60 pb-5">
                                            {formattedSrc && (
                                              <div className="text-xs font-sans text-neutral-500 mb-2 leading-relaxed">
                                                <ReactMarkdown components={markdownPreviewComponents}>
                                                  {formattedSrc}
                                                </ReactMarkdown>
                                              </div>
                                            )}
                                            <div className="text-[15.5px] font-serif text-neutral-900 leading-[1.85] pl-3 border-l-2 border-neutral-300 heti-prose">
                                              {formattedTrans ? (
                                                <ReactMarkdown components={markdownPreviewComponents}>
                                                  {formattedTrans}
                                                </ReactMarkdown>
                                              ) : status === AppStatus.TRANSLATING &&
                                                activeChapterIndex === selectedChapterIndex ? (
                                                <span className="text-emerald-700 text-xs font-mono animate-pulse">
                                                  正在流式翻译本段...
                                                </span>
                                              ) : (
                                                <span className="text-neutral-400 text-xs font-mono">
                                                  （等待翻译...）
                                                </span>
                                              )}
                                            </div>
                                          </div>
                                        );
                                      })}
                                    </div>
                                  );
                                }

                                const isTranslationView =
                                  !forceOriginalPreview &&
                                  previewDisplayMode !== 'source' &&
                                  Boolean(
                                    activeChapter.proofreadMarkdown || activeChapter.translatedMarkdown
                                  );
                                const sourceMarkdown =
                                  activeChapter.slottedMarkdown || activeChapter.markdown || '';
                                const contentRaw =
                                  previewDisplayMode === 'source' || forceOriginalPreview
                                    ? sourceMarkdown
                                    : activeChapter.proofreadMarkdown ||
                                      activeChapter.translatedMarkdown ||
                                      activeChapter.markdown ||
                                      '';

                                const formattedContent = formatMarkdownForPreview(
                                  contentRaw,
                                  activeChapter.internalizedFootnotes,
                                  forceOriginalPreview ? undefined : activeChapter.translatedFootnotes,
                                  isTranslationView ? { isTranslation: true, sourceMarkdown } : undefined
                                );

                                return (
                                  <div
                                    className={`prose prose-neutral max-w-none text-neutral-800 ${
                                      isTranslationView ? 'heti-prose' : ''
                                    }`}
                                  >
                                    <ReactMarkdown components={markdownPreviewComponents}>
                                      {formattedContent}
                                    </ReactMarkdown>
                                  </div>
                                );
                              })()}

                              {!(
                                activeChapter.content && /<[a-z][\s\S]*>/i.test(activeChapter.content)
                              ) &&
                                activeChapter.internalizedFootnotes &&
                                Object.keys(activeChapter.internalizedFootnotes).length > 0 && (
                                  <div className="mt-12 pt-6 border-t border-neutral-300">
                                    <h4 className="text-[11px] font-mono uppercase tracking-widest text-neutral-400 font-bold mb-3">
                                      本章注释 ({Object.keys(activeChapter.internalizedFootnotes).length})
                                    </h4>
                                    <div className="space-y-2 text-xs font-serif text-neutral-600 leading-relaxed">
                                      {Object.entries(activeChapter.internalizedFootnotes).map(([k, v]) => {
                                        const cleanKey = k.replace(/^fn-/, '');
                                        const noteText =
                                          (!activeIsRef &&
                                            (activeChapter.translatedFootnotes?.[cleanKey] ||
                                              activeChapter.translatedFootnotes?.[k])) ||
                                          v.plainText ||
                                          v.html;
                                        return (
                                          <div
                                            key={k}
                                            id={`fn-${cleanKey}`}
                                            className="flex gap-2 p-1.5 rounded-none transition-all duration-300"
                                          >
                                            <span className="font-mono text-teal-800 font-bold shrink-0">
                                              [注{v.label || cleanKey}]
                                            </span>
                                            <span>{noteText}</span>
                                          </div>
                                        );
                                      })}
                                    </div>
                                  </div>
                                )}
                            </div>

                            <div className="border-t border-neutral-200 pt-4 mt-12 flex items-center justify-between text-[11px] font-mono text-neutral-400 select-none">
                              <span>
                                字数: ~
                                {(activeIsRef || activeIsNav
                                  ? activeChapter.markdown || ''
                                  : activeChapter.translatedMarkdown || activeChapter.markdown || ''
                                ).length}{' '}
                                字符
                              </span>
                              <span>- {selectedChapterIndex + 1} -</span>
                              <span>
                                注释: {Object.keys(activeChapter.internalizedFootnotes || {}).length} 条
                              </span>
                            </div>
                          </article>
                        </div>
                      </div>
                    );
                  })()}
                </div>
              )
            ) : null}

            {isRailOpen && isRailExpanded && viewMode === 'preview' && (
              <div className="order-first flex w-full md:w-[520px] shrink-0 border-r border-neutral-300 bg-neutral-50/50 flex-col min-h-0">
                <div className="p-4 border-b border-neutral-300 bg-white space-y-2 shrink-0">
                  <div className="flex items-center justify-between text-xs font-mono">
                    <span className="text-neutral-600">全书进度</span>
                    <span className="font-bold text-black">
                      {Math.round(progress)}% ({doneChapterCount}/{chapters.length} 章)
                    </span>
                    <button
                      type="button"
                      onClick={() => setIsRailExpanded(false)}
                      aria-label="收起章节目录管理"
                      title="收起章节目录管理"
                      className="p-1 border border-neutral-300 hover:border-black bg-white text-black"
                    >
                      <Minimize2 className="w-3 h-3" />
                    </button>
                  </div>
                  <div className="h-1.5 bg-neutral-200 w-full overflow-hidden">
                    <div
                      className="h-full bg-black transition-all duration-300"
                      style={{ width: `${Math.min(100, progress)}%` }}
                    />
                  </div>
                </div>
              <div className="flex-1 bg-neutral-50 p-4 overflow-y-auto custom-scrollbar">
                {chapters.length === 0 ? (
                  <div className="h-full min-h-[360px] flex flex-col items-center justify-center">
                    <LogoWatermark />
                    <p className="text-neutral-400 text-xs font-mono uppercase tracking-widest mt-4">
                      暂无章节
                    </p>
                  </div>
                ) : (
                  <div className="max-w-4xl mx-auto space-y-3">
                    <div className="flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-neutral-300">
                      <span className="text-xs font-mono font-bold uppercase tracking-wider text-black">
                        全书章节列表 ({chapters.length})
                      </span>
                      <span className="text-xs text-neutral-500">
                        通过每行策略下拉可直接调整处理方式，系统保护文件自动锁定
                      </span>
                    </div>

                    {chapters.map((chapter, idx) => {
                      const { detectedFallbacks, detectedProofreadFallbacks } =
                        chapterFallbacksMap.get(chapter.id) || {
                          detectedFallbacks: [],
                          detectedProofreadFallbacks: []
                        };
                      const hasFallbacks = detectedFallbacks.length > 0;
                      const hasProofreadFallbacks = detectedProofreadFallbacks.length > 0;

                      const isFootnoteSource = isFootnoteSourceChapter(chapter);
                      const isNavDoc = isNavDocumentChapter(chapter);
                      const isSystemProtected = isFootnoteSource || isNavDoc;
                      const isSkipped = isChapterEffectivelySkippable(chapter, config.smartSkip);
                      const isReference = isChapterEffectivelyReference(chapter, config.smartSkip);
                      const effectiveDisposition: 'translate' | 'reference' | 'skip' = isSkipped
                        ? 'skip'
                        : isReference
                          ? 'reference'
                          : 'translate';
                      const isDone =
                        !isSkipped &&
                        !isReference &&
                        !isSystemProtected &&
                        chapter.translatedMarkdown &&
                        (!config.enableProofreading || chapter.proofreadMarkdown);
                      const isPartiallyDone =
                        !isSkipped &&
                        !isReference &&
                        !isSystemProtected &&
                        (chapter.translatedMarkdown ||
                          (config.enableProofreading && chapter.proofreadMarkdown)) &&
                        (hasFallbacks || (config.enableProofreading && hasProofreadFallbacks));

                      const isSelected = selectedChapterIndex === idx;

                      const provenanceLabel =
                        chapter.classification?.stage === 'decision_model'
                          ? '决策模型'
                          : chapter.classification?.stage === 'lightweight_ai'
                            ? 'AI 识别'
                            : chapter.classification?.stage === 'user_override'
                              ? '用户'
                              : '本地规则';

                      const chapterNewGlossary =
                        config.enableGlossary && !isSkipped && !isReference && !isSystemProtected
                          ? mergeChunkGlossaries(chapter.chunkGlossaries)
                          : '';

                      return (
                        <div
                          key={chapter.id}
                          data-testid="chapter-row"
                          onClick={() => setSelectedChapterIndex(idx)}
                          className={`border rounded-none p-4 transition-colors cursor-pointer ${
                            isSelected
                              ? 'border-black bg-white'
                              : isFootnoteSource
                              ? 'bg-amber-50/50 border-amber-300'
                              : isNavDoc
                                ? 'bg-sky-50/40 border-sky-300'
                                : isSkipped
                                  ? 'bg-neutral-100 border-neutral-300'
                                  : isReference
                                    ? 'bg-sky-50/40 border-sky-300'
                                    : isPartiallyDone
                                      ? 'bg-amber-50/70 border-amber-300'
                                      : 'bg-white border-neutral-300 hover:border-black'
                          }`}
                        >
                          <div className="flex flex-wrap items-center justify-between gap-3">
                            <div className="flex items-start gap-3 min-w-0 flex-1">
                              <span className="font-mono text-xs text-neutral-400 font-bold w-6 shrink-0 pt-0.5">
                                {String(idx + 1).padStart(2, '0')}
                              </span>
                              <div className="min-w-0 flex-1">
                                <div className="flex flex-wrap items-center gap-2">
                                  <button
                                    type="button"
                                    onClick={() => {
                                      setSelectedChapterIndex(idx);
                                      setViewMode('preview');
                                    }}
                                    className={`font-mono text-sm text-left truncate hover:underline ${
                                      isSkipped
                                        ? 'text-neutral-600'
                                        : isPartiallyDone
                                          ? 'text-amber-900 font-bold'
                                          : isDone
                                            ? 'text-black font-bold'
                                            : 'text-black font-semibold'
                                    }`}
                                  >
                                    {chapter.title || chapter.fileName || '未命名章节'}
                                  </button>
                                  {isPartiallyDone && (
                                    <span className="inline-flex items-center gap-1 px-1.5 py-0.5 bg-amber-100 border border-amber-300 text-[10px] font-mono font-bold text-amber-900">
                                      <AlertTriangle className="w-3 h-3" />
                                      <span>存在失败片段</span>
                                    </span>
                                  )}
                                </div>

                                <div className="flex flex-wrap gap-1.5 mt-1.5 text-[11px] font-mono">
                                  {isFootnoteSource ? (
                                    <span
                                      className="px-2 py-0.5 bg-amber-50 border border-amber-300 text-amber-900"
                                      title={chapter.classification?.reason}
                                    >
                                      系统注释源文件 · 0偏移保护
                                    </span>
                                  ) : isNavDoc ? (
                                    <span
                                      className="px-2 py-0.5 bg-sky-50 border border-sky-300 text-sky-900"
                                      title={chapter.classification?.reason}
                                    >
                                      系统导航目录 · 仅用于阅读器目录
                                    </span>
                                  ) : isSkipped ? (
                                    <span className="px-2 py-0.5 bg-white border border-neutral-300 text-neutral-600">
                                      已跳过
                                    </span>
                                  ) : isReference ? (
                                    <span className="px-2 py-0.5 bg-sky-50 border border-sky-300 text-sky-900 font-bold">
                                      保持原文
                                    </span>
                                  ) : (
                                    <>
                                      <span
                                        className={`px-2 py-0.5 border ${
                                          chapter.translatedMarkdown
                                            ? detectedFallbacks.length > 0
                                              ? 'bg-amber-100 text-amber-900 border-amber-300 font-bold'
                                              : 'bg-black text-white border-black font-bold'
                                            : 'bg-neutral-100 text-neutral-700 border-neutral-300'
                                        }`}
                                      >
                                        {chapter.translatedMarkdown
                                          ? detectedFallbacks.length > 0
                                            ? `已翻译 (${detectedFallbacks.length} 处回退)`
                                            : '已翻译'
                                          : '未翻译'}
                                      </span>
                                      {config.enableProofreading && (
                                        <span
                                          className={`px-2 py-0.5 border ${
                                            chapter.proofreadMarkdown
                                              ? detectedProofreadFallbacks.length > 0
                                                ? 'bg-amber-100 text-amber-900 border-amber-300 font-bold'
                                                : 'bg-neutral-800 text-white border-neutral-800'
                                              : 'bg-neutral-100 text-neutral-600 border-neutral-300'
                                          }`}
                                        >
                                          {chapter.proofreadMarkdown
                                            ? detectedProofreadFallbacks.length > 0
                                              ? `已润色 (${detectedProofreadFallbacks.length} 处回退)`
                                              : '已润色'
                                            : '未润色'}
                                        </span>
                                      )}
                                    </>
                                  )}

                                  {chapter.internalizedFootnotes &&
                                    Object.keys(chapter.internalizedFootnotes).length > 0 && (
                                      <span className="px-2 py-0.5 bg-teal-50 text-teal-900 border border-teal-300">
                                        {Object.keys(chapter.internalizedFootnotes).length} 条内嵌注释
                                      </span>
                                    )}

                                  {chapter.classification && !isSystemProtected && (
                                    <span
                                      className="px-2 py-0.5 bg-white border border-neutral-200 text-neutral-600"
                                      title={chapter.classification.reason}
                                    >
                                      {provenanceLabel}：{chapter.classification.category}
                                    </span>
                                  )}
                                </div>
                              </div>
                            </div>

                            <div className="flex flex-wrap items-center gap-2 text-xs font-mono shrink-0">
                              <select
                                aria-label={`设置章节 ${chapter.title || idx + 1} 处理策略`}
                                onClick={(e) => e.stopPropagation()}
                                value={effectiveDisposition}
                                disabled={isSystemProtected || isWorking}
                                onChange={(e) =>
                                  setChapterDisposition(
                                    idx,
                                    e.target.value as 'translate' | 'reference' | 'skip'
                                  )
                                }
                                className={`px-2.5 py-1.5 border border-neutral-300 focus:border-black bg-white text-black outline-none ${
                                  isSystemProtected || isWorking
                                    ? 'opacity-50 cursor-not-allowed bg-neutral-100'
                                    : 'cursor-pointer'
                                }`}
                              >
                                <option value="translate">正常翻译</option>
                                <option value="reference">保留原文</option>
                                <option value="skip">跳过不导出</option>
                              </select>

                              {isSystemProtected && (
                                <span className="px-2 py-1 bg-white border border-amber-300 text-amber-900">
                                  已锁定
                                </span>
                              )}



                              {!isSystemProtected && !isSkipped && !isReference && (
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    chapter.fallbackChunks = detectedFallbacks;
                                    chapter.fallbackProofreadChunks = detectedProofreadFallbacks;
                                    const sourceChunks = splitTextIntoChunks(
                                      chapter.markdown || '',
                                      resolveTranslationChunkLength(config.enableProofreading)
                                    );
                                    if (
                                      !chapter.translatedChunks ||
                                      chapter.translatedChunks.length !== sourceChunks.length
                                    ) {
                                      chapter.translatedChunks = new Array(sourceChunks.length).fill(null);
                                      chapter.chunkGlossaries = new Array(sourceChunks.length).fill('');
                                    }
                                    handleRetryChapter(idx);
                                  }}
                                  disabled={
                                    status !== AppStatus.IDLE &&
                                    status !== AppStatus.ERROR &&
                                    status !== AppStatus.COMPLETED &&
                                    status !== AppStatus.PAUSED
                                  }
                                  className={`px-2.5 py-1.5 border transition-colors disabled:opacity-40 ${
                                    hasFallbacks
                                      ? 'bg-amber-600 hover:bg-amber-700 text-white border-amber-600 font-bold'
                                      : 'bg-white hover:border-black text-neutral-700 hover:text-black border-neutral-300'
                                  }`}
                                >
                                  {hasFallbacks ? `重试 (${detectedFallbacks.length})` : '重译'}
                                </button>
                              )}
                            </div>
                          </div>

                          {chapterNewGlossary && (
                            <div className="mt-3 pt-3 border-t border-neutral-200">
                              <details className="cursor-pointer" onClick={(e) => e.stopPropagation()}>
                                <summary className="text-[11px] font-mono text-neutral-500 hover:text-black uppercase tracking-wider focus:outline-none">
                                  查看本章提取术语
                                </summary>
                                <div className="mt-2 text-[11px] font-mono text-neutral-700 bg-neutral-50 p-2.5 border border-neutral-200 whitespace-pre-wrap leading-relaxed">
                                  {chapterNewGlossary}
                                </div>
                              </details>
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
              </div>
            )}

            {viewMode === 'audit' ? (
              <div className="flex-1 overflow-y-auto custom-scrollbar flex flex-col">
                <QualityAuditPanel
                  summary={qualityAuditSummary}
                  hasTranslatedContent={hasTranslatedContent}
                  isBusy={isWorking}
                  ignoredTermCount={ignoredAuditTerms.length}
                  ignoredIssueCount={ignoredAuditIssueIds.length}
                  isDecisionModelConfigured={isDecisionConfigured}
                  decisionModelName={decisionModelName}
                  onOpenSettings={() => openSettings('api')}
                  onRestoreClearedIssue={(issue) =>
                    setRestoredAuditIssueIds((prev) =>
                      prev.includes(issue.id) ? prev : [...prev, issue.id]
                    )
                  }
                  onCleanAllProtocolTags={handleCleanAllProtocolTags}
                  onCleanSingleProtocolTag={handleCleanSingleProtocolTag}
                  onRetranslateIssue={handleRetranslateAuditIssue}
                  onRetranslateAllIssues={handleRetranslateAllAuditIssues}
                  onSaveManualEdit={handleSaveAuditManualEdit}
                  onIgnoreIssue={(issue) =>
                    setIgnoredAuditIssueIds((prev) =>
                      prev.includes(issue.id) ? prev : [...prev, issue.id]
                    )
                  }
                  onIgnoreTerm={(term) => {
                    const lower = term.trim().toLowerCase();
                    if (!lower) return;
                    setIgnoredAuditTerms((prev) => (prev.includes(lower) ? prev : [...prev, lower]));
                  }}
                  onResetIgnores={() => {
                    setIgnoredAuditTerms([]);
                    setIgnoredAuditIssueIds([]);
                    setRestoredAuditIssueIds([]);
                  }}
                  onJumpToChapter={(chapterIndex) => {
                    setSelectedChapterIndex(chapterIndex);
                    setViewMode('preview');
                  }}
                />
              </div>
            ) : viewMode === 'glossary' ? (
              <div className="flex-1 bg-neutral-50 p-4 md:p-6 overflow-y-auto custom-scrollbar">
                <div className="max-w-4xl mx-auto space-y-4">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <h2 className="text-black font-mono text-base uppercase tracking-widest font-bold">
                      全书术语库
                    </h2>
                    <div className="flex flex-wrap items-center gap-2 text-xs font-mono">
                      <button
                        type="button"
                        onClick={handleManualSyncGlossary}
                        disabled={isWorking}
                        className="px-3 py-1.5 border border-neutral-300 hover:border-black bg-white text-neutral-700 hover:text-black inline-flex items-center gap-1.5 disabled:opacity-50"
                        title="将最新修改的术语译法批量同步到前面已翻译的章节"
                      >
                        <ArrowLeftRight className="w-3.5 h-3.5" />
                        <span>应用到已译文</span>
                      </button>

                      <button
                        type="button"
                        onClick={() => optimizeGlossary()}
                        disabled={isCleaningGlossary || isWorking}
                        className={`px-3 py-1.5 border inline-flex items-center gap-1.5 transition-colors disabled:opacity-50 ${
                          isCleaningGlossary
                            ? 'bg-black text-white border-black'
                            : 'bg-white text-neutral-700 hover:text-black border-neutral-300 hover:border-black'
                        }`}
                        title="使用 AI 去重并精简词条"
                      >
                        {isCleaningGlossary ? (
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        ) : (
                          <Filter className="w-3.5 h-3.5" />
                        )}
                        <span>{isCleaningGlossary ? '正在精简...' : '精简词条'}</span>
                      </button>

                      <button
                        type="button"
                        onClick={handleToggleBulkEdit}
                        className="px-3 py-1.5 border border-neutral-300 hover:border-black bg-white text-neutral-700 hover:text-black inline-flex items-center gap-1.5"
                      >
                        {isBulkEdit ? (
                          <Table className="w-3.5 h-3.5" />
                        ) : (
                          <FileText className="w-3.5 h-3.5" />
                        )}
                        <span>{isBulkEdit ? '表格视图' : '纯文本编辑'}</span>
                      </button>

                      <button
                        type="button"
                        onClick={() =>
                          isBulkEdit
                            ? handleUpdateGlossary(liveGlossary)
                            : handleSaveGlossaryMap()
                        }
                        disabled={isWorking || !isGlossaryDirty}
                        className={`px-3 py-1.5 border font-bold inline-flex items-center gap-1.5 transition-colors ${
                          isGlossaryDirty && !isWorking
                            ? 'bg-black hover:bg-neutral-800 text-white border-black'
                            : 'bg-neutral-100 text-neutral-500 border-neutral-300 cursor-not-allowed'
                        }`}
                      >
                        <Save className="w-3.5 h-3.5" />
                        <span>{isGlossaryDirty ? '保存修改' : '已保存'}</span>
                      </button>
                    </div>
                  </div>

                  <div className="bg-white border border-neutral-300">
                    {isBulkEdit ? (
                      <div className="p-4 space-y-2">
                        <div className="text-xs text-neutral-500 font-mono">
                          每行一条，格式：原文 = 译文（或 原文: 译文）
                        </div>
                        <textarea
                          value={liveGlossary}
                          onChange={(e) => updateLiveGlossary(e.target.value)}
                          disabled={isWorking}
                          rows={14}
                          placeholder={'每行一条，格式：原文 = 译文\n例如：Hikikomori = 蛰居族'}
                          className="w-full p-3 border border-neutral-300 focus:border-black outline-none font-mono text-xs text-neutral-900 bg-white custom-scrollbar disabled:opacity-50"
                        />
                      </div>
                    ) : (
                      (() => {
                        const orderedEntries = orderGlossaryEntriesCoreFirst(glossaryEntries);
                        const coreCount = orderedEntries.filter(isGlossaryEntryCore).length;
                        const chunkCount = orderedEntries.length - coreCount;
                        const trimmedQuery = glossarySearch.trim();
                        const q = trimmedQuery ? normalizeGlossaryKey(trimmedQuery) : '';
                        const filteredEntries = q
                          ? orderedEntries.filter(({ key, value }) => {
                              const parsed = parseGlossaryValue(value);
                              return (
                                normalizeGlossaryKey(key).includes(q) ||
                                normalizeGlossaryKey(parsed).includes(q)
                              );
                            })
                          : orderedEntries;
                        const filteredCore = filteredEntries.filter(isGlossaryEntryCore);
                        const filteredChunk = filteredEntries.filter((e) => !isGlossaryEntryCore(e));

                        const renderGlossaryRow = (entry: GlossaryEntry) => {
                          const { key, value } = entry;
                          const parsed = parseGlossaryValue(value);
                          const isEditingKey = editingTermKey?.origKey === key;
                          const isCore = isGlossaryEntryCore(entry);
                          return (
                            <tr key={key} className="hover:bg-neutral-50 transition-colors align-top">
                              <td className="p-2">
                                <div className="flex items-center gap-2">
                                  <input
                                    type="text"
                                    value={isEditingKey ? editingTermKey.draft : key}
                                    onFocus={() => setEditingTermKey({ origKey: key, draft: key })}
                                    onChange={(e) =>
                                      setEditingTermKey({ origKey: key, draft: e.target.value })
                                    }
                                    onBlur={() => {
                                      if (editingTermKey && editingTermKey.origKey === key) {
                                        commitTermKeyRename(key, editingTermKey.draft);
                                      }
                                    }}
                                    onKeyDown={(e) => {
                                      if (e.key === 'Enter') {
                                        e.currentTarget.blur();
                                      } else if (e.key === 'Escape') {
                                        setEditingTermKey(null);
                                      }
                                    }}
                                    disabled={isWorking}
                                    className="w-full min-w-0 bg-transparent px-2 py-1 text-black outline-none border border-transparent hover:border-neutral-300 focus:border-black font-mono text-xs font-semibold disabled:opacity-50"
                                  />
                                  {isCore ? (
                                    <span
                                      title="核心术语 · 常驻系统前缀 · 仅向后追加以维护前缀缓存"
                                      className="shrink-0 px-1.5 py-0.5 text-[10px] font-mono bg-black text-white leading-none"
                                    >
                                      核心
                                    </span>
                                  ) : (
                                    <span
                                      title="局部术语 · 仅在命中对应分片时注入，不占系统前缀"
                                      className="shrink-0 px-1.5 py-0.5 text-[10px] font-mono border border-neutral-300 bg-neutral-100 text-neutral-600 leading-none"
                                    >
                                      局部
                                    </span>
                                  )}
                                </div>
                              </td>
                              <td className="p-2">
                                <input
                                  type="text"
                                  value={parsed}
                                  onChange={(e) => handleUpdateTermTarget(key, e.target.value)}
                                  disabled={isWorking}
                                  className="w-full bg-transparent px-2 py-1 text-neutral-800 focus:text-black outline-none border border-transparent hover:border-neutral-300 focus:border-black font-mono text-xs disabled:opacity-50"
                                />
                              </td>
                              <td className="p-2 text-right">
                                <button
                                  type="button"
                                  onClick={() => handleDeleteTerm(key)}
                                  disabled={isWorking}
                                  aria-label={`删除术语 ${key}`}
                                  title="删除术语"
                                  className="p-1 text-neutral-400 hover:text-red-600 transition-colors disabled:opacity-30"
                                >
                                  <X className="w-3.5 h-3.5" />
                                </button>
                              </td>
                            </tr>
                          );
                        };

                        return (
                          <>
                            <div className="p-3 border-b border-neutral-200 bg-neutral-50 flex flex-wrap items-center justify-between gap-3 text-xs">
                              <div className="flex items-center gap-2 font-mono text-neutral-600">
                                <span>
                                  {orderedEntries.length} 条术语 · {coreCount} 核心 · {chunkCount} 局部
                                </span>
                                <button
                                  type="button"
                                  onClick={() => setShowGlossaryHelp((prev) => !prev)}
                                  className="px-1.5 py-0.5 border border-neutral-300 bg-white text-neutral-700 hover:border-black"
                                >
                                  说明
                                </button>
                              </div>
                              <div className="relative w-full sm:w-64">
                                <Search className="w-3.5 h-3.5 absolute left-2.5 top-1/2 -translate-y-1/2 text-neutral-400" />
                                <input
                                  type="text"
                                  placeholder="搜索原文或统一译法..."
                                  value={glossarySearch}
                                  onChange={(e) => setGlossarySearch(e.target.value)}
                                  className="w-full bg-white border border-neutral-300 focus:border-black pl-8 pr-3 py-1.5 text-xs text-black outline-none font-mono"
                                />
                              </div>
                            </div>

                            {showGlossaryHelp && (
                              <div className="px-4 py-2.5 bg-neutral-100 border-b border-neutral-200 text-xs text-neutral-700">
                                核心术语常驻系统提示词前缀并仅向后追加，以最大化命中接口缓存；局部术语仅在章节命中对应词汇时注入。
                              </div>
                            )}

                            <div className="overflow-x-auto">
                              <table className="w-full text-left border-collapse text-xs min-w-[480px]">
                                <thead>
                                  <tr className="border-b border-neutral-200 font-mono text-neutral-500">
                                    <th className="p-3 font-bold w-1/2">原文词汇</th>
                                    <th className="p-3 font-bold w-1/2">统一译法</th>
                                    <th className="p-3 w-10"></th>
                                  </tr>
                                </thead>
                                <tbody className="divide-y divide-neutral-200">
                                  {filteredCore.map(renderGlossaryRow)}
                                  {filteredCore.length > 0 && filteredChunk.length > 0 && (
                                    <tr
                                      key="__glossary_tier_divider__"
                                      className="bg-neutral-50 border-y border-neutral-300"
                                    >
                                      <td
                                        colSpan={3}
                                        className="px-3 py-1.5 text-[11px] font-mono text-neutral-500"
                                      >
                                        局部术语 ({filteredChunk.length}) · 仅按分片命中注入，不占系统前缀缓存
                                      </td>
                                    </tr>
                                  )}
                                  {filteredChunk.map(renderGlossaryRow)}
                                  {orderedEntries.length === 0 && (
                                    <tr>
                                      <td
                                        colSpan={3}
                                        className="p-8 text-center text-neutral-400 font-mono text-xs"
                                      >
                                        暂无术语
                                      </td>
                                    </tr>
                                  )}
                                </tbody>
                              </table>
                            </div>

                            <div className="p-3 border-t border-neutral-200">
                              <button
                                type="button"
                                onClick={handleAddTerm}
                                disabled={isWorking}
                                className="font-mono text-xs text-neutral-700 hover:text-black inline-flex items-center gap-1.5 disabled:opacity-50"
                              >
                                <Plus className="w-3.5 h-3.5" />
                                <span>新增术语</span>
                              </button>
                            </div>
                          </>
                        );
                      })()
                    )}
                  </div>
                </div>
              </div>
            ) : null}
          </main>

          <footer className="border-t border-neutral-300 bg-neutral-50 shrink-0">
            {isLogDrawerOpen && (
              <div className="bg-black text-neutral-300 border-b border-neutral-800 flex flex-col max-h-56">
                <div className="px-4 py-2 border-b border-neutral-800 flex items-center justify-between gap-3 font-mono text-xs bg-neutral-950 select-none">
                  <div className="flex items-center gap-2 min-w-0">
                    <Terminal className="w-3.5 h-3.5 text-white shrink-0" />
                    <span className="font-bold text-white">运行日志 ({logs.length})</span>
                    {tokenStats.requestCount > 0 && (
                      <span
                        className="text-[11px] text-neutral-400 truncate hidden sm:inline tabular-nums pl-2 border-l border-neutral-700"
                        title={`总计 ${tokenStats.totalTokens.toLocaleString()} tokens（共 ${tokenStats.requestCount} 次请求）`}
                      >
                        输入 {tokenStats.promptTokens.toLocaleString()} · 缓存{' '}
                        {tokenStats.cachedTokens.toLocaleString()} (
                        {tokenStats.promptTokens > 0
                          ? Math.round((tokenStats.cachedTokens / tokenStats.promptTokens) * 100)
                          : 0}
                        %) · 输出 {tokenStats.completionTokens.toLocaleString()}
                      </span>
                    )}
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    <button
                      type="button"
                      onClick={() => setLogs([])}
                      className="text-[11px] text-neutral-400 hover:text-white px-2 py-0.5 border border-neutral-700 hover:border-neutral-500"
                    >
                      清空
                    </button>
                    <button
                      type="button"
                      onClick={() => logsEndRef.current?.scrollIntoView({ behavior: 'smooth' })}
                      className="text-[11px] text-neutral-400 hover:text-white px-2 py-0.5 border border-neutral-700 hover:border-neutral-500"
                    >
                      最新
                    </button>
                    <button
                      type="button"
                      onClick={() => setIsLogDrawerOpen(false)}
                      className="text-neutral-400 hover:text-white px-1.5 py-0.5"
                      aria-label="收起控制台"
                    >
                      收起
                    </button>
                  </div>
                </div>
                <div className="flex-1 p-3 font-mono text-xs overflow-y-auto custom-scrollbar space-y-1.5">
                  {logs.length === 0 ? (
                    <div className="py-6 text-center text-neutral-500">暂无运行记录</div>
                  ) : (
                    logs.map((log, idx) => (
                      <div
                        key={idx}
                        className={`flex gap-3 leading-relaxed ${
                          log.type === 'error'
                            ? 'text-red-400 bg-red-950/20 p-1 border-l-2 border-red-500'
                            : log.type === 'success'
                              ? 'text-emerald-400 font-semibold'
                              : log.type === 'process'
                                ? 'text-neutral-200'
                                : 'text-neutral-400'
                        }`}
                      >
                        <span className="opacity-50 shrink-0 select-none text-[10px]">
                          [{new Date(log.timestamp).toLocaleTimeString()}]
                        </span>
                        <span className="break-words">{log.message}</span>
                      </div>
                    ))
                  )}
                  <div ref={logsEndRef} />
                </div>
              </div>
            )}

            <div className="h-9 px-4 flex items-center justify-between text-xs font-mono text-neutral-600 select-none">
              <div className="flex items-center gap-2.5 min-w-0 pr-3">
                <span
                  className={`w-2 h-2 shrink-0 ${
                    isWorking
                      ? 'bg-emerald-600 animate-pulse'
                      : status === AppStatus.COMPLETED
                        ? 'bg-emerald-600'
                        : status === AppStatus.PAUSED
                          ? 'bg-amber-500'
                          : status === AppStatus.ERROR
                            ? 'bg-red-600'
                            : 'bg-neutral-400'
                  }`}
                />
                <span className="font-bold text-black shrink-0">
                  {status === AppStatus.PARSING
                    ? '解析中'
                    : status === AppStatus.TRANSLATING
                      ? '翻译中'
                      : status === AppStatus.PACKAGING
                        ? '导出中'
                        : status === AppStatus.COMPLETED
                          ? '全部完成'
                          : status === AppStatus.PAUSED
                            ? '已暂停'
                            : status === AppStatus.ERROR
                              ? '异常'
                              : '就绪'}
                </span>
                <span className="text-neutral-300 hidden sm:inline">|</span>
                <span className="hidden sm:inline shrink-0">
                  {doneChapterCount}/{chapters.length} 章 · 术语 {glossaryEntries.length} 条
                </span>
                {tokenStats.requestCount > 0 && (
                  <>
                    <span className="text-neutral-300 hidden md:inline">|</span>
                    <span className="hidden md:inline shrink-0 tabular-nums">
                      Token {formatTokenCount(tokenStats.totalTokens)} (缓存{' '}
                      {tokenStats.promptTokens > 0
                        ? Math.round((tokenStats.cachedTokens / tokenStats.promptTokens) * 100)
                        : 0}
                      %)
                    </span>
                  </>
                )}
                {logs.length > 0 && (
                  <>
                    <span className="text-neutral-300 hidden lg:inline">|</span>
                    <span className="hidden lg:inline truncate text-neutral-500">
                      {logs[logs.length - 1].message}
                    </span>
                  </>
                )}
              </div>

              <button
                type="button"
                onClick={() => setIsLogDrawerOpen((prev) => !prev)}
                className="px-2 py-0.5 border border-neutral-300 hover:border-black bg-white text-black inline-flex items-center gap-1.5 shrink-0"
              >
                <Terminal className="w-3 h-3" />
                <span>控制台 ({logs.length})</span>
                {isLogDrawerOpen ? (
                  <ChevronDown className="w-3 h-3" />
                ) : (
                  <ChevronUp className="w-3 h-3" />
                )}
              </button>
            </div>
          </footer>
        </div>
      )}

      <SettingsPanel
        isOpen={isSettingsOpen}
        onClose={() => setIsSettingsOpen(false)}
        config={config}
        setConfig={setConfig}
        disabled={isWorking}
        detectedLanguageInfo={detectedLanguageInfo}
        initialTab={settingsInitialTab}
      />

      {previewChapter && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 md:p-10 bg-black/80 backdrop-blur-sm">
          <div className="bg-white w-full max-w-4xl h-[90vh] flex flex-col rounded-none overflow-hidden border border-black">
            <div className="bg-black px-6 py-4 flex items-center justify-between border-b border-black">
              <div className="flex items-center gap-3 min-w-0 pr-4">
                <Info className="w-5 h-5 text-white shrink-0" />
                <h2 className="text-sm md:text-base font-mono uppercase tracking-widest font-bold text-white truncate">
                  章节原文预览 · {previewChapter.title || previewChapter.fileName}
                </h2>
              </div>
              <button
                type="button"
                onClick={() => setPreviewChapter(null)}
                aria-label="关闭原文预览"
                className="p-2 hover:bg-neutral-800 rounded-none transition-colors text-neutral-400 hover:text-white border border-transparent hover:border-white/20 shrink-0"
              >
                <X className="w-6 h-6" />
              </button>
            </div>
            <div className="flex-1 overflow-y-auto p-8 md:p-12 font-sans text-black leading-relaxed bg-white">
              <div className="max-w-2xl mx-auto">
                {previewChapter.content && /<[a-z][\s\S]*>/i.test(previewChapter.content) ? (
                  <EpubFinishedPreview
                    chapter={previewChapter}
                    displayMode="source"
                    bookCssTexts={bookCssTexts}
                    opfDir={getSession().getBookMetadata().opfDir}
                    persistence={persistenceService.current}
                  />
                ) : (
                  <div className="markdown-body prose prose-stone prose-lg max-w-none">
                    <ReactMarkdown
                      components={{
                        img: ({ src, alt }) => (
                          <MarkdownImage
                            src={src}
                            alt={alt}
                            chapterPath={previewChapter.fileName}
                            persistence={persistenceService.current}
                          />
                        )
                      }}
                    >
                      {formatMarkdownForPreview(
                        previewChapter.markdown || '',
                        previewChapter.internalizedFootnotes,
                        undefined
                      )}
                    </ReactMarkdown>
                  </div>
                )}
              </div>
            </div>
            <div className="bg-white px-6 py-4 flex items-center justify-center border-t border-black text-black font-mono text-[10px] uppercase tracking-widest font-bold">
              此为按原书样式渲染的 EPUB 章节原文。
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default App;
