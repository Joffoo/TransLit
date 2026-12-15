import { FootnoteNode } from '../types';
import { parseHtmlDocument } from '../utils/domAdapter';
import { decodeBlocksFromWire } from '../utils/blockProtocol';
import {
  BLOCK_LEVEL_TAGS,
  NON_TRANSLATABLE_SUBTREE_TAGS,
  buildBlockDescendantIndex
} from '../utils/htmlStructure';
import { DomMutationEngine } from './domMutationEngine';

export const FOOTNOTE_SLOT_PROMPT_CONSTRAINT =
  '请严格保留形如 __FN_REF_{id}__ 的占位符，严禁翻译、增删或篡改其拼写与大小写。';

const MAIN_CONTENT_BLOCK_RE =
  /(?:\[|【)\s*MAIN_CONTENT\s*(?:\]|】)([\s\S]*?)(?:\[|【)\s*[\/／]\s*MAIN_CONTENT\s*(?:\]|】)/i;
const MAIN_CONTENT_TAG_RE = /(?:\[|【)\s*[\/／]?\s*MAIN_CONTENT\s*(?:\]|】)/gi;
const FOOTNOTES_TO_TRANSLATE_BLOCK_RE =
  /(?:\[|【)\s*FOOTNOTES_TO_TRANSLATE\s*(?:\]|】)[\s\S]*?(?:(?:\[|【)\s*[\/／]\s*FOOTNOTES_TO_TRANSLATE\s*(?:\]|】)|$)/gi;
const FOOTNOTES_REFERENCE_ONLY_BLOCK_RE =
  /(?:\[|【)\s*FOOTNOTES_REFERENCE_ONLY\s*(?:\]|】)[\s\S]*?(?:(?:\[|【)\s*[\/／]\s*FOOTNOTES_REFERENCE_ONLY\s*(?:\]|】)|$)/gi;
const FN_REF_CTX_BLOCK_RE =
  /(?:\[|【)\s*FN_REF_CTX[:：][^\]】]+?(?:\]|】)[\s\S]*?(?:(?:\[|【)\s*[\/／]\s*FN_REF_CTX\s*(?:\]|】)|$)/gi;
