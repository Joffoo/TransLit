import {
  ApiProfile,
  ApiProfileStore,
  AppConfig,
  DecisionModelConfig,
  DecisionModelProfile,
  DecisionModelProfileStore,
  DecisionModelProvider,
  ExportVersionOption,
  ReasoningEffort
} from '../types';

export const API_PROFILES_STORAGE_KEY = 'translit_api_profiles';
export const LEGACY_API_CONFIG_STORAGE_KEY = 'translit_api_config';
export const DECISION_MODEL_PROFILES_STORAGE_KEY = 'translit_decision_model_profiles';
export const DECISION_MODEL_STORAGE_KEY = 'translit_decision_model_config';
export const DEFAULT_DECISION_MODEL_NAME = 'gemini-decision-2';
export const DEFAULT_JEV_DECISION_MODEL_NAME = 'jev-latest';
export const DEFAULT_EXPORT_VERSION_STORAGE_KEY = 'translit_default_export_version';
export const DEFAULT_EXPORT_VERSION: ExportVersionOption = 'all_zip';

const VALID_EXPORT_VERSIONS: ReadonlySet<ExportVersionOption> = new Set([
  'weread_none',
  'weread_source_first',
  'weread_target_first',
  'general_none',
  'general_source_first',
  'general_target_first',
  'all_zip',
]);

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem?(key: string): void;
}

const getDefaultStorage = (): StorageLike | null => {
  if (typeof window !== 'undefined' && window.localStorage) {
    return window.localStorage;
  }
  return null;
};

