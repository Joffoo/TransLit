import { FootnoteNode } from '../types';
import {
  parseHtmlDocument,
  resolveRelativeEpubHref,
  normalizeEpubFilePath
} from '../utils/domAdapter';

export interface ChapterFootnoteResolution {
  fileName: string;
  chapterIndex: number;
  html: string;
  internalizedFootnotes: Record<string, FootnoteNode>; // keyed by namespaceId e.g. "0-1"
  referencedSourceKeys: string[];
  isFootnoteSource: boolean;
}

export interface FootnoteResolutionResult {
  topology: Map<string, FootnoteNode>; // keyed by "normalizedFilePath#id"
  chapters: Record<string, ChapterFootnoteResolution>; // keyed by normalizedFilePath
  footnoteSourceFiles: Set<string>; // normalizedFilePaths of standalone footnote files
  zeroOffsetPlaceholders: Record<string, string>; // keyed by normalizedFilePath
}

const FOOTNOTE_CONTAINER_ATTR_PATTERN = /(?:^|[\s_-])(fn|footnote|footnotes|endnote|endnotes|rearnote|doc-footnote|doc-endnote|doc-endnotes|fnlist)(?:$|[\s_-]|\d)/i;
const FOOTNOTE_ID_PREFIX_PATTERN = /^(fn|footnote|endnote|rearnote|note|en|nt|ftn)[-_:]?(\d+|(?=[mdclxvi])m*(c[md]|d?c*)(x[cl]|l?x*)(i[xv]|v?i*))[a-z]?$/i;
const PURE_STRUCTURAL_ID_PATTERN = /^(page|pg|fig|img|tbl|table|idx|index|ind|desc|longdesc|det|chap|chapter|sec|section|part|hd|heading|toc|nav|cover)[-_:]?\d*$/i;
const BACKLINK_ID_PATTERN = /(backlink|backref|fnref|noteref|_rnt|rnt-)/i;
const NOTEREF_ATTR_PATTERN = /\b(noteref|doc-noteref|footnote[-_]?ref|endnote[-_]?ref|fn[-_]?ref|pagebreak|doc-pagebreak)\b/i;
const EXPLICIT_NOTEREF_ATTR_PATTERN = /\b(noteref|doc-noteref|footnote[-_]?ref|endnote[-_]?ref|fn[-_]?ref)\b/i;
const BLOCK_FOOTNOTE_CONTAINER_TAGS = new Set(['DIV', 'SECTION', 'OL', 'UL', 'DL', 'ASIDE', 'P', 'LI', 'DD']);
const LEADING_ANCHOR_PREFIX_PATTERN = /^(?:[\[\(（【〔*†‡§※]+|(?:note|footnote|endnote|注|註)\s*|\d+[.．:：、]?)$/i;
const FOOTNOTE_FILE_PATTERN = /(?:^|\/|[a-z0-9_-]*[_-])(notes?|endnotes?|footnotes?|_?fn\d*)(?:[_-]split[_-]\d+|[-_]?\d*)\.(xhtml|html|xml|htm)$/i;
const HEADING_OR_SEPARATOR_TAGS = new Set(['H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'HR', 'NAV', 'SECTION']);
const STRUCTURAL_CONTAINER_TAGS = new Set([
  'BODY',
  'HTML',
  'MAIN',
  'SECTION',
  'ARTICLE',
  'NAV',
  'HEADER',
  'FOOTER',
  'OL',
  'UL',
  'DL',
  'TABLE',
  'TBODY',
  'TR',
  'FIGURE'
]);
const INLINE_WRAPPER_TAGS = new Set(['A', 'SPAN', 'SUP', 'SUB', 'EM', 'I', 'B', 'STRONG', 'SMALL']);

export class FootnoteResolver {
  public resolveAll(
    files: Record<string, string>,
    spineFileNames?: string[]
  ): FootnoteResolutionResult {
    const normalizedFiles: Record<string, string> = {};
    for (const [rawPath, content] of Object.entries(files)) {
      normalizedFiles[normalizeEpubFilePath(rawPath)] = content;
    }

    const orderedFileNames = (spineFileNames && spineFileNames.length > 0
      ? spineFileNames.map(normalizeEpubFilePath)
      : Object.keys(normalizedFiles)
    ).filter((f) => normalizedFiles[f] !== undefined);

    const docCache = new Map<string, Document>();

    const incomingLinkTargets = this.collectIncomingTargets(normalizedFiles, docCache);

    const { topology, extractedElementsByFile } = this.scanTopologyWithElements(
      normalizedFiles,
      incomingLinkTargets,
      docCache
    );

    const singleNoteFiles = this.buildSingleNoteFilesMap(topology);

    const chapters: Record<string, ChapterFootnoteResolution> = {};
    orderedFileNames.forEach((fileName, chIndex) => {
      const rawHtml = normalizedFiles[fileName];
      const resolved = this.internalizeChapterFootnotes(
        rawHtml,
        fileName,
        chIndex,
        topology,
        docCache.get(fileName),
        singleNoteFiles
      );
      chapters[fileName] = {
        ...resolved,
        isFootnoteSource: false
      };
    });

    const footnoteSourceFiles = this.identifyFootnoteSourceFiles(
      normalizedFiles,
      topology,
      extractedElementsByFile,
      chapters,
      docCache
    );

    for (const sourceFile of footnoteSourceFiles) {
      if (chapters[sourceFile]) {
        chapters[sourceFile] = {
          fileName: sourceFile,
          chapterIndex: chapters[sourceFile].chapterIndex,
          html: normalizedFiles[sourceFile],
          internalizedFootnotes: {},
          referencedSourceKeys: [],
          isFootnoteSource: true
        };
      }
    }

    const zeroOffsetPlaceholders: Record<string, string> = {};
    for (const sourceFile of footnoteSourceFiles) {
      const originalHtml = normalizedFiles[sourceFile];
      if (originalHtml) {
        zeroOffsetPlaceholders[sourceFile] = this.createZeroOffsetPlaceholder(
          originalHtml,
          sourceFile,
          docCache.get(sourceFile)
        );
      }
    }

    return {
      topology,
      chapters,
      footnoteSourceFiles,
      zeroOffsetPlaceholders
    };
  }

  private getParsedDoc(
    filePath: string,
    html: string,
    docCache?: Map<string, Document>
  ): Document {
    if (docCache) {
      const cached = docCache.get(filePath);
      if (cached) return cached;
      const parsed = parseHtmlDocument(html);
      docCache.set(filePath, parsed);
      return parsed;
    }
    return parseHtmlDocument(html);
  }

  public scanTopology(files: Record<string, string>): Map<string, FootnoteNode> {
    const normalizedFiles: Record<string, string> = {};
    for (const [rawPath, content] of Object.entries(files)) {
      normalizedFiles[normalizeEpubFilePath(rawPath)] = content;
    }
    const docCache = new Map<string, Document>();
    const incomingLinkTargets = this.collectIncomingTargets(normalizedFiles, docCache);
    return this.scanTopologyWithElements(normalizedFiles, incomingLinkTargets, docCache).topology;
  }

  private isNavigationOrIndexDoc(doc: Document, filePath: string): boolean {
    const baseName = (filePath.split('/').pop() || '').toLowerCase();
    if (/^(nav|toc|index|longdesc)\.(xhtml|html|htm|xml)$/i.test(baseName)) {
      return true;
    }
    if (
      doc.querySelector(
        'nav[epub\\:type="toc"], [role="doc-toc"], [role="doc-index"], [epub\\:type="index"], [role="doc-pagelist"]'
      )
    ) {
      return true;
    }
    const hText = (doc.querySelector('h1, h2, h3, small, .bm-title1a')?.textContent || '').trim().toLowerCase();
    if (/^(index|索引|索 引)$/i.test(hText) || doc.querySelector('div#ind.chapter, #ind.chapter')) {
      return true;
    }
    return false;
  }

  private isFootnoteId(id: string): boolean {
    if (!id) return false;
    if (BACKLINK_ID_PATTERN.test(id) || PURE_STRUCTURAL_ID_PATTERN.test(id)) return false;
    return FOOTNOTE_ID_PREFIX_PATTERN.test(id);
  }

  private hasInlineNoterefContext(el: Element, stopAtBlock?: Element): boolean {
    let curr: Element | null = el;
    while (
      curr &&
      curr !== stopAtBlock &&
      curr.tagName !== 'BODY' &&
      (curr === el || INLINE_WRAPPER_TAGS.has(curr.tagName))
    ) {
      const attrs = [
        curr.getAttribute('role') || '',
        curr.getAttribute('epub:type') || '',
        curr.getAttribute('class') || ''
      ].join(' ');
      if (EXPLICIT_NOTEREF_ATTR_PATTERN.test(attrs)) {
        return true;
      }
      curr = curr.parentElement;
    }
    return false;
  }

  private hasNoterefOrPagebreakWrapper(el: Element, block: Element): boolean {
    let curr: Element | null = el;
    while (curr && curr !== block && curr.tagName !== 'BODY') {
      const attrs = [
        curr.getAttribute('role') || '',
        curr.getAttribute('epub:type') || '',
        curr.getAttribute('class') || ''
      ].join(' ');
      if (NOTEREF_ATTR_PATTERN.test(attrs)) {
        return true;
      }
      curr = curr.parentElement;
    }
    return false;
  }

  private isInsideBlockFootnoteContainer(el: Element): boolean {
    let parent = el.parentElement;
    while (parent && parent.tagName !== 'BODY') {
      if (BLOCK_FOOTNOTE_CONTAINER_TAGS.has(parent.tagName)) {
        const candidates = [
          parent.getAttribute('epub:type') || '',
          parent.getAttribute('role') || '',
          parent.getAttribute('class') || '',
          parent.getAttribute('id') || ''
        ];
        for (const attr of candidates) {
          if (!attr || NOTEREF_ATTR_PATTERN.test(attr)) continue;
          if (FOOTNOTE_CONTAINER_ATTR_PATTERN.test(attr)) {
            return true;
          }
        }
      }
      parent = parent.parentElement;
    }
    return false;
  }

  private isBlockLeadingInlineAnchor(block: Element, target: Element): boolean {
    let precedingText = '';
    let found = false;
    const walk = (node: Node): void => {
      if (found) return;
      if (node === target) {
        found = true;
        return;
      }
      if (node.nodeType === 3) {
        precedingText += node.textContent || '';
        return;
      }
      const children = node.childNodes;
      for (let i = 0; i < children.length; i++) {
        walk(children[i]);
        if (found) return;
      }
    };
    walk(block);
    const trimmed = precedingText.replace(/\s+/g, ' ').trim();
    return trimmed.length === 0 || LEADING_ANCHOR_PREFIX_PATTERN.test(trimmed);
  }

  private isLikelyCitationLink(link: Element): boolean {
    const role = link.getAttribute('role') || link.getAttribute('epub:type') || '';
    const cls = link.getAttribute('class') || '';
    if (/backlink|backref|doc-backlink|indref|\brearnote\b/i.test(`${role} ${cls}`)) {
      return false;
    }
    if (this.isInsideBlockFootnoteContainer(link)) {
      return false;
    }
    if (this.hasInlineNoterefContext(link)) {
      return true;
    }
    const text = (link.textContent || '').replace(/\s+/g, ' ').trim();
    if (text.length === 0 || text.length > 15) {
      return false;
    }
    return true;
  }

  private collectIncomingTargets(
    normalizedFiles: Record<string, string>,
    docCache?: Map<string, Document>
  ): Map<string, Set<string>> {
    const targets = new Map<string, Set<string>>();

    for (const [filePath, html] of Object.entries(normalizedFiles)) {
      if (FOOTNOTE_FILE_PATTERN.test(filePath)) {
        continue;
      }
      const doc = this.getParsedDoc(filePath, html, docCache);
      if (this.isNavigationOrIndexDoc(doc, filePath)) {
        continue;
      }

      const links = Array.from(doc.querySelectorAll('a[href]'));
      for (const link of links) {
        if (link.closest('nav, [role="doc-toc"], [role="doc-pagelist"], [role="doc-index"], figcaption')) {
          continue;
        }
        if (!this.isLikelyCitationLink(link)) {
          continue;
        }

        const href = link.getAttribute('href') || '';
        if (!href || !href.includes('#')) continue;
        const { filePath: targetFile, hash } = resolveRelativeEpubHref(filePath, href);
        if (!targetFile || !hash) continue;
        if (BACKLINK_ID_PATTERN.test(hash)) continue;
        if (/longdesc\.(xhtml|html|htm|xml)$/i.test(targetFile)) continue;

        const key = `${targetFile}#${hash}`;
        if (!targets.has(key)) {
          targets.set(key, new Set());
        }
        targets.get(key)!.add(filePath);
      }
    }

    return targets;
  }

  private scanTopologyWithElements(
    normalizedFiles: Record<string, string>,
    incomingLinkTargets: Map<string, Set<string>>,
    docCache?: Map<string, Document>
  ): {
    topology: Map<string, FootnoteNode>;
    extractedElementsByFile: Map<string, Set<Element>>;
  } {
    const topology = new Map<string, FootnoteNode>();
    const extractedElementsByFile = new Map<string, Set<Element>>();

    for (const [filePath, html] of Object.entries(normalizedFiles)) {
      const doc = this.getParsedDoc(filePath, html, docCache);
      if (this.isNavigationOrIndexDoc(doc, filePath)) {
        extractedElementsByFile.set(filePath, new Set());
        continue;
      }

      const isDedicatedNoteFile = FOOTNOTE_FILE_PATTERN.test(filePath);
      const consumedBlocks = new Set<Element>();

      const allIdElements = Array.from(doc.body?.querySelectorAll('[id], a[name]') || []);

      const blockCandidates = new Map<
        Element,
        { primaryId: string; aliasIds: string[]; isTargeted: boolean }
      >();
      const candidateMap = new Map<Element, string>(); // blockElement -> primaryId
      for (const el of allIdElements) {
        const id = el.getAttribute('id') || el.getAttribute('name') || '';
        if (!id) continue;

        const key = `${filePath}#${id}`;
        const referencingFiles = incomingLinkTargets.get(key);
        const isTargetedFromBody = referencingFiles !== undefined && referencingFiles.size > 0;

        if (this.isFootnoteCandidate(el, id, isDedicatedNoteFile, isTargetedFromBody)) {
          const blockEl = this.resolveFootnoteStartBlock(el);
          if (
            STRUCTURAL_CONTAINER_TAGS.has(blockEl.tagName) ||
            INLINE_WRAPPER_TAGS.has(blockEl.tagName)
          ) {
            continue;
          }
          const existing = blockCandidates.get(blockEl);
          if (!existing) {
            blockCandidates.set(blockEl, {
              primaryId: id,
              aliasIds: [id],
              isTargeted: isTargetedFromBody
            });
            candidateMap.set(blockEl, id);
          } else {
            if (!existing.aliasIds.includes(id)) {
              existing.aliasIds.push(id);
            }
            const shouldUpgradePrimary =
              (isTargetedFromBody && !existing.isTargeted) ||
              (isTargetedFromBody === existing.isTargeted &&
                this.isFootnoteId(id) &&
                !this.isFootnoteId(existing.primaryId));
            if (shouldUpgradePrimary) {
              existing.primaryId = id;
              candidateMap.set(blockEl, id);
            }
            if (isTargetedFromBody) {
              existing.isTargeted = true;
            }
          }
        }
      }

      for (const [startBlock, entry] of blockCandidates.entries()) {
        if (consumedBlocks.has(startBlock)) continue;

        const id = entry.primaryId;
        const key = `${filePath}#${id}`;
        const aliasSet = new Set(entry.aliasIds);
        const { paragraphs, rawHtmlParts, consumed } = this.extractMultiParagraphFootnote(
          startBlock,
          id,
          candidateMap,
          aliasSet
        );

        consumed.forEach((c) => consumedBlocks.add(c));

        const cleanParagraphs = paragraphs
          .map((p) => p.trim())
          .filter((p) => p.length > 0);

        if (cleanParagraphs.length === 0) continue;

        const label = this.extractFootnoteLabel(startBlock, id);

        const node: FootnoteNode = {
          key,
          sourceFile: filePath,
          originalId: id,
          label,
          html: rawHtmlParts.join('\n'),
          plainText: cleanParagraphs.join('\n\n'),
          paragraphs: cleanParagraphs,
          referencedByChapters: []
        };

        for (const aliasId of entry.aliasIds) {
          topology.set(`${filePath}#${aliasId}`, node);
        }
      }

      extractedElementsByFile.set(filePath, consumedBlocks);
    }

    return { topology, extractedElementsByFile };
  }

  private isInsideFootnoteContainer(el: Element): boolean {
    let parent = el.parentElement;
    while (parent && parent.tagName !== 'BODY') {
      const pType = parent.getAttribute('epub:type') || parent.getAttribute('role') || '';
      const pClass = parent.getAttribute('class') || '';
      const pId = parent.getAttribute('id') || '';
      if (
        FOOTNOTE_CONTAINER_ATTR_PATTERN.test(pType) ||
        FOOTNOTE_CONTAINER_ATTR_PATTERN.test(pClass) ||
        FOOTNOTE_CONTAINER_ATTR_PATTERN.test(pId)
      ) {
        return true;
      }
      parent = parent.parentElement;
    }
    return false;
  }

  private isFootnoteCandidate(
    el: Element,
    id: string,
    isDedicatedNoteFile: boolean,
    isTargetedFromBody: boolean
  ): boolean {
    if (HEADING_OR_SEPARATOR_TAGS.has(el.tagName) || STRUCTURAL_CONTAINER_TAGS.has(el.tagName)) {
      return false;
    }
    if (BACKLINK_ID_PATTERN.test(id) || PURE_STRUCTURAL_ID_PATTERN.test(id)) {
      return false;
    }

    const className = el.getAttribute('class') || '';
    if (
      el.tagName === 'DIV' &&
      (el.classList.contains('chapter') ||
        /\b(chapter|part|section|index|notes)\b/i.test(className) ||
        /^(ind|notes|ch\d+|part\d+)$/i.test(id))
    ) {
      return false;
    }

    const epubType = el.getAttribute('epub:type') || el.getAttribute('role') || '';
    if (
      /\b(noteref|doc-noteref|pagebreak|doc-pagebreak)\b/i.test(epubType) ||
      /\b(noteref|pagebreak)\b/i.test(className)
    ) {
      return false;
    }

    const inFootnoteContainer = this.isInsideFootnoteContainer(el);

    if (
      INLINE_WRAPPER_TAGS.has(el.tagName) &&
      (el.textContent || '').trim().length === 0 &&
      !isDedicatedNoteFile &&
      !inFootnoteContainer
    ) {
      return false;
    }

    const block = this.resolveFootnoteStartBlock(el);
    if (
      HEADING_OR_SEPARATOR_TAGS.has(block.tagName) ||
      STRUCTURAL_CONTAINER_TAGS.has(block.tagName) ||
      INLINE_WRAPPER_TAGS.has(block.tagName)
    ) {
      return false;
    }

    if (this.hasNoterefOrPagebreakWrapper(el, block)) {
      return false;
    }

    if (INLINE_WRAPPER_TAGS.has(el.tagName) && !this.isBlockLeadingInlineAnchor(block, el)) {
      return false;
    }

    if (
      /\b(footnote|endnote|rearnote|note|doc-footnote|doc-endnote)\b/i.test(epubType) ||
      FOOTNOTE_CONTAINER_ATTR_PATTERN.test(className) ||
      this.isFootnoteId(id)
    ) {
      return true;
    }

    if (inFootnoteContainer) {
      return true;
    }

    let parent = el.parentElement;
    while (parent && parent.tagName !== 'BODY') {
      if (
        (parent.tagName === 'OL' || parent.tagName === 'UL' || parent.tagName === 'DL') &&
        (isDedicatedNoteFile || isTargetedFromBody) &&
        this.containsBacklink(block)
      ) {
        return true;
      }
      parent = parent.parentElement;
    }

    if ((isDedicatedNoteFile || isTargetedFromBody) && this.containsBacklink(block)) {
      return true;
    }

    if (isDedicatedNoteFile && isTargetedFromBody) {
      return true;
    }

    return false;
  }

  private resolveFootnoteStartBlock(el: Element): Element {
    let curr: Element = el;
    while (
      curr.parentElement &&
      INLINE_WRAPPER_TAGS.has(curr.tagName) &&
      !STRUCTURAL_CONTAINER_TAGS.has(curr.parentElement.tagName)
    ) {
      curr = curr.parentElement;
    }
    return curr;
  }

  private containsBacklink(block: Element): boolean {
    const links = Array.from(block.querySelectorAll('a[href]'));
    for (const a of links) {
      const text = (a.textContent || '').trim();
      const cls = a.getAttribute('class') || '';
      const role = a.getAttribute('role') || a.getAttribute('epub:type') || '';
      const href = a.getAttribute('href') || '';
      if (
        /backlink|backref|doc-backlink/i.test(cls) ||
        /backlink|doc-backlink/i.test(role) ||
        /^(↩|↑|↵|«|‹|\(?\[?(\d+|[ivxlcdm]+)\]?\)?\.?|\*+|†|‡|§|back|return)$/i.test(text) ||
        /#(fnref|noteref|ref|back|_?rnt|r\d)/i.test(href)
      ) {
        return true;
      }
    }
    return false;
  }

  private extractMultiParagraphFootnote(
    startBlock: Element,
    id: string,
    candidateMap: Map<Element, string>,
    sameBlockAliasIds?: Set<string>
  ): {
    paragraphs: string[];
    rawHtmlParts: string[];
    consumed: Element[];
  } {
    const paragraphs: string[] = [];
    const rawHtmlParts: string[] = [];
    const consumed: Element[] = [startBlock];

    const directChildParagraphs = Array.from(startBlock.children).filter(
      (c) => c.tagName === 'P' || c.tagName === 'BLOCKQUOTE'
    );
    const hasOtherCandidateInside = Array.from(startBlock.querySelectorAll('[id]')).some(
      (inner) => {
        const innerId = inner.getAttribute('id');
        return innerId && innerId !== id && !sameBlockAliasIds?.has(innerId) && this.isFootnoteId(innerId);
      }
    );

    if (directChildParagraphs.length > 0 && !hasOtherCandidateInside) {
      for (const p of directChildParagraphs) {
        const cleaned = this.cleanFootnoteParagraphNode(p);
        if (cleaned.text) {
          paragraphs.push(cleaned.text);
          rawHtmlParts.push(`<p>${cleaned.html}</p>`);
        }
      }
      return { paragraphs, rawHtmlParts, consumed };
    }

    const firstCleaned = this.cleanFootnoteParagraphNode(startBlock);
    if (firstCleaned.text) {
      paragraphs.push(firstCleaned.text);
      rawHtmlParts.push(`<p>${firstCleaned.html}</p>`);
    }

    if (startBlock.tagName === 'ASIDE' || startBlock.tagName === 'LI') {
      return { paragraphs, rawHtmlParts, consumed };
    }

    let sibling = startBlock.nextElementSibling;
    while (sibling) {
      if (HEADING_OR_SEPARATOR_TAGS.has(sibling.tagName)) {
        break;
      }

      if (candidateMap.has(sibling)) {
        break;
      }

      const siblingId = sibling.getAttribute('id') || '';
      if (siblingId && this.isFootnoteId(siblingId)) {
        break;
      }
      const nestedCandidate = Array.from(sibling.querySelectorAll('[id], a[name]')).some((el) => {
        const innerId = el.getAttribute('id') || el.getAttribute('name') || '';
        return innerId && (candidateMap.has(el) || this.isFootnoteId(innerId));
      });
      if (nestedCandidate) {
        break;
      }

      if (this.startsWithBacklinkOrCitationNumber(sibling)) {
        break;
      }

      if (paragraphs.length >= 6) {
        break;
      }

      if (sibling.tagName === 'P' || sibling.tagName === 'BLOCKQUOTE') {
        const cleanedSib = this.cleanFootnoteParagraphNode(sibling);
        if (cleanedSib.text) {
          paragraphs.push(cleanedSib.text);
          rawHtmlParts.push(`<p>${cleanedSib.html}</p>`);
        }
        consumed.push(sibling);
        sibling = sibling.nextElementSibling;
      } else {
        break;
      }
    }

    return { paragraphs, rawHtmlParts, consumed };
  }

  private startsWithBacklinkOrCitationNumber(el: Element): boolean {
    const firstLink = el.querySelector('a[href]');
    if (!firstLink) return false;

    const fullText = (el.textContent || '').trim();
    const linkText = (firstLink.textContent || '').trim();
    if (
      linkText &&
      fullText.startsWith(linkText) &&
      /^(\[?\d+\]?\.?|\*+|†|‡|§|↩|↑)$/i.test(linkText)
    ) {
      return true;
    }
    return false;
  }

  private extractFootnoteLabel(startBlock: Element, fallbackId: string): string {
    const firstLink = startBlock.querySelector('a[href]');
    if (firstLink) {
      const linkText = (firstLink.textContent || '').trim();
      const cleaned = linkText.replace(/^[\[\(]|[\]\)\.:]$/g, '').trim();
      if (cleaned && /^(\d+|\*+|†|‡|[a-z])$/i.test(cleaned)) {
        return cleaned;
      }
    }
    const numMatch = fallbackId.match(/(\d+)$/);
    return numMatch ? numMatch[1] : fallbackId;
  }

  private cleanFootnoteParagraphNode(el: Element): { text: string; html: string } {
    const clone = el.cloneNode(true) as Element;
    let removedLeadingBacklink = false;

    for (const rubyMeta of Array.from(clone.querySelectorAll('rt, rp, rtc'))) {
      rubyMeta.remove();
    }
    for (const rubyWrap of Array.from(clone.querySelectorAll('ruby, rb')).reverse()) {
      if (!rubyWrap.parentNode) continue;
      rubyWrap.replaceWith(...Array.from(rubyWrap.childNodes));
    }

    const links = Array.from(clone.querySelectorAll('a[href]'));
    for (const a of links) {
      const linkText = (a.textContent || '').trim();
      const cls = a.getAttribute('class') || '';
      const role = a.getAttribute('role') || a.getAttribute('epub:type') || '';
      const trimmedCloneText = (clone.textContent || '').trim();
      const isLeadingBacklink =
        Boolean(linkText) &&
        trimmedCloneText.startsWith(linkText) &&
        /^(\[?\d+\]?\.?|\*+|†|‡)$/.test(linkText);
      const isExplicitBacklink =
        /backlink|backref|doc-backlink/i.test(cls) ||
        /backlink|doc-backlink/i.test(role) ||
        /^(↩|↑|↵|«|‹|back|return)$/i.test(linkText);

      if (isExplicitBacklink || isLeadingBacklink) {
        if (isLeadingBacklink || (Boolean(linkText) && trimmedCloneText.startsWith(linkText))) {
          removedLeadingBacklink = true;
        }
        a.remove();
      }
    }

    let html = clone.innerHTML.trim();
    let text = (clone.textContent || '').replace(/\s+/g, ' ').trim();

    if (removedLeadingBacklink) {
      html = html
        .replace(
          /^(?:<(?:sup|sub|span|b|strong|i|em)\b[^>]*>\s*<\/(?:sup|sub|span|b|strong|i|em)>\s*)+/i,
          ''
        )
        .trim();
    }

    const leadingPrefixRegex = removedLeadingBacklink
      ? /^(?:(?:\[\d+\]|\(\d+\))(?:\s*[.．:：、])?|\d+[.．:：、]|\.(?!\.)|[．:：、])\s*/
      : /^(?:(?:\[\d+\]|\(\d+\))(?:\s*[.．:：、])?|\d+[.．:：、])\s*/;

    html = html.replace(leadingPrefixRegex, '').trim();
    text = text.replace(leadingPrefixRegex, '').trim();

    return { text, html };
  }

  private buildSingleNoteFilesMap(topology: Map<string, FootnoteNode>): Map<string, FootnoteNode> {
    const nodesByFile = new Map<string, Set<FootnoteNode>>();
    for (const node of topology.values()) {
      let set = nodesByFile.get(node.sourceFile);
      if (!set) {
        set = new Set<FootnoteNode>();
        nodesByFile.set(node.sourceFile, set);
      }
      set.add(node);
    }

    const singleNoteFiles = new Map<string, FootnoteNode>();
    for (const [filePath, nodeSet] of nodesByFile.entries()) {
      if (FOOTNOTE_FILE_PATTERN.test(filePath) && nodeSet.size === 1) {
        const [onlyNode] = Array.from(nodeSet);
        singleNoteFiles.set(filePath, onlyNode);
      }
    }
    return singleNoteFiles;
  }

  private isCitationMarkerLink(link: Element): boolean {
    if (this.hasInlineNoterefContext(link)) {
      return true;
    }
    if (link.querySelector('sup') !== null || link.closest('sup') !== null) {
      return true;
    }
    const text = (link.textContent || '').replace(/\s+/g, ' ').trim();
    return /^(?:\*+|†|‡|§|※|[\[\(]?\d{1,3}[\]\)]?)$/.test(text);
  }

  private resolveLinkFootnoteKey(
    normalizedChapterFile: string,
    link: Element,
    topology: Map<string, FootnoteNode>,
    singleNoteFiles?: Map<string, FootnoteNode>
  ): string | null {
    const rawHref = (link.getAttribute('href') || '').trim();
    if (!rawHref || /^(https?:|mailto:|tel:|data:|javascript:)/i.test(rawHref)) {
      return null;
    }

    const { filePath: targetFile, hash } = resolveRelativeEpubHref(normalizedChapterFile, rawHref);
    if (!targetFile) {
      return null;
    }

    if (FOOTNOTE_FILE_PATTERN.test(normalizedChapterFile) && targetFile !== normalizedChapterFile) {
      return null;
    }

    if (hash) {
      const sourceKey = `${targetFile}#${hash}`;
      return topology.has(sourceKey) ? sourceKey : null;
    }

    if (singleNoteFiles && targetFile !== normalizedChapterFile) {
      const singleNode = singleNoteFiles.get(targetFile);
      if (singleNode && this.isCitationMarkerLink(link)) {
        return singleNode.key;
      }
    }

    return null;
  }

  public internalizeChapterFootnotes(
    chapterHtml: string,
    chapterFileName: string,
    chapterIndex: number,
    topology: Map<string, FootnoteNode>,
    cachedDoc?: Document,
    singleNoteFiles?: Map<string, FootnoteNode>
  ): ChapterFootnoteResolution {
    const normalizedChapterFile = normalizeEpubFilePath(chapterFileName);
    const internalizedFootnotes: Record<string, FootnoteNode> = {};
    const referencedSourceKeys: string[] = [];

    if (topology.size === 0) {
      return {
        fileName: normalizedChapterFile,
        chapterIndex,
        html: chapterHtml,
        internalizedFootnotes,
        referencedSourceKeys,
        isFootnoteSource: false
      };
    }

    const probeDoc = cachedDoc || parseHtmlDocument(chapterHtml);

    if (this.isNavigationOrIndexDoc(probeDoc, normalizedChapterFile)) {
      return {
        fileName: normalizedChapterFile,
        chapterIndex,
        html: chapterHtml,
        internalizedFootnotes,
        referencedSourceKeys,
        isFootnoteSource: false
      };
    }

    let hasAnyFootnoteTarget = false;
    const probeLinks = probeDoc.body?.querySelectorAll('a[href]');
    if (probeLinks && probeLinks.length > 0) {
      for (const link of Array.from(probeLinks)) {
        if (this.resolveLinkFootnoteKey(normalizedChapterFile, link, topology, singleNoteFiles)) {
          hasAnyFootnoteTarget = true;
          break;
        }
      }
    }

    if (!hasAnyFootnoteTarget) {
      return {
        fileName: normalizedChapterFile,
        chapterIndex,
        html: chapterHtml,
        internalizedFootnotes,
        referencedSourceKeys,
        isFootnoteSource: false
      };
    }

    const doc = cachedDoc ? parseHtmlDocument(chapterHtml) : probeDoc;

    const sourceKeyToNamespaceId = new Map<string, string>();
    const citationOccurrenceCount = new Map<string, number>();
    let uniqueCounter = 0;

    const samePageFootnoteIds = new Set<string>();
    const samePageFootnoteBlocks = new Set<Element>();
    const samePageCandidateMap = new Map<Element, string>();
    for (const [, node] of topology.entries()) {
      if (node.sourceFile === normalizedChapterFile) {
        samePageFootnoteIds.add(node.originalId);
        const defEl = doc.getElementById(node.originalId);
        if (defEl) {
          const blockEl = this.resolveFootnoteStartBlock(defEl);
          if (!STRUCTURAL_CONTAINER_TAGS.has(blockEl.tagName)) {
            samePageCandidateMap.set(blockEl, node.originalId);
          }
        }
      }
    }
    const samePageBlocksByOrigId = new Map<string, Element[]>();
    for (const [blockEl, origId] of samePageCandidateMap.entries()) {
      const { consumed } = this.extractMultiParagraphFootnote(blockEl, origId, samePageCandidateMap);
      samePageBlocksByOrigId.set(origId, consumed);
      consumed.forEach((el) => samePageFootnoteBlocks.add(el));
    }

    const links = Array.from(doc.body?.querySelectorAll('a[href]') || []);
    for (const link of links) {
      if (link.closest('nav, [role="doc-toc"], [role="doc-pagelist"], [role="doc-index"], figcaption')) {
        continue;
      }

      if (!this.isLikelyCitationLink(link)) {
        continue;
      }

      if (this.isInsideSamePageFootnoteDef(link, samePageFootnoteIds, samePageFootnoteBlocks)) {
        continue;
      }

      const sourceKey = this.resolveLinkFootnoteKey(
        normalizedChapterFile,
        link,
        topology,
        singleNoteFiles
      );
      if (!sourceKey) continue;

      const targetNode = topology.get(sourceKey);
      if (!targetNode) continue;

      let namespaceId = sourceKeyToNamespaceId.get(sourceKey);
      if (!namespaceId) {
        uniqueCounter++;
        namespaceId = `${chapterIndex}-${uniqueCounter}`;
        sourceKeyToNamespaceId.set(sourceKey, namespaceId);
        referencedSourceKeys.push(sourceKey);

        if (!targetNode.referencedByChapters.includes(chapterIndex)) {
          targetNode.referencedByChapters.push(chapterIndex);
        }

        internalizedFootnotes[namespaceId] = {
          ...targetNode,
          namespaceId
        };
      }

      const prevCount = citationOccurrenceCount.get(namespaceId) || 0;
      citationOccurrenceCount.set(namespaceId, prevCount + 1);
      const refId = prevCount === 0 ? `fnref-${namespaceId}` : `fnref-${namespaceId}-${prevCount + 1}`;

      link.setAttribute('id', refId);
      link.setAttribute('href', `#fn-${namespaceId}`);
      link.setAttribute('epub:type', 'noteref');
      link.setAttribute('class', 'noteref');
      link.setAttribute('data-fn-id', namespaceId);
    }

    if (samePageFootnoteIds.size > 0 && Object.keys(internalizedFootnotes).length > 0) {
      const internalizedOrigIds = new Set(
        Object.values(internalizedFootnotes).map((n) => n.originalId)
      );
      for (const origId of samePageFootnoteIds) {
        if (!internalizedOrigIds.has(origId)) continue;
        const blocksToRemove = samePageBlocksByOrigId.get(origId);
        if (blocksToRemove && blocksToRemove.length > 0) {
          for (const blockEl of blocksToRemove) {
            if (!blockEl.querySelector('a[epub\\:type="noteref"], a.noteref')) {
              const parentContainer = blockEl.parentElement;
              blockEl.remove();
              this.cleanupEmptyFootnoteContainers(parentContainer);
            }
          }
        } else {
          const defEl = doc.getElementById(origId);
          if (defEl) {
            const blockEl = this.resolveFootnoteStartBlock(defEl);
            if (!blockEl.querySelector('a[epub\\:type="noteref"], a.noteref')) {
              const parentContainer = blockEl.parentElement;
              blockEl.remove();
              this.cleanupEmptyFootnoteContainers(parentContainer);
            }
          }
        }
      }
    }

    const updatedBodyInner = doc.body ? doc.body.innerHTML : chapterHtml;
    let updatedFullHtml = chapterHtml;
    if (/<body[^>]*>[\s\S]*<\/body>/i.test(chapterHtml)) {
      updatedFullHtml = chapterHtml.replace(
        /(<body[^>]*>)[\s\S]*(<\/body>)/i,
        (_, openTag, closeTag) => `${openTag}\n${updatedBodyInner}\n${closeTag}`
      );
    } else {
      updatedFullHtml = updatedBodyInner;
    }

    return {
      fileName: normalizedChapterFile,
      chapterIndex,
      html: updatedFullHtml,
      internalizedFootnotes,
      referencedSourceKeys,
      isFootnoteSource: false
    };
  }

  private cleanupEmptyFootnoteContainers(container: Element | null): void {
    let curr = container;
    while (curr && curr.tagName !== 'BODY') {
      const nextParent = curr.parentElement;
      const text = (curr.textContent || '').trim();
      const hasMedia = Boolean(curr.querySelector('img, svg, image'));
      if (text.length === 0 && !hasMedia) {
        curr.remove();
        curr = nextParent;
      } else {
        break;
      }
    }
  }

  private isInsideSamePageFootnoteDef(
    el: Element,
    samePageFootnoteIds: Set<string>,
    samePageFootnoteBlocks: Set<Element>
  ): boolean {
    if (samePageFootnoteIds.size === 0) return false;
    let curr: Element | null = el;
    while (curr && curr.tagName !== 'BODY') {
      if (samePageFootnoteBlocks.has(curr)) {
        return true;
      }
      const id = curr.getAttribute('id') || '';
      const epubType = curr.getAttribute('epub:type') || curr.getAttribute('role') || '';
      const cls = curr.getAttribute('class') || '';
      if (
        (id && samePageFootnoteIds.has(id) && curr !== el) ||
        /\b(footnote|endnote|doc-footnote|doc-endnote|doc-endnotes)\b/i.test(epubType) ||
        /\b(fnlist|footnotes|endnotes)\b/i.test(cls)
      ) {
        return true;
      }
      curr = curr.parentElement;
    }
    return false;
  }

  private identifyFootnoteSourceFiles(
    normalizedFiles: Record<string, string>,
    topology: Map<string, FootnoteNode>,
    extractedElementsByFile: Map<string, Set<Element>>,
    chapters: Record<string, ChapterFootnoteResolution>,
    docCache?: Map<string, Document>
  ): Set<string> {
    const footnoteSourceFiles = new Set<string>();

    const notesByFile = new Map<string, FootnoteNode[]>();
    const seenNodes = new Set<FootnoteNode>();
    for (const node of topology.values()) {
      if (seenNodes.has(node)) continue;
      seenNodes.add(node);
      if (!notesByFile.has(node.sourceFile)) {
        notesByFile.set(node.sourceFile, []);
      }
      notesByFile.get(node.sourceFile)!.push(node);
    }

    for (const [filePath, nodes] of notesByFile.entries()) {
      if (nodes.length === 0) continue;

      const selfChapterIndex = chapters[filePath]?.chapterIndex;
      let crossFileInternalizedCount = 0;
      for (const node of nodes) {
        const hasExternalInternalization =
          selfChapterIndex === undefined
            ? node.referencedByChapters.length > 0
            : node.referencedByChapters.some((idx) => idx !== selfChapterIndex);
        if (hasExternalInternalization) {
          crossFileInternalizedCount++;
        }
      }

      if (crossFileInternalizedCount === 0) {
        continue;
      }

      const html = normalizedFiles[filePath];
      if (!html) continue;

      const doc = this.getParsedDoc(filePath, html, docCache);
      const cloneBody = doc.body?.cloneNode(true) as HTMLElement | undefined;
      if (!cloneBody) continue;

      cloneBody.querySelectorAll('h1, h2, h3, h4, h5, h6, hr').forEach((h) => h.remove());
      for (const node of nodes) {
        const safeId = node.originalId.replace(/"/g, '\\"');
        const el = cloneBody.querySelector(`[id="${safeId}"]`);
        if (el) {
          const block = this.resolveFootnoteStartBlock(el);
          if (!STRUCTURAL_CONTAINER_TAGS.has(block.tagName)) {
            block.remove();
          }
        }
      }

      const consumedCount = extractedElementsByFile.get(filePath)?.size || 0;
      const totalBodyBlocks = doc.body?.querySelectorAll('p, li, aside, dd').length || 1;
      const isDedicatedFileName = FOOTNOTE_FILE_PATTERN.test(filePath);

      const remainingText = (cloneBody.textContent || '').replace(/\s+/g, ' ').trim();

      if (remainingText.length > 300) {
        continue;
      }

      const headings = Array.from(doc.querySelectorAll('h1, h2, h3, small, .top, .title2, title'))
        .map((el) => (el.textContent || '').trim());
      const isNotesHeading = headings.some((h) =>
        /^(translator[’'s\s]*)?(notes?|endnotes?|footnotes?|注释|尾注|注)$/i.test(h)
      );
      const isDedicatedNoteFile = isDedicatedFileName || isNotesHeading;

      const isHighDensityFootnoteFile =
        consumedCount / totalBodyBlocks >= 0.85 &&
        nodes.length >= 3 &&
        remainingText.length < 50;

      if (
        crossFileInternalizedCount >= nodes.length * 0.5 &&
        (isDedicatedNoteFile || isHighDensityFootnoteFile)
      ) {
        footnoteSourceFiles.add(filePath);
      }
    }

    return footnoteSourceFiles;
  }

  private escapeXml(unsafe: string): string {
    return String(unsafe).replace(/[<>&'"]/g, (c) => {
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
  }

  public createZeroOffsetPlaceholder(
    originalXhtml: string,
    _fileName?: string,
    cachedDoc?: Document
  ): string {
    const doc = cachedDoc || parseHtmlDocument(originalXhtml);
    const titleText =
      doc.querySelector('title')?.textContent?.trim() ||
      doc.querySelector('h1, h2, h3')?.textContent?.trim() ||
      'Notes';
    const safeTitle = this.escapeXml(titleText);

    const topElementWithId = doc.body?.querySelector('h1[id], h2[id], div[id], section[id]');
    const rawId = topElementWithId?.getAttribute('id');
    const preservedIdAttr = rawId ? ` id="${this.escapeXml(rawId)}"` : '';

    const placeholderBody = `<div class="translit-zero-offset-placeholder" data-zero-offset="true"${preservedIdAttr}>
  <h1>${safeTitle}</h1>
  <p class="zero-offset-notice">本书所有注释均已自动整合内化至对应正文章节。在阅读正文时点击角标编号，即可直接唤起交互式悬浮气泡查阅注释内容。</p>
</div>`;

    if (/<body[^>]*>[\s\S]*<\/body>/i.test(originalXhtml)) {
      return originalXhtml.replace(
        /(<body[^>]*>)[\s\S]*(<\/body>)/i,
        (_, openTag, closeTag) => `${openTag}\n${placeholderBody}\n${closeTag}`
      );
    }

    return `<?xml version="1.0" encoding="utf-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
<head>
  <title>${safeTitle}</title>
</head>
<body>
${placeholderBody}
</body>
</html>`;
  }
}
