import React, { useEffect, useMemo, useRef, useState } from 'react';
import { X } from 'lucide-react';
import { BookStyleRoleMap, Chapter, FootnoteNode } from '../types';
import { PersistenceService } from '../services/persistenceService';
import {
  DomMutationEngine,
  parseEpubCssProfiles,
  restoreHeadingPrefixesFromSource
} from '../services/domMutationEngine';
import {
  applyHetiTextTypography,
  BILINGUAL_EPUB_CSS,
  buildAdaptiveChineseTypographyCss,
  EPUB3_POPUP_FOOTNOTE_CSS,
  stripInlineFontFamilyForChineseEpub
} from '../services/epubTypography';
import { replaceFootnoteSlotTokens } from '../services/footnotePool';
import { stripBlockProtocolMarkers } from '../utils/blockProtocol';
import logoUrl from '../logo.svg';

const sharedDomEngine = new DomMutationEngine();

export const LogoWatermark: React.FC = () => (
  <div className="flex flex-col items-center justify-center opacity-25 select-none pointer-events-none">
    <img src={logoUrl} alt="TransLit" className="w-12 h-12 object-contain grayscale" />
  </div>
);

export function formatMarkdownForPreview(
  md: string,
  internalizedFootnotes?: Record<string, FootnoteNode>,
  translatedFootnotes?: Record<string, string>,
  options?: { isTranslation?: boolean; sourceMarkdown?: string }
): string {
  if (!md) return '';
  let text = stripBlockProtocolMarkers(md);
  if (options?.sourceMarkdown) {
    text = restoreHeadingPrefixesFromSource(options.sourceMarkdown, text);
  }
  if (options?.isTranslation) {
    text = applyHetiTextTypography(text);
  }
  text = replaceFootnoteSlotTokens(text, (fnId) => {
    const cleanId = fnId.replace(/^fn-/, '');
    const node =
      internalizedFootnotes?.[fnId] ||
      internalizedFootnotes?.[cleanId] ||
      internalizedFootnotes?.[`fn-${cleanId}`];
    const label = node?.label || cleanId;
    const translated =
      translatedFootnotes?.[cleanId] ||
      translatedFootnotes?.[fnId] ||
      translatedFootnotes?.[`fn-${cleanId}`];
    const tooltip = (translated || node?.plainText || '').replace(/"/g, '&quot;').trim();
    return tooltip ? `[注${label}](#fn-${cleanId} "${tooltip}")` : `[注${label}](#fn-${cleanId})`;
  });
  return text;
}

function normalizePosixPath(path: string): string {
  const parts = path.replace(/\\/g, '/').split('/');
  const out: string[] = [];
  for (const part of parts) {
    if (!part || part === '.') continue;
    if (part === '..') out.pop();
    else out.push(part);
  }
  return out.join('/');
}

function buildImageCandidatePaths(rawSrc: string, chapterPath?: string, opfDir?: string): string[] {
  const clean = rawSrc.split('#')[0].split('?')[0].trim();
  if (!clean) return [];
  const candidates = new Set<string>();
  const add = (p: string) => {
    const norm = normalizePosixPath(p);
    if (norm) candidates.add(norm);
    try {
      const dec = normalizePosixPath(decodeURIComponent(p));
      if (dec) candidates.add(dec);
    } catch {}
  };

  add(clean.replace(/^\/+/, ''));

  if (chapterPath) {
    const dir = chapterPath.includes('/') ? chapterPath.slice(0, chapterPath.lastIndexOf('/')) : '';
    if (dir) add(`${dir}/${clean}`);
  }
  if (opfDir) {
    add(`${opfDir}/${clean}`);
  }

  const base = clean.split('/').pop();
  if (base) {
    add(`images/${base}`);
    add(`Images/${base}`);
    add(`OEBPS/images/${base}`);
    add(`OEBPS/Images/${base}`);
    if (opfDir) {
      add(`${opfDir}/images/${base}`);
      add(`${opfDir}/Images/${base}`);
    }
  }

  return Array.from(candidates);
}

async function resolveBlobFromPersistence(
  persistence: PersistenceService,
  rawSrc: string,
  chapterPath?: string,
  opfDir?: string,
  allImagesCache?: Record<string, Blob>
): Promise<Blob | null> {
  const candidates = buildImageCandidatePaths(rawSrc, chapterPath, opfDir);
  for (const cand of candidates) {
    const direct = await persistence.getImage(cand);
    if (direct) return direct;
  }

  const baseLower = rawSrc.split('#')[0].split('?')[0].split('/').pop()?.toLowerCase();
  if (!baseLower) return null;

  const imagesMap = allImagesCache || (await persistence.loadImages());
  for (const [key, blob] of Object.entries(imagesMap)) {
    const keyBase = key.split('/').pop()?.toLowerCase();
    if (keyBase === baseLower) return blob;
  }
  return null;
}

export interface MarkdownImageProps {
  src?: string;
  alt?: string;
  chapterPath?: string;
  persistence: PersistenceService;
}

export const MarkdownImage: React.FC<MarkdownImageProps> = ({
  src,
  alt,
  chapterPath,
  persistence
}) => {
  const [resolvedUrl, setResolvedUrl] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    let objectUrl: string | null = null;

    if (!src) {
      setResolvedUrl(null);
      return;
    }

    if (/^(data:|https?:|blob:)/i.test(src)) {
      setResolvedUrl(src);
      return;
    }

    resolveBlobFromPersistence(persistence, src, chapterPath)
      .then((blob) => {
        if (!active) return;
        if (blob) {
          objectUrl = URL.createObjectURL(blob);
          setResolvedUrl(objectUrl);
        } else {
          setResolvedUrl(null);
        }
      })
      .catch(() => {
        if (active) setResolvedUrl(null);
      });

    return () => {
      active = false;
      if (objectUrl) {
        try {
          URL.revokeObjectURL(objectUrl);
        } catch {}
      }
    };
  }, [src, chapterPath, persistence]);

  if (!resolvedUrl) return null;

  return (
    <img
      src={resolvedUrl}
      alt={alt || ''}
      className="my-5 mx-auto max-w-full h-auto border border-[#D9D9D9]"
    />
  );
};