const generateProfileId = (): string => {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `api_${crypto.randomUUID()}`;
  }
  return `api_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
};

const ensureUniqueName = (baseName: string, existingNames: string[]): string => {
  const trimmed = baseName.trim() || '新接口配置';
  const nameSet = new Set(existingNames.map((n) => n.trim()));
  if (!nameSet.has(trimmed)) return trimmed;
  let counter = 2;
  while (nameSet.has(`${trimmed} ${counter}`)) {
    counter += 1;
  }
  return `${trimmed} ${counter}`;
};

const normalizeReasoningEffort = (val: unknown): ReasoningEffort | undefined => {
  if (val === 'none' || val === 'minimal' || val === 'low' || val === 'medium' || val === 'high') {
    return val;
  }
  return undefined;
};

const normalizeProfile = (raw: any, index: number): ApiProfile | null => {
  if (!raw || typeof raw !== 'object') return null;
  const id = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : generateProfileId();
  const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name : `接口配置 ${index + 1}`;
  const reasoningEffort = normalizeReasoningEffort(raw.reasoningEffort);
  return {
    id,
    name,
    baseUrl: typeof raw.baseUrl === 'string' ? raw.baseUrl : '',
    apiKey: typeof raw.apiKey === 'string' ? raw.apiKey : '',
    modelName: typeof raw.modelName === 'string' ? raw.modelName : '',
    ...(reasoningEffort ? { reasoningEffort } : {}),
    updatedAt: typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt) ? raw.updatedAt : Date.now(),
  };
};

export const getActiveProfile = (store: ApiProfileStore): ApiProfile | null => {
  if (!store.profiles.length) return null;
  if (store.activeProfileId) {
    const found = store.profiles.find((p) => p.id === store.activeProfileId);
    if (found) return found;
  }
  return store.profiles[0] ?? null;
};

export const getEffectiveApiConfig = (
  store: ApiProfileStore
): Pick<AppConfig, 'baseUrl' | 'apiKey' | 'modelName' | 'reasoningEffort'> => {
  const active = getActiveProfile(store);
  if (!active) {
    return { baseUrl: '', apiKey: '', modelName: '' };
  }
  const reasoningEffort = normalizeReasoningEffort(active.reasoningEffort);
  return {
    baseUrl: active.baseUrl,
    apiKey: active.apiKey,
    modelName: active.modelName,
    ...(reasoningEffort ? { reasoningEffort } : {}),
  };
};

export const saveApiProfileStore = (
  store: ApiProfileStore,
  storage: StorageLike | null = getDefaultStorage()
): void => {
  if (!storage) return;
  const normalizedActiveId =
    store.activeProfileId && store.profiles.some((p) => p.id === store.activeProfileId)
      ? store.activeProfileId
      : store.profiles[0]?.id ?? null;

  const payload: ApiProfileStore = {
    activeProfileId: normalizedActiveId,
    profiles: store.profiles,
  };
  try {
    storage.setItem(API_PROFILES_STORAGE_KEY, JSON.stringify(payload));

    const effective = getEffectiveApiConfig(payload);
    storage.setItem(LEGACY_API_CONFIG_STORAGE_KEY, JSON.stringify(effective));
  } catch (e) {
    console.error('Failed to save api profiles:', e);
  }
};

export const hasValidApiProfileStore = (
  storage: StorageLike | null = getDefaultStorage()
): boolean => {
  if (!storage) return false;
  const rawProfilesStr = storage.getItem(API_PROFILES_STORAGE_KEY);
  if (!rawProfilesStr) return false;
  try {
    const parsed = JSON.parse(rawProfilesStr);
    return Boolean(parsed && Array.isArray(parsed.profiles));
  } catch {
    return false;
  }
};

export const loadApiProfileStore = (
  storage: StorageLike | null = getDefaultStorage()
): ApiProfileStore => {
  if (!storage) {
    return { activeProfileId: null, profiles: [] };
  }

  const rawProfilesStr = storage.getItem(API_PROFILES_STORAGE_KEY);
  if (rawProfilesStr) {
    try {
      const parsed = JSON.parse(rawProfilesStr);
      if (parsed && Array.isArray(parsed.profiles)) {
        const profiles = parsed.profiles
          .map((item: any, idx: number) => normalizeProfile(item, idx))
          .filter((p: ApiProfile | null): p is ApiProfile => p !== null);

        const activeProfileId =
          typeof parsed.activeProfileId === 'string' &&
          profiles.some((p) => p.id === parsed.activeProfileId)
            ? parsed.activeProfileId
            : profiles[0]?.id ?? null;

        return { activeProfileId, profiles };
      }
    } catch (e) {
      console.error('Failed to parse saved api profiles:', e);
    }
  }

  const legacyStr = storage.getItem(LEGACY_API_CONFIG_STORAGE_KEY);
  if (legacyStr) {
    try {
      const legacy = JSON.parse(legacyStr);
      const baseUrl = typeof legacy?.baseUrl === 'string' ? legacy.baseUrl : '';
      const apiKey = typeof legacy?.apiKey === 'string' ? legacy.apiKey : '';
      const modelName = typeof legacy?.modelName === 'string' ? legacy.modelName : '';
      const reasoningEffort = normalizeReasoningEffort(legacy?.reasoningEffort);

      if (baseUrl.trim() || apiKey.trim() || modelName.trim()) {
        const migrated: ApiProfile = {
          id: generateProfileId(),
          name: '默认配置',
          baseUrl,
          apiKey,
          modelName,
          ...(reasoningEffort ? { reasoningEffort } : {}),
          updatedAt: Date.now(),
        };
        const migratedStore: ApiProfileStore = {
          activeProfileId: migrated.id,
          profiles: [migrated],
        };
        saveApiProfileStore(migratedStore, storage);
        return migratedStore;
      }
    } catch (e) {
      console.error('Failed to migrate legacy api config:', e);
    }
  }

  return { activeProfileId: null, profiles: [] };
};

export const createProfile = (
  store: ApiProfileStore,
  input: Partial<Pick<ApiProfile, 'name' | 'baseUrl' | 'apiKey' | 'modelName' | 'reasoningEffort'>> = {}
): { store: ApiProfileStore; profile: ApiProfile } => {
  const existingNames = store.profiles.map((p) => p.name);
  const name = ensureUniqueName(input.name ?? '新接口配置', existingNames);
  const reasoningEffort = normalizeReasoningEffort(input.reasoningEffort);
  const profile: ApiProfile = {
    id: generateProfileId(),
    name,
    baseUrl: input.baseUrl ?? '',
    apiKey: input.apiKey ?? '',
    modelName: input.modelName ?? '',
    ...(reasoningEffort ? { reasoningEffort } : {}),
    updatedAt: Date.now(),
  };
  const nextStore: ApiProfileStore = {
    activeProfileId: profile.id,
    profiles: [...store.profiles, profile],
  };
  return { store: nextStore, profile };
};

export const updateProfile = (
  store: ApiProfileStore,
  id: string,
  patch: Partial<Pick<ApiProfile, 'name' | 'baseUrl' | 'apiKey' | 'modelName' | 'reasoningEffort'>>
): ApiProfileStore => {
  let changed = false;
  const hasEffortPatch = Object.prototype.hasOwnProperty.call(patch, 'reasoningEffort');
  const nextEffort = hasEffortPatch ? normalizeReasoningEffort(patch.reasoningEffort) : undefined;
  const profiles = store.profiles.map((p) => {
    if (p.id !== id) return p;
    changed = true;
    const updated: ApiProfile = {
      ...p,
      ...patch,
      updatedAt: Date.now(),
    };
    if (hasEffortPatch) {
      if (nextEffort) {
        updated.reasoningEffort = nextEffort;
      } else {
        delete updated.reasoningEffort;
      }
    }
    return updated;
  });
  if (!changed) return store;
  return {
    ...store,
    profiles,
  };
};

export const upsertActiveProfileFromFields = (
  store: ApiProfileStore,
  patch: Partial<Pick<ApiProfile, 'name' | 'baseUrl' | 'apiKey' | 'modelName' | 'reasoningEffort'>>
): ApiProfileStore => {
  const active = getActiveProfile(store);
  if (!active) {
    return createProfile(store, {
      name: patch.name || '默认配置',
      baseUrl: patch.baseUrl ?? '',
      apiKey: patch.apiKey ?? '',
      modelName: patch.modelName ?? '',
      ...(patch.reasoningEffort ? { reasoningEffort: patch.reasoningEffort } : {}),
    }).store;
  }
  return updateProfile(store, active.id, patch);
};

export const selectProfile = (store: ApiProfileStore, id: string): ApiProfileStore => {
  if (!store.profiles.some((p) => p.id === id)) return store;
  return {
    ...store,
    activeProfileId: id,
  };
};

export const duplicateProfile = (
  store: ApiProfileStore,
  id: string
): { store: ApiProfileStore; profile: ApiProfile } | null => {
  const source = store.profiles.find((p) => p.id === id);
  if (!source) return null;
  return createProfile(store, {
    name: `${source.name} (副本)`,
    baseUrl: source.baseUrl,
    apiKey: source.apiKey,
    modelName: source.modelName,
    ...(source.reasoningEffort ? { reasoningEffort: source.reasoningEffort } : {}),
  });
};

export const deleteProfile = (store: ApiProfileStore, id: string): ApiProfileStore => {
  const idx = store.profiles.findIndex((p) => p.id === id);
  if (idx === -1) return store;
  const remaining = store.profiles.filter((p) => p.id !== id);
  let nextActiveId = store.activeProfileId;
  if (store.activeProfileId === id) {
    const fallback = remaining[idx] ?? remaining[idx - 1] ?? remaining[0] ?? null;
    nextActiveId = fallback ? fallback.id : null;
  }
  return {
    activeProfileId: nextActiveId,
    profiles: remaining,
  };
};

export const normalizeDecisionModelProvider = (val: unknown): DecisionModelProvider => {
  return val === 'jev' ? 'jev' : 'gemini-decision-2';
};

export const getDefaultDecisionModelName = (provider: DecisionModelProvider): string => {
  return provider === 'jev' ? DEFAULT_JEV_DECISION_MODEL_NAME : DEFAULT_DECISION_MODEL_NAME;
};

export const getDefaultDecisionProfileName = (provider: DecisionModelProvider): string => {
  return provider === 'jev' ? 'TypeSafe JEV' : 'Google Decision 2';
};

const generateDecisionProfileId = (): string => {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `dm_${crypto.randomUUID()}`;
  }
  return `dm_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
};

