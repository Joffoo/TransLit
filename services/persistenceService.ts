import { Chapter, ProcessingLog, SessionState } from '../types';
import {
  GlossaryEntry,
  GlossaryTier,
  glossaryEntriesToRecord,
  normalizeGlossaryKey,
  orderGlossaryEntriesCoreFirst
} from '../utils/glossaryUtils';

type StoredGlossaryRecord = string | { value: string; order?: number; tier?: GlossaryTier };

const DB_NAME = 'epub_translator_db';
const DB_VERSION = 3;
const STORES = {
  METADATA: 'metadata',
  CHAPTERS: 'chapters',
  IMAGES: 'images',
  LOGS: 'logs',
  GLOSSARY: 'glossary',
  ORIGINAL_ZIP: 'original_zip'
};

export interface SessionStore {
  init(): Promise<void>;
  saveSession(state: SessionState): Promise<void>;
  loadSession(): Promise<SessionState | null>;
  clearSession(): Promise<void>;
  saveChapters(chapters: Chapter[]): Promise<void>;
  updateChapter(chapter: Chapter): Promise<void>;
  loadChapters(): Promise<Chapter[]>;
  saveImages(images: Record<string, Blob>): Promise<void>;
  loadImages(): Promise<Record<string, Blob>>;
  getImage(path: string): Promise<Blob | null>;
  saveLog(log: ProcessingLog): Promise<void>;
  loadLogs(): Promise<ProcessingLog[]>;
  saveGlossaryTerms(terms: GlossaryEntry[] | Record<string, string>): Promise<number>;
  loadGlossaryEntriesWithMeta(): Promise<{
    entries: GlossaryEntry[];
    isLegacyUnordered: boolean;
  }>;
  loadGlossaryEntries(): Promise<GlossaryEntry[]>;
  loadGlossary(): Promise<Record<string, string>>;
  replaceGlossary(terms: GlossaryEntry[] | Record<string, string>): Promise<void>;
  saveOriginalZip(data: ArrayBuffer): Promise<void>;
  loadOriginalZip(): Promise<ArrayBuffer | null>;
}

function normalizeGlossaryInput(
  terms: GlossaryEntry[] | Record<string, string>
): GlossaryEntry[] {
  const raw: GlossaryEntry[] = Array.isArray(terms)
    ? terms
    : Object.entries(terms).map(([key, value]) => ({ key, value }));
  const deduped: GlossaryEntry[] = [];
  const indexByExactKey = new Map<string, number>();
  for (const item of raw) {
    if (!item || typeof item.key !== 'string') continue;
    const trimmedKey = item.key.trim();
    if (!trimmedKey) continue;
    const tier = item.tier === 'core' || item.tier === 'chunk' ? item.tier : undefined;
    const normalizedItem: GlossaryEntry = tier
      ? { key: trimmedKey, value: item.value, tier }
      : { key: trimmedKey, value: item.value };
    const existingIdx = indexByExactKey.get(trimmedKey);
    if (existingIdx !== undefined) {
      deduped[existingIdx] = normalizedItem;
    } else {
      indexByExactKey.set(trimmedKey, deduped.length);
      deduped.push(normalizedItem);
    }
  }
  return deduped;
}

export class PersistenceService implements SessionStore {
  private db: IDBDatabase | null = null;
  private initPromise: Promise<void> | null = null;
  private glossaryCache: {
    entries: GlossaryEntry[];
    lowerSet: Set<string>;
    maxOrder: number;
    isLegacyUnordered: boolean;
  } | null = null;

