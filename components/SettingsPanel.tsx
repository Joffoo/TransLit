import React, { useState, useRef, useEffect } from 'react';
import {
  ChevronDown,
  ChevronRight,
  PlugZap,
  CheckCircle2,
  XCircle,
  Globe,
  Check,
  RefreshCw,
  Plus,
  Copy,
  Trash2,
  Eye,
  EyeOff
} from 'lucide-react';
import {
  ApiProfileStore,
  AppConfig,
  DecisionModelConfig,
  DecisionModelProfileStore,
  DecisionModelProvider,
  ExportVersionOption,
  ReasoningEffort
} from '../types';
import { AiService } from '../services/geminiService';
import { LanguageDetectionSource } from '../services/languageDetectionService';
import { EXPORT_VARIANTS } from '../services/bookTranslationSession';
import {
  DEFAULT_DECISION_BASE_URL,
  DEFAULT_DECISION_MODEL,
  DEFAULT_JEV_BASE_URL,
  DEFAULT_JEV_MODEL,
  DecisionModelService,
  getDecisionProviderDefaults
} from '../services/decisionModelService';
import {
  createDecisionProfile,
  createProfile,
  deleteDecisionProfile,
  deleteProfile,
  duplicateDecisionProfile,
  duplicateProfile,
  getActiveDecisionProfile,
  getActiveProfile,
  getDefaultDecisionModelName,
  getDefaultDecisionProfileName,
  getEffectiveApiConfig,
  getEffectiveDecisionModelConfig,
  hasConfiguredDecisionModel,
  hasValidApiProfileStore,
  hasValidDecisionModelProfileStore,
  loadApiProfileStore,
  loadDecisionModelProfileStore,
  normalizeExportVersion,
  saveApiProfileStore,
  saveDecisionModelProfileStore,
  saveDefaultExportVersion,
  selectDecisionProfile,
  selectProfile,
  updateDecisionProfile,
  updateProfile,
  upsertActiveDecisionProfileFromFields,
  upsertActiveProfileFromFields
} from '../services/apiProfileService';

interface SettingsPanelProps {
  isOpen: boolean;
  onClose: () => void;
  config: AppConfig;
  setConfig: React.Dispatch<React.SetStateAction<AppConfig>>;
  disabled: boolean;
  detectedLanguageInfo?: { language: string; source: LanguageDetectionSource } | null;
  initialTab?: 'api' | 'prefs';
}

const LANGUAGES = [
  { label: '英语', value: 'English' },
  { label: '日语', value: 'Japanese' },
  { label: '韩语', value: 'Korean' },
  { label: '法语', value: 'French' },
  { label: '德语', value: 'German' },
  { label: '西班牙语', value: 'Spanish' },
  { label: '俄语', value: 'Russian' },
  { label: '意大利语', value: 'Italian' },
  { label: '葡萄牙语', value: 'Portuguese' }
];

const POPULAR_API_PRESETS = [
  {
    label: 'OpenAI',
    name: 'OpenAI',
    baseUrl: 'https://api.openai.com/v1',
    modelName: 'gpt-4o'
  },
  {
    label: 'DeepSeek',
    name: 'DeepSeek',
    baseUrl: 'https://api.deepseek.com/v1',
    modelName: 'deepseek-chat'
  },
  {
    label: 'OpenRouter',
    name: 'OpenRouter',
    baseUrl: 'https://openrouter.ai/api/v1',
    modelName: 'anthropic/claude-sonnet-4'
  },
  {
    label: 'Gemini',
    name: 'Gemini',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    modelName: 'gemini-2.5-flash'
  }
];

const POPULAR_DECISION_PRESETS: Array<{
  label: string;
  name: string;
  provider: DecisionModelProvider;
  baseUrl: string;
  modelName: string;
}> = [
  {
    label: 'Google Decision 2',
    name: 'Google Decision 2',
    provider: 'gemini-decision-2',
    baseUrl: '',
    modelName: DEFAULT_DECISION_MODEL
  },
  {
    label: 'TypeSafe JEV',
    name: 'TypeSafe JEV',
    provider: 'jev',
    baseUrl: '',
    modelName: DEFAULT_JEV_MODEL
  },
  {
    label: 'OpenRouter JEV',
    name: 'OpenRouter JEV',
    provider: 'jev',
    baseUrl: 'https://openrouter.ai/api/v1',
    modelName: 'typesafe/jev-1.14'
  }
];