export interface EpubFinishedPreviewProps {
  chapter: Chapter;
  displayMode: 'translation' | 'bilingual' | 'source';
  bookCssTexts?: string[];
  bookStyleRoles?: BookStyleRoleMap;
  opfDir?: string;
  persistence: PersistenceService;
  isStreamingCurrentChapter?: boolean;
  forceOriginal?: boolean;
}

const EINK_PREVIEW_OVERRIDE_CSS = `
html, body {
  margin: 0 !important;
  padding: 0 !important;
  background: #FFFFFF !important;
  color: #0A0A0A !important;
  overflow: hidden !important;
  height: auto !important;
  min-height: 0 !important;
}
body {
  font-family: "Cormorant Garamond", "Noto Serif SC", "Songti SC", Georgia, serif !important;
  font-size: 16.5px !important;
  line-height: 1.92 !important;
  letter-spacing: 0.015em !important;
  -webkit-font-smoothing: antialiased;
}
img, svg {
  max-width: 100% !important;
  height: auto !important;
}
a {
  color: #0A0A0A !important;
  text-decoration: underline;
  text-underline-offset: 3px;
}
a[epub\\:type="noteref"], a.translit-noteref, a.duokan-footnote {
  color: #0A0A0A !important;
  font-weight: 600 !important;
  cursor: pointer;
}
aside[epub\\:type="footnote"],
aside[epub\\:type="rearnote"],
aside[epub\\:type="endnote"],
.duokan-footnote-content {
  display: none !important;
}
.translit-preview-footnotes {
  margin-top: 2.4em;
  padding-top: 1.1em;
  border-top: 1px solid #0A0A0A;
  font-size: 0.86em;
  color: #3A3A3A;
  line-height: 1.75;
}
.translit-preview-footnotes p {
  text-indent: 0 !important;
  margin: 0.45em 0 !important;
}
`;