  async init(): Promise<void> {
    if (this.db) return;
    if (this.initPromise) return this.initPromise;

    this.initPromise = new Promise<void>((resolve, reject) => {
      const request = indexedDB.open(DB_NAME, DB_VERSION);

      request.onerror = () => {
        this.initPromise = null;
        reject(request.error);
      };
      
      request.onupgradeneeded = (event) => {
        const db = (event.target as IDBOpenDBRequest).result;
        
        if (!db.objectStoreNames.contains(STORES.METADATA)) {
          db.createObjectStore(STORES.METADATA);
        }
        if (!db.objectStoreNames.contains(STORES.CHAPTERS)) {
          db.createObjectStore(STORES.CHAPTERS, { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains(STORES.IMAGES)) {
          db.createObjectStore(STORES.IMAGES);
        }
        if (!db.objectStoreNames.contains(STORES.LOGS)) {
          db.createObjectStore(STORES.LOGS, { keyPath: 'timestamp' });
        }
        if (!db.objectStoreNames.contains(STORES.GLOSSARY)) {
          db.createObjectStore(STORES.GLOSSARY);
        }
        if (!db.objectStoreNames.contains(STORES.ORIGINAL_ZIP)) {
          db.createObjectStore(STORES.ORIGINAL_ZIP);
        }
      };

      request.onsuccess = (event) => {
        this.db = (event.target as IDBOpenDBRequest).result;
        resolve();
      };
    });

    return this.initPromise;
  }

  private getTransaction(
    storeNames: string | string[],
    mode: IDBTransactionMode = 'readonly'
  ): IDBTransaction {
    if (!this.db) throw new Error("Database not initialized");
    return this.db.transaction(storeNames, mode);
  }

  private getStore(storeName: string, mode: IDBTransactionMode = 'readonly'): IDBObjectStore {
    return this.getTransaction(storeName, mode).objectStore(storeName);
  }

  async saveSession(state: SessionState): Promise<void> {
    return new Promise((resolve, reject) => {
      const store = this.getStore(STORES.METADATA, 'readwrite');
      const request = store.put(state, 'currentSession');
      request.onsuccess = () => resolve();
      request.onerror = () => reject(request.error);
    });
  }

  async loadSession(): Promise<SessionState | null> {
    return new Promise((resolve, reject) => {
      const store = this.getStore(STORES.METADATA);
      const request = store.get('currentSession');
      request.onsuccess = () => resolve(request.result || null);
      request.onerror = () => reject(request.error);
    });
  }

  async clearSession(): Promise<void> {
    this.glossaryCache = null;
    if (!this.db) return;
    
    return new Promise((resolve, reject) => {
      const activeStores = [STORES.METADATA, STORES.CHAPTERS, STORES.IMAGES, STORES.LOGS, STORES.GLOSSARY, STORES.ORIGINAL_ZIP]
        .filter(name => this.db!.objectStoreNames.contains(name));
        
      if (activeStores.length === 0) {
        resolve();
        return;
      }

      const transaction = this.db!.transaction(activeStores, 'readwrite');
      
      activeStores.forEach(storeName => {
        transaction.objectStore(storeName).clear();
      });
      
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error);
    });
  }

  async saveChapters(chapters: Chapter[]): Promise<void> {
    return new Promise((resolve, reject) => {
      const transaction = this.getTransaction(STORES.CHAPTERS, 'readwrite');
      const store = transaction.objectStore(STORES.CHAPTERS);
      
      store.clear();

      chapters.forEach(chapter => {
        store.put(chapter);
      });

      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error);
    });
  }

  async updateChapter(chapter: Chapter): Promise<void> {
    return new Promise((resolve, reject) => {
      const store = this.getStore(STORES.CHAPTERS, 'readwrite');
      const request = store.put(chapter);
      request.onsuccess = () => resolve();
      request.onerror = () => reject(request.error);
    });
  }

  async loadChapters(): Promise<Chapter[]> {
    return new Promise((resolve, reject) => {
      const store = this.getStore(STORES.CHAPTERS);
      const request = store.getAll();
      request.onsuccess = () => {
        resolve(request.result || []);
      };
      request.onerror = () => reject(request.error);
    });
  }

