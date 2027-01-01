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
import LandingAtelier from './components/LandingAtelier';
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
  DEFAULT_EXPORT_VERSION,
  loadApiProfileStore,
  getActiveProfile,
  hasStoredDefaultExportVersion,
  hasValidApiProfileStore,
  loadDecisionModelConfig,
  loadDefaultExportVersion,
  normalizeExportVersion,
  saveDecisionModelConfig,
  saveDefaultExportVersion,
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
  getExportVariantById,
  getExportVersionLabel,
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
  enableGlossary: true,
  defaultExportVersion: DEFAULT_EXPORT_VERSION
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
        const localDefaultExportVersion = loadDefaultExportVersion();
        const hasStoredExportPref = hasStoredDefaultExportVersion();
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
              decisionModel: localDecisionModelConfig,
              defaultExportVersion: hasStoredExportPref
                ? localDefaultExportVersion
                : normalizeExportVersion(session.config?.defaultExportVersion)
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
              decisionModel: localDecisionModelConfig,
              defaultExportVersion: localDefaultExportVersion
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
    if (!decisionModelInitDoneRef.current || !config.defaultExportVersion) return;
    saveDefaultExportVersion(normalizeExportVersion(config.defaultExportVersion));
  }, [config.defaultExportVersion]);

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
    const exportVersion = normalizeExportVersion(sessionConfig.defaultExportVersion);

    if (exportVersion === 'all_zip') {
      addLog(`Recompiling all ${EXPORT_VARIANTS.length} EPUB variants...`, 'process');
      setExportNotification({
        type: 'process',
        message: `正在编译并打包全版本合集 (0/${EXPORT_VARIANTS.length})，请稍候...`
      });

      try {
        const ctx = await prepareEpubExportContext(
          { kind: 'all' },
          { chaptersList, sessionConfig, fileName }
        );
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
          bookSession.getBookMetadata().bookStyleRoles
        );

        const bundleInput: Record<string, [Uint8Array, { level: 0 }]> = {};
        for (const item of variantResults) {
          const epubFileName = `${ctx.baseName}${item.suffix}.epub`;
          bundleInput[epubFileName] = [item.data, { level: 0 }];
        }
        const bundleBytes = zipSync(bundleInput, { level: 0 });
        const zipBlob = new Blob([bundleBytes.slice()], { type: 'application/zip' });

        const downloadFileName = `${ctx.baseName}【TransLit-全版本合集】.zip`;
        const { success: triggered, url } = triggerFileDownload(zipBlob, downloadFileName);
        bookSession.setStatus(AppStatus.COMPLETED);
        addLog(`合集导出成功：${downloadFileName}`, 'success');
        if (triggered) {
          setExportNotification({
            type: 'success',
            message: `《${downloadFileName}》导出成功，已包含全部 ${EXPORT_VARIANTS.length} 个版本！`,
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
      return;
    }

    const variant = getExportVariantById(exportVersion);
    addLog(`Recompiling EPUB (${variant.editionLabel}·${variant.label})...`, 'process');
    setExportNotification({
      type: 'process',
      message: `正在编译并导出《${variant.editionLabel}·${variant.label}》，请稍候...`
    });

    try {
      const ctx = await prepareEpubExportContext(
        { kind: 'single', mode: variant.mode, wereadMode: variant.wereadMode },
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
        variant.mode,
        variant.wereadMode,
        bookSession.getBookMetadata().bookStyleRoles
      );

      const downloadFileName = `${ctx.baseName}${variant.suffix}.epub`;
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
        await rebuildEpub(bookSession.getChapters(), bookSession.getConfig(), currentFile.name);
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

  const handleDefaultDownload = () => {
    const exportVersion = normalizeExportVersion(config.defaultExportVersion);
    if (exportVersion === 'all_zip') {
      return handleDownloadAllZip();
    }
    const variant = getExportVariantById(exportVersion);
    return handleDownloadWithMode(variant.mode, variant.wereadMode);
  };

  const handleMainActionClick = () => {
    const text = getActionText();
    if (text === '重新导出') {
      handleDefaultDownload();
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
  const decisionModelName =
    config.decisionModel?.modelName ||
    (config.decisionModel?.provider === 'jev' ? 'jev-latest' : 'gemini-decision-2');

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
  const activeDefaultExportVersion = normalizeExportVersion(config.defaultExportVersion);
  const defaultExportLabel = getExportVersionLabel(activeDefaultExportVersion);

  const renderExportDropdownMenu = () =>
    isDownloadDropdownOpen && (
      <div className="absolute right-0 mt-1.5 w-64 bg-white border border-[#0A0A0A] z-50 py-1.5 text-xs divide-y divide-[#E5E5E5]">
        {[
          { wereadMode: true, title: '微信读书专版', recommended: true },
          { wereadMode: false, title: '通用电子版', recommended: false }
        ].map((group) => {
          const groupVariants = EXPORT_VARIANTS.filter((v) => v.wereadMode === group.wereadMode);
          return (
            <div key={group.title} className="py-1 first:pt-0">
              <div className="px-4 py-1.5 text-[11px] flex items-center justify-between text-[#595959]">
                <span className="font-medium text-[#3A3A3A]">{group.title}</span>
                {group.recommended && (
                  <span className="text-[10px] font-medium text-[#0A0A0A] tracking-wider">
                    推荐
                  </span>
                )}
              </div>
              {groupVariants.map((variant) => (
                <button
                  key={`${variant.wereadMode}-${variant.mode}`}
                  type="button"
                  onClick={() => handleDownloadWithMode(variant.mode, variant.wereadMode)}
                  className="w-full text-left px-4 py-2 hover:bg-[#F5F5F5] transition-colors text-[#0A0A0A] flex items-center justify-between gap-2"
                >
                  <span>{variant.label}</span>
                  {activeDefaultExportVersion === variant.id && (
                    <span className="text-[10px] font-medium px-1.5 py-0.5 bg-[#0A0A0A] text-white leading-none shrink-0">
                      默认
                    </span>
                  )}
                </button>
              ))}
            </div>
          );
        })}
        <div className="pt-1">
          <button
            type="button"
            onClick={handleDownloadAllZip}
            className="w-full text-left px-4 py-2.5 hover:bg-[#F5F5F5] transition-colors font-medium text-[#0A0A0A] flex items-center justify-between gap-2"
          >
            <span>打包下载全 6 版本 (.zip)</span>
            <span className="inline-flex items-center gap-1.5 shrink-0">
              {activeDefaultExportVersion === 'all_zip' && (
                <span className="text-[10px] font-medium px-1.5 py-0.5 bg-[#0A0A0A] text-white leading-none">
                  默认
                </span>
              )}
              <Download className="w-3.5 h-3.5 text-[#595959]" />
            </span>
          </button>
        </div>
      </div>
    );

  return (
    <div className="flex flex-col h-full bg-[#F5F5F5] text-[#0A0A0A] overflow-hidden">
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
        <LandingAtelier
          apiConfigured={Boolean(config.apiKey)}
          apiStatusLabel={apiStatusLabel}
          sourceLanguageSummaryLabel={sourceLanguageSummaryLabel}
          strategyLabel={strategyLabel}
          enableGlossary={config.enableGlossary}
          smartSkip={config.smartSkip}
          isDecisionConfigured={isDecisionConfigured}
          decisionModelName={decisionModelName}
          isWorking={isWorking}
          exportNotification={exportNotification}
          onDismissNotification={() => setExportNotification(null)}
          onOpenSettings={openSettings}
          onFileSelect={handleFileSelect}
        />
      ) : (
        <div className="flex-1 flex flex-col min-h-0 bg-[#F5F5F5]">
          {/* Workspace Top Bar */}
          <header className="h-14 px-4 md:px-6 bg-white border-b border-[#0A0A0A] flex items-center justify-between gap-4 shrink-0 z-20">
            {/* Zone 1: Book Title & Switch */}
            <div className="flex items-center gap-3 min-w-0">
              <img
                src={logoUrl}
                alt="TransLit Logo"
                className="w-6 h-6 object-contain shrink-0 opacity-90"
              />
              <span
                className="font-serif text-[17px] font-medium text-[#0A0A0A] truncate max-w-[140px] sm:max-w-[240px]"
                title={currentFile.name}
              >
                {currentFile.name.replace(/\.epub$/i, '')}
              </span>
              {!isWorking &&
                (showConfirmReset ? (
                  <div className="flex items-center gap-1.5 border border-[#BDBDBD] bg-[#F5F5F5] px-2 py-0.5 text-[11px] shrink-0">
                    <button
                      type="button"
                      onClick={handleReset}
                      className="px-2 py-0.5 bg-[#0A0A0A] text-white font-medium hover:bg-[#0A0A0A] transition-colors whitespace-nowrap"
                    >
                      确认换书
                    </button>
                    <button
                      type="button"
                      onClick={() => setShowConfirmReset(false)}
                      className="px-1.5 py-0.5 text-[#3A3A3A] hover:text-[#0A0A0A] whitespace-nowrap"
                    >
                      取消
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    onClick={() => (hasTranslatedContent ? setShowConfirmReset(true) : handleReset())}
                    className="px-2.5 py-1 border border-[#CCCCCC] hover:border-[#0A0A0A] bg-white text-xs text-[#3A3A3A] hover:text-[#0A0A0A] shrink-0 transition-colors whitespace-nowrap"
                  >
                    换书
                  </button>
                ))}
              {restoredSession && status !== AppStatus.TRANSLATING && (
                <span className="hidden xl:inline text-[11px] text-[#595959] shrink-0 whitespace-nowrap">
                  · 已恢复进度
                </span>
              )}
            </div>

            {/* Zone 2: Editorial Underline Workspace Tabs */}
            <nav
              aria-label="工作区视图切换"
              className="hidden md:flex items-center h-full gap-7 text-[13px]"
            >
              <button
                type="button"
                onClick={() => setViewMode('preview')}
                className={`h-full border-b-2 transition-colors inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 ${
                  viewMode === 'preview'
                    ? 'border-[#0A0A0A] text-[#0A0A0A] font-medium'
                    : 'border-transparent text-[#595959] hover:text-[#0A0A0A]'
                }`}
              >
                <BookOpen className="w-3.5 h-3.5 stroke-[1.75]" />
                <span>排版预览</span>
              </button>

              {config.enableGlossary && (
                <button
                  type="button"
                  onClick={() => setViewMode('glossary')}
                  className={`h-full border-b-2 transition-colors inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 tabular-nums ${
                    viewMode === 'glossary'
                      ? 'border-[#0A0A0A] text-[#0A0A0A] font-medium'
                      : 'border-transparent text-[#595959] hover:text-[#0A0A0A]'
                  }`}
                >
                  <Tag className="w-3.5 h-3.5 stroke-[1.75]" />
                  <span>全书术语库 ({glossaryEntries.length})</span>
                </button>
              )}

              <button
                type="button"
                onClick={() => setViewMode('audit')}
                className={`h-full border-b-2 transition-colors inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 tabular-nums ${
                  viewMode === 'audit'
                    ? 'border-[#0A0A0A] text-[#0A0A0A] font-medium'
                    : 'border-transparent text-[#595959] hover:text-[#0A0A0A]'
                }`}
              >
                <FileCheck className="w-3.5 h-3.5 stroke-[1.75]" />
                <span>质量检查</span>
                {hasTranslatedContent && (
                  <span
                    className={`font-mono text-[11px] font-medium ${
                      qualityAuditSummary.totalIssues === 0
                        ? 'text-[#0A0A0A]'
                        : 'text-[#0A0A0A]'
                    }`}
                  >
                    ({qualityAuditSummary.totalIssues})
                  </span>
                )}
              </button>
            </nav>

            {/* Zone 3: Settings & Primary Action */}
            <div className="flex items-center gap-2.5 shrink-0 relative">
              <button
                type="button"
                onClick={() => openSettings('api')}
                aria-label="设置"
                className="h-9 px-3 border border-[#BDBDBD] hover:border-[#0A0A0A] bg-white hover:bg-[#F5F5F5] text-xs font-medium text-[#0A0A0A] inline-flex items-center gap-1.5 transition-colors whitespace-nowrap shrink-0"
              >
                <Settings className="w-3.5 h-3.5 text-[#3A3A3A]" />
                <span className="hidden sm:inline">设置</span>
              </button>

              {status === AppStatus.TRANSLATING || status === AppStatus.PARSING ? (
                <button
                  type="button"
                  onClick={handlePause}
                  className="h-9 px-4 bg-white hover:bg-[#0A0A0A] text-[#0A0A0A] hover:text-white border border-[#0A0A0A] text-xs font-medium tracking-wide inline-flex items-center gap-1.5 transition-colors whitespace-nowrap shrink-0"
                >
                  <Pause className="w-3.5 h-3.5" />
                  <span>暂停翻译</span>
                </button>
              ) : status === AppStatus.PACKAGING || isPackagingBilingual ? (
                <button
                  type="button"
                  disabled
                  className="h-9 px-4 bg-[#0A0A0A] text-white text-xs font-medium tracking-wide inline-flex items-center gap-1.5 opacity-60 cursor-not-allowed whitespace-nowrap shrink-0"
                >
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  <span>正在打包...</span>
                </button>
              ) : (
                <div className="relative" ref={downloadDropdownRef}>
                  {isReadyToExport ? (
                    <div className="inline-flex h-9 bg-[#0A0A0A] divide-x divide-[#FFFFFF]/20">
                      <button
                        type="button"
                        onClick={handleDefaultDownload}
                        title={`默认下载：${defaultExportLabel}`}
                        className="h-full px-4 bg-[#0A0A0A] hover:bg-[#262626] text-white text-xs font-medium tracking-wide inline-flex items-center gap-1.5 whitespace-nowrap transition-colors"
                      >
                        <Download className="w-3.5 h-3.5" />
                        <span>导出电子书</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => setIsDownloadDropdownOpen((prev) => !prev)}
                        aria-label="选择导出版本"
                        className="h-full px-2.5 bg-[#0A0A0A] hover:bg-[#262626] text-white flex items-center justify-center transition-colors"
                      >
                        <ChevronDown className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  ) : hasTranslatedContent || downloadUrl ? (
                    <div className="inline-flex h-9 bg-[#0A0A0A] divide-x divide-[#FFFFFF]/20">
                      <button
                        type="button"
                        onClick={handleMainActionClick}
                        className="h-full px-4 bg-[#0A0A0A] hover:bg-[#262626] text-white text-xs font-medium tracking-wide inline-flex items-center gap-1.5 whitespace-nowrap transition-colors"
                      >
                        <Sparkles className="w-3.5 h-3.5" />
                        <span>{actionText}</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => setIsDownloadDropdownOpen((prev) => !prev)}
                        aria-label="选择导出版本"
                        title="导出当前进度"
                        className="h-full px-2.5 bg-[#0A0A0A] hover:bg-[#262626] text-white flex items-center justify-center transition-colors"
                      >
                        <ChevronDown className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      onClick={handleMainActionClick}
                      className="h-9 px-4 bg-[#0A0A0A] hover:bg-[#262626] text-white text-xs font-medium tracking-wide inline-flex items-center gap-1.5 whitespace-nowrap transition-colors"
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

          {/* Mobile Secondary View Navigation */}
          <div className="flex md:hidden items-center gap-4 px-4 bg-[#F5F5F5] border-b border-[#D9D9D9] overflow-x-auto whitespace-nowrap shrink-0">
            <button
              type="button"
              onClick={() => {
                setViewMode('preview');
                setIsRailExpanded(false);
              }}
              className={`py-2.5 border-b-2 text-xs shrink-0 transition-colors ${
                viewMode === 'preview' && !isRailExpanded
                  ? 'border-[#0A0A0A] text-[#0A0A0A] font-medium'
                  : 'border-transparent text-[#595959]'
              }`}
            >
              排版预览
            </button>
            <button
              type="button"
              onClick={() => {
                setViewMode('preview');
                setIsRailExpanded((prev) => !prev);
              }}
              className={`py-2.5 border-b-2 text-xs shrink-0 tabular-nums transition-colors ${
                isRailExpanded
                  ? 'border-[#0A0A0A] text-[#0A0A0A] font-medium'
                  : 'border-transparent text-[#595959]'
              }`}
            >
              目录 ({chapters.length})
            </button>
            {config.enableGlossary && (
              <button
                type="button"
                onClick={() => setViewMode('glossary')}
                className={`py-2.5 border-b-2 text-xs shrink-0 tabular-nums transition-colors ${
                  viewMode === 'glossary'
                    ? 'border-[#0A0A0A] text-[#0A0A0A] font-medium'
                    : 'border-transparent text-[#595959]'
                }`}
              >
                术语 ({glossaryEntries.length})
              </button>
            )}
            <button
              type="button"
              onClick={() => setViewMode('audit')}
              className={`py-2.5 border-b-2 text-xs shrink-0 inline-flex items-center gap-1 tabular-nums transition-colors ${
                viewMode === 'audit'
                  ? 'border-[#0A0A0A] text-[#0A0A0A] font-medium'
                  : 'border-transparent text-[#595959]'
              }`}
            >
              <span>质检</span>
              {hasTranslatedContent && (
                <span className="font-mono text-[11px] text-[#0A0A0A]">
                  ({qualityAuditSummary.totalIssues})
                </span>
              )}
            </button>
          </div>

          {/* Missing ZIP Restoration Banner */}
          {isMissingZip && (
            <div className="bg-[#F5F5F5] border-b border-[#0A0A0A] px-4 md:px-6 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs text-[#262626] shrink-0">
              <div className="flex items-center gap-2">
                <AlertTriangle className="w-4 h-4 text-[#3A3A3A] shrink-0" />
                <span>当前为恢复的历史翻译进度。打包 EPUB 需要原始文件以保留内嵌图片与原书排版：</span>
              </div>
              <label className="cursor-pointer bg-[#0A0A0A] text-white px-3.5 py-1.5 hover:bg-[#262626] transition-colors font-medium text-[11px] shrink-0">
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

          {/* Export Status Notification */}
          {exportNotification && (
            <div
              className={`px-4 md:px-6 py-2.5 flex items-center justify-between text-xs shrink-0 border-b ${
                exportNotification.type === 'error'
                  ? 'bg-[#0A0A0A]/8 text-[#0A0A0A] border-[#0A0A0A]/25'
                  : exportNotification.type === 'success'
                    ? 'bg-[#0A0A0A]/8 text-[#0A0A0A] border-[#0A0A0A]/25'
                    : 'bg-[#F0F0F0] text-[#0A0A0A] border-[#D9D9D9]'
              }`}
            >
              <div className="flex items-center gap-2.5 flex-wrap">
                {exportNotification.type === 'error' ? (
                  <AlertTriangle className="w-4 h-4 text-[#0A0A0A] shrink-0" />
                ) : exportNotification.type === 'success' ? (
                  <CheckCircle2 className="w-4 h-4 text-[#0A0A0A] shrink-0" />
                ) : (
                  <Loader2 className="w-4 h-4 animate-spin text-[#3A3A3A] shrink-0" />
                )}
                <span className="font-medium">{exportNotification.message}</span>
                {exportNotification.downloadUrl && (
                  <a
                    href={exportNotification.downloadUrl}
                    download={exportNotification.fileName || 'book.epub'}
                    className="ml-1 px-3 py-1 bg-[#0A0A0A] hover:bg-[#262626] text-white font-medium text-[11px] inline-flex items-center gap-1.5 transition-colors shrink-0"
                  >
                    <Download className="w-3.5 h-3.5" />
                    <span>点此直接保存文件</span>
                  </a>
                )}
              </div>
              <button
                type="button"
                onClick={() => setExportNotification(null)}
                aria-label="关闭导出提示"
                className="text-[#595959] hover:text-[#0A0A0A] p-1 cursor-pointer"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          )}

          {/* Paused / Error Notice Ribbon */}
          {(status === AppStatus.PAUSED || status === AppStatus.ERROR) && (
            <div className="bg-[#F0F0F0] border-b border-[#D4D4D4] px-4 md:px-6 py-2 flex flex-wrap items-center justify-between gap-2 text-xs text-[#3A3A3A] shrink-0">
              <div className="flex items-center gap-2">
                {status === AppStatus.ERROR ? (
                  <AlertTriangle className="w-3.5 h-3.5 text-[#0A0A0A] shrink-0" />
                ) : (
                  <Info className="w-3.5 h-3.5 text-[#0A0A0A] shrink-0" />
                )}
                <span>
                  {status === AppStatus.PAUSED
                    ? `翻译已暂停，进度已保存。点击右上角「${actionText}」即可从断点继续。`
                    : `处理遇到异常或曾中断，进度已保存。点击右上角「${actionText}」即可继续。`}
                </span>
              </div>
            </div>
          )}

          {/* Main Workspace Area */}
          <main className="relative flex-1 flex flex-row min-h-0 overflow-hidden">
            {viewMode === 'preview' ? (
              chapters.length === 0 ? (
                <div className="flex-1 eink-desk-surface flex flex-col items-center justify-center p-10 text-center gap-4">
                  <div className="w-12 h-12 bg-white border border-[#D9D9D9] flex items-center justify-center text-[#595959]">
                    <BookOpen className="w-5 h-5 stroke-[1.5]" />
                  </div>
                  <p className="font-serif text-sm text-[#595959] tracking-widest">
                    正在解析章节结构...
                  </p>
                </div>
              ) : (
                <div
                  className={`${
                    isRailExpanded && isRailOpen ? 'hidden md:flex' : 'flex'
                  } flex-1 min-h-0 overflow-hidden`}
                >
                  {/* Compact Chapter Table of Contents Rail */}
                  {isRailOpen && !isRailExpanded && (
                    <aside className="hidden md:flex w-72 shrink-0 border-r border-[#D9D9D9] bg-[#F5F5F5] flex-col min-h-0">
                      <div className="px-5 py-4 border-b border-[#D9D9D9] bg-white space-y-2.5 shrink-0">
                        <div className="flex items-center justify-between gap-2 text-xs">
                          <span className="text-[#595959]">全书进度</span>
                          <div className="flex items-center gap-2.5">
                            <span className="font-mono font-medium text-[#0A0A0A] tabular-nums">
                              {Math.round(progress)}% ({doneChapterCount}/{chapters.length} 章)
                            </span>
                            <button
                              type="button"
                              onClick={() => setIsRailExpanded(true)}
                              aria-label="展开章节目录管理"
                              title="展开章节目录管理"
                              className="p-1.5 border border-[#CCCCCC] hover:border-[#0A0A0A] bg-white text-[#3A3A3A] hover:text-[#0A0A0A] transition-colors"
                            >
                              <Maximize2 className="w-3 h-3" />
                            </button>
                          </div>
                        </div>
                        <div className="h-[2px] bg-[#D9D9D9] w-full overflow-hidden">
                          <div
                            className={`h-full transition-all duration-300 ${
                              progress >= 100 ? 'bg-[#0A0A0A]' : 'bg-[#0A0A0A]'
                            }`}
                            style={{ width: `${Math.min(100, progress)}%` }}
                          />
                        </div>
                      </div>

                      <div className="flex-1 px-2.5 py-3 space-y-0.5 overflow-y-auto custom-scrollbar text-xs">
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
                              className={`w-full text-left px-3 py-2.5 border flex items-baseline justify-between gap-2.5 transition-colors duration-150 ${
                                isActive
                                  ? 'border-[#BDBDBD] bg-white text-[#0A0A0A] font-medium'
                                  : 'border-transparent hover:bg-[#F0F0F0] text-[#3A3A3A]'
                              }`}
                            >
                              <div className="flex items-baseline gap-2.5 min-w-0">
                                <span
                                  className={`font-mono text-[10.5px] tabular-nums shrink-0 ${
                                    isActive ? 'text-[#0A0A0A]' : 'text-[#737373]'
                                  }`}
                                >
                                  {String(idx + 1).padStart(2, '0')}
                                </span>
                                <span
                                  className={`truncate ${
                                    isSkip ? 'line-through text-[#6E6E6E]' : ''
                                  }`}
                                >
                                  {ch.title || ch.fileName}
                                </span>
                              </div>
                              <span
                                className={`font-mono text-[10.5px] shrink-0 ${
                                  isFn
                                    ? 'text-[#3A3A3A]'
                                    : isNav || isRef
                                      ? 'text-[#0A0A0A]'
                                      : isSkip
                                        ? 'text-[#737373]'
                                        : ch.translatedMarkdown
                                          ? 'text-[#0A0A0A] font-medium'
                                          : 'text-[#666666]'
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

                  {/* Center Reading Desk & Cotton Folio */}
                  {(() => {
                    const activeChapter = chapters[selectedChapterIndex] || chapters[0];
                    const activeIsFn = isFootnoteSourceChapter(activeChapter);
                    const activeIsNav = isNavDocumentChapter(activeChapter);
                    const activeIsSkip = isChapterEffectivelySkippable(activeChapter, config.smartSkip);
                    const activeIsRef = isChapterEffectivelyReference(activeChapter, config.smartSkip);

                    return (
                      <div className="flex-1 flex flex-col min-w-0 min-h-0 eink-desk-surface">
                        {/* Reading Utility Toolbar */}
                        <div className="px-4 md:px-6 py-2.5 bg-white border-b border-[#D9D9D9] flex flex-wrap items-center justify-between gap-2.5 shrink-0">
                          <div className="flex items-center gap-2.5">
                            <button
                              type="button"
                              onClick={() => setIsRailOpen((prev) => !prev)}
                              className="hidden md:inline-flex items-center gap-1.5 px-3 py-1.5 border border-[#CCCCCC] hover:border-[#0A0A0A] bg-white text-xs text-[#0A0A0A] transition-colors whitespace-nowrap"
                            >
                              <PanelLeft className="w-3.5 h-3.5 text-[#3A3A3A]" />
                              <span>目录</span>
                            </button>

                            <div className="inline-flex bg-[#F0F0F0] p-0.5 text-xs">
                              <button
                                type="button"
                                onClick={() => setPreviewDisplayMode('translation')}
                                className={`px-3 py-1 transition-colors whitespace-nowrap ${
                                  previewDisplayMode === 'translation'
                                    ? 'bg-white text-[#0A0A0A] font-medium'
                                    : 'text-[#525252] hover:text-[#0A0A0A]'
                                }`}
                              >
                                译文
                              </button>
                              <button
                                type="button"
                                onClick={() => setPreviewDisplayMode('bilingual')}
                                className={`px-3 py-1 transition-colors whitespace-nowrap ${
                                  previewDisplayMode === 'bilingual'
                                    ? 'bg-white text-[#0A0A0A] font-medium'
                                    : 'text-[#525252] hover:text-[#0A0A0A]'
                                }`}
                              >
                                双语
                              </button>
                              <button
                                type="button"
                                onClick={() => setPreviewDisplayMode('source')}
                                className={`px-3 py-1 transition-colors whitespace-nowrap ${
                                  previewDisplayMode === 'source'
                                    ? 'bg-white text-[#0A0A0A] font-medium'
                                    : 'text-[#525252] hover:text-[#0A0A0A]'
                                }`}
                              >
                                原文
                              </button>
                            </div>
                          </div>

                          <div className="flex items-center gap-2.5 text-xs">
                            <div className="flex items-center border border-[#CCCCCC] bg-white">
                              <button
                                type="button"
                                onClick={() =>
                                  setSelectedChapterIndex((prev) => Math.max(0, prev - 1))
                                }
                                disabled={selectedChapterIndex === 0}
                                className="p-1.5 hover:bg-[#F5F5F5] disabled:opacity-30 text-[#0A0A0A] border-r border-[#E5E5E5] transition-colors"
                                title="上一章"
                                aria-label="上一章"
                              >
                                <ChevronLeft className="w-3.5 h-3.5" />
                              </button>
                              <select
                                aria-label="选择预览章节"
                                value={selectedChapterIndex}
                                onChange={(e) => setSelectedChapterIndex(Number(e.target.value))}
                                className="text-xs px-2.5 py-1 bg-transparent text-[#0A0A0A] outline-none max-w-[150px] sm:max-w-[200px] truncate cursor-pointer"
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
                                className="p-1.5 hover:bg-[#F5F5F5] disabled:opacity-30 text-[#0A0A0A] border-l border-[#E5E5E5] transition-colors"
                                title="下一章"
                                aria-label="下一章"
                              >
                                <ChevronRight className="w-3.5 h-3.5" />
                              </button>
                            </div>

                            <span className="hidden sm:inline font-mono text-[11px] text-[#595959] tabular-nums whitespace-nowrap">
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
                                  className="px-3 py-1.5 border border-[#BDBDBD] hover:border-[#0A0A0A] bg-white hover:bg-[#F5F5F5] text-xs font-medium text-[#0A0A0A] transition-colors whitespace-nowrap"
                                >
                                  {activeChapter.translatedMarkdown ? '重译本章' : '翻译本章'}
                                </button>
                              )}
                          </div>
                        </div>

                        {/* Cotton-Paper Book Folio Surface */}
                        <div className="flex-1 px-4 py-6 md:px-10 md:py-10 overflow-y-auto custom-scrollbar">
                          <article className="max-w-[740px] mx-auto bg-white border border-[#E0E0E0] px-6 py-8 sm:px-10 sm:py-12 md:px-16 md:py-14 min-h-[580px] flex flex-col justify-between">
                            <div>
                              {/* Running Header (书眉) */}
                              <div className="border-b border-[#E5E5E5] pb-3.5 mb-8 text-[11px] text-[#595959] flex items-center justify-between gap-4 select-none">
                                <span className="font-serif tracking-[0.08em] truncate max-w-[220px]">
                                  {currentFile.name.replace(/\.epub$/i, '')}
                                </span>
                                <span className="truncate max-w-[260px] text-[#6E6E6E]">
                                  {activeChapter.title || activeChapter.fileName}
                                </span>
                              </div>

                              {/* Chapter State Notice */}
                              {status === AppStatus.TRANSLATING &&
                              activeChapterIndex === selectedChapterIndex ? (
                                <div className="mb-7 px-4 py-3 bg-[#F5F5F5] border border-[#BDBDBD] text-[#0A0A0A] text-xs flex items-center justify-between gap-3">
                                  <div className="flex items-center gap-2.5">
                                    <Loader2 className="w-3.5 h-3.5 animate-spin text-[#0A0A0A]" />
                                    <span className="font-medium">正在实时流式译制本章...</span>
                                  </div>
                                  <span className="font-mono text-[11px] text-[#595959]">
                                    段落同步更新中
                                  </span>
                                </div>
                              ) : activeIsSkip ? (
                                <div className="mb-7 px-4 py-3 bg-[#F5F5F5] border border-[#D9D9D9] text-[#3A3A3A] text-xs flex items-center justify-between gap-3">
                                  <span>此章节已标记为跳过（不包含在导出 EPUB 中）</span>
                                  {!isWorking && (
                                    <button
                                      type="button"
                                      onClick={() => toggleChapterSkip(selectedChapterIndex)}
                                      className="px-3 py-1 bg-white text-[#0A0A0A] border border-[#BDBDBD] hover:border-[#0A0A0A] text-[11px] font-medium shrink-0 transition-colors"
                                    >
                                      恢复包含
                                    </button>
                                  )}
                                </div>
                              ) : activeIsFn ? (
                                <div className="mb-7 px-4 py-3 bg-[#F5F5F5] border border-[#0A0A0A] text-[#262626] text-xs">
                                  系统注释源文件 · 0偏移保护已启用（导出时自动转换为标准弹窗锚点）
                                </div>
                              ) : activeIsNav ? (
                                <div className="mb-7 px-4 py-3 bg-[#F2F2F2] border border-[#BDBDBD] text-[#0A0A0A] text-xs">
                                  系统导航目录 · 仅用于阅读器侧栏目录同步，不参与正文翻译
                                </div>
                              ) : activeIsRef ? (
                                <div className="mb-7 px-4 py-3 bg-[#F2F2F2] border border-[#BDBDBD] text-[#0A0A0A] text-xs flex items-center justify-between gap-3">
                                  <span>此章节已标记为保持原文（不翻译 · 保留在导出 EPUB 中）</span>
                                  {!isWorking && (
                                    <button
                                      type="button"
                                      onClick={() => toggleChapterReference(selectedChapterIndex)}
                                      className="px-3 py-1 bg-white text-[#0A0A0A] border border-[#0A0A0A] hover:border-[#0A0A0A] text-[11px] font-medium shrink-0 transition-colors"
                                    >
                                      恢复翻译
                                    </button>
                                  )}
                                </div>
                              ) : !activeChapter.translatedMarkdown ? (
                                <div className="mb-7 px-4 py-3 bg-[#F5F5F5] border border-[#D9D9D9] text-[#3A3A3A] text-xs flex items-center justify-between gap-3">
                                  <span>本章尚未翻译 · 当前展示 EPUB 原文</span>
                                  {!isWorking && (
                                    <button
                                      type="button"
                                      onClick={() => handleRetryChapter(selectedChapterIndex)}
                                      className="px-3 py-1 bg-[#0A0A0A] text-white hover:bg-[#262626] text-[11px] font-medium shrink-0 transition-colors"
                                    >
                                      单独翻译本章
                                    </button>
                                  )}
                                </div>
                              ) : null}

                              {/* Rendered Chapter Body */}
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
                                              el.classList.add('bg-[#E6E6E6]');
                                              setTimeout(() => {
                                                el.classList.remove('bg-[#E6E6E6]');
                                              }, 2000);
                                            }
                                          }}
                                          className="inline-flex items-center justify-center align-super text-[11px] font-mono font-medium text-[#0A0A0A] hover:text-[#0A0A0A] px-0.5 mx-0.5 cursor-pointer transition-colors select-none underline decoration-[#0A0A0A]/40 underline-offset-2"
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
                                        className="text-[#0A0A0A] underline underline-offset-4 hover:text-[#0A0A0A]"
                                      >
                                        {children}
                                      </a>
                                    );
                                  },
                                  p: ({ children }: any) => (
                                    <p className="text-[16px] font-serif leading-[1.95] text-justify text-[#1A1A1A] mb-5 tracking-[0.015em]">
                                      {children}
                                    </p>
                                  ),
                                  h1: ({ children }: any) => (
                                    <h1 className="text-2xl font-serif font-medium text-[#0A0A0A] mt-8 mb-5 border-b border-[#E5E5E5] pb-3">
                                      {children}
                                    </h1>
                                  ),
                                  h2: ({ children }: any) => (
                                    <h2 className="text-xl font-serif font-medium text-[#0A0A0A] mt-7 mb-3.5">
                                      {children}
                                    </h2>
                                  ),
                                  h3: ({ children }: any) => (
                                    <h3 className="text-lg font-serif font-medium text-[#0A0A0A] mt-6 mb-2.5">
                                      {children}
                                    </h3>
                                  ),
                                  blockquote: ({ children }: any) => (
                                    <blockquote className="border-y border-[#D9D9D9] bg-[#F5F5F5]/70 px-5 py-3 my-6 text-[#3A3A3A] font-serif">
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
                                      <div className="text-[#737373] font-serif text-sm py-12 text-center">
                                        本章无文本内容
                                      </div>
                                    );
                                  }

                                  const sBlocks = splitMarkdownIntoBlocks(src);
                                  const tBlocks = trans ? splitMarkdownIntoBlocks(trans) : [];
                                  const pairs = alignMarkdownBlocks(sBlocks, tBlocks);

                                  if (pairs.length === 0) {
                                    return (
                                      <div className="text-[#737373] font-serif text-sm py-12 text-center">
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
                                          return <hr key={pIdx} className="my-7 border-[#D9D9D9]" />;
                                        }

                                        return (
                                          <div key={pIdx} className="border-b border-[#E8E8E8] pb-6 space-y-2.5">
                                            {formattedSrc && (
                                              <div className="text-[13px] font-sans text-[#595959] leading-relaxed">
                                                <ReactMarkdown components={markdownPreviewComponents}>
                                                  {formattedSrc}
                                                </ReactMarkdown>
                                              </div>
                                            )}
                                            <div className="text-[16px] font-serif text-[#0A0A0A] leading-[1.9] heti-prose">
                                              {formattedTrans ? (
                                                <ReactMarkdown components={markdownPreviewComponents}>
                                                  {formattedTrans}
                                                </ReactMarkdown>
                                              ) : status === AppStatus.TRANSLATING &&
                                                activeChapterIndex === selectedChapterIndex ? (
                                                <span className="text-[#0A0A0A] text-xs font-mono">
                                                  正在流式译制本段...
                                                </span>
                                              ) : (
                                                <span className="text-[#737373] text-xs font-mono">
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
                                    className={`prose prose-stone max-w-none text-[#1A1A1A] ${
                                      isTranslationView ? 'heti-prose' : ''
                                    }`}
                                  >
                                    <ReactMarkdown components={markdownPreviewComponents}>
                                      {formattedContent}
                                    </ReactMarkdown>
                                  </div>
                                );
                              })()}

                              {/* Markdown Fallback Footnotes Section */}
                              {!(
                                activeChapter.content && /<[a-z][\s\S]*>/i.test(activeChapter.content)
                              ) &&
                                activeChapter.internalizedFootnotes &&
                                Object.keys(activeChapter.internalizedFootnotes).length > 0 && (
                                  <div className="mt-12 pt-6 border-t border-[#D9D9D9]">
                                    <h4 className="text-[11px] font-mono tracking-[0.16em] text-[#595959] mb-3.5">
                                      本章注疏 ({Object.keys(activeChapter.internalizedFootnotes).length})
                                    </h4>
                                    <div className="space-y-2.5 text-[13px] font-serif text-[#3A3A3A] leading-relaxed">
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
                                            className="flex gap-2.5 px-2 py-1 transition-colors duration-300"
                                          >
                                            <span className="font-mono text-[11px] text-[#0A0A0A] font-medium shrink-0 pt-0.5">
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

                            {/* Running Footer (页脚) */}
                            <div className="border-t border-[#E5E5E5] pt-4 mt-14 flex items-center justify-between text-[11px] font-mono text-[#6E6E6E] tabular-nums select-none">
                              <span>
                                字数 ~
                                {(activeIsRef || activeIsNav
                                  ? activeChapter.markdown || ''
                                  : activeChapter.translatedMarkdown || activeChapter.markdown || ''
                                ).length}
                              </span>
                              <span className="font-serif text-xs text-[#595959]">
                                — {selectedChapterIndex + 1} —
                              </span>
                              <span>
                                注疏 {Object.keys(activeChapter.internalizedFootnotes || {}).length} 条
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

            {/* Expanded Chapter Management Ledger */}
            {isRailOpen && isRailExpanded && viewMode === 'preview' && (
              <div className="order-first flex w-full md:w-[560px] shrink-0 border-r border-[#D9D9D9] bg-[#F5F5F5] flex-col min-h-0">
                <div className="px-5 py-4 border-b border-[#D9D9D9] bg-white space-y-2.5 shrink-0">
                  <div className="flex items-center justify-between gap-2 text-xs">
                    <span className="text-[#595959]">全书进度</span>
                    <div className="flex items-center gap-2.5">
                      <span className="font-mono font-medium text-[#0A0A0A] tabular-nums">
                        {Math.round(progress)}% ({doneChapterCount}/{chapters.length} 章)
                      </span>
                      <button
                        type="button"
                        onClick={() => setIsRailExpanded(false)}
                        aria-label="收起章节目录管理"
                        title="收起章节目录管理"
                        className="p-1.5 border border-[#CCCCCC] hover:border-[#0A0A0A] bg-white text-[#3A3A3A] hover:text-[#0A0A0A] transition-colors"
                      >
                        <Minimize2 className="w-3 h-3" />
                      </button>
                    </div>
                  </div>
                  <div className="h-[2px] bg-[#D9D9D9] w-full overflow-hidden">
                    <div
                      className={`h-full transition-all duration-300 ${
                        progress >= 100 ? 'bg-[#0A0A0A]' : 'bg-[#0A0A0A]'
                      }`}
                      style={{ width: `${Math.min(100, progress)}%` }}
                    />
                  </div>
                </div>

                <div className="flex-1 p-5 overflow-y-auto custom-scrollbar">
                  {chapters.length === 0 ? (
                    <div className="h-full min-h-[360px] flex flex-col items-center justify-center">
                      <LogoWatermark />
                      <p className="text-[#737373] text-xs font-serif tracking-widest mt-4">
                        暂无章节
                      </p>
                    </div>
                  ) : (
                    <div className="space-y-3">
                      <div className="flex items-baseline justify-between gap-2 pb-2.5 border-b border-[#D9D9D9]">
                        <span className="font-serif text-base font-medium text-[#0A0A0A] tabular-nums">
                          全书章节管理 ({chapters.length})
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
                            className={`border p-4 transition-colors cursor-pointer ${
                              isSelected
                                ? 'border-[#0A0A0A] bg-white'
                                : isPartiallyDone
                                  ? 'bg-[#F5F5F5] border-[#0A0A0A]'
                                  : isSkipped
                                    ? 'bg-[#F0F0F0]/70 border-[#D9D9D9]'
                                    : 'bg-white border-[#D9D9D9] hover:border-[#A3A3A3]'
                            }`}
                          >
                            <div className="flex flex-wrap items-start justify-between gap-3">
                              <div className="flex items-start gap-3 min-w-0 flex-1">
                                <span className="font-mono text-[11px] text-[#737373] tabular-nums w-6 shrink-0 pt-1">
                                  {String(idx + 1).padStart(2, '0')}
                                </span>
                                <div className="min-w-0 flex-1 space-y-1.5">
                                  <div className="flex flex-wrap items-center gap-2">
                                    <button
                                      type="button"
                                      onClick={() => {
                                        setSelectedChapterIndex(idx);
                                        setViewMode('preview');
                                      }}
                                      className={`font-serif text-[15px] text-left truncate hover:text-[#0A0A0A] transition-colors ${
                                        isSkipped
                                          ? 'text-[#595959] line-through'
                                          : isPartiallyDone
                                            ? 'text-[#3A3A3A] font-medium'
                                            : isDone
                                              ? 'text-[#0A0A0A] font-medium'
                                              : 'text-[#0A0A0A]'
                                      }`}
                                    >
                                      {chapter.title || chapter.fileName || '未命名章节'}
                                    </button>
                                    {isPartiallyDone && (
                                      <span className="inline-flex items-center gap-1 text-[11px] font-medium text-[#0A0A0A]">
                                        <AlertTriangle className="w-3 h-3" />
                                        <span>存在失败片段</span>
                                      </span>
                                    )}
                                  </div>

                                  {/* Unboxed Inline Metadata Row */}
                                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-[#595959]">
                                    {isFootnoteSource ? (
                                      <span
                                        className="text-[#3A3A3A] font-medium"
                                        title={chapter.classification?.reason}
                                      >
                                        系统注释源文件 · 0偏移保护
                                      </span>
                                    ) : isNavDoc ? (
                                      <span
                                        className="text-[#0A0A0A] font-medium"
                                        title={chapter.classification?.reason}
                                      >
                                        系统导航目录 · 仅用于阅读器目录
                                      </span>
                                    ) : isSkipped ? (
                                      <span className="text-[#595959]">已跳过</span>
                                    ) : isReference ? (
                                      <span className="text-[#0A0A0A] font-medium">保持原文</span>
                                    ) : (
                                      <>
                                        <span
                                          className={
                                            chapter.translatedMarkdown
                                              ? detectedFallbacks.length > 0
                                                ? 'text-[#0A0A0A] font-medium'
                                                : 'text-[#0A0A0A] font-medium'
                                              : 'text-[#595959]'
                                          }
                                        >
                                          {chapter.translatedMarkdown
                                            ? detectedFallbacks.length > 0
                                              ? `已翻译 (${detectedFallbacks.length} 处回退)`
                                              : '已翻译'
                                            : '未翻译'}
                                        </span>
                                        {config.enableProofreading && (
                                          <>
                                            <span className="text-[#BDBDBD]" aria-hidden="true">
                                              ·
                                            </span>
                                            <span
                                              className={
                                                chapter.proofreadMarkdown
                                                  ? detectedProofreadFallbacks.length > 0
                                                    ? 'text-[#0A0A0A] font-medium'
                                                    : 'text-[#0A0A0A] font-medium'
                                                  : 'text-[#595959]'
                                              }
                                            >
                                              {chapter.proofreadMarkdown
                                                ? detectedProofreadFallbacks.length > 0
                                                  ? `已润色 (${detectedProofreadFallbacks.length} 处回退)`
                                                  : '已润色'
                                                : '未润色'}
                                            </span>
                                          </>
                                        )}
                                      </>
                                    )}

                                    {chapter.internalizedFootnotes &&
                                      Object.keys(chapter.internalizedFootnotes).length > 0 && (
                                        <>
                                          <span className="text-[#BDBDBD]" aria-hidden="true">
                                            ·
                                          </span>
                                          <span className="text-[#0A0A0A] tabular-nums">
                                            {Object.keys(chapter.internalizedFootnotes).length} 条内嵌注释
                                          </span>
                                        </>
                                      )}

                                    {chapter.classification && !isSystemProtected && (
                                      <>
                                        <span className="text-[#BDBDBD]" aria-hidden="true">
                                          ·
                                        </span>
                                        <span
                                          className="font-mono text-[10.5px] text-[#6E6E6E]"
                                          title={chapter.classification.reason}
                                        >
                                          {provenanceLabel}：{chapter.classification.category}
                                        </span>
                                      </>
                                    )}
                                  </div>
                                </div>
                              </div>

                              <div className="flex flex-wrap items-center gap-2 text-xs shrink-0">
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
                                  className={`px-2.5 py-1.5 border border-[#CCCCCC] focus:border-[#0A0A0A] bg-white text-[#0A0A0A] outline-none text-xs ${
                                    isSystemProtected || isWorking
                                      ? 'opacity-50 cursor-not-allowed bg-[#F0F0F0]'
                                      : 'cursor-pointer'
                                  }`}
                                >
                                  <option value="translate">正常翻译</option>
                                  <option value="reference">保留原文</option>
                                  <option value="skip">跳过不导出</option>
                                </select>

                                {isSystemProtected && (
                                  <span className="text-[11px] font-medium text-[#3A3A3A] px-1.5">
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
                                    className={`px-3 py-1.5 border text-xs transition-colors disabled:opacity-40 whitespace-nowrap ${
                                      hasFallbacks
                                        ? 'bg-[#0A0A0A] hover:bg-[#0A0A0A] text-white border-[#0A0A0A] font-medium'
                                        : 'bg-white hover:border-[#0A0A0A] text-[#3A3A3A] hover:text-[#0A0A0A] border-[#CCCCCC]'
                                    }`}
                                  >
                                    {hasFallbacks ? `重试 (${detectedFallbacks.length})` : '重译'}
                                  </button>
                                )}
                              </div>
                            </div>

                            {chapterNewGlossary && (
                              <div className="mt-3 pt-3 border-t border-[#E5E5E5]">
                                <details className="cursor-pointer" onClick={(e) => e.stopPropagation()}>
                                  <summary className="text-[11px] text-[#595959] hover:text-[#0A0A0A] select-none focus:outline-none">
                                    查看本章提取术语
                                  </summary>
                                  <div className="mt-2 text-[11px] font-mono text-[#3A3A3A] bg-[#F5F5F5] p-3 border border-[#E5E5E5] whitespace-pre-wrap leading-relaxed">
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

            {/* Quality Audit View */}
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
              /* Glossary Lexicographer Ledger View */
              <div className="flex-1 bg-[#F5F5F5] px-4 py-6 md:px-8 md:py-9 overflow-y-auto custom-scrollbar">
                <div className="max-w-4xl mx-auto space-y-6">
                  <div className="flex flex-wrap items-center justify-between gap-4 border-b border-[#D9D9D9] pb-4">
                    <h2 className="font-serif text-2xl font-medium text-[#0A0A0A]">
                      全书术语库
                    </h2>
                    <div className="flex flex-wrap items-center gap-2 text-xs">
                      <button
                        type="button"
                        onClick={handleManualSyncGlossary}
                        disabled={isWorking}
                        className="px-3 py-1.5 border border-[#BDBDBD] hover:border-[#0A0A0A] bg-white text-[#3A3A3A] hover:text-[#0A0A0A] inline-flex items-center gap-1.5 disabled:opacity-45 transition-colors whitespace-nowrap"
                        title="将最新修改的术语译法批量同步到前面已翻译的章节"
                      >
                        <ArrowLeftRight className="w-3.5 h-3.5" />
                        <span>应用到已译文</span>
                      </button>

                      <button
                        type="button"
                        onClick={() => optimizeGlossary()}
                        disabled={isCleaningGlossary || isWorking}
                        className={`px-3 py-1.5 border inline-flex items-center gap-1.5 transition-colors disabled:opacity-45 whitespace-nowrap ${
                          isCleaningGlossary
                            ? 'bg-[#0A0A0A] text-white border-[#0A0A0A]'
                            : 'bg-white text-[#3A3A3A] hover:text-[#0A0A0A] border-[#BDBDBD] hover:border-[#0A0A0A]'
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
                        className="px-3 py-1.5 border border-[#BDBDBD] hover:border-[#0A0A0A] bg-white text-[#3A3A3A] hover:text-[#0A0A0A] inline-flex items-center gap-1.5 transition-colors whitespace-nowrap"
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
                        className={`px-3.5 py-1.5 border font-medium inline-flex items-center gap-1.5 transition-colors whitespace-nowrap ${
                          isGlossaryDirty && !isWorking
                            ? 'bg-[#0A0A0A] hover:bg-[#262626] text-white border-[#0A0A0A]'
                            : 'bg-[#F0F0F0] text-[#6E6E6E] border-[#D9D9D9] cursor-not-allowed'
                        }`}
                      >
                        <Save className="w-3.5 h-3.5" />
                        <span>{isGlossaryDirty ? '保存修改' : '已保存'}</span>
                      </button>
                    </div>
                  </div>

                  <div className="bg-white border border-[#D9D9D9]">
                    {isBulkEdit ? (
                      <div className="p-5 space-y-3">
                        <div className="text-xs text-[#595959]">
                          每行一条，格式：<span className="font-mono text-[#0A0A0A]">原文 = 译文</span>（或 <span className="font-mono text-[#0A0A0A]">原文: 译文</span>）
                        </div>
                        <textarea
                          value={liveGlossary}
                          onChange={(e) => updateLiveGlossary(e.target.value)}
                          disabled={isWorking}
                          rows={15}
                          placeholder={'每行一条，格式：原文 = 译文\n例如：Hikikomori = 蛰居族'}
                          className="w-full p-4 border border-[#CCCCCC] focus:border-[#0A0A0A] outline-none font-mono text-xs leading-relaxed text-[#0A0A0A] bg-white custom-scrollbar disabled:opacity-50"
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
                            <tr
                              key={key}
                              className="hover:bg-[#F5F5F5]/80 transition-colors align-middle"
                            >
                              <td className="px-4 py-2.5">
                                <div className="flex items-center gap-2.5">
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
                                    className="w-full min-w-0 bg-transparent px-2 py-1 text-[#0A0A0A] outline-none border border-transparent hover:border-[#CCCCCC] focus:border-[#0A0A0A] font-mono text-xs font-medium disabled:opacity-50"
                                  />
                                  {isCore ? (
                                    <span
                                      title="核心术语 · 常驻系统前缀 · 仅向后追加以维护前缀缓存"
                                      className="shrink-0 text-[10.5px] font-medium text-[#0A0A0A] leading-none"
                                    >
                                      核心
                                    </span>
                                  ) : (
                                    <span
                                      title="局部术语 · 仅在命中对应分片时注入，不占系统前缀"
                                      className="shrink-0 text-[10.5px] text-[#6E6E6E] leading-none"
                                    >
                                      局部
                                    </span>
                                  )}
                                </div>
                              </td>
                              <td className="px-4 py-2.5">
                                <input
                                  type="text"
                                  value={parsed}
                                  onChange={(e) => handleUpdateTermTarget(key, e.target.value)}
                                  disabled={isWorking}
                                  className="w-full bg-transparent px-2 py-1 text-[#262626] focus:text-[#0A0A0A] outline-none border border-transparent hover:border-[#CCCCCC] focus:border-[#0A0A0A] text-xs disabled:opacity-50"
                                />
                              </td>
                              <td className="px-3 py-2.5 text-right">
                                <button
                                  type="button"
                                  onClick={() => handleDeleteTerm(key)}
                                  disabled={isWorking}
                                  aria-label={`删除术语 ${key}`}
                                  title="删除术语"
                                  className="p-1.5 text-[#737373] hover:text-[#0A0A0A] transition-colors disabled:opacity-30"
                                >
                                  <X className="w-3.5 h-3.5" />
                                </button>
                              </td>
                            </tr>
                          );
                        };

                        return (
                          <>
                            <div className="px-5 py-3.5 border-b border-[#E5E5E5] bg-[#F5F5F5] flex flex-wrap items-center justify-between gap-3 text-xs">
                              <div className="flex items-center gap-3 text-[#3A3A3A] tabular-nums">
                                <span>
                                  {orderedEntries.length} 条术语 · {coreCount} 核心 · {chunkCount} 局部
                                </span>
                                <button
                                  type="button"
                                  onClick={() => setShowGlossaryHelp((prev) => !prev)}
                                  className="text-[#595959] hover:text-[#0A0A0A] underline underline-offset-4 decoration-[#A3A3A3] hover:decoration-[#0A0A0A] transition-colors"
                                >
                                  说明
                                </button>
                              </div>
                              <div className="relative w-full sm:w-64">
                                <Search className="w-3.5 h-3.5 absolute left-3 top-1/2 -translate-y-1/2 text-[#6E6E6E]" />
                                <input
                                  type="text"
                                  placeholder="搜索原文或统一译法..."
                                  value={glossarySearch}
                                  onChange={(e) => setGlossarySearch(e.target.value)}
                                  className="w-full bg-white border border-[#CCCCCC] focus:border-[#0A0A0A] pl-8 pr-3 py-1.5 text-xs text-[#0A0A0A] placeholder:text-[#737373] outline-none transition-colors"
                                />
                              </div>
                            </div>

                            {showGlossaryHelp && (
                              <div className="px-5 py-3 bg-[#F0F0F0] border-b border-[#D9D9D9] text-xs text-[#3A3A3A] leading-relaxed">
                                核心术语常驻系统提示词前缀并仅向后追加，以最大化命中接口缓存；局部术语仅在章节命中对应词汇时注入。
                              </div>
                            )}

                            <div className="overflow-x-auto">
                              <table className="w-full text-left border-collapse text-xs min-w-[480px]">
                                <thead>
                                  <tr className="border-b border-[#E5E5E5] text-[#595959]">
                                    <th className="px-6 py-3 font-medium w-1/2">原文词汇</th>
                                    <th className="px-6 py-3 font-medium w-1/2">统一译法</th>
                                    <th className="px-3 py-3 w-12"></th>
                                  </tr>
                                </thead>
                                <tbody className="divide-y divide-[#E8E8E8]">
                                  {filteredCore.map(renderGlossaryRow)}
                                  {filteredCore.length > 0 && filteredChunk.length > 0 && (
                                    <tr
                                      key="__glossary_tier_divider__"
                                      className="bg-[#F5F5F5] border-y border-[#D9D9D9]"
                                    >
                                      <td
                                        colSpan={3}
                                        className="px-6 py-2 text-[11px] text-[#595959] tabular-nums"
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
                                        className="py-12 text-center text-[#737373] font-serif text-sm"
                                      >
                                        暂无术语记录
                                      </td>
                                    </tr>
                                  )}
                                </tbody>
                              </table>
                            </div>

                            <div className="px-5 py-3.5 border-t border-[#E5E5E5] bg-white">
                              <button
                                type="button"
                                onClick={handleAddTerm}
                                disabled={isWorking}
                                className="text-xs font-medium text-[#3A3A3A] hover:text-[#0A0A0A] inline-flex items-center gap-1.5 disabled:opacity-45 transition-colors"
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

          {/* Whisper-Quiet Studio Status Bar & Sumi Console Drawer */}
          <footer className="border-t border-[#D9D9D9] bg-[#F5F5F5] shrink-0">
            {isLogDrawerOpen && (
              <div className="bg-[#0A0A0A] text-[#E5E5E5] border-b border-[#262626] flex flex-col max-h-56">
                <div className="px-5 py-2.5 border-b border-[#262626] flex items-center justify-between gap-3 font-mono text-xs bg-[#000000] select-none">
                  <div className="flex items-center gap-2.5 min-w-0">
                    <Terminal className="w-3.5 h-3.5 text-[#E5E5E5] shrink-0" />
                    <span className="font-medium text-white tabular-nums">
                      运行日志 ({logs.length})
                    </span>
                    {tokenStats.requestCount > 0 && (
                      <span
                        className="text-[11px] text-[#6E6E6E] truncate hidden sm:inline tabular-nums pl-3 border-l border-[#333333]"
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
                      className="text-[11px] text-[#737373] hover:text-white px-2 py-0.5 border border-[#404040] hover:border-[#595959] transition-colors"
                    >
                      清空
                    </button>
                    <button
                      type="button"
                      onClick={() => logsEndRef.current?.scrollIntoView({ behavior: 'smooth' })}
                      className="text-[11px] text-[#737373] hover:text-white px-2 py-0.5 border border-[#404040] hover:border-[#595959] transition-colors"
                    >
                      最新
                    </button>
                    <button
                      type="button"
                      onClick={() => setIsLogDrawerOpen(false)}
                      className="text-[#737373] hover:text-white px-1.5 py-0.5 transition-colors"
                      aria-label="收起控制台"
                    >
                      收起
                    </button>
                  </div>
                </div>
                <div className="flex-1 px-5 py-3 font-mono text-[11.5px] overflow-y-auto console-scrollbar space-y-1.5">
                  {logs.length === 0 ? (
                    <div className="py-6 text-center text-[#595959]">暂无运行记录</div>
                  ) : (
                    logs.map((log, idx) => (
                      <div
                        key={idx}
                        className={`flex gap-3 leading-relaxed ${
                          log.type === 'error'
                            ? 'text-white'
                            : log.type === 'success'
                              ? 'text-[#E5E5E5]'
                              : log.type === 'process'
                                ? 'text-[#E5E5E5]'
                                : 'text-[#737373]'
                        }`}
                      >
                        <span className="opacity-50 shrink-0 select-none text-[10.5px] tabular-nums">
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

            <div className="h-9 px-4 md:px-6 flex items-center justify-between text-xs text-[#525252] select-none">
              <div className="flex items-center gap-2.5 min-w-0 pr-3">
                <span
                  aria-hidden="true"
                  className={`w-1.5 h-1.5 shrink-0 ${
                    isWorking
                      ? 'bg-[#0A0A0A] animate-pulse'
                      : status === AppStatus.COMPLETED
                        ? 'bg-[#0A0A0A]'
                        : status === AppStatus.PAUSED
                          ? 'bg-[#3A3A3A]'
                          : status === AppStatus.ERROR
                            ? 'bg-[#0A0A0A]'
                            : 'bg-[#A3A3A3]'
                  }`}
                />
                <span className="font-medium text-[#0A0A0A] shrink-0">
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
                <span className="text-[#BDBDBD] hidden sm:inline" aria-hidden="true">
                  ·
                </span>
                <span className="hidden sm:inline font-mono text-[11px] shrink-0 tabular-nums">
                  {doneChapterCount}/{chapters.length} 章 · 术语 {glossaryEntries.length} 条
                </span>
                {tokenStats.requestCount > 0 && (
                  <>
                    <span className="text-[#BDBDBD] hidden md:inline" aria-hidden="true">
                      ·
                    </span>
                    <span className="hidden md:inline font-mono text-[11px] shrink-0 tabular-nums">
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
                    <span className="text-[#BDBDBD] hidden lg:inline" aria-hidden="true">
                      ·
                    </span>
                    <span className="hidden lg:inline truncate text-[11px] text-[#666666]">
                      {logs[logs.length - 1].message}
                    </span>
                  </>
                )}
              </div>

              <button
                type="button"
                onClick={() => setIsLogDrawerOpen((prev) => !prev)}
                className="px-2.5 py-1 border border-[#CCCCCC] hover:border-[#0A0A0A] bg-white text-[#0A0A0A] font-mono text-[11px] inline-flex items-center gap-1.5 shrink-0 transition-colors tabular-nums"
              >
                <Terminal className="w-3 h-3 text-[#595959]" />
                <span>控制台 ({logs.length})</span>
                {isLogDrawerOpen ? (
                  <ChevronDown className="w-3 h-3 text-[#595959]" />
                ) : (
                  <ChevronUp className="w-3 h-3 text-[#595959]" />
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
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4 md:p-10 bg-[#0A0A0A]/45"
          onClick={(e) => {
            if (e.target === e.currentTarget) setPreviewChapter(null);
          }}
        >
          <div className="bg-white w-full max-w-4xl h-[88vh] flex flex-col overflow-hidden border border-[#BDBDBD] animate-atelier-in">
            <div className="bg-[#F5F5F5] px-6 py-4 flex items-center justify-between border-b border-[#D9D9D9]">
              <div className="flex items-center gap-2.5 min-w-0 pr-4">
                <Info className="w-4 h-4 text-[#595959] shrink-0" />
                <h2 className="font-serif text-base font-medium text-[#0A0A0A] truncate">
                  章节原文预览 · {previewChapter.title || previewChapter.fileName}
                </h2>
              </div>
              <button
                type="button"
                onClick={() => setPreviewChapter(null)}
                aria-label="关闭原文预览"
                className="p-1.5 hover:bg-[#F0F0F0] transition-colors text-[#595959] hover:text-[#0A0A0A] shrink-0"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
            <div className="flex-1 overflow-y-auto p-8 md:p-12 text-[#1A1A1A] leading-relaxed bg-white custom-scrollbar">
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
            <div className="bg-[#F5F5F5] px-6 py-3 flex items-center justify-center border-t border-[#D9D9D9] text-[#595959] font-mono text-[11px] tracking-wider">
              此为按原书样式渲染的 EPUB 章节原文。
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default App;
