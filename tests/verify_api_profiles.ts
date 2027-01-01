import assert from 'node:assert/strict';
import {
  API_PROFILES_STORAGE_KEY,
  DEFAULT_EXPORT_VERSION,
  DEFAULT_EXPORT_VERSION_STORAGE_KEY,
  LEGACY_API_CONFIG_STORAGE_KEY,
  StorageLike,
  createProfile,
  deleteProfile,
  duplicateProfile,
  getActiveProfile,
  getEffectiveApiConfig,
  hasStoredDefaultExportVersion,
  hasValidApiProfileStore,
  loadApiProfileStore,
  loadDefaultExportVersion,
  normalizeExportVersion,
  saveApiProfileStore,
  saveDefaultExportVersion,
  selectProfile,
  updateProfile,
  upsertActiveProfileFromFields,
} from '../services/apiProfileService';
import {
  EXPORT_VARIANTS,
  getExportVariantById,
  getExportVersionLabel,
} from '../services/bookTranslationSession';
import { ExportVersionOption } from '../types';

function createMemoryStorage(initial: Record<string, string> = {}): StorageLike & { data: Record<string, string> } {
  const data: Record<string, string> = { ...initial };
  return {
    data,
    getItem(key: string) {
      return Object.prototype.hasOwnProperty.call(data, key) ? data[key] : null;
    },
    setItem(key: string, value: string) {
      data[key] = value;
    },
    removeItem(key: string) {
      delete data[key];
    },
  };
}

{
  const storage = createMemoryStorage();
  const store = loadApiProfileStore(storage);
  assert.equal(store.activeProfileId, null);
  assert.equal(store.profiles.length, 0);
  assert.equal(hasValidApiProfileStore(storage), false);
  assert.deepEqual(getEffectiveApiConfig(store), { baseUrl: '', apiKey: '', modelName: '' });
}

{
  const storage = createMemoryStorage({
    [LEGACY_API_CONFIG_STORAGE_KEY]: JSON.stringify({ baseUrl: '', apiKey: '  ', modelName: '' }),
  });
  const store = loadApiProfileStore(storage);
  assert.equal(store.profiles.length, 0);
  assert.equal(store.activeProfileId, null);
}

{
  const storage = createMemoryStorage({
    [LEGACY_API_CONFIG_STORAGE_KEY]: JSON.stringify({
      baseUrl: 'https://api.openai.com/v1',
      apiKey: 'sk-legacy-123',
      modelName: 'gpt-4o-mini',
    }),
  });
  const store = loadApiProfileStore(storage);
  assert.equal(store.profiles.length, 1);
  assert.equal(store.profiles[0].name, '默认配置');
  assert.equal(store.profiles[0].baseUrl, 'https://api.openai.com/v1');
  assert.equal(store.profiles[0].apiKey, 'sk-legacy-123');
  assert.equal(store.profiles[0].modelName, 'gpt-4o-mini');
  assert.equal(store.activeProfileId, store.profiles[0].id);
  assert.ok(storage.data[API_PROFILES_STORAGE_KEY], 'migrated store should be persisted');
}

{
  const storage = createMemoryStorage({
    [API_PROFILES_STORAGE_KEY]: '{not-valid-json',
    [LEGACY_API_CONFIG_STORAGE_KEY]: '{also-broken',
  });
  const store = loadApiProfileStore(storage);
  assert.equal(store.activeProfileId, null);
  assert.equal(store.profiles.length, 0);
  assert.equal(hasValidApiProfileStore(storage), false);
}

