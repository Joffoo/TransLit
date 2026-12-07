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
import { stripLeakedFootnoteDefinitions, validateAndRepairSlots } from './footnotePool';
import {
  DomMutationEngine,
  CssClassProfile,
  EXCLUDED_PSEUDO_HEADING_CLASSES,
  parseEpubCssProfiles,
  resolveLeafHeadingAnalysis,
  applyHetiTextTypography,
  restoreHeadingPrefixesFromSource,
  buildFootnoteAsideHtml,
  getCleanElementText
} from './domMutationEngine';
import { detectBookLanguage, LanguageDetectionSource } from './languageDetectionService';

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

export const NOTE_ICON_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAABgAAAAYCAYAAADgdz34AAAAuElEQVR4nM1VywnAIAz11HG8uYUbePHgGO7aUSyFFMSm5sVqaeChB3kxefkY8wezITobYrIhZsJ5d29JNyLbbYjlATu92bTkXiDmHHmUPCmIWyTk56PkF/hIKOeatPTSddeExHpLfiFzDsTfn4ZG0ZI7hLg9BbjagVg5takrqpf/nsE6IAIPRJDhFA1qkGCRB6qo3IbhpCbjy/SrRls7KszqYadpOqhyBCfrFk6jyZqVyTibv/Rn2QG/v+KfstxrygAAAABJRU5ErkJggg==';

export const EPUB3_POPUP_FOOTNOTE_CSS = `
  /* EPUB 3 Native Popup Footnotes & Universal Reader Fallback (WeRead, Apple Books, Duokan) */
  a.noteref, a.duokan-footnote, a.footnote {
    display: inline !important;
    color: inherit;
    opacity: 0.78;
    text-decoration: none !important;
    border: none !important;
    border-bottom: none !important;
    outline: none !important;
    font-size: 0.85em;
    line-height: 1 !important;
    padding: 0 1px !important;
    margin: 0 !important;
    cursor: pointer;
    vertical-align: baseline;
    -webkit-tap-highlight-color: transparent;
  }
  a.noteref:focus, a.noteref:active, a.noteref:hover,
  .qqreader-footnote:focus, .qqreader-footnote:active {
    outline: none !important;
    border: none !important;
    box-shadow: none !important;
  }
  a.noteref sup, a.duokan-footnote sup, a.footnote sup {
    font-size: 0.85em;
    vertical-align: super;
    line-height: 0;
  }
  /* WeChat Reading (qqreader) native footnote icon popup style - strict inline placement */
  img.qqreader-footnote, .qqreader-footnote {
    display: inline-block !important;
    width: 0.9em !important;
    height: 0.9em !important;
    max-width: 0.9em !important;
    max-height: 0.9em !important;
    margin: 0 0.12em !important;
    padding: 0 !important;
    border: none !important;
    border-bottom: none !important;
    outline: none !important;
    box-shadow: none !important;
    vertical-align: 0.05em !important;
    cursor: pointer;
  }
  aside.footnote-popup, aside.duokan-footnote-content, aside.footnote-content {
    display: block;
    margin-top: 1.5em;
    padding-top: 0.75em;
    border-top: 1px dashed rgba(128, 128, 128, 0.32);
    font-size: 0.9em;
    line-height: 1.6;
    color: inherit;
    opacity: 0.80;
  }
  aside.footnote-popup p.footnote-content, .duokan-footnote-item {
    text-indent: 0;
    margin: 0.4em 0;
    text-align: justify;
  }
  a.footnote-backref {
    color: inherit;
    font-weight: 700;
    margin-right: 0.4em;
    text-decoration: none;
    border-bottom: none;
  }
  .translit-zero-offset-placeholder {
    margin: 3em 1em;
    padding: 1.5em;
    border: 1px dashed rgba(128, 128, 128, 0.32);
    color: inherit;
    opacity: 0.75;
    font-size: 0.9em;
    text-align: center;
  }
`;

export const HETI_SERIF_FONT_STACK =
  '"Heti Song", "Songti SC", "STSong", "Source Han Serif SC", "Source Han Serif CN", "Noto Serif SC", "Noto Serif CJK SC", "SimSun", "PMingLiU", serif';

const HETI_KAI_FONT_STACK =
  '"Kaiti SC", "STKaiti", "KaiTi", "楷体", "SimKai", "BiauKai", "FZKai-Z03S", "DK-Kaiti", "LXGW WenKai", "FangSong", "STFangsong", serif';

const STATIC_HEADING_CLASSES = [
  'sec1-titlea',
  'sec1-title',
  'sec2-titlea',
  'sec2-title',
  'sec3-titlea',
  'part-title',
  'fm-title',
  'bm-title1a',
  'bm-title1',
  'bm-title',
  'top',
  'top-int',
  'top-int1',
  'book-title',
  'book-subtitle',
  'half-title',
  'halftitle',
  'chap-title',
  'chapter-title',
  'title1',
  'title2',
  'h1',
  'h2',
  'h3',
  'h4',
  'authorleft'
];

const STATIC_ZERO_INDENT_ALIGN_CLASSES = [
  'book-author',
  'aut',
  'caption',
  'figcaption',
  'image',
  'image1',
  'fig',
  'flush-right',
  'textcenter',
  'textright',
  'center',
  'right',
  'dedication',
  'epigraph',
  'copyright',
  'cotx',
  'cotx1',
  'line'
];

const STATIC_HANGING_OR_SPECIAL_NO_INDENT_CLASSES = [
  'bib',
  'bib1',
  'hang',
  'ind',
  'inda',
  'toc',
  'toc1',
  'toc2',
  'toc2a',
  'footnote-content',
  'duokan-footnote-item',
  'bilingual-source',
  'bilingual-heading'
];