const FN_DEF_BLOCK_RE =
  /(?:\[|【)\s*FN_DEF[:：]\s*([^\]】]+?)\s*(?:\]|】)([\s\S]*?)(?:(?:\[|【)\s*[\/／]\s*FN_DEF\s*(?:\]|】)|(?=(?:\[|【)\s*FN_DEF[:：])|$)/gi;
const FN_DEF_SALVAGE_RE =
  /(?:\[|【)\s*FN_DEF[:：]\s*([^\]】]+?)\s*(?:\]|】)([\s\S]*?)(?:(?:\[|【)\s*[\/／]\s*FN_DEF\s*(?:\]|】)|(?=(?:\[|【)\s*FN_DEF[:：])|(?:<\/translation(?:_draft)?>)|$)/gi;
const MD_FN_DEF_BLOCK_RE =
  /(?:^|\n)(?:\[|【|〔)\s*\^\s*(?:fn-)?([^\]】〕]+?)\s*(?:\]|】|〕)[:：][ \t]*([\s\S]*?)(?=(?:\n(?:\[|【|〔)\s*\^\s*(?:fn-)?)|(?:\n\n(?!\s{2,}))|$)/g;
const MD_FN_DEF_SALVAGE_RE =
  /(?:^|\n)((?:\[|【|〔)\s*\^\s*(?:fn-)?([^\]】〕]+?)\s*(?:\]|】|〕)[:：][ \t]*([\s\S]*?)(?=(?:\n(?:\[|【|〔)\s*\^\s*(?:fn-)?)|(?:\n\n(?!\s{2,}))|(?:<\/translation(?:_draft)?>)|$))/g;
const OPAQUE_SLOT_CAPTURE_RE = /__FN_REF_([A-Za-z0-9_-]+?)__/g;
const SLOT_STRIP_RE = /(?:__FN_REF_[A-Za-z0-9_-]+?__|\{\{TRANSLITFNSLOT:[A-Za-z0-9_-]+\}\})/g;

export interface TranslatedFootnote {
  footnoteId: string;
  canonicalKey?: string;
  originalText: string;
  translatedText: string;
  translatedParagraphs: string[];
  wasOversizedShunted?: boolean;
}

export interface ChapterBlock {
  index: number;
  tagName: string;
  slottedMarkdown: string;
  footnoteIds: string[];
  estimatedTokens: number;
}

export interface ContextAwareChunk {
  chunkIndex: number;
  slottedBodyMarkdown: string;
  referencedFootnoteIds: string[];
  pendingFootnotes: FootnoteNode[];
  referenceOnlyFootnotes: TranslatedFootnote[];
  oversizedFootnotes: FootnoteNode[];
  estimatedTokens: number;
}

export interface SlotValidationResult {
  isValidBeforeRepair: boolean;
  isValidAfterRepair: boolean;
  repairedText: string;
  missingIds: string[];
  repairedIds: string[];
}

export interface FootnotePoolOptions {
  maxChunkChars?: number;
  oversizedFootnoteThresholdChars?: number;
}

export function createFootnoteSlot(id: string): string {
  const cleanId = id.replace(/^fn-/, '').replace(/^[_＿]+|[_＿]+$/g, '');
  return `__FN_REF_${cleanId}__`;
}

export function extractFootnoteSlots(text: string): string[] {
  const matches = [...text.matchAll(/__FN_REF_([A-Za-z0-9_-]+?)__/g)];
  return matches.map((m) => m[1]);
}

export interface FootnoteSlotMatchOptions {
  includeOpaqueSlots?: boolean;
  includeMarkdownSafeSlots?: boolean;
  includeMarkdownRefs?: boolean;
}

export interface InlineFootnoteProtocolOptions {
  existingFootnotes?: Record<string, string>;
  knownFootnoteIds?: string[];
  stripMarkdownDefinitions?: boolean;
}

export interface InlineFootnoteProtocolResult {
  cleanedText: string;
  footnotes: Record<string, string>;
}

export function getFootnoteSlotTokenPattern(): string {
  return '__FN_REF_[A-Za-z0-9_-]+?__|\\{\\{TRANSLITFNSLOT:[A-Za-z0-9_-]+\\}\\}|\\[\\^(?:fn-)?[A-Za-z0-9_-]+\\]';
}

export function getFootnoteProtectedSegmentPattern(): string {
  return '\\{\\{TRANSLITFNSLOT:[A-Za-z0-9_-]+\\}\\}|__FN_REF_[A-Za-z0-9_-]+?__|\\[\\^[^\\]]+\\]|(?:\\[|【)\\s*FN_DEF[:：][\\s\\S]*?(?:(?:\\[|【)\\s*[\\/／]\\s*FN_DEF\\s*(?:\\]|】)|$)';
}

export function buildCompactFootnotePromptClause(hasReferenceOnlyFootnotes: boolean): string {
  const refNoteGuard = hasReferenceOnlyFootnotes
    ? ' Do NOT repeat [FOOTNOTES_REFERENCE_ONLY] entries.'
    : '';
  return `preserve any __FN_REF_{id}__ / [FN_DEF:{id}] tags.${refNoteGuard}`;
}

export function hasFootnoteSlotTokens(
  text: string,
  options?: FootnoteSlotMatchOptions
): boolean {
  if (!text) return false;
  const includeOpaque = options?.includeOpaqueSlots !== false;
  const includeMarkdownSafe = options?.includeMarkdownSafeSlots !== false;
  const includeMarkdownRefs = options?.includeMarkdownRefs !== false;
  return (
    (includeOpaque && text.includes('__FN_REF_')) ||
    (includeMarkdownSafe && text.includes('TRANSLITFNSLOT:')) ||
    (includeMarkdownRefs && text.includes('[^'))
  );
}

function buildSlotCaptureRegex(options?: FootnoteSlotMatchOptions): RegExp | null {
  const includeOpaque = options?.includeOpaqueSlots !== false;
  const includeMarkdownSafe = options?.includeMarkdownSafeSlots !== false;
  const includeMarkdownRefs = options?.includeMarkdownRefs !== false;
  const branches: string[] = [];
  if (includeMarkdownSafe) {
    branches.push('\\{\\{TRANSLITFNSLOT:([A-Za-z0-9_-]+)\\}\\}');
  }
  if (includeOpaque) {
    branches.push('__FN_REF_([A-Za-z0-9_-]+?)__');
  }
  if (includeMarkdownRefs) {
    branches.push('\\[\\^(?:fn-)?([A-Za-z0-9_-]+)\\]');
  }
  if (branches.length === 0) return null;
  return new RegExp(`(?:${branches.join('|')})`, 'g');
}

export function encodeFootnoteSlotsForMarkdown(text: string): string {
  if (!text || !text.includes('__FN_REF_')) return text;
  return text.replace(OPAQUE_SLOT_CAPTURE_RE, (_, id) => `{{TRANSLITFNSLOT:${id}}}`);
}

export function stripFootnoteSlotTokens(text: string, replacement: string = ''): string {
  if (!text || (!text.includes('__FN_REF_') && !text.includes('TRANSLITFNSLOT:'))) {
    return text;
  }
  return text.replace(SLOT_STRIP_RE, replacement);
}

export function replaceFootnoteSlotTokens(
  text: string,
  replacer: (cleanId: string, fullMatch: string) => string,
  options?: FootnoteSlotMatchOptions
): string {
  if (!hasFootnoteSlotTokens(text, options)) return text;
  const regex = buildSlotCaptureRegex(options);
  if (!regex) return text;
  return text.replace(regex, (fullMatch, ...args) => {
    const captureGroups = args.slice(0, -2);
    const rawId =
      captureGroups.find((g): g is string => typeof g === 'string' && g.length > 0) || '';
    const cleanId = rawId.trim().replace(/^fn-/, '');
    return replacer(cleanId, fullMatch);
  });
}

export function extractAllFootnoteSlotIds(
  text: string,
  options?: FootnoteSlotMatchOptions
): string[] {
  if (!hasFootnoteSlotTokens(text, options)) return [];
  const regex = buildSlotCaptureRegex(options);
  if (!regex) return [];
  const slots: string[] = [];
  let match: RegExpExecArray | null;
  while ((match = regex.exec(text)) !== null) {
    const rawId = match.slice(1).find((g): g is string => typeof g === 'string' && g.length > 0);
    if (rawId) {
      slots.push(rawId.trim().replace(/^fn-/, ''));
    }
  }
  return slots.length > 1 ? Array.from(new Set(slots)) : slots;
}

export function stripFootnoteWireEnvelopes(text: string): string {
  if (!text) return text;
  return text
    .replace(FOOTNOTES_TO_TRANSLATE_BLOCK_RE, '')
    .replace(FOOTNOTES_REFERENCE_ONLY_BLOCK_RE, '')
    .replace(FN_DEF_BLOCK_RE, '')
    .replace(FN_REF_CTX_BLOCK_RE, '')
    .replace(MAIN_CONTENT_TAG_RE, '');
}

export function extractAndStripInlineFootnoteProtocol(
  text: string,
  options?: InlineFootnoteProtocolOptions
): InlineFootnoteProtocolResult {
  const footnotes: Record<string, string> = { ...(options?.existingFootnotes || {}) };
  let cleanedText = text || '';
  if (!cleanedText) {
    return { cleanedText, footnotes };
  }

  cleanedText = cleanedText.replace(FN_DEF_BLOCK_RE, (_, rawId, body) => {
    const cleanId = String(rawId).trim().replace(/^fn-/, '');
    footnotes[cleanId] = String(body).trim();
    return '';
  });

  cleanedText = cleanedText
    .replace(FOOTNOTES_TO_TRANSLATE_BLOCK_RE, '')
    .replace(FOOTNOTES_REFERENCE_ONLY_BLOCK_RE, '')
    .replace(FN_REF_CTX_BLOCK_RE, '')
    .replace(MAIN_CONTENT_TAG_RE, '');

  if (options?.stripMarkdownDefinitions !== false) {
    cleanedText = cleanedText.replace(MD_FN_DEF_BLOCK_RE, (_, rawId, defText) => {
      const cleanId = String(rawId).trim().replace(/^fn-/, '');
      if (!footnotes[cleanId]) {
        footnotes[cleanId] = String(defText).trim();
      }
      return '';
    });
  }

  const knownIds = options?.knownFootnoteIds;
  if (knownIds && knownIds.length > 0 && cleanedText) {
    const strippedLeaks = stripLeakedFootnoteDefinitions(cleanedText, knownIds);
    if (strippedLeaks.cleanedText !== cleanedText) {
      cleanedText = strippedLeaks.cleanedText;
      for (const [fnId, fnText] of Object.entries(strippedLeaks.extractedDefs)) {
        if (!footnotes[fnId] && fnText) {
          footnotes[fnId] = fnText;
        }
      }
    }
  }

  return { cleanedText, footnotes };
}

export function salvageFootnoteDefinitionsIntoTranslation(
  rawResponse: string,
  extractedTranslation: string
): string {
  if (!rawResponse) return extractedTranslation;

  const salvagedMap = new Map<string, string>();
  const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

  const fnDefRegex = new RegExp(FN_DEF_SALVAGE_RE.source, FN_DEF_SALVAGE_RE.flags);
  let fnMatch: RegExpExecArray | null;
  while ((fnMatch = fnDefRegex.exec(rawResponse)) !== null) {
    const fnId = fnMatch[1].trim();
    const fnBody = fnMatch[2].trim();
    const escapedId = escapeRegex(fnId);
    const alreadyInTranslation = new RegExp(
      `(?:\\[|【)\\s*FN_DEF[:：]\\s*${escapedId}\\s*(?:\\]|】)`,
      'i'
    ).test(extractedTranslation);
    if (!alreadyInTranslation && fnBody) {
      salvagedMap.set(fnId.toLowerCase(), `[FN_DEF:${fnId}]\n${fnBody}\n[/FN_DEF]`);
    }
  }

  const mdDefRegex = new RegExp(MD_FN_DEF_SALVAGE_RE.source, MD_FN_DEF_SALVAGE_RE.flags);
  let mdMatch: RegExpExecArray | null;
  while ((mdMatch = mdDefRegex.exec(rawResponse)) !== null) {
    const fullMdBlock = mdMatch[1].trim();
    const mdId = mdMatch[2].trim();
    const escapedId = escapeRegex(mdId);
    const alreadyInTranslation =
      new RegExp(
        `(?:^|\\n)(?:\\[|【|〔)\\s*\\^\\s*(?:fn-)?${escapedId}\\s*(?:\\]|】|〕)[:：]`,
        'i'
      ).test(extractedTranslation) ||
      new RegExp(`(?:\\[|【)\\s*FN_DEF[:：]\\s*${escapedId}\\s*(?:\\]|】)`, 'i').test(
        extractedTranslation
      );
    if (!alreadyInTranslation && fullMdBlock) {
      salvagedMap.set(mdId.toLowerCase(), fullMdBlock);
    }
  }

  if (salvagedMap.size > 0) {
    return `${extractedTranslation}\n\n${Array.from(salvagedMap.values()).join('\n\n')}`;
  }
  return extractedTranslation;
}

export function isPureUrlOrCode(text: string): boolean {
  if (!text) return false;
  const trimmed = text.trim();
  if (/^<(?:https?:\/\/|mailto:)[^\s>]+>$/i.test(trimmed)) {
    return true;
  }
  if (/^(?:https?:\/\/|www\.)[^\s<>"'{}|\\^`]+$/i.test(trimmed)) {
    return true;
  }
  if (/^\[[^\]]+\]\((?:https?:\/\/|www\.)[^\s)]+\)$/i.test(trimmed)) {
    return true;
  }
  if (/^```[\s\S]*```$/.test(trimmed) || /^`[^`]+`$/.test(trimmed)) {
    return true;
  }
  if (/^(?:(?:https?:\/\/|www\.|doi:)\S+\s*)+$/i.test(trimmed) || /^10\.\d{4,9}\/[-._;()/:A-Za-z0-9]+$/i.test(trimmed)) {
    return true;
  }
  return false;
}

export interface LeakedFootnoteStripResult {
  cleanedText: string;
  extractedDefs: Record<string, string>;
}

export function stripLeakedFootnoteDefinitions(
  text: string,
  knownIds: string[]
): LeakedFootnoteStripResult {
  const extractedDefs: Record<string, string> = {};
  if (!text || !knownIds || knownIds.length === 0) {
    return { cleanedText: text, extractedDefs };
  }

  const normalizedIds = Array.from(
    new Set(
      knownIds
        .map((id) => String(id || '').trim().replace(/^fn-/, ''))
        .filter(Boolean)
    )
  );
  if (normalizedIds.length === 0) {
    return { cleanedText: text, extractedDefs };
  }

  const naturalSuffixCount = new Map<string, number>();
  for (const cleanId of normalizedIds) {
    const suffix = cleanId.includes('-') ? cleanId.split('-').pop()! : cleanId;
    naturalSuffixCount.set(suffix, (naturalSuffixCount.get(suffix) || 0) + 1);
  }

  const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const buildIdTokenPattern = (cleanId: string): { markerPattern: string; flexId: string } => {
    const isNamespaced = /^\d+-\d+$/.test(cleanId);
    const flexId = isNamespaced
      ? cleanId
          .split('-')
          .map((part) => escapeRegex(part))
          .join('\\s*[-–—]\\s*')
      : escapeRegex(cleanId);

    const optOpenTags = '(?:<(?:sup|sub|span|b|strong|i|em)\\b[^>]*>\\s*)*';
    const optCloseTags = '(?:\\s*<\\/(?:sup|sub|span|b|strong|i|em)>)*';
    const explicitPrefix = '(?:注|注释|脚注|Footnote|Note)';

    const suffix = cleanId.includes('-') ? cleanId.split('-').pop()! : cleanId;
    const hasUniqueNaturalSuffix = isNamespaced && /^\d+$/.test(suffix) && naturalSuffixCount.get(suffix) === 1;
    const escapedSuffix = escapeRegex(suffix);
    const naturalKeywordAlt = hasUniqueNaturalSuffix
      ? `|${explicitPrefix}\\s*[:：#]?\\s*${escapedSuffix}(?!\\d)(?=\\s*[:：.．、])|〔\\s*${escapedSuffix}(?!\\d)\\s*〕`
      : '';

    const markerPattern = isNamespaced
      ? `${optOpenTags}(?:[\\(\\[\\uFF08【〔]\\s*(?:${explicitPrefix}\\s*)?${flexId}(?!\\d)\\s*[\\)\\]\\uFF09】〕]|${explicitPrefix}\\s*[:：#]?\\s*${flexId}(?!\\d)${naturalKeywordAlt})${optCloseTags}`
      : `${optOpenTags}(?:[\\(\\[\\uFF08【〔]?\\s*${explicitPrefix}\\s*[:：#]?\\s*${flexId}(?!\\d)\\s*[\\)\\]\\uFF09】〕]?|〔\\s*${flexId}(?!\\d)\\s*〕)${optCloseTags}`;

    return { markerPattern, flexId };
  };

  const allMarkerLookaheads = normalizedIds
    .map((id) => buildIdTokenPattern(id).markerPattern)
    .join('|');

  let cleaned = text
    .split('\n')
    .map((line) =>
      /^[ \t]*〔\s*\d+(?:\s*[-–—]\s*\d+)?\s*〕/.test(line)
        ? line.replace(/(?<=[^\n])[ \t]*(?=〔\s*\d+(?:\s*[-–—]\s*\d+)?\s*〕)/g, '\n')
        : line
    )
    .join('\n');

  for (const cleanId of normalizedIds) {
    const { markerPattern } = buildIdTokenPattern(cleanId);
    const blockRegex = new RegExp(
      `(?:^|\\n)[ \\t]*(?!#{1,6}\\s)${markerPattern}\\s*(?:[:：.．、])?[ \\t]*([\\s\\S]*?)(?=(?:\\n[ \\t]*\\n)|(?:\\n[ \\t]*(?:${allMarkerLookaheads}))|$)`,
      'gi'
    );

    cleaned = cleaned.replace(blockRegex, (_full, bodyRaw) => {
      const cleanedBody = String(bodyRaw || '')
        .replace(/(?:__FN_REF_[A-Za-z0-9_-]+__|\[\^(?:fn-)?[A-Za-z0-9_-]+\])+\s*$/g, '')
        .trim();
      if (cleanedBody && !extractedDefs[cleanId]) {
        extractedDefs[cleanId] = cleanedBody;
      }
      return '';
    });
  }

  cleaned = cleaned.replace(/\n{3,}/g, '\n\n').trim();
  return { cleanedText: cleaned, extractedDefs };
}