const createDefaultDecisionModelConfig = (
  provider: DecisionModelProvider = 'gemini-decision-2'
): DecisionModelConfig => ({
  enabled: false,
  provider,
  apiKey: '',
  modelName: getDefaultDecisionModelName(provider),
  baseUrl: '',
});

const normalizeDecisionModelConfig = (raw: any): DecisionModelConfig => {
  if (!raw || typeof raw !== 'object') {
    return createDefaultDecisionModelConfig();
  }
  const provider = normalizeDecisionModelProvider(raw.provider);
  const defaultModelName = getDefaultDecisionModelName(provider);
  const modelName =
    typeof raw.modelName === 'string' && raw.modelName.trim()
      ? raw.modelName.trim()
      : defaultModelName;
  return {
    enabled: Boolean(raw.enabled),
    provider,
    apiKey: typeof raw.apiKey === 'string' ? raw.apiKey : '',
    modelName,
    baseUrl: typeof raw.baseUrl === 'string' ? raw.baseUrl : '',
  };
};

const normalizeDecisionProfile = (raw: any, index: number): DecisionModelProfile | null => {
  if (!raw || typeof raw !== 'object') return null;
  const provider = normalizeDecisionModelProvider(raw.provider);
  const id =
    typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : generateDecisionProfileId();
  const fallbackName =
    index === 0 ? getDefaultDecisionProfileName(provider) : `${getDefaultDecisionProfileName(provider)} ${index + 1}`;
  const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name : fallbackName;
  const modelName =
    typeof raw.modelName === 'string' && raw.modelName.trim()
      ? raw.modelName.trim()
      : getDefaultDecisionModelName(provider);
  return {
    id,
    name,
    provider,
    baseUrl: typeof raw.baseUrl === 'string' ? raw.baseUrl : '',
    apiKey: typeof raw.apiKey === 'string' ? raw.apiKey : '',
    modelName,
    updatedAt:
      typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt) ? raw.updatedAt : Date.now(),
  };
};