export function buildAdaptiveChineseTypographyCss(
  originalCssTexts?: string[],
  bookStyleRoles?: BookStyleRoleMap,
  precomputedProfiles?: Map<string, CssClassProfile>
): string {
  const hasProvidedCss = Array.isArray(originalCssTexts);
  const profiles: Map<string, CssClassProfile> = precomputedProfiles
    ? precomputedProfiles
    : hasProvidedCss
      ? parseEpubCssProfiles(originalCssTexts)
      : new Map<string, CssClassProfile>();

  const italicSelectors = new Set<string>(['em', 'i', 'cite']);
  const boldSelectors = new Set<string>(['strong', 'b']);
  const dropcapSelectors = new Set<string>(['[data-translit-role="dropcap"]']);

  if (!hasProvidedCss) {
    italicSelectors.add('.calibre5');
    italicSelectors.add('.calibre8');
  } else {
    for (const [cls, profile] of profiles.entries()) {
      const mapped = bookStyleRoles?.[cls];
      if (mapped) {
        if (mapped.role === 'emphasis') {
          italicSelectors.add(`.${cls}`);
        } else if (
          mapped.role === 'strong' ||
          mapped.weight === 'bold' ||
          (profile.fontWeight === 'bold' &&
            (mapped.role === 'callout' ||
              mapped.role === 'body' ||
              mapped.role === 'attribution' ||
              mapped.role === 'meta'))
        ) {
          boldSelectors.add(`.${cls}`);
        } else if (mapped.role === 'dropcap') {
          dropcapSelectors.add(`.${cls}`);
        }
        continue;
      }

      if (/dropcap|stickupcap|initial|firstletter/i.test(cls)) {
        dropcapSelectors.add(`.${cls}`);
        continue;
      }

      if (
        profile.fontStyle === 'italic' &&
        profile.fontWeight !== 'bold' &&
        (profile.fontSizeEm === undefined || profile.fontSizeEm < 1.15) &&
        !/title|head|h[1-6]/i.test(cls)
      ) {
        italicSelectors.add(`.${cls}`);
      } else if (
        profile.fontWeight === 'bold' &&
        (profile.fontSizeEm === undefined || profile.fontSizeEm < 1.15) &&
        !/title|head|h[1-6]|cn|ct|fmbm_head/i.test(cls)
      ) {
        boldSelectors.add(`.${cls}`);
      }
    }
  }

  const headingSelectors = new Set<string>(['h1', 'h2', 'h3', 'h4', 'h5', 'h6']);
  for (const cls of STATIC_HEADING_CLASSES) {
    headingSelectors.add(`.${cls}`);
  }

  const dynamicHeadingNotRoles =
    ':not([data-translit-role="body"]):not([data-translit-role="center"]):not([data-translit-role="right"]):not([data-translit-role="epigraph"]):not([data-translit-role="quote-line"]):not([data-translit-role="callout"]):not([data-translit-role="verse"]):not([data-translit-role="attribution"]):not([data-translit-role="meta"]):not([data-translit-role="hanging"]):not([data-translit-role="caption"])';

  const zeroIndentAlignClasses = new Set<string>(STATIC_ZERO_INDENT_ALIGN_CLASSES);
  const noIndentClasses = new Set<string>([
    ...STATIC_HEADING_CLASSES,
    ...STATIC_ZERO_INDENT_ALIGN_CLASSES,
    ...STATIC_HANGING_OR_SPECIAL_NO_INDENT_CLASSES
  ]);

  if (bookStyleRoles) {
    for (const [cls, mapped] of Object.entries(bookStyleRoles)) {
      if (mapped.scope === 'inline' || mapped.role === 'ignore') continue;
      if (
        mapped.role === 'h1' ||
        mapped.role === 'h2' ||
        mapped.role === 'h3' ||
        mapped.role === 'h4'
      ) {
        headingSelectors.add(`.${cls}${dynamicHeadingNotRoles}`);
        noIndentClasses.add(cls);
      } else if (mapped.role === 'body') {
        if (mapped.indent === 'none' || mapped.align === 'center' || mapped.align === 'right') {
          noIndentClasses.add(cls);
          zeroIndentAlignClasses.add(cls);
        }
      } else {
        noIndentClasses.add(cls);
        if (
          mapped.role === 'kicker' ||
          mapped.role === 'subtitle' ||
          mapped.role === 'epigraph' ||
          mapped.role === 'attribution' ||
          mapped.role === 'callout' ||
          mapped.role === 'caption' ||
          mapped.role === 'meta' ||
          mapped.role === 'divider' ||
          mapped.align === 'center' ||
          mapped.align === 'right'
        ) {
          zeroIndentAlignClasses.add(cls);
        }
      }
    }
  }

  for (const [cls, profile] of profiles.entries()) {
    const mapped = bookStyleRoles?.[cls];
    if (mapped && mapped.role !== 'ignore') {
      continue;
    }

    const isHangingIndent = profile.textIndentEm !== undefined && profile.textIndentEm < 0;
    const isCenterOrRight = profile.textAlign === 'center' || profile.textAlign === 'right';
    const isZeroIndentSectionOpener =
      profile.textIndentEm === 0 && (profile.marginTopEm ?? 0) >= 2.0;
    const isExcludedPseudoHeading = EXCLUDED_PSEUDO_HEADING_CLASSES.test(cls);
    const isVisualPseudoHeading =
      !isHangingIndent &&
      !isExcludedPseudoHeading &&
      !profile.isInlineOnly &&
      profile.fontSizeEm !== undefined &&
      profile.fontSizeEm >= 1.15;

    if (isHangingIndent) {
      noIndentClasses.add(cls);
    } else if (isVisualPseudoHeading) {
      headingSelectors.add(`.${cls}${dynamicHeadingNotRoles}`);
      noIndentClasses.add(cls);
    } else if (isCenterOrRight) {
      zeroIndentAlignClasses.add(cls);
      noIndentClasses.add(cls);
    } else if (isZeroIndentSectionOpener || (profile.fontWeight === 'bold' && profile.textIndentEm === 0)) {
      noIndentClasses.add(cls);
    }
  }

  const notChain = Array.from(noIndentClasses)
    .map((cls) => `:not(.${cls})`)
    .join('');
  const headingSelectorList = Array.from(headingSelectors).join(',\n  ');
  const zeroIndentSelectorList = Array.from(zeroIndentAlignClasses)
    .map((cls) => `.${cls}`)
    .join(',\n  ');
  const italicSelectorList = Array.from(italicSelectors).join(', ');
  const boldSelectorList = Array.from(boldSelectors).join(', ');
  const dropcapSelectorList = Array.from(dropcapSelectors).join(', ');

  return `
  /* TransLit Chinese Bookish Typography Enhancement (Pure Heti + CLREQ Monochrome Preset) */
  body, .calibre {
    /* Leave body font-family undeclared so e-readers (NeoReader, Apple Books, Kindle, WeRead) apply user-selected fonts without "Replace All Fonts". */
    font-size: 100%;
    line-height: 1.8;
    text-align: justify;
    text-justify: inter-ideograph;
    line-break: strict;
    word-break: normal;
    overflow-wrap: break-word;
    hanging-punctuation: allow-end;
    text-spacing-trim: space-first;
    text-autospace: normal;
    -webkit-font-smoothing: antialiased;
    margin: 0;
    padding: 0;
  }

  /* Semantic Headings & Publisher Pseudo-Headings */
  ${headingSelectorList},
  [data-translit-role="h1"], [data-translit-role="h2"],
  [data-translit-role="h3"], [data-translit-role="h4"] {
    font-weight: 700;
    color: inherit;
    line-height: 1.45;
    text-align: left;
    text-indent: 0 !important;
    page-break-after: avoid;
    break-after: avoid;
  }
  h1 a, h2 a, h3 a, h4 a,
  [data-translit-role="h1"] a, [data-translit-role="h2"] a,
  [data-translit-role="h3"] a, [data-translit-role="h4"] a {
    color: inherit !important;
    text-decoration: none !important;
  }
  h1, [data-translit-role="h1"] {
    font-size: 1.45em;
    letter-spacing: 0.04em;
    margin: 1.8em 0 0.85em;
  }
  h2, [data-translit-role="h2"] {
    font-size: 1.22em;
    margin: 1.5em 0 0.65em;
  }
  h3, [data-translit-role="h3"] {
    font-size: 1.08em;
    margin: 1.25em 0 0.5em;
  }
  h4, h5, h6, [data-translit-role="h4"] {
    font-size: 1em;
    margin: 1.1em 0 0.4em;
  }
  [data-translit-role="kicker"] {
    font-size: 0.88em;
    font-weight: 600;
    letter-spacing: 0.12em;
    color: inherit;
    opacity: 0.72;
    margin: 1.8em 0 0.25em;
    text-indent: 0 !important;
    page-break-after: avoid;
    break-after: avoid;
  }
  [data-translit-role="subtitle"] {
    font-family: ${HETI_KAI_FONT_STACK};
    font-size: 1.05em;
    font-weight: 400;
    color: inherit;
    opacity: 0.78;
    margin: -0.35em 0 1.2em;
    text-indent: 0 !important;
    page-break-after: avoid;
    break-after: avoid;
  }

  /* Chapter Title Tables (e.g. Calibre table.title1 / table.title2) */
  [data-translit-role="title-table"], table.title1, table.title2 {
    width: 100%;
    border-collapse: collapse;
    margin: 1.5em 0 1.4em;
    border: none;
  }
  [data-translit-role="title-num-empty"] {
    display: none !important;
  }
  [data-translit-role="title-num"], table.title1 td.bor1, table.title2 td.bor1,
  table.title1 td.bor, table.title2 td.bor {
    border: none;
    border-right: 2px solid rgba(128, 128, 128, 0.45);
    padding: 0 0.65em 0 0;
    font-weight: 700;
    font-size: 1.45em;
    line-height: 1.4;
    color: inherit;
    vertical-align: middle;
    width: auto;
    white-space: nowrap;
    text-align: right;
    text-indent: 0 !important;
  }
  [data-translit-role="title-table"] td:last-child,
  table.title1 td:last-child, table.title2 td:last-child {
    border: none;
    padding: 0 0 0 0.75em;
    text-align: left;
    vertical-align: middle;
  }
  [data-translit-role="title-num-empty"] + td:last-child {
    padding-left: 0 !important;
  }
  [data-translit-role="title-table"] [data-translit-role="h1"],
  table.title1 td.top, table.title2 td.top {
    font-size: 1.45em !important;
    font-weight: 700;
    line-height: 1.4;
    margin: 0 !important;
    color: inherit;
  }
  [data-translit-role="title-table"] [data-translit-role="h1"] small,
  table.title1 td.top small, table.title2 td.top small {
    font-size: 1em !important;
  }
  [data-translit-role="title-table"] [data-translit-role="h2"],
  [data-translit-role="title-table"] .top-int1 {
    font-size: 1.05em !important;
    font-weight: 600;
    line-height: 1.5;
    margin: 0.35em 0 0 !important;
    color: inherit;
    opacity: 0.78;
  }
  [data-translit-role="title-table"] i,
  [data-translit-role="title-table"] em {
    font-family: inherit !important;
    font-style: normal;
  }

  /* Preserve non-indented centered, right-aligned, caption, and signature blocks */
  ${zeroIndentSelectorList},
  [data-translit-role="center"], [data-translit-role="right"],
  [data-translit-role="attribution"], [data-translit-role="caption"],
  [data-translit-role="divider"], [data-translit-role="meta"],
  [data-translit-role="callout"] {
    text-indent: 0 !important;
  }
  [data-translit-role="center"] {
    text-align: center !important;
    margin: 1.1em 0;
  }
  [data-translit-role="center"] + [data-translit-role="center"] {
    margin-top: 0.35em;
  }
  [data-translit-role="right"], [data-translit-role="attribution"] {
    text-align: right !important;
    font-family: ${HETI_KAI_FONT_STACK};
    font-size: 0.9em;
    color: inherit;
    opacity: 0.78;
    margin: 0.45em 0 1.2em;
  }
  [data-translit-role="epigraph"] {
    font-family: ${HETI_KAI_FONT_STACK};
    font-size: 0.94em;
    color: inherit;
    opacity: 0.85;
    margin: 1.2em 1.8em;
    line-height: 1.75;
    text-indent: 0 !important;
  }
  [data-translit-role="verse"] {
    font-family: ${HETI_KAI_FONT_STACK};
    font-size: 0.95em;
    color: inherit;
    line-height: 1.7;
    text-align: left !important;
    padding-left: 2em !important;
    text-indent: -2em !important;
    margin: 0.15em 0;
  }
  [data-translit-role="callout"] {
    font-size: 0.94em;
    line-height: 1.72;
    color: inherit;
    padding: 0.8em 1em;
    margin: 1.2em 0;
    border: 1px solid rgba(128, 128, 128, 0.24);
    background-color: rgba(128, 128, 128, 0.06);
    text-indent: 0 !important;
  }
  [data-translit-role="meta"] {
    font-size: 0.86em;
    line-height: 1.62;
    color: inherit;
    opacity: 0.76;
    text-indent: 0 !important;
    margin: 0.35em 0;
  }
  [data-translit-role="hanging"] {
    padding-left: 2em !important;
    text-indent: -2em !important;
    font-size: 0.92em;
    line-height: 1.7;
    margin: 0.45em 0;
    list-style: none !important;
    list-style-type: none !important;
  }

  /* Neutralize Western dropcaps for Chinese typography */
  ${dropcapSelectorList} {
    float: none !important;
    font-size: 1em !important;
    font-weight: inherit !important;
    line-height: inherit !important;
    font-variant: normal;
    margin: 0 !important;
    padding: 0 !important;
    vertical-align: baseline !important;
  }

  /* Chinese Typography Standard: Upright KaiTi/FangSong for italics without fake slanted CJK glyphs */
  ${italicSelectorList} {
    font-style: normal;
    font-family: ${HETI_KAI_FONT_STACK};
  }
  [data-translit-role="emphasis"] {
    font-style: normal;
    font-family: ${HETI_KAI_FONT_STACK};
  }
  ${boldSelectorList}, [data-translit-role="strong"], [data-translit-weight="bold"] {
    font-weight: 700;
    color: inherit;
  }
  [data-translit-role="code"] {
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    font-size: 0.88em;
    background-color: rgba(128, 128, 128, 0.08);
    padding: 0.1em 0.3em;
    border-radius: 2px;
  }

  /* Heti Inline Details: Keep footnote superscripts from inflating line height & offset proper-noun underlines */
  sup, sub {
    line-height: 0;
    font-size: 0.75em;
    vertical-align: baseline;
    position: relative;
  }
  sup { top: -0.5em; }
  sub { bottom: -0.25em; }
  u {
    text-decoration: underline;
    text-underline-offset: 0.25em;
    text-decoration-thickness: 1px;
  }
  abbr[title] {
    text-decoration: underline dotted;
    text-underline-offset: 0.25em;
  }

  /* Blockquote & Quote Lines: Pure Heti Upright KaiTi with hairline theme-adaptive border */
  blockquote {
    font-style: normal;
    font-family: ${HETI_KAI_FONT_STACK};
    font-size: 0.95em !important;
    color: inherit;
    margin: 1.4em 0 1.4em 0.8em !important;
    padding: 0.55em 1em 0.55em 1.15em !important;
    border: none !important;
    border-left: 2px solid rgba(128, 128, 128, 0.38) !important;
    background-color: rgba(128, 128, 128, 0.05);
  }

  /* Prevent border and box stacking inside nested blockquotes (e.g. Calibre multi-level blockquotes) */
  blockquote blockquote {
    font-size: 1em !important;
    border-left: none !important;
    background-color: transparent !important;
    padding: 0 !important;
    margin: 0.3em 0 0.3em 1em !important;
  }

  blockquote p {
    font-family: inherit;
    font-size: 1em !important;
    color: inherit;
    line-height: 1.75;
    margin: 0.5em 0 !important;
    text-indent: 2em !important;
  }
  blockquote p[data-translit-role="center"],
  blockquote p[data-translit-align="center"] {
    text-indent: 0 !important;
    text-align: center !important;
  }

  [data-translit-role="quote-line"] {
    font-style: normal;
    font-family: ${HETI_KAI_FONT_STACK} !important;
    font-size: 0.95em !important;
    font-weight: normal !important;
    font-variant: normal !important;
    color: inherit;
    line-height: 1.75;
    margin: 0 0 0 0.8em !important;
    padding: 0.15em 1em 0.15em 1.15em !important;
    border: none !important;
    border-left: 2px solid rgba(128, 128, 128, 0.38) !important;
    background-color: rgba(128, 128, 128, 0.05);
    text-indent: 0 !important;
  }
  [data-translit-role="quote-line"][data-translit-quote-pos="first"] {
    margin-top: 1.3em !important;
    padding-top: 0.55em !important;
  }
  [data-translit-role="quote-line"][data-translit-quote-pos="last"] {
    margin-bottom: 1.3em !important;
    padding-bottom: 0.55em !important;
  }
  [data-translit-role="quote-line"][data-translit-quote-pos="single"] {
    margin-top: 1.3em !important;
    margin-bottom: 1.3em !important;
    padding-top: 0.55em !important;
    padding-bottom: 0.55em !important;
  }
  blockquote [data-translit-role="quote-line"] {
    border-left: none !important;
    background-color: transparent !important;
    margin: 0.45em 0 !important;
    padding: 0 !important;
    font-size: 1em !important;
  }

  /* Invert nested emphasis inside KaiTi quote/epigraph/verse blocks back to upright SongTi */
  blockquote em, blockquote i,
  [data-translit-role="quote-line"] em, [data-translit-role="quote-line"] i,
  [data-translit-role="epigraph"] em, [data-translit-role="epigraph"] i,
  [data-translit-role="verse"] em, [data-translit-role="verse"] i {
    font-family: ${HETI_SERIF_FONT_STACK} !important;
    font-style: normal;
  }

  /* Normalize lists for harmonious CJK reading */
  ol, ul {
    font-size: 0.96em !important;
    line-height: 1.8;
    margin: 0.9em 0;
    padding-left: 2em;
  }
  ol ol, ol ul, ul ol, ul ul {
    font-size: 1em !important;
  }
  li {
    line-height: 1.8;
    margin: 0.3em 0;
  }
  li p {
    text-indent: 0 !important;
    margin: 0.25em 0;
  }
  ol[data-translit-list="none"], ul[data-translit-list="none"] {
    list-style: none !important;
    list-style-type: none !important;
    padding-left: 0 !important;
  }
  ol[data-translit-list="none"] > li, ul[data-translit-list="none"] > li,
  li[data-translit-list="none"], li[data-translit-role="hanging"] {
    list-style: none !important;
    list-style-type: none !important;
  }

  /* Unified Chinese body paragraph indent while protecting headings, centered/right blocks, captions, and hanging indents */
  p[data-translit-role="body"]:not([data-translit-indent="none"]):not([data-translit-align="center"]):not([data-translit-align="right"]),
  p:where(${notChain}) {
    font-size: 1em;
    text-indent: 2em !important;
    margin: 0.45em 0;
    line-height: 1.8;
    line-break: strict;
    word-break: normal;
    overflow-wrap: break-word;
    hanging-punctuation: allow-end;
    text-spacing-trim: space-first;
    text-autospace: normal;
  }

  /* Orthogonal modifier overrides */
  [data-translit-align="center"] {
    text-align: center !important;
    text-indent: 0 !important;
  }
  [data-translit-align="right"] {
    text-align: right !important;
    text-indent: 0 !important;
  }
  [data-translit-align="left"] {
    text-align: left !important;
  }
  [data-translit-indent="none"] {
    text-indent: 0 !important;
  }
  [data-translit-merged="true"] {
    display: none !important;
  }

  /* Data tables, code, captions, dividers & media */
  [data-translit-role="data-table"] {
    width: 100%;
    border-collapse: collapse;
    margin: 1.4em 0;
    font-size: 0.92em;
  }
  [data-translit-role="data-table"] th, [data-translit-role="data-table"] td {
    border: 1px solid rgba(128, 128, 128, 0.28);
    padding: 0.45em 0.75em;
    text-indent: 0 !important;
  }
  [data-translit-role="data-table"] th {
    background-color: rgba(128, 128, 128, 0.07);
    font-weight: 700;
  }
  [data-translit-role="table-header"] {
    font-weight: 700;
    font-size: 0.94em;
    line-height: 1.6;
    text-indent: 0 !important;
    margin: 0.2em 0;
  }
  [data-translit-role="table-cell"] {
    font-size: 0.94em;
    line-height: 1.6;
    text-indent: 0 !important;
    text-align: left;
    margin: 0.2em 0;
  }
  table p, td p, th p {
    text-indent: 0 !important;
    line-height: 1.6;
    margin: 0.2em 0;
  }
  pre, code {
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    font-size: 0.88em;
    background-color: rgba(128, 128, 128, 0.07);
    border-radius: 3px;
    text-indent: 0 !important;
  }
  pre {
    padding: 0.75em 1em;
    overflow-x: auto;
    line-height: 1.55;
    margin: 1.1em 0;
  }
  code {
    padding: 0.1em 0.3em;
  }
  pre code {
    padding: 0;
    background: none;
  }
  caption, figcaption, [data-translit-role="caption"] {
    text-indent: 0 !important;
    text-align: center !important;
    font-size: 0.88em;
    color: inherit;
    opacity: 0.76;
    font-family: ${HETI_KAI_FONT_STACK};
    margin: 0.5em 0 1.3em;
  }
  p.line, .line, [data-translit-role="divider"] {
    text-indent: 0 !important;
    text-align: center !important;
    opacity: 0.65;
    letter-spacing: 0.35em;
    margin: 1.5em 0;
  }
  hr {
    border: none;
    border-top: 1px solid rgba(128, 128, 128, 0.28);
    margin: 1.8em auto;
    width: 40%;
  }
  img, svg:not(.translit-math-svg) {
    max-width: 100%;
    height: auto;
  }
  .translit-math-svg-inline {
    display: inline-block;
    max-width: 100%;
  }
  .translit-math-block {
    display: block;
    text-align: center;
    text-indent: 0 !important;
    margin: 1em auto;
    max-width: 100%;
    overflow-x: auto;
    overflow-y: hidden;
  }
  [data-translit-role="math-block"] {
    text-indent: 0 !important;
    text-align: center !important;
    margin: 1em 0;
  }
`;
}