  async saveImages(images: Record<string, Blob>): Promise<void> {
    return new Promise((resolve, reject) => {
      const transaction = this.getTransaction(STORES.IMAGES, 'readwrite');
      const store = transaction.objectStore(STORES.IMAGES);
      
      store.clear();

      Object.entries(images).forEach(([path, blob]) => {
        store.put(blob, path);
      });

      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error);
    });
  }

  async loadImages(): Promise<Record<string, Blob>> {
    return new Promise((resolve, reject) => {
      const transaction = this.getTransaction(STORES.IMAGES, 'readonly');
      const store = transaction.objectStore(STORES.IMAGES);
      const images: Record<string, Blob> = {};
      const request = store.openCursor();

      request.onsuccess = (event) => {
        const cursor = (event.target as IDBRequest<IDBCursorWithValue | null>).result;
        if (cursor) {
          images[String(cursor.key)] = cursor.value as Blob;
          cursor.continue();
        }
      };

      request.onerror = () => reject(request.error);
      transaction.oncomplete = () => resolve(images);
      transaction.onerror = () => reject(transaction.error);
    });
  }

  async getImage(path: string): Promise<Blob | null> {
    return new Promise((resolve, reject) => {
      if (!this.db) {
          resolve(null);
          return;
      }
      const store = this.getStore(STORES.IMAGES);
      const request = store.get(path);
      request.onsuccess = () => resolve(request.result || null);
      request.onerror = () => reject(request.error);
    });
  }

  async saveLog(log: ProcessingLog): Promise<void> {
    return new Promise((resolve, reject) => {
      const store = this.getStore(STORES.LOGS, 'readwrite');
      const request = store.put(log);
      request.onsuccess = () => resolve();
      request.onerror = () => reject(request.error);
    });
  }

  async loadLogs(): Promise<ProcessingLog[]> {
    return new Promise((resolve, reject) => {
      const store = this.getStore(STORES.LOGS);
      const request = store.getAll();
      request.onsuccess = () => {
        const logs = request.result as ProcessingLog[];
        logs.sort((a, b) => a.timestamp - b.timestamp);
        resolve(logs);
      };
      request.onerror = () => reject(request.error);
    });
  }

  async saveGlossaryTerms(terms: GlossaryEntry[] | Record<string, string>): Promise<number> {
    return new Promise((resolve, reject) => {
        const entries = orderGlossaryEntriesCoreFirst(normalizeGlossaryInput(terms));
        if (entries.length === 0) return resolve(0);

        const transaction = this.getTransaction(STORES.GLOSSARY, 'readwrite');
        const store = transaction.objectStore(STORES.GLOSSARY);

        let addedCount = 0;
        if (this.glossaryCache) {
            const cache = this.glossaryCache;
            let nextOrder = Math.max(cache.maxOrder + 1, cache.entries.length);
            for (const { key: term, value: translation, tier } of entries) {
                const lower = normalizeGlossaryKey(term);
                if (!lower || cache.lowerSet.has(lower)) continue;
                cache.lowerSet.add(lower);
                const order = nextOrder++;
                cache.maxOrder = order;
                cache.entries.push(tier ? { key: term, value: translation, tier } : { key: term, value: translation });
                store.put(
                  { value: translation, order, ...(tier ? { tier } : {}) },
                  term
                );
                addedCount++;
            }
            cache.entries = orderGlossaryEntriesCoreFirst(cache.entries);
            transaction.oncomplete = () => resolve(addedCount);
            transaction.onerror = () => reject(transaction.error);
            return;
        }

        const existingLower = new Set<string>();
        const existingEntries: GlossaryEntry[] = [];
        let maxOrder = -1;
        let existingCount = 0;

        const cursorReq = store.openCursor();
        cursorReq.onsuccess = (event) => {
            const cursor = (event.target as IDBRequest<IDBCursorWithValue | null>).result;
            if (cursor) {
                existingCount++;
                const key = String(cursor.key);
                existingLower.add(normalizeGlossaryKey(key));
                const rawVal = cursor.value as StoredGlossaryRecord | null | undefined;
                if (typeof rawVal === 'string') {
                  existingEntries.push({ key, value: rawVal });
                } else if (rawVal && typeof rawVal === 'object' && typeof rawVal.value === 'string') {
                  const tier = rawVal.tier === 'core' || rawVal.tier === 'chunk' ? rawVal.tier : undefined;
                  existingEntries.push(tier ? { key, value: rawVal.value, tier } : { key, value: rawVal.value });
                  if (typeof rawVal.order === 'number' && Number.isFinite(rawVal.order) && rawVal.order > maxOrder) {
                    maxOrder = rawVal.order;
                  }
                }
                cursor.continue();
                return;
            }

            let nextOrder = Math.max(maxOrder + 1, existingCount);
            for (const { key: term, value: translation, tier } of entries) {
                const lower = normalizeGlossaryKey(term);
                if (!lower || existingLower.has(lower)) continue;
                existingLower.add(lower);
                const order = nextOrder++;
                maxOrder = order;
                existingEntries.push(tier ? { key: term, value: translation, tier } : { key: term, value: translation });
                store.put(
                  { value: translation, order, ...(tier ? { tier } : {}) },
                  term
                );
                addedCount++;
            }
            this.glossaryCache = {
              entries: orderGlossaryEntriesCoreFirst(existingEntries),
              lowerSet: existingLower,
              maxOrder,
              isLegacyUnordered: false
            };
        };

        cursorReq.onerror = () => reject(cursorReq.error);
        transaction.oncomplete = () => resolve(addedCount);
        transaction.onerror = () => reject(transaction.error);
    });
  }

  async loadGlossaryEntriesWithMeta(): Promise<{
    entries: GlossaryEntry[];
    isLegacyUnordered: boolean;
  }> {
     return new Promise((resolve, reject) => {
        const transaction = this.getTransaction(STORES.GLOSSARY, 'readonly');
        const store = transaction.objectStore(STORES.GLOSSARY);
        const rows: Array<{
          key: string;
          value: string;
          order: number | undefined;
          tier: GlossaryTier | undefined;
          cursorIdx: number;
        }> = [];
        let isLegacyUnordered = false;
        let cursorIdx = 0;

        const request = store.openCursor();

        request.onsuccess = (event) => {
          const cursor = (event.target as IDBRequest<IDBCursorWithValue | null>).result;
          if (cursor) {
            const key = String(cursor.key);
            const rawVal = cursor.value as StoredGlossaryRecord | null | undefined;
            if (typeof rawVal === 'string') {
              isLegacyUnordered = true;
              rows.push({ key, value: rawVal, order: undefined, tier: undefined, cursorIdx: cursorIdx++ });
            } else if (rawVal && typeof rawVal === 'object' && typeof rawVal.value === 'string') {
              const hasOrder = typeof rawVal.order === 'number' && Number.isFinite(rawVal.order);
              if (!hasOrder) {
                isLegacyUnordered = true;
              }
              const tier = rawVal.tier === 'core' || rawVal.tier === 'chunk' ? rawVal.tier : undefined;
              rows.push({
                key,
                value: rawVal.value,
                order: hasOrder ? rawVal.order : undefined,
                tier,
                cursorIdx: cursorIdx++
              });
            }
            cursor.continue();
          }
        };

        request.onerror = () => reject(request.error);
        transaction.oncomplete = () => {
          rows.sort((a, b) => {
            if (a.order !== undefined && b.order !== undefined) {
              return a.order - b.order || a.cursorIdx - b.cursorIdx;
            }
            if (a.order === undefined && b.order === undefined) {
              return a.cursorIdx - b.cursorIdx;
            }
            return a.order === undefined ? -1 : 1;
          });
          const rawEntries = rows.map(({ key, value, tier }) => (tier ? { key, value, tier } : { key, value }));
          const entries = orderGlossaryEntriesCoreFirst(rawEntries);
          let maxOrder = -1;
          const lowerSet = new Set<string>();
          for (const r of rows) {
            lowerSet.add(normalizeGlossaryKey(r.key));
            if (r.order !== undefined && r.order > maxOrder) maxOrder = r.order;
          }
          this.glossaryCache = {
            entries: entries.map((e) => ({ ...e })),
            lowerSet,
            maxOrder,
            isLegacyUnordered
          };
          resolve({
            entries,
            isLegacyUnordered
          });
        };
        transaction.onerror = () => reject(transaction.error);
     });
  }

  async loadGlossaryEntries(): Promise<GlossaryEntry[]> {
    const { entries } = await this.loadGlossaryEntriesWithMeta();
    return entries;
  }

  async loadGlossary(): Promise<Record<string, string>> {
    const entries = await this.loadGlossaryEntries();
    return glossaryEntriesToRecord(entries);
  }

  async replaceGlossary(terms: GlossaryEntry[] | Record<string, string>): Promise<void> {
    return new Promise((resolve, reject) => {
        const entries = orderGlossaryEntriesCoreFirst(normalizeGlossaryInput(terms));
        const transaction = this.getTransaction(STORES.GLOSSARY, 'readwrite');
        const store = transaction.objectStore(STORES.GLOSSARY);

        store.clear();
        const lowerSet = new Set<string>();
        entries.forEach((entry, idx) => {
            lowerSet.add(normalizeGlossaryKey(entry.key));
            store.put({ value: entry.value, order: idx, ...(entry.tier ? { tier: entry.tier } : {}) }, entry.key);
        });
        this.glossaryCache = {
          entries: entries.map((e) => ({ ...e })),
          lowerSet,
          maxOrder: entries.length - 1,
          isLegacyUnordered: false
        };

        transaction.oncomplete = () => resolve();
        transaction.onerror = () => reject(transaction.error);
    });
  }

  async saveOriginalZip(data: ArrayBuffer): Promise<void> {
    return new Promise((resolve, reject) => {
      const transaction = this.getTransaction(STORES.ORIGINAL_ZIP, 'readwrite');
      const store = transaction.objectStore(STORES.ORIGINAL_ZIP);
      const request = store.put(data, 'archive');
      request.onsuccess = () => resolve();
      request.onerror = () => reject(request.error);
    });
  }

  async loadOriginalZip(): Promise<ArrayBuffer | null> {
    return new Promise((resolve, reject) => {
      const store = this.getStore(STORES.ORIGINAL_ZIP);
      const request = store.get('archive');
      request.onsuccess = () => resolve(request.result || null);
      request.onerror = () => reject(request.error);
    });
  }
}