export function validateAndRepairSlots(
  originalText: string,
  translatedText: string
): SlotValidationResult {
  const expectedIds = extractFootnoteSlots(originalText);
  if (expectedIds.length === 0) {
    return {
      isValidBeforeRepair: true,
      isValidAfterRepair: true,
      repairedText: translatedText,
      missingIds: [],
      repairedIds: []
    };
  }

  const initialPresent = extractFootnoteSlots(translatedText);
  const isInitiallyValid = hasMatchingSlotCounts(expectedIds, initialPresent);

  let repaired = translatedText.replace(
    /[_＿]{1,2}\s*fn\s*[_＿]\s*ref\s*[_＿]\s*((?:[A-Za-z0-9-]|_(?=[A-Za-z0-9-]))+)\s*[_＿]{1,2}/gi,
    (_, rawId) => `__FN_REF_${String(rawId).trim().replace(/^[_＿]+|[_＿]+$/g, '')}__`
  );

  const presentSlots = extractFootnoteSlots(repaired);
  const remainingNeeded = [...expectedIds];
  for (const slot of presentSlots) {
    const idx = remainingNeeded.indexOf(slot);
    if (idx !== -1) {
      remainingNeeded.splice(idx, 1);
    }
  }

  if (remainingNeeded.length > 0) {
    repaired = repaired.replace(
      /__FN_REF_([A-Za-z0-9_-]+?)__/g,
      (fullMatch, rawId) => {
        const candidate = String(rawId).trim();
        if (expectedIds.includes(candidate)) {
          return fullMatch;
        }
        let matchIdx = remainingNeeded.findIndex((id) => {
          const naturalNum = id.split('-').pop();
          return naturalNum === candidate;
        });
        if (matchIdx === -1 && remainingNeeded.length > 0) {
          matchIdx = 0;
        }
        if (matchIdx !== -1) {
          const matchedId = remainingNeeded.splice(matchIdx, 1)[0];
          return `__FN_REF_${matchedId}__`;
        }
        return fullMatch;
      }
    );
  }

  repaired = repaired.replace(
    /(?:\[|【|〔)\s*\^\s*(?:fn-)?([A-Za-z0-9_-]+)\s*(?:\]|】|〕)(?!\s*[:：])/g,
    (_, rawId) => {
      const candidate = String(rawId).trim();
      let matchIdx = remainingNeeded.indexOf(candidate);

      if (matchIdx === -1) {
        matchIdx = remainingNeeded.findIndex((id) => {
          const naturalNum = id.split('-').pop();
          return naturalNum === candidate || id === candidate;
        });
      }

      if (matchIdx === -1 && remainingNeeded.length > 0) {
        matchIdx = 0;
      }

      if (matchIdx !== -1) {
        const matchedId = remainingNeeded.splice(matchIdx, 1)[0];
        return `__FN_REF_${matchedId}__`;
      }

      return `[^${rawId}]`;
    }
  );

  const consumeMatchingSlotId = (rawId: string): string | null => {
    const candidate = String(rawId).trim();
    let matchIdx = remainingNeeded.indexOf(candidate);
    if (matchIdx === -1) {
      matchIdx = remainingNeeded.findIndex((id) => {
        const naturalNum = id.split('-').pop();
        return naturalNum === candidate || id === candidate;
      });
    }
    if (matchIdx !== -1) {
      return remainingNeeded.splice(matchIdx, 1)[0];
    }
    return null;
  };

  if (remainingNeeded.length > 0) {
    repaired = repaired.replace(
      /(?:\(|（|\[|【|〔)\s*(?:脚注|注释|注|Footnote|Note)\s*[:：#]?\s*([A-Za-z0-9_-]+)\s*(?:\)|）|\]|】|〕)(?!\s*[:：])/gi,
      (fullMatch, rawId) => {
        const matchedId = consumeMatchingSlotId(rawId);
        return matchedId ? `__FN_REF_${matchedId}__` : fullMatch;
      }
    );
  }

  if (remainingNeeded.length > 0) {
    repaired = repaired.replace(
      /〔\s*([A-Za-z0-9_-]+)\s*〕(?!\s*[:：])/g,
      (fullMatch, rawId) => {
        const matchedId = consumeMatchingSlotId(rawId);
        return matchedId ? `__FN_REF_${matchedId}__` : fullMatch;
      }
    );
  }

  const afterNormalizeIds = extractFootnoteSlots(repaired);
  const missingIds: string[] = [];
  const repairedIds: string[] = [];

  const expectedCounts = countOccurrences(expectedIds);
  const currentCounts = countOccurrences(afterNormalizeIds);

  for (const [id, expCount] of expectedCounts.entries()) {
    const curCount = currentCounts.get(id) || 0;
    if (curCount < expCount) {
      for (let k = 0; k < expCount - curCount; k++) {
        missingIds.push(id);
      }
    }
  }

  if (missingIds.length > 0) {
    const origParas = originalText
      .split(/\r?\n\s*\r?\n/)
      .map((p) => p.trim())
      .filter(Boolean);
    const tgtParas = repaired
      .split(/\r?\n\s*\r?\n/)
      .map((p) => p.trim())
      .filter(Boolean);

    const appendSlotBeforeEndPunct = (para: string, slotToken: string): string => {
      const trimmed = para.trimEnd();
      if (/[。！？.!?”"’']$/.test(trimmed)) {
        return `${trimmed.slice(0, -1)}${slotToken}${trimmed.slice(-1)}`;
      }
      return `${trimmed}${slotToken}`;
    };

    if (origParas.length > 1 && tgtParas.length > 1) {
      const origOccurById = new Map<string, number[]>();
      origParas.forEach((p, pIdx) => {
        for (const id of extractFootnoteSlots(p)) {
          if (!origOccurById.has(id)) origOccurById.set(id, []);
          origOccurById.get(id)!.push(pIdx);
        }
      });

      tgtParas.forEach((p, tIdx) => {
        const approxOrigIdx =
          (tIdx / Math.max(1, tgtParas.length - 1)) * (origParas.length - 1);
        for (const id of extractFootnoteSlots(p)) {
          const list = origOccurById.get(id);
          if (list && list.length > 0) {
            let bestPos = 0;
            let bestDist = Infinity;
            for (let k = 0; k < list.length; k++) {
              const dist = Math.abs(list[k] - approxOrigIdx);
              if (dist < bestDist) {
                bestDist = dist;
                bestPos = k;
              }
            }
            list.splice(bestPos, 1);
          }
        }
      });

      const remainingIdxById = new Map<string, number[]>();
      for (const [id, list] of origOccurById.entries()) {
        remainingIdxById.set(id, [...list]);
      }

      for (const missingId of missingIds) {
        const slotToken = createFootnoteSlot(missingId);
        const queue = remainingIdxById.get(missingId);
        const origParaIdx =
          queue && queue.length > 0 ? queue.shift()! : origParas.length - 1;

        let tgtIdx =
          origParas.length === tgtParas.length
            ? origParaIdx
            : Math.min(
                tgtParas.length - 1,
                Math.max(
                  0,
                  Math.round(
                    (origParaIdx / Math.max(1, origParas.length - 1)) *
                      (tgtParas.length - 1)
                  )
                )
              );

        const origIsHeading = /^#{1,6}\s/.test(origParas[origParaIdx] || '');
        if (!origIsHeading && /^#{1,6}\s/.test(tgtParas[tgtIdx] || '')) {
          if (tgtIdx + 1 < tgtParas.length && !/^#{1,6}\s/.test(tgtParas[tgtIdx + 1])) {
            tgtIdx += 1;
          } else if (tgtIdx - 1 >= 0 && !/^#{1,6}\s/.test(tgtParas[tgtIdx - 1])) {
            tgtIdx -= 1;
          }
        }

        tgtParas[tgtIdx] = appendSlotBeforeEndPunct(tgtParas[tgtIdx], slotToken);
        repairedIds.push(missingId);
      }

      repaired = tgtParas.join('\n\n');
    } else {
      for (const missingId of missingIds) {
        const slotToken = createFootnoteSlot(missingId);
        repaired = appendSlotBeforeEndPunct(repaired, slotToken);
        repairedIds.push(missingId);
      }
    }
  }

  const finalIds = extractFootnoteSlots(repaired);
  const isValidAfterRepair = hasMatchingSlotCounts(expectedIds, finalIds);

  return {
    isValidBeforeRepair: isInitiallyValid,
    isValidAfterRepair,
    repairedText: repaired,
    missingIds,
    repairedIds
  };
}

function countOccurrences(items: string[]): Map<string, number> {
  const map = new Map<string, number>();
  for (const item of items) {
    map.set(item, (map.get(item) || 0) + 1);
  }
  return map;
}

function hasMatchingSlotCounts(expected: string[], actual: string[]): boolean {
  const expMap = countOccurrences(expected);
  const actMap = countOccurrences(actual);
  for (const [id, count] of expMap.entries()) {
    if ((actMap.get(id) || 0) < count) return false;
  }
  return true;
}

export class FootnotePool {
  private poolById = new Map<string, TranslatedFootnote>();
  private poolByCanonicalKey = new Map<string, TranslatedFootnote>();
  private maxChunkChars: number;
  private oversizedThresholdChars: number;
  private domMutationEngine = new DomMutationEngine();

  constructor(options: FootnotePoolOptions = {}) {
    this.maxChunkChars = options.maxChunkChars || 2600;
    this.oversizedThresholdChars = options.oversizedFootnoteThresholdChars || 1200;
  }

  private serializeElementWithFootnoteSlots(el: Element): string {
    const clone = el.cloneNode(true) as Element;
    const links = Array.from(clone.querySelectorAll('a'));
    const doc = clone.ownerDocument;
    for (const a of links) {
      const epubType = a.getAttribute('epub:type') || '';
      const cls = a.getAttribute('class') || '';
      const href = a.getAttribute('href') || '';
      const dataFnId = a.getAttribute('data-fn-id');
      const isNoteref =
        epubType.split(/\s+/).includes('noteref') ||
        cls.split(/\s+/).includes('noteref') ||
        Boolean(dataFnId) ||
        href.startsWith('#fn-');

      if (!isNoteref) continue;

      let rawId = dataFnId || '';
      if (!rawId && href.startsWith('#')) {
        rawId = href.slice(1).replace(/^fn-/, '');
      }
      if (!rawId) continue;

      const slotText = createFootnoteSlot(rawId);
      if (doc && a.parentNode) {
        a.parentNode.replaceChild(doc.createTextNode(slotText), a);
      } else {
        a.textContent = slotText;
      }
    }

    const normalized = (clone.textContent || '').replace(/\s+/g, ' ').trim();
    if (!normalized) return '';
    if (/^H[1-6]$/i.test(el.tagName)) {
      const hLevel = Number(el.tagName.charAt(1));
      return `${'#'.repeat(hLevel)} ${normalized}`;
    }
    return normalized;
  }

  public estimateTokens(text: string): number {
    if (!text) return 0;
    const cjk = (text.match(/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/g) || []).length;
    const nonCjkChars = text.length - cjk;
    return Math.ceil(cjk * 1.5 + nonCjkChars / 4);
  }

  public isOversizedFootnote(node: FootnoteNode): boolean {
    return node.plainText.length > this.oversizedThresholdChars;
  }

  public getTranslatedFootnote(
    footnoteId: string,
    canonicalKey?: string
  ): TranslatedFootnote | undefined {
    const cleanId = footnoteId.replace(/^fn-/, '');
    if (this.poolById.has(cleanId)) {
      return this.poolById.get(cleanId);
    }
    if (canonicalKey && this.poolByCanonicalKey.has(canonicalKey)) {
      const existing = this.poolByCanonicalKey.get(canonicalKey)!;
      const aliased: TranslatedFootnote = {
        ...existing,
        footnoteId: cleanId
      };
      this.poolById.set(cleanId, aliased);
      return aliased;
    }
    return undefined;
  }

  public setTranslatedFootnote(entry: TranslatedFootnote): void {
    const cleanId = entry.footnoteId.replace(/^fn-/, '');
    const normalized: TranslatedFootnote = {
      ...entry,
      footnoteId: cleanId
    };
    this.poolById.set(cleanId, normalized);
    if (normalized.canonicalKey) {
      this.poolByCanonicalKey.set(normalized.canonicalKey, normalized);
    }
  }

  public getAllTranslatedFootnotes(): Map<string, TranslatedFootnote> {
    return new Map(this.poolById);
  }

  public restoreFromChapters(
    chapters: Array<{
      translatedFootnotes?: Record<string, string>;
      internalizedFootnotes?: Record<string, FootnoteNode>;
    }>
  ): void {
    for (const ch of chapters) {
      if (!ch.translatedFootnotes) continue;
      for (const [rawId, trText] of Object.entries(ch.translatedFootnotes)) {
        const cleanId = rawId.replace(/^fn-/, '');
        const origNode = ch.internalizedFootnotes?.[cleanId] || ch.internalizedFootnotes?.[rawId];
        this.setTranslatedFootnote({
          footnoteId: cleanId,
          canonicalKey: origNode?.key,
          originalText: origNode?.plainText || trText,
          translatedText: trText,
          translatedParagraphs: trText
            .split(/\n{2,}/)
            .map((p) => p.trim())
            .filter(Boolean),
          wasOversizedShunted: false
        });
      }
    }
  }

  public parseChapterToBlocks(
    chapterHtml: string,
    internalizedFootnotes: Record<string, FootnoteNode> = {}
  ): ChapterBlock[] {
    const extraction = this.domMutationEngine.extractTranslatablePayload(
      chapterHtml,
      internalizedFootnotes
    );
    if (extraction.blocks.length > 0) {
      return extraction.blocks.map((b, idx) => ({
        index: idx,
        tagName: b.tagName,
        slottedMarkdown: b.slottedText,
        footnoteIds: b.footnoteIds,
        estimatedTokens: this.estimateTokens(b.slottedText)
      }));
    }

    const doc = parseHtmlDocument(chapterHtml);
    const body = doc.body;
    if (!body) return [];

    const topElements = this.collectTopLevelBlockElements(body);
    const blocks: ChapterBlock[] = [];

    const hasInternalizedNotes = Object.keys(internalizedFootnotes).length > 0;

    topElements.forEach((el) => {
      const epubType = el.getAttribute('epub:type') || el.getAttribute('role') || '';
      const cls = el.getAttribute('class') || '';
      if (
        hasInternalizedNotes &&
        (/\b(footnote|endnote|doc-footnote|doc-endnote|doc-endnotes)\b/i.test(epubType) ||
          /\b(footnotes?|fnlist)\b/i.test(cls))
      ) {
        return;
      }

      const slottedMd = this.serializeElementWithFootnoteSlots(el);
      if (!slottedMd) return;

      const slotIds = extractFootnoteSlots(slottedMd);
      const uniqueIds = Array.from(new Set(slotIds));

      blocks.push({
        index: blocks.length,
        tagName: el.tagName.toLowerCase(),
        slottedMarkdown: slottedMd,
        footnoteIds: uniqueIds,
        estimatedTokens: this.estimateTokens(slottedMd)
      });
    });

    return blocks;
  }

  private collectTopLevelBlockElements(container: Element): Element[] {
    const blockDescIndex = buildBlockDescendantIndex(container);
    const result: Element[] = [];

    const walk = (el: Element) => {
      for (const child of Array.from(el.children)) {
        const tag = (child.tagName || '').toUpperCase();
        if (NON_TRANSLATABLE_SUBTREE_TAGS.has(tag)) continue;
        if (tag === 'PRE' || tag === 'HR' || tag === 'FIGURE') {
          result.push(child);
        } else if (blockDescIndex.has(child)) {
          walk(child);
        } else if (BLOCK_LEVEL_TAGS.has(tag) || (child.textContent || '').trim().length > 0) {
          result.push(child);
        }
      }
    };

    walk(container);
    return result;
  }

  public formatDualChannelPayload(
    slottedBodyMarkdown: string,
    pendingFootnotes: FootnoteNode[],
    referenceOnlyFootnotes: TranslatedFootnote[]
  ): string {
    if (pendingFootnotes.length === 0 && referenceOnlyFootnotes.length === 0) {
      return slottedBodyMarkdown;
    }

    const parts: string[] = [];
    parts.push(`[MAIN_CONTENT]\n${slottedBodyMarkdown}\n[/MAIN_CONTENT]`);

    if (pendingFootnotes.length > 0) {
      const fnLines = pendingFootnotes.map((fn) => {
        const id = (fn.namespaceId || fn.originalId).replace(/^fn-/, '');
        return `[FN_DEF:${id}]\n${fn.plainText}\n[/FN_DEF]`;
      });
      parts.push(
        `[FOOTNOTES_TO_TRANSLATE]\n${fnLines.join('\n\n')}\n[/FOOTNOTES_TO_TRANSLATE]`
      );
    }

    if (referenceOnlyFootnotes.length > 0) {
      const refLines = referenceOnlyFootnotes.map(
        (ref) =>
          `[FN_REF_CTX:${ref.footnoteId}]\nOriginal: ${ref.originalText}\nTranslated: ${ref.translatedText}\n[/FN_REF_CTX]`
      );
      parts.push(
        `[FOOTNOTES_REFERENCE_ONLY]\n${refLines.join('\n\n')}\n[/FOOTNOTES_REFERENCE_ONLY]`
      );
    }

    return parts.join('\n\n');
  }

  public parseDualChannelResponse(
    rawResponse: string,
    expectedBodyOriginal: string,
    pendingFootnotes: FootnoteNode[]
  ): {
    translatedBody: string;
    translatedFootnotes: Record<string, string>;
    slotValidation: SlotValidationResult;
  } {
    let extractedBody = rawResponse.trim();
    const translatedFootnotes: Record<string, string> = {};

    interface ExtractedDef {
      rawId: string;
      text: string;
    }
    const rawDefs: ExtractedDef[] = [];

    const fnDefRegex = new RegExp(FN_DEF_BLOCK_RE.source, FN_DEF_BLOCK_RE.flags);
    let match: RegExpExecArray | null;
    while ((match = fnDefRegex.exec(rawResponse)) !== null) {
      const id = match[1].trim().replace(/^fn-/, '');
      const text = match[2].trim();
      if (id && text) {
        rawDefs.push({ rawId: id, text });
      }
    }

    const mdDefRegex = new RegExp(MD_FN_DEF_BLOCK_RE.source, MD_FN_DEF_BLOCK_RE.flags);
    while ((match = mdDefRegex.exec(rawResponse)) !== null) {
      const id = match[1].trim().replace(/^fn-/, '');
      const text = match[2].trim();
      if (id && text) {
        rawDefs.push({ rawId: id, text });
      }
    }

    const defsMap = new Map<string, string>();
    for (const def of rawDefs) {
      defsMap.set(def.rawId.toLowerCase(), def.text);
    }
    const extractedDefs: ExtractedDef[] = Array.from(defsMap.entries()).map(([rawId, text]) => ({
      rawId,
      text
    }));

    const mainMatch = rawResponse.match(MAIN_CONTENT_BLOCK_RE);
    if (mainMatch) {
      extractedBody = mainMatch[1].trim();
    } else {
      extractedBody = stripFootnoteWireEnvelopes(extractedBody).trim();
    }

    extractedBody = extractedBody
      .replace(FN_DEF_BLOCK_RE, '')
      .replace(MD_FN_DEF_BLOCK_RE, '')
      .trim();

    const pendingKnownIds = pendingFootnotes.flatMap((fn) => [
      (fn.namespaceId || fn.originalId).replace(/^fn-/, ''),
      fn.originalId.replace(/^fn-/, '')
    ]);
    const strippedLeakRes = stripLeakedFootnoteDefinitions(extractedBody, pendingKnownIds);
    extractedBody = strippedLeakRes.cleanedText;

    const usedDefs = new Set<ExtractedDef>();

    for (const fn of pendingFootnotes) {
      const cleanId = (fn.namespaceId || fn.originalId).replace(/^fn-/, '');
      const def = extractedDefs.find(
        (d) =>
          !usedDefs.has(d) &&
          (d.rawId.toLowerCase() === cleanId.toLowerCase() ||
            d.rawId.toLowerCase() === (fn.namespaceId || '').toLowerCase() ||
            d.rawId.toLowerCase() === fn.originalId.toLowerCase())
      );
      if (def) {
        usedDefs.add(def);
        translatedFootnotes[cleanId] = def.text;
      }
    }

    for (const fn of pendingFootnotes) {
      const cleanId = (fn.namespaceId || fn.originalId).replace(/^fn-/, '');
      if (translatedFootnotes[cleanId]) continue;
      const origClean = fn.originalId.replace(/^fn-/, '');
      const salvaged = strippedLeakRes.extractedDefs[cleanId] || strippedLeakRes.extractedDefs[origClean];
      if (salvaged) {
        translatedFootnotes[cleanId] = salvaged;
      }
    }

    for (const fn of pendingFootnotes) {
      const cleanId = (fn.namespaceId || fn.originalId).replace(/^fn-/, '');
      if (translatedFootnotes[cleanId]) continue;

      const numLabel = fn.label || cleanId.split('-').pop() || '';
      if (numLabel) {
        const def = extractedDefs.find(
          (d) =>
            !usedDefs.has(d) &&
            (d.rawId === numLabel.toLowerCase() || d.rawId === `fn-${numLabel}`.toLowerCase())
        );
        if (def) {
          usedDefs.add(def);
          translatedFootnotes[cleanId] = def.text;
        }
      }
    }

    for (let i = 0; i < pendingFootnotes.length; i++) {
      const fn = pendingFootnotes[i];
      const cleanId = (fn.namespaceId || fn.originalId).replace(/^fn-/, '');
      if (translatedFootnotes[cleanId]) continue;

      let defToUse: ExtractedDef | undefined;
      if (i < extractedDefs.length && !usedDefs.has(extractedDefs[i])) {
        defToUse = extractedDefs[i];
      } else {
        const remainingUnused = extractedDefs.filter((d) => !usedDefs.has(d));
        if (remainingUnused.length > 0) {
          defToUse = remainingUnused[0];
        }
      }

      if (defToUse) {
        usedDefs.add(defToUse);
        translatedFootnotes[cleanId] = defToUse.text;
      }
    }

    for (const fn of pendingFootnotes) {
      const cleanId = (fn.namespaceId || fn.originalId).replace(/^fn-/, '');
      if (translatedFootnotes[cleanId]) continue;

      const numLabel = fn.label || cleanId.split('-').pop() || '';
      const idTokens = [cleanId, numLabel].filter(Boolean);
      const escapedTokens = idTokens.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
      const idPattern = escapedTokens.join('|');

      if (idPattern) {
        const explicitMarker = `(?:(?:注|注释|脚注|Footnote|Note)\\s*[:：#]?\\s*(?:${idPattern})(?!\\d)\\s*(?:[:：.．、]|(?=\\s))|(?:\\[|【|\\(|（)\\s*(?:${idPattern})(?!\\d)\\s*(?:\\]|】|\\)|）)\\s*[:：]|〔\\s*(?:${idPattern})(?!\\d)\\s*〕\\s*[:：]?)`;
        const stopLookahead = `(?:注|注释|脚注|Footnote|Note)\\s*[:：#]?\\s*\\d+(?!\\d)\\s*[:：.．、]|(?:\\[|【|\\(|（)\\s*(?:\\d+|${idPattern})(?!\\d)\\s*(?:\\]|】|\\)|）)\\s*[:：]|〔\\s*(?:\\d+|${idPattern})(?!\\d)\\s*〕`;
        const fuzzyPattern = new RegExp(
          `(?:^|\\n)[ \\t]*(?!#{1,6}\\s)${explicitMarker}[ \\t]*([^\\n]+(?:\\n(?!\\n|[ \\t]*(?:${stopLookahead}))[^\\n]+)*)`,
          'i'
        );
        const fuzzyMatch = rawResponse.match(fuzzyPattern);
        if (fuzzyMatch && fuzzyMatch[1]) {
          const candidateText = fuzzyMatch[1].trim();
          const trimmedFull = fuzzyMatch[0].trim();
          if (
            candidateText &&
            !/^#{1,6}\s/.test(trimmedFull) &&
            (candidateText !== fn.plainText || isPureUrlOrCode(fn.plainText))
          ) {
            translatedFootnotes[cleanId] = candidateText;
            if (extractedBody.includes(trimmedFull)) {
              extractedBody = extractedBody.replace(fuzzyMatch[0], '').replace(/\n{3,}/g, '\n\n').trim();
            }
          }
        }
      }
    }

    for (const fn of pendingFootnotes) {
      const cleanId = (fn.namespaceId || fn.originalId).replace(/^fn-/, '');
      if (!translatedFootnotes[cleanId]) {
        translatedFootnotes[cleanId] = fn.plainText;
      }
    }

    const expectedBlockCount = expectedBodyOriginal
      .split(/\r?\n\s*\r?\n/)
      .map((p) => p.trim())
      .filter(Boolean).length;
    const blockDecoded = decodeBlocksFromWire(extractedBody, expectedBlockCount);
    if (blockDecoded.usedBlockProtocol) {
      extractedBody = blockDecoded.decodedText;
    }

    const slotValidation = validateAndRepairSlots(expectedBodyOriginal, extractedBody);

    return {
      translatedBody: slotValidation.repairedText,
      translatedFootnotes,
      slotValidation
    };
  }

  public async translateOversizedFootnote(
    node: FootnoteNode,
    translateChunk: (payload: string) => Promise<string>
  ): Promise<TranslatedFootnote> {
    const id = (node.namespaceId || node.originalId).replace(/^fn-/, '');
    const existing = this.getTranslatedFootnote(id, node.key);
    if (existing) return existing;

    const paragraphs =
      node.paragraphs && node.paragraphs.length > 0
        ? node.paragraphs
        : node.plainText.split(/\n{2,}/).filter(Boolean);

    const subChunks: string[] = [];
    let current = '';
    const subChunkBudget = Math.max(300, Math.floor(this.oversizedThresholdChars * 0.8));

    for (const p of paragraphs) {
      if (current && current.length + p.length + 2 > subChunkBudget) {
        subChunks.push(current);
        current = p;
      } else {
        current = current ? `${current}\n\n${p}` : p;
      }
    }
    if (current) subChunks.push(current);

    const translatedParts: string[] = [];
    for (const sub of subChunks) {
      const translatedSub = await translateChunk(sub);
      translatedParts.push(translatedSub.trim());
    }

    const fullTranslated = translatedParts.join('\n\n');
    const entry: TranslatedFootnote = {
      footnoteId: id,
      canonicalKey: node.key,
      originalText: node.plainText,
      translatedText: fullTranslated,
      translatedParagraphs: translatedParts
        .flatMap((part) => part.split(/\n{2,}/))
        .map((s) => s.trim())
        .filter(Boolean),
      wasOversizedShunted: true
    };

    this.setTranslatedFootnote(entry);
    return entry;
  }

  public async translateChapterWithPool(
    chapterHtml: string,
    internalizedFootnotes: Record<string, FootnoteNode>,
    translateChunk: (payload: string) => Promise<string>
  ): Promise<{
    slottedSourceMarkdown: string;
    slottedTranslatedMarkdown: string;
    translatedFootnotes: Record<string, string>;
    chunksCount: number;
  }> {
    const blocks = this.parseChapterToBlocks(chapterHtml, internalizedFootnotes);
    const slottedSourceMarkdown = blocks.map((b) => b.slottedMarkdown).join('\n\n');

    const rawChunkGroups: ChapterBlock[][] = [];
    let currentGroup: ChapterBlock[] = [];
    let currentGroupChars = 0;
    const seenFootnoteIdsInPlanning = new Set<string>();

    for (const block of blocks) {
      let blockFootnoteChars = 0;
      for (const fnId of block.footnoteIds) {
        if (!seenFootnoteIdsInPlanning.has(fnId)) {
          const fnNode = internalizedFootnotes[fnId];
          if (fnNode && !this.isOversizedFootnote(fnNode)) {
            blockFootnoteChars += fnNode.plainText.length;
          }
        }
      }

      const blockTotalCost = block.slottedMarkdown.length + blockFootnoteChars;
      if (currentGroup.length > 0 && currentGroupChars + blockTotalCost > this.maxChunkChars) {
        rawChunkGroups.push(currentGroup);
        currentGroup = [block];
        currentGroupChars = blockTotalCost;
      } else {
        currentGroup.push(block);
        currentGroupChars += blockTotalCost;
      }

      block.footnoteIds.forEach((id) => seenFootnoteIdsInPlanning.add(id));
    }
    if (currentGroup.length > 0) {
      rawChunkGroups.push(currentGroup);
    }

    const translatedChunkBodies: string[] = [];
    const chapterTranslatedFootnotes: Record<string, string> = {};

    for (let i = 0; i < rawChunkGroups.length; i++) {
      const group = rawChunkGroups[i];
      const slottedBody = group.map((b) => b.slottedMarkdown).join('\n\n');
      const groupFnIds = Array.from(
        new Set(group.flatMap((b) => b.footnoteIds))
      );

      const pendingFootnotes: FootnoteNode[] = [];
      const referenceOnlyFootnotes: TranslatedFootnote[] = [];

      for (const fnId of groupFnIds) {
        const fnNode = internalizedFootnotes[fnId];
        if (!fnNode) continue;

        const cached = this.getTranslatedFootnote(fnId, fnNode.key);
        if (cached) {
          referenceOnlyFootnotes.push(cached);
          chapterTranslatedFootnotes[fnId] = cached.translatedText;
          continue;
        }

        if (this.isOversizedFootnote(fnNode)) {
          const shuntedEntry = await this.translateOversizedFootnote(
            fnNode,
            translateChunk
          );
          referenceOnlyFootnotes.push(shuntedEntry);
          chapterTranslatedFootnotes[fnId] = shuntedEntry.translatedText;
          continue;
        }

        pendingFootnotes.push(fnNode);
      }

      const payload = this.formatDualChannelPayload(
        slottedBody,
        pendingFootnotes,
        referenceOnlyFootnotes
      );

      const rawResult = await translateChunk(payload);
      const parsed = this.parseDualChannelResponse(
        rawResult,
        slottedBody,
        pendingFootnotes
      );

      translatedChunkBodies.push(parsed.translatedBody);

      for (const fnNode of pendingFootnotes) {
        const id = (fnNode.namespaceId || fnNode.originalId).replace(/^fn-/, '');
        const trText = parsed.translatedFootnotes[id] || fnNode.plainText;
        const entry: TranslatedFootnote = {
          footnoteId: id,
          canonicalKey: fnNode.key,
          originalText: fnNode.plainText,
          translatedText: trText,
          translatedParagraphs: trText
            .split(/\n{2,}/)
            .map((p) => p.trim())
            .filter(Boolean),
          wasOversizedShunted: false
        };
        this.setTranslatedFootnote(entry);
        chapterTranslatedFootnotes[id] = trText;
      }
    }

    return {
      slottedSourceMarkdown,
      slottedTranslatedMarkdown: translatedChunkBodies.join('\n\n'),
      translatedFootnotes: chapterTranslatedFootnotes,
      chunksCount: rawChunkGroups.length
    };
  }
}