export const BILINGUAL_EPUB_CSS = `
  /* TransLit Bilingual Paragraph Alignment Styles (Pure Heti + CLREQ Enhanced) */
  .bilingual-pair {
    margin-top: 1.4em;
    margin-bottom: 1.4em;
  }
  .bilingual-source {
    font-family: "Georgia", "Garamond", "Times New Roman", serif;
    font-size: 0.9em;
    line-height: 1.55;
    word-break: normal;
    overflow-wrap: break-word;
    color: inherit;
    opacity: 0.72;
    margin-top: 0.2em;
    margin-bottom: 0.35em;
  }
  .bilingual-source p {
    text-indent: 0;
    margin: 0.2em 0;
    color: inherit;
    font-family: inherit;
    font-size: inherit;
    line-height: inherit;
  }
  .bilingual-source em, .bilingual-source i {
    font-style: italic;
    font-family: inherit;
  }
  .bilingual-target {
    font-size: 1.02em;
    line-height: 1.8;
    line-break: strict;
    word-break: normal;
    overflow-wrap: break-word;
    hanging-punctuation: allow-end;
    text-spacing-trim: space-first;
    text-autospace: normal;
    color: inherit;
    margin-top: 0.2em;
    margin-bottom: 0.35em;
  }
  .bilingual-target p {
    text-indent: 2em;
    margin: 0.2em 0;
    color: inherit;
    font-family: inherit;
    font-size: inherit;
    line-height: inherit;
  }
  /* Chinese typography standard: Roman KaiTi for italics without fake slant */
  .bilingual-target em, .bilingual-target i {
    font-style: normal;
    font-family: ${HETI_KAI_FONT_STACK};
    font-weight: normal;
  }
  .bilingual-heading {
    margin-top: 2em;
    margin-bottom: 1.8em;
    text-align: center;
  }
  .bilingual-heading p {
    text-align: justify;
    text-indent: 2em;
  }
  .bilingual-heading blockquote {
    text-align: justify;
  }
  .bilingual-heading h1, .bilingual-heading h2, .bilingual-heading h3,
  .bilingual-heading h4, .bilingual-heading h5, .bilingual-heading h6 {
    margin: 0.25em 0;
  }
  .bilingual-heading .bilingual-source h1, .bilingual-heading .bilingual-source h2,
  .bilingual-heading .bilingual-source h3, .bilingual-heading .bilingual-source h4,
  .bilingual-heading .bilingual-source h5, .bilingual-heading .bilingual-source h6 {
    font-size: 0.88em;
    color: inherit;
    opacity: 0.72;
    font-weight: normal;
    text-align: center;
    border-bottom: none;
    text-indent: 0;
  }
  .bilingual-heading .bilingual-target h1, .bilingual-heading .bilingual-target h2,
  .bilingual-heading .bilingual-target h3, .bilingual-heading .bilingual-target h4,
  .bilingual-heading .bilingual-target h5, .bilingual-heading .bilingual-target h6 {
    text-align: center;
    text-indent: 0;
  }
  .bilingual-image {
    margin: 1.5em auto;
    text-align: center;
  }
  .bilingual-source blockquote, .bilingual-target blockquote {
    margin: 0.3em 0;
    padding: 0;
    border: none;
    background: none;
  }
  .bilingual-source blockquote {
    font-style: italic;
    color: inherit;
    opacity: 0.72;
  }
  .bilingual-source blockquote p {
    text-indent: 0;
    margin: 0.2em 0;
  }
  .bilingual-target blockquote {
    font-style: normal;
    font-family: ${HETI_KAI_FONT_STACK};
    color: inherit;
    border: none;
    border-left: 2px solid rgba(128, 128, 128, 0.38);
    background-color: rgba(128, 128, 128, 0.05);
    padding: 0.5em 1em 0.5em 1.15em;
    margin: 0.6em 0;
  }
  .bilingual-target blockquote blockquote {
    border-left: none;
    background: none;
    padding: 0;
    margin: 0.3em 0 0.3em 1em;
  }
  .bilingual-target blockquote p {
    text-indent: 2em;
    margin: 0.3em 0;
  }
`;

