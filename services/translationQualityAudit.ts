import { Chapter } from '../types';
import { GlossaryEntry } from '../utils/glossaryUtils';
import { isChapterNonTranslatable } from '../utils/chapterUtils';
import {
  DecisionModelService,
  DecisionQuestion,
  MAX_DECISION_QUESTIONS_PER_BATCH
} from './decisionModelService';

export type QualityIssueKind =
  | 'protocol_tag_leak'
  | 'mixed_inline_word'
  | 'untranslated_segment'
  | 'corrupted_char';

export interface QualityAuditIssue {
  id: string;
  chapterIndex: number;
  chapterTitle: string;
  paragraphIndex: number;
  kind: QualityIssueKind;
  severity: 'error' | 'warning';
  reason: string;
  matchedTerms: string[];
  translatedParagraph: string;
  sourceParagraph: string;
  prevTranslatedParagraph?: string;
  nextTranslatedParagraph?: string;
  autoCleanable: boolean;
  decisionScore?: number;
  decisionConfidence?: number;
  decisionReason?: string;
}

export interface QualityAuditSummary {
  totalIssues: number;
  protocolLeakCount: number;
  mixedInlineCount: number;
  untranslatedCount: number;
  corruptedCharCount: number;
  autoCleanableCount: number;
  issues: QualityAuditIssue[];
  clearedIssues?: QualityAuditIssue[];
  decisionModelUsed?: boolean;
}

export interface MixedLanguageAuditCandidate {
  chapterIndex: number;
  chapterTitle: string;
  paragraphIndex: number;
  kind: 'mixed_inline_word' | 'untranslated_segment';
  severity: 'warning' | 'error';
  reason: string;
  matchedTerms: string[];
  translatedParagraph: string;
  sourceParagraph: string;
  prevTranslatedParagraph?: string;
  nextTranslatedParagraph?: string;
}

export interface QualityAuditOptions {
  targetLanguage?: string;
  smartSkip?: boolean;
  glossaryEntries?: GlossaryEntry[];
  ignoredTerms?: Iterable<string>;
  ignoredIssueIds?: Iterable<string>;
}

const PROTOCOL_TAG_RE =
  /(?:<|\[|【)\s*\/?\s*(?:translations?(?:_draft)?|glossary|translation_output|translated_text|final_translation|翻译(?:草稿)?|译文(?:草稿)?|词汇表|术语表)(?:\s+[^>\[\]【】]{1,80})?\s*(?:>|\]|】)/gi;

const STRAY_BLOCK_ID_RE =
  /(?:^|(?<=\s)|(?<=[\u4e00-\u9fff。！？；：]))(?:\[|【|〔)\s*[Bb]\s*\d+\s*(?:\]|】|〕)\s*[:：]?/g;