export const getActiveDecisionProfile = (
  store: DecisionModelProfileStore
): DecisionModelProfile | null => {
  if (!store.profiles.length) return null;
  if (store.activeProfileId) {
    const found = store.profiles.find((p) => p.id === store.activeProfileId);
    if (found) return found;
  }
  return store.profiles[0] ?? null;
};

export const getEffectiveDecisionModelConfig = (
  store: DecisionModelProfileStore
): DecisionModelConfig => {
  const active = getActiveDecisionProfile(store);
  if (!active) {
    return createDefaultDecisionModelConfig();
  }
  return {
    enabled: Boolean(store.enabled),
    provider: active.provider,
    apiKey: active.apiKey,
    modelName: active.modelName.trim() || getDefaultDecisionModelName(active.provider),
    baseUrl: active.baseUrl,
  };
};

export const saveDecisionModelProfileStore = (
  store: DecisionModelProfileStore,
  storage: StorageLike | null = getDefaultStorage()
): void => {
  if (!storage) return;
  const normalizedActiveId =
    store.activeProfileId && store.profiles.some((p) => p.id === store.activeProfileId)
      ? store.activeProfileId
      : store.profiles[0]?.id ?? null;

  const payload: DecisionModelProfileStore = {
    enabled: Boolean(store.enabled && normalizedActiveId),
    activeProfileId: normalizedActiveId,
    profiles: store.profiles,
  };

  try {
    storage.setItem(DECISION_MODEL_PROFILES_STORAGE_KEY, JSON.stringify(payload));
    const effective = getEffectiveDecisionModelConfig(payload);
    storage.setItem(DECISION_MODEL_STORAGE_KEY, JSON.stringify(effective));
  } catch (e) {
    console.error('Failed to save decision model profiles:', e);
  }
};

export const hasValidDecisionModelProfileStore = (
  storage: StorageLike | null = getDefaultStorage()
): boolean => {
  if (!storage) return false;
  const rawStr = storage.getItem(DECISION_MODEL_PROFILES_STORAGE_KEY);
  if (!rawStr) return false;
  try {
    const parsed = JSON.parse(rawStr);
    return Boolean(parsed && Array.isArray(parsed.profiles));
  } catch {
    return false;
  }
};

