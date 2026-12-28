import JSZip from 'jszip';
import { unzipSync, zipSync, strToU8 } from 'fflate';
import { marked } from 'marked';
import katex from 'katex';
import {
  convertLatexInTextToSvg,
  convertMathElementsInXhtmlToSvg,
  renderLatexToSvg
} from './mathSvgService';
import { Chapter, FootnoteNode, BilingualMode, BookStyleRoleMap } from '../types';
import {
  parseHtmlDocument,
  parseXmlDocument,
  serializeXmlNode,
  normalizeEpubFilePath,
  resolveRelativeEpubHref
} from '../utils/domAdapter';
import { FootnoteResolver } from './footnoteResolver';
import { PageClassifier } from './pageClassifier';
import {
  encodeFootnoteSlotsForMarkdown,
  extractAllFootnoteSlotIds,
  extractAndStripInlineFootnoteProtocol,
  replaceFootnoteSlotTokens,
  stripFootnoteWireEnvelopes,
  validateAndRepairSlots
} from './footnotePool';
import {
  DomMutationEngine,
  resolveLeafHeadingAnalysis,
  restoreHeadingPrefixesFromSource,
  buildFootnoteAsideHtml,
  getCleanElementText
} from './domMutationEngine';
import {
  CssClassProfile,
  parseEpubCssProfiles,
  applyHetiTextTypography,
  NOTE_ICON_BASE64,
  EPUB3_POPUP_FOOTNOTE_CSS,
  HETI_SERIF_FONT_STACK,
  BILINGUAL_EPUB_CSS,
  CHINESE_TYPOGRAPHY_ENHANCEMENT_CSS,
  buildAdaptiveChineseTypographyCss,
  stripInlineFontFamilyForChineseEpub
} from './epubTypography';
import { detectBookLanguage, LanguageDetectionSource } from './languageDetectionService';

export {
  NOTE_ICON_BASE64,
  EPUB3_POPUP_FOOTNOTE_CSS,
  HETI_SERIF_FONT_STACK,
  BILINGUAL_EPUB_CSS,
  CHINESE_TYPOGRAPHY_ENHANCEMENT_CSS,
  buildAdaptiveChineseTypographyCss,
  stripInlineFontFamilyForChineseEpub
};

const mathExtension = {
  extensions: [
    {
      name: 'blockMath',
      level: 'block',
      start(src: string) {
        return src.indexOf('$$');
      },
      tokenizer(src: string) {
        const rule = /^\$\$([\s\S]*?)\$\$/;
        const match = rule.exec(src);
        if (match) {
          return {
            type: 'blockMath',
            raw: match[0],
            text: match[1].trim()
          };
        }
      },
      renderer(token: any) {
        try {
          return renderLatexToSvg(token.text, true);
        } catch (e) {
          console.warn('MathJax block render error:', e);
          return katex.renderToString(token.text, {
            displayMode: true,
            output: 'mathml',
            throwOnError: false
          });
        }
      }
    },
    {
      name: 'inlineMath',
      level: 'inline',
      start(src: string) {
        return src.indexOf('$');
      },
      tokenizer(src: string) {
        const rule = /^\$(?!\s)([^\s$](?:[^$\n]*?[^\s$])?)\$(?!\d)/;
        const match = rule.exec(src);
        if (match) {
          return {
            type: 'inlineMath',
            raw: match[0],
            text: match[1].trim()
          };
        }
      },
      renderer(token: any) {
        try {
          return renderLatexToSvg(token.text, false);
        } catch {
          return katex.renderToString(token.text, {
            displayMode: false,
            output: 'mathml',
            throwOnError: false
          });
        }
      }
    }
  ]
};

marked.use(mathExtension as any);

const escapeXml = (unsafe: any): string => {
  if (unsafe === null || unsafe === undefined) return '';
  const str = String(unsafe);
  return str.replace(/[<>&'"]/g, (c) => {
    switch (c) {
      case '<':
        return '&lt;';
      case '>':
        return '&gt;';
      case '&':
        return '&amp;';
      case "'":
        return '&apos;';
      case '"':
        return '&quot;';
      default:
        return c;
    }
  });
};

export interface MarkdownBlock {
  type: 'heading' | 'image' | 'hr' | 'code' | 'table' | 'blockquote' | 'list' | 'paragraph';
  content: string;
  level?: number;
  imageSrc?: string;
}

export function splitMarkdownIntoBlocks(markdown: string): MarkdownBlock[] {
  if (!markdown || !markdown.trim()) return [];

  const lines = markdown.split(/\r?\n/);
  const blocks: MarkdownBlock[] = [];
  let currentLines: string[] = [];
  let currentType: MarkdownBlock['type'] | null = null;
  let inFencedCode = false;

  const flush = () => {
    if (currentLines.length === 0) return;
    const text = currentLines.join('\n').trim();
    if (text) {
      blocks.push(classifyBlock(text, currentType));
    }
    currentLines = [];
    currentType = null;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();

    if (/^```/.test(trimmed)) {
      if (inFencedCode) {
        currentLines.push(line);
        inFencedCode = false;
        flush();
        continue;
      } else {
        flush();
        inFencedCode = true;
        currentType = 'code';
        currentLines.push(line);
        continue;
      }
    }

    if (inFencedCode) {
      currentLines.push(line);
      continue;
    }

    if (!trimmed) {
      flush();
      continue;
    }

    if (/^#{1,6}\s+/.test(trimmed)) {
      flush();
      blocks.push(classifyBlock(trimmed, 'heading'));
      continue;
    }

    if (/^(\*{3,}|-{3,}|_{3,})$/.test(trimmed)) {
      flush();
      blocks.push({ type: 'hr', content: trimmed });
      continue;
    }

    if (/^!\[.*?\]\(.*?\)$/.test(trimmed) || /^<img\b[^>]*\/?>$/i.test(trimmed)) {
      flush();
      blocks.push(classifyBlock(trimmed, 'image'));
      continue;
    }

    if (/^\|/.test(trimmed)) {
      if (currentType !== 'table') {
        flush();
        currentType = 'table';
      }
      currentLines.push(line);
      continue;
    }

    if (/^>/.test(trimmed)) {
      if (currentType !== 'blockquote') {
        flush();
        currentType = 'blockquote';
      }
      currentLines.push(line);
      continue;
    }

    if (/^([-*+]|\d+[.)])\s+/.test(trimmed)) {
      if (currentType !== 'list') {
        flush();
        currentType = 'list';
      }
      currentLines.push(line);
      continue;
    }

    if (currentType === null) {
      currentType = 'paragraph';
    } else if (currentType !== 'paragraph') {
      flush();
      currentType = 'paragraph';
    }
    currentLines.push(line);
  }

  flush();
  return blocks;
}

function classifyBlock(text: string, suggestedType: MarkdownBlock['type'] | null): MarkdownBlock {
  const trimmed = text.trim();
  const headingMatch = trimmed.match(/^(#{1,6})\s+(.+)$/);
  if (headingMatch) {
    return {
      type: 'heading',
      content: trimmed,
      level: headingMatch[1].length
    };
  }
  const imgMatch =
    trimmed.match(/^!\[(.*?)\]\((.+?)\)$/) ||
    trimmed.match(/<img\b[^>]*src=["']([^"']+)["'][^>]*\/?>/i);
  if (imgMatch) {
    return {
      type: 'image',
      content: trimmed,
      imageSrc: imgMatch[2] || imgMatch[1]
    };
  }
  if (/^(\*{3,}|-{3,}|_{3,})$/.test(trimmed)) {
    return { type: 'hr', content: trimmed };
  }
  if (trimmed.startsWith('```')) {
    return { type: 'code', content: trimmed };
  }
  if (suggestedType === 'table' || trimmed.startsWith('|')) {
    return { type: 'table', content: trimmed };
  }
  if (suggestedType === 'blockquote' || trimmed.startsWith('>')) {
    return { type: 'blockquote', content: trimmed };
  }
  if (suggestedType === 'list' || /^([-*+]|\d+[.)])\s+/.test(trimmed)) {
    return { type: 'list', content: trimmed };
  }
  return { type: 'paragraph', content: trimmed };
}

export interface BilingualPair {
  type: MarkdownBlock['type'];
  sourceContent?: string;
  targetContent?: string;
  level?: number;
  imageSrc?: string;
}

function extractBlockFootnoteSlotIds(content: string): string[] {
  return extractAllFootnoteSlotIds(content);
}

