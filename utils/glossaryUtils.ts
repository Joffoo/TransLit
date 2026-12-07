export type GlossaryTier = 'core' | 'chunk';

export interface GlossaryEntry {
  key: string;
  value: string;
  tier?: GlossaryTier;
}

export const GLOSSARY_CACHE_ALPHA = 0.1;

export function isGlossaryEntryCore(entry: Pick<GlossaryEntry, 'tier'>): boolean {
  return entry.tier !== 'chunk';
}

export function hydrateGlossaryTiers(
  entries: GlossaryEntry[],
  referenceEntries: GlossaryEntry[]
): GlossaryEntry[] {
  if (!referenceEntries || referenceEntries.length === 0) {
    return entries.map(e => ({ ...e }));
  }
  const tierByNormKey = new Map<string, GlossaryTier>();
  for (const ref of referenceEntries) {
    const norm = normalizeGlossaryKey(ref.key);
    if (norm && ref.tier && !tierByNormKey.has(norm)) {
      tierByNormKey.set(norm, ref.tier);
    }
  }
  return entries.map(entry => {
    if (entry.tier) return { ...entry };
    const norm = normalizeGlossaryKey(entry.key);
    const refTier = norm ? tierByNormKey.get(norm) : undefined;
    return refTier ? { key: entry.key, value: entry.value, tier: refTier } : { key: entry.key, value: entry.value };
  });
}

export const parseGlossaryEntries = (str: string): GlossaryEntry[] => {
  if (!str) return [];
  const lines = str.split('\n');
  const entries: GlossaryEntry[] = [];
  const indexByExactKey = new Map<string, number>();

  const upsert = (key: string, value: string) => {
    const existingIdx = indexByExactKey.get(key);
    if (existingIdx !== undefined) {
      entries[existingIdx] = { key, value };
    } else {
      indexByExactKey.set(key, entries.length);
      entries.push({ key, value });
    }
  };

  lines.forEach(rawLine => {
    const line = rawLine
      .trim()
      .replace(/^<\/?glossary>\s*/i, '')
      .replace(/\s*<\/?glossary>$/i, '')
      .trim();
    if (!line) return;

    const structuralMatch = line.match(/SOURCE:\s*(.*?)\s*\|\s*TARGET:\s*(.*)/i);
    if (structuralMatch) {
        const key = structuralMatch[1].trim();
        const value = parseGlossaryValue(structuralMatch[2]);
        if (key && value) {
            upsert(key, value);
        }
        return;
    }

    const eqIndex = line.indexOf('=');
    if (eqIndex > 0) {
        const key = line.slice(0, eqIndex).trim();
        const value = parseGlossaryValue(line.slice(eqIndex + 1));
        if (key && value) {
            upsert(key, value);
        }
        return;
    }

    const fullEqIndex = line.indexOf('＝');
    if (fullEqIndex > 0) {
        const key = line.slice(0, fullEqIndex).trim();
        const value = parseGlossaryValue(line.slice(fullEqIndex + 1));
        if (key && value) {
            upsert(key, value);
        }
        return;
    }

    const parts = line.split(':');
    if (parts.length >= 2) {
      const key = parts[0].trim();
      const value = parts.slice(1).join(':').trim();
      if (key && value && !key.toLowerCase().includes('source') && !key.toLowerCase().includes('target')) {
          upsert(key, value);
      }
    }
  });

  return entries;
};

export const glossaryEntriesToOutputStr = (entries: GlossaryEntry[]): string => {
  if (!entries || entries.length === 0) return '';
  return entries
    .map(e => `${e.key}=${e.value}`)
    .join('\n');
};

export const glossaryEntriesToRecord = (entries: GlossaryEntry[]): Record<string, string> => {
  const record: Record<string, string> = {};
  for (const { key, value } of entries) {
    record[key] = value;
  }
  return record;
};

export const parseGlossaryStr = (str: string): Record<string, string> => {
  return glossaryEntriesToRecord(parseGlossaryEntries(str));
};

export const glossaryToOutputStr = (glossary: Record<string, string>, preferredOrder?: string[]): string => {
  const keys = Object.keys(glossary);
  if (keys.length === 0) return '';

  const orderedKeys: string[] = [];
  const seen = new Set<string>();

  if (preferredOrder && preferredOrder.length > 0) {
    for (const k of preferredOrder) {
      if (Object.prototype.hasOwnProperty.call(glossary, k) && !seen.has(k)) {
        orderedKeys.push(k);
        seen.add(k);
      }
    }
  }

  for (const k of keys) {
    if (!seen.has(k)) {
      orderedKeys.push(k);
      seen.add(k);
    }
  }

  return orderedKeys
    .map(k => `${k}=${glossary[k]}`)
    .join('\n');
};

export const parseGlossaryValue = (rawValue: string): string => {
  return rawValue ? rawValue.trim() : "";
};

export function mergeGlossaryEntries(
  base: GlossaryEntry[],
  delta: GlossaryEntry[]
): GlossaryEntry[] {
  const merged: GlossaryEntry[] = [];
  const seenLower = new Set<string>();

  for (const entry of base) {
    const lower = normalizeGlossaryKey(entry.key);
    if (!lower || seenLower.has(lower)) continue;
    seenLower.add(lower);
    merged.push({ key: entry.key, value: entry.value, ...(entry.tier ? { tier: entry.tier } : {}) });
  }

  for (const entry of delta) {
    const lower = normalizeGlossaryKey(entry.key);
    if (!lower || seenLower.has(lower)) continue;
    seenLower.add(lower);
    merged.push({ key: entry.key, value: entry.value, ...(entry.tier ? { tier: entry.tier } : {}) });
  }

  return merged;
}

export function mergeGlossaryStrings(base: string, delta: string): string {
  return glossaryEntriesToOutputStr(
    mergeGlossaryEntries(parseGlossaryEntries(base), parseGlossaryEntries(delta))
  );
}

function stripOptimizerKeyDecorations(rawKey: string): string {
  let cleaned = rawKey.trim();
  cleaned = cleaned.replace(/^(?:[-*•·+]\s+|\d+[.)、]\s+)/, '').trim();
  for (let pass = 0; pass < 4; pass++) {
    const prev = cleaned;
    cleaned = cleaned
      .replace(/^\*\*([\s\S]+?)\*\*$/, '$1')
      .replace(/^__([\s\S]+?)__$/, '$1')
      .replace(/^`([\s\S]+?)`$/, '$1')
      .replace(/^"([\s\S]+?)"$/, '$1')
      .replace(/^'([\s\S]+?)'$/, '$1')
      .replace(/^“([\s\S]+?)”$/, '$1')
      .replace(/^‘([\s\S]+?)’$/, '$1')
      .replace(/^「([\s\S]+?)」$/, '$1')
      .trim();
    if (cleaned === prev) break;
  }
  return cleaned;
}