const SettingsPanel: React.FC<SettingsPanelProps> = ({
  isOpen,
  onClose,
  config,
  setConfig,
  disabled,
  detectedLanguageInfo,
  initialTab = 'api'
}) => {
  const [activeTab, setActiveTab] = useState<'api' | 'prefs'>(initialTab);
  const [profileStore, setProfileStore] = useState<ApiProfileStore>(() => loadApiProfileStore());
  const [decisionProfileStore, setDecisionProfileStore] = useState<DecisionModelProfileStore>(() =>
    loadDecisionModelProfileStore()
  );
  const [showApiKey, setShowApiKey] = useState(false);
  const [showDecisionApiKey, setShowDecisionApiKey] = useState(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [confirmDeleteDecisionId, setConfirmDeleteDecisionId] = useState<string | null>(null);
  const [testStatus, setTestStatus] = useState<'idle' | 'testing' | 'success' | 'error'>('idle');
  const [lastError, setLastError] = useState<string | null>(null);
  const [decisionTestStatus, setDecisionTestStatus] = useState<'idle' | 'testing' | 'success' | 'error'>('idle');
  const [decisionTestError, setDecisionTestError] = useState<string | null>(null);
  const [availableModels, setAvailableModels] = useState<string[]>([]);
  const [isFetchingModels, setIsFetchingModels] = useState(false);
  const [modelFetchMsg, setModelFetchMsg] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const [isLangOpen, setIsLangOpen] = useState(false);
  const [isCustomLangMode, setIsCustomLangMode] = useState(false);
  const langRef = useRef<HTMLDivElement>(null);
  const customLangInputRef = useRef<HTMLInputElement>(null);
  const profileNameInputRef = useRef<HTMLInputElement>(null);
  const decisionProfileNameInputRef = useRef<HTMLInputElement>(null);
  const testResetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const decisionTestResetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (isOpen) {
      setActiveTab(initialTab);
    }
  }, [isOpen, initialTab]);

  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, onClose]);

  useEffect(() => {
    return () => {
      if (testResetTimerRef.current) {
        clearTimeout(testResetTimerRef.current);
      }
      if (decisionTestResetTimerRef.current) {
        clearTimeout(decisionTestResetTimerRef.current);
      }
    };
  }, []);

  const activeProfile = getActiveProfile(profileStore);

  useEffect(() => {
    if (
      profileStore.profiles.length === 0 &&
      !hasValidApiProfileStore() &&
      (config.apiKey.trim() || config.baseUrl.trim() || config.modelName.trim())
    ) {
      const seeded = upsertActiveProfileFromFields(profileStore, {
        name: '默认配置',
        baseUrl: config.baseUrl,
        apiKey: config.apiKey,
        modelName: config.modelName,
        reasoningEffort: config.reasoningEffort
      });
      saveApiProfileStore(seeded);
      setProfileStore(seeded);
    }
  }, [config.apiKey, config.baseUrl, config.modelName, profileStore.profiles.length]);

  const isPresetLanguage = LANGUAGES.some((l) => l.value === config.sourceLanguage);
  const showCustomInput = isCustomLangMode || !isPresetLanguage;
  const isAutoDetectedCurrent = Boolean(
    detectedLanguageInfo && config.sourceLanguage.trim() === detectedLanguageInfo.language
  );

  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      if (langRef.current && !langRef.current.contains(event.target as Node)) {
        setIsLangOpen(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  const activeDecisionProfile = getActiveDecisionProfile(decisionProfileStore);

  useEffect(() => {
    const dm = config.decisionModel;
    if (
      decisionProfileStore.profiles.length === 0 &&
      !hasValidDecisionModelProfileStore() &&
      dm &&
      (dm.enabled || dm.apiKey.trim() || (dm.baseUrl && dm.baseUrl.trim()) || dm.provider === 'jev')
    ) {
      const provider: DecisionModelProvider = dm.provider === 'jev' ? 'jev' : 'gemini-decision-2';
      const created = createDecisionProfile(decisionProfileStore, {
        name: getDefaultDecisionProfileName(provider),
        provider,
        baseUrl: dm.baseUrl || '',
        apiKey: dm.apiKey || '',
        modelName: dm.modelName || getDefaultDecisionModelName(provider)
      });
      const seededStore: DecisionModelProfileStore = {
        ...created.store,
        enabled: Boolean(dm.enabled)
      };
      saveDecisionModelProfileStore(seededStore);
      setDecisionProfileStore(seededStore);
    }
  }, [config.decisionModel, decisionProfileStore.profiles.length]);

  const decisionConfig: DecisionModelConfig =
    config.decisionModel ?? getEffectiveDecisionModelConfig(decisionProfileStore);
  const isDecisionEnabled = decisionConfig.enabled;
  const isDecisionReady = hasConfiguredDecisionModel(decisionConfig);
  const activeDecisionProvider: DecisionModelProvider =
    decisionConfig.provider === 'jev' ? 'jev' : 'gemini-decision-2';
  const activeDecisionDefaults = getDecisionProviderDefaults(activeDecisionProvider);

  const commitProfileStore = (nextStore: ApiProfileStore, syncConfig = true) => {
    saveApiProfileStore(nextStore);
    setProfileStore(nextStore);
    if (syncConfig) {
      const effective = getEffectiveApiConfig(nextStore);
      setConfig((prev) => ({
        ...prev,
        baseUrl: effective.baseUrl,
        apiKey: effective.apiKey,
        modelName: effective.modelName,
        reasoningEffort: effective.reasoningEffort ?? 'default'
      }));
    }
  };

  const resetApiTransientState = () => {
    setAvailableModels([]);
    setModelFetchMsg(null);
    setTestStatus('idle');
    setLastError(null);
    setConfirmDeleteId(null);
  };

  const handleSelectProfile = (id: string) => {
    if (!id || id === activeProfile?.id) return;
    const nextStore = selectProfile(profileStore, id);
    commitProfileStore(nextStore, true);
    resetApiTransientState();
  };

  const handleCreateProfile = () => {
    const { store: nextStore } = createProfile(profileStore);
    commitProfileStore(nextStore, true);
    resetApiTransientState();
    setTimeout(() => {
      profileNameInputRef.current?.focus();
      profileNameInputRef.current?.select();
    }, 0);
  };

  const handleApplyPreset = (preset: (typeof POPULAR_API_PRESETS)[number]) => {
    if (disabled) return;
    const nextStore = upsertActiveProfileFromFields(profileStore, {
      name: preset.name,
      baseUrl: preset.baseUrl,
      modelName: preset.modelName,
      apiKey: config.apiKey,
      reasoningEffort: config.reasoningEffort
    });
    commitProfileStore(nextStore, true);
    resetApiTransientState();
  };

  const handleDuplicateProfile = () => {
    if (!activeProfile) return;
    const result = duplicateProfile(profileStore, activeProfile.id);
    if (!result) return;
    commitProfileStore(result.store, true);
    setTestStatus('idle');
    setLastError(null);
    setConfirmDeleteId(null);
    setTimeout(() => {
      profileNameInputRef.current?.focus();
      profileNameInputRef.current?.select();
    }, 0);
  };

  const handleDeleteProfile = () => {
    if (!activeProfile) return;
    if (confirmDeleteId !== activeProfile.id) {
      setConfirmDeleteId(activeProfile.id);
      return;
    }
    const nextStore = deleteProfile(profileStore, activeProfile.id);
    commitProfileStore(nextStore, true);
    resetApiTransientState();
  };

  const handleProfileNameChange = (name: string) => {
    const nextStore = activeProfile
      ? updateProfile(profileStore, activeProfile.id, { name })
      : upsertActiveProfileFromFields(profileStore, {
          name,
          baseUrl: config.baseUrl,
          apiKey: config.apiKey,
          modelName: config.modelName,
          reasoningEffort: config.reasoningEffort
        });
    commitProfileStore(nextStore, false);
  };

  const handleChange = (field: keyof AppConfig, value: any) => {
    const normalizedValue =
      field === 'defaultExportVersion' ? normalizeExportVersion(value) : value;
    setConfig((prev) => {
      const next = { ...prev, [field]: normalizedValue };
      if (field === 'enableProofreading' && value === true) {
        next.useRecommendedPrompts = false;
      } else if (field === 'useRecommendedPrompts' && value === true) {
        next.enableProofreading = false;
      }
      return next;
    });
    if (field === 'defaultExportVersion') {
      saveDefaultExportVersion(normalizedValue as ExportVersionOption);
    }
    if (field === 'baseUrl' || field === 'apiKey' || field === 'modelName' || field === 'reasoningEffort') {
      const profileVal =
        field === 'reasoningEffort' && (value === 'default' || !value) ? undefined : value;
      const patch = activeProfile
        ? { [field]: profileVal }
        : {
            baseUrl: config.baseUrl,
            apiKey: config.apiKey,
            modelName: config.modelName,
            reasoningEffort: config.reasoningEffort,
            [field]: profileVal
          };
      const nextStore = upsertActiveProfileFromFields(profileStore, patch);
      commitProfileStore(nextStore, false);
      setTestStatus('idle');
      setLastError(null);
      setConfirmDeleteId(null);
    }
    if (field === 'baseUrl' || field === 'apiKey') {
      setModelFetchMsg(null);
    }
  };

  const commitDecisionProfileStore = (
    nextStore: DecisionModelProfileStore,
    syncConfig = true
  ) => {
    saveDecisionModelProfileStore(nextStore);
    setDecisionProfileStore(nextStore);
    if (syncConfig) {
      const effective = getEffectiveDecisionModelConfig(nextStore);
      setConfig((prev) => ({
        ...prev,
        decisionModel: effective
      }));
    }
  };

  const resetDecisionTransientState = () => {
    setDecisionTestStatus('idle');
    setDecisionTestError(null);
    setConfirmDeleteDecisionId(null);
  };

  const handleSelectDecisionOption = (value: string) => {
    if (value === 'none') {
      const nextStore = selectDecisionProfile(decisionProfileStore, 'none');
      commitDecisionProfileStore(nextStore, true);
      resetDecisionTransientState();
      return;
    }
    if (value === '__quick:gemini-decision-2' || value === '__quick:jev') {
      const provider: DecisionModelProvider = value === '__quick:jev' ? 'jev' : 'gemini-decision-2';
      const { store: nextStore } = createDecisionProfile(decisionProfileStore, { provider });
      commitDecisionProfileStore(nextStore, true);
      resetDecisionTransientState();
      return;
    }
    const nextStore = selectDecisionProfile(decisionProfileStore, value);
    commitDecisionProfileStore(nextStore, true);
    resetDecisionTransientState();
  };

  const handleCreateDecisionProfile = () => {
    const hasGoogle = decisionProfileStore.profiles.some((p) => p.provider === 'gemini-decision-2');
    const hasJev = decisionProfileStore.profiles.some((p) => p.provider === 'jev');
    const nextProvider: DecisionModelProvider = hasGoogle && !hasJev ? 'jev' : 'gemini-decision-2';
    const { store: nextStore } = createDecisionProfile(decisionProfileStore, {
      provider: nextProvider
    });
    commitDecisionProfileStore(nextStore, true);
    resetDecisionTransientState();
    setTimeout(() => {
      decisionProfileNameInputRef.current?.focus();
      decisionProfileNameInputRef.current?.select();
    }, 0);
  };

  const handleDuplicateDecisionProfile = () => {
    if (!activeDecisionProfile) return;
    const result = duplicateDecisionProfile(decisionProfileStore, activeDecisionProfile.id);
    if (!result) return;
    commitDecisionProfileStore(result.store, true);
    resetDecisionTransientState();
    setTimeout(() => {
      decisionProfileNameInputRef.current?.focus();
      decisionProfileNameInputRef.current?.select();
    }, 0);
  };

  const handleDeleteDecisionProfile = () => {
    if (!activeDecisionProfile) return;
    if (confirmDeleteDecisionId !== activeDecisionProfile.id) {
      setConfirmDeleteDecisionId(activeDecisionProfile.id);
      return;
    }
    const nextStore = deleteDecisionProfile(decisionProfileStore, activeDecisionProfile.id);
    commitDecisionProfileStore(nextStore, true);
    resetDecisionTransientState();
  };

  const handleApplyDecisionPreset = (preset: (typeof POPULAR_DECISION_PRESETS)[number]) => {
    if (disabled) return;
    const normalizedPresetBase = preset.baseUrl.replace(/\/+$/, '');
    const existingMatch = decisionProfileStore.profiles.find(
      (p) =>
        p.provider === preset.provider &&
        (p.baseUrl || '').trim().replace(/\/+$/, '') === normalizedPresetBase
    );
    if (existingMatch) {
      const nextStore = selectDecisionProfile(decisionProfileStore, existingMatch.id);
      commitDecisionProfileStore(nextStore, true);
      resetDecisionTransientState();
      return;
    }

    const normalizedCurrentBase = (activeDecisionProfile?.baseUrl || '').trim().replace(/\/+$/, '');
    const shouldCreateSeparate = Boolean(
      activeDecisionProfile &&
        activeDecisionProfile.apiKey.trim() &&
        (activeDecisionProfile.provider !== preset.provider ||
          normalizedCurrentBase !== normalizedPresetBase)
    );
    const nextStore = shouldCreateSeparate
      ? createDecisionProfile(decisionProfileStore, {
          name: preset.name,
          provider: preset.provider,
          baseUrl: preset.baseUrl,
          modelName: preset.modelName,
          apiKey: ''
        }).store
      : upsertActiveDecisionProfileFromFields(decisionProfileStore, {
          name: preset.name,
          provider: preset.provider,
          baseUrl: preset.baseUrl,
          modelName: preset.modelName,
          apiKey: activeDecisionProfile?.apiKey ?? ''
        });
    commitDecisionProfileStore(nextStore, true);
    resetDecisionTransientState();
  };

  const handleDecisionProfileNameChange = (name: string) => {
    const nextStore = activeDecisionProfile
      ? updateDecisionProfile(decisionProfileStore, activeDecisionProfile.id, { name })
      : upsertActiveDecisionProfileFromFields(decisionProfileStore, {
          name,
          provider: activeDecisionProvider,
          baseUrl: decisionConfig.baseUrl || '',
          apiKey: decisionConfig.apiKey || '',
          modelName: decisionConfig.modelName || activeDecisionDefaults.modelName
        });
    commitDecisionProfileStore(nextStore, false);
  };

  const handleDecisionProviderChange = (nextProvider: DecisionModelProvider) => {
    const currentProvider = activeDecisionProvider;
    const prevDefaults = getDecisionProviderDefaults(currentProvider);
    const nextDefaults = getDecisionProviderDefaults(nextProvider);

    const currentModel = (decisionConfig.modelName || '').trim();
    const isDefaultModel =
      !currentModel ||
      currentModel === prevDefaults.modelName ||
      currentModel === DEFAULT_DECISION_MODEL ||
      currentModel === DEFAULT_JEV_MODEL ||
      currentModel === 'typesafe/jev-1.14';

    const currentBase = (decisionConfig.baseUrl || '').trim().replace(/\/+$/, '');
    const isDefaultBase =
      !currentBase ||
      currentBase === DEFAULT_DECISION_BASE_URL ||
      currentBase === DEFAULT_JEV_BASE_URL;

    const currentName = (activeDecisionProfile?.name || '').trim();
    const isDefaultName =
      !currentName ||
      currentName === getDefaultDecisionProfileName(currentProvider);

    const nextStore = upsertActiveDecisionProfileFromFields(decisionProfileStore, {
      provider: nextProvider,
      ...(isDefaultName ? { name: getDefaultDecisionProfileName(nextProvider) } : {}),
      ...(isDefaultModel ? { modelName: nextDefaults.modelName } : {}),
      ...(isDefaultBase ? { baseUrl: '' } : {})
    });
    commitDecisionProfileStore(nextStore, true);
    resetDecisionTransientState();
  };

  const handleDecisionModelFieldChange = (
    field: 'baseUrl' | 'modelName' | 'apiKey',
    value: string
  ) => {
    const nextStore = upsertActiveDecisionProfileFromFields(decisionProfileStore, {
      provider: activeDecisionProvider,
      [field]: value
    });
    commitDecisionProfileStore(nextStore, true);
    setDecisionTestStatus('idle');
    setDecisionTestError(null);
    setConfirmDeleteDecisionId(null);
  };

  const handleStrategyChange = (strategy: 'two_step' | 'lit' | 'standard') => {
    if (disabled) return;
    setConfig((prev) => ({
      ...prev,
      enableProofreading: strategy === 'two_step',
      useRecommendedPrompts: strategy === 'lit'
    }));
  };

  const currentStrategy: 'two_step' | 'lit' | 'standard' = config.enableProofreading
    ? 'two_step'
    : config.useRecommendedPrompts
      ? 'lit'
      : 'standard';

  const handleFetchModels = async () => {
    if (!config.apiKey || !config.baseUrl) return;
    setIsFetchingModels(true);
    setModelFetchMsg(null);
    try {
      const service = new AiService(config);
      const models = await service.fetchModels();
      setAvailableModels(models);
      if (models.length === 0) {
        setModelFetchMsg({ type: 'error', text: '接口返回空模型列表，请手动输入模型名称' });
      } else {
        setModelFetchMsg({ type: 'success', text: `已拉取 ${models.length} 个可用模型` });
      }
    } catch (error: any) {
      console.error('Fetch models failed:', error);
      setModelFetchMsg({ type: 'error', text: error?.message || '拉取模型列表失败，请手动输入' });
    } finally {
      setIsFetchingModels(false);
    }
  };

  const handleTestConnection = async () => {
    if (testResetTimerRef.current) {
      clearTimeout(testResetTimerRef.current);
      testResetTimerRef.current = null;
    }
    setTestStatus('testing');
    setLastError(null);
    try {
      const service = new AiService(config);
      await service.testConnection();
      setTestStatus('success');
      testResetTimerRef.current = setTimeout(() => setTestStatus('idle'), 3000);
    } catch (error: any) {
      console.error(error);
      setTestStatus('error');
      setLastError(error.message || 'Failed to connect');
    }
  };

  const handleTestDecisionConnection = async () => {
    if (decisionTestResetTimerRef.current) {
      clearTimeout(decisionTestResetTimerRef.current);
      decisionTestResetTimerRef.current = null;
    }
    setDecisionTestStatus('testing');
    setDecisionTestError(null);
    try {
      const service = new DecisionModelService(decisionConfig);
      await service.testConnection();
      setDecisionTestStatus('success');
      decisionTestResetTimerRef.current = setTimeout(() => setDecisionTestStatus('idle'), 3000);
    } catch (error: any) {
      console.error(error);
      setDecisionTestStatus('error');
      setDecisionTestError(error.message || 'Failed to connect');
    }
  };

  if (!isOpen) return null;

  const languageTriggerLabel = showCustomInput
    ? !isPresetLanguage && config.sourceLanguage.trim()
      ? `自定义 (${config.sourceLanguage})`
      : '自定义语言'
    : LANGUAGES.find((l) => l.value === config.sourceLanguage)?.label || config.sourceLanguage;

  const inputBaseClass =
    'w-full px-3.5 py-2.5 text-xs border border-[#BDBDBD] focus:border-[#0A0A0A] outline-none font-mono text-[#0A0A0A] bg-white placeholder:text-[#767676] transition-colors disabled:opacity-50 disabled:cursor-not-allowed';

  return (
    <div
      className="fixed inset-0 z-50 bg-black/35 flex justify-end"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="翻译与模型设置"
        className="w-full max-w-[480px] bg-white border-l-2 border-[#0A0A0A] h-full flex flex-col"
      >
        {/* Header */}
        <div className="px-6 py-5 border-b border-[#D9D9D9] flex items-center justify-between gap-4 shrink-0 bg-white">
          <h2 className="font-serif text-xl font-semibold text-[#0A0A0A] leading-tight">
            翻译与模型设置
          </h2>
          <button
            type="button"
            onClick={onClose}
            className="px-4 py-2 bg-[#0A0A0A] text-white hover:bg-[#262626] text-xs font-medium tracking-wide shrink-0 whitespace-nowrap transition-colors"
          >
            完成
          </button>
        </div>

        {/* Underline Navigation Tabs */}
        <div className="px-6 border-b border-[#D9D9D9] flex items-center gap-7 text-[13px] shrink-0 bg-[#F5F5F5]">
          <button
            type="button"
            onClick={() => setActiveTab('api')}
            className={`py-3 -mb-px border-b-2 transition-colors whitespace-nowrap ${
              activeTab === 'api'
                ? 'border-[#0A0A0A] font-semibold text-[#0A0A0A]'
                : 'border-transparent text-[#636363] hover:text-[#0A0A0A]'
            }`}
          >
            API 与模型
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('prefs')}
            className={`py-3 -mb-px border-b-2 transition-colors whitespace-nowrap ${
              activeTab === 'prefs'
                ? 'border-[#0A0A0A] font-semibold text-[#0A0A0A]'
                : 'border-transparent text-[#636363] hover:text-[#0A0A0A]'
            }`}
          >
            翻译偏好
          </button>
        </div>

        {activeTab === 'api' ? (
          <div className="flex-1 px-6 py-5 space-y-5 overflow-y-auto custom-scrollbar text-xs">
            {/* Saved Profiles Section */}
            <section className="bg-[#F5F5F5] border border-[#D9D9D9] p-4 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-semibold text-[#0A0A0A] tabular-nums whitespace-nowrap">
                  已保存配置 ({profileStore.profiles.length})
                </span>
                <div className="flex items-center gap-1.5 shrink-0">
                  <button
                    type="button"
                    onClick={handleCreateProfile}
                    disabled={disabled}
                    className={`inline-flex items-center gap-1 text-[11px] font-medium px-2.5 py-1 bg-[#0A0A0A] text-white hover:bg-[#262626] transition-colors whitespace-nowrap shrink-0 ${
                      disabled ? 'opacity-40 cursor-not-allowed' : ''
                    }`}
                    title="新建空白 API 配置"
                  >
                    <Plus className="w-3 h-3 shrink-0" />
                    <span>新建</span>
                  </button>
                  {activeProfile && (
                    <button
                      type="button"
                      onClick={handleDuplicateProfile}
                      disabled={disabled}
                      className={`inline-flex items-center gap-1 text-[11px] font-medium px-2.5 py-1 border border-[#0A0A0A] bg-white text-[#0A0A0A] hover:bg-[#F2F2F2] transition-colors whitespace-nowrap shrink-0 ${
                        disabled ? 'opacity-40 cursor-not-allowed' : ''
                      }`}
                      title="复制当前配置"
                    >
                      <Copy className="w-3 h-3 shrink-0" />
                      <span>复制</span>
                    </button>
                  )}
                  {activeProfile && confirmDeleteId !== activeProfile.id && (
                    <button
                      type="button"
                      onClick={handleDeleteProfile}
                      disabled={disabled}
                      className={`inline-flex items-center gap-1 text-[11px] px-2.5 py-1 border border-[#BDBDBD] bg-white text-[#3A3A3A] hover:border-[#0A0A0A] hover:text-[#0A0A0A] transition-colors whitespace-nowrap shrink-0 ${
                        disabled ? 'opacity-40 cursor-not-allowed' : ''
                      }`}
                      title="删除当前配置"
                    >
                      <Trash2 className="w-3 h-3 shrink-0" />
                      <span>删除</span>
                    </button>
                  )}
                  {activeProfile && confirmDeleteId === activeProfile.id && (
                    <div className="flex items-center gap-1 shrink-0">
                      <button
                        type="button"
                        onClick={handleDeleteProfile}
                        disabled={disabled}
                        className="text-[11px] font-medium px-2.5 py-1 bg-[#0A0A0A] text-white hover:bg-[#262626] transition-colors whitespace-nowrap"
                      >
                        确认删除
                      </button>
                      <button
                        type="button"
                        onClick={() => setConfirmDeleteId(null)}
                        disabled={disabled}
                        className="text-[11px] px-2 py-1 border border-[#BDBDBD] bg-white text-[#3A3A3A] hover:border-[#0A0A0A] transition-colors whitespace-nowrap"
                      >
                        取消
                      </button>
                    </div>
                  )}
                </div>
              </div>

              {profileStore.profiles.length > 0 ? (
                <div className="relative">
                  <select
                    aria-label="选择已保存的 API 配置"
                    value={activeProfile?.id ?? ''}
                    onChange={(e) => handleSelectProfile(e.target.value)}
                    disabled={disabled}
                    className={`w-full appearance-none pl-3 pr-8 py-2 text-xs border border-[#0A0A0A] outline-none font-mono text-[#0A0A0A] bg-white cursor-pointer ${
                      disabled ? 'opacity-60 cursor-not-allowed' : ''
                    }`}
                  >
                    {profileStore.profiles.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name.trim() || '未命名配置'}
                        {p.modelName ? ` (${p.modelName})` : ''}
                        {!p.apiKey ? ' [未填密钥]' : ''}
                      </option>
                    ))}
                  </select>
                  <ChevronDown className="w-3.5 h-3.5 text-[#0A0A0A] pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2" />
                </div>
              ) : (
                <p className="text-[11px] leading-relaxed text-[#404040]">
                  暂无已保存配置，直接填写下方参数或点击「新建」即可建立多个方案并随时切换。
                </p>
              )}
            </section>

            {/* Quick Mainstream Provider Presets */}
            <div className="flex items-center gap-1.5 flex-wrap">
              <span className="text-[11px] text-[#636363] mr-1">常用接口</span>
              {POPULAR_API_PRESETS.map((preset) => {
                const isActive =
                  config.baseUrl.trim().replace(/\/+$/, '') === preset.baseUrl.replace(/\/+$/, '');
                return (
                  <button
                    key={preset.label}
                    type="button"
                    disabled={disabled}
                    onClick={() => handleApplyPreset(preset)}
                    className={`px-2.5 py-1 text-[11px] font-mono border transition-colors whitespace-nowrap ${
                      isActive
                        ? 'bg-[#0A0A0A] text-white border-[#0A0A0A] font-medium'
                        : 'bg-white text-[#0A0A0A] border-[#BDBDBD] hover:border-[#0A0A0A]'
                    } ${disabled ? 'opacity-40 cursor-not-allowed' : ''}`}
                  >
                    {preset.label}
                  </button>
                );
              })}
            </div>

            {/* Primary Endpoint Fields */}
            <section className="space-y-4">
              <div>
                <label className="block font-semibold text-[#0A0A0A] mb-1.5">
                  配置名称
                </label>
                <input
                  ref={profileNameInputRef}
                  type="text"
                  value={activeProfile?.name ?? ''}
                  onChange={(e) => handleProfileNameChange(e.target.value)}
                  onBlur={() => {
                    if (activeProfile && !activeProfile.name.trim()) {
                      handleProfileNameChange('未命名配置');
                    }
                  }}
                  disabled={disabled}
                  placeholder="例如：OpenAI / DeepSeek / OpenRouter"
                  className={inputBaseClass}
                />
              </div>

              <div>
                <label className="block font-semibold text-[#0A0A0A] mb-1.5">
                  接口地址 (Base URL)
                </label>
                <input
                  type="text"
                  value={config.baseUrl}
                  onChange={(e) => handleChange('baseUrl', e.target.value)}
                  disabled={disabled}
                  placeholder="https://api.openai.com/v1"
                  className={inputBaseClass}
                />
              </div>

              <div>
                <div className="flex items-center justify-between mb-1.5">
                  <label className="font-semibold text-[#0A0A0A]">模型名称</label>
                  <button
                    type="button"
                    onClick={handleFetchModels}
                    disabled={disabled || isFetchingModels || !config.apiKey || !config.baseUrl}
                    className={`inline-flex items-center gap-1 text-[11px] font-medium px-2.5 py-0.5 border border-[#0A0A0A] bg-white text-[#0A0A0A] hover:bg-[#F2F2F2] transition-colors whitespace-nowrap ${
                      disabled || isFetchingModels || !config.apiKey || !config.baseUrl
                        ? 'opacity-40 cursor-not-allowed'
                        : ''
                    }`}
                  >
                    <RefreshCw className={`w-2.5 h-2.5 ${isFetchingModels ? 'animate-spin' : ''}`} />
                    <span>{isFetchingModels ? '拉取中...' : '拉取模型'}</span>
                  </button>
                </div>
                <input
                  type="text"
                  value={config.modelName}
                  onChange={(e) => handleChange('modelName', e.target.value)}
                  disabled={disabled}
                  placeholder="gpt-4o"
                  className={inputBaseClass}
                />
                {availableModels.length > 0 && (
                  <div className="relative mt-2">
                    <select
                      value={availableModels.includes(config.modelName) ? config.modelName : ''}
                      onChange={(e) => {
                        if (e.target.value) handleChange('modelName', e.target.value);
                      }}
                      disabled={disabled}
                      className="w-full appearance-none pl-3 pr-8 py-2 text-xs border border-[#0A0A0A] outline-none font-mono text-[#0A0A0A] bg-[#F5F5F5] cursor-pointer"
                    >
                      <option value="">-- 从拉取结果中选择模型 ({availableModels.length}) --</option>
                      {availableModels.map((m) => (
                        <option key={m} value={m}>
                          {m}
                        </option>
                      ))}
                    </select>
                    <ChevronDown className="w-3.5 h-3.5 text-[#0A0A0A] pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2" />
                  </div>
                )}
                {modelFetchMsg && (
                  <p className="mt-1.5 text-[11px] font-medium text-[#0A0A0A]">
                    {modelFetchMsg.text}
                  </p>
                )}
              </div>

              <div>
                <div className="flex items-center justify-between mb-1.5">
                  <label className="font-semibold text-[#0A0A0A]">接口密钥</label>
                  <button
                    type="button"
                    onClick={() => setShowApiKey(!showApiKey)}
                    className="inline-flex items-center gap-1 text-[11px] text-[#3A3A3A] hover:text-[#0A0A0A] transition-colors"
                    title={showApiKey ? '隐藏密钥' : '显示密钥'}
                  >
                    {showApiKey ? <EyeOff className="w-3 h-3" /> : <Eye className="w-3 h-3" />}
                    <span>{showApiKey ? '隐藏' : '显示'}</span>
                  </button>
                </div>
                <input
                  type={showApiKey ? 'text' : 'password'}
                  value={config.apiKey}
                  onChange={(e) => handleChange('apiKey', e.target.value)}
                  disabled={disabled}
                  placeholder="请输入接口密钥"
                  className={inputBaseClass}
                />
              </div>
            </section>

            {/* Reasoning Effort */}
            <details className="group border border-[#D9D9D9] px-4 py-3 bg-[#F5F5F5]">
              <summary className="list-none [&::-webkit-details-marker]:hidden cursor-pointer font-semibold text-[#0A0A0A] select-none flex items-center justify-between gap-2">
                <span>高级参数：思考强度 (Reasoning Effort)</span>
                <ChevronRight className="w-3.5 h-3.5 text-[#0A0A0A] transition-transform duration-100 group-open:rotate-90 shrink-0" />
              </summary>
              <div className="pt-3 space-y-2">
                <div className="relative">
                  <select
                    aria-label="选择思考强度"
                    value={config.reasoningEffort || 'default'}
                    onChange={(e) => handleChange('reasoningEffort', e.target.value as ReasoningEffort)}
                    disabled={disabled}
                    className={`w-full appearance-none pl-3 pr-8 py-2 text-xs border border-[#0A0A0A] bg-white font-mono text-[#0A0A0A] outline-none cursor-pointer ${
                      disabled ? 'opacity-60 cursor-not-allowed' : ''
                    }`}
                  >
                    <option value="default">默认（不传参，沿用模型默认）</option>
                    <option value="none">关闭 (none)</option>
                    <option value="minimal">极低 (minimal)</option>
                    <option value="low">低 (low)</option>
                    <option value="medium">中 (medium)</option>
                    <option value="high">高 (high)</option>
                  </select>
                  <ChevronDown className="w-3.5 h-3.5 text-[#0A0A0A] pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2" />
                </div>
                <p className="text-[11px] text-[#404040] leading-relaxed">
                  适用于支持 reasoning_effort 的推理模型；若接口不支持会自动降级重发。
                </p>
              </div>
            </details>

            {/* Test Primary Connection */}
            <div className="space-y-2">
              <button
                type="button"
                onClick={handleTestConnection}
                disabled={disabled || testStatus === 'testing' || !config.apiKey || !config.baseUrl}
                className={`w-full flex items-center justify-center gap-2 py-2.5 text-xs font-medium tracking-wide border transition-colors ${
                  testStatus === 'success'
                    ? 'bg-[#0A0A0A] text-white border-[#0A0A0A]'
                    : testStatus === 'error'
                      ? 'bg-white text-[#0A0A0A] border-2 border-[#0A0A0A]'
                      : disabled || testStatus === 'testing' || !config.apiKey || !config.baseUrl
                        ? 'bg-[#F5F5F5] text-[#767676] border-[#D9D9D9] cursor-not-allowed'
                        : 'bg-[#0A0A0A] text-white border-[#0A0A0A] hover:bg-[#262626]'
                }`}
              >
                {testStatus === 'testing' ? (
                  <PlugZap className="w-3.5 h-3.5" />
                ) : testStatus === 'success' ? (
                  <CheckCircle2 className="w-3.5 h-3.5" />
                ) : testStatus === 'error' ? (
                  <XCircle className="w-3.5 h-3.5" />
                ) : (
                  <PlugZap className="w-3.5 h-3.5" />
                )}
                <span>
                  {testStatus === 'testing'
                    ? '正在测试连接...'
                    : testStatus === 'success'
                      ? '连接成功'
                      : testStatus === 'error'
                        ? '连接失败'
                        : '测试主接口连接'}
                </span>
              </button>

              {testStatus === 'error' && lastError && (
                <div className="text-[11px] text-[#0A0A0A] bg-[#F5F5F5] p-3 border border-[#0A0A0A] break-all font-mono leading-relaxed">
                  {lastError}
                </div>
              )}
            </div>

            {/* Auxiliary Decision Model */}
            <section className="border-t border-[#D9D9D9] pt-5 space-y-3.5">
              <div className="flex items-baseline justify-between gap-2">
                <span className="font-semibold text-[#0A0A0A]">辅助决策模型（可选）</span>
                <span className="text-[11px] font-mono text-[#3A3A3A]">
                  {isDecisionReady
                    ? `已启用 · ${decisionConfig.modelName || activeDecisionDefaults.modelName}`
                    : isDecisionEnabled
                      ? '待填密钥'
                      : '未配置'}
                </span>
              </div>

              <p className="text-xs text-[#404040] leading-relaxed">
                配置后，智能跳页与译后质检夹生词复核将自动交由该模型判断；支持 Google Decision 2 与 TypeSafe JEV，可保存多套方案随时切换。
              </p>

              {/* Saved Decision Profiles Section (mirroring LLM profile switcher) */}
              <div className="bg-[#F5F5F5] border border-[#D9D9D9] p-4 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-semibold text-[#0A0A0A] tabular-nums whitespace-nowrap">
                    已保存决策方案 ({decisionProfileStore.profiles.length})
                  </span>
                  <div className="flex items-center gap-1.5 shrink-0">
                    <button
                      type="button"
                      onClick={handleCreateDecisionProfile}
                      disabled={disabled}
                      className={`inline-flex items-center gap-1 text-[11px] font-medium px-2.5 py-1 bg-[#0A0A0A] text-white hover:bg-[#262626] transition-colors whitespace-nowrap shrink-0 ${
                        disabled ? 'opacity-40 cursor-not-allowed' : ''
                      }`}
                      title="新建决策模型配置"
                    >
                      <Plus className="w-3 h-3 shrink-0" />
                      <span>新建</span>
                    </button>
                    {isDecisionEnabled && activeDecisionProfile && (
                      <button
                        type="button"
                        onClick={handleDuplicateDecisionProfile}
                        disabled={disabled}
                        className={`inline-flex items-center gap-1 text-[11px] font-medium px-2.5 py-1 border border-[#0A0A0A] bg-white text-[#0A0A0A] hover:bg-[#F2F2F2] transition-colors whitespace-nowrap shrink-0 ${
                          disabled ? 'opacity-40 cursor-not-allowed' : ''
                        }`}
                        title="复制当前决策配置"
                      >
                        <Copy className="w-3 h-3 shrink-0" />
                        <span>复制</span>
                      </button>
                    )}
                    {isDecisionEnabled &&
                      activeDecisionProfile &&
                      confirmDeleteDecisionId !== activeDecisionProfile.id && (
                        <button
                          type="button"
                          onClick={handleDeleteDecisionProfile}
                          disabled={disabled}
                          className={`inline-flex items-center gap-1 text-[11px] px-2.5 py-1 border border-[#BDBDBD] bg-white text-[#3A3A3A] hover:border-[#0A0A0A] hover:text-[#0A0A0A] transition-colors whitespace-nowrap shrink-0 ${
                            disabled ? 'opacity-40 cursor-not-allowed' : ''
                          }`}
                          title="删除当前决策配置"
                        >
                          <Trash2 className="w-3 h-3 shrink-0" />
                          <span>删除</span>
                        </button>
                      )}
                    {isDecisionEnabled &&
                      activeDecisionProfile &&
                      confirmDeleteDecisionId === activeDecisionProfile.id && (
                        <div className="flex items-center gap-1 shrink-0">
                          <button
                            type="button"
                            onClick={handleDeleteDecisionProfile}
                            disabled={disabled}
                            className="text-[11px] font-medium px-2.5 py-1 bg-[#0A0A0A] text-white hover:bg-[#262626] transition-colors whitespace-nowrap"
                          >
                            确认删除
                          </button>
                          <button
                            type="button"
                            onClick={() => setConfirmDeleteDecisionId(null)}
                            disabled={disabled}
                            className="text-[11px] px-2 py-1 border border-[#BDBDBD] bg-white text-[#3A3A3A] hover:border-[#0A0A0A] transition-colors whitespace-nowrap"
                          >
                            取消
                          </button>
                        </div>
                      )}
                  </div>
                </div>

                <div className="relative">
                  <select
                    aria-label="选择已保存的决策配置"
                    value={isDecisionEnabled && activeDecisionProfile ? activeDecisionProfile.id : 'none'}
                    onChange={(e) => handleSelectDecisionOption(e.target.value)}
                    disabled={disabled}
                    className={`w-full appearance-none pl-3 pr-8 py-2 text-xs border border-[#0A0A0A] outline-none font-mono text-[#0A0A0A] bg-white cursor-pointer ${
                      disabled ? 'opacity-60 cursor-not-allowed' : ''
                    }`}
                  >
                    <option value="none">不配置（默认：仅本地规则 + 人工复核）</option>
                    {decisionProfileStore.profiles.length > 0 ? (
                      decisionProfileStore.profiles.map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.name.trim() || '未命名决策方案'}
                          {p.modelName ? ` (${p.modelName})` : ''}
                          {!p.apiKey.trim() ? ' [未填密钥]' : ''}
                        </option>
                      ))
                    ) : (
                      <>
                        <option value="__quick:gemini-decision-2">
                          Google Decision 2 (gemini-decision-2)
                        </option>
                        <option value="__quick:jev">
                          TypeSafe JEV (jev-latest)
                        </option>
                      </>
                    )}
                  </select>
                  <ChevronDown className="w-3.5 h-3.5 text-[#0A0A0A] pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2" />
                </div>
              </div>

              {/* Quick Decision Presets */}
              <div className="flex items-center gap-1.5 flex-wrap">
                <span className="text-[11px] text-[#636363] mr-1">常用决策</span>
                {POPULAR_DECISION_PRESETS.map((preset) => {
                  const normalizedCurrentBase = (decisionConfig.baseUrl || '')
                    .trim()
                    .replace(/\/+$/, '');
                  const normalizedPresetBase = preset.baseUrl.replace(/\/+$/, '');
                  const isActive =
                    isDecisionEnabled &&
                    activeDecisionProvider === preset.provider &&
                    normalizedCurrentBase === normalizedPresetBase;
                  return (
                    <button
                      key={preset.label}
                      type="button"
                      disabled={disabled}
                      onClick={() => handleApplyDecisionPreset(preset)}
                      className={`px-2.5 py-1 text-[11px] font-mono border transition-colors whitespace-nowrap ${
                        isActive
                          ? 'bg-[#0A0A0A] text-white border-[#0A0A0A] font-medium'
                          : 'bg-white text-[#0A0A0A] border-[#BDBDBD] hover:border-[#0A0A0A]'
                      } ${disabled ? 'opacity-40 cursor-not-allowed' : ''}`}
                    >
                      {preset.label}
                    </button>
                  );
                })}
              </div>

              {isDecisionEnabled && (
                <div className="space-y-3 pt-2 border-t border-[#E5E5E5]">
                  <div>
                    <label className="block font-semibold text-[#0A0A0A] mb-1">
                      决策方案名称
                    </label>
                    <input
                      ref={decisionProfileNameInputRef}
                      type="text"
                      value={activeDecisionProfile?.name ?? ''}
                      onChange={(e) => handleDecisionProfileNameChange(e.target.value)}
                      onBlur={() => {
                        if (activeDecisionProfile && !activeDecisionProfile.name.trim()) {
                          handleDecisionProfileNameChange(
                            getDefaultDecisionProfileName(activeDecisionProvider)
                          );
                        }
                      }}
                      disabled={disabled}
                      placeholder="例如：Google Decision 2 / TypeSafe JEV / OpenRouter JEV"
                      className={inputBaseClass}
                    />
                  </div>

                  <div>
                    <label className="block font-semibold text-[#0A0A0A] mb-1">
                      决策模型协议
                    </label>
                    <div className="relative">
                      <select
                        aria-label="选择辅助决策模型"
                        value={activeDecisionProvider}
                        onChange={(e) =>
                          handleDecisionProviderChange(e.target.value as DecisionModelProvider)
                        }
                        disabled={disabled}
                        className="w-full appearance-none pl-3 pr-8 py-2.5 border border-[#BDBDBD] focus:border-[#0A0A0A] bg-white font-mono text-xs text-[#0A0A0A] outline-none cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
                      >
                        <option value="gemini-decision-2">Google Decision 2 (gemini-decision-2)</option>
                        <option value="jev">TypeSafe JEV (jev-latest / System One)</option>
                      </select>
                      <ChevronDown className="w-3.5 h-3.5 text-[#0A0A0A] pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2" />
                    </div>
                  </div>

                  <div>
                    <label className="block font-semibold text-[#0A0A0A] mb-1">
                      决策接口地址 (可选)
                    </label>
                    <input
                      type="text"
                      value={decisionConfig.baseUrl || ''}
                      onChange={(e) => handleDecisionModelFieldChange('baseUrl', e.target.value)}
                      disabled={disabled}
                      placeholder={activeDecisionDefaults.baseUrl}
                      className={inputBaseClass}
                    />
                  </div>

                  <div>
                    <label className="block font-semibold text-[#0A0A0A] mb-1">
                      决策模型名称
                    </label>
                    <input
                      type="text"
                      value={activeDecisionProfile ? activeDecisionProfile.modelName : decisionConfig.modelName}
                      onChange={(e) => handleDecisionModelFieldChange('modelName', e.target.value)}
                      onBlur={() => {
                        if (activeDecisionProfile && !activeDecisionProfile.modelName.trim()) {
                          handleDecisionModelFieldChange('modelName', activeDecisionDefaults.modelName);
                        }
                      }}
                      disabled={disabled}
                      placeholder={activeDecisionDefaults.modelName}
                      className={inputBaseClass}
                    />
                  </div>

                  <div>
                    <div className="flex items-center justify-between mb-1">
                      <label className="font-semibold text-[#0A0A0A]">决策模型 API Key</label>
                      <button
                        type="button"
                        onClick={() => setShowDecisionApiKey(!showDecisionApiKey)}
                        className="inline-flex items-center gap-1 text-[11px] text-[#3A3A3A] hover:text-[#0A0A0A]"
                      >
                        {showDecisionApiKey ? <EyeOff className="w-3 h-3" /> : <Eye className="w-3 h-3" />}
                        <span>{showDecisionApiKey ? '隐藏' : '显示'}</span>
                      </button>
                    </div>
                    <input
                      type={showDecisionApiKey ? 'text' : 'password'}
                      value={decisionConfig.apiKey}
                      onChange={(e) => handleDecisionModelFieldChange('apiKey', e.target.value)}
                      disabled={disabled}
                      placeholder={
                        activeDecisionProvider === 'jev'
                          ? '请输入 TypeSafe / JEV API Key'
                          : '请输入 Google Decision API Key'
                      }
                      className={inputBaseClass}
                    />
                  </div>

                  <button
                    type="button"
                    onClick={handleTestDecisionConnection}
                    disabled={disabled || decisionTestStatus === 'testing' || !decisionConfig.apiKey.trim()}
                    className={`w-full flex items-center justify-center gap-2 py-2 text-xs font-medium border transition-colors ${
                      decisionTestStatus === 'success'
                        ? 'bg-[#0A0A0A] text-white border-[#0A0A0A]'
                        : disabled || decisionTestStatus === 'testing' || !decisionConfig.apiKey.trim()
                          ? 'bg-[#F5F5F5] text-[#767676] border-[#D9D9D9] cursor-not-allowed'
                          : 'bg-white hover:bg-[#F2F2F2] text-[#0A0A0A] border-[#0A0A0A]'
                    }`}
                  >
                    {decisionTestStatus === 'testing' ? (
                      <PlugZap className="w-3.5 h-3.5" />
                    ) : decisionTestStatus === 'success' ? (
                      <CheckCircle2 className="w-3.5 h-3.5" />
                    ) : decisionTestStatus === 'error' ? (
                      <XCircle className="w-3.5 h-3.5" />
                    ) : (
                      <PlugZap className="w-3.5 h-3.5" />
                    )}
                    <span>
                      {decisionTestStatus === 'testing'
                        ? '正在测试决策模型...'
                        : decisionTestStatus === 'success'
                          ? '决策模型连接成功'
                          : decisionTestStatus === 'error'
                            ? '决策模型连接失败'
                            : '测试决策模型连接'}
                    </span>
                  </button>

                  {decisionTestStatus === 'error' && decisionTestError && (
                    <div className="text-[11px] text-[#0A0A0A] bg-[#F5F5F5] p-3 border border-[#0A0A0A] break-all font-mono leading-relaxed">
                      {decisionTestError}
                    </div>
                  )}
                </div>
              )}
            </section>
          </div>
        ) : (
          <div className="flex-1 px-6 py-5 space-y-6 overflow-y-auto custom-scrollbar text-xs">
            {/* Source Language */}
            <section className="space-y-2.5">
              <div className="flex items-center justify-between">
                <label className="font-semibold text-[#0A0A0A]">原文语言</label>
                {isAutoDetectedCurrent && (
                  <span className="text-[11px] text-[#0A0A0A] font-medium">已自动识别</span>
                )}
              </div>

              <div className="relative" ref={langRef}>
                <button
                  type="button"
                  onClick={() => !disabled && setIsLangOpen(!isLangOpen)}
                  disabled={disabled}
                  className={`w-full flex items-center justify-between px-3.5 py-2.5 bg-white border ${
                    isLangOpen ? 'border-[#0A0A0A]' : 'border-[#BDBDBD] hover:border-[#0A0A0A]'
                  } text-xs text-[#0A0A0A] outline-none transition-colors cursor-pointer ${
                    disabled ? 'opacity-60 cursor-not-allowed' : ''
                  }`}
                >
                  <div className="flex items-center gap-2">
                    <Globe className="w-3.5 h-3.5 text-[#3A3A3A]" />
                    <span>{languageTriggerLabel}</span>
                  </div>
                  <ChevronDown
                    className={`w-3.5 h-3.5 text-[#0A0A0A] transition-transform duration-100 ${
                      isLangOpen ? 'rotate-180' : ''
                    }`}
                  />
                </button>

                {isLangOpen && (
                  <div className="absolute z-50 w-full mt-1 bg-white border border-[#0A0A0A] overflow-hidden">
                    <div className="max-h-60 overflow-y-auto custom-scrollbar py-1">
                      {LANGUAGES.map((lang) => (
                        <button
                          key={lang.value}
                          type="button"
                          onClick={() => {
                            setIsCustomLangMode(false);
                            handleChange('sourceLanguage', lang.value);
                            setIsLangOpen(false);
                          }}
                          className={`w-full flex items-center justify-between px-4 py-2 text-xs transition-colors ${
                            !showCustomInput && config.sourceLanguage === lang.value
                              ? 'bg-[#0A0A0A] text-white font-medium'
                              : 'text-[#0A0A0A] hover:bg-[#F2F2F2]'
                          }`}
                        >
                          <span>{lang.label}</span>
                          {!showCustomInput && config.sourceLanguage === lang.value && (
                            <Check className="w-3.5 h-3.5 text-white" />
                          )}
                        </button>
                      ))}
                      <div className="my-1 border-t border-[#E5E5E5]" />
                      <button
                        type="button"
                        onClick={() => {
                          setIsCustomLangMode(true);
                          setIsLangOpen(false);
                          setTimeout(() => customLangInputRef.current?.focus(), 0);
                        }}
                        className={`w-full flex items-center justify-between px-4 py-2 text-xs transition-colors ${
                          showCustomInput
                            ? 'bg-[#0A0A0A] text-white font-medium'
                            : 'text-[#0A0A0A] hover:bg-[#F2F2F2]'
                        }`}
                      >
                        <span>自定义语言...</span>
                        {showCustomInput && <Check className="w-3.5 h-3.5 text-white" />}
                      </button>
                    </div>
                  </div>
                )}
              </div>

              {showCustomInput && (
                <input
                  ref={customLangInputRef}
                  type="text"
                  value={config.sourceLanguage}
                  onChange={(e) => handleChange('sourceLanguage', e.target.value)}
                  disabled={disabled}
                  placeholder="输入原文语言，如：荷兰语、Arabic、拉丁语"
                  className={inputBaseClass}
                />
              )}
            </section>

            {/* Translation Strategy */}
            <section className="space-y-2.5">
              <label className="block font-semibold text-[#0A0A0A]">翻译策略</label>

              <div className="space-y-2">
                <label
                  title="初译后执行二轮审校润色（两步翻译）"
                  className={`flex items-center gap-3 px-3.5 py-3 border cursor-pointer transition-colors ${
                    currentStrategy === 'two_step'
                      ? 'border-[#0A0A0A] bg-[#F5F5F5]'
                      : 'border-[#D9D9D9] hover:border-[#0A0A0A] bg-white'
                  } ${disabled ? 'opacity-60 cursor-not-allowed' : ''}`}
                >
                  <input
                    type="radio"
                    name="translation-strategy"
                    checked={currentStrategy === 'two_step'}
                    onChange={() => handleStrategyChange('two_step')}
                    disabled={disabled}
                    className="accent-[#0A0A0A]"
                  />
                  <span className="font-medium text-[#0A0A0A]">两步翻译</span>
                </label>

                <label
                  title="Lit 单步精译"
                  className={`flex items-center gap-3 px-3.5 py-3 border cursor-pointer transition-colors ${
                    currentStrategy === 'lit'
                      ? 'border-[#0A0A0A] bg-[#F5F5F5]'
                      : 'border-[#D9D9D9] hover:border-[#0A0A0A] bg-white'
                  } ${disabled ? 'opacity-60 cursor-not-allowed' : ''}`}
                >
                  <input
                    type="radio"
                    name="translation-strategy"
                    checked={currentStrategy === 'lit'}
                    onChange={() => handleStrategyChange('lit')}
                    disabled={disabled}
                    className="accent-[#0A0A0A]"
                  />
                  <span className="font-medium text-[#0A0A0A]">Lit 单步精译</span>
                </label>

                <label
                  title="标准直译"
                  className={`flex items-center gap-3 px-3.5 py-3 border cursor-pointer transition-colors ${
                    currentStrategy === 'standard'
                      ? 'border-[#0A0A0A] bg-[#F5F5F5]'
                      : 'border-[#D9D9D9] hover:border-[#0A0A0A] bg-white'
                  } ${disabled ? 'opacity-60 cursor-not-allowed' : ''}`}
                >
                  <input
                    type="radio"
                    name="translation-strategy"
                    checked={currentStrategy === 'standard'}
                    onChange={() => handleStrategyChange('standard')}
                    disabled={disabled}
                    className="accent-[#0A0A0A]"
                  />
                  <span className="font-medium text-[#0A0A0A]">标准直译</span>
                </label>
              </div>
            </section>

            {/* Workflow Switches */}
            <section className="space-y-2 border-t border-[#E5E5E5] pt-5">
              <label
                className={`flex items-center justify-between gap-4 px-3.5 py-3 border border-[#D9D9D9] hover:border-[#0A0A0A] bg-white cursor-pointer transition-colors ${
                  disabled ? 'opacity-60 cursor-not-allowed' : ''
                }`}
                title="保持全书术语一致性"
              >
                <span className="font-medium text-[#0A0A0A]">全书术语库</span>
                <input
                  type="checkbox"
                  checked={config.enableGlossary}
                  onChange={(e) => handleChange('enableGlossary', e.target.checked)}
                  disabled={disabled}
                  className="w-4 h-4 accent-[#0A0A0A] shrink-0"
                />
              </label>

              <label
                className={`flex items-center justify-between gap-4 px-3.5 py-3 border border-[#D9D9D9] hover:border-[#0A0A0A] bg-white cursor-pointer transition-colors ${
                  disabled ? 'opacity-60 cursor-not-allowed' : ''
                }`}
                title="自动识别并跳过扉页、版权页、目录等"
              >
                <span className="font-medium text-[#0A0A0A]">智能跳页</span>
                <input
                  type="checkbox"
                  checked={config.smartSkip}
                  onChange={(e) => handleChange('smartSkip', e.target.checked)}
                  disabled={disabled}
                  className="w-4 h-4 accent-[#0A0A0A] shrink-0"
                />
              </label>
            </section>

            <section className="space-y-2.5 border-t border-[#E5E5E5] pt-5">
              <label className="block font-semibold text-[#0A0A0A]">默认下载版本</label>
              <div className="relative">
                <select
                  aria-label="选择默认下载版本"
                  value={normalizeExportVersion(config.defaultExportVersion)}
                  onChange={(e) =>
                    handleChange('defaultExportVersion', e.target.value as ExportVersionOption)
                  }
                  disabled={disabled}
                  className={`w-full appearance-none pl-3.5 pr-8 py-2.5 text-xs border border-[#BDBDBD] focus:border-[#0A0A0A] outline-none text-[#0A0A0A] bg-white cursor-pointer transition-colors ${
                    disabled ? 'opacity-60 cursor-not-allowed' : ''
                  }`}
                >
                  <optgroup label="微信读书专版（推荐）">
                    {EXPORT_VARIANTS.filter((v) => v.wereadMode).map((v) => (
                      <option key={v.id} value={v.id}>
                        {v.editionLabel} · {v.label}
                      </option>
                    ))}
                  </optgroup>
                  <optgroup label="通用电子版">
                    {EXPORT_VARIANTS.filter((v) => !v.wereadMode).map((v) => (
                      <option key={v.id} value={v.id}>
                        {v.editionLabel} · {v.label}
                      </option>
                    ))}
                  </optgroup>
                  <optgroup label="全版本合集">
                    <option value="all_zip">打包下载全 6 版本 (.zip)</option>
                  </optgroup>
                </select>
                <ChevronDown className="w-3.5 h-3.5 text-[#0A0A0A] pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2" />
              </div>
              <p className="text-[11px] text-[#595959] leading-relaxed">
                翻译完成自动导出及点击顶部「导出电子书」时将默认下载此版本。
              </p>
            </section>

            {/* Book Context */}
            <section className="space-y-2 border-t border-[#E5E5E5] pt-5">
              <label className="block font-semibold text-[#0A0A0A]">
                书籍背景与补充说明
              </label>
              <textarea
                value={config.additionalContext}
                onChange={(e) => handleChange('additionalContext', e.target.value)}
                disabled={disabled}
                placeholder="例如：社会学专著，保持克制学术笔调，保留专有名词中文惯译。"
                rows={4}
                className="w-full p-3.5 border border-[#BDBDBD] focus:border-[#0A0A0A] outline-none text-xs leading-relaxed resize-y bg-white text-[#0A0A0A] placeholder:text-[#767676] transition-colors"
              />
            </section>
          </div>
        )}
      </div>
    </div>
  );
};

export default SettingsPanel;
