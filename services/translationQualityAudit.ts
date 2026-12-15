import { Chapter } from '../types';
import { GlossaryEntry } from '../utils/glossaryUtils';
import { isChapterNonTranslatable } from '../utils/chapterUtils';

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
}

export interface QualityAuditSummary {
  totalIssues: number;
  protocolLeakCount: number;
  mixedInlineCount: number;
  untranslatedCount: number;
  corruptedCharCount: number;
  autoCleanableCount: number;
  issues: QualityAuditIssue[];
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

    for (let pIdx = 0; pIdx < trParas.length; pIdx++) {
      const trPara = trParas[pIdx];
      const srcPara = pIdx < srcParas.length ? srcParas[pIdx] : '';
      const prevPara = pIdx > 0 ? trParas[pIdx - 1] : undefined;
      const nextPara = pIdx + 1 < trParas.length ? trParas[pIdx + 1] : undefined;

      const leakRes = stripLeakedProtocolTags(trPara, srcPara);
      if (leakRes.removedTags.length > 0) {
        const id = `${chIdx}:${pIdx}:protocol_tag_leak`;
        if (!ignoredIssueIds.has(id)) {
          issues.push({
            id,
            chapterIndex: chIdx,
            chapterTitle: ch.title || ch.fileName,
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
            chapterTitle: ch.title || ch.fileName,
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

      if (!isChineseTarget) continue;

      const bodyAfterLeakStrip = leakRes.cleanedText || trPara;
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
        const id = `${chIdx}:${pIdx}:untranslated_segment`;
        if (!ignoredIssueIds.has(id)) {
          const matchedTerms = isWholeParagraphUntranslated
            ? [bodyAfterLeakStrip.slice(0, 80)]
            : longRuns.slice(0, 3);
          issues.push({
            id,
            chapterIndex: chIdx,
            chapterTitle: ch.title || ch.fileName,
            paragraphIndex: pIdx,
            kind: 'untranslated_segment',
            severity: 'error',
            reason: isWholeParagraphUntranslated
              ? '疑似整段未翻译（原文残留比例过高）'
              : `段落中存在连续未翻译外文片段（${longRuns.length} 处）`,
            matchedTerms,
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
            chapterTitle: ch.title || ch.fileName,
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
    issues
  };
}
