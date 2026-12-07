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

export function isChapterEffectivelySkippable(
  chapter: Pick<Chapter, 'isSkippable' | 'isFootnoteSource' | 'classification'>,
  smartSkip: boolean
): boolean {
  if (isFootnoteSourceChapter(chapter)) return false;
  if (!chapter.isSkippable) return false;
  if (chapter.classification?.stage === 'user_override') return true;
  return smartSkip;
}

export function isChapterEffectivelyReference(
  chapter: Pick<
    Chapter,
    'isReference' | 'isSkippable' | 'isFootnoteSource' | 'classification'
  >,
  smartSkip: boolean
): boolean {
  if (isFootnoteSourceChapter(chapter)) return false;
  if (isChapterEffectivelySkippable(chapter, smartSkip)) return false;
  if (!chapter.isReference) return false;
  if (chapter.classification?.stage === 'user_override') return true;
  return smartSkip;
}

export function isChapterNonTranslatable(
  chapter: Pick<
    Chapter,
    'isReference' | 'isSkippable' | 'isFootnoteSource' | 'classification'
  >,
  smartSkip: boolean
): boolean {
  return (
    isFootnoteSourceChapter(chapter) ||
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

export function buildPosteriorChunksForChapter(
  chapters: Chapter[],
  currentIndex: number,
  smartSkip: boolean,
  splitChunks: (text: string) => string[]
): PosteriorChunkInput[] {
  const result: PosteriorChunkInput[] = [];
  const seenFootnoteKeys = new Set<string>();
  const start = Math.max(0, currentIndex + 1);

  for (let i = start; i < chapters.length; i++) {
    const ch = chapters[i];
    if (!ch || isChapterNonTranslatable(ch, smartSkip)) continue;

    const bodyText = (ch.slottedMarkdown || ch.markdown || '').trim();
    if (!bodyText) continue;

    const chapterIndex = ch.index ?? i;
    const chunks = splitChunks(bodyText);
    const fns = ch.internalizedFootnotes || {};

    for (const chunk of chunks) {
      const noteTexts: string[] = [];
      const slotIds = extractFootnoteSlots(chunk);
      for (const fnId of slotIds) {
        const cleanId = fnId.replace(/^fn-/, '');
        const fnNode = fns[cleanId] || fns[fnId] || fns[`fn-${cleanId}`];
        if (!fnNode?.plainText) continue;
        const dedupeKey = fnNode.key || `${chapterIndex}:${fnNode.namespaceId || fnNode.originalId}`;
        if (seenFootnoteKeys.has(dedupeKey)) continue;
        seenFootnoteKeys.add(dedupeKey);
        const trimmed = fnNode.plainText.trim();
        if (trimmed) noteTexts.push(trimmed);
      }
      const combined = noteTexts.length > 0 ? `${chunk}\n${noteTexts.join('\n')}` : chunk;
      result.push({ chapterIndex, text: combined });
    }
  }

  return result;
}