export const loadDecisionModelProfileStore = (
  storage: StorageLike | null = getDefaultStorage()
): DecisionModelProfileStore => {
  if (!storage) {
    return { enabled: false, activeProfileId: null, profiles: [] };
  }

  const rawProfilesStr = storage.getItem(DECISION_MODEL_PROFILES_STORAGE_KEY);
  if (rawProfilesStr) {
    try {
      const parsed = JSON.parse(rawProfilesStr);
      if (parsed && Array.isArray(parsed.profiles)) {
        const profiles = parsed.profiles
          .map((item: any, idx: number) => normalizeDecisionProfile(item, idx))
          .filter((p: DecisionModelProfile | null): p is DecisionModelProfile => p !== null);

        const activeProfileId =
          typeof parsed.activeProfileId === 'string' &&
          profiles.some((p) => p.id === parsed.activeProfileId)
            ? parsed.activeProfileId
            : profiles[0]?.id ?? null;

        return {
          enabled: Boolean(parsed.enabled && activeProfileId),
          activeProfileId,
          profiles,
        };
      }
    } catch (e) {
      console.error('Failed to parse saved decision model profiles:', e);
    }
  }

  const legacyStr = storage.getItem(DECISION_MODEL_STORAGE_KEY);
  if (legacyStr) {
    try {
      const legacy = normalizeDecisionModelConfig(JSON.parse(legacyStr));
      const hasLegacyContent = Boolean(
        legacy.enabled ||
          legacy.apiKey.trim() ||
          (legacy.baseUrl && legacy.baseUrl.trim()) ||
          legacy.provider !== 'gemini-decision-2' ||
          legacy.modelName !== DEFAULT_DECISION_MODEL_NAME
      );
      if (hasLegacyContent) {
        const migrated: DecisionModelProfile = {
          id: generateDecisionProfileId(),
          name: getDefaultDecisionProfileName(legacy.provider),
          provider: legacy.provider,
          baseUrl: legacy.baseUrl || '',
          apiKey: legacy.apiKey,
          modelName: legacy.modelName,
          updatedAt: Date.now(),
        };
        const migratedStore: DecisionModelProfileStore = {
          enabled: legacy.enabled,
          activeProfileId: migrated.id,
          profiles: [migrated],
        };
        saveDecisionModelProfileStore(migratedStore, storage);
        return migratedStore;
      }
    } catch (e) {
      console.error('Failed to migrate legacy decision model config:', e);
    }
  }

  return { enabled: false, activeProfileId: null, profiles: [] };
};

export const createDecisionProfile = (
  store: DecisionModelProfileStore,
  input: Partial<Pick<DecisionModelProfile, 'name' | 'provider' | 'baseUrl' | 'apiKey' | 'modelName'>> = {}
): { store: DecisionModelProfileStore; profile: DecisionModelProfile } => {
  const provider = normalizeDecisionModelProvider(input.provider);
  const existingNames = store.profiles.map((p) => p.name);
  const name = ensureUniqueName(
    input.name ?? getDefaultDecisionProfileName(provider),
    existingNames
  );
  const profile: DecisionModelProfile = {
    id: generateDecisionProfileId(),
    name,
    provider,
    baseUrl: input.baseUrl ?? '',
    apiKey: input.apiKey ?? '',
    modelName: input.modelName ?? getDefaultDecisionModelName(provider),
    updatedAt: Date.now(),
  };
  const nextStore: DecisionModelProfileStore = {
    enabled: true,
    activeProfileId: profile.id,
    profiles: [...store.profiles, profile],
  };
  return { store: nextStore, profile };
};

export const updateDecisionProfile = (
  store: DecisionModelProfileStore,
  id: string,
  patch: Partial<Pick<DecisionModelProfile, 'name' | 'provider' | 'baseUrl' | 'apiKey' | 'modelName'>>
): DecisionModelProfileStore => {
  let changed = false;
  const profiles = store.profiles.map((p) => {
    if (p.id !== id) return p;
    changed = true;
    const nextProvider =
      patch.provider !== undefined ? normalizeDecisionModelProvider(patch.provider) : p.provider;
    return {
      ...p,
      ...patch,
      provider: nextProvider,
      updatedAt: Date.now(),
    };
  });
  if (!changed) return store;
  return {
    ...store,
    profiles,
  };
};

export const upsertActiveDecisionProfileFromFields = (
  store: DecisionModelProfileStore,
  patch: Partial<Pick<DecisionModelProfile, 'name' | 'provider' | 'baseUrl' | 'apiKey' | 'modelName'>>
): DecisionModelProfileStore => {
  const active = getActiveDecisionProfile(store);
  if (!active) {
    return createDecisionProfile(store, patch).store;
  }
  return {
    ...updateDecisionProfile(store, active.id, patch),
    enabled: true,
  };
};

export const selectDecisionProfile = (
  store: DecisionModelProfileStore,
  id: string | null
): DecisionModelProfileStore => {
  if (!id || id === 'none') {
    return {
      ...store,
      enabled: false,
    };
  }
  if (!store.profiles.some((p) => p.id === id)) return store;
  return {
    ...store,
    enabled: true,
    activeProfileId: id,
  };
};

