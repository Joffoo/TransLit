import React, { useState, useRef, useEffect } from 'react';
import {
  BookA,
  Sparkles,
  ScanEye,
  ChevronDown,
  Key,
  Link as LinkIcon,
  Cpu,
  Brain,
  PlugZap,
  CheckCircle2,
  XCircle,
  Globe,
  Check,
  FileCheck,
  RefreshCw,
  Plus,
  Copy,
  Trash2,
  Eye,
  EyeOff,
  Tag
} from 'lucide-react';
import {
  ApiProfileStore,
  AppConfig,
  DecisionModelConfig,
  ReasoningEffort
} from '../types';
import { AiService } from '../services/geminiService';
import { LanguageDetectionSource } from '../services/languageDetectionService';
import {
  DEFAULT_DECISION_BASE_URL,
  DEFAULT_DECISION_MODEL,
  DecisionModelService
} from '../services/decisionModelService';
import {
  createProfile,
  deleteProfile,
  duplicateProfile,
  getActiveProfile,
  getEffectiveApiConfig,
  hasConfiguredDecisionModel,
  hasValidApiProfileStore,
  loadApiProfileStore,
  loadDecisionModelConfig,
  saveApiProfileStore,
  saveDecisionModelConfig,
  selectProfile,
  updateProfile,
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
  const [showApiKey, setShowApiKey] = useState(false);
  const [showDecisionApiKey, setShowDecisionApiKey] = useState(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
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

  const decisionConfig: DecisionModelConfig = config.decisionModel ?? loadDecisionModelConfig();
  const isDecisionEnabled = decisionConfig.enabled;
  const isDecisionReady = hasConfiguredDecisionModel(decisionConfig);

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
    setConfig((prev) => {
      const next = { ...prev, [field]: value };
      if (field === 'enableProofreading' && value === true) {
        next.useRecommendedPrompts = false;
      } else if (field === 'useRecommendedPrompts' && value === true) {
        next.enableProofreading = false;
      }
      return next;
    });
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

  const handleDecisionModelChange = (patch: Partial<DecisionModelConfig>) => {
    const nextDecision: DecisionModelConfig = {
      ...decisionConfig,
      provider: 'gemini-decision-2',
      ...patch
    };
    saveDecisionModelConfig(nextDecision);
    setConfig((prev) => ({
      ...prev,
      decisionModel: nextDecision
    }));
    setDecisionTestStatus('idle');
    setDecisionTestError(null);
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

  return (
    <div
      className="fixed inset-0 z-50 bg-black/40 flex justify-end"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="翻译与模型设置"
        className="w-full max-w-[460px] bg-white border-l border-black h-full flex flex-col shadow-2xl"
      >
        <div className="px-5 py-4 border-b border-black flex items-center justify-between gap-3 shrink-0 bg-white">
          <div className="min-w-0">
            <h2 className="font-mono text-sm font-bold uppercase tracking-widest text-black">
              翻译与模型设置
            </h2>
            <p className="text-xs text-neutral-500 mt-0.5 truncate">
              配置仅保存在本地浏览器，不经过任何后端
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="px-3 py-1.5 border border-black bg-black text-white hover:bg-neutral-800 text-xs font-mono font-bold shrink-0 whitespace-nowrap"
          >
            完成
          </button>
        </div>

        <div className="px-5 pt-2.5 border-b border-neutral-300 flex gap-5 text-xs font-mono shrink-0 bg-neutral-50">
          <button
            type="button"
            onClick={() => setActiveTab('api')}
            className={`pb-2.5 border-b-2 transition-colors whitespace-nowrap ${
              activeTab === 'api'
                ? 'border-black font-bold text-black'
                : 'border-transparent text-neutral-500 hover:text-black'
            }`}
          >
            API 与模型
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('prefs')}
            className={`pb-2.5 border-b-2 transition-colors whitespace-nowrap ${
              activeTab === 'prefs'
                ? 'border-black font-bold text-black'
                : 'border-transparent text-neutral-500 hover:text-black'
            }`}
          >
            翻译偏好
          </button>
        </div>

        {activeTab === 'api' ? (
          <div className="flex-1 p-5 space-y-4 overflow-y-auto custom-scrollbar text-xs">
            <div className="border border-black p-3.5 space-y-3 bg-neutral-50">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-mono font-bold text-black uppercase whitespace-nowrap">
                  已保存配置 ({profileStore.profiles.length})
                </span>
                <div className="flex items-center gap-1.5 shrink-0">
                  <button
                    type="button"
                    onClick={handleCreateProfile}
                    disabled={disabled}
                    className={`flex items-center gap-1 text-[11px] font-mono font-bold px-2.5 py-1 border border-black bg-black text-white hover:bg-neutral-800 transition-colors whitespace-nowrap shrink-0 ${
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
                      className={`flex items-center gap-1 text-[11px] font-mono font-bold px-2.5 py-1 border border-black bg-white text-black hover:bg-neutral-100 transition-colors whitespace-nowrap shrink-0 ${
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
                      className={`flex items-center gap-1 text-[11px] font-mono font-bold px-2.5 py-1 border border-neutral-300 bg-white text-neutral-700 hover:border-black hover:text-black transition-colors whitespace-nowrap shrink-0 ${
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
                        className="text-[11px] font-mono font-bold px-2 py-1 border border-black bg-black text-white hover:bg-neutral-800 transition-colors whitespace-nowrap"
                      >
                        确认删除
                      </button>
                      <button
                        type="button"
                        onClick={() => setConfirmDeleteId(null)}
                        disabled={disabled}
                        className="text-[11px] font-mono font-bold px-2 py-1 border border-neutral-300 bg-white text-black hover:border-black transition-colors whitespace-nowrap"
                      >
                        取消
                      </button>
                    </div>
                  )}
                </div>
              </div>

              {profileStore.profiles.length > 0 ? (
                <select
                  aria-label="选择已保存的 API 配置"
                  value={activeProfile?.id ?? ''}
                  onChange={(e) => handleSelectProfile(e.target.value)}
                  disabled={disabled}
                  className={`w-full px-3 py-2 text-xs rounded-none border border-black focus:ring-0 outline-none font-mono text-black bg-white cursor-pointer ${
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
              ) : (
                <p className="text-[11px] text-neutral-500 font-mono">
                  暂无已保存配置，直接填写下方信息或点击「新建」即可保存多个 API 方案并随时切换。
                </p>
              )}
            </div>

            <div className="space-y-3">
              <div>
                <label className="flex items-center gap-1.5 font-mono font-bold text-black mb-1 uppercase">
                  <Tag className="w-3 h-3" />
                  <span>配置名称</span>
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
                  placeholder="例如：NVIDIA DeepSeek / OpenAI / 中转站"
                  className="w-full px-3 py-2 text-xs rounded-none border border-neutral-300 focus:border-black focus:ring-0 outline-none font-mono text-black bg-white"
                />
              </div>

              <div>
                <label className="flex items-center gap-1.5 font-mono font-bold text-black mb-1 uppercase">
                  <LinkIcon className="w-3 h-3" />
                  <span>接口地址 (Base URL)</span>
                </label>
                <input
                  type="text"
                  value={config.baseUrl}
                  onChange={(e) => handleChange('baseUrl', e.target.value)}
                  disabled={disabled}
                  placeholder="https://integrate.api.nvidia.com/v1"
                  className="w-full px-3 py-2 text-xs rounded-none border border-neutral-300 focus:border-black focus:ring-0 outline-none font-mono text-black bg-white"
                />
              </div>

              <div>
                <div className="flex items-center justify-between mb-1">
                  <label className="flex items-center gap-1.5 font-mono font-bold text-black uppercase">
                    <Cpu className="w-3 h-3" />
                    <span>模型名称</span>
                  </label>
                  <button
                    type="button"
                    onClick={handleFetchModels}
                    disabled={disabled || isFetchingModels || !config.apiKey || !config.baseUrl}
                    className={`flex items-center gap-1 text-[11px] font-mono font-bold px-2 py-0.5 border border-black bg-white text-black hover:bg-neutral-100 transition-colors whitespace-nowrap ${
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
                  placeholder="minimaxai/minimax-m2.1"
                  className="w-full px-3 py-2 text-xs rounded-none border border-neutral-300 focus:border-black focus:ring-0 outline-none font-mono text-black bg-white"
                />
                {availableModels.length > 0 && (
                  <select
                    value={availableModels.includes(config.modelName) ? config.modelName : ''}
                    onChange={(e) => {
                      if (e.target.value) handleChange('modelName', e.target.value);
                    }}
                    disabled={disabled}
                    className="mt-2 w-full px-3 py-2 text-xs rounded-none border border-neutral-300 focus:border-black focus:ring-0 outline-none font-mono text-black bg-neutral-50 cursor-pointer"
                  >
                    <option value="">-- 从拉取结果中选择模型 ({availableModels.length}) --</option>
                    {availableModels.map((m) => (
                      <option key={m} value={m}>
                        {m}
                      </option>
                    ))}
                  </select>
                )}
                {modelFetchMsg && (
                  <p
                    className={`mt-1.5 text-[11px] font-mono ${
                      modelFetchMsg.type === 'error' ? 'text-red-600' : 'text-neutral-600'
                    }`}
                  >
                    {modelFetchMsg.text}
                  </p>
                )}
              </div>

              <div>
                <div className="flex items-center justify-between mb-1">
                  <label className="flex items-center gap-1.5 font-mono font-bold text-black uppercase">
                    <Key className="w-3 h-3" />
                    <span>接口密钥</span>
                  </label>
                  <button
                    type="button"
                    onClick={() => setShowApiKey(!showApiKey)}
                    className="flex items-center gap-1 text-[11px] font-mono text-neutral-600 hover:text-black transition-colors"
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
                  className="w-full px-3 py-2 text-xs rounded-none border border-neutral-300 focus:border-black focus:ring-0 outline-none font-mono text-black bg-white"
                />
              </div>
            </div>

            <details className="border border-neutral-300 px-3 py-2.5 bg-white">
              <summary className="cursor-pointer font-mono font-bold text-neutral-800 select-none flex items-center gap-1.5">
                <Brain className="w-3.5 h-3.5 text-black inline mr-1" />
                <span>高级参数：思考强度 (Reasoning Effort)</span>
              </summary>
              <div className="pt-2.5 space-y-1.5">
                <select
                  aria-label="选择思考强度"
                  value={config.reasoningEffort || 'default'}
                  onChange={(e) => handleChange('reasoningEffort', e.target.value as ReasoningEffort)}
                  disabled={disabled}
                  className={`w-full px-3 py-2 text-xs rounded-none border border-neutral-300 focus:border-black bg-white font-mono text-black outline-none cursor-pointer ${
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
                <p className="text-[11px] text-neutral-500 font-mono leading-relaxed">
                  适用于支持 reasoning_effort 的推理模型；若接口不支持会自动降级重发。
                </p>
              </div>
            </details>

            <div className="space-y-2">
              <button
                type="button"
                onClick={handleTestConnection}
                disabled={disabled || testStatus === 'testing' || !config.apiKey || !config.baseUrl}
                className={`w-full flex items-center justify-center gap-2 py-2.5 rounded-none text-xs font-mono font-bold tracking-widest uppercase border border-black transition-colors ${
                  testStatus === 'success'
                    ? 'bg-white text-black'
                    : 'bg-black text-white hover:bg-neutral-800'
                } ${
                  disabled || testStatus === 'testing' || !config.apiKey || !config.baseUrl
                    ? 'opacity-50 cursor-not-allowed'
                    : ''
                }`}
              >
                {testStatus === 'testing' ? (
                  <PlugZap className="w-3.5 h-3.5 animate-pulse" />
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
                <div className="text-[11px] text-white bg-black p-2.5 border border-black break-all font-mono leading-relaxed">
                  {lastError}
                </div>
              )}
            </div>

            <div className="border border-black bg-neutral-50 p-3.5 space-y-3">
              <div className="flex items-center justify-between gap-2">
                <span className="font-mono font-bold text-black">辅助决策模型（可选）</span>
                <span
                  className={`px-2 py-0.5 border font-mono text-[11px] ${
                    isDecisionReady
                      ? 'bg-black text-white border-black font-bold'
                      : isDecisionEnabled
                        ? 'bg-amber-50 text-amber-900 border-amber-300'
                        : 'bg-white text-neutral-600 border-neutral-300'
                  }`}
                >
                  {isDecisionReady
                    ? `已启用 · ${decisionConfig.modelName || DEFAULT_DECISION_MODEL}`
                    : isDecisionEnabled
                      ? '待填密钥'
                      : '未配置'}
                </span>
              </div>

              <p className="text-xs text-neutral-600 leading-relaxed">
                配置后，智能跳页与译后质检夹生词复核将自动交由该模型判断；留空不配置则沿用本地规则与人工复核。
              </p>

              <select
                aria-label="选择辅助决策模型"
                value={isDecisionEnabled ? 'gemini-decision-2' : 'none'}
                onChange={(e) =>
                  handleDecisionModelChange({
                    enabled: e.target.value !== 'none',
                    modelName: decisionConfig.modelName || DEFAULT_DECISION_MODEL
                  })
                }
                disabled={disabled}
                className="w-full px-3 py-2 border border-black bg-white font-mono text-xs text-black outline-none cursor-pointer"
              >
                <option value="none">不配置（默认：仅本地规则 + 人工复核）</option>
                <option value="gemini-decision-2">Google Decision 2 (gemini-decision-2)</option>
              </select>

              {isDecisionEnabled && (
                <div className="space-y-2.5 pt-1 border-t border-neutral-200">
                  <div>
                    <label className="block font-mono font-bold text-black mb-1">
                      决策接口地址 (可选)
                    </label>
                    <input
                      type="text"
                      value={decisionConfig.baseUrl || ''}
                      onChange={(e) => handleDecisionModelChange({ baseUrl: e.target.value })}
                      disabled={disabled}
                      placeholder={DEFAULT_DECISION_BASE_URL}
                      className="w-full px-3 py-2 text-xs rounded-none border border-neutral-300 focus:border-black outline-none font-mono text-black bg-white"
                    />
                  </div>

                  <div>
                    <label className="block font-mono font-bold text-black mb-1">
                      决策模型名称
                    </label>
                    <input
                      type="text"
                      value={decisionConfig.modelName || DEFAULT_DECISION_MODEL}
                      onChange={(e) => handleDecisionModelChange({ modelName: e.target.value })}
                      disabled={disabled}
                      placeholder={DEFAULT_DECISION_MODEL}
                      className="w-full px-3 py-2 text-xs rounded-none border border-neutral-300 focus:border-black outline-none font-mono text-black bg-white"
                    />
                  </div>

                  <div>
                    <div className="flex items-center justify-between mb-1">
                      <label className="font-mono font-bold text-black">
                        决策模型 API Key
                      </label>
                      <button
                        type="button"
                        onClick={() => setShowDecisionApiKey(!showDecisionApiKey)}
                        className="flex items-center gap-1 text-[11px] font-mono text-neutral-600 hover:text-black"
                      >
                        {showDecisionApiKey ? <EyeOff className="w-3 h-3" /> : <Eye className="w-3 h-3" />}
                        <span>{showDecisionApiKey ? '隐藏' : '显示'}</span>
                      </button>
                    </div>
                    <input
                      type={showDecisionApiKey ? 'text' : 'password'}
                      value={decisionConfig.apiKey}
                      onChange={(e) => handleDecisionModelChange({ apiKey: e.target.value })}
                      disabled={disabled}
                      placeholder="请输入 Google Decision API Key"
                      className="w-full px-3 py-2 text-xs rounded-none border border-neutral-300 focus:border-black outline-none font-mono text-black bg-white"
                    />
                  </div>

                  <button
                    type="button"
                    onClick={handleTestDecisionConnection}
                    disabled={disabled || decisionTestStatus === 'testing' || !decisionConfig.apiKey.trim()}
                    className={`w-full flex items-center justify-center gap-2 py-2 rounded-none text-xs font-mono font-bold border border-black transition-colors ${
                      decisionTestStatus === 'success'
                        ? 'bg-white text-black'
                        : 'bg-white hover:bg-neutral-100 text-black'
                    } ${
                      disabled || decisionTestStatus === 'testing' || !decisionConfig.apiKey.trim()
                        ? 'opacity-40 cursor-not-allowed'
                        : ''
                    }`}
                  >
                    {decisionTestStatus === 'testing' ? (
                      <PlugZap className="w-3.5 h-3.5 animate-pulse" />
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
                    <div className="text-[11px] text-white bg-black p-2.5 border border-black break-all font-mono leading-relaxed">
                      {decisionTestError}
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>
        ) : (
          <div className="flex-1 p-5 space-y-5 overflow-y-auto custom-scrollbar text-xs">
            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <label className="font-mono font-bold text-black uppercase">原文语言</label>
                {isAutoDetectedCurrent && (
                  <span className="px-2 py-0.5 bg-neutral-100 border border-neutral-300 font-mono text-neutral-700">
                    自动识别
                  </span>
                )}
              </div>

              <div className="relative" ref={langRef}>
                <button
                  type="button"
                  onClick={() => !disabled && setIsLangOpen(!isLangOpen)}
                  disabled={disabled}
                  className={`w-full flex items-center justify-between px-3 py-2.5 bg-white border ${
                    isLangOpen ? 'border-black ring-1 ring-black' : 'border-neutral-300 hover:border-black'
                  } rounded-none text-xs text-black font-mono outline-none transition-colors cursor-pointer ${
                    disabled ? 'opacity-60 cursor-not-allowed' : ''
                  }`}
                >
                  <div className="flex items-center gap-2">
                    <Globe className="w-3.5 h-3.5 text-black" />
                    <span>{languageTriggerLabel}</span>
                  </div>
                  <ChevronDown
                    className={`w-3.5 h-3.5 text-black transition-transform duration-200 ${
                      isLangOpen ? 'rotate-180' : ''
                    }`}
                  />
                </button>

                {isLangOpen && (
                  <div className="absolute z-50 w-full mt-1 bg-white border border-black rounded-none overflow-hidden shadow-lg">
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
                          className={`w-full flex items-center justify-between px-4 py-2 text-xs font-mono transition-colors ${
                            !showCustomInput && config.sourceLanguage === lang.value
                              ? 'bg-black text-white'
                              : 'text-black hover:bg-neutral-100'
                          }`}
                        >
                          <span>{lang.label}</span>
                          {!showCustomInput && config.sourceLanguage === lang.value && (
                            <Check className="w-3.5 h-3.5 text-white" />
                          )}
                        </button>
                      ))}
                      <div className="my-1 border-t border-neutral-200" />
                      <button
                        type="button"
                        onClick={() => {
                          setIsCustomLangMode(true);
                          setIsLangOpen(false);
                          setTimeout(() => customLangInputRef.current?.focus(), 0);
                        }}
                        className={`w-full flex items-center justify-between px-4 py-2 text-xs font-mono transition-colors ${
                          showCustomInput ? 'bg-black text-white' : 'text-black hover:bg-neutral-100'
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
                  className="w-full px-3 py-2 text-xs rounded-none border border-neutral-300 focus:border-black outline-none font-mono text-black bg-white"
                />
              )}
            </div>

            <div className="space-y-2">
              <label className="block font-mono font-bold text-black uppercase">
                翻译策略（互斥单选）
              </label>

              <label
                title="初译后执行二轮审校润色（两步翻译）"
                className={`flex items-start gap-3 p-3 border cursor-pointer transition-colors ${
                  currentStrategy === 'two_step'
                    ? 'border-black bg-neutral-50'
                    : 'border-neutral-300 hover:border-black bg-white'
                } ${disabled ? 'opacity-60 cursor-not-allowed' : ''}`}
              >
                <input
                  type="radio"
                  name="translation-strategy"
                  checked={currentStrategy === 'two_step'}
                  onChange={() => handleStrategyChange('two_step')}
                  disabled={disabled}
                  className="mt-0.5 accent-black"
                />
                <div className="space-y-0.5">
                  <div className="font-bold text-black flex items-center gap-1.5">
                    <FileCheck className="w-3.5 h-3.5 shrink-0" />
                    <span>两步翻译（推荐）</span>
                  </div>
                  <div className="text-neutral-600 leading-relaxed">
                    初译后执行二轮审校润色，适合非虚构与文学长书。
                  </div>
                </div>
              </label>

              <label
                title="Lit 单步精译"
                className={`flex items-start gap-3 p-3 border cursor-pointer transition-colors ${
                  currentStrategy === 'lit'
                    ? 'border-black bg-neutral-50'
                    : 'border-neutral-300 hover:border-black bg-white'
                } ${disabled ? 'opacity-60 cursor-not-allowed' : ''}`}
              >
                <input
                  type="radio"
                  name="translation-strategy"
                  checked={currentStrategy === 'lit'}
                  onChange={() => handleStrategyChange('lit')}
                  disabled={disabled}
                  className="mt-0.5 accent-black"
                />
                <div className="space-y-0.5">
                  <div className="font-bold text-black flex items-center gap-1.5">
                    <Sparkles className="w-3.5 h-3.5 shrink-0" />
                    <span>Lit 单步精译</span>
                  </div>
                  <div className="text-neutral-600 leading-relaxed">
                    使用单轮文学提示词一次完成，速度更快、成本减半。
                  </div>
                </div>
              </label>

              <label
                title="标准直译"
                className={`flex items-start gap-3 p-3 border cursor-pointer transition-colors ${
                  currentStrategy === 'standard'
                    ? 'border-black bg-neutral-50'
                    : 'border-neutral-300 hover:border-black bg-white'
                } ${disabled ? 'opacity-60 cursor-not-allowed' : ''}`}
              >
                <input
                  type="radio"
                  name="translation-strategy"
                  checked={currentStrategy === 'standard'}
                  onChange={() => handleStrategyChange('standard')}
                  disabled={disabled}
                  className="mt-0.5 accent-black"
                />
                <div className="space-y-0.5">
                  <div className="font-bold text-black">标准直译</div>
                  <div className="text-neutral-600 leading-relaxed">
                    基础单轮直译，Token 消耗最少。
                  </div>
                </div>
              </label>
            </div>

            <div className="space-y-2">
              <label
                className={`flex items-center justify-between gap-3 p-3 border border-neutral-300 hover:border-black bg-white cursor-pointer ${
                  disabled ? 'opacity-60 cursor-not-allowed' : ''
                }`}
                title="保持全书术语一致性"
              >
                <div className="flex items-start gap-2.5">
                  <BookA className="w-4 h-4 text-black shrink-0 mt-0.5" />
                  <div>
                    <div className="font-bold text-black">全书术语库</div>
                    <div className="text-neutral-500 mt-0.5">
                      自动提取并统一全书人名、专有名词译法
                    </div>
                  </div>
                </div>
                <input
                  type="checkbox"
                  checked={config.enableGlossary}
                  onChange={(e) => handleChange('enableGlossary', e.target.checked)}
                  disabled={disabled}
                  className="w-4 h-4 accent-black shrink-0"
                />
              </label>

              <label
                className={`flex items-center justify-between gap-3 p-3 border border-neutral-300 hover:border-black bg-white cursor-pointer ${
                  disabled ? 'opacity-60 cursor-not-allowed' : ''
                }`}
                title="自动识别并跳过扉页、版权页、目录等"
              >
                <div className="flex items-start gap-2.5">
                  <ScanEye className="w-4 h-4 text-black shrink-0 mt-0.5" />
                  <div>
                    <div className="font-bold text-black">智能跳页</div>
                    <div className="text-neutral-500 mt-0.5">
                      自动跳过版权页与冗余目录，保护纯图与注释源文件
                    </div>
                  </div>
                </div>
                <input
                  type="checkbox"
                  checked={config.smartSkip}
                  onChange={(e) => handleChange('smartSkip', e.target.checked)}
                  disabled={disabled}
                  className="w-4 h-4 accent-black shrink-0"
                />
              </label>
            </div>

            <div className="space-y-1.5">
              <label className="block font-mono font-bold text-black uppercase">
                书籍背景与补充说明
              </label>
              <p className="text-[11px] text-neutral-500">
                填写人名定名、体裁或文风要求，全书生效。
              </p>
              <textarea
                value={config.additionalContext}
                onChange={(e) => handleChange('additionalContext', e.target.value)}
                disabled={disabled}
                placeholder="例如：社会学专著，保持克制学术笔调，保留专有名词中文惯译。"
                rows={4}
                className="w-full p-3 border border-neutral-300 focus:border-black outline-none font-mono text-xs leading-relaxed resize-y bg-white text-black"
              />
            </div>
          </div>
        )}
      </div>
    </div>
  );
};

export default SettingsPanel;