{
  const storage = createMemoryStorage();
  let store = loadApiProfileStore(storage);

  store = upsertActiveProfileFromFields(store, {
    baseUrl: 'https://integrate.api.nvidia.com/v1',
    apiKey: 'nvapi-111',
    modelName: 'minimaxai/minimax-m2.1',
  });
  assert.equal(store.profiles.length, 1);
  assert.equal(store.profiles[0].name, '默认配置');
  const firstId = store.profiles[0].id;

  const created1 = createProfile(store, {
    name: 'OpenAI',
    baseUrl: 'https://api.openai.com/v1',
    apiKey: 'sk-222',
    modelName: 'gpt-4.1',
    reasoningEffort: 'low',
  });
  store = created1.store;
  assert.equal(store.profiles.length, 2);
  assert.equal(store.activeProfileId, created1.profile.id);
  assert.equal(getEffectiveApiConfig(store).reasoningEffort, 'low');

  const created2 = createProfile(store, { name: 'OpenAI' });
  store = created2.store;
  assert.equal(created2.profile.name, 'OpenAI 2');

  const dup = duplicateProfile(store, firstId);
  assert.ok(dup);
  store = dup.store;
  assert.equal(dup.profile.name, '默认配置 (副本)');
  assert.equal(dup.profile.apiKey, 'nvapi-111');
  assert.equal(store.activeProfileId, dup.profile.id);

  store = updateProfile(store, dup.profile.id, {
    modelName: 'deepseek-ai/deepseek-v3.2',
    name: 'NVIDIA DeepSeek',
    reasoningEffort: 'none',
  });
  assert.equal(getActiveProfile(store)?.modelName, 'deepseek-ai/deepseek-v3.2');
  assert.equal(getActiveProfile(store)?.name, 'NVIDIA DeepSeek');
  assert.equal(getActiveProfile(store)?.reasoningEffort, 'none');

  store = updateProfile(store, dup.profile.id, { reasoningEffort: 'default' });
  assert.equal(getActiveProfile(store)?.reasoningEffort, undefined);

  store = selectProfile(store, firstId);
  saveApiProfileStore(store, storage);
  const reloaded = loadApiProfileStore(storage);
  assert.equal(reloaded.activeProfileId, firstId);
  assert.equal(reloaded.profiles.length, 4);
  const syncedLegacy = JSON.parse(storage.data[LEGACY_API_CONFIG_STORAGE_KEY]);
  assert.equal(syncedLegacy.apiKey, 'nvapi-111');
  assert.equal(syncedLegacy.modelName, 'minimaxai/minimax-m2.1');

  store = deleteProfile(reloaded, firstId);
  assert.equal(store.profiles.length, 3);
  assert.ok(store.activeProfileId);
  assert.notEqual(store.activeProfileId, firstId);

  for (const p of [...store.profiles]) {
    store = deleteProfile(store, p.id);
  }
  assert.equal(store.profiles.length, 0);
  assert.equal(store.activeProfileId, null);
  saveApiProfileStore(store, storage);
  assert.equal(hasValidApiProfileStore(storage), true);
  const emptyLegacy = JSON.parse(storage.data[LEGACY_API_CONFIG_STORAGE_KEY]);
  assert.deepEqual(emptyLegacy, { baseUrl: '', apiKey: '', modelName: '' });
}

{
  const storage = createMemoryStorage();
  assert.equal(DEFAULT_EXPORT_VERSION, 'all_zip');
  assert.equal(hasStoredDefaultExportVersion(storage), false);
  assert.equal(loadDefaultExportVersion(storage), 'all_zip');

  storage.setItem(DEFAULT_EXPORT_VERSION_STORAGE_KEY, 'invalid_option');
  assert.equal(hasStoredDefaultExportVersion(storage), false);
  assert.equal(loadDefaultExportVersion(storage), 'all_zip');
  assert.equal(normalizeExportVersion(undefined), 'all_zip');
  assert.equal(normalizeExportVersion('unknown'), 'all_zip');

  const optionsToTest: ExportVersionOption[] = [
    'weread_none',
    'weread_source_first',
    'weread_target_first',
    'general_none',
    'general_source_first',
    'general_target_first',
    'all_zip',
  ];
  for (const option of optionsToTest) {
    saveDefaultExportVersion(option, storage);
    assert.equal(hasStoredDefaultExportVersion(storage), true);
    assert.equal(loadDefaultExportVersion(storage), option);
  }

  assert.equal(EXPORT_VARIANTS.length, 6);
  assert.deepEqual(
    {
      id: getExportVariantById('weread_none').id,
      mode: getExportVariantById('weread_none').mode,
      wereadMode: getExportVariantById('weread_none').wereadMode,
    },
    { id: 'weread_none', mode: 'none', wereadMode: true }
  );
  assert.deepEqual(
    {
      id: getExportVariantById('weread_source_first').id,
      mode: getExportVariantById('weread_source_first').mode,
      wereadMode: getExportVariantById('weread_source_first').wereadMode,
    },
    { id: 'weread_source_first', mode: 'source_first', wereadMode: true }
  );
  assert.deepEqual(
    {
      id: getExportVariantById('general_target_first').id,
      mode: getExportVariantById('general_target_first').mode,
      wereadMode: getExportVariantById('general_target_first').wereadMode,
    },
    { id: 'general_target_first', mode: 'target_first', wereadMode: false }
  );

  assert.equal(getExportVersionLabel('weread_none'), '微信读书专版 · 纯译文版');
  assert.equal(getExportVersionLabel('weread_source_first'), '微信读书专版 · 双语对照·原文在前');
  assert.equal(getExportVersionLabel('weread_target_first'), '微信读书专版 · 双语对照·译文在前');
  assert.equal(getExportVersionLabel('general_none'), '通用电子版 · 纯译文版');
  assert.equal(getExportVersionLabel('general_source_first'), '通用电子版 · 双语对照·原文在前');
  assert.equal(getExportVersionLabel('general_target_first'), '通用电子版 · 双语对照·译文在前');
  assert.equal(getExportVersionLabel('all_zip'), '打包下载全 6 版本 (.zip)');
}

console.log('ALL apiProfileService tests passed!');