function computePairCostPrecomputed(
  sBlocks: MarkdownBlock[],
  tBlocks: MarkdownBlock[],
  sSlotsArr: string[][],
  tSlotsArr: string[][],
  sStart: number,
  sCount: number,
  tStart: number,
  tCount: number
): number {
  if (sCount > 0 && tCount === 0) {
    const t0 = sBlocks[sStart].type;
    return t0 === 'image' || t0 === 'hr' ? 0.5 : 25.0;
  }

  if (sCount === 0 && tCount > 0) {
    const t0 = tBlocks[tStart].type;
    return t0 === 'image' || t0 === 'hr' ? 0.5 : 25.0;
  }

  if (sCount > 0 && tCount > 0) {
    const sFirst = sBlocks[sStart];
    const tFirst = tBlocks[tStart];
    const sType = sFirst.type;
    const tType = tFirst.type;

    if (sType === 'image' && tType === 'image') return 0;
    if (sType === 'hr' && tType === 'hr') return 0;

    if ((sType === 'image' || sType === 'hr') !== (tType === 'image' || tType === 'hr')) {
      return 1000.0;
    }

    let cost = 0;

    let hasHeading = sType === 'heading' || tType === 'heading';
    if (!hasHeading && sCount === 2 && sBlocks[sStart + 1].type === 'heading') hasHeading = true;
    if (!hasHeading && tCount === 2 && tBlocks[tStart + 1].type === 'heading') hasHeading = true;

    if (hasHeading) {
      if (sCount === 1 && tCount === 1) {
        if (sType === 'heading' && tType === 'heading') {
          let hCost = -40.0;
          if (sFirst.level === tFirst.level) hCost -= 10.0;
          return hCost;
        }
        const tTrimmed = tFirst.content.trim();
        if (
          sType === 'heading' &&
          tType === 'paragraph' &&
          !tFirst.content.includes('\n') &&
          tTrimmed.length <= 100 &&
          tTrimmed.length <= sFirst.content.length * 3 + 30
        ) {
          const sLen = sFirst.content.replace(/^#+\s*/, '').length;
          const tLen = tTrimmed.length;
          const diff = Math.abs(sLen - tLen * 1.8) / Math.max(sLen, 8);
          return -20.0 + Math.min(diff * 4, 10.0);
        }
      }
      return 1000.0;
    }

    const isProse = (type: string) => type === 'paragraph' || type === 'blockquote';
    if (sType !== tType) {
      cost += isProse(sType) && isProse(tType) ? 1.5 : 10.0;
    }

    const s0Slots = sSlotsArr[sStart];
    const s1Slots = sCount === 2 ? sSlotsArr[sStart + 1] : undefined;
    const t0Slots = tSlotsArr[tStart];
    const t1Slots = tCount === 2 ? tSlotsArr[tStart + 1] : undefined;
    if ((s0Slots.length > 0 || (s1Slots && s1Slots.length > 0)) && (t0Slots.length > 0 || (t1Slots && t1Slots.length > 0))) {
      let sharedSlots = 0;
      if (sCount === 1 && tCount === 1) {
        for (let a = 0; a < s0Slots.length; a++) {
          if (t0Slots.includes(s0Slots[a])) sharedSlots++;
        }
      } else {
        const sSet = new Set<string>(s0Slots);
        if (s1Slots) {
          for (let a = 0; a < s1Slots.length; a++) sSet.add(s1Slots[a]);
        }
        const tSet = new Set<string>(t0Slots);
        if (t1Slots) {
          for (let a = 0; a < t1Slots.length; a++) tSet.add(t1Slots[a]);
        }
        for (const slot of sSet) {
          if (tSet.has(slot)) sharedSlots++;
        }
      }
      if (sharedSlots > 0) {
        cost -= sharedSlots * 35.0;
      }
    }

    const sLen = sFirst.content.length + (sCount === 2 ? sBlocks[sStart + 1].content.length : 0);
    const tLen = tFirst.content.length + (tCount === 2 ? tBlocks[tStart + 1].content.length : 0);
    const diff = Math.abs(sLen - tLen * 1.8) / Math.max(sLen, 15);
    cost += Math.min(diff * 6, 20.0);

    if (sCount === 1 && tCount === 1) {
      cost -= 5.0;
    } else if (sCount > 1 || tCount > 1) {
      cost += 12.0;
    }

    return cost;
  }

  return 1000.0;
}

export function alignMarkdownBlocks(
  sourceBlocks: MarkdownBlock[],
  targetBlocks: MarkdownBlock[]
): BilingualPair[] {
  const N = sourceBlocks.length;
  const M = targetBlocks.length;

  if (N === 0 && M === 0) return [];
  if (N === 0) {
    return targetBlocks.map((b) => ({
      type: b.type,
      targetContent: b.content,
      level: b.level,
      imageSrc: b.imageSrc
    }));
  }
  if (M === 0) {
    return sourceBlocks.map((b) => ({
      type: b.type,
      sourceContent: b.content,
      level: b.level,
      imageSrc: b.imageSrc
    }));
  }

  const sSlotsArr: string[][] = new Array(N);
  for (let i = 0; i < N; i++) {
    sSlotsArr[i] = extractBlockFootnoteSlotIds(sourceBlocks[i].content);
  }
  const tSlotsArr: string[][] = new Array(M);
  for (let j = 0; j < M; j++) {
    tSlotsArr[j] = extractBlockFootnoteSlotIds(targetBlocks[j].content);
  }

  const cols = M + 1;
  const totalStates = (N + 1) * cols;
  const dpCost = new Float64Array(totalStates).fill(Infinity);
  const dpPrevI = new Int32Array(totalStates).fill(-1);
  const dpPrevJ = new Int32Array(totalStates).fill(-1);
  const dpSCount = new Uint8Array(totalStates);
  const dpTCount = new Uint8Array(totalStates);
  dpCost[0] = 0;

  const useBand = N > 64 && M > 64;
  const halfBand = useBand ? Math.max(48, Math.abs(N - M) + 24) : M;

  for (let i = 0; i <= N; i++) {
    const rowOffset = i * cols;
    const center = useBand ? Math.floor((i * M) / N) : 0;
    const jMin = useBand ? Math.max(0, center - halfBand) : 0;
    const jMax = useBand ? Math.min(M, center + halfBand) : M;

    for (let j = jMin; j <= jMax; j++) {
      const currentCost = dpCost[rowOffset + j];
      if (currentCost === Infinity) continue;

      if (i + 1 <= N && j + 1 <= M) {
        const c = currentCost + computePairCostPrecomputed(sourceBlocks, targetBlocks, sSlotsArr, tSlotsArr, i, 1, j, 1);
        const nextIdx = (i + 1) * cols + (j + 1);
        if (c < dpCost[nextIdx]) {
          dpCost[nextIdx] = c;
          dpPrevI[nextIdx] = i;
          dpPrevJ[nextIdx] = j;
          dpSCount[nextIdx] = 1;
          dpTCount[nextIdx] = 1;
        }
      }

      if (i + 1 <= N && j + 2 <= M) {
        const c = currentCost + computePairCostPrecomputed(sourceBlocks, targetBlocks, sSlotsArr, tSlotsArr, i, 1, j, 2);
        const nextIdx = (i + 1) * cols + (j + 2);
        if (c < dpCost[nextIdx]) {
          dpCost[nextIdx] = c;
          dpPrevI[nextIdx] = i;
          dpPrevJ[nextIdx] = j;
          dpSCount[nextIdx] = 1;
          dpTCount[nextIdx] = 2;
        }
      }

      if (i + 2 <= N && j + 1 <= M) {
        const c = currentCost + computePairCostPrecomputed(sourceBlocks, targetBlocks, sSlotsArr, tSlotsArr, i, 2, j, 1);
        const nextIdx = (i + 2) * cols + (j + 1);
        if (c < dpCost[nextIdx]) {
          dpCost[nextIdx] = c;
          dpPrevI[nextIdx] = i;
          dpPrevJ[nextIdx] = j;
          dpSCount[nextIdx] = 2;
          dpTCount[nextIdx] = 1;
        }
      }

      if (i + 1 <= N) {
        const c = currentCost + computePairCostPrecomputed(sourceBlocks, targetBlocks, sSlotsArr, tSlotsArr, i, 1, j, 0);
        const nextIdx = (i + 1) * cols + j;
        if (c < dpCost[nextIdx]) {
          dpCost[nextIdx] = c;
          dpPrevI[nextIdx] = i;
          dpPrevJ[nextIdx] = j;
          dpSCount[nextIdx] = 1;
          dpTCount[nextIdx] = 0;
        }
      }

      if (j + 1 <= M) {
        const c = currentCost + computePairCostPrecomputed(sourceBlocks, targetBlocks, sSlotsArr, tSlotsArr, i, 0, j, 1);
        const nextIdx = rowOffset + (j + 1);
        if (c < dpCost[nextIdx]) {
          dpCost[nextIdx] = c;
          dpPrevI[nextIdx] = i;
          dpPrevJ[nextIdx] = j;
          dpSCount[nextIdx] = 0;
          dpTCount[nextIdx] = 1;
        }
      }
    }
  }

  const pairs: BilingualPair[] = [];
  let currI = N;
  let currJ = M;

  while (currI > 0 || currJ > 0) {
    const stateIdx = currI * cols + currJ;
    const prevI = dpPrevI[stateIdx];
    const prevJ = dpPrevJ[stateIdx];
    const sCount = dpSCount[stateIdx];
    const tCount = dpTCount[stateIdx];

    if (sCount > 0 && tCount > 0) {
      const sSlice = sourceBlocks.slice(prevI, prevI + sCount);
      const tSlice = targetBlocks.slice(prevJ, prevJ + tCount);
      const sText = sSlice.map((b) => b.content).join('\n\n');
      let tText = tSlice.map((b) => b.content).join('\n\n');
      const mainType = sSlice[0].type;
      const level = sSlice[0].level || tSlice[0].level;
      if (
        mainType === 'heading' &&
        sSlice.length === 1 &&
        tSlice.length === 1 &&
        !/^#{1,6}\s/.test(tText.trim())
      ) {
        tText = `${'#'.repeat(level || 1)} ${tText.trim()}`;
      }
      const imageSrc = sSlice[0].imageSrc || tSlice[0].imageSrc;
      pairs.push({
        type: mainType,
        sourceContent: sText,
        targetContent: tText,
        level,
        imageSrc
      });
    } else if (sCount > 0) {
      const sSlice = sourceBlocks.slice(prevI, prevI + sCount);
      pairs.push({
        type: sSlice[0].type,
        sourceContent: sSlice.map((b) => b.content).join('\n\n'),
        level: sSlice[0].level,
        imageSrc: sSlice[0].imageSrc
      });
    } else if (tCount > 0) {
      const tSlice = targetBlocks.slice(prevJ, prevJ + tCount);
      pairs.push({
        type: tSlice[0].type,
        targetContent: tSlice.map((b) => b.content).join('\n\n'),
        level: tSlice[0].level,
        imageSrc: tSlice[0].imageSrc
      });
    }

    currI = prevI;
    currJ = prevJ;
  }

  pairs.reverse();
  return pairs;
}

export class EpubService {
  private footnoteResolver = new FootnoteResolver();
  private pageClassifier = new PageClassifier();
  private domMutationEngine = new DomMutationEngine();

  public refreshChapterPayloadIfNeeded(
    chapter: Chapter,
    cssProfiles?: Map<string, CssClassProfile>,
    bookStyleRoles?: BookStyleRoleMap
  ): boolean {
    if (!chapter.content) return false;
    const combinedMarkdown = `${chapter.markdown || ''}\n${chapter.slottedMarkdown || ''}`;
    const hasLegacyArtifacts =
      /!\[.*?\]\(.*?\)|<img\b|<ruby\b|<rt\b|<\/?(?:hgroup|h[1-6]|p|div|section|article|aside|header|footer|nav|figure|figcaption|blockquote|ul|ol|li|dl|dt|dd|table|tr|td|th|pre|details|summary|address|main|center|wbr|pagebreak)\b|^[ \t]*>+|>>+/im.test(
        combinedMarkdown
      );
    if (hasLegacyArtifacts) {
      const res = this.domMutationEngine.extractTranslatablePayload(
        chapter.content,
        chapter.internalizedFootnotes,
        cssProfiles,
        bookStyleRoles
      );
      if (res.payloadText) {
        chapter.markdown = res.payloadText;
        chapter.slottedMarkdown = res.payloadText;
        return true;
      }
    }
    return false;
  }

  async parseEpub(file: File | Blob | ArrayBuffer | Uint8Array): Promise<{
    chapters: Chapter[];
    images: Record<string, Blob>;
    coverPath?: string;
    opfPath: string;
    opfDir: string;
    cssFiles: string[];
    cssContents: string[];
    detectedLanguage: string;
    detectedLanguageSource: LanguageDetectionSource;
  }> {
    let inputBytes: Uint8Array;
    if (file instanceof Uint8Array) {
      inputBytes = file;
    } else if (file instanceof ArrayBuffer) {
      inputBytes = new Uint8Array(file);
    } else {
      inputBytes = new Uint8Array(await (file as Blob).arrayBuffer());
    }

    const unzipped = unzipSync(inputBytes);
    const utf8Decoder = new TextDecoder('utf-8');
    const getEntryBytes = (entryPath: string): Uint8Array | undefined => {
      if (!entryPath || entryPath.endsWith('/')) return undefined;
      return unzipped[entryPath];
    };
    const readEntryText = (entryPath: string): string | undefined => {
      const raw = getEntryBytes(entryPath);
      return raw ? utf8Decoder.decode(raw) : undefined;
    };

    const containerXml = readEntryText('META-INF/container.xml');
    if (!containerXml) throw new Error('Invalid EPUB: Missing META-INF/container.xml');

    const containerDoc = parseXmlDocument(containerXml);
    const rootfileNode = containerDoc.querySelector('rootfile');

    if (!rootfileNode) throw new Error('Invalid EPUB: Missing rootfile in container.xml');
    const opfPath = rootfileNode.getAttribute('full-path');
    if (!opfPath) throw new Error('Invalid EPUB: rootfile missing full-path');

    const opfXml = readEntryText(opfPath);
    if (opfXml === undefined) throw new Error(`Invalid EPUB: OPF file not found at ${opfPath}`);

    const opfDoc = parseXmlDocument(opfXml);

    const opfLanguage =
      opfDoc.getElementsByTagNameNS('*', 'language')[0]?.textContent?.trim() ||
      opfDoc.querySelector('language')?.textContent?.trim();

    const opfDir = opfPath.substring(0, opfPath.lastIndexOf('/') + 1);

    const manifestItems = Array.from(opfDoc.querySelectorAll('manifest > item')).reduce(
      (acc, item) => {
        acc[item.getAttribute('id')!] = item.getAttribute('href')!;
        return acc;
      },
      {} as Record<string, string>
    );

    let cssFiles = Array.from(
      opfDoc.querySelectorAll("manifest > item[media-type='text/css']")
    ).map((item) => opfDir + item.getAttribute('href')!);

    if (cssFiles.length === 0) {
      cssFiles = Object.keys(unzipped).filter((p) => !p.endsWith('/') && /\.css$/i.test(p));
    }

    const rawCssTexts: string[] = [];
    for (const cssPath of cssFiles) {
      const cssText = readEntryText(cssPath);
      if (cssText !== undefined) {
        rawCssTexts.push(cssText);
      }
    }
    const cssProfiles = parseEpubCssProfiles(rawCssTexts);

    const tocMap: Record<string, string> = {};
    const spine = opfDoc.querySelector('spine');
    const tocId = spine?.getAttribute('toc');

    if (tocId && manifestItems[tocId]) {
      const ncxRelPath = manifestItems[tocId];
      const ncxXml = readEntryText(opfDir + ncxRelPath);
      if (ncxXml !== undefined) {
        const ncxDoc = parseXmlDocument(ncxXml);
        const navPoints = ncxDoc.querySelectorAll('navPoint');
        navPoints.forEach((point) => {
          const label = point.querySelector('navLabel > text')?.textContent?.trim();
          const src = point.querySelector('content')?.getAttribute('src');
          if (label && src) {
            const rawHref = src.split('#')[0];
            const resolvedHref = resolveRelativeEpubHref(ncxRelPath, rawHref).filePath || normalizeEpubFilePath(rawHref);
            if (resolvedHref && !tocMap[resolvedHref]) tocMap[resolvedHref] = label;
          }
        });
      }
    }

    const navFilePaths = new Set<string>();
    for (const item of Array.from(opfDoc.querySelectorAll('*'))) {
      if (item.localName === 'item') {
        const props = item.getAttribute('properties');
        const href = item.getAttribute('href');
        if (href && props && props.split(/\s+/).includes('nav')) {
          navFilePaths.add(normalizeEpubFilePath(href));
        }
      }
    }

    const navItem = opfDoc.querySelector('manifest > item[properties~="nav"]');
    if (navItem) {
      const navHref = navItem.getAttribute('href');
      if (navHref) {
        navFilePaths.add(normalizeEpubFilePath(navHref));
        const navHtml = readEntryText(opfDir + navHref);
        if (navHtml !== undefined) {
          const navDoc = parseHtmlDocument(navHtml);
          const links = navDoc.querySelectorAll('nav[epub\\:type~="toc"] a, nav[role="doc-toc"] a, nav#toc a');
          links.forEach((a) => {
            const label = getCleanElementText(a).trim();
            const src = a.getAttribute('href');
            if (label && src) {
              const rawHref = src.split('#')[0];
              const resolvedHref = resolveRelativeEpubHref(navHref, rawHref).filePath || normalizeEpubFilePath(rawHref);
              if (resolvedHref && !tocMap[resolvedHref]) tocMap[resolvedHref] = label;
            }
          });
        }
      }
    }

    const spineRefs = Array.from(opfDoc.querySelectorAll('spine > itemref'));

    let coverId = opfDoc.querySelector('meta[name="cover"]')?.getAttribute('content');

    if (!coverId) {
      const coverItem = opfDoc.querySelector('manifest > item[properties~="cover-image"]');
      if (coverItem) {
        coverId = coverItem.getAttribute('id');
      }
    }

    let coverPath: string | undefined = undefined;
    if (coverId && manifestItems[coverId]) {
      coverPath = opfDir + manifestItems[coverId];
    }

    const chapters: Chapter[] = [];
    const images: Record<string, Blob> = {};

    const getImageMimeType = (p: string): string => {
      const lower = p.toLowerCase();
      if (lower.endsWith('.png')) return 'image/png';
      if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
      if (lower.endsWith('.gif')) return 'image/gif';
      if (lower.endsWith('.svg')) return 'image/svg+xml';
      if (lower.endsWith('.webp')) return 'image/webp';
      return 'application/octet-stream';
    };

    for (const [entryPath, entryBytes] of Object.entries(unzipped)) {
      if (!entryPath.endsWith('/') && /\.(png|jpe?g|gif|svg|webp)$/i.test(entryPath)) {
        images[entryPath] = new Blob([entryBytes.slice()], { type: getImageMimeType(entryPath) });
      }
    }

    const allXhtmlFiles: Record<string, string> = {};
    const spineHrefs: string[] = [];

    for (const ref of spineRefs) {
      const id = ref.getAttribute('idref');
      if (!id || !manifestItems[id]) continue;
      const href = manifestItems[id];
      const htmlContent = readEntryText(opfDir + href);
      if (htmlContent !== undefined) {
        const norm = normalizeEpubFilePath(href);
        allXhtmlFiles[norm] = htmlContent;
        spineHrefs.push(norm);
      }
    }

    for (const [, href] of Object.entries(manifestItems)) {
      if (/\.(xhtml|html|htm|xml)$/i.test(href)) {
        const normHref = normalizeEpubFilePath(href);
        if (!allXhtmlFiles[normHref]) {
          const htmlContent = readEntryText(opfDir + href);
          if (htmlContent !== undefined) {
            allXhtmlFiles[normHref] = htmlContent;
          }
        }
      }
    }

    const footnoteResolution = this.footnoteResolver.resolveAll(allXhtmlFiles, spineHrefs);
    const isBrowserEnv = typeof window !== 'undefined' && typeof performance !== 'undefined';
    let lastYieldAt = isBrowserEnv ? performance.now() : 0;

    const isGarbageTitle = (raw: string) => {
      if (!raw) return true;
      const systemPattern =
        /^(part|page|item|file|xhtml|html|untitled|chapter|section|p|id|img|image|text|body|nav)\s?_?\d*$/i;
      const isSlugOrCode =
        /^[a-z0-9]+[_-][a-z0-9_-]*$/i.test(raw) || /^[a-z]+\d+$/i.test(raw);
      const isFileFormat =
        raw.toLowerCase().includes('.xhtml') || raw.toLowerCase().includes('.html');
      const isJustNumbers = /^\d+$/.test(raw);
      return (systemPattern.test(raw) || isSlugOrCode || isFileFormat || isJustNumbers) && raw.length < 20;
    };

    for (const ref of spineRefs) {
      if (isBrowserEnv && performance.now() - lastYieldAt > 24) {
        await new Promise((resolve) => setTimeout(resolve, 0));
        lastYieldAt = performance.now();
      }

      const id = ref.getAttribute('idref');
      if (!id || !manifestItems[id]) continue;

      const href = manifestItems[id];
      const normHref = normalizeEpubFilePath(href);
      const htmlContent = allXhtmlFiles[normHref];
      if (!htmlContent) continue;

      const chapterRes = footnoteResolution.chapters[normHref];
      const effectiveHtml = chapterRes ? chapterRes.html : htmlContent;
      const doc = parseHtmlDocument(effectiveHtml);

      let title = '';
      let isTocPoint = false;

      if (tocMap[href] || tocMap[normHref]) {
        title = tocMap[href] || tocMap[normHref];
        isTocPoint = true;
      }

      if (!title) {
        const headings = doc.querySelectorAll('h1, h2, h3');
        if (headings.length > 0) {
          const headTitle = getCleanElementText(headings[0]).replace(/[\s\u00a0]+/g, ' ').trim();
          if (!isGarbageTitle(headTitle)) {
            title = headTitle;
          }
        }

        if (!title) {
          const pseudoHeadingEl = doc.querySelector(
            '.top, .top-int, .part-title, .fm-title, .bm-title1a, .bm-title, .sec1-titlea, .book-title, .halftitle, .half-title, .chap-title, .h1, .h2'
          );
          const pseudoHeading = getCleanElementText(pseudoHeadingEl)
            .replace(/\s+/g, ' ')
            .trim();
          if (pseudoHeading && !isGarbageTitle(pseudoHeading)) {
            title = pseudoHeading;
          }
        }

        if (!title && cssProfiles.size > 0 && doc.body) {
          const candidateNodes = this.domMutationEngine
            .collectTranslatableLeafElements(doc.body, cssProfiles)
            .slice(0, 15);
          const headingAnalysis = resolveLeafHeadingAnalysis(candidateNodes, cssProfiles);
          for (const cand of candidateNodes) {
            if ((headingAnalysis.headingLevels.get(cand) || 0) > 0) {
              const candTitle = getCleanElementText(cand).replace(/\s+/g, ' ').trim();
              if (candTitle && !isGarbageTitle(candTitle)) {
                title = candTitle;
                break;
              }
            }
          }
        }

        if (!title) {
          const ariaLabel = doc
            .querySelector('section[aria-label], aside[aria-label], nav[aria-label]')
            ?.getAttribute('aria-label')
            ?.trim();
          if (ariaLabel && !isGarbageTitle(ariaLabel)) {
            title = ariaLabel;
          }
        }

        if (!title) {
          const docTitle = doc.querySelector('title')?.textContent?.trim() || '';
          if (docTitle && !isGarbageTitle(docTitle)) {
            title = docTitle;
          }
        }
      }

      if (!title) {
        const firstP = doc.querySelector('p')?.textContent?.trim().replace(/\s+/g, ' ') || '';
        if (firstP && firstP.length >= 3 && firstP.length <= 40) {
          title = firstP;
        } else {
          title = chapters.length === 0 ? 'Front Matter' : `Section ${chapters.length + 1}`;
        }
      }

      const internalizedNotes = chapterRes ? chapterRes.internalizedFootnotes : {};
      const isFootnoteSource = footnoteResolution.footnoteSourceFiles.has(normHref);
      const isNavDocument = navFilePaths.has(normHref);
      const rawChapter: Chapter = {
        id,
        index: chapters.length,
        fileName: href,
        title,
        content: effectiveHtml,
        markdown: '',
        slottedMarkdown: '',
        isTocPoint,
        isNavDocument,
        isFootnoteSource,
        isSystemProtected: isFootnoteSource || isNavDocument,
        internalizedFootnotes: internalizedNotes
      };
      const classified = this.pageClassifier.classifyChapterLocal(
        rawChapter,
        isFootnoteSource,
        doc,
        isNavDocument
      );
      const domExtraction = this.domMutationEngine.extractTranslatablePayloadFromDoc(
        doc,
        internalizedNotes,
        cssProfiles
      );
      const markdown = domExtraction.payloadText || '';
      classified.markdown = markdown;
      classified.slottedMarkdown = markdown;
      chapters.push(classified);
    }

    const detected = detectBookLanguage(chapters, opfLanguage);

    return {
      chapters,
      images,
      coverPath,
      opfPath,
      opfDir,
      cssFiles,
      cssContents: rawCssTexts,
      detectedLanguage: detected.language,
      detectedLanguageSource: detected.source
    };
  }

  public async renderBilingualChapterEpub3Html(
    markdownContent: string,
    internalizedFootnotes: Record<string, FootnoteNode> = {},
    translatedFootnotes: Record<string, string> = {},
    sourceMarkdownWithSlots?: string,
    bilingualMode: BilingualMode = 'source_first',
    wereadMode: boolean = false,
    imagesRelPath: string = 'Images/'
  ): Promise<string> {
    const strippedTarget = extractAndStripInlineFootnoteProtocol(markdownContent || '', {
      existingFootnotes: translatedFootnotes,
      knownFootnoteIds: Object.keys(internalizedFootnotes)
    });
    const inlineTranslatedNotes: Record<string, string> = strippedTarget.footnotes;
    let targetContent = strippedTarget.cleanedText;
    let sourceContent = stripFootnoteWireEnvelopes(sourceMarkdownWithSlots || '');

    if (sourceContent) {
      const repaired = validateAndRepairSlots(sourceContent, targetContent);
      targetContent = repaired.repairedText;
      targetContent = restoreHeadingPrefixesFromSource(sourceContent, targetContent);
    }

    targetContent = encodeFootnoteSlotsForMarkdown(targetContent);
    sourceContent = encodeFootnoteSlotsForMarkdown(sourceContent);

    if (!sourceContent.trim() || sourceContent.trim() === targetContent.trim()) {
      return this.renderChapterEpub3Html(
        targetContent,
        internalizedFootnotes,
        inlineTranslatedNotes,
        undefined,
        'none',
        wereadMode,
        imagesRelPath
      );
    }

    const sourceBlocks = splitMarkdownIntoBlocks(sourceContent);
    const targetBlocks = splitMarkdownIntoBlocks(targetContent);
    const pairs = alignMarkdownBlocks(sourceBlocks, targetBlocks);

    const htmlParts: string[] = [];

    const orderedIds: string[] = [];
    const idToDisplayNumber = new Map<string, number>();
    const idCitationCount = new Map<string, number>();

    const hasBackingFootnote = (id: string): boolean => {
      const text =
        inlineTranslatedNotes[id] ||
        inlineTranslatedNotes[`fn-${id}`] ||
        internalizedFootnotes[id]?.plainText ||
        internalizedFootnotes[`fn-${id}`]?.plainText ||
        '';
      return text.trim().length > 0;
    };

    const getDisplayNum = (id: string) => {
      let num = idToDisplayNumber.get(id);
      if (!num) {
        num = orderedIds.length + 1;
        idToDisplayNumber.set(id, num);
        orderedIds.push(id);
      }
      return num;
    };

    const replaceSourceSlot = (htmlText: string) => {
      return replaceFootnoteSlotTokens(
        htmlText,
        (id) => {
          if (!hasBackingFootnote(id)) {
            return '';
          }
          const displayNum = getDisplayNum(id);

          const prevCount = idCitationCount.get(`src-${id}`) || 0;
          idCitationCount.set(`src-${id}`, prevCount + 1);
          const refIdAttr = prevCount === 0 ? `fnref-src-${id}` : `fnref-src-${id}-${prevCount + 1}`;

          if (wereadMode) {
            const rawNoteText =
              internalizedFootnotes[id]?.plainText ||
              internalizedFootnotes[`fn-${id}`]?.plainText ||
              inlineTranslatedNotes[id] ||
              '';
            const cleanAlt = escapeXml(rawNoteText.replace(/\s+/g, ' ').trim());
            return `<a id="${refIdAttr}" href="#fn-src-${id}" epub:type="noteref" class="noteref duokan-footnote footnote" data-num="${displayNum}"><img class="qqreader-footnote" src="${imagesRelPath}note.png" alt="${cleanAlt}"/></a>`;
          }

          return `<a id="${refIdAttr}" href="#fn-src-${id}" epub:type="noteref" class="noteref duokan-footnote footnote" data-num="${displayNum}"><sup>[${displayNum}]</sup></a>`;
        },
        { includeOpaqueSlots: false }
      );
    };

    const replaceTargetSlot = (htmlText: string) => {
      return replaceFootnoteSlotTokens(
        htmlText,
        (id) => {
          if (!hasBackingFootnote(id)) {
            return '';
          }
          const displayNum = getDisplayNum(id);

          const prevCount = idCitationCount.get(`tgt-${id}`) || 0;
          idCitationCount.set(`tgt-${id}`, prevCount + 1);
          const refIdAttr = prevCount === 0 ? `fnref-${id}` : `fnref-${id}-${prevCount + 1}`;

          if (wereadMode) {
            const rawNoteText =
              inlineTranslatedNotes[id] ||
              inlineTranslatedNotes[`fn-${id}`] ||
              internalizedFootnotes[id]?.plainText ||
              internalizedFootnotes[`fn-${id}`]?.plainText ||
              '';
            const cleanAlt = escapeXml(rawNoteText.replace(/\s+/g, ' ').trim());
            return `<a id="${refIdAttr}" href="#fn-${id}" epub:type="noteref" class="noteref duokan-footnote footnote" data-num="${displayNum}"><img class="qqreader-footnote" src="${imagesRelPath}note.png" alt="${cleanAlt}"/></a>`;
          }

          return `<a id="${refIdAttr}" href="#fn-${id}" epub:type="noteref" class="noteref duokan-footnote footnote" data-num="${displayNum}"><sup>[${displayNum}]</sup></a>`;
        },
        { includeOpaqueSlots: false }
      );
    };

    for (const pair of pairs) {
      if (pair.type === 'hr') {
        htmlParts.push('<hr/>');
        continue;
      }

      if (pair.type === 'image') {
        const imgMd = pair.sourceContent || pair.targetContent || '';
        let imgHtml = await marked(imgMd, { breaks: true, gfm: true });
        imgHtml = imgHtml.trim()
          .replace(/<img([^>]*)>/g, (m, attrs) => attrs.trim().endsWith('/') ? m : `<img${attrs}/>`);
        htmlParts.push(`<div class="bilingual-image">\n  ${imgHtml}\n</div>`);
        continue;
      }

      const hasSource = Boolean(pair.sourceContent && pair.sourceContent.trim());
      const hasTarget = Boolean(pair.targetContent && pair.targetContent.trim());

      let sourceHtml = '';
      if (hasSource) {
        sourceHtml = await marked(pair.sourceContent!, { breaks: true, gfm: true });
        sourceHtml = sourceHtml.trim()
          .replace(/&nbsp;/gi, '&#160;')
          .replace(/<br>/g, '<br/>')
          .replace(/<hr>/g, '<hr/>')
          .replace(/<img([^>]*)>/g, (m, attrs) => attrs.trim().endsWith('/') ? m : `<img${attrs}/>`);
        sourceHtml = replaceSourceSlot(sourceHtml);
      }

      let targetHtml = '';
      if (hasTarget) {
        const targetMdForRender =
          pair.type !== 'code' ? applyHetiTextTypography(pair.targetContent!) : pair.targetContent!;
        targetHtml = await marked(targetMdForRender, { breaks: true, gfm: true });
        targetHtml = targetHtml.trim()
          .replace(/&nbsp;/gi, '&#160;')
          .replace(/<br>/g, '<br/>')
          .replace(/<hr>/g, '<hr/>')
          .replace(/<img([^>]*)>/g, (m, attrs) => attrs.trim().endsWith('/') ? m : `<img${attrs}/>`);
        targetHtml = replaceTargetSlot(targetHtml);
      }

      if (pair.type === 'heading') {
        const headingDivClass = 'bilingual-heading bilingual-pair';
        if (hasSource && hasTarget) {
          const firstHtml = bilingualMode === 'source_first' ? sourceHtml : targetHtml;
          const secondHtml = bilingualMode === 'source_first' ? targetHtml : sourceHtml;
          const firstClass = bilingualMode === 'source_first' ? 'bilingual-source' : 'bilingual-target';
          const secondClass = bilingualMode === 'source_first' ? 'bilingual-target' : 'bilingual-source';
          htmlParts.push(
            `<div class="${headingDivClass}">\n  <div class="${firstClass}">${firstHtml}</div>\n  <div class="${secondClass}">${secondHtml}</div>\n</div>`
          );
        } else {
          const onlyHtml = hasSource ? sourceHtml : targetHtml;
          const onlyClass = hasSource ? 'bilingual-source' : 'bilingual-target';
          htmlParts.push(
            `<div class="${headingDivClass}">\n  <div class="${onlyClass}">${onlyHtml}</div>\n</div>`
          );
        }
        continue;
      }

      if (hasSource && hasTarget) {
        const firstHtml = bilingualMode === 'source_first' ? sourceHtml : targetHtml;
        const secondHtml = bilingualMode === 'source_first' ? targetHtml : sourceHtml;
        const firstClass = bilingualMode === 'source_first' ? 'bilingual-source' : 'bilingual-target';
        const secondClass = bilingualMode === 'source_first' ? 'bilingual-target' : 'bilingual-source';
        htmlParts.push(
          `<div class="bilingual-pair">\n  <div class="${firstClass}">\n    ${firstHtml}\n  </div>\n  <div class="${secondClass}">\n    ${secondHtml}\n  </div>\n</div>`
        );
      } else if (hasSource) {
        htmlParts.push(
          `<div class="bilingual-pair">\n  <div class="bilingual-source">\n    ${sourceHtml}\n  </div>\n</div>`
        );
      } else if (hasTarget) {
        htmlParts.push(
          `<div class="bilingual-pair">\n  <div class="bilingual-target">\n    ${targetHtml}\n  </div>\n</div>`
        );
      }
    }

    let htmlBody = htmlParts.join('\n\n');

    if (orderedIds.length > 0) {
      const asideBlocks: string[] = [];
      for (const id of orderedIds) {
        const displayNum = idToDisplayNumber.get(id)!;

        const rawTargetText =
          inlineTranslatedNotes[id] ||
          inlineTranslatedNotes[`fn-${id}`] ||
          internalizedFootnotes[id]?.plainText ||
          internalizedFootnotes[`fn-${id}`]?.plainText ||
          '';
        asideBlocks.push(buildFootnoteAsideHtml(id, displayNum, rawTargetText, false));

        const rawSourceText =
          internalizedFootnotes[id]?.plainText ||
          internalizedFootnotes[`fn-${id}`]?.plainText ||
          inlineTranslatedNotes[id] ||
          '';
        asideBlocks.push(buildFootnoteAsideHtml(id, displayNum, rawSourceText, true));
      }

      htmlBody = `${htmlBody.trim()}\n\n${asideBlocks.join('\n\n')}`;
    }

    return htmlBody;
  }

  public async renderChapterEpub3Html(
    markdownContent: string,
    internalizedFootnotes: Record<string, FootnoteNode> = {},
    translatedFootnotes: Record<string, string> = {},
    sourceMarkdownWithSlots?: string,
    bilingualMode: BilingualMode = 'none',
    wereadMode: boolean = false,
    imagesRelPath: string = 'Images/'
  ): Promise<string> {
    if (bilingualMode === 'source_first' || bilingualMode === 'target_first') {
      return this.renderBilingualChapterEpub3Html(
        markdownContent,
        internalizedFootnotes,
        translatedFootnotes,
        sourceMarkdownWithSlots,
        bilingualMode,
        wereadMode,
        imagesRelPath
      );
    }

    const stripped = extractAndStripInlineFootnoteProtocol(markdownContent || '', {
      existingFootnotes: translatedFootnotes,
      knownFootnoteIds: Object.keys(internalizedFootnotes)
    });
    const inlineTranslatedNotes: Record<string, string> = stripped.footnotes;
    let contentToUse = stripped.cleanedText;

    if (sourceMarkdownWithSlots) {
      const repaired = validateAndRepairSlots(sourceMarkdownWithSlots, contentToUse);
      contentToUse = repaired.repairedText;
      contentToUse = restoreHeadingPrefixesFromSource(sourceMarkdownWithSlots, contentToUse);
    }
    contentToUse = applyHetiTextTypography(contentToUse);
    contentToUse = encodeFootnoteSlotsForMarkdown(contentToUse);

    const isTableRow = (line: string) => /^\|/.test(line);
    const isListItem = (line: string) => /^[-*+]\s|^\d+[.)]\s/.test(line);
    const trimmedLines = contentToUse
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l.length > 0);
    const mdParts: string[] = [];
    for (let i = 0; i < trimmedLines.length; i++) {
      mdParts.push(trimmedLines[i]);
      if (i < trimmedLines.length - 1) {
        const curr = trimmedLines[i];
        const next = trimmedLines[i + 1];
        if (
          (isTableRow(curr) && isTableRow(next)) ||
          (isListItem(curr) && isListItem(next))
        ) {
          mdParts.push('\n');
        } else {
          mdParts.push('\n\n');
        }
      }
    }
    const processedMarkdown = mdParts.join('');

    let htmlBody = await marked(processedMarkdown, {
      breaks: true,
      gfm: true
    });

    htmlBody = htmlBody
      .replace(/&nbsp;/gi, '&#160;')
      .replace(/<br>/g, '<br/>')
      .replace(/<hr>/g, '<hr/>')
      .replace(/<img([^>]*)>/g, (match, attrs) =>
        attrs.trim().endsWith('/') ? match : `<img${attrs}/>`
      );

    const orderedIds: string[] = [];
    const idToDisplayNumber = new Map<string, number>();
    const idCitationCount = new Map<string, number>();

    const hasBackingFootnote = (id: string): boolean => {
      const text =
        inlineTranslatedNotes[id] ||
        inlineTranslatedNotes[`fn-${id}`] ||
        internalizedFootnotes[id]?.plainText ||
        internalizedFootnotes[`fn-${id}`]?.plainText ||
        '';
      return text.trim().length > 0;
    };

    htmlBody = replaceFootnoteSlotTokens(
      htmlBody,
      (id) => {
        if (!hasBackingFootnote(id)) {
          return '';
        }
        let displayNum = idToDisplayNumber.get(id);
        if (!displayNum) {
          displayNum = orderedIds.length + 1;
          idToDisplayNumber.set(id, displayNum);
          orderedIds.push(id);
        }

        const prevCount = idCitationCount.get(id) || 0;
        idCitationCount.set(id, prevCount + 1);
        const refIdAttr = prevCount === 0 ? `fnref-${id}` : `fnref-${id}-${prevCount + 1}`;

        if (wereadMode) {
          const rawNoteText =
            inlineTranslatedNotes[id] ||
            inlineTranslatedNotes[`fn-${id}`] ||
            internalizedFootnotes[id]?.plainText ||
            internalizedFootnotes[`fn-${id}`]?.plainText ||
            '';
          const cleanAlt = escapeXml(rawNoteText.replace(/\s+/g, ' ').trim());
          return `<a id="${refIdAttr}" href="#fn-${id}" epub:type="noteref" class="noteref duokan-footnote footnote" data-num="${displayNum}"><img class="qqreader-footnote" src="${imagesRelPath}note.png" alt="${cleanAlt}"/></a>`;
        }

        return `<a id="${refIdAttr}" href="#fn-${id}" epub:type="noteref" class="noteref duokan-footnote footnote" data-num="${displayNum}"><sup>[${displayNum}]</sup></a>`;
      },
      { includeOpaqueSlots: false }
    );

    if (orderedIds.length > 0) {
      const asideBlocks: string[] = [];
      for (const id of orderedIds) {
        const displayNum = idToDisplayNumber.get(id)!;
        const rawNoteText =
          inlineTranslatedNotes[id] ||
          inlineTranslatedNotes[`fn-${id}`] ||
          internalizedFootnotes[id]?.plainText ||
          internalizedFootnotes[`fn-${id}`]?.plainText ||
          '';
        asideBlocks.push(buildFootnoteAsideHtml(id, displayNum, rawNoteText, false));
      }

      htmlBody = `${htmlBody.trim()}\n\n${asideBlocks.join('\n\n')}`;
    }

    return htmlBody;
  }

  public ensureEpub3XhtmlNamespace(xhtml: string): string {
    if (/\bxmlns:epub\s*=/i.test(xhtml)) {
      return xhtml;
    }
    if (/<html\b[^>]*>/i.test(xhtml)) {
      return xhtml.replace(/<html\b([^>]*)>/i, (_m, attrs) => {
        return `<html${attrs} xmlns:epub="http://www.idpf.org/2007/ops">`;
      });
    }
    return `<?xml version="1.0" encoding="utf-8"?>\n<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">\n<body>\n${xhtml}\n</body>\n</html>`;
  }

  private static readonly BINARY_MEDIA_EXT_RE =
    /\.(png|jpe?g|gif|webp|avif|woff2?|ttf|otf|eot|mp3|mp4|m4a|ogg|webm|pdf|zip)$/i;

  private ensureOpfEpub3Metadata(opfXml: string, includeWeReadNote: boolean): string {
    let updated = opfXml.replace(
      /(<package\b[^>]*\bversion=["'])2\.0(["'][^>]*>)/i,
      '$13.0$2'
    );
    if (!updated.includes('xmlns:epub=')) {
      updated = updated.replace(
        /<package\b([^>]*)>/i,
        '<package$1 xmlns:epub="http://www.idpf.org/2007/ops">'
      );
    }
    if (!updated.includes('dcterms:modified')) {
      const nowUtc = new Date().toISOString().replace(/\.\d+Z$/, 'Z');
      updated = updated.replace(
        /<\/metadata>/i,
        `    <meta property="dcterms:modified">${nowUtc}</meta>\n  </metadata>`
      );
    }
    if (includeWeReadNote && !updated.includes('Images/note.png')) {
      updated = updated.replace(
        /<\/manifest>/i,
        '    <item id="qqreader_note_png" href="Images/note.png" media-type="image/png"/>\n  </manifest>'
      );
    }
    return updated;
  }

  private applyOpfTitleAndLanguage(
    opfXml: string,
    title: string,
    isChinese: boolean,
    bilingualMode: BilingualMode,
    wereadMode: boolean
  ): string {
    let opfContent = opfXml;
    const titlePattern = /<dc:title\b([^>]*)>[\s\S]*?<\/dc:title>/i;
    const cleanTitle = title.replace(/【TransLit.*?】$/, '').trim();
    const safeTitle = escapeXml(cleanTitle);
    let titleSuffix = '【TransLit】';
    if (wereadMode) {
      if (bilingualMode === 'source_first') {
        titleSuffix = '【TransLit-双语-原文在前-微信专版】';
      } else if (bilingualMode === 'target_first') {
        titleSuffix = '【TransLit-双语-译文在前-微信专版】';
      } else {
        titleSuffix = '【TransLit-微信专版】';
      }
    } else {
      if (bilingualMode === 'source_first') {
        titleSuffix = '【TransLit-双语-原文在前】';
      } else if (bilingualMode === 'target_first') {
        titleSuffix = '【TransLit-双语-译文在前】';
      } else {
        titleSuffix = '【TransLit】';
      }
    }
    const fullBookTitle = `${safeTitle}${titleSuffix}`;
    if (titlePattern.test(opfContent)) {
      opfContent = opfContent.replace(
        titlePattern,
        `<dc:title$1>${fullBookTitle}</dc:title>`
      );
    }

    const langPattern = /<dc:language\b([^>]*)>[\s\S]*?<\/dc:language>/i;
    if (langPattern.test(opfContent)) {
      opfContent = opfContent.replace(
        langPattern,
        `<dc:language$1>${isChinese ? 'zh' : 'en'}</dc:language>`
      );
    }
    return opfContent;
  }

  private decodeNoteIconBytes(): Uint8Array {
    const binaryString = atob(NOTE_ICON_BASE64);
    const notePngBytes = new Uint8Array(binaryString.length);
    for (let i = 0; i < binaryString.length; i++) {
      notePngBytes[i] = binaryString.charCodeAt(i);
    }
    return notePngBytes;
  }

  private extractReadableHeadingText(el: Element): string {
    const doc = el.ownerDocument;
    const clone = el.cloneNode(true) as Element;
    for (const node of Array.from(clone.getElementsByTagName('*')).reverse()) {
      const tag = (node.tagName || '').toUpperCase();
      const cls = node.getAttribute('class') || '';
      const clsTokens = cls.split(/\s+/);
      const epubType = (
        node.getAttribute('epub:type') ||
        node.getAttribute('role') ||
        ''
      ).toLowerCase();
      if (tag === 'RT' || tag === 'RP' || tag === 'RTC') {
        node.remove();
        continue;
      }
      if (clsTokens.includes('bilingual-source')) {
        node.remove();
        continue;
      }
      if (
        tag === 'ASIDE' &&
        (clsTokens.includes('footnote-popup') || /\b(footnote|doc-footnote|endnote|doc-endnote)\b/.test(epubType))
      ) {
        node.remove();
        continue;
      }
      if (
        tag === 'A' &&
        (clsTokens.includes('noteref') || /\bnoteref\b/.test(epubType))
      ) {
        node.remove();
        continue;
      }
      if (tag === 'BR' && doc) {
        node.replaceWith(doc.createTextNode(' '));
      }
    }
    return (clone.textContent || '').replace(/[\s\u00a0]+/g, ' ').trim();
  }

  private resolveBilingualTargetElement(el: Element): Element {
    if (el.classList.contains('bilingual-source')) {
      const parent = el.parentElement;
      if (parent && parent.classList.contains('bilingual-pair')) {
        for (const child of Array.from(parent.children)) {
          if (child.classList.contains('bilingual-target')) {
            return child;
          }
        }
      }
      if (el.nextElementSibling?.classList.contains('bilingual-target')) {
        return el.nextElementSibling;
      }
      if (el.previousElementSibling?.classList.contains('bilingual-target')) {
        return el.previousElementSibling;
      }
    }
    if (el.classList.contains('bilingual-pair')) {
      for (const child of Array.from(el.children)) {
        if (child.classList.contains('bilingual-target')) {
          return child;
        }
      }
    }
    return el;
  }

  private isHeadingNodeForToc(el: Element): boolean {
    if (
      el.closest('.bilingual-source') ||
      el.closest('aside') ||
      el.hasAttribute('data-footnote-internalized')
    ) {
      return false;
    }
    const role = (el.getAttribute('data-translit-role') || '').toLowerCase();
    if (
      role === 'kicker' ||
      role === 'subtitle' ||
      role === 'meta' ||
      role === 'body' ||
      role === 'quote-line' ||
      role === 'epigraph' ||
      role === 'verse' ||
      role === 'caption' ||
      role === 'hanging'
    ) {
      return false;
    }
    if (role === 'h1' || role === 'h2' || role === 'h3' || role === 'h4') {
      return true;
    }
    const tag = (el.tagName || '').toUpperCase();
    return tag === 'H1' || tag === 'H2' || tag === 'H3' || tag === 'H4' || tag === 'H5' || tag === 'H6';
  }

  private findFirstHeadingInSubtree(root: Element): Element | null {
    for (const desc of Array.from(root.getElementsByTagName('*'))) {
      if (this.isHeadingNodeForToc(desc)) {
        return desc;
      }
    }
    return null;
  }

  private resolveHeadingTextForAnchorElement(el: Element): string | null {
    const resolved = this.resolveBilingualTargetElement(el);
    if (this.isHeadingNodeForToc(resolved)) {
      const text = this.extractReadableHeadingText(resolved);
      return text || null;
    }

    const resolvedTag = (resolved.tagName || '').toUpperCase();
    if (
      resolvedTag === 'SECTION' ||
      resolvedTag === 'DIV' ||
      resolvedTag === 'ARTICLE' ||
      resolvedTag === 'HEADER' ||
      resolvedTag === 'HGROUP' ||
      resolvedTag === 'MAIN' ||
      resolvedTag === 'BODY'
    ) {
      const nestedHeading = this.findFirstHeadingInSubtree(resolved);
      if (nestedHeading) {
        const text = this.extractReadableHeadingText(nestedHeading);
        if (text) return text;
      }
    }

    const directText = this.extractReadableHeadingText(resolved);
    if (!directText) {
      let ancestor: Element | null = el.parentElement;
      for (let depth = 0; depth < 3 && ancestor; depth++) {
        const ancTag = (ancestor.tagName || '').toUpperCase();
        if (ancTag === 'BODY' || ancTag === 'SECTION' || ancTag === 'DIV') break;
        const ancResolved = this.resolveBilingualTargetElement(ancestor);
        if (this.isHeadingNodeForToc(ancResolved)) {
          const text = this.extractReadableHeadingText(ancResolved);
          if (text) return text;
        }
        ancestor = ancestor.parentElement;
      }

      let sibling: Element | null = el.nextElementSibling;
      let steps = 0;
      while (sibling && steps < 5) {
        steps++;
        const sibResolved = this.resolveBilingualTargetElement(sibling);
        if (this.isHeadingNodeForToc(sibResolved)) {
          const text = this.extractReadableHeadingText(sibResolved);
          if (text) return text;
        }
        const nested = this.findFirstHeadingInSubtree(sibResolved);
        if (nested) {
          const text = this.extractReadableHeadingText(nested);
          if (text) return text;
        }
        const sibText = this.extractReadableHeadingText(sibResolved);
        if (sibText.length > 0) {
          if (sibText.length <= 120) return sibText;
          break;
        }
        sibling = sibling.nextElementSibling;
      }
      return null;
    }

    if (directText.length <= 120) {
      return directText;
    }
    return null;
  }

  private extractTocHeadingsFromChapterHtml(xhtml: string): {
    rootTitle?: string;
    anchorTitles: Map<string, string>;
  } {
    const doc = parseHtmlDocument(xhtml);
    const anchorTitles = new Map<string, string>();
    if (!doc.body) {
      return { anchorTitles };
    }

    let rootTitle: string | undefined;
    const firstHeading = this.findFirstHeadingInSubtree(doc.body);
    if (firstHeading) {
      const text = this.extractReadableHeadingText(firstHeading);
      if (text) {
        rootTitle = text;
      }
    }

    for (const el of Array.from(doc.getElementsByTagName('*'))) {
      const id = (el.getAttribute('id') || '').trim();
      const name = (el.tagName || '').toUpperCase() === 'A' ? (el.getAttribute('name') || '').trim() : '';
      const key = id || name;
      if (!key || anchorTitles.has(key)) continue;
      const headingText = this.resolveHeadingTextForAnchorElement(el);
      if (headingText) {
        anchorTitles.set(key, headingText);
      }
    }

    return { rootTitle, anchorTitles };
  }

  private isTocNavElement(el: Element): boolean {
    if (el.localName !== 'nav') return false;
    const epubType =
      el.getAttribute('epub:type') ||
      el.getAttributeNS('http://www.idpf.org/2007/ops', 'type') ||
      '';
    if (epubType.split(/\s+/).includes('toc')) return true;
    const role = el.getAttribute('role') || '';
    if (role.split(/\s+/).includes('doc-toc')) return true;
    return el.getAttribute('id') === 'toc';
  }

  public async generateEpubVariantsFromBuffer(
    chapters: Chapter[],
    zipBuffer: ArrayBuffer | Uint8Array,
    opfPath: string,
    opfDir: string,
    cssFiles: string[],
    title: string,
    targetLanguage: string = 'English',
    cssOverrides?: string,
    excludeFileNames?: string[],
    variants: Array<{ mode: BilingualMode; wereadMode: boolean; suffix: string }> = [
      { mode: 'none', wereadMode: true, suffix: '' }
    ],
    bookStyleRoles?: BookStyleRoleMap,
    fallbackTocTitles?: Record<string, string>
  ): Promise<Array<{ mode: BilingualMode; wereadMode: boolean; suffix: string; data: Uint8Array }>> {
    const isChinese = targetLanguage.toLowerCase().includes('chinese');
    const rawBytes = zipBuffer instanceof Uint8Array ? zipBuffer : new Uint8Array(zipBuffer);
    const baseEntries = unzipSync(rawBytes);
    const utf8Decoder = new TextDecoder('utf-8');

    const textOverrides: Record<string, string> = {};
    const removedPaths = new Set<string>();

    const readText = (path: string): string | undefined => {
      if (removedPaths.has(path)) return undefined;
      if (Object.prototype.hasOwnProperty.call(textOverrides, path)) return textOverrides[path];
      const bytes = baseEntries[path];
      return bytes ? utf8Decoder.decode(bytes) : undefined;
    };

    const footnoteSourceFileSet = new Set<string>();
    for (const ch of chapters) {
      if (
        ch.isFootnoteSource ||
        ch.classification?.disposition === 'system_footnote_source'
      ) {
        footnoteSourceFileSet.add(ch.fileName);
        footnoteSourceFileSet.add(normalizeEpubFilePath(ch.fileName));
      }
    }

    const initialOpf = readText(opfPath);
    if (initialOpf !== undefined) {
      textOverrides[opfPath] = this.ensureOpfEpub3Metadata(initialOpf, false);
    }

    const safeExcludeFileNames = (excludeFileNames || []).filter(
      (fn) =>
        !footnoteSourceFileSet.has(fn) &&
        !footnoteSourceFileSet.has(normalizeEpubFilePath(fn))
    );

    let ncxHref: string | null = null;
    let navHref: string | null = null;
    const navFileSet = new Set<string>();

    const currentOpf = readText(opfPath);
    if (currentOpf !== undefined) {
      const opfDoc = parseXmlDocument(currentOpf);
      const normalizeExcludePath = (raw: string): string => {
        let decoded = raw.split('#')[0];
        try {
          decoded = decodeURIComponent(decoded);
        } catch {
        }
        return normalizeEpubFilePath(decoded);
      };
      const excludeSet = new Set(safeExcludeFileNames.map(normalizeExcludePath));
      const idsToRemove = new Set<string>();
      const navItemIds = new Set<string>();

      for (const item of Array.from(opfDoc.querySelectorAll('*'))) {
        if (item.localName === 'item') {
          const href = item.getAttribute('href');
          const id = item.getAttribute('id');
          const properties = item.getAttribute('properties');
          const isNavItem = Boolean(properties && properties.split(/\s+/).includes('nav'));

          if (isNavItem) {
            if (id) navItemIds.add(id);
            if (href) {
              navHref = navHref || href;
              navFileSet.add(normalizeExcludePath(href));
            }
          } else if (excludeSet.size > 0 && href && id && excludeSet.has(normalizeExcludePath(href))) {
            idsToRemove.add(id);
            item.remove();
            removedPaths.add(opfDir + href);
            removedPaths.add(opfDir + normalizeExcludePath(href));
          }
        }
      }

      let tocId: string | null = null;
      for (const ref of Array.from(opfDoc.querySelectorAll('*'))) {
        if (ref.localName === 'spine') {
          tocId = ref.getAttribute('toc');
        } else if (ref.localName === 'itemref') {
          const idref = ref.getAttribute('idref');
          if (idref && navItemIds.has(idref)) {
            ref.setAttribute('linear', 'no');
          } else if (idref && idsToRemove.has(idref)) {
            ref.remove();
          }
        }
      }

      if (tocId) {
        for (const item of Array.from(opfDoc.querySelectorAll('*'))) {
          if (item.localName === 'item' && item.getAttribute('id') === tocId) {
            ncxHref = item.getAttribute('href');
            break;
          }
        }
      }
      if (!ncxHref) {
        for (const item of Array.from(opfDoc.querySelectorAll('*'))) {
          if (
            item.localName === 'item' &&
            item.getAttribute('media-type') === 'application/x-dtbncx+xml'
          ) {
            ncxHref = item.getAttribute('href');
            break;
          }
        }
      }

      textOverrides[opfPath] = this.ensureOpfEpub3Metadata(serializeXmlNode(opfDoc), false);

      if (excludeSet.size > 0) {
        const isExcluded = (link: string | null, baseDocHref: string | null) => {
          if (!link) return false;
          const resolvedLink = baseDocHref
            ? normalizeEpubFilePath(resolveRelativeEpubHref(baseDocHref, link).filePath)
            : normalizeExcludePath(link);
          const baseLink = normalizeExcludePath(link);
          for (const ex of excludeSet) {
            if (ex === resolvedLink) return true;
            if (!baseDocHref && (ex === baseLink || ex.endsWith('/' + baseLink) || baseLink.endsWith('/' + ex))) {
              return true;
            }
          }
          return false;
        };

        if (ncxHref) {
          const ncxPath = opfDir + ncxHref;
          const ncxContent = readText(ncxPath);
          if (ncxContent !== undefined) {
            const ncxDoc = parseXmlDocument(ncxContent);
            for (const el of Array.from(ncxDoc.querySelectorAll('*')).reverse()) {
              if (el.localName === 'navPoint') {
                let contentNode: Element | null = null;
                for (const child of Array.from(el.children)) {
                  if (child.localName === 'content') {
                    contentNode = child;
                    break;
                  }
                }
                if (contentNode && isExcluded(contentNode.getAttribute('src'), ncxHref)) {
                  const childNavPoints = Array.from(el.children).filter(
                    (c) => c.localName === 'navPoint'
                  );
                  for (const child of childNavPoints) {
                    if (el.parentElement) el.parentElement.insertBefore(child, el);
                  }
                  el.remove();
                }
              }
            }
            textOverrides[ncxPath] = serializeXmlNode(ncxDoc);
          }
        }

        if (navHref) {
          const navPath = opfDir + navHref;
          const navContent = readText(navPath);
          if (navContent !== undefined) {
            const navDoc = parseXmlDocument(navContent);
            for (const el of Array.from(navDoc.querySelectorAll('*')).reverse()) {
              if (el.localName === 'a' && isExcluded(el.getAttribute('href'), navHref)) {
                let li: Element | null = el;
                while (li && li.localName !== 'li') {
                  li = li.parentElement;
                }
                if (li) {
                  const childOls = Array.from(li.children).filter(
                    (c) => c.localName === 'ol'
                  );
                  for (const ol of childOls) {
                    const childLis = Array.from(ol.children).filter(
                      (c) => c.localName === 'li'
                    );
                    for (const childLi of childLis) {
                      if (li.parentElement) li.parentElement.insertBefore(childLi, li);
                    }
                  }
                  li.remove();
                }
              }
            }
            textOverrides[navPath] = serializeXmlNode(navDoc);
          }
        }
      }
    }

    const cssEntries: Array<{ path: string; origCss: string }> = [];
    if (cssFiles && cssFiles.length > 0) {
      for (const cssPath of cssFiles) {
        cssEntries.push({ path: cssPath, origCss: readText(cssPath) ?? '' });
      }
    } else {
      const commonCssPaths = [
        'css/styles.css',
        'OEBPS/css/styles.css',
        'stylesheet.css',
        'styles.css'
      ];
      for (const p of commonCssPaths) {
        const targetPath = baseEntries[p] ? p : opfDir + p;
        const cssText = readText(targetPath);
        if (cssText !== undefined) {
          cssEntries.push({ path: targetPath, origCss: cssText });
        }
      }
    }

    const originalCssTexts = cssEntries.map((e) => e.origCss).filter((t) => t.trim().length > 0);
    if (originalCssTexts.length === 0) {
      for (const ch of chapters) {
        if (!ch.content) continue;
        const styleMatches = ch.content.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi);
        for (const m of styleMatches) {
          if (m[1]?.trim()) originalCssTexts.push(m[1]);
        }
      }
    }

    const cssProfiles = parseEpubCssProfiles(originalCssTexts);
    const adaptiveEnhancementCss = isChinese
      ? buildAdaptiveChineseTypographyCss(
          originalCssTexts.length > 0 ? originalCssTexts : undefined,
          bookStyleRoles,
          cssProfiles
        )
      : '';

    const buildCssForMode = (origCss: string, mode: BilingualMode): string => {
      let finalCss = cssOverrides ? cssOverrides : (isChinese ? adaptiveEnhancementCss : origCss);
      if (!finalCss.includes('.footnote-popup')) {
        finalCss += `\n\n/* TransLit Footnote Popup Styles */\n${EPUB3_POPUP_FOOTNOTE_CSS}`;
      }
      if (mode === 'source_first' || mode === 'target_first') {
        if (!finalCss.includes('.bilingual-pair')) {
          finalCss += `\n\n/* TransLit Bilingual Alignment Styles */\n${BILINGUAL_EPUB_CSS}`;
        }
      }
      return finalCss;
    };

    const hasGeneratedCss = cssEntries.length === 0 && buildCssForMode('', 'none').trim().length > 0;
    if (hasGeneratedCss) {
      const curOpf = readText(opfPath);
      if (curOpf !== undefined && !/href=["']translit\.css["']/i.test(curOpf)) {
        textOverrides[opfPath] = curOpf.replace(
          /<\/manifest>/i,
          '    <item id="translit_generated_css" href="translit.css" media-type="text/css"/>\n  </manifest>'
        );
      }
    }

    const notePngBytes = variants.some((v) => v.wereadMode) ? this.decodeNoteIconBytes() : null;
    const chapterCache = new Map<string, Uint8Array | null>();
    const chapterTocHeadings = new Map<
      string,
      { rootTitle?: string; anchorTitles: Map<string, string> }
    >();

    const wrapBodyAsFullXhtml = (
      originalXhtml: string,
      htmlBody: string,
      cssRelPath: string
    ): string => {
      let newXhtml = this.ensureEpub3XhtmlNamespace(originalXhtml);
      if (newXhtml.match(/<body[^>]*>/i)) {
        newXhtml = newXhtml.replace(/<body[^>]*>([\s\S]*)<\/body>/i, () => {
          const bodyTagMatch = newXhtml.match(/<body[^>]*>/i);
          const bodyTag = bodyTagMatch ? bodyTagMatch[0] : '<body>';
          return `${bodyTag}\n${htmlBody}\n</body>`;
        });
      } else {
        newXhtml = `<?xml version="1.0" encoding="utf-8"?>\n<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">\n<body>\n${htmlBody}\n</body>\n</html>`;
      }
      if (hasGeneratedCss && !newXhtml.includes('translit.css')) {
        const linkTag = `<link rel="stylesheet" type="text/css" href="${cssRelPath}"/>`;
        if (/<\/head>/i.test(newXhtml)) {
          newXhtml = newXhtml.replace(/<\/head>/i, `  ${linkTag}\n</head>`);
        } else if (/<body\b[^>]*>/i.test(newXhtml)) {
          newXhtml = newXhtml.replace(/<body\b[^>]*>/i, (m) => `<head>\n  ${linkTag}\n</head>\n${m}`);
        }
      }
      if (isChinese) {
        newXhtml = stripInlineFontFamilyForChineseEpub(newXhtml);
      }
      newXhtml = convertLatexInTextToSvg(newXhtml);
      newXhtml = convertMathElementsInXhtmlToSvg(newXhtml);
      return newXhtml;
    };

    for (const ch of chapters) {
      const fullPath = opfDir + ch.fileName;
      const originalXhtml = readText(fullPath);
      if (originalXhtml === undefined) continue;

      const normFile = normalizeEpubFilePath(ch.fileName);
      if (
        ch.isNavDocument ||
        ch.classification?.disposition === 'system_toc' ||
        navFileSet.has(normFile)
      ) {
        continue;
      }

      const depth = ch.fileName.split('/').length - 1;
      const cssRelPath = (depth > 0 ? '../'.repeat(depth) : '') + 'translit.css';

      if (
        ch.isFootnoteSource ||
        ch.classification?.disposition === 'system_footnote_source'
      ) {
        let placeholderXhtml = this.ensureEpub3XhtmlNamespace(
          this.footnoteResolver.createZeroOffsetPlaceholder(originalXhtml, ch.fileName)
        );
        if (hasGeneratedCss && !placeholderXhtml.includes('translit.css')) {
          const linkTag = `<link rel="stylesheet" type="text/css" href="${cssRelPath}"/>`;
          if (/<\/head>/i.test(placeholderXhtml)) {
            placeholderXhtml = placeholderXhtml.replace(/<\/head>/i, `  ${linkTag}\n</head>`);
          } else if (/<body\b[^>]*>/i.test(placeholderXhtml)) {
            placeholderXhtml = placeholderXhtml.replace(/<body\b[^>]*>/i, (m) => `<head>\n  ${linkTag}\n</head>\n${m}`);
          }
        }
        chapterCache.set(`${fullPath}|fn`, strToU8(placeholderXhtml));
        continue;
      }

      const hasTranslation =
        !ch.isReference && Boolean(ch.translatedMarkdown || ch.proofreadMarkdown);
      const hasFootnotesToInternalize = Boolean(
        ch.internalizedFootnotes && Object.keys(ch.internalizedFootnotes).length > 0
      );

      if (
        (ch.isReference && !hasFootnotesToInternalize) ||
        (!hasTranslation && !hasFootnotesToInternalize && !ch.markdown)
      ) {
        continue;
      }

      const contentToUse = ch.isReference
        ? ch.slottedMarkdown || ch.markdown || ''
        : ch.proofreadMarkdown || ch.translatedMarkdown || ch.slottedMarkdown || ch.markdown || '';
      const imagesRelPath = (depth > 0 ? '../'.repeat(depth) : '') + 'Images/';
      const baseDomXhtml = ch.content && /<[a-z][\s\S]*>/i.test(ch.content) ? ch.content : originalXhtml;

      const specSet = new Map<string, { bilingualMode: BilingualMode; wereadMode: boolean }>();
      for (const v of variants) {
        const effMode: BilingualMode = hasTranslation ? v.mode : 'none';
        const k = `${effMode}|${v.wereadMode ? 1 : 0}`;
        if (!specSet.has(k)) {
          specSet.set(k, { bilingualMode: effMode, wereadMode: v.wereadMode });
        }
      }
      const uniqueSpecs = Array.from(specSet.values());

      const mutatedMap = this.domMutationEngine.mutateDomForVariants(
        baseDomXhtml,
        contentToUse,
        {
          internalizedFootnotes: ch.internalizedFootnotes || {},
          translatedFootnotes: ch.isReference ? {} : (ch.translatedFootnotes || {}),
          sourcePayloadWithSlots: ch.slottedMarkdown || ch.markdown,
          imagesRelPath,
          cssProfiles,
          bookStyleRoles,
          applyChineseTypography: hasTranslation && isChinese
        },
        uniqueSpecs
      );

      let canonicalTranslatedHtml: string | null = null;
      for (const spec of uniqueSpecs) {
        const specKey = `${spec.bilingualMode}|${spec.wereadMode ? 1 : 0}`;
        const mutatedRes = mutatedMap.get(specKey);
        const htmlBody =
          mutatedRes && mutatedRes.leafCount > 0
            ? mutatedRes.html
            : await this.renderChapterEpub3Html(
                contentToUse,
                ch.internalizedFootnotes || {},
                ch.isReference ? {} : (ch.translatedFootnotes || {}),
                ch.slottedMarkdown || ch.markdown,
                spec.bilingualMode,
                spec.wereadMode,
                imagesRelPath
              );
        const fullXhtml = wrapBodyAsFullXhtml(originalXhtml, htmlBody, cssRelPath);
        chapterCache.set(`${fullPath}|${specKey}`, strToU8(fullXhtml));
        if (hasTranslation && (spec.bilingualMode === 'none' || canonicalTranslatedHtml === null)) {
          canonicalTranslatedHtml = fullXhtml;
        }
      }

      if (hasTranslation && canonicalTranslatedHtml !== null) {
        chapterTocHeadings.set(
          normFile,
          this.extractTocHeadingsFromChapterHtml(canonicalTranslatedHtml)
        );
      }
    }

    const resolveTocLabel = (
      rawLink: string | null,
      baseDocHref: string,
      originalLabel: string
    ): string | null => {
      if (rawLink) {
        const resolved = resolveRelativeEpubHref(baseDocHref, rawLink);
        const normFile = normalizeEpubFilePath(resolved.filePath);
        const hash = resolved.hash;
        const entry = chapterTocHeadings.get(normFile);
        if (entry) {
          if (hash) {
            const matchedAnchor = entry.anchorTitles.get(hash);
            if (matchedAnchor) return matchedAnchor;
          } else if (entry.rootTitle) {
            return entry.rootTitle;
          }
        }
        if (fallbackTocTitles) {
          const fullTarget = hash ? `${normFile}#${hash}` : normFile;
          if (fallbackTocTitles[fullTarget]) return fallbackTocTitles[fullTarget];
          if (fallbackTocTitles[rawLink]) return fallbackTocTitles[rawLink];
          if (originalLabel && fallbackTocTitles[originalLabel]) return fallbackTocTitles[originalLabel];
        }
        return null;
      }
      if (fallbackTocTitles && originalLabel && fallbackTocTitles[originalLabel]) {
        return fallbackTocTitles[originalLabel];
      }
      return null;
    };

    if (ncxHref) {
      const ncxPath = opfDir + ncxHref;
      const ncxContent = readText(ncxPath);
      if (ncxContent !== undefined) {
        const ncxDoc = parseXmlDocument(ncxContent);
        let ncxModified = false;
        for (const el of Array.from(ncxDoc.querySelectorAll('*'))) {
          if (el.localName === 'navPoint') {
            let navLabelNode: Element | null = null;
            let contentNode: Element | null = null;
            for (const child of Array.from(el.children)) {
              if (child.localName === 'navLabel') navLabelNode = child;
              else if (child.localName === 'content') contentNode = child;
            }
            if (!navLabelNode || !contentNode) continue;
            const textNode = Array.from(navLabelNode.children).find((c) => c.localName === 'text');
            if (!textNode) continue;
            const originalLabel = (textNode.textContent || '').replace(/\s+/g, ' ').trim();
            const resolvedLabel = resolveTocLabel(
              contentNode.getAttribute('src'),
              ncxHref,
              originalLabel
            );
            if (resolvedLabel && resolvedLabel !== originalLabel) {
              textNode.textContent = resolvedLabel;
              ncxModified = true;
            }
          }
        }
        if (ncxModified) {
          textOverrides[ncxPath] = serializeXmlNode(ncxDoc);
        }
      }
    }

    if (navHref) {
      const navPath = opfDir + navHref;
      const navContent = readText(navPath);
      if (navContent !== undefined) {
        let navDoc = parseXmlDocument(navContent);
        if (navDoc.getElementsByTagName('parsererror').length > 0) {
          navDoc = parseXmlDocument(navContent.replace(/&nbsp;/gi, '&#160;'));
        }
        let navModified = false;
        for (const navEl of Array.from(navDoc.querySelectorAll('*'))) {
          if (!this.isTocNavElement(navEl)) continue;
          for (const child of Array.from(navEl.querySelectorAll('*'))) {
            if (child.localName === 'a') {
              const originalLabel = (child.textContent || '').replace(/\s+/g, ' ').trim();
              const resolvedLabel = resolveTocLabel(
                child.getAttribute('href'),
                navHref,
                originalLabel
              );
              if (resolvedLabel && resolvedLabel !== originalLabel) {
                child.textContent = resolvedLabel;
                navModified = true;
              }
            } else if (
              child.localName === 'span' &&
              child.parentElement?.localName === 'li' &&
              child.children.length === 0
            ) {
              const originalLabel = (child.textContent || '').replace(/\s+/g, ' ').trim();
              const resolvedLabel = resolveTocLabel(null, navHref, originalLabel);
              if (resolvedLabel && resolvedLabel !== originalLabel) {
                child.textContent = resolvedLabel;
                navModified = true;
              }
            }
          }
        }
        if (navModified) {
          textOverrides[navPath] = serializeXmlNode(navDoc);
        }
      }
    }

    const staticBaseFileEntries: Array<[string, Uint8Array, number]> = [];
    let mimetypeBytes: Uint8Array | null = null;

    for (const [entryPath, entryBytes] of Object.entries(baseEntries)) {
      if (entryPath.endsWith('/') || removedPaths.has(entryPath)) continue;
      if (entryPath === 'mimetype') {
        mimetypeBytes = entryBytes;
        continue;
      }
      const level = EpubService.BINARY_MEDIA_EXT_RE.test(entryPath) ? 0 : 6;
      staticBaseFileEntries.push([entryPath, entryBytes, level]);
    }

    const results: Array<{ mode: BilingualMode; wereadMode: boolean; suffix: string; data: Uint8Array }> = [];

    for (const variant of variants) {
      const zipInput: Record<string, [Uint8Array, { level: 0 | 6 }]> = {};
      if (mimetypeBytes) {
        zipInput['mimetype'] = [mimetypeBytes, { level: 0 }];
      }

      for (let i = 0; i < staticBaseFileEntries.length; i++) {
        const [entryPath, entryBytes, level] = staticBaseFileEntries[i];
        zipInput[entryPath] = [entryBytes, { level: level as 0 | 6 }];
      }

      for (const [overridePath, overrideText] of Object.entries(textOverrides)) {
        if (overridePath === opfPath) continue;
        zipInput[overridePath] = [strToU8(overrideText), { level: 6 }];
      }

      if (variant.wereadMode && notePngBytes) {
        zipInput[opfDir + 'Images/note.png'] = [notePngBytes, { level: 0 }];
      }

      const baseOpf = readText(opfPath);
      if (baseOpf !== undefined) {
        let variantOpf = this.ensureOpfEpub3Metadata(baseOpf, variant.wereadMode);
        variantOpf = this.applyOpfTitleAndLanguage(
          variantOpf,
          title,
          isChinese,
          variant.mode,
          variant.wereadMode
        );
        zipInput[opfPath] = [strToU8(variantOpf), { level: 6 }];
      }

      if (cssEntries.length > 0) {
        for (const entry of cssEntries) {
          zipInput[entry.path] = [strToU8(buildCssForMode(entry.origCss, variant.mode)), { level: 6 }];
        }
      } else if (hasGeneratedCss) {
        const genCss = buildCssForMode('', variant.mode);
        if (genCss.trim()) {
          zipInput[opfDir + 'translit.css'] = [strToU8(genCss), { level: 6 }];
        }
      }

      for (const ch of chapters) {
        const fullPath = opfDir + ch.fileName;
        const hasTranslation =
          !ch.isReference && Boolean(ch.translatedMarkdown || ch.proofreadMarkdown);
        const effMode: BilingualMode = hasTranslation ? variant.mode : 'none';
        const isFnSrc =
          ch.isFootnoteSource ||
          ch.classification?.disposition === 'system_footnote_source';
        const cacheKey = isFnSrc
          ? `${fullPath}|fn`
          : `${fullPath}|${effMode}|${variant.wereadMode ? 1 : 0}`;

        const encodedBytes = chapterCache.get(cacheKey);
        if (encodedBytes !== undefined && encodedBytes !== null) {
          zipInput[fullPath] = [encodedBytes, { level: 6 }];
        }
      }

      results.push({
        mode: variant.mode,
        wereadMode: variant.wereadMode,
        suffix: variant.suffix,
        data: zipSync(zipInput)
      });
    }

    return results;
  }

  public async generateEpubFromBuffer(
    chapters: Chapter[],
    zipBuffer: ArrayBuffer | Uint8Array,
    opfPath: string,
    opfDir: string,
    cssFiles: string[],
    title: string,
    targetLanguage: string = 'English',
    cssOverrides?: string,
    excludeFileNames?: string[],
    bilingualMode: BilingualMode = 'none',
    wereadMode: boolean = false,
    bookStyleRoles?: BookStyleRoleMap,
    fallbackTocTitles?: Record<string, string>
  ): Promise<Blob> {
    const [variant] = await this.generateEpubVariantsFromBuffer(
      chapters,
      zipBuffer,
      opfPath,
      opfDir,
      cssFiles,
      title,
      targetLanguage,
      cssOverrides,
      excludeFileNames,
      [{ mode: bilingualMode, wereadMode, suffix: '' }],
      bookStyleRoles,
      fallbackTocTitles
    );
    return new Blob([variant.data.slice()], { type: 'application/epub+zip' });
  }

  async generateEpub(
    chapters: Chapter[],
    originalZip: JSZip,
    opfPath: string,
    opfDir: string,
    cssFiles: string[],
    title: string,
    targetLanguage: string = 'English',
    cssOverrides?: string,
    excludeFileNames?: string[],
    bilingualMode: BilingualMode = 'none',
    wereadMode: boolean = false,
    bookStyleRoles?: BookStyleRoleMap,
    fallbackTocTitles?: Record<string, string>
  ): Promise<Blob> {
    const zipBytes = await originalZip.generateAsync({
      type: 'uint8array',
      compression: 'STORE'
    });
    return this.generateEpubFromBuffer(
      chapters,
      zipBytes,
      opfPath,
      opfDir,
      cssFiles,
      title,
      targetLanguage,
      cssOverrides,
      excludeFileNames,
      bilingualMode,
      wereadMode,
      bookStyleRoles,
      fallbackTocTitles
    );
  }
}