const NBSP_ENTITY_RE = /(?:&nbsp;|&#160;|&#x0*a0;)/gi;

const COMMON_LOANWORDS = new Set([
  'ok', 'okay', 'vs', 'etc', 'app', 'apps', 'email', 'emails', 'wifi', 'wi-fi',
  'blog', 'blogs', 'vlog', 'podcast', 'podcasts', 'pdf', 'epub', 'html', 'xml',
  'css', 'json', 'url', 'urls', 'http', 'https', 'api', 'apis', 'sdk', 'dna',
  'rna', 'cpu', 'gpu', 'ram', 'usb', 'led', 'lcd', 'gps', 'vpn', 'sms', 'bbs',
  'vip', 'diy', 'faq', 'ppt', 'doc', 'docx', 'xls', 'xlsx', 'csv', 'zip', 'mp3',
  'mp4', 'jpg', 'jpeg', 'png', 'gif', 'svg', 'px', 'em', 'rem', 'km', 'kg', 'cm',
  'mm', 'ml', 'mg', 'gb', 'mb', 'kb', 'tb', 'hz', 'khz', 'mhz', 'ghz', 'vol',
  'no', 'pp', 'ed', 'eds', 'al', 'eg', 'ie', 'am', 'pm', 'bc', 'ad', 'ce', 'bce',
  'bar', 'pub', 'spa', 'gym', 'logo', 'logos', 'demo', 'beta', 'alpha', 'pro',
  'max', 'mini', 'plus', 'ultra', 'lite', 'nano', 'micro', 'wifi', 'bluetooth',
  'podcasting', 'online', 'offline', 'web', 'net', 'com', 'org', 'gov', 'edu',
  'info', 'io', 'ai', 'ml', 'llm', 'llms', 'gpt', 'prompt', 'prompts', 'token',
  'tokens', 'code', 'bug', 'bugs', 'debug', 'git', 'github', 'linux', 'unix',
  'windows', 'mac', 'macos', 'ios', 'android', 'iphone', 'ipad', 'kindle'
]);

const URL_OR_EMAIL_RE = /(?:https?:\/\/|www\.)\S+|\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/gi;
const FN_SLOT_RE = /__FN_REF_[A-Za-z0-9_-]+__/g;
const HTML_TAG_RE = /<\/?[a-zA-Z][^>]*>/g;
const HTML_ENTITY_RE = /&(?:[a-zA-Z]{2,12}|#\d{1,6}|#x[0-9a-fA-F]{1,6});/g;
const INLINE_CODE_RE = /`[^`]+`/g;
const PAREN_GLOSS_RE = /[（(][^（）()]{1,120}[)）]/g;
const BOOK_TITLE_RE = /《[^》]{1,80}》/g;
const CJK_RE = /[\u3400-\u9fff\uf900-\ufaff]/g;
const LATIN_WORD_RE = /[A-Za-z]+(?:['’-][A-Za-z]+)*/g;
const BROAD_LATIN_WORD_RE = /[A-Za-z]{2,}(?:['’-][A-Za-z]+)*/g;
const JAPANESE_KANA_RUN_RE = /[\u3040-\u30ff]+/g;
const HANGUL_RUN_RE = /[\uac00-\ud7af]+/g;
const CYRILLIC_RUN_RE = /[\u0400-\u04ff]+/g;

export function splitParagraphs(text: string | undefined): string[] {
  if (!text) return [];
  return text
    .replace(/\r\n/g, '\n')
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
}

export function stripLeakedProtocolTags(
  text: string,
  sourceText?: string,
  options?: { stripBlockIds?: boolean }
): { cleanedText: string; removedTags: string[] } {
  if (!text) return { cleanedText: '', removedTags: [] };

  const removedTags: string[] = [];
  const src = sourceText || '';
  const shouldStripBlockIds = options?.stripBlockIds !== false;

  let cleaned = text.replace(PROTOCOL_TAG_RE, (match) => {
    if (src && src.includes(match)) {
      return match;
    }
    removedTags.push(match.trim());
    return '';
  });

  if (shouldStripBlockIds) {
    cleaned = cleaned.replace(STRAY_BLOCK_ID_RE, (match) => {
      if (src && src.includes(match.trim())) {
        return match;
      }
      removedTags.push(match.trim());
      return '';
    });
  }

  cleaned = cleaned.replace(NBSP_ENTITY_RE, (match, offset, fullStr) => {
    removedTags.push(match);
    const prev = offset > 0 ? fullStr[offset - 1] : '';
    const next = offset + match.length < fullStr.length ? fullStr[offset + match.length] : '';
    return /[A-Za-z0-9]/.test(prev) && /[A-Za-z0-9]/.test(next) ? ' ' : '';
  });

  if (removedTags.length > 0) {
    cleaned = cleaned
      .replace(/[ \t]{2,}/g, ' ')
      .replace(/\s+([，。！？；：、）】》」』])/g, '$1')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  return { cleanedText: cleaned, removedTags };
}

function isChineseTargetLanguage(targetLanguage?: string): boolean {
  if (!targetLanguage) return true;
  return /chinese|中文|简体|繁体|繁體|zh/i.test(targetLanguage);
}

function stripNonProseNoise(text: string): string {
  return text
    .replace(FN_SLOT_RE, ' ')
    .replace(URL_OR_EMAIL_RE, ' ')
    .replace(HTML_TAG_RE, ' ')
    .replace(HTML_ENTITY_RE, ' ')
    .replace(INLINE_CODE_RE, ' ');
}

function extractLatinWords(text: string): string[] {
  const matches = text.match(LATIN_WORD_RE);
  return matches ? matches : [];
}

function countCjkChars(text: string): number {
  const matches = text.match(CJK_RE);
  return matches ? matches.length : 0;
}

function isAllUpperOrSingleLetter(word: string): boolean {
  if (word.length <= 1) return true;
  return word === word.toUpperCase() && /[A-Z]/.test(word);
}

function isCapitalizedOrCamelCase(word: string): boolean {
  if (/^[A-Z]/.test(word)) return true;
  if (/[a-z][A-Z]/.test(word)) return true;
  return false;
}

function isRomanNumeral(word: string): boolean {
  return /^(?:I|II|III|IV|V|VI|VII|VIII|IX|X|XI|XII|XIII|XIV|XV|XVI|XVII|XVIII|XIX|XX)$/i.test(word);
}

function isAttachedToDigit(text: string, index: number, length: number): boolean {
  const prev = index > 0 ? text[index - 1] : '';
  const next = index + length < text.length ? text[index + length] : '';
  return /\d/.test(prev) || /\d/.test(next);
}

function buildGlossaryAllowedWords(glossaryEntries?: GlossaryEntry[]): Set<string> {
  const allowed = new Set<string>();
  if (!glossaryEntries) return allowed;
  for (const entry of glossaryEntries) {
    if (!entry.value) continue;
    const words = extractLatinWords(entry.value);
    for (const w of words) {
      allowed.add(w.toLowerCase());
    }
  }
  return allowed;
}

function computeWordJaccard(a: string[], b: string[]): number {
  if (a.length === 0 || b.length === 0) return 0;
  const setA = new Set(a.map((w) => w.toLowerCase()));
  const setB = new Set(b.map((w) => w.toLowerCase()));
  let inter = 0;
  for (const w of setA) {
    if (setB.has(w)) inter++;
  }
  const union = setA.size + setB.size - inter;
  return union === 0 ? 0 : inter / union;
}

function findLongUntranslatedLatinRuns(text: string): string[] {
  const cleaned = stripNonProseNoise(text)
    .replace(PAREN_GLOSS_RE, ' ')
    .replace(BOOK_TITLE_RE, ' ');
  const runRe = /[A-Za-z]+(?:['’-][A-Za-z]+)*(?:[\s,;:–—-]+[A-Za-z]+(?:['’-][A-Za-z]+)*){3,}/g;
  const runs: string[] = [];
  let match: RegExpExecArray | null;
  while ((match = runRe.exec(cleaned)) !== null) {
    const phrase = match[0].trim();
    const words = extractLatinWords(phrase);
    if (words.length < 4) continue;
    const lowercaseWords = words.filter((w) => /^[a-z]/.test(w) && !COMMON_LOANWORDS.has(w.toLowerCase()));
    if (lowercaseWords.length >= 2) {
      runs.push(phrase);
    }
  }
  return runs;
}

function findMixedInlineWords(
  trPara: string,
  srcPara: string,
  glossaryAllowed: Set<string>,
  ignoredTerms: Set<string>,
  globalLowerFreq: Map<string, number>
): string[] {
  const proseOnly = stripNonProseNoise(trPara)
    .replace(PAREN_GLOSS_RE, ' ')
    .replace(BOOK_TITLE_RE, ' ');

  if (countCjkChars(proseOnly) === 0) return [];

  const srcWordsLower = new Set(extractLatinWords(srcPara).map((w) => w.toLowerCase()));
  const hasAlignedSource = srcWordsLower.size > 0;
  const found: string[] = [];
  const seen = new Set<string>();

  const wordRe = new RegExp(LATIN_WORD_RE.source, 'g');
  let m: RegExpExecArray | null;
  while ((m = wordRe.exec(proseOnly)) !== null) {
    const word = m[0];
    const lower = word.toLowerCase();
    if (seen.has(lower)) continue;
    if (word.length < 3) continue;
    if (isAllUpperOrSingleLetter(word)) continue;
    if (isCapitalizedOrCamelCase(word)) continue;
    if (isRomanNumeral(word)) continue;
    if (isAttachedToDigit(proseOnly, m.index, word.length)) continue;
    if (COMMON_LOANWORDS.has(lower)) continue;
    if (glossaryAllowed.has(lower)) continue;
    if (ignoredTerms.has(lower)) continue;

    const freq = globalLowerFreq.get(lower) || 0;
    const inSource = hasAlignedSource && srcWordsLower.has(lower);
    if (inSource || freq <= 3) {
      seen.add(lower);
      found.push(word);
    }
  }

  return found;
}

export function getActiveTranslatedMarkdown(chapter: Chapter): string {
  return chapter.proofreadMarkdown || chapter.translatedMarkdown || '';
}

export function getActiveSourceMarkdown(chapter: Chapter): string {
  return chapter.slottedMarkdown || chapter.markdown || '';
}

function summarizeQualityIssues(
  issues: QualityAuditIssue[],
  extra?: { clearedIssues?: QualityAuditIssue[]; decisionModelUsed?: boolean }
): QualityAuditSummary {
  let protocolLeakCount = 0;
  let mixedInlineCount = 0;
  let untranslatedCount = 0;
  let corruptedCharCount = 0;
  let autoCleanableCount = 0;

  for (const issue of issues) {
    if (issue.kind === 'protocol_tag_leak') protocolLeakCount++;
    else if (issue.kind === 'mixed_inline_word') mixedInlineCount++;
    else if (issue.kind === 'untranslated_segment') untranslatedCount++;
    else if (issue.kind === 'corrupted_char') corruptedCharCount++;
    if (issue.autoCleanable) autoCleanableCount++;
  }

  return {
    totalIssues: issues.length,
    protocolLeakCount,
    mixedInlineCount,
    untranslatedCount,
    corruptedCharCount,
    autoCleanableCount,
    issues,
    ...(extra?.clearedIssues !== undefined ? { clearedIssues: extra.clearedIssues } : {}),
    ...(extra?.decisionModelUsed !== undefined ? { decisionModelUsed: extra.decisionModelUsed } : {})
  };
}

function collectDeterministicParagraphIssues(
  chIdx: number,
  chapterTitle: string,
  pIdx: number,
  trPara: string,
  srcPara: string,
  prevPara: string | undefined,
  nextPara: string | undefined,
  ignoredIssueIds: Set<string>
): { issues: QualityAuditIssue[]; bodyAfterLeakStrip: string } {
  const issues: QualityAuditIssue[] = [];
  const leakRes = stripLeakedProtocolTags(trPara, srcPara);

  if (leakRes.removedTags.length > 0) {
    const id = `${chIdx}:${pIdx}:protocol_tag_leak`;
    if (!ignoredIssueIds.has(id)) {
      issues.push({
        id,
        chapterIndex: chIdx,
        chapterTitle,
        paragraphIndex: pIdx,
        kind: 'protocol_tag_leak',
        severity: 'error',
        reason: `残留模型协议标记：${leakRes.removedTags.join('、')}`,
        matchedTerms: leakRes.removedTags,
        translatedParagraph: trPara,
        sourceParagraph: srcPara,
        prevTranslatedParagraph: prevPara,
        nextTranslatedParagraph: nextPara,
        autoCleanable: true
      });
    }
  }

  if (trPara.includes('\uFFFD')) {
    const id = `${chIdx}:${pIdx}:corrupted_char`;
    if (!ignoredIssueIds.has(id)) {
      issues.push({
        id,
        chapterIndex: chIdx,
        chapterTitle,
        paragraphIndex: pIdx,
        kind: 'corrupted_char',
        severity: 'error',
        reason: '段落包含乱码替换字符（）',
        matchedTerms: ['\uFFFD'],
        translatedParagraph: trPara,
        sourceParagraph: srcPara,
        prevTranslatedParagraph: prevPara,
        nextTranslatedParagraph: nextPara,
        autoCleanable: false
      });
    }
  }

  const bodyAfterLeakStrip = leakRes.removedTags.length > 0 ? leakRes.cleanedText : trPara;
  return { issues, bodyAfterLeakStrip };
}

function detectUntranslatedSegmentDetail(
  bodyAfterLeakStrip: string,
  srcPara: string
): { isUntranslated: boolean; isWholeParagraph: boolean; matchedTerms: string[]; reason: string } {
  const prose = stripNonProseNoise(bodyAfterLeakStrip);
  const cjkCount = countCjkChars(prose);
  const trLatinWords = extractLatinWords(prose);
  const trLatinChars = trLatinWords.reduce((sum, w) => sum + w.length, 0);
  const totalAlphaCjk = cjkCount + trLatinChars;
  const cjkRatio = totalAlphaCjk > 0 ? cjkCount / totalAlphaCjk : 1;

  const srcLatinWords = extractLatinWords(stripNonProseNoise(srcPara));
  const jaccard = computeWordJaccard(trLatinWords, srcLatinWords);

  const nonTitleLowerCount = trLatinWords.filter(
    (w) => /^[a-z]/.test(w) && !COMMON_LOANWORDS.has(w.toLowerCase())
  ).length;

  const isWholeParagraphUntranslated =
    (trLatinWords.length >= 5 && trLatinChars >= 28 && cjkRatio < 0.15 && nonTitleLowerCount >= 2) ||
    (trLatinWords.length >= 4 && jaccard >= 0.8 && cjkCount < 4 && nonTitleLowerCount >= 1);

  const longRuns = isWholeParagraphUntranslated
    ? []
    : findLongUntranslatedLatinRuns(bodyAfterLeakStrip);

  if (isWholeParagraphUntranslated || longRuns.length > 0) {
    return {
      isUntranslated: true,
      isWholeParagraph: isWholeParagraphUntranslated,
      matchedTerms: isWholeParagraphUntranslated
        ? [bodyAfterLeakStrip.slice(0, 80)]
        : longRuns.slice(0, 3),
      reason: isWholeParagraphUntranslated
        ? '疑似整段未翻译（原文残留比例过高）'
        : `段落中存在连续未翻译外文片段（${longRuns.length} 处）`
    };
  }

  return {
    isUntranslated: false,
    isWholeParagraph: false,
    matchedTerms: [],
    reason: ''
  };
}

function extractBroadForeignTerms(
  text: string,
  glossaryAllowed: Set<string>,
  ignoredTerms: Set<string>
): string[] {
  const cleaned = stripNonProseNoise(text);
  const terms: string[] = [];
  const seen = new Set<string>();

  const pushTerm = (term: string) => {
    const lower = term.toLowerCase();
    if (seen.has(lower)) return;
    if (ignoredTerms.has(lower)) return;
    if (glossaryAllowed.has(lower)) return;
    seen.add(lower);
    terms.push(term);
  };

  const latinRe = new RegExp(BROAD_LATIN_WORD_RE.source, 'g');
  let match: RegExpExecArray | null;
  while ((match = latinRe.exec(cleaned)) !== null) {
    const word = match[0];
    if (isAttachedToDigit(cleaned, match.index, word.length)) continue;
    pushTerm(word);
  }

  for (const scriptRe of [JAPANESE_KANA_RUN_RE, HANGUL_RUN_RE, CYRILLIC_RUN_RE]) {
    const re = new RegExp(scriptRe.source, 'g');
    while ((match = re.exec(cleaned)) !== null) {
      pushTerm(match[0]);
    }
  }

  return terms;
}

export function extractMixedLanguageAuditCandidates(
  chapters: Chapter[],
  options: QualityAuditOptions = {}
): MixedLanguageAuditCandidate[] {
  if (!isChineseTargetLanguage(options.targetLanguage)) return [];

  const smartSkip = options.smartSkip ?? true;
  const glossaryAllowed = buildGlossaryAllowedWords(options.glossaryEntries);
  const ignoredTerms = new Set(
    Array.from(options.ignoredTerms || []).map((t) => t.trim().toLowerCase()).filter(Boolean)
  );
  const ignoredIssueIds = new Set(Array.from(options.ignoredIssueIds || []));
  const candidates: MixedLanguageAuditCandidate[] = [];

  for (let chIdx = 0; chIdx < chapters.length; chIdx++) {
    const ch = chapters[chIdx];
    if (isChapterNonTranslatable(ch, smartSkip)) continue;

    const trMd = getActiveTranslatedMarkdown(ch);
    if (!trMd.trim()) continue;

    const srcMd = getActiveSourceMarkdown(ch);
    const trParas = splitParagraphs(trMd);
    const srcParas = splitParagraphs(srcMd);
    const chapterTitle = ch.title || ch.fileName;

    for (let pIdx = 0; pIdx < trParas.length; pIdx++) {
      const trPara = trParas[pIdx];
      const srcPara = pIdx < srcParas.length ? srcParas[pIdx] : '';
      const leakRes = stripLeakedProtocolTags(trPara, srcPara);
      const bodyAfterLeakStrip = leakRes.removedTags.length > 0 ? leakRes.cleanedText : trPara;
      if (!bodyAfterLeakStrip.trim()) continue;

      const broadTerms = extractBroadForeignTerms(bodyAfterLeakStrip, glossaryAllowed, ignoredTerms);
      if (broadTerms.length === 0) continue;

      const untranslatedDetail = detectUntranslatedSegmentDetail(bodyAfterLeakStrip, srcPara);
      const kind: 'mixed_inline_word' | 'untranslated_segment' = untranslatedDetail.isUntranslated
        ? 'untranslated_segment'
        : 'mixed_inline_word';

      const id = `${chIdx}:${pIdx}:${kind}`;
      if (ignoredIssueIds.has(id)) continue;

      const prevPara = pIdx > 0 ? trParas[pIdx - 1] : undefined;
      const nextPara = pIdx + 1 < trParas.length ? trParas[pIdx + 1] : undefined;
      const matchedTerms = untranslatedDetail.isUntranslated
        ? untranslatedDetail.matchedTerms
        : broadTerms;
      const reason = untranslatedDetail.isUntranslated
        ? untranslatedDetail.reason
        : `句中夹杂疑似未译外文词：${broadTerms.slice(0, 6).join('、')}`;

      candidates.push({
        chapterIndex: chIdx,
        chapterTitle,
        paragraphIndex: pIdx,
        kind,
        severity: kind === 'untranslated_segment' ? 'error' : 'warning',
        reason,
        matchedTerms,
        translatedParagraph: trPara,
        sourceParagraph: srcPara,
        prevTranslatedParagraph: prevPara,
        nextTranslatedParagraph: nextPara
      });
    }
  }

  return candidates;
}

export async function auditBookWithDecisionModel(
  chapters: Chapter[],
  decisionService: Pick<DecisionModelService, 'decide'> | null | undefined,
  options: QualityAuditOptions = {}
): Promise<QualityAuditSummary> {
  if (!decisionService) {
    const baseline = auditBookTranslationQuality(chapters, options);
    return {
      ...baseline,
      clearedIssues: [],
      decisionModelUsed: false
    };
  }

  const smartSkip = options.smartSkip ?? true;
  const ignoredIssueIds = new Set(Array.from(options.ignoredIssueIds || []));
  const issues: QualityAuditIssue[] = [];
  const clearedIssues: QualityAuditIssue[] = [];

  for (let chIdx = 0; chIdx < chapters.length; chIdx++) {
    const ch = chapters[chIdx];
    if (isChapterNonTranslatable(ch, smartSkip)) continue;

    const trMd = getActiveTranslatedMarkdown(ch);
    if (!trMd.trim()) continue;

    const srcMd = getActiveSourceMarkdown(ch);
    const trParas = splitParagraphs(trMd);
    const srcParas = splitParagraphs(srcMd);
    const chapterTitle = ch.title || ch.fileName;

    for (let pIdx = 0; pIdx < trParas.length; pIdx++) {
      const trPara = trParas[pIdx];
      const srcPara = pIdx < srcParas.length ? srcParas[pIdx] : '';
      const prevPara = pIdx > 0 ? trParas[pIdx - 1] : undefined;
      const nextPara = pIdx + 1 < trParas.length ? trParas[pIdx + 1] : undefined;
      const det = collectDeterministicParagraphIssues(
        chIdx,
        chapterTitle,
        pIdx,
        trPara,
        srcPara,
        prevPara,
        nextPara,
        ignoredIssueIds
      );
      issues.push(...det.issues);
    }
  }

  const candidates = extractMixedLanguageAuditCandidates(chapters, options);
  for (let start = 0; start < candidates.length; start += MAX_DECISION_QUESTIONS_PER_BATCH) {
    const slice = candidates.slice(start, start + MAX_DECISION_QUESTIONS_PER_BATCH);
    const inputBlocks: string[] = [];
    const questions: Record<string, DecisionQuestion> = {};

    for (let i = 0; i < slice.length; i++) {
      const cand = slice[i];
      const qid = `c_${start + i}`;
      inputBlocks.push(
        `[${qid}] (flagged_terms=${JSON.stringify(cand.matchedTerms)})\n${cand.translatedParagraph}`
      );
      questions[qid] = {
        type: 'noul',
        instructions: `In Chinese translated book paragraph [${qid}], is there an accidental untranslated foreign word, phrase, or script leak that hurts Chinese reading fluency and should be retranslated/fixed?`,
        criteria: {
          true_description:
            'Contains an accidental untranslated foreign common word, verb/noun/clause, or non-Chinese script (like insults, Disagree, ひきこもり, or an untranslated sentence/clause) where fluent Chinese should have been used.',
          false_description:
            'All foreign text is intentional and acceptable in a Chinese book: person/brand/organization names (e.g. Joanna, Cleo, NASA, Environmental and Energy Study Institute), acronyms and their parenthetical expansions (e.g. NEET / Not in Education...), quoted example words (e.g. "happy"), or italicized linguistic/foreign terms explicitly discussed as concepts (e.g. <i>hikikomori</i>, <i>social withdrawal</i>).'
        }
      };
    }

    const result = await decisionService.decide({
      input: inputBlocks.join('\n\n'),
      questions
    });

    for (let i = 0; i < slice.length; i++) {
      const cand = slice[i];
      const qid = `c_${start + i}`;
      const ans = result.answers[qid];
      const noul = ans && ans.type === 'noul' ? ans.noul : 1;
      const confidence = ans && ans.type === 'noul' ? ans.confidence : 0.5;
      const id = `${cand.chapterIndex}:${cand.paragraphIndex}:${cand.kind}`;

      if (noul >= 0.5) {
        issues.push({
          id,
          chapterIndex: cand.chapterIndex,
          chapterTitle: cand.chapterTitle,
          paragraphIndex: cand.paragraphIndex,
          kind: cand.kind,
          severity: cand.severity,
          reason: cand.reason,
          matchedTerms: cand.matchedTerms,
          translatedParagraph: cand.translatedParagraph,
          sourceParagraph: cand.sourceParagraph,
          prevTranslatedParagraph: cand.prevTranslatedParagraph,
          nextTranslatedParagraph: cand.nextTranslatedParagraph,
          autoCleanable: false,
          decisionScore: noul,
          decisionConfidence: confidence,
          decisionReason: '决策模型判定为未译残留'
        });
      } else {
        clearedIssues.push({
          id,
          chapterIndex: cand.chapterIndex,
          chapterTitle: cand.chapterTitle,
          paragraphIndex: cand.paragraphIndex,
          kind: cand.kind,
          severity: cand.severity,
          reason: cand.reason,
          matchedTerms: cand.matchedTerms,
          translatedParagraph: cand.translatedParagraph,
          sourceParagraph: cand.sourceParagraph,
          prevTranslatedParagraph: cand.prevTranslatedParagraph,
          nextTranslatedParagraph: cand.nextTranslatedParagraph,
          autoCleanable: false,
          decisionScore: noul,
          decisionConfidence: confidence,
          decisionReason: '决策模型判定为合理保留或专名'
        });
      }
    }
  }

  const compareIssues = (a: QualityAuditIssue, b: QualityAuditIssue) =>
    a.chapterIndex - b.chapterIndex || a.paragraphIndex - b.paragraphIndex;

  issues.sort(compareIssues);
  clearedIssues.sort(compareIssues);

  return summarizeQualityIssues(issues, {
    clearedIssues,
    decisionModelUsed: true
  });
}

export function auditBookTranslationQuality(
  chapters: Chapter[],
  options: QualityAuditOptions = {}
): QualityAuditSummary {
  const isChineseTarget = isChineseTargetLanguage(options.targetLanguage);
  const smartSkip = options.smartSkip ?? true;
  const glossaryAllowed = buildGlossaryAllowedWords(options.glossaryEntries);
  const ignoredTerms = new Set(
    Array.from(options.ignoredTerms || []).map((t) => t.trim().toLowerCase()).filter(Boolean)
  );
  const ignoredIssueIds = new Set(Array.from(options.ignoredIssueIds || []));

  const globalLowerFreq = new Map<string, number>();
  for (const ch of chapters) {
    if (isChapterNonTranslatable(ch, smartSkip)) continue;
    const tr = getActiveTranslatedMarkdown(ch);
    if (!tr) continue;
    const prose = stripNonProseNoise(tr).replace(PAREN_GLOSS_RE, ' ');
    for (const w of extractLatinWords(prose)) {
      if (w.length >= 3 && !isAllUpperOrSingleLetter(w) && !isCapitalizedOrCamelCase(w)) {
        const lower = w.toLowerCase();
        globalLowerFreq.set(lower, (globalLowerFreq.get(lower) || 0) + 1);
      }
    }
  }

  const issues: QualityAuditIssue[] = [];

  for (let chIdx = 0; chIdx < chapters.length; chIdx++) {
    const ch = chapters[chIdx];
    if (isChapterNonTranslatable(ch, smartSkip)) continue;

    const trMd = getActiveTranslatedMarkdown(ch);
    if (!trMd.trim()) continue;

    const srcMd = getActiveSourceMarkdown(ch);
    const trParas = splitParagraphs(trMd);
    const srcParas = splitParagraphs(srcMd);
    const chapterTitle = ch.title || ch.fileName;

    for (let pIdx = 0; pIdx < trParas.length; pIdx++) {
      const trPara = trParas[pIdx];
      const srcPara = pIdx < srcParas.length ? srcParas[pIdx] : '';
      const prevPara = pIdx > 0 ? trParas[pIdx - 1] : undefined;
      const nextPara = pIdx + 1 < trParas.length ? trParas[pIdx + 1] : undefined;

      const det = collectDeterministicParagraphIssues(
        chIdx,
        chapterTitle,
        pIdx,
        trPara,
        srcPara,
        prevPara,
        nextPara,
        ignoredIssueIds
      );
      issues.push(...det.issues);

      if (!isChineseTarget) continue;

      const bodyAfterLeakStrip = det.bodyAfterLeakStrip || trPara;
      const untranslatedDetail = detectUntranslatedSegmentDetail(bodyAfterLeakStrip, srcPara);

      if (untranslatedDetail.isUntranslated) {
        const id = `${chIdx}:${pIdx}:untranslated_segment`;
        if (!ignoredIssueIds.has(id)) {
          issues.push({
            id,
            chapterIndex: chIdx,
            chapterTitle,
            paragraphIndex: pIdx,
            kind: 'untranslated_segment',
            severity: 'error',
            reason: untranslatedDetail.reason,
            matchedTerms: untranslatedDetail.matchedTerms,
            translatedParagraph: trPara,
            sourceParagraph: srcPara,
            prevTranslatedParagraph: prevPara,
            nextTranslatedParagraph: nextPara,
            autoCleanable: false
          });
        }
        continue;
      }

      const mixedWords = findMixedInlineWords(
        bodyAfterLeakStrip,
        srcPara,
        glossaryAllowed,
        ignoredTerms,
        globalLowerFreq
      );

      if (mixedWords.length > 0) {
        const id = `${chIdx}:${pIdx}:mixed_inline_word`;
        if (!ignoredIssueIds.has(id)) {
          issues.push({
            id,
            chapterIndex: chIdx,
            chapterTitle,
            paragraphIndex: pIdx,
            kind: 'mixed_inline_word',
            severity: 'warning',
            reason: `句中夹杂疑似未译外文词：${mixedWords.join('、')}`,
            matchedTerms: mixedWords,
            translatedParagraph: trPara,
            sourceParagraph: srcPara,
            prevTranslatedParagraph: prevPara,
            nextTranslatedParagraph: nextPara,
            autoCleanable: false
          });
        }
      }
    }
  }

  return summarizeQualityIssues(issues);
}