function extractOptimizerCandidateKeys(optimizedText: string): string[] {
  const sanitized = optimizedText
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/<\/?glossary>/gi, '\n');

  const keys: string[] = [];
  for (const rawLine of sanitized.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || /^```/.test(line)) continue;

    const structuralMatch = line.match(/SOURCE:\s*(.*?)\s*\|\s*TARGET:\s*(.*)/i);
    if (structuralMatch) {
      const k = structuralMatch[1].trim();
      const v = parseGlossaryValue(structuralMatch[2]);
      if (k && v) keys.push(k);
      continue;
    }

    const eqIndex = line.indexOf('=');
    if (eqIndex > 0) {
      const k = line.slice(0, eqIndex).trim();
      const v = parseGlossaryValue(line.slice(eqIndex + 1));
      if (k && v) keys.push(k);
      continue;
    }
    const fullEqIndex = line.indexOf('＝');
    if (fullEqIndex > 0) {
      const k = line.slice(0, fullEqIndex).trim();
      const v = parseGlossaryValue(line.slice(fullEqIndex + 1));
      if (k && v) keys.push(k);
      continue;
    }

    const arrowMatch = line.match(/^(.+?)\s*(?:->|→)\s*(.+)$/);
    if (arrowMatch) {
      const k = arrowMatch[1].trim();
      const v = parseGlossaryValue(arrowMatch[2]);
      if (k && v) keys.push(k);
      continue;
    }

    const colonMatch = line.match(/^([^:：]+)[:：](.+)$/);
    if (colonMatch) {
      const k = colonMatch[1].trim();
      const v = parseGlossaryValue(colonMatch[2]);
      if (k && v && !k.toLowerCase().includes('source') && !k.toLowerCase().includes('target')) {
        keys.push(k);
      }
    }
  }
  return keys;
}

export function reconcileOptimizedGlossary(
  originalEntries: GlossaryEntry[],
  optimizedText: string
): GlossaryEntry[] {
  if (originalEntries.length === 0 || !optimizedText || !optimizedText.trim()) {
    return [];
  }

  const origByNormKey = new Map<string, { index: number; entry: GlossaryEntry }>();
  for (let i = 0; i < originalEntries.length; i++) {
    const entry = originalEntries[i];
    const normKey = normalizeGlossaryKey(entry.key);
    if (!normKey || origByNormKey.has(normKey)) continue;
    origByNormKey.set(normKey, { index: i, entry });
  }

  const candidateKeys = extractOptimizerCandidateKeys(optimizedText);
  const selectedNormKeys = new Set<string>();
  const kept: Array<{ index: number; entry: GlossaryEntry }> = [];

  for (const rawKey of candidateKeys) {
    let matchedNormKey = normalizeGlossaryKey(rawKey);
    let orig = matchedNormKey ? origByNormKey.get(matchedNormKey) : undefined;
    if (!orig) {
      const strippedKey = stripOptimizerKeyDecorations(rawKey);
      const strippedNorm = normalizeGlossaryKey(strippedKey);
      if (strippedNorm) {
        matchedNormKey = strippedNorm;
        orig = origByNormKey.get(strippedNorm);
      }
    }
    if (!orig || !matchedNormKey || selectedNormKeys.has(matchedNormKey)) continue;
    selectedNormKeys.add(matchedNormKey);
    kept.push({
      index: orig.index,
      entry: { key: orig.entry.key, value: orig.entry.value, ...(orig.entry.tier ? { tier: orig.entry.tier } : {}) }
    });
  }

  kept.sort((a, b) => a.index - b.index);
  return kept.map(item => item.entry);
}

export function recoverGlossaryOrderFromChapters(
  entries: GlossaryEntry[],
  chapters: Array<{ index?: number; chunkGlossaries?: string[]; glossary?: string }>
): GlossaryEntry[] {
  if (entries.length <= 1 || !chapters || chapters.length === 0) {
    return entries.map(e => ({ ...e }));
  }

  const sortedChapters = [...chapters].sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
  const rankByNormKey = new Map<string, number>();
  let nextRank = 0;

  const recordFromText = (text?: string | null) => {
    if (!text || !text.trim()) return;
    for (const item of parseGlossaryEntries(text)) {
      const normKey = normalizeGlossaryKey(item.key);
      if (normKey && !rankByNormKey.has(normKey)) {
        rankByNormKey.set(normKey, nextRank++);
      }
    }
  };

  for (const ch of sortedChapters) {
    if (ch.chunkGlossaries && ch.chunkGlossaries.length > 0) {
      for (const chunkStr of ch.chunkGlossaries) {
        recordFromText(chunkStr);
      }
    }
    if (ch.glossary) {
      recordFromText(ch.glossary);
    }
  }

  if (rankByNormKey.size === 0) {
    return entries.map(e => ({ ...e }));
  }

  return entries
    .map((entry, idx) => ({
      entry: { key: entry.key, value: entry.value, ...(entry.tier ? { tier: entry.tier } : {}) },
      rank: rankByNormKey.get(normalizeGlossaryKey(entry.key)),
      idx
    }))
    .sort((a, b) => {
      if (a.rank !== undefined && b.rank !== undefined) {
        return a.rank - b.rank || a.idx - b.idx;
      }
      if (a.rank !== undefined) return -1;
      if (b.rank !== undefined) return 1;
      return a.idx - b.idx;
    })
    .map(item => item.entry);
}

const GENERIC_COMPONENT_WORDS = new Set([
  'about', 'act', 'administration', 'after', 'against', 'agency', 'algorithm', 'alliance', 'american',
  'army', 'association', 'authority', 'award', 'back', 'bank', 'before', 'between', 'black',
  'blade', 'blood', 'board', 'book', 'british', 'bureau', 'case', 'center', 'centre',
  'chapter', 'church', 'city', 'clan', 'code', 'college', 'commission', 'committee',
  'company', 'conjecture', 'corporation', 'council', 'court', 'crown', 'dark', 'dawn', 'department',
  'division', 'during', 'east', 'economic', 'economics', 'edition', 'effect', 'equation', 'european',
  'exchange', 'federal', 'federation', 'figure', 'fire', 'first', 'force', 'forest',
  'form', 'formula', 'foundation', 'free', 'from', 'fund', 'gate', 'global', 'good', 'great',
  'group', 'guild', 'hall', 'hand', 'head', 'health', 'heart', 'high', 'history',
  'home', 'house', 'human', 'hypothesis', 'index', 'institute', 'international', 'into', 'island',
  'journal', 'king', 'lady', 'lake', 'land', 'last', 'law', 'laws', 'left', 'life', 'light',
  'line', 'little', 'long', 'lord', 'mark', 'market', 'markets', 'medal', 'medical', 'method', 'mind',
  'ministry', 'model', 'modern', 'moon', 'moral', 'mountain', 'name', 'national',
  'network', 'night', 'north', 'note', 'notes', 'office', 'order', 'organisation',
  'organization', 'over', 'page', 'pages', 'paper', 'paradox', 'part', 'party', 'place', 'plan',
  'point', 'policy', 'post', 'power', 'press', 'principle', 'prize', 'problem', 'program', 'programme', 'project',
  'public', 'queen', 'real', 'report', 'research', 'revenue', 'review', 'right',
  'ring', 'river', 'road', 'room', 'rule', 'school', 'science', 'sciences', 'section',
  'series', 'service', 'services', 'side', 'social', 'society', 'soul', 'south',
  'standard', 'star', 'state', 'states', 'stone', 'studies', 'study', 'sword',
  'system', 'table', 'temple', 'that', 'theorem', 'theory', 'this', 'through', 'time', 'times',
  'tower', 'town', 'true', 'type', 'under', 'union', 'united', 'university', 'valley',
  'view', 'volume', 'ward', 'water', 'west', 'white', 'wind', 'with', 'without',
  'word', 'work', 'world', 'year',
]);

const ASCII_TERM_RE = /^[a-z0-9\s\-'.\u2018\u2019]+$/i;

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function normalizeTextForGlossarySearch(text: string): string {
  if (!text) return '';
  if (!/[\uFF01-\uFF5E\u3000\u2018\u2019]/.test(text)) {
    return text;
  }
  return text
    .replace(/[\uFF01-\uFF5E]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0))
    .replace(/\u3000/g, ' ')
    .replace(/[\u2018\u2019]/g, "'");
}

export function normalizeGlossaryKey(key: string): string {
  return normalizeTextForGlossarySearch(key).trim().toLowerCase();
}

export function generateEnglishSearchForms(lowerWord: string): string[] {
  const forms = new Set<string>([lowerWord]);
  const len = lowerWord.length;

  if (len < 3 || !/^[a-z]+$/.test(lowerWord)) {
    return Array.from(forms);
  }

  if (lowerWord.endsWith('ies') && len > 4) {
    const stem = lowerWord.slice(0, -3);
    forms.add(`${stem}y`);
    forms.add(`${stem}ie`);
  } else if (lowerWord.endsWith('ves') && len > 4) {
    const stem = lowerWord.slice(0, -3);
    forms.add(`${stem}f`);
    forms.add(`${stem}fe`);
  } else if (lowerWord.endsWith('es') && len > 4) {
    forms.add(lowerWord.slice(0, -2));
  } else if (lowerWord.endsWith('s') && !lowerWord.endsWith('ss') && len > 3) {
    forms.add(lowerWord.slice(0, -1));
  }

  if (lowerWord.endsWith('ied') && len > 4) {
    forms.add(`${lowerWord.slice(0, -3)}y`);
  } else if (lowerWord.endsWith('ed') && len > 4) {
    const stem = lowerWord.slice(0, -2);
    forms.add(stem);
    forms.add(`${stem}e`);
  }

  if (lowerWord.endsWith('ing') && len > 5) {
    const stem = lowerWord.slice(0, -3);
    forms.add(stem);
    forms.add(`${stem}e`);
    if (stem.length >= 2 && stem[stem.length - 1] === stem[stem.length - 2]) {
      forms.add(stem.slice(0, -1));
    }
  }

  if (lowerWord.endsWith('y') && len >= 4 && !/[aeiou]y$/.test(lowerWord)) {
    forms.add(`${lowerWord.slice(0, -1)}ies`);
  } else if (lowerWord.endsWith('fe') && len >= 4) {
    forms.add(`${lowerWord.slice(0, -2)}ves`);
  } else if (lowerWord.endsWith('f') && len >= 4) {
    forms.add(`${lowerWord.slice(0, -1)}ves`);
  }

  return Array.from(forms);
}

function hasTermInLowerText(lowerTerm: string, normalizedLowerText: string): boolean {
  if (!lowerTerm || !normalizedLowerText) return false;

  const normTerm = normalizeTextForGlossarySearch(lowerTerm).toLowerCase();

  if (ASCII_TERM_RE.test(normTerm) && normTerm.length <= 5) {
    const boundaryRe = new RegExp(`(?<![a-z0-9])${escapeRegExp(normTerm)}(?:s|es)?(?![a-z0-9])`);
    return boundaryRe.test(normalizedLowerText);
  }

  return normalizedLowerText.includes(normTerm);
}

const ACRONYM_STOP_WORDS = new Set([
  'of', 'the', 'and', 'in', 'on', 'for', 'to', 'a', 'an', 'at', 'by', 'with',
  'from', 'as', 'de', 'la', 'du', 'des', 'von', 'van'
]);

const TITLE_CASE_MINOR_WORDS = new Set([
  'a', 'an', 'the', 'and', 'but', 'or', 'nor', 'for', 'so', 'yet',
  'at', 'by', 'for', 'from', 'in', 'into', 'of', 'off', 'on', 'onto',
  'out', 'over', 'per', 'to', 'up', 'via', 'with', 'as', 'vs', 'v'
]);

const NAME_SUFFIX_RE = /^(?:jr|sr|ii|iii|iv|v|phd|md|dds|jd|esq)$/i;

const HONORIFIC_PREFIX_RE = /\b(?:Mr|Mrs|Ms|Dr|Prof|St|Rev|Sen|Rep|Gov|Gen|Col|Capt|Lt|Sgt|Fr|Sr)\.$/;

function isAllLowercaseAsciiTerm(normKey: string): boolean {
  const trimmed = normKey.trim();
  return (
    Boolean(trimmed) &&
    !/[A-Z]/.test(trimmed) &&
    /^[a-z][a-z0-9\s\-'.]*$/.test(trimmed)
  );
}

function generatePhraseSearchForms(lowerPhrase: string): string[] {
  const trimmed = lowerPhrase.trim();
  if (!trimmed) return [];
  if (/^[a-z]+$/.test(trimmed)) {
    return generateEnglishSearchForms(trimmed);
  }
  const tailMatch = trimmed.match(/^(.*[\s-])([a-z]{3,})$/);
  if (!tailMatch) {
    return [trimmed];
  }
  const [, prefix, lastWord] = tailMatch;
  const tailForms = generateEnglishSearchForms(lastWord);
  return Array.from(new Set(tailForms.map((f) => `${prefix}${f}`)));
}

function isSimpleTitleCaseAsciiTerm(normKey: string): boolean {
  const trimmed = normKey.trim();
  if (!trimmed || !ASCII_TERM_RE.test(trimmed) || !/[A-Z]/.test(trimmed)) {
    return false;
  }

  const words = trimmed.split(/\s+/).filter(Boolean);
  for (const rawWord of words) {
    const cleaned = rawWord.replace(/^[^A-Za-z0-9]+|(?:'s|[^A-Za-z0-9]+)$/g, '');
    if (!cleaned || !/[A-Z]/.test(cleaned)) continue;
    const subParts = cleaned.split('-').filter(Boolean);
    if (subParts.length === 0) return false;
    for (const part of subParts) {
      if (!/[A-Z]/.test(part)) continue;
      if (!/^[A-Z][a-z]+$/.test(part)) {
        return false;
      }
    }
  }
  return true;
}

function isTitleCaseHeadingLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed || trimmed.length > 100) return false;
  if (/[.!?,;。！？，；]$/.test(trimmed)) return false;

  const tokens = trimmed.split(/\s+/).filter(Boolean);
  if (tokens.length < 2) return false;

  let capCount = 0;
  for (const rawToken of tokens) {
    const cleaned = rawToken.replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/g, '');
    if (!cleaned || /^\d+$/.test(cleaned)) continue;
    const lower = cleaned.toLowerCase();
    if (/^[A-Z]/.test(cleaned)) {
      capCount++;
      continue;
    }
    if (TITLE_CASE_MINOR_WORDS.has(lower)) {
      continue;
    }
    return false;
  }
  return capCount >= 2;
}

function countTermOccurrencesInLowerTexts(
  forms: string[],
  lowerTargets: string[],
  cap: number
): number {
  const uniqueNorm = Array.from(
    new Set(
      forms
        .map((f) => normalizeTextForGlossarySearch(f).trim().toLowerCase())
        .filter(Boolean)
    )
  ).sort((a, b) => b.length - a.length);

  if (uniqueNorm.length === 0 || lowerTargets.length === 0) return 0;

  const endsWithAsciiLetters = uniqueNorm.every((f) => /[a-z]$/.test(f));
  const pattern = uniqueNorm.map(escapeRegExp).join('|');
  const suffix = endsWithAsciiLetters ? '(?:s|es)?' : '';
  const countRe = new RegExp(`(?<![a-z0-9])(?:${pattern})${suffix}(?![a-z0-9])`, 'g');

  let total = 0;
  for (const target of lowerTargets) {
    if (!target) continue;
    countRe.lastIndex = 0;
    while (countRe.exec(target) !== null) {
      total++;
      if (total >= cap) return total;
    }
  }
  return total;
}

function hasLowercaseOccurrenceInRawTexts(
  lowerForms: string[],
  rawTexts: string[]
): boolean {
  const unique = Array.from(new Set(lowerForms.filter(Boolean))).sort((a, b) => b.length - a.length);
  if (unique.length === 0 || rawTexts.length === 0) return false;
  const endsWithAsciiLetters = unique.every((f) => /[a-z]$/.test(f));
  const pattern = unique.map(escapeRegExp).join('|');
  const suffix = endsWithAsciiLetters ? '(?:s|es)?' : '';
  const re = new RegExp(`(?<![A-Za-z0-9])(?:${pattern})${suffix}(?![A-Za-z0-9])`);
  return rawTexts.some((t) => t && re.test(t));
}

function hasMidSentenceCapitalizedOccurrence(
  titleForms: string[],
  rawTexts: string[]
): boolean {
  const unique = Array.from(new Set(titleForms.filter(Boolean))).sort((a, b) => b.length - a.length);
  if (unique.length === 0 || rawTexts.length === 0) return false;
  const endsWithAsciiLetters = unique.every((f) => /[A-Za-z]$/.test(f));
  const pattern = unique.map(escapeRegExp).join('|');
  const suffix = endsWithAsciiLetters ? "(?:'s|s|es)?" : '';
  const re = new RegExp(`(?<![A-Za-z0-9])(?:${pattern})${suffix}(?![A-Za-z0-9])`, 'g');

  for (const raw of rawTexts) {
    if (!raw) continue;
    const bodyText = raw
      .split('\n')
      .map((line) => (/^#{1,6}\s+/.test(line) || isTitleCaseHeadingLine(line) ? '' : line))
      .join('\n');
    re.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = re.exec(bodyText)) !== null) {
      const idx = match.index;
      const prefix = bodyText.slice(Math.max(0, idx - 28), idx);

      const lastNewline = prefix.lastIndexOf('\n');
      if (lastNewline >= 0) {
        const afterNl = prefix.slice(lastNewline + 1);
        if (/^[\s"'“‘(\[•·*-]*$/.test(afterNl)) continue;
      }

      if (/[,:]\s*["'“‘]+$/.test(prefix)) continue;

      const before = prefix.replace(/[\s"'“‘”’(\[—–-]+$/, '');
      if (!before) continue;

      if (/[A-Z]{2,}$/.test(before)) continue;

      if (/[.!?。！？:：]$/.test(before)) {
        if (HONORIFIC_PREFIX_RE.test(before)) {
          return true;
        }
        continue;
      }

      if (
        /[a-z][,;\)\]]*$/.test(before) ||
        /(?:^|[\s"'“‘(\[])[AI]$/.test(before) ||
        /\d$/.test(before) ||
        /[\u4e00-\u9fff\u3040-\u30ff]$/.test(before)
      ) {
        return true;
      }
    }
  }
  return false;
}

function isDemotedToLowercaseByCorpusCasing(normKey: string, corpusRawTexts: string[]): boolean {
  if (corpusRawTexts.length === 0 || !isSimpleTitleCaseAsciiTerm(normKey)) {
    return false;
  }

  const lowerKey = normKey.toLowerCase();
  const lowerForms = generatePhraseSearchForms(lowerKey);

  if (!hasLowercaseOccurrenceInRawTexts(lowerForms, corpusRawTexts)) {
    return false;
  }

  const isSingleAsciiWord = /^[a-z]+$/.test(lowerKey);
  const titleForms = isSingleAsciiWord
    ? lowerForms.map((f) => f[0].toUpperCase() + f.slice(1))
    : Array.from(
        new Set([
          normKey,
          ...lowerForms.map((f) =>
            f.replace(/(^|[\s-])([a-z])/g, (_, sep, ch) => `${sep}${ch.toUpperCase()}`)
          )
        ])
      );

  return !hasMidSentenceCapitalizedOccurrence(titleForms, corpusRawTexts);
}

function extractDistinctiveCapitalizedComponents(normKey: string): {
  baseWithoutSuffix: string | null;
  firstLastPhrase: string | null;
  components: string[];
} {
  const rawWords = normKey
    .split(/\s+/)
    .map((w) => w.replace(/^[^A-Za-z0-9]+|(?:'s|[^A-Za-z0-9]+)$/g, ''))
    .filter(Boolean);

  if (rawWords.length < 2 || rawWords.length > 4) {
    return { baseWithoutSuffix: null, firstLastPhrase: null, components: [] };
  }

  let trimmedWords = rawWords;
  let baseWithoutSuffix: string | null = null;
  while (trimmedWords.length >= 3 && NAME_SUFFIX_RE.test(trimmedWords[trimmedWords.length - 1])) {
    trimmedWords = trimmedWords.slice(0, -1);
    baseWithoutSuffix = trimmedWords.join(' ').toLowerCase();
  }

  if (trimmedWords.length < 2 || trimmedWords.length > 3) {
    return { baseWithoutSuffix, firstLastPhrase: null, components: [] };
  }

  const leadingLower = trimmedWords[0].toLowerCase();
  const contentWords =
    trimmedWords.length === 3 && (leadingLower === 'the' || leadingLower === 'a' || leadingLower === 'an')
      ? trimmedWords.slice(1)
      : trimmedWords;

  const isThreeWordAllCapName =
    contentWords.length === 3 && contentWords.every((w) => /^[A-Z]/.test(w));

  const firstLastPhrase = isThreeWordAllCapName
    ? `${contentWords[0]} ${contentWords[2]}`.toLowerCase()
    : null;

  const candidateWords = isThreeWordAllCapName
    ? [contentWords[2]]
    : contentWords.filter((w) => /^[A-Z]/.test(w));

  const components = candidateWords.filter((w) => {
    const lower = w.toLowerCase();
    return lower.length >= 4 && !GENERIC_COMPONENT_WORDS.has(lower);
  });

  return { baseWithoutSuffix, firstLastPhrase, components };
}

function hasCapitalizedComponentInRawTexts(component: string, rawTargets: string[]): boolean {
  if (!component || rawTargets.length === 0) return false;
  const lower = component.toLowerCase();
  const baseForms = /^[a-z]+$/.test(lower) ? generateEnglishSearchForms(lower) : [lower];
  const casedForms = new Set<string>([component, component.toUpperCase()]);
  for (const f of baseForms) {
    if (!f) continue;
    casedForms.add(f[0].toUpperCase() + f.slice(1));
    casedForms.add(f.toUpperCase());
  }
  const pattern = Array.from(casedForms)
    .sort((a, b) => b.length - a.length)
    .map(escapeRegExp)
    .join('|');
  const re = new RegExp(`(?<![A-Za-z0-9])(?:${pattern})(?:'s|s|es)?(?![A-Za-z0-9])`);
  return rawTargets.some((target) => target && re.test(target));
}

function extractPhraseAcronym(normKey: string): string | null {
  let words = normKey
    .split(/\s+/)
    .map((w) => w.replace(/^[^a-zA-Z0-9]+|[^a-zA-Z0-9]+$/g, ''))
    .filter(Boolean);

  while (words.length >= 3 && NAME_SUFFIX_RE.test(words[words.length - 1])) {
    words = words.slice(0, -1);
  }

  const letters: string[] = [];
  for (const w of words) {
    const lower = w.toLowerCase();
    if (ACRONYM_STOP_WORDS.has(lower)) continue;
    if (/^[A-Z]/.test(w)) {
      letters.push(w[0].toUpperCase());
    }
  }

  return letters.length >= 3 ? letters.join('') : null;
}

function hasAcronymInTargets(
  upperAcronym: string,
  rawTargets: string[] | undefined,
  lowerTargets: string[]
): boolean {
  if (!upperAcronym) return false;
  if (rawTargets && rawTargets.length > 0) {
    const upperRe = new RegExp(`(?<![A-Za-z0-9])${escapeRegExp(upperAcronym)}(?![A-Za-z0-9])`, 'g');
    for (const target of rawTargets) {
      if (!target) continue;
      upperRe.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = upperRe.exec(target)) !== null) {
        const before = target.slice(Math.max(0, match.index - 16), match.index);
        const after = target.slice(match.index + match[0].length, match.index + match[0].length + 16);
        const precededByAllCapsWord = /[A-Z]{2,}\s+$/.test(before);
        const followedByAllCapsWord = /^\s+[A-Z]{2,}/.test(after);
        if (precededByAllCapsWord || followedByAllCapsWord) {
          continue;
        }
        return true;
      }
    }
    return false;
  }
  const lowerRe = new RegExp(`(?<![a-z0-9])${escapeRegExp(upperAcronym.toLowerCase())}(?![a-z0-9])`);
  return lowerTargets.some((target) => target && lowerRe.test(target));
}