export const duplicateDecisionProfile = (
  store: DecisionModelProfileStore,
  id: string
): { store: DecisionModelProfileStore; profile: DecisionModelProfile } | null => {
  const source = store.profiles.find((p) => p.id === id);
  if (!source) return null;
  return createDecisionProfile(store, {
    name: `${source.name} (副本)`,
    provider: source.provider,
    baseUrl: source.baseUrl,
    apiKey: source.apiKey,
    modelName: source.modelName,
  });
};

export const deleteDecisionProfile = (
  store: DecisionModelProfileStore,
  id: string
): DecisionModelProfileStore => {
  const idx = store.profiles.findIndex((p) => p.id === id);
  if (idx === -1) return store;
  const remaining = store.profiles.filter((p) => p.id !== id);
  let nextActiveId = store.activeProfileId;
  if (store.activeProfileId === id) {
    const fallback = remaining[idx] ?? remaining[idx - 1] ?? remaining[0] ?? null;
    nextActiveId = fallback ? fallback.id : null;
  }
  return {
    enabled: Boolean(store.enabled && nextActiveId),
    activeProfileId: nextActiveId,
    profiles: remaining,
  };
};

export const loadDecisionModelConfig = (
  storage: StorageLike | null = getDefaultStorage()
): DecisionModelConfig => {
  if (!storage) {
    return createDefaultDecisionModelConfig();
  }
  const rawStr = storage.getItem(DECISION_MODEL_STORAGE_KEY);
  if (rawStr) {
    try {
      return normalizeDecisionModelConfig(JSON.parse(rawStr));
    } catch {
      return createDefaultDecisionModelConfig();
    }
  }
  if (hasValidDecisionModelProfileStore(storage)) {
    return getEffectiveDecisionModelConfig(loadDecisionModelProfileStore(storage));
  }
  return createDefaultDecisionModelConfig();
};

export const saveDecisionModelConfig = (
  config: DecisionModelConfig,
  storage: StorageLike | null = getDefaultStorage()
): void => {
  if (!storage) return;
  const normalized = normalizeDecisionModelConfig(config);
  try {
    storage.setItem(DECISION_MODEL_STORAGE_KEY, JSON.stringify(normalized));
  } catch (e) {
    console.error('Failed to save decision model config:', e);
  }
};

export const hasConfiguredDecisionModel = (
  configOrStorage: DecisionModelConfig | StorageLike | null = getDefaultStorage()
): boolean => {
  const config =
    configOrStorage && typeof (configOrStorage as StorageLike).getItem === 'function'
      ? loadDecisionModelConfig(configOrStorage as StorageLike)
      : configOrStorage === null
        ? loadDecisionModelConfig(null)
        : (configOrStorage as DecisionModelConfig);
  const defaultModelName = config
    ? getDefaultDecisionModelName(normalizeDecisionModelProvider(config.provider))
    : DEFAULT_DECISION_MODEL_NAME;
  return Boolean(
    config &&
      config.enabled &&
      typeof config.apiKey === 'string' &&
      config.apiKey.trim().length > 0 &&
      (typeof config.modelName === 'string' ? config.modelName : defaultModelName).trim().length > 0
  );
};

export const normalizeExportVersion = (val: unknown): ExportVersionOption => {
  if (typeof val === 'string' && VALID_EXPORT_VERSIONS.has(val as ExportVersionOption)) {
    return val as ExportVersionOption;
  }
  return DEFAULT_EXPORT_VERSION;
};

export const hasStoredDefaultExportVersion = (
  storage: StorageLike | null = getDefaultStorage()
): boolean => {
  if (!storage) return false;
  const raw = storage.getItem(DEFAULT_EXPORT_VERSION_STORAGE_KEY);
  return typeof raw === 'string' && VALID_EXPORT_VERSIONS.has(raw as ExportVersionOption);
};

export const loadDefaultExportVersion = (
  storage: StorageLike | null = getDefaultStorage()
): ExportVersionOption => {
  if (!storage) return DEFAULT_EXPORT_VERSION;
  return normalizeExportVersion(storage.getItem(DEFAULT_EXPORT_VERSION_STORAGE_KEY));
};

export const saveDefaultExportVersion = (
  version: ExportVersionOption,
  storage: StorageLike | null = getDefaultStorage()
): void => {
  if (!storage) return;
  try {
    storage.setItem(DEFAULT_EXPORT_VERSION_STORAGE_KEY, normalizeExportVersion(version));
  } catch (e) {
    console.error('Failed to save default export version:', e);
  }
};