export const IndexedDbSessionStore = PersistenceService;
export type IndexedDbSessionStore = PersistenceService;

export class InMemorySessionStore implements SessionStore {
  private session: SessionState | null = null;
  private chapters = new Map<string, Chapter>();
  private images = new Map<string, Blob>();
  private logs = new Map<number, ProcessingLog>();
  private glossaryEntries: GlossaryEntry[] = [];
  private glossaryLowerSet = new Set<string>();
  private originalZip: ArrayBuffer | null = null;

  async init(): Promise<void> {}

  async saveSession(state: SessionState): Promise<void> {
    this.session = {
      ...state,
      config: { ...state.config },
      cssFiles: state.cssFiles ? [...state.cssFiles] : undefined,
      cssContents: state.cssContents ? [...state.cssContents] : undefined,
      bookStyleRoles: state.bookStyleRoles ? { ...state.bookStyleRoles } : undefined,
      tokenStats: state.tokenStats ? { ...state.tokenStats } : undefined
    };
  }

  async loadSession(): Promise<SessionState | null> {
    if (!this.session) return null;
    return {
      ...this.session,
      config: { ...this.session.config },
      cssFiles: this.session.cssFiles ? [...this.session.cssFiles] : undefined,
      cssContents: this.session.cssContents ? [...this.session.cssContents] : undefined,
      bookStyleRoles: this.session.bookStyleRoles ? { ...this.session.bookStyleRoles } : undefined,
      tokenStats: this.session.tokenStats ? { ...this.session.tokenStats } : undefined
    };
  }

