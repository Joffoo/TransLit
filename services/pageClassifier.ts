import {
  Chapter,
  PageCategory,
  PageClassification,
  PageDisposition
} from '../types';
import { parseHtmlDocument, normalizeEpubFilePath } from '../utils/domAdapter';
import { isChapterNonTranslatable } from '../utils/chapterUtils';
import { getCleanElementText } from './domMutationEngine';
import { DecisionModelService, DecisionQuestion } from './decisionModelService';

export interface LightweightPagePayload {
  title: string;
  wordCount: number;
  snippet: string; // Strictly capped at 200 chars: text.slice(0, 200)
}

export interface LightweightAiVerdict {
  category: PageCategory;
  disposition: PageDisposition;
  reason: string;
  confidence?: number;
}

export type LightweightAiClassifier = (
  payload: LightweightPagePayload
) => Promise<LightweightAiVerdict>;

const COPYRIGHT_KEYWORDS = /\b(isbn|copyright\s*©?|all\s+rights\s+reserved|library\s+of\s+congress|cataloging-in-publication|printed\s+in\s+the|first\s+published\s+by|published\s+by\s+[a-z0-9]|版权所有|图书在版编目|cip数据)\b/i;
const COPYRIGHT_TITLE_OR_FILE = /^(copyright|colophon|imprint|legal|rights|cip)(?:[\s_-]|\d|\.)/i;
const PUBLISHER_PROMO_KEYWORDS = /\b(join\s+our\s+mailing\s+list|sign\s+up\s+to\s+receive|thank\s+you\s+for\s+downloading\s+this|click\s+here\s+to\s+sign\s+up|ebook[-\s]?signup)\b/i;
const PUBLISHER_PROMO_FILE = /(signup|recommendpage|newsletter|adcard|buylink)/i;

const TOC_TITLE_OR_FILE = /^(toc|table\s+of\s+contents|contents)(?:$|[\s_-]|\.)/i;
const INDEX_OR_LONGDESC_FILE = /^(index|longdesc)\.(xhtml|html|htm|xml)$/i;

