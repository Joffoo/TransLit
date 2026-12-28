import { Chapter } from '../types';
import { PosteriorChunkInput } from './glossaryUtils';
import { extractFootnoteSlots } from '../services/footnotePool';

export function isFootnoteSourceChapter(
  chapter: Pick<Chapter, 'isFootnoteSource' | 'classification'>
): boolean {
  return Boolean(
    chapter.isFootnoteSource ||
      chapter.classification?.disposition === 'system_footnote_source'
  );
}

export function isNavDocumentChapter(
  chapter: Pick<Chapter, 'isNavDocument' | 'classification'>
): boolean {
  return Boolean(
    chapter.isNavDocument ||
      chapter.classification?.disposition === 'system_toc'
  );
}

export function isChapterEffectivelySkippable(
  chapter: Pick<Chapter, 'isSkippable' | 'isFootnoteSource' | 'isNavDocument' | 'classification'>,
  smartSkip: boolean
): boolean {
  if (isFootnoteSourceChapter(chapter) || isNavDocumentChapter(chapter)) return false;
  if (!chapter.isSkippable) return false;
  if (chapter.classification?.stage === 'user_override') return true;
  return smartSkip;
}

export function isChapterEffectivelyReference(
  chapter: Pick<
    Chapter,
    'isReference' | 'isSkippable' | 'isFootnoteSource' | 'isNavDocument' | 'classification'
  >,
  smartSkip: boolean
): boolean {
  if (isFootnoteSourceChapter(chapter)) return false;
  if (isNavDocumentChapter(chapter)) return true;
  if (isChapterEffectivelySkippable(chapter, smartSkip)) return false;
  if (!chapter.isReference) return false;
  if (chapter.classification?.stage === 'user_override') return true;
  return smartSkip;
}

export function isChapterNonTranslatable(
  chapter: Pick<
    Chapter,
    'isReference' | 'isSkippable' | 'isFootnoteSource' | 'isNavDocument' | 'classification'
  >,
  smartSkip: boolean
): boolean {
  return (
    isFootnoteSourceChapter(chapter) ||
    isNavDocumentChapter(chapter) ||
    isChapterEffectivelySkippable(chapter, smartSkip) ||
    isChapterEffectivelyReference(chapter, smartSkip)
  );
}

export function buildPosteriorTextForChapter(
  chapters: Chapter[],
  currentIndex: number,
  smartSkip: boolean
): string {
  const parts: string[] = [];
  const seenFootnoteKeys = new Set<string>();
  const start = Math.max(0, currentIndex + 1);

  for (let i = start; i < chapters.length; i++) {
    const ch = chapters[i];
    if (!ch || isChapterNonTranslatable(ch, smartSkip)) continue;

    const bodyText = (ch.slottedMarkdown || ch.markdown || '').trim();
    if (bodyText) {
      parts.push(bodyText);
    }

    if (ch.internalizedFootnotes) {
      for (const fnNode of Object.values(ch.internalizedFootnotes)) {
        if (!fnNode?.plainText) continue;
        const dedupeKey = fnNode.key || `${ch.index}:${fnNode.namespaceId || fnNode.originalId}`;
        if (seenFootnoteKeys.has(dedupeKey)) continue;
        seenFootnoteKeys.add(dedupeKey);
        const noteText = fnNode.plainText.trim();
        if (noteText) {
          parts.push(noteText);
        }
      }
    }
  }

  return parts.join('\n');
}

export interface PrecomputedChapterChunks {
  chapterIndex: number;
  chunks: Array<{
    text: string;
    notes: Array<{ dedupeKey: string; text: string }>;
  }>;
}

export function buildPrecomputedBookChunks(
  chaptersList: Chapter[],
  splitChunks: (text: string) => string[],
  options?: {
    startIndex?: number;
    skipNonTranslatable?: boolean;
    smartSkip?: boolean;
  }
): Array<PrecomputedChapterChunks | null> {
  const startIndex = Math.max(0, options?.startIndex ?? 0);
  const skipNonTranslatable = Boolean(options?.skipNonTranslatable);
  const smartSkip = Boolean(options?.smartSkip);

  return chaptersList.map((ch, idx) => {
    if (idx < startIndex || !ch) return null;
    if (skipNonTranslatable && isChapterNonTranslatable(ch, smartSkip)) return null;
    const bodyText = (ch.slottedMarkdown || ch.markdown || '').trim();
    if (!bodyText) return null;
    const chapterIndex = ch.index ?? idx;
    const rawChunks = splitChunks(bodyText);
    const fns = ch.internalizedFootnotes || {};
    return {
      chapterIndex,
      chunks: rawChunks.map((chunk) => {
        const notes: Array<{ dedupeKey: string; text: string }> = [];
        for (const fnId of extractFootnoteSlots(chunk)) {
          const cleanId = fnId.replace(/^fn-/, '');
          const fnNode = fns[cleanId] || fns[fnId] || fns[`fn-${cleanId}`];
          if (!fnNode?.plainText) continue;
          const trimmed = fnNode.plainText.trim();
          if (!trimmed) continue;
          const dedupeKey = fnNode.key || `${chapterIndex}:${fnNode.namespaceId || fnNode.originalId}`;
          notes.push({ dedupeKey, text: trimmed });
        }
        return { text: chunk, notes };
      })
    };
  });
}

export function slicePosteriorChunksFromPrecomputed(
  precomputed: Array<PrecomputedChapterChunks | null>,
  chaptersList: Chapter[],
  currentIndex: number,
  smartSkip: boolean
): PosteriorChunkInput[] {
  const result: PosteriorChunkInput[] = [];
  const seenFootnoteKeys = new Set<string>();
  const start = Math.max(0, currentIndex + 1);
  for (let i = start; i < chaptersList.length; i++) {
    const ch = chaptersList[i];
    if (!ch || isChapterNonTranslatable(ch, smartSkip)) continue;
    const entry = precomputed[i];
    if (!entry) continue;
    for (const chunkItem of entry.chunks) {
      const noteTexts: string[] = [];
      for (const n of chunkItem.notes) {
        if (seenFootnoteKeys.has(n.dedupeKey)) continue;
        seenFootnoteKeys.add(n.dedupeKey);
        noteTexts.push(n.text);
      }
      const combined = noteTexts.length > 0 ? `${chunkItem.text}\n${noteTexts.join('\n')}` : chunkItem.text;
      result.push({ chapterIndex: entry.chapterIndex, text: combined });
    }
  }
  return result;
}

export function buildPosteriorChunksForChapter(
  chapters: Chapter[],
  currentIndex: number,
  smartSkip: boolean,
  splitChunks: (text: string) => string[]
): PosteriorChunkInput[] {
  const startIndex = Math.max(0, currentIndex + 1);
  const precomputed = buildPrecomputedBookChunks(chapters, splitChunks, {
    startIndex,
    skipNonTranslatable: true,
    smartSkip
  });
  return slicePosteriorChunksFromPrecomputed(precomputed, chapters, currentIndex, smartSkip);
}