  async clearSession(): Promise<void> {
    this.session = null;
    this.chapters.clear();
    this.images.clear();
    this.logs.clear();
    this.glossaryEntries = [];
    this.glossaryLowerSet.clear();
    this.originalZip = null;
  }

  async saveChapters(chapters: Chapter[]): Promise<void> {
    this.chapters.clear();
    for (const ch of chapters) {
      this.chapters.set(ch.id, { ...ch });
    }
  }

  async updateChapter(chapter: Chapter): Promise<void> {
    this.chapters.set(chapter.id, { ...chapter });
  }

  async loadChapters(): Promise<Chapter[]> {
    return Array.from(this.chapters.values()).map((ch) => ({ ...ch }));
  }

  async saveImages(images: Record<string, Blob>): Promise<void> {
    this.images.clear();
    for (const [path, blob] of Object.entries(images)) {
      this.images.set(path, blob);
    }
  }

  async loadImages(): Promise<Record<string, Blob>> {
    const out: Record<string, Blob> = {};
    for (const [path, blob] of this.images.entries()) {
      out[path] = blob;
    }
    return out;
  }

  async getImage(path: string): Promise<Blob | null> {
    return this.images.get(path) || null;
  }

  async saveLog(log: ProcessingLog): Promise<void> {
    this.logs.set(log.timestamp, { ...log });
  }