export interface PosteriorChunkInput {
  chapterIndex: number;
  text: string;
}

export interface PosteriorSearchInput {
  lowerTexts: string[];
  rawTexts?: string[];
  sourceText?: string;
  posteriorChunks?: PosteriorChunkInput[];
  alpha?: number;
}

export interface FilterDeltaOptions {
  sourceText?: string;
  verifyCasing?: boolean;
}

export interface FilterDeltaResult {
  filteredText: string;
  originalCount: number;
  filteredCount: number;
  keptEntries?: GlossaryEntry[];
  coreCount?: number;
  chunkCount?: number;
}

export interface ChunkGlossaryMatch {
  entry: GlossaryEntry;
  sourceHits: number;
  matchType: 'exact' | 'acronym' | 'surname';
}

export interface SilentDriftAlert {
  key: string;
  expectedTarget: string;
  sourceHits: number;
  matchType: 'exact' | 'acronym';
}

function extractTightSurnameForMatch(normKey: string): string | null {
  let words = normKey
    .split(/\s+/)
    .map((w) => w.replace(/^[^A-Za-z0-9]+|(?:'s|[^A-Za-z0-9]+)$/g, ''))
    .filter(Boolean);

  while (words.length >= 3 && NAME_SUFFIX_RE.test(words[words.length - 1])) {
    words = words.slice(0, -1);
  }
  if (words.length >= 3 && /^(?:the|a|an)$/i.test(words[0])) {
    words = words.slice(1);
  }
  if (words.length < 2 || words.length > 3) return null;
  if (!words.every((w) => /^[A-Z][A-Za-z'-]*[a-z]$/.test(w))) return null;

  const surname = words[words.length - 1];
  if (surname.length < 5 || GENERIC_COMPONENT_WORDS.has(surname.toLowerCase())) {
    return null;
  }
  return surname;
}

export function matchGlossaryEntriesForChunk(
  chunkRawText: string,
  entries: GlossaryEntry[]
): ChunkGlossaryMatch[] {
  if (!chunkRawText || !entries || entries.length === 0) return [];
  const normRaw = normalizeTextForGlossarySearch(chunkRawText);
  const normLower = normRaw.toLowerCase();
  const matched: ChunkGlossaryMatch[] = [];

  for (const entry of entries) {
    const key = normalizeTextForGlossarySearch(entry.key).trim();
    if (!key) continue;
    const lowerKey = key.toLowerCase();
    const isAscii = ASCII_TERM_RE.test(key);
    let sourceHits = 0;
    let matchType: ChunkGlossaryMatch['matchType'] | null = null;

    if (!isAscii) {
      let pos = 0;
      while ((pos = normRaw.indexOf(key, pos)) !== -1) {
        sourceHits++;
        pos += key.length;
      }
      if (sourceHits > 0) matchType = 'exact';
    } else if (/^[A-Z0-9]{2,8}$/.test(key)) {
      const re = new RegExp(`(?<![A-Za-z0-9])${escapeRegExp(key)}(?:'s|s)?(?![A-Za-z0-9])`, 'g');
      const m = normRaw.match(re);
      if (m) {
        sourceHits = m.length;
        matchType = 'acronym';
      }
    } else if (key.length <= 5 && /^[A-Z]/.test(key)) {
      const baseForms = /^[a-z]+$/.test(lowerKey) ? generateEnglishSearchForms(lowerKey) : [lowerKey];
      const capForms = Array.from(
        new Set([key, ...baseForms.map((f) => f[0].toUpperCase() + f.slice(1))])
      ).sort((a, b) => b.length - a.length);
      const pattern = capForms.map(escapeRegExp).join('|');
      const re = new RegExp(`(?<![A-Za-z0-9])(?:${pattern})(?:'s|s|es)?(?![A-Za-z0-9])`, 'g');
      const m = normRaw.match(re);
      if (m) {
        sourceHits = m.length;
        matchType = 'exact';
      }
    } else {
      const forms = generatePhraseSearchForms(lowerKey).sort((a, b) => b.length - a.length);
      const pattern = forms.map(escapeRegExp).join('|');
      const endsWithAsciiLetters = forms.every((f) => /[a-z]$/.test(f));
      const suffix = endsWithAsciiLetters ? "(?:'s|s|es)?" : '';
      const re = new RegExp(`(?<![a-z0-9])(?:${pattern})${suffix}(?![a-z0-9])`, 'g');
      const m = normLower.match(re);
      if (m) {
        sourceHits = m.length;
        matchType = 'exact';
      }
    }

    if (sourceHits === 0 && isAscii) {
      const words = key.split(/\s+/).filter(Boolean);
      if (words.length >= 3) {
        const acronym = extractPhraseAcronym(key);
        if (acronym && hasAcronymInTargets(acronym, [normRaw], [normLower])) {
          const acRe = new RegExp(`(?<![A-Za-z0-9])${escapeRegExp(acronym)}(?![A-Za-z0-9])`, 'g');
          const m = normRaw.match(acRe);
          sourceHits = m ? m.length : 1;
          matchType = 'acronym';
        }
      }
    }

    if (sourceHits === 0 && isAscii) {
      const surname = extractTightSurnameForMatch(key);
      if (surname) {
        const surnameRe = new RegExp(
          `(?<![A-Za-z0-9])${escapeRegExp(surname)}(?:'s)?(?![A-Za-z0-9])(?![ \\t]+[A-Z][a-z])`,
          'g'
        );
        const m = normRaw.match(surnameRe);
        if (m) {
          sourceHits = m.length;
          matchType = 'surname';
        }
      }
    }

    if (sourceHits > 0 && matchType) {
      matched.push({ entry, sourceHits, matchType });
    }
  }

  return matched;
}

export function auditChunkSilentDrift(
  translatedText: string,
  chunkFootnotes: Record<string, string> | undefined,
  matchedEntries: ChunkGlossaryMatch[]
): SilentDriftAlert[] {
  if (!translatedText || !matchedEntries || matchedEntries.length === 0) return [];
  const combined = [translatedText, ...Object.values(chunkFootnotes || {})].join('\n');
  const combinedLower = combined.toLowerCase();
  const alerts: SilentDriftAlert[] = [];

  for (const m of matchedEntries) {
    if (m.matchType !== 'exact' && m.matchType !== 'acronym') continue;
    const expectedTarget = stripTrailingParenNote(m.entry.value);
    if (!expectedTarget || expectedTarget.length < 2) continue;
    if (expectedTarget.toLowerCase() === m.entry.key.trim().toLowerCase()) continue;

    const isAsciiTarget = ASCII_TERM_RE.test(expectedTarget);
    const found = isAsciiTarget
      ? combinedLower.includes(expectedTarget.toLowerCase())
      : combined.includes(expectedTarget);

    if (!found) {
      alerts.push({
        key: m.entry.key,
        expectedTarget,
        sourceHits: m.sourceHits,
        matchType: m.matchType
      });
    }
  }

  return alerts;
}

export function filterGlossaryDeltaByPosterior(
  deltaGlossaryText: string,
  currentGlossaryText: string,
  posteriorTextOrPrecomputed: string | PosteriorSearchInput,
  options?: FilterDeltaOptions
): FilterDeltaResult {
  if (!deltaGlossaryText) {
    return { filteredText: "", originalCount: 0, filteredCount: 0, keptEntries: [], coreCount: 0, chunkCount: 0 };
  }

  const deltaEntries = parseGlossaryEntries(deltaGlossaryText);
  const currentEntries = parseGlossaryEntries(currentGlossaryText);

  const originalCount = deltaEntries.length;
  if (originalCount === 0) {
    return { filteredText: "", originalCount: 0, filteredCount: 0, keptEntries: [], coreCount: 0, chunkCount: 0 };
  }

  const seenLowerKeys = new Set(currentEntries.map((e) => normalizeGlossaryKey(e.key)));
  const newCandidates: GlossaryEntry[] = [];
  for (const entry of deltaEntries) {
    const lowerKey = normalizeGlossaryKey(entry.key);
    if (!seenLowerKeys.has(lowerKey)) {
      seenLowerKeys.add(lowerKey);
      newCandidates.push(entry);
    }
  }

  let lowerTargets: string[];
  let rawTargets: string[] | undefined;
  let sourceText: string | undefined = options?.sourceText;
  let posteriorChunks: PosteriorChunkInput[] | undefined;
  let alpha = GLOSSARY_CACHE_ALPHA;

  if (typeof posteriorTextOrPrecomputed === 'string') {
    const normRaw = normalizeTextForGlossarySearch(posteriorTextOrPrecomputed).trim();
    rawTargets = normRaw ? [normRaw] : [];
    lowerTargets = normRaw ? [normRaw.toLowerCase()] : [];
  } else {
    posteriorChunks = posteriorTextOrPrecomputed.posteriorChunks;
    if (typeof posteriorTextOrPrecomputed.alpha === 'number' && Number.isFinite(posteriorTextOrPrecomputed.alpha)) {
      alpha = posteriorTextOrPrecomputed.alpha;
    }
    lowerTargets = posteriorTextOrPrecomputed.lowerTexts
      .map((t) => normalizeTextForGlossarySearch(t).trim().toLowerCase())
      .filter(Boolean);
    if (posteriorTextOrPrecomputed.rawTexts) {
      rawTargets = posteriorTextOrPrecomputed.rawTexts
        .map((t) => normalizeTextForGlossarySearch(t).trim())
        .filter(Boolean);
    }
    if (posteriorChunks && posteriorChunks.length > 0) {
      const normalizedChunks = posteriorChunks
        .map((pc) => normalizeTextForGlossarySearch(pc.text).trim())
        .filter(Boolean);
      const chunkLowerTexts = normalizedChunks.map((t) => t.toLowerCase());
      rawTargets = rawTargets && rawTargets.length > 0 ? [...rawTargets, ...normalizedChunks] : normalizedChunks;
      lowerTargets = lowerTargets.length > 0 ? [...lowerTargets, ...chunkLowerTexts] : chunkLowerTexts;
    }
    if (sourceText === undefined) {
      sourceText = posteriorTextOrPrecomputed.sourceText;
    }
  }

  if (lowerTargets.length === 0) {
    const fallbackEntries: GlossaryEntry[] = newCandidates.map((e) => ({ ...e, tier: 'core' as const }));
    return {
      filteredText: glossaryEntriesToOutputStr(fallbackEntries),
      originalCount,
      filteredCount: fallbackEntries.length,
      keptEntries: fallbackEntries,
      coreCount: fallbackEntries.length,
      chunkCount: 0
    };
  }

  const shouldVerifyCasing = sourceText !== undefined || options?.verifyCasing === true;
  const corpusRawTexts: string[] = shouldVerifyCasing
    ? [
        ...(sourceText ? [normalizeTextForGlossarySearch(sourceText).trim()] : []),
        ...(rawTargets || [])
      ].filter(Boolean)
    : [];

  const keptEntries: GlossaryEntry[] = [];
  const matchesAnyTarget = (term: string) =>
    lowerTargets.some((target) => hasTermInLowerText(term, target));

  for (const entry of newCandidates) {
    const { key, value: val } = entry;
    const normKey = normalizeTextForGlossarySearch(key).trim();
    const lowerKey = normKey.toLowerCase();

    const treatAsLowercaseCommon =
      isAllLowercaseAsciiTerm(normKey) ||
      (shouldVerifyCasing && isDemotedToLowercaseByCorpusCasing(normKey, corpusRawTexts));

    if (treatAsLowercaseCommon) {
      const forms = generatePhraseSearchForms(lowerKey);
      if (countTermOccurrencesInLowerTexts(forms, lowerTargets, 3) >= 3) {
        keptEntries.push({ key, value: val });
      }
      continue;
    }

    const words = normKey.split(/\s+/).filter(Boolean);

    if (matchesAnyTarget(lowerKey)) {
      keptEntries.push({ key, value: val });
      continue;
    }

    if (ASCII_TERM_RE.test(lowerKey)) {
      const variants = generatePhraseSearchForms(lowerKey).filter((v) => v !== lowerKey);
      if (variants.some((v) => matchesAnyTarget(v))) {
        keptEntries.push({ key, value: val });
        continue;
      }
    }

    if (words.length >= 2 && words.length <= 4) {
      const { baseWithoutSuffix, firstLastPhrase, components } =
        extractDistinctiveCapitalizedComponents(normKey);
      if (baseWithoutSuffix && matchesAnyTarget(baseWithoutSuffix)) {
        keptEntries.push({ key, value: val });
        continue;
      }
      if (firstLastPhrase && matchesAnyTarget(firstLastPhrase)) {
        keptEntries.push({ key, value: val });
        continue;
      }
      const matchedComponent = components.find((comp) =>
        rawTargets && rawTargets.length > 0
          ? hasCapitalizedComponentInRawTexts(comp, rawTargets)
          : generateEnglishSearchForms(comp.toLowerCase()).some((variant) => matchesAnyTarget(variant))
      );
      if (matchedComponent) {
        keptEntries.push({ key, value: val });
        continue;
      }
    }

    if (words.length >= 3) {
      const acronym = extractPhraseAcronym(normKey);
      if (acronym && hasAcronymInTargets(acronym, rawTargets, lowerTargets)) {
        keptEntries.push({ key, value: val });
        continue;
      }
    }
  }

  let coreCount = 0;
  let chunkCount = 0;
  const tieredEntries: GlossaryEntry[] = keptEntries.map((entry) => {
    if (!posteriorChunks || posteriorChunks.length === 0) {
      coreCount++;
      return { key: entry.key, value: entry.value, tier: 'core' as const };
    }
    const R = posteriorChunks.length;
    let k = 0;
    const hitChapters = new Set<number>();
    for (const pc of posteriorChunks) {
      if (matchGlossaryEntriesForChunk(pc.text, [entry]).length > 0) {
        k++;
        hitChapters.add(pc.chapterIndex);
      }
    }
    const isCore = hitChapters.size >= 2 && k > 1 + alpha * Math.max(0, R - 1);
    if (isCore) {
      coreCount++;
      return { key: entry.key, value: entry.value, tier: 'core' as const };
    }
    chunkCount++;
    return { key: entry.key, value: entry.value, tier: 'chunk' as const };
  });

  return {
    filteredText: glossaryEntriesToOutputStr(tieredEntries),
    originalCount,
    filteredCount: tieredEntries.length,
    keptEntries: tieredEntries,
    coreCount,
    chunkCount
  };
}

export interface GlossaryDriftFix {
  key: string;
  oldVal: string;
  newVal: string;
  count: number;
}

export interface ReconcileDriftResult {
  fixedText: string;
  fixes: GlossaryDriftFix[];
}

export function stripTrailingParenNote(val: string): string {
  return val.replace(/\s*[（(][^()（）]{1,12}[)）]\s*$/, '').trim();
}

export function reconcileGlossaryDrift(
  translatedText: string,
  deltaGlossaryText: string,
  currentGlossaryText: string,
  chunkFootnotes?: Record<string, string>
): ReconcileDriftResult {
  if (!currentGlossaryText) {
    return { fixedText: translatedText, fixes: [] };
  }

  const baseEntries = parseGlossaryEntries(currentGlossaryText);
  const baseLowerMap = new Map<string, string>();
  for (const { key: k, value: v } of baseEntries) {
    const norm = normalizeGlossaryKey(k);
    if (!baseLowerMap.has(norm)) {
      baseLowerMap.set(norm, v);
    }
  }

  let fixedText = translatedText;
  const fixes: GlossaryDriftFix[] = [];

  if (deltaGlossaryText) {
    const deltaEntries = parseGlossaryEntries(deltaGlossaryText);
    for (const { key, value: rawNewVal } of deltaEntries) {
      const rawOldVal = baseLowerMap.get(normalizeGlossaryKey(key));
      if (!rawOldVal) continue;

      const oldVal = stripTrailingParenNote(rawOldVal);
      const newVal = stripTrailingParenNote(rawNewVal);
      if (!oldVal || !newVal || oldVal === newVal) continue;

      if (newVal.length < 2) continue;

      let count = 0;
      const bodyRes = safeReplaceKeyword(fixedText, newVal, oldVal);
      if (bodyRes.count > 0) {
        fixedText = bodyRes.replacedText;
        count += bodyRes.count;
      }

      if (chunkFootnotes) {
        for (const fnId of Object.keys(chunkFootnotes)) {
          const fnVal = chunkFootnotes[fnId];
          if (fnVal) {
            const fnRes = safeReplaceKeyword(fnVal, newVal, oldVal);
            if (fnRes.count > 0) {
              chunkFootnotes[fnId] = fnRes.replacedText;
              count += fnRes.count;
            }
          }
        }
      }

      if (count > 0) {
        fixes.push({ key, oldVal, newVal, count });
      }
    }
  }

  for (const { key: rawKey, value: rawEstablishedVal } of baseEntries) {
    const key = rawKey.trim();
    const establishedVal = stripTrailingParenNote(rawEstablishedVal);
    if (!key || !establishedVal) continue;
    if (key.length < 3) continue;
    if (!/^[A-Za-z][A-Za-z0-9\s\-'.]*$/.test(key)) continue;

    const lowerKey = key.toLowerCase();
    const lowerEst = establishedVal.toLowerCase();
    if (lowerKey === lowerEst || lowerEst.includes(lowerKey)) continue;

    let count = 0;
    const bodyRes = safeReplaceKeyword(fixedText, key, establishedVal, { caseInsensitive: true });
    if (bodyRes.count > 0) {
      fixedText = bodyRes.replacedText;
      count += bodyRes.count;
    }

    if (chunkFootnotes) {
      for (const fnId of Object.keys(chunkFootnotes)) {
        const fnVal = chunkFootnotes[fnId];
        if (fnVal) {
          const fnRes = safeReplaceKeyword(fnVal, key, establishedVal, { caseInsensitive: true });
          if (fnRes.count > 0) {
            chunkFootnotes[fnId] = fnRes.replacedText;
            count += fnRes.count;
          }
        }
      }
    }

    if (count > 0) {
      fixes.push({ key, oldVal: establishedVal, newVal: key, count });
    }
  }

  return { fixedText, fixes };
}

export interface TermChange {
  sourceKey: string;
  oldTarget: string;
  newTarget: string;
}

export function safeReplaceKeyword(
  content: string,
  oldWord: string,
  newWord: string,
  options?: { caseInsensitive?: boolean }
): { replacedText: string; count: number } {
  if (!content || !oldWord || !oldWord.trim() || oldWord === newWord) {
    return { replacedText: content, count: 0 };
  }
  const protectedPattern =
    /(```[\s\S]*?```|`[^`\n]+`|!\[[^\]]*\]\([^)]+\)|\]\([^)\s]+\)|(?<=[\u4e00-\u9fff])(?:<\/(?:b|strong|i|em|span|u|mark)>|\s)*[（(][A-Za-z0-9][A-Za-z0-9\s\-'.]{0,40}[)）]|<[^>]+>|\{\{TRANSLITFNSLOT:[A-Za-z0-9_-]+\}\}|__FN_REF_[A-Za-z0-9_-]+__|\[\^[^\]]+\]|(?:\[|【)\s*FN_DEF[:：][\s\S]*?(?:(?:\[|【)\s*[\/／]\s*FN_DEF\s*(?:\]|】)|$))/g;

  const trimmedOld = oldWord.trim();
  const isAsciiPhrase =
    /^[A-Za-z0-9]$/.test(trimmedOld) ||
    /^[A-Za-z0-9][A-Za-z0-9\s\-'.]*[A-Za-z0-9]$/.test(trimmedOld);
  const flags = options?.caseInsensitive ? 'gi' : 'g';
  const createRegex = () =>
    isAsciiPhrase
      ? new RegExp(`(?<![A-Za-z0-9])${escapeRegExp(trimmedOld)}(?![A-Za-z0-9])`, flags)
      : new RegExp(escapeRegExp(oldWord), flags);

  let count = 0;
  const parts: string[] = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = protectedPattern.exec(content)) !== null) {
    const prose = content.substring(lastIndex, match.index);
    if (prose) {
      const regex = createRegex();
      const replacedProse = prose.replace(regex, () => {
        count++;
        return newWord;
      });
      parts.push(replacedProse);
    }
    parts.push(match[0]);
    lastIndex = match.index + match[0].length;
  }

  const trailingProse = content.substring(lastIndex);
  if (trailingProse) {
    const regex = createRegex();
    const replacedTrailing = trailingProse.replace(regex, () => {
      count++;
      return newWord;
    });
    parts.push(replacedTrailing);
  }

  return { replacedText: parts.join(''), count };
}

export function detectGlossaryChanges(
  oldMap: Record<string, string>,
  newMap: Record<string, string>
): TermChange[] {
  const changes: TermChange[] = [];
  for (const [key, newVal] of Object.entries(newMap)) {
    const oldVal = oldMap[key];
    const parsedNew = stripTrailingParenNote(parseGlossaryValue(newVal));
    if (!parsedNew) continue;

    if (oldVal !== undefined) {
      const parsedOld = stripTrailingParenNote(parseGlossaryValue(oldVal));
      if (parsedOld && parsedOld !== parsedNew) {
        changes.push({ sourceKey: key, oldTarget: parsedOld, newTarget: parsedNew });
      }
    } else {
      const trimmedKey = key.trim();
      if (
        trimmedKey &&
        trimmedKey !== parsedNew &&
        !trimmedKey.startsWith('新词条_') &&
        !trimmedKey.startsWith('new_term_')
      ) {
        changes.push({ sourceKey: trimmedKey, oldTarget: trimmedKey, newTarget: parsedNew });
      }
    }
  }
  return changes;
}

export function filterSafeCascadeChanges(changes: TermChange[]): TermChange[] {
  return changes.filter(c => {
    const oldT = c.oldTarget.trim();
    const newT = c.newTarget.trim();
    if (!oldT || !newT) return false;
    const lowerOld = oldT.toLowerCase();
    const lowerNew = newT.toLowerCase();
    if (lowerOld === lowerNew) return false;
    if (lowerNew.includes(lowerOld)) return false;
    if (/^[A-Za-z0-9\s\-'.]+$/.test(oldT) && oldT.length < 3) return false;
    return oldT.length >= 2;
  });
}

export function mergeChunkGlossaries(chunkGlossaries?: (string | undefined | null)[]): string {
  if (!chunkGlossaries || chunkGlossaries.length === 0) return '';

  const merged: GlossaryEntry[] = [];
  const seenLower = new Set<string>();

  for (const chunkStr of chunkGlossaries) {
    if (!chunkStr || !chunkStr.trim()) continue;
    const parsed = parseGlossaryEntries(chunkStr);
    for (const { key, value: val } of parsed) {
      const lowerKey = normalizeGlossaryKey(key);
      if (!seenLower.has(lowerKey)) {
        seenLower.add(lowerKey);
        merged.push({ key, value: val });
      }
    }
  }

  return glossaryEntriesToOutputStr(merged);
}