export const EpubFinishedPreview: React.FC<EpubFinishedPreviewProps> = ({
  chapter,
  displayMode,
  bookCssTexts = [],
  bookStyleRoles,
  opfDir = '',
  persistence,
  isStreamingCurrentChapter = false,
  forceOriginal = false
}) => {
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const [iframeHeight, setIframeHeight] = useState<number>(480);
  const [srcDocHtml, setSrcDocHtml] = useState<string>('');
  const [isResolvingImages, setIsResolvingImages] = useState<boolean>(false);
  const [activeFootnote, setActiveFootnote] = useState<{ label: string; text: string } | null>(null);
  const blobUrlsRef = useRef<string[]>([]);

  const cssProfiles = useMemo(() => parseEpubCssProfiles(bookCssTexts), [bookCssTexts]);

  const effectiveDisplayMode = useMemo<'translation' | 'bilingual' | 'source'>(() => {
    if (forceOriginal || displayMode === 'source') return 'source';
    const hasTranslation = Boolean((chapter.proofreadMarkdown || chapter.translatedMarkdown || '').trim());
    if (!hasTranslation) return 'source';
    return displayMode;
  }, [forceOriginal, displayMode, chapter.proofreadMarkdown, chapter.translatedMarkdown]);

  const renderedXhtml = useMemo(() => {
    const rawHtml = chapter.content || '';
    if (!rawHtml) return '';

    if (effectiveDisplayMode === 'source') {
      return rawHtml;
    }

    const translatedPayload = chapter.proofreadMarkdown || chapter.translatedMarkdown || '';
    try {
      const mutated = sharedDomEngine.mutateDomInPlace(rawHtml, translatedPayload, {
        internalizedFootnotes: chapter.internalizedFootnotes,
        translatedFootnotes: chapter.translatedFootnotes,
        sourcePayloadWithSlots: chapter.markdown,
        bilingualMode: effectiveDisplayMode === 'bilingual' ? 'target_first' : 'none',
        wereadMode: false,
        cssProfiles,
        bookStyleRoles,
        applyChineseTypography: true,
        isStreaming: isStreamingCurrentChapter
      });
      return stripInlineFontFamilyForChineseEpub(mutated);
    } catch (e) {
      console.error('[EpubFinishedPreview] mutateDomInPlace failed:', e);
      return rawHtml;
    }
  }, [
    chapter.content,
    chapter.markdown,
    chapter.translatedMarkdown,
    chapter.proofreadMarkdown,
    chapter.internalizedFootnotes,
    chapter.translatedFootnotes,
    effectiveDisplayMode,
    cssProfiles,
    bookStyleRoles,
    isStreamingCurrentChapter
  ]);

  const combinedStyles = useMemo(() => {
    const adaptiveCss =
      effectiveDisplayMode !== 'source'
        ? buildAdaptiveChineseTypographyCss(bookCssTexts, bookStyleRoles, cssProfiles)
        : '';
    return [
      ...bookCssTexts,
      EPUB3_POPUP_FOOTNOTE_CSS,
      effectiveDisplayMode === 'bilingual' ? BILINGUAL_EPUB_CSS : '',
      adaptiveCss,
      EINK_PREVIEW_OVERRIDE_CSS
    ]
      .filter(Boolean)
      .join('\n\n');
  }, [bookCssTexts, bookStyleRoles, cssProfiles, effectiveDisplayMode]);

  useEffect(() => {
    let cancelled = false;

    const cleanupBlobs = () => {
      for (const u of blobUrlsRef.current) {
        try {
          URL.revokeObjectURL(u);
        } catch {}
      }
      blobUrlsRef.current = [];
    };

    const prepareDocument = async () => {
      cleanupBlobs();
      if (!renderedXhtml) {
        setSrcDocHtml('');
        return;
      }

      const parser = new DOMParser();
      let doc = parser.parseFromString(renderedXhtml, 'application/xhtml+xml');
      if (doc.querySelector('parsererror')) {
        doc = parser.parseFromString(renderedXhtml, 'text/html');
      }

      const imgNodes = Array.from(doc.querySelectorAll('img, image'));
      if (imgNodes.length > 0) {
        setIsResolvingImages(true);
        let allImagesCache: Record<string, Blob> | undefined;
        const urlCache = new Map<string, string>();

        for (const node of imgNodes) {
          const isSvgImg = node.tagName.toLowerCase() === 'image';
          const attrName = isSvgImg
            ? node.hasAttribute('xlink:href')
              ? 'xlink:href'
              : 'href'
            : 'src';
          const rawSrc = node.getAttribute(attrName) || '';
          if (!rawSrc || /^(data:|https?:|blob:)/i.test(rawSrc)) continue;

          let blobUrl = urlCache.get(rawSrc);
          if (!blobUrl) {
            if (!allImagesCache) {
              try {
                allImagesCache = await persistence.loadImages();
              } catch {
                allImagesCache = {};
              }
            }
            const blob = await resolveBlobFromPersistence(
              persistence,
              rawSrc,
              chapter.fileName,
              opfDir,
              allImagesCache
            );
            if (cancelled) return;
            if (blob) {
              blobUrl = URL.createObjectURL(blob);
              urlCache.set(rawSrc, blobUrl);
              blobUrlsRef.current.push(blobUrl);
            }
          }
          if (blobUrl) {
            node.setAttribute(attrName, blobUrl);
          }
        }
        if (!cancelled) setIsResolvingImages(false);
      }

      doc.querySelectorAll('link[rel="stylesheet"]').forEach((link) => {
        const href = link.getAttribute('href') || '';
        if (!href.startsWith('http') && !href.startsWith('data:')) {
          link.remove();
        }
      });

      const head = doc.querySelector('head') || doc.documentElement;
      const styleEl = doc.createElement('style');
      styleEl.textContent = combinedStyles;
      head.appendChild(styleEl);

      // Render internalized footnotes as a crisp bottom colophon inside the preview
      const asides = Array.from(doc.querySelectorAll('aside[id]'));
      if (asides.length > 0 && doc.body) {
        const footerDiv = doc.createElement('div');
        footerDiv.className = 'translit-preview-footnotes';
        for (const aside of asides) {
          const text = (aside.textContent || '').trim();
          if (!text) continue;
          const p = doc.createElement('p');
          const id = aside.getAttribute('id') || '';
          const numMatch = id.match(/(\d+)/);
          const label = numMatch ? `[${numMatch[1]}]` : '';
          if (label) {
            const strong = doc.createElement('strong');
            strong.style.fontFamily = '"IBM Plex Mono", monospace';
            strong.style.color = '#0A0A0A';
            strong.style.marginRight = '6px';
            strong.textContent = label;
            p.appendChild(strong);
          }
          p.appendChild(doc.createTextNode(text));
          footerDiv.appendChild(p);
        }
        if (footerDiv.childNodes.length > 0) {
          doc.body.appendChild(footerDiv);
        }
      } else if (
        effectiveDisplayMode === 'source' &&
        chapter.internalizedFootnotes &&
        Object.keys(chapter.internalizedFootnotes).length > 0 &&
        doc.body
      ) {
        const footerDiv = doc.createElement('div');
        footerDiv.className = 'translit-preview-footnotes';
        for (const [key, node] of Object.entries(chapter.internalizedFootnotes)) {
          const cleanKey = key.replace(/^fn-/, '');
          const text = (node.plainText || '').trim();
          if (!text) continue;
          const p = doc.createElement('p');
          const strong = doc.createElement('strong');
          strong.style.fontFamily = '"IBM Plex Mono", monospace';
          strong.style.color = '#0A0A0A';
          strong.style.marginRight = '6px';
          strong.textContent = `[${node.label || cleanKey}]`;
          p.appendChild(strong);
          p.appendChild(doc.createTextNode(text));
          footerDiv.appendChild(p);
        }
        if (footerDiv.childNodes.length > 0) {
          doc.body.appendChild(footerDiv);
        }
      }

      const serialized = `<!DOCTYPE html>\n${doc.documentElement.outerHTML}`;
      if (!cancelled) {
        setSrcDocHtml(serialized);
      }
    };

    prepareDocument();

    return () => {
      cancelled = true;
      cleanupBlobs();
    };
  }, [
    renderedXhtml,
    combinedStyles,
    persistence,
    chapter.fileName,
    chapter.internalizedFootnotes,
    opfDir,
    effectiveDisplayMode
  ]);

  useEffect(() => {
    const iframe = iframeRef.current;
    if (!iframe || !srcDocHtml) return;

    const updateHeight = () => {
      try {
        const doc = iframe.contentDocument;
        if (!doc || !doc.body) return;
        const h = Math.max(doc.documentElement.scrollHeight, doc.body.scrollHeight, 260);
        setIframeHeight(h + 24);
      } catch {}
    };

    const handleLoad = () => {
      updateHeight();
      try {
        const doc = iframe.contentDocument;
        if (!doc) return;

        doc.querySelectorAll('img').forEach((img) => {
          if (!img.complete) {
            img.addEventListener('load', updateHeight, { once: true });
            img.addEventListener('error', updateHeight, { once: true });
          }
        });

        doc.addEventListener('click', (e) => {
          const target = e.target as HTMLElement | null;
          const anchor = target?.closest('a') as HTMLAnchorElement | null;
          if (!anchor) return;
          const href = anchor.getAttribute('href') || '';
          if (href.startsWith('#')) {
            e.preventDefault();
            const targetId = href.slice(1);
            const aside = doc.getElementById(targetId);
            if (aside) {
              setActiveFootnote({
                label: (anchor.textContent || targetId).trim(),
                text: (aside.textContent || '').trim()
              });
              return;
            }
            const cleanId = targetId.replace(/^fn-/, '');
            const fnNode =
              chapter.internalizedFootnotes?.[targetId] ||
              chapter.internalizedFootnotes?.[cleanId] ||
              chapter.internalizedFootnotes?.[`fn-${cleanId}`];
            if (fnNode) {
              const translated =
                effectiveDisplayMode !== 'source'
                  ? chapter.translatedFootnotes?.[cleanId] || chapter.translatedFootnotes?.[targetId]
                  : undefined;
              setActiveFootnote({
                label: fnNode.label || cleanId,
                text: (translated || fnNode.plainText || '').trim()
              });
            }
          } else if (!href.startsWith('http')) {
            e.preventDefault();
          }
        });

        if (typeof ResizeObserver !== 'undefined' && doc.body) {
          const ro = new ResizeObserver(updateHeight);
          ro.observe(doc.body);
          (iframe as any).__ro = ro;
        }
      } catch {}
    };

    iframe.addEventListener('load', handleLoad);
    return () => {
      iframe.removeEventListener('load', handleLoad);
      if ((iframe as any).__ro) {
        try {
          (iframe as any).__ro.disconnect();
        } catch {}
        delete (iframe as any).__ro;
      }
    };
  }, [srcDocHtml, chapter.internalizedFootnotes, chapter.translatedFootnotes, effectiveDisplayMode]);

  if (!renderedXhtml) {
    return null;
  }

  return (
    <div className="relative w-full">
      {isResolvingImages && (
        <div className="text-[11px] text-[#636363] font-mono mb-3">
          正在加载原书插图...
        </div>
      )}
      <iframe
        ref={iframeRef}
        title={`EPUB 成品排版预览 - ${chapter.title}`}
        srcDoc={srcDocHtml}
        sandbox="allow-same-origin"
        style={{ width: '100%', height: `${iframeHeight}px`, border: 'none', display: 'block' }}
        scrolling="no"
      />
      {activeFootnote && (
        <div
          className="fixed bottom-14 left-1/2 -translate-x-1/2 z-50 max-w-lg w-[92vw] bg-white border-2 border-[#0A0A0A] p-4 text-[13px] text-[#0A0A0A]"
          role="dialog"
          aria-label="注脚内容"
        >
          <div className="flex items-center justify-between mb-2 pb-2 border-b border-[#D9D9D9]">
            <span className="font-mono text-[11px] font-semibold text-[#0A0A0A]">
              注疏 {activeFootnote.label}
            </span>
            <button
              type="button"
              onClick={() => setActiveFootnote(null)}
              className="text-[#0A0A0A] hover:bg-[#F2F2F2] p-0.5 transition-colors"
              aria-label="关闭注脚"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
          <div className="font-serif leading-relaxed whitespace-pre-wrap text-[#1A1A1A]">
            {activeFootnote.text}
          </div>
        </div>
      )}
    </div>
  );
};