const AMBIGUOUS_TRANSITION_KEYWORDS = /\b(dedication|epigraph|foreword|preface|acknowledgm?ents?|praise\s+for|acclaim\s+for|also\s+by|about\s+the\s+author|appendix|glossary|bibliography|references|works\s+cited|editor'?s?\s+note|introduction|afterword|prologue|epilogue)\b/i;

export class PageClassifier {
  public classifyChaptersLocal(
    chapters: Chapter[],
    footnoteSourceFiles?: Set<string>
  ): Chapter[] {
    const normalizedSourceSet = new Set<string>();
    if (footnoteSourceFiles) {
      for (const f of footnoteSourceFiles) {
        normalizedSourceSet.add(normalizeEpubFilePath(f));
      }
    }

    return chapters.map((ch) => {
      const normFile = normalizeEpubFilePath(ch.fileName);
      const isKnownFnSource = Boolean(
        ch.isFootnoteSource || normalizedSourceSet.has(normFile)
      );
      return this.classifyChapterLocal(ch, isKnownFnSource);
    });
  }

  public classifyChapterLocal(
    chapter: Chapter,
    isKnownFootnoteSource: boolean = false,
    preParsedDoc?: Document,
    isKnownNavDocument: boolean = false
  ): Chapter {
    const doc = preParsedDoc ?? parseHtmlDocument(chapter.content || '');
    const body = doc.body;
    const rawText = (getCleanElementText(body) || chapter.markdown || '')
      .replace(/\s+/g, ' ')
      .trim();
    const wordCount = this.countWords(rawText);
    const lowerTitle = (chapter.title || '').trim().toLowerCase();
    const baseFileName = (chapter.fileName.split('/').pop() || '').toLowerCase();

    if (isKnownFootnoteSource) {
      const classification: PageClassification = {
        category: 'footnote_source',
        disposition: 'system_footnote_source',
        reason: 'Standalone footnote definition page (auto-internalized & 0-Offset protected)',
        stage: 'local_rule',
        confidence: 1.0,
        isSystemProtected: true
      };
      return this.applyClassificationToChapter(chapter, classification);
    }

    if (chapter.isNavDocument || isKnownNavDocument) {
      const classification: PageClassification = {
        category: 'toc',
        disposition: 'system_toc',
        reason: 'EPUB 3 Navigation Document (properties="nav")',
        stage: 'local_rule',
        confidence: 1.0,
        isSystemProtected: true
      };
      return this.applyClassificationToChapter(chapter, classification);
    }

    const hasMedia = Boolean(
      body?.querySelector('img, svg, image, picture, canvas, video')
    );
    const cleanedMediaText = rawText.replace(/^description\s+\d+$/i, '').trim();
    if (hasMedia && cleanedMediaText.length < 30) {
      const classification: PageClassification = {
        category: 'media_only',
        disposition: 'keep_original',
        reason: 'Pure media/illustration page with no narrative text',
        stage: 'local_rule',
        confidence: 0.99
      };
      return this.applyClassificationToChapter(chapter, classification);
    }

    if (this.isDomTocPage(body, lowerTitle, baseFileName, rawText)) {
      const classification: PageClassification = {
        category: 'toc',
        disposition: 'skip',
        reason: 'Inline HTML Table of Contents page',
        stage: 'local_rule',
        confidence: 0.98
      };
      return this.applyClassificationToChapter(chapter, classification);
    }

    if (
      (COPYRIGHT_KEYWORDS.test(rawText) && wordCount < 600) ||
      COPYRIGHT_TITLE_OR_FILE.test(lowerTitle) ||
      COPYRIGHT_TITLE_OR_FILE.test(baseFileName) ||
      (PUBLISHER_PROMO_KEYWORDS.test(rawText) && wordCount < 450) ||
      PUBLISHER_PROMO_FILE.test(baseFileName)
    ) {
      const classification: PageClassification = {
        category: 'copyright',
        disposition: 'skip',
        reason: 'Copyright / CIP / Publisher promotional metadata page',
        stage: 'local_rule',
        confidence: 0.97
      };
      return this.applyClassificationToChapter(chapter, classification);
    }

    if (
      INDEX_OR_LONGDESC_FILE.test(baseFileName) ||
      Boolean(body?.querySelector('[role="doc-index"], [epub\\:type="index"]'))
    ) {
      const classification: PageClassification = {
        category: 'back_matter',
        disposition: 'keep_original',
        reason: 'Book index or accessibility image description reference page',
        stage: 'local_rule',
        confidence: 0.96
      };
      return this.applyClassificationToChapter(chapter, classification);
    }

    const headingText = Array.from(body?.querySelectorAll('h1, h2, h3') || [])
      .map((h) => getCleanElementText(h))
      .join(' ');
    const isTransitionCandidate =
      AMBIGUOUS_TRANSITION_KEYWORDS.test(lowerTitle) ||
      AMBIGUOUS_TRANSITION_KEYWORDS.test(baseFileName) ||
      AMBIGUOUS_TRANSITION_KEYWORDS.test(headingText) ||
      (wordCount > 0 && wordCount < 180 && chapter.index <= 3);

    if (isTransitionCandidate && wordCount < 1500) {
      const isBackRef = /\b(bibliography|references|works\s+cited|index)\b/i.test(
        `${lowerTitle} ${headingText} ${baseFileName}`
      );
      const classification: PageClassification = {
        category: 'ambiguous',
        disposition: isBackRef ? 'keep_original' : 'translate',
        reason: 'Transition page queued for Stage 2 lightweight AI classification',
        stage: 'local_rule',
        confidence: 0.55
      };
      return this.applyClassificationToChapter(chapter, classification);
    }

    const classification: PageClassification = {
      category: 'content',
      disposition: 'translate',
      reason: 'Primary book chapter content',
      stage: 'local_rule',
      confidence: 0.95
    };
    return this.applyClassificationToChapter(chapter, classification);
  }

  public async classifyAmbiguousPagesAi(
    chapters: Chapter[],
    aiClassifier: LightweightAiClassifier,
    onChapterUpdated?: (chapter: Chapter, index: number) => void
  ): Promise<Chapter[]> {
    const updatedChapters = [...chapters];
    const ambiguousIndices: number[] = [];

    for (let idx = 0; idx < updatedChapters.length; idx++) {
      const ch = updatedChapters[idx];
      if (!ch.classification || ch.classification.category !== 'ambiguous') continue;
      if (ch.classification.stage === 'user_override' || ch.isSystemProtected) continue;
      ambiguousIndices.push(idx);
    }

    if (ambiguousIndices.length === 0) return updatedChapters;

    let cursor = 0;
    const workerCount = Math.min(3, ambiguousIndices.length);

    const runWorker = async () => {
      while (cursor < ambiguousIndices.length) {
        const idx = ambiguousIndices[cursor++];
        const ch = updatedChapters[idx];
        const payload = this.buildLightweightPayload(ch);
        try {
          const verdict = await aiClassifier(payload);
          if (
            updatedChapters[idx].classification?.stage === 'user_override' ||
            updatedChapters[idx].isSystemProtected
          ) {
            continue;
          }

          const nextClassification: PageClassification = {
            category: verdict.category,
            disposition: verdict.disposition,
            reason: verdict.reason,
            stage: 'lightweight_ai',
            confidence: verdict.confidence ?? 0.9
          };

          updatedChapters[idx] = this.applyClassificationToChapter(
            updatedChapters[idx],
            nextClassification
          );

          if (onChapterUpdated) {
            onChapterUpdated(updatedChapters[idx], idx);
          }
        } catch {
        }
      }
    };

    await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
    return updatedChapters;
  }

  public async classifyChaptersWithDecisionModel(
    chapters: Chapter[],
    decisionService: Pick<DecisionModelService, 'decide'>,
    onChapterUpdated?: (chapter: Chapter, index: number) => void
  ): Promise<Chapter[]> {
    const updatedChapters = [...chapters];
    const targetIndices: number[] = [];
    const lines: string[] = [];
    const questions: Record<string, DecisionQuestion> = {};

    for (let idx = 0; idx < updatedChapters.length; idx++) {
      const ch = updatedChapters[idx];
      if (this.isProtectedFromDecisionModel(ch)) continue;

      targetIndices.push(idx);
      const doc = parseHtmlDocument(ch.content || '');
      const cleanText = (getCleanElementText(doc.body) || ch.markdown || '')
        .replace(/\s+/g, ' ')
        .trim();
      const hasMedia = /<(?:img|svg|image)\b/i.test(ch.content || '');
      const snippet = cleanText.slice(0, 350);
      const qid = `ch_${idx}`;
      lines.push(
        `[CH_${idx}] file="${ch.fileName}" title="${ch.title || ''}" chars=${cleanText.length} hasMedia=${hasMedia} isFootnoteSource=${Boolean(ch.isFootnoteSource)} snippet="${snippet}"`
      );
      questions[qid] = {
        type: 'choice',
        instructions: `Classify EPUB spine item [CH_${idx}] for a Chinese book translation pipeline.`,
        criteria: {
          translate:
            'Primary book prose, introductions, prefaces, chapters, conclusions, jacket blurbs, or part titles that a Chinese reader wants translated.',
          keep_original:
            'Structural, reference, or media-only pages kept untranslated in the EPUB: cover/title/half-title pages, pure illustration pages, table of contents, bibliography/references, alphabetical book index, or standalone endnote/footnote definition files.',
          skip:
            'Legal/metadata/promotional pages omitted from the translated EPUB: copyright/CIP/imprint pages, publisher promos, or mailing-list ads.'
        }
      };
    }

    if (targetIndices.length === 0) return updatedChapters;

    const result = await decisionService.decide({
      input: lines.join('\n\n'),
      questions
    });

    for (const idx of targetIndices) {
      const ch = updatedChapters[idx];
      if (this.isProtectedFromDecisionModel(ch)) continue;

      const ans = result.answers[`ch_${idx}`];
      if (!ans || ans.type !== 'choice') continue;

      const mapped = this.mapDecisionChoiceToClassification(ch, ans.choice, ans.confidence);
      if (!mapped) continue;

      updatedChapters[idx] = this.applyClassificationToChapter(ch, mapped);
      onChapterUpdated?.(updatedChapters[idx], idx);
    }

    return updatedChapters;
  }

  private isProtectedFromDecisionModel(chapter: Chapter): boolean {
    if (chapter.isFootnoteSource || chapter.classification?.disposition === 'system_footnote_source') {
      return true;
    }
    if (chapter.isNavDocument || chapter.classification?.disposition === 'system_toc') {
      return true;
    }
    if (chapter.classification?.category === 'toc') {
      return true;
    }
    if (chapter.classification?.stage === 'user_override') {
      return true;
    }
    return Boolean(chapter.isSystemProtected);
  }

  private mapDecisionChoiceToClassification(
    chapter: Chapter,
    choice: string,
    confidence: number
  ): PageClassification | null {
    const existingCategory = chapter.classification?.category;
    if (choice === 'translate') {
      return {
        category: existingCategory === 'front_matter' ? 'front_matter' : 'content',
        disposition: 'translate',
        reason: '决策模型判定为需译正文内容',
        stage: 'decision_model',
        confidence
      };
    }
    if (choice === 'keep_original') {
      const category: PageCategory =
        existingCategory === 'media_only'
          ? 'media_only'
          : existingCategory === 'front_matter'
            ? 'front_matter'
            : 'back_matter';
      return {
        category,
        disposition: 'keep_original',
        reason: '决策模型判定为结构/索引/纯图页（保留原文）',
        stage: 'decision_model',
        confidence
      };
    }
    if (choice === 'skip') {
      return {
        category: 'copyright',
        disposition: 'skip',
        reason: '决策模型判定为版权/宣传页（跳过不导出）',
        stage: 'decision_model',
        confidence
      };
    }
    return null;
  }

  public buildLightweightPayload(chapter: Chapter): LightweightPagePayload {
    const doc = parseHtmlDocument(chapter.content || '');
    const rawText = (getCleanElementText(doc.body) || chapter.markdown || '')
      .replace(/\s+/g, ' ')
      .trim();
    return {
      title: chapter.title || chapter.fileName,
      wordCount: this.countWords(rawText),
      snippet: rawText.slice(0, 200)
    };
  }

  public shouldTranslateChapterFootnotes(
    hostChapter: Chapter,
    smartSkip: boolean = true
  ): boolean {
    return !isChapterNonTranslatable(hostChapter, smartSkip);
  }

  public applyClassificationToChapter(
    chapter: Chapter,
    classification: PageClassification
  ): Chapter {
    const isFootnoteSource =
      Boolean(chapter.isFootnoteSource) ||
      classification.category === 'footnote_source' ||
      classification.disposition === 'system_footnote_source';

    const isNavDocument =
      Boolean(chapter.isNavDocument) ||
      classification.disposition === 'system_toc';

    const isSystemProtected = Boolean(
      isFootnoteSource || isNavDocument || classification.isSystemProtected
    );

    let isSkippable = false;
    let isReference = false;

    switch (classification.disposition) {
      case 'skip':
        isSkippable = true;
        isReference = false;
        break;
      case 'keep_original':
      case 'system_toc':
      case 'system_footnote_source':
        isSkippable = false;
        isReference = true;
        break;
      case 'translate':
      default:
        isSkippable = false;
        isReference = false;
        break;
    }

    return {
      ...chapter,
      isFootnoteSource,
      isNavDocument,
      isSystemProtected,
      isSkippable,
      isReference,
      classification: {
        ...classification,
        isSystemProtected
      }
    };
  }

  private isDomTocPage(
    body: HTMLElement | null | undefined,
    lowerTitle: string,
    baseFileName: string,
    rawText: string
  ): boolean {
    if (!body) return false;

    if (
      body.querySelector('nav[epub\\:type="toc"], nav#toc, nav.toc, [role="doc-toc"]')
    ) {
      return true;
    }

    if (TOC_TITLE_OR_FILE.test(lowerTitle) || TOC_TITLE_OR_FILE.test(baseFileName)) {
      return true;
    }

    const links = Array.from(body.querySelectorAll('a[href]'));
    if (links.length >= 4 && rawText.length > 0) {
      const linkTextLen = links.reduce(
        (sum, a) => sum + getCleanElementText(a).trim().length,
        0
      );
      if (linkTextLen / rawText.length > 0.65) {
        return true;
      }
    }

    return false;
  }

  private countWords(text: string): number {
    if (!text) return 0;
    const cjkMatches = text.match(/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/g);
    const cjkCount = cjkMatches ? cjkMatches.length : 0;
    const nonCjkWords = text
      .replace(/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/g, ' ')
      .trim()
      .split(/\s+/)
      .filter(Boolean).length;
    return cjkCount + nonCjkWords;
  }
}