export const CHINESE_TYPOGRAPHY_ENHANCEMENT_CSS = buildAdaptiveChineseTypographyCss();

export function stripInlineFontFamilyForChineseEpub(xhtml: string): string {
  if (!xhtml) return xhtml;
  let updated = xhtml.replace(
    /(<style\b[^>]*>)([\s\S]*?)(<\/style>)/gi,
    (_m, openTag: string, cssBody: string, closeTag: string) => {
      const cleanedCss = cssBody.replace(/font-family\s*:[^;{}]*(?:;|(?=\}))/gi, '');
      return `${openTag}${cleanedCss}${closeTag}`;
    }
  );
  updated = updated.replace(/<body\b[^>]*>/gi, (bodyTag) => {
    return bodyTag.replace(
      /\s*\bstyle\s*=\s*(?:"([^"]*)"|'([^']*)')/gi,
      (_attrMatch, dqVal: string | undefined, sqVal: string | undefined) => {
        const quote = dqVal !== undefined ? '"' : "'";
        const rawStyle = dqVal !== undefined ? dqVal : (sqVal ?? '');
        if (!/font-family\s*:/i.test(rawStyle)) {
          return ` style=${quote}${rawStyle}${quote}`;
        }
        const cleanedDecls = rawStyle
          .split(';')
          .map((d) => d.trim())
          .filter((d) => d.length > 0 && !/^font-family\s*:/i.test(d));
        if (cleanedDecls.length === 0) {
          return '';
        }
        return ` style=${quote}${cleanedDecls.join('; ')}${quote}`;
      }
    );
  });
  return updated;
}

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