  async loadLogs(): Promise<ProcessingLog[]> {
    return Array.from(this.logs.values())
      .map((l) => ({ ...l }))
      .sort((a, b) => a.timestamp - b.timestamp);
  }

  async saveGlossaryTerms(terms: GlossaryEntry[] | Record<string, string>): Promise<number> {
    const entries = orderGlossaryEntriesCoreFirst(normalizeGlossaryInput(terms));
    if (entries.length === 0) return 0;
    let addedCount = 0;
    for (const { key, value, tier } of entries) {
      const lower = normalizeGlossaryKey(key);
      if (!lower || this.glossaryLowerSet.has(lower)) continue;
      this.glossaryLowerSet.add(lower);
      this.glossaryEntries.push(tier ? { key, value, tier } : { key, value });
      addedCount++;
    }
    if (addedCount > 0) {
      this.glossaryEntries = orderGlossaryEntriesCoreFirst(this.glossaryEntries);
    }
    return addedCount;
  }

  async loadGlossaryEntriesWithMeta(): Promise<{
    entries: GlossaryEntry[];
    isLegacyUnordered: boolean;
  }> {
    return {
      entries: this.glossaryEntries.map((e) => ({ ...e })),
      isLegacyUnordered: false
    };
  }

  async loadGlossaryEntries(): Promise<GlossaryEntry[]> {
    return this.glossaryEntries.map((e) => ({ ...e }));
  }

  async loadGlossary(): Promise<Record<string, string>> {
    return glossaryEntriesToRecord(this.glossaryEntries);
  }

  async replaceGlossary(terms: GlossaryEntry[] | Record<string, string>): Promise<void> {
    const entries = orderGlossaryEntriesCoreFirst(normalizeGlossaryInput(terms));
    this.glossaryEntries = entries.map((e) => ({ ...e }));
    this.glossaryLowerSet = new Set(entries.map((e) => normalizeGlossaryKey(e.key)));
  }

  async saveOriginalZip(data: ArrayBuffer): Promise<void> {
    this.originalZip = data;
  }

  async loadOriginalZip(): Promise<ArrayBuffer | null> {
    return this.originalZip;
  }
}