const BLOCK_SLOT_EXTRACT_RE = /(?:\{\{TRANSLITFNSLOT:([A-Za-z0-9_-]+)\}\}|__FN_REF_([A-Za-z0-9_-]+)__|\[\^(?:fn-)?([A-Za-z0-9_-]+)\])/g;

function extractBlockFootnoteSlotIds(content: string): string[] {
  if (!content || (!content.includes('TRANSLITFNSLOT:') && !content.includes('__FN_REF_') && !content.includes('[^'))) {
    return [];
  }
  const slots: string[] = [];
  BLOCK_SLOT_EXTRACT_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = BLOCK_SLOT_EXTRACT_RE.exec(content)) !== null) {
    const rawId = match[1] || match[2] || match[3];
    if (rawId) {
      slots.push(rawId.replace(/^fn-/, ''));
    }
  }
  return slots.length > 1 ? Array.from(new Set(slots)) : slots;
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

    const navItem = opfDoc.querySelector('manifest > item[properties~="nav"]');
    if (navItem) {
      const navHref = navItem.getAttribute('href');
      if (navHref) {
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
      const rawChapter: Chapter = {
        id,
        index: chapters.length,
        fileName: href,
        title,
        content: effectiveHtml,
        markdown: '',
        slottedMarkdown: '',
        isTocPoint,
        isFootnoteSource,
        isSystemProtected: isFootnoteSource,
        internalizedFootnotes: internalizedNotes
      };
      const classified = this.pageClassifier.classifyChapterLocal(rawChapter, isFootnoteSource, doc);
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
    let targetContent = markdownContent || '';
    let sourceContent = sourceMarkdownWithSlots || '';

    const inlineTranslatedNotes: Record<string, string> = { ...translatedFootnotes };
    targetContent = targetContent.replace(
      /(?:\[|【)\s*FN_DEF[:：]\s*([^\]】]+?)\s*(?:\]|】)([\s\S]*?)(?:(?:\[|【)\s*[\/／]\s*FN_DEF\s*(?:\]|】)|(?=(?:\[|【)\s*FN_DEF[:：])|$)/gi,
      (_, rawId, text) => {
        const cleanId = String(rawId).trim().replace(/^fn-/, '');
        inlineTranslatedNotes[cleanId] = String(text).trim();
        return '';
      }
    );
    targetContent = targetContent
      .replace(/(?:\[|【)\s*FOOTNOTES_TO_TRANSLATE\s*(?:\]|】)[\s\S]*?(?:(?:\[|【)\s*[\/／]\s*FOOTNOTES_TO_TRANSLATE\s*(?:\]|】)|$)/gi, '')
      .replace(/(?:\[|【)\s*FOOTNOTES_REFERENCE_ONLY\s*(?:\]|】)[\s\S]*?(?:(?:\[|【)\s*[\/／]\s*FOOTNOTES_REFERENCE_ONLY\s*(?:\]|】)|$)/gi, '')
      .replace(/(?:\[|【)\s*[\/／]?\s*MAIN_CONTENT\s*(?:\]|】)/gi, '');

    targetContent = targetContent.replace(
      /(?:^|\n)(?:\[|【|〔)\s*\^\s*(?:fn-)?([^\]】〕]+?)\s*(?:\]|】|〕)[:：][ \t]*([\s\S]*?)(?=(?:\n(?:\[|【|〔)\s*\^\s*(?:fn-)?)|(?:\n\n(?!\s{2,}))|$)/g,
      (_, rawId, defText) => {
        const cleanId = String(rawId).trim().replace(/^fn-/, '');
        if (!inlineTranslatedNotes[cleanId]) {
          inlineTranslatedNotes[cleanId] = String(defText).trim();
        }
        return '';
      }
    );
    const knownBilingualIds = Object.keys(internalizedFootnotes);
    if (knownBilingualIds.length > 0 && targetContent) {
      const stripped = stripLeakedFootnoteDefinitions(targetContent, knownBilingualIds);
      if (stripped.cleanedText !== targetContent) {
        targetContent = stripped.cleanedText;
        for (const [fnId, fnText] of Object.entries(stripped.extractedDefs)) {
          if (!inlineTranslatedNotes[fnId] && fnText) {
            inlineTranslatedNotes[fnId] = fnText;
          }
        }
      }
    }

    sourceContent = sourceContent
      .replace(/(?:\[|【)\s*FOOTNOTES_TO_TRANSLATE\s*(?:\]|】)[\s\S]*?(?:(?:\[|【)\s*[\/／]\s*FOOTNOTES_TO_TRANSLATE\s*(?:\]|】)|$)/gi, '')
      .replace(/(?:\[|【)\s*FOOTNOTES_REFERENCE_ONLY\s*(?:\]|】)[\s\S]*?(?:(?:\[|【)\s*[\/／]\s*FOOTNOTES_REFERENCE_ONLY\s*(?:\]|】)|$)/gi, '')
      .replace(/(?:\[|【)\s*[\/／]?\s*MAIN_CONTENT\s*(?:\]|】)/gi, '');

    if (sourceContent) {
      const repaired = validateAndRepairSlots(sourceContent, targetContent);
      targetContent = repaired.repairedText;
      targetContent = restoreHeadingPrefixesFromSource(sourceContent, targetContent);
    }

    targetContent = targetContent.replace(
      /__FN_REF_([A-Za-z0-9_-]+?)__/g,
      (_, id) => `{{TRANSLITFNSLOT:${id}}}`
    );
    sourceContent = sourceContent.replace(
      /__FN_REF_([A-Za-z0-9_-]+?)__/g,
      (_, id) => `{{TRANSLITFNSLOT:${id}}}`
    );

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
      const replacer = (_match: string, rawId: string) => {
        const id = String(rawId).trim().replace(/^fn-/, '');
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
      };

      return htmlText
        .replace(/\{\{TRANSLITFNSLOT:([A-Za-z0-9_-]+)\}\}/g, replacer)
        .replace(/\[\^(?:fn-)?([A-Za-z0-9_-]+)\]/g, replacer);
    };

    const replaceTargetSlot = (htmlText: string) => {
      const replacer = (_match: string, rawId: string) => {
        const id = String(rawId).trim().replace(/^fn-/, '');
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
      };

      return htmlText
        .replace(/\{\{TRANSLITFNSLOT:([A-Za-z0-9_-]+)\}\}/g, replacer)
        .replace(/\[\^(?:fn-)?([A-Za-z0-9_-]+)\]/g, replacer);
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

    let contentToUse = markdownContent || '';

    const inlineTranslatedNotes: Record<string, string> = { ...translatedFootnotes };
    contentToUse = contentToUse.replace(
      /(?:\[|【)\s*FN_DEF[:：]\s*([^\]】]+?)\s*(?:\]|】)([\s\S]*?)(?:(?:\[|【)\s*[\/／]\s*FN_DEF\s*(?:\]|】)|(?=(?:\[|【)\s*FN_DEF[:：])|$)/gi,
      (_, rawId, text) => {
        const cleanId = String(rawId).trim().replace(/^fn-/, '');
        inlineTranslatedNotes[cleanId] = String(text).trim();
        return '';
      }
    );
    contentToUse = contentToUse
      .replace(/(?:\[|【)\s*FOOTNOTES_TO_TRANSLATE\s*(?:\]|】)[\s\S]*?(?:(?:\[|【)\s*[\/／]\s*FOOTNOTES_TO_TRANSLATE\s*(?:\]|】)|$)/gi, '')
      .replace(/(?:\[|【)\s*FOOTNOTES_REFERENCE_ONLY\s*(?:\]|】)[\s\S]*?(?:(?:\[|【)\s*[\/／]\s*FOOTNOTES_REFERENCE_ONLY\s*(?:\]|】)|$)/gi, '')
      .replace(/(?:\[|【)\s*[\/／]?\s*MAIN_CONTENT\s*(?:\]|】)/gi, '');

    contentToUse = contentToUse.replace(
      /(?:^|\n)(?:\[|【|〔)\s*\^\s*(?:fn-)?([^\]】〕]+?)\s*(?:\]|】|〕)[:：][ \t]*([\s\S]*?)(?=(?:\n(?:\[|【|〔)\s*\^\s*(?:fn-)?)|(?:\n\n(?!\s{2,}))|$)/g,
      (_, rawId, defText) => {
        const cleanId = String(rawId).trim().replace(/^fn-/, '');
        if (!inlineTranslatedNotes[cleanId]) {
          inlineTranslatedNotes[cleanId] = String(defText).trim();
        }
        return '';
      }
    );
    const knownMonoIds = Object.keys(internalizedFootnotes);
    if (knownMonoIds.length > 0 && contentToUse) {
      const stripped = stripLeakedFootnoteDefinitions(contentToUse, knownMonoIds);
      if (stripped.cleanedText !== contentToUse) {
        contentToUse = stripped.cleanedText;
        for (const [fnId, fnText] of Object.entries(stripped.extractedDefs)) {
          if (!inlineTranslatedNotes[fnId] && fnText) {
            inlineTranslatedNotes[fnId] = fnText;
          }
        }
      }
    }

    if (sourceMarkdownWithSlots) {
      const repaired = validateAndRepairSlots(sourceMarkdownWithSlots, contentToUse);
      contentToUse = repaired.repairedText;
      contentToUse = restoreHeadingPrefixesFromSource(sourceMarkdownWithSlots, contentToUse);
    }
    contentToUse = applyHetiTextTypography(contentToUse);

    contentToUse = contentToUse.replace(
      /__FN_REF_([A-Za-z0-9_-]+?)__/g,
      (_, id) => `{{TRANSLITFNSLOT:${id}}}`
    );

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

    const replaceSlotWithNoteref = (_match: string, rawId: string) => {
      const id = String(rawId).trim().replace(/^fn-/, '');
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
    };

    htmlBody = htmlBody.replace(
      /\{\{TRANSLITFNSLOT:([A-Za-z0-9_-]+)\}\}/g,
      replaceSlotWithNoteref
    );
    htmlBody = htmlBody.replace(
      /\[\^(?:fn-)?([A-Za-z0-9_-]+)\]/g,
      replaceSlotWithNoteref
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

  private async renderSingleChapterForExport(
    ch: Chapter,
    originalXhtml: string,
    _opfDir: string,
    cssProfiles: Map<string, CssClassProfile>,
    bookStyleRoles: BookStyleRoleMap | undefined,
    isChinese: boolean,
    bilingualMode: BilingualMode,
    wereadMode: boolean,
    hasGeneratedCss: boolean
  ): Promise<string | null> {
    const attachGeneratedCssLink = (xhtml: string, relHref: string): string => {
      if (!hasGeneratedCss || xhtml.includes('translit.css')) return xhtml;
      const linkTag = `<link rel="stylesheet" type="text/css" href="${relHref}"/>`;
      if (/<\/head>/i.test(xhtml)) {
        return xhtml.replace(/<\/head>/i, `  ${linkTag}\n</head>`);
      }
      if (/<body\b[^>]*>/i.test(xhtml)) {
        return xhtml.replace(/<body\b[^>]*>/i, (m) => `<head>\n  ${linkTag}\n</head>\n${m}`);
      }
      return xhtml;
    };

    const depth = ch.fileName.split('/').length - 1;
    const cssRelPath = (depth > 0 ? '../'.repeat(depth) : '') + 'translit.css';

    if (
      ch.isFootnoteSource ||
      ch.classification?.disposition === 'system_footnote_source'
    ) {
      return attachGeneratedCssLink(
        this.ensureEpub3XhtmlNamespace(
          this.footnoteResolver.createZeroOffsetPlaceholder(originalXhtml, ch.fileName)
        ),
        cssRelPath
      );
    }

    const hasTranslation =
      !ch.isReference && Boolean(ch.translatedMarkdown || ch.proofreadMarkdown);
    const hasFootnotesToInternalize = Boolean(
      ch.internalizedFootnotes && Object.keys(ch.internalizedFootnotes).length > 0
    );

    if (ch.isReference && !hasFootnotesToInternalize) {
      return null;
    }

    if (!hasTranslation && !hasFootnotesToInternalize && !ch.markdown) {
      return null;
    }

    const contentToUse = ch.isReference
      ? ch.slottedMarkdown || ch.markdown || ''
      : ch.proofreadMarkdown || ch.translatedMarkdown || ch.slottedMarkdown || ch.markdown || '';

    const chapterBilingualMode = hasTranslation ? bilingualMode : 'none';
    const imagesRelPath = (depth > 0 ? '../'.repeat(depth) : '') + 'Images/';
    const baseDomXhtml = ch.content && /<[a-z][\s\S]*>/i.test(ch.content) ? ch.content : originalXhtml;

    const mutatedRes = this.domMutationEngine.mutateDomInPlaceWithStats(baseDomXhtml, contentToUse, {
      internalizedFootnotes: ch.internalizedFootnotes || {},
      translatedFootnotes: ch.isReference ? {} : (ch.translatedFootnotes || {}),
      sourcePayloadWithSlots: ch.slottedMarkdown || ch.markdown,
      bilingualMode: chapterBilingualMode,
      wereadMode,
      imagesRelPath,
      cssProfiles,
      bookStyleRoles,
      applyChineseTypography: hasTranslation && isChinese
    });

    const htmlBody =
      mutatedRes.leafCount > 0
        ? mutatedRes.html
        : await this.renderChapterEpub3Html(
            contentToUse,
            ch.internalizedFootnotes || {},
            ch.isReference ? {} : (ch.translatedFootnotes || {}),
            ch.slottedMarkdown || ch.markdown,
            chapterBilingualMode,
            wereadMode,
            imagesRelPath
          );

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

    newXhtml = attachGeneratedCssLink(newXhtml, cssRelPath);
    if (isChinese) {
      newXhtml = stripInlineFontFamilyForChineseEpub(newXhtml);
    }
    newXhtml = convertLatexInTextToSvg(newXhtml);
    newXhtml = convertMathElementsInXhtmlToSvg(newXhtml);
    return newXhtml;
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
    bookStyleRoles?: BookStyleRoleMap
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

    if (safeExcludeFileNames.length > 0) {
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
        let ncxHref: string | null = null;
        let navHref: string | null = null;

        for (const item of Array.from(opfDoc.querySelectorAll('*'))) {
          if (item.localName === 'item') {
            const href = item.getAttribute('href');
            const id = item.getAttribute('id');
            const properties = item.getAttribute('properties');

            if (href && id && excludeSet.has(normalizeExcludePath(href))) {
              idsToRemove.add(id);
              item.remove();
              removedPaths.add(opfDir + href);
              removedPaths.add(opfDir + normalizeExcludePath(href));
            }

            if (properties && properties.split(/\s+/).includes('nav')) {
              navHref = href;
            }
          }
        }

        let tocId: string | null = null;
        for (const ref of Array.from(opfDoc.querySelectorAll('*'))) {
          if (ref.localName === 'spine') {
            tocId = ref.getAttribute('toc');
          } else if (ref.localName === 'itemref') {
            const idref = ref.getAttribute('idref');
            if (idref && idsToRemove.has(idref)) {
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

        textOverrides[opfPath] = this.ensureOpfEpub3Metadata(serializeXmlNode(opfDoc), false);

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
    bookStyleRoles?: BookStyleRoleMap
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
      bookStyleRoles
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
    bookStyleRoles?: BookStyleRoleMap
  ): Promise<Blob> {
    const zip = originalZip;
    const isChinese = targetLanguage.toLowerCase().includes('chinese');

    if (wereadMode) {
      zip.file(opfDir + 'Images/note.png', this.decodeNoteIconBytes(), { compression: 'STORE' });
    }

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

    const opfFile = zip.file(opfPath);
    if (opfFile) {
      let opfContent = this.ensureOpfEpub3Metadata(await opfFile.async('string'), wereadMode);
      opfContent = this.applyOpfTitleAndLanguage(
        opfContent,
        title,
        isChinese,
        bilingualMode,
        wereadMode
      );
      zip.file(opfPath, opfContent);
    }

    const safeExcludeFileNames = (excludeFileNames || []).filter(
      (fn) =>
        !footnoteSourceFileSet.has(fn) &&
        !footnoteSourceFileSet.has(normalizeEpubFilePath(fn))
    );

    if (safeExcludeFileNames.length > 0) {
      const currentOpfFile = zip.file(opfPath);
      if (currentOpfFile) {
        const opfContent = await currentOpfFile.async('string');
        const opfDoc = parseXmlDocument(opfContent);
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
        let ncxHref: string | null = null;
        let navHref: string | null = null;

        for (const item of Array.from(opfDoc.querySelectorAll('*'))) {
          if (item.localName === 'item') {
            const href = item.getAttribute('href');
            const id = item.getAttribute('id');
            const properties = item.getAttribute('properties');

            if (href && id && excludeSet.has(normalizeExcludePath(href))) {
              idsToRemove.add(id);
              item.remove();
              const candidates = new Set([
                opfDir + href,
                opfDir + normalizeExcludePath(href)
              ]);
              for (const fullPath of candidates) {
                if (zip.file(fullPath)) {
                  zip.remove(fullPath);
                }
              }
            }

            if (properties && properties.split(/\s+/).includes('nav')) {
              navHref = href;
            }
          }
        }

        let tocId: string | null = null;
        for (const ref of Array.from(opfDoc.querySelectorAll('*'))) {
          if (ref.localName === 'spine') {
            tocId = ref.getAttribute('toc');
          } else if (ref.localName === 'itemref') {
            const idref = ref.getAttribute('idref');
            if (idref && idsToRemove.has(idref)) {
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

        const serializedOpf = this.ensureOpfEpub3Metadata(serializeXmlNode(opfDoc), wereadMode);
        zip.file(opfPath, serializedOpf);

        if (ncxHref) {
          const ncxPath = opfDir + ncxHref;
          const ncxFile = zip.file(ncxPath);
          if (ncxFile) {
            const ncxContent = await ncxFile.async('string');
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
            zip.file(ncxPath, serializeXmlNode(ncxDoc));
          }
        }

        if (navHref) {
          const navPath = opfDir + navHref;
          const navFile = zip.file(navPath);
          if (navFile) {
            const navContent = await navFile.async('string');
            const navDoc = parseXmlDocument(navContent);
            for (const el of Array.from(navDoc.querySelectorAll('*')).reverse()) {
              if (el.localName === 'a') {
                if (isExcluded(el.getAttribute('href'), navHref)) {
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
            }
            zip.file(navPath, serializeXmlNode(navDoc));
          }
        }
      }
    }

    const cssEntries: Array<{ path: string; origCss: string }> = [];
    if (cssFiles && cssFiles.length > 0) {
      for (const cssPath of cssFiles) {
        const origFile = zip.file(cssPath);
        const origCss = origFile ? await origFile.async('string') : '';
        cssEntries.push({ path: cssPath, origCss });
      }
    } else {
      const commonCssPaths = [
        'css/styles.css',
        'OEBPS/css/styles.css',
        'stylesheet.css',
        'styles.css'
      ];
      for (const path of commonCssPaths) {
        const targetPath = zip.file(path) ? path : opfDir + path;
        if (zip.file(targetPath)) {
          const origFile = zip.file(targetPath);
          const origCss = origFile ? await origFile.async('string') : '';
          cssEntries.push({ path: targetPath, origCss });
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

    const enhanceOriginalCss = (origCss: string): string => {
      let finalCss = cssOverrides ? cssOverrides : (isChinese ? adaptiveEnhancementCss : origCss);
      if (!finalCss.includes('.footnote-popup')) {
        finalCss += `\n\n/* TransLit Footnote Popup Styles */\n${EPUB3_POPUP_FOOTNOTE_CSS}`;
      }
      if (bilingualMode === 'source_first' || bilingualMode === 'target_first') {
        if (!finalCss.includes('.bilingual-pair')) {
          finalCss += `\n\n/* TransLit Bilingual Alignment Styles */\n${BILINGUAL_EPUB_CSS}`;
        }
      }
      return finalCss;
    };

    let hasGeneratedCss = false;
    if (cssEntries.length > 0) {
      for (const entry of cssEntries) {
        zip.file(entry.path, enhanceOriginalCss(entry.origCss));
      }
    } else {
      const generatedCss = enhanceOriginalCss('');
      if (generatedCss.trim()) {
        zip.file(opfDir + 'translit.css', generatedCss);
        const curOpfFile = zip.file(opfPath);
        if (curOpfFile) {
          const curOpfXml = await curOpfFile.async('string');
          if (!/href=["']translit\.css["']/i.test(curOpfXml)) {
            zip.file(
              opfPath,
              curOpfXml.replace(
                /<\/manifest>/i,
                '    <item id="translit_generated_css" href="translit.css" media-type="text/css"/>\n  </manifest>'
              )
            );
          }
        }
        hasGeneratedCss = true;
      }
    }

    const xhtmlReads = await Promise.all(
      chapters.map(async (ch) => {
        const fullPath = opfDir + ch.fileName;
        const f = zip.file(fullPath);
        return f ? { ch, fullPath, originalXhtml: await f.async('string') } : null;
      })
    );

    for (const item of xhtmlReads) {
      if (!item) continue;
      const renderedXhtml = await this.renderSingleChapterForExport(
        item.ch,
        item.originalXhtml,
        opfDir,
        cssProfiles,
        bookStyleRoles,
        isChinese,
        bilingualMode,
        wereadMode,
        hasGeneratedCss
      );
      if (renderedXhtml !== null) {
        zip.file(item.fullPath, renderedXhtml);
      }
    }

    if (zip.file('mimetype')) {
      const mimeText = await zip.file('mimetype')!.async('string');
      zip.remove('mimetype');
      zip.file('mimetype', mimeText, { compression: 'STORE' });
      const rawFiles = (zip as any).files;
      if (rawFiles && rawFiles['mimetype']) {
        const reordered: Record<string, any> = { mimetype: rawFiles['mimetype'] };
        for (const [k, v] of Object.entries(rawFiles)) {
          if (k !== 'mimetype') reordered[k] = v;
        }
        (zip as any).files = reordered;
      }
    }

    return await zip.generateAsync({
      type: 'blob',
      mimeType: 'application/epub+zip'
    });
  }
}
