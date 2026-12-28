import { BookStyleRoleMap } from '../types';
import { EMPTY_MARKER_VOID_TAGS } from '../utils/htmlStructure';
import { getFootnoteSlotTokenPattern } from './footnotePool';

export interface CssClassProfile {
  className: string;
  fontSizeEm?: number;
  fontWeight?: 'bold' | 'normal';
  fontStyle?: 'italic' | 'normal';
  textAlign?: 'center' | 'right' | 'left' | 'justify';
  textIndentEm?: number;
  marginTopEm?: number;
  marginBottomEm?: number;
  marginLeftEm?: number;
  paddingLeftEm?: number;
  listStyleNone?: boolean;
  textTransform?: 'uppercase' | 'capitalize' | 'lowercase' | 'none';
  fontVariant?: 'small-caps' | 'normal';
  letterSpacingEm?: number;
  hasBorder?: boolean;
  hasBorderBottom?: boolean;
  isInlineOnly?: boolean;
  inlineDisplayBlock?: boolean;
  displayNone?: boolean;
}

export interface ElementVisualStyle {
  fontSizeEm?: number;
  fontWeight?: 'bold' | 'normal';
  fontStyle?: 'italic' | 'normal';
  textAlign?: 'center' | 'right' | 'left' | 'justify';
  textIndentEm?: number;
  marginTopEm?: number;
  marginBottomEm?: number;
  marginLeftEm?: number;
  paddingLeftEm?: number;
  listStyleNone?: boolean;
  textTransform?: 'uppercase' | 'capitalize' | 'lowercase' | 'none';
  fontVariant?: 'small-caps' | 'normal';
  letterSpacingEm?: number;
  hasBorder?: boolean;
  hasBorderBottom?: boolean;
  displayBlock?: boolean;
  displayNone?: boolean;
}

export const EXCLUDED_PSEUDO_HEADING_CLASSES =
  /(?:^|[\s_-])(?:caption|fig|figcaption|bib|toc|copyright|epigraph|dedication|footnote|endnote|noteref|note|quote|blockquote|bq|extract|ext|callout|box|sidebar|plaque|inscription|verse|poem|poetry|letter|motto|sign|signature|attribution|credit|dropcap|stickupcap|initial|firstletter)\d*(?:$|[\s_-])/i;

export const INLINE_CSS_SELECTOR_TAGS = new Set([
  'SPAN',
  'A',
  'B',
  'STRONG',
  'I',
  'EM',
  'SMALL',
  'BIG',
  'SUP',
  'SUB',
  'U',
  'ABBR',
  'CITE',
  'CODE',
  'FONT'
]);

const INLINE_WRAPPER_TAGS = new Set([
  'SPAN',
  'A',
  'B',
  'STRONG',
  'I',
  'EM',
  'BIG',
  'SMALL',
  'FONT',
  'U'
]);

export function isNoterefAnchor(el: Element): boolean {
  if ((el.tagName || '').toUpperCase() !== 'A') return false;
  const epubType = el.getAttribute('epub:type') || el.getAttribute('role') || '';
  const cls = el.getAttribute('class') || '';
  const href = el.getAttribute('href') || '';
  return (
    epubType === 'noteref' ||
    epubType === 'doc-noteref' ||
    cls.split(/\s+/).includes('noteref') ||
    Boolean(el.getAttribute('data-fn-id')) ||
    href.startsWith('#fn-')
  );
}

export function isEmptyPagebreakAnchor(node: Node): node is Element {
  if (node.nodeType !== 1) return false;
  const el = node as Element;
  const tag = (el.tagName || '').toUpperCase();
  if (EMPTY_MARKER_VOID_TAGS.has(tag)) {
    const text = (el.textContent || '').replace(/\u00a0/g, '').trim();
    return text.length === 0 && !el.querySelector('img, svg, image');
  }
  if (tag !== 'A' && tag !== 'SPAN') return false;
  if (isNoterefAnchor(el)) return false;
  const text = (el.textContent || '').replace(/\u00a0/g, '').trim();
  if (text.length > 0) return false;
  if (el.querySelector('img, svg, image')) return false;
  return Boolean(
    el.getAttribute('id') ||
      el.getAttribute('name') ||
      el.getAttribute('role') ||
      el.getAttribute('epub:type') ||
      el.getAttribute('aria-label')
  );
}

export function hasLeadingHangingMarkerText(rawText: string): boolean {
  const text = (rawText || '').replace(/^[\s\u00a0\u200b\ufeff]+/, '');
  if (!text) return false;

  // 1. Explicit bullet / dingbat / symbol markers (excluding em-dash attribution like "——" or "— Author")
  if (/^[•·∙‣⁃◦●○▪▫■□◆◇◈▸▹▶▷►▻★☆※✓✔✕✖✗✘→⇒➢➣➤❖✦✧§¶](?:\s|\S)/.test(text)) {
    return true;
  }
  if (/^[-–*+]\s+\S/.test(text)) {
    return true;
  }

  // 2. Numeric / hierarchical / bracketed numeric markers (1., 1、, 1), (1), （1）, [1], 【1】, 1.2., 1.2.3 ...)
  // Guard against decimals (3.14, 0.5, 2.5 billion) by starting at 1-9 and forbidding a digit right after dot
  if (
    /^(?:[1-9]\d{0,2}(?:\.\d{1,2})*(?:[.．](?!\d)|[、\)）])|\([1-9]\d{0,2}\)|（[1-9]\d{0,2}）|\[[1-9]\d{0,2}\]|【[1-9]\d{0,2}】)(?:\s|\S)/.test(
      text
    )
  ) {
    return true;
  }
  if (/^[1-9]\d?(?:\.\d{1,2}){2,}\s+\S/.test(text)) {
    return true;
  }

  // 3. Circled / parenthesized Unicode numerals & letters (①–⑳, ⑴–⒇, ❶–❿, Ⓐ–ⓩ, etc.)
  if (/^[\u2460-\u249b\u24b6-\u24e9\u2776-\u2793\u3251-\u325f\u32b1-\u32bf]/.test(text)) {
    return true;
  }

  // 4. Single Latin letter or Roman numeral markers with explicit delimiter (a), (a), A. ..., IV. ...)
  if (/^(?:[A-Za-z][\)）、]|\([A-Za-z]\)|（[A-Za-z]）|\[[A-Za-z]\])(?:\s|\S)/.test(text)) {
    return true;
  }
  if (/^(?:[A-Za-z]|(?:[IVX]{1,4}|[ivx]{1,4}))\.\s+\S/.test(text)) {
    return true;
  }

  // 5. Chinese ordinal markers (一、, （一）, 第一、, 第1条：, 第一章 序言, 其一、, etc.)
  if (
    /^(?:[一二三四五六七八九十百]+[、.．]|[\(（\[【][一二三四五六七八九十百]+[\)）\]】]|第[一二三四五六七八九十百\d]+(?:[条步点项款节章](?:\s|[：:、.．])|[、：:])|其[一二三四五六七八九十][、，：:])/.test(
      text
    )
  ) {
    return true;
  }

  // 6. Short bracketed tags or explicit Q&A / Note / Step labels (【注】, [Note], Q:, 问：, 注：, 步骤1：)
  if (/^(?:【[^【】\s]{1,6}】|\[[^\[\]\s]{1,8}\])\s*\S/.test(text)) {
    return true;
  }
  if (
    /^(?:Q\d*|A\d*|Note|Tip|Hint|Step\s*\d+|Rule\s*\d+|Case\s*\d+|Fig\.?\s*\d+|Table\s*\d+|问|答|注|例|提示|注意|要点|步骤\s*\d+|规则\s*\d+|结论)\s*[:：]\s*\S/i.test(
      text
    )
  ) {
    return true;
  }

  return false;
}

export function parseCssLengthToEm(raw: string | undefined | null): number | undefined {
  if (!raw) return undefined;
  const val = raw.trim().toLowerCase().replace(/!important$/i, '').trim();
  if (!val || val === 'auto' || val === 'inherit' || val === 'initial' || val === 'unset' || val === 'normal') {
    return undefined;
  }
  if (val === '0' || /^0(?:\.0+)?(?:em|rem|px|pt|%|ex|ch|cm|mm|in)$/.test(val)) {
    return 0;
  }
  const keywordMap: Record<string, number> = {
    'xx-large': 1.6,
    'x-large': 1.35,
    'large': 1.18,
    'larger': 1.2,
    'medium': 1.0,
    'small': 0.88,
    'x-small': 0.78,
    'xx-small': 0.68,
    'smaller': 0.85
  };
  if (val in keywordMap) return keywordMap[val];

  const m = val.match(/^(-?\d*\.?\d+)\s*(em|rem|%|pt|px|ex)?$/);
  if (!m) return undefined;
  const num = parseFloat(m[1]);
  if (!Number.isFinite(num)) return undefined;
  const unit = m[2] || '';

  switch (unit) {
    case 'em':
    case 'rem':
      return num;
    case '%':
      return num / 100;
    case 'pt':
      return num / 12;
    case 'px':
      return num / 16;
    case 'ex':
      return num * 0.5;
    case '':
      return num === 0 ? 0 : undefined;
    default:
      return undefined;
  }
}

export function parseCssDeclarations(declText: string): Partial<ElementVisualStyle> {
  const result: Partial<ElementVisualStyle> = {};
  const declarations = declText.split(';');
  for (const decl of declarations) {
    const colonIdx = decl.indexOf(':');
    if (colonIdx === -1) continue;
    const prop = decl.slice(0, colonIdx).trim().toLowerCase();
    const rawVal = decl
      .slice(colonIdx + 1)
      .replace(/!important/gi, '')
      .trim()
      .toLowerCase();
    if (!prop || !rawVal) continue;

    switch (prop) {
      case 'font-size': {
        const em = parseCssLengthToEm(rawVal);
        if (em !== undefined) result.fontSizeEm = em;
        break;
      }
      case 'font-weight': {
        if (rawVal === 'bold' || rawVal === 'bolder') {
          result.fontWeight = 'bold';
        } else if (rawVal === 'normal' || rawVal === 'lighter') {
          result.fontWeight = 'normal';
        } else {
          const w = parseInt(rawVal, 10);
          if (Number.isFinite(w)) {
            result.fontWeight = w >= 600 ? 'bold' : 'normal';
          }
        }
        break;
      }
      case 'font-style': {
        if (rawVal === 'italic' || rawVal === 'oblique') {
          result.fontStyle = 'italic';
        } else if (rawVal === 'normal') {
          result.fontStyle = 'normal';
        }
        break;
      }
      case 'text-align': {
        if (rawVal === 'center' || rawVal === 'right' || rawVal === 'left' || rawVal === 'justify') {
          result.textAlign = rawVal;
        }
        break;
      }
      case 'text-indent': {
        const em = parseCssLengthToEm(rawVal);
        if (em !== undefined) result.textIndentEm = em;
        break;
      }
      case 'margin-top': {
        const em = parseCssLengthToEm(rawVal);
        if (em !== undefined) result.marginTopEm = em;
        break;
      }
      case 'margin-bottom': {
        const em = parseCssLengthToEm(rawVal);
        if (em !== undefined) result.marginBottomEm = em;
        break;
      }
      case 'margin-left': {
        const em = parseCssLengthToEm(rawVal);
        if (em !== undefined) result.marginLeftEm = em;
        break;
      }
      case 'margin': {
        const parts = rawVal.split(/\s+/).filter(Boolean);
        if (parts.length === 1) {
          const v = parseCssLengthToEm(parts[0]);
          if (v !== undefined) {
            result.marginTopEm = v;
            result.marginBottomEm = v;
            result.marginLeftEm = v;
          }
        } else if (parts.length === 2) {
          const tb = parseCssLengthToEm(parts[0]);
          const lr = parseCssLengthToEm(parts[1]);
          if (tb !== undefined) {
            result.marginTopEm = tb;
            result.marginBottomEm = tb;
          }
          if (lr !== undefined) result.marginLeftEm = lr;
        } else if (parts.length === 3) {
          const t = parseCssLengthToEm(parts[0]);
          const lr = parseCssLengthToEm(parts[1]);
          const b = parseCssLengthToEm(parts[2]);
          if (t !== undefined) result.marginTopEm = t;
          if (lr !== undefined) result.marginLeftEm = lr;
          if (b !== undefined) result.marginBottomEm = b;
        } else if (parts.length >= 4) {
          const t = parseCssLengthToEm(parts[0]);
          const b = parseCssLengthToEm(parts[2]);
          const l = parseCssLengthToEm(parts[3]);
          if (t !== undefined) result.marginTopEm = t;
          if (b !== undefined) result.marginBottomEm = b;
          if (l !== undefined) result.marginLeftEm = l;
        }
        break;
      }
      case 'border':
      case 'border-top':
      case 'border-bottom':
      case 'border-left':
      case 'border-right': {
        if (rawVal !== 'none' && rawVal !== '0' && !/^0\b/.test(rawVal)) {
          result.hasBorder = true;
          if (prop === 'border-bottom') {
            result.hasBorderBottom = true;
          }
        }
        break;
      }
      case 'display': {
        if (rawVal === 'none') {
          result.displayNone = true;
          result.displayBlock = false;
        } else {
          if (result.displayNone) {
            result.displayNone = false;
          }
          result.displayBlock =
            rawVal === 'block' || rawVal === 'list-item' || rawVal === 'flex' || rawVal === 'grid';
        }
        break;
      }
      case 'text-transform': {
        if (rawVal === 'uppercase' || rawVal === 'capitalize' || rawVal === 'lowercase' || rawVal === 'none') {
          result.textTransform = rawVal;
        }
        break;
      }
      case 'font-variant': {
        if (rawVal.includes('small-caps')) {
          result.fontVariant = 'small-caps';
        } else if (rawVal === 'normal') {
          result.fontVariant = 'normal';
        }
        break;
      }
      case 'letter-spacing': {
        const em = parseCssLengthToEm(rawVal);
        if (em !== undefined) result.letterSpacingEm = em;
        break;
      }
      case 'padding-left': {
        const em = parseCssLengthToEm(rawVal);
        if (em !== undefined) result.paddingLeftEm = em;
        break;
      }
      case 'list-style-type':
      case 'list-style': {
        result.listStyleNone = /\bnone\b/.test(rawVal);
        break;
      }
    }
  }
  return result;
}

const CSS_PROFILE_CACHE_LIMIT = 16;
const cssProfileCache = new Map<string, Map<string, CssClassProfile>>();

export function parseEpubCssProfiles(cssTexts: string[]): Map<string, CssClassProfile> {
  if (!cssTexts || cssTexts.length === 0) return new Map<string, CssClassProfile>();
  const cacheKey = cssTexts.join('\u0001');
  const cached = cssProfileCache.get(cacheKey);
  if (cached) {
    cssProfileCache.delete(cacheKey);
    cssProfileCache.set(cacheKey, cached);
    return cached;
  }

  const profiles = new Map<string, CssClassProfile>();

  const mergeProfile = (
    className: string,
    parsed: Partial<ElementVisualStyle>,
    isInlineSelectorTag: boolean,
    targetTag: string
  ) => {
    const existing = profiles.get(className) || { className };
    if (parsed.fontSizeEm !== undefined) existing.fontSizeEm = parsed.fontSizeEm;
    if (parsed.fontWeight !== undefined) existing.fontWeight = parsed.fontWeight;
    if (parsed.fontStyle !== undefined) existing.fontStyle = parsed.fontStyle;
    if (parsed.textAlign !== undefined) existing.textAlign = parsed.textAlign;
    if (parsed.textIndentEm !== undefined) existing.textIndentEm = parsed.textIndentEm;
    if (parsed.marginTopEm !== undefined) existing.marginTopEm = parsed.marginTopEm;
    if (parsed.marginBottomEm !== undefined) existing.marginBottomEm = parsed.marginBottomEm;
    if (parsed.marginLeftEm !== undefined) existing.marginLeftEm = parsed.marginLeftEm;
    if (parsed.paddingLeftEm !== undefined) existing.paddingLeftEm = parsed.paddingLeftEm;
    if (parsed.listStyleNone !== undefined) existing.listStyleNone = parsed.listStyleNone;
    if (parsed.textTransform !== undefined) existing.textTransform = parsed.textTransform;
    if (parsed.fontVariant !== undefined) existing.fontVariant = parsed.fontVariant;
    if (parsed.letterSpacingEm !== undefined) existing.letterSpacingEm = parsed.letterSpacingEm;
    if (parsed.hasBorder !== undefined) existing.hasBorder = parsed.hasBorder;
    if (parsed.hasBorderBottom !== undefined) existing.hasBorderBottom = parsed.hasBorderBottom;
    if (parsed.displayNone !== undefined) existing.displayNone = parsed.displayNone;
    if (parsed.displayBlock !== undefined && (!targetTag || isInlineSelectorTag)) {
      existing.inlineDisplayBlock = parsed.displayBlock;
    }
    if (isInlineSelectorTag) {
      if (existing.isInlineOnly === undefined) existing.isInlineOnly = true;
    } else {
      existing.isInlineOnly = false;
    }
    profiles.set(className, existing);
  };

  for (const rawCss of cssTexts) {
    if (!rawCss) continue;
    const cleanCss = rawCss.replace(/\/\*[\s\S]*?\*\//g, '');
    const strippedAtBlocks = cleanCss
      .replace(/@(?:font-face|page|keyframes|webkit-keyframes)\s*[^{]*\{[\s\S]*?\}/gi, '')
      .replace(/@(?:charset|import|namespace)\s+[^;]+;/gi, '');

    const ruleRegex = /([^{}@]+)\{([^{}]+)\}/g;
    let match: RegExpExecArray | null;
    while ((match = ruleRegex.exec(strippedAtBlocks)) !== null) {
      const selectorGroup = match[1].trim();
      const declText = match[2].trim();
      if (!selectorGroup || !declText) continue;

      const parsed = parseCssDeclarations(declText);
      if (Object.keys(parsed).length === 0) continue;

      const selectors = selectorGroup.split(',');
      for (const rawSel of selectors) {
        const sel = rawSel.trim();
        if (!sel) continue;
        if (/(?:::?first-letter|::?first-line|::?before|::?after|:hover|:active|:visited)\b/i.test(sel)) {
          continue;
        }
        const compoundParts = sel.split(/[\s>+~]+/).filter(Boolean);
        if (compoundParts.length === 0) continue;
        const targetCompound = compoundParts[compoundParts.length - 1];
        const tagMatch = targetCompound.match(/^([A-Za-z][A-Za-z0-9]*)/);
        const targetTag = tagMatch ? tagMatch[1].toUpperCase() : '';
        const isInlineSelectorTag = Boolean(targetTag && INLINE_CSS_SELECTOR_TAGS.has(targetTag));
        const classMatches = targetCompound.match(/\.([A-Za-z_-][A-Za-z0-9_-]*)/g);
        if (!classMatches) continue;

        for (const clsToken of classMatches) {
          const className = clsToken.slice(1);
          mergeProfile(className, parsed, isInlineSelectorTag, targetTag);
        }
      }
    }
  }

  if (cssProfileCache.size >= CSS_PROFILE_CACHE_LIMIT) {
    const oldestKey = cssProfileCache.keys().next().value;
    if (oldestKey !== undefined) {
      cssProfileCache.delete(oldestKey);
    }
  }
  cssProfileCache.set(cacheKey, profiles);
  return profiles;
}

export function resolveElementVisualStyle(
  el: Element,
  cssProfiles?: Map<string, CssClassProfile>
): ElementVisualStyle {
  const style: ElementVisualStyle = {};

  const applyPartial = (p?: Partial<ElementVisualStyle>, allowFontBoostOnly = false) => {
    if (!p) return;
    if (p.fontSizeEm !== undefined) {
      if (!allowFontBoostOnly || style.fontSizeEm === undefined || p.fontSizeEm > style.fontSizeEm) {
        style.fontSizeEm = p.fontSizeEm;
      }
    }
    if (p.fontWeight !== undefined) {
      if (!allowFontBoostOnly || p.fontWeight === 'bold') {
        style.fontWeight = p.fontWeight;
      }
    }
    if (p.fontStyle !== undefined) style.fontStyle = p.fontStyle;
    if (p.textTransform !== undefined) {
      if (!allowFontBoostOnly || p.textTransform === 'uppercase') {
        style.textTransform = p.textTransform;
      }
    }
    if (p.fontVariant !== undefined) {
      if (!allowFontBoostOnly || p.fontVariant === 'small-caps') {
        style.fontVariant = p.fontVariant;
      }
    }
    if (p.letterSpacingEm !== undefined) {
      if (!allowFontBoostOnly || p.letterSpacingEm > 0) {
        style.letterSpacingEm = p.letterSpacingEm;
      }
    }
    if (!allowFontBoostOnly) {
      if (p.textAlign !== undefined) style.textAlign = p.textAlign;
      if (p.textIndentEm !== undefined) style.textIndentEm = p.textIndentEm;
      if (p.marginTopEm !== undefined) style.marginTopEm = p.marginTopEm;
      if (p.marginBottomEm !== undefined) style.marginBottomEm = p.marginBottomEm;
      if (p.marginLeftEm !== undefined) style.marginLeftEm = p.marginLeftEm;
      if (p.paddingLeftEm !== undefined) style.paddingLeftEm = p.paddingLeftEm;
      if (p.listStyleNone !== undefined) style.listStyleNone = p.listStyleNone;
      if (p.hasBorder !== undefined) style.hasBorder = p.hasBorder;
      if (p.hasBorderBottom !== undefined) style.hasBorderBottom = p.hasBorderBottom;
      if (p.displayNone !== undefined) style.displayNone = p.displayNone;
    }
  };

  const applyElementAttrs = (node: Element, allowFontBoostOnly = false) => {
    const clsList = (node.getAttribute('class') || '').split(/\s+/).filter(Boolean);
    if (cssProfiles) {
      for (const cls of clsList) {
        applyPartial(cssProfiles.get(cls), allowFontBoostOnly);
      }
    }
    const alignAttr = (node.getAttribute('align') || '').trim().toLowerCase();
    if (
      !allowFontBoostOnly &&
      (alignAttr === 'center' || alignAttr === 'right' || alignAttr === 'left' || alignAttr === 'justify')
    ) {
      style.textAlign = alignAttr;
    }
    const inlineStyle = node.getAttribute('style');
    if (inlineStyle) {
      applyPartial(parseCssDeclarations(inlineStyle), allowFontBoostOnly);
    }
  };

  applyElementAttrs(el, false);

  let curr: Element = el;
  for (let depth = 0; depth < 4; depth++) {
    const significantNodes = Array.from(curr.childNodes).filter((n) => {
      if (n.nodeType === 3) {
        return (n.textContent || '').replace(/[\s\u00a0]+/g, '').length > 0;
      }
      if (n.nodeType === 1) {
        const childEl = n as Element;
        const childNode: Node = childEl;
        if (isEmptyPagebreakAnchor(childNode)) return false;
        const tag = (childEl.tagName || '').toUpperCase();
        if (tag === 'BR') return false;
        return true;
      }
      return false;
    });

    if (significantNodes.length !== 1 || significantNodes[0].nodeType !== 1) {
      break;
    }

    const onlyChild = significantNodes[0] as Element;
    const tag = (onlyChild.tagName || '').toUpperCase();
    if (!INLINE_WRAPPER_TAGS.has(tag)) {
      break;
    }

    if (tag === 'B' || tag === 'STRONG') {
      style.fontWeight = 'bold';
    } else if (tag === 'I' || tag === 'EM') {
      style.fontStyle = 'italic';
    } else if (tag === 'BIG') {
      style.fontSizeEm = Math.max(style.fontSizeEm ?? 1, 1.2);
    } else if (tag === 'SMALL') {
      if (style.fontSizeEm === undefined) style.fontSizeEm = 0.88;
    }

    applyElementAttrs(onlyChild, true);
    curr = onlyChild;
  }

  return style;
}

let hetiTokenRegex: RegExp | null = null;

function getHetiTokenRegex(): RegExp {
  if (!hetiTokenRegex) {
    hetiTokenRegex = new RegExp(
      `(<[^>]+>|https?:\\/\\/[^\\s)>\\]]+|${getFootnoteSlotTokenPattern()}|__IMG_\\d+__|__MATH_\\d+__|\\[注\\d+\\](?:\\([^)]*\\))?|&[a-zA-Z0-9#]+;)`,
      'g'
    );
  }
  return hetiTokenRegex;
}

export function applyHetiTextTypography(htmlOrText: string): string {
  if (!htmlOrText) return htmlOrText;

  const parts = htmlOrText.split(getHetiTokenRegex());

  for (let i = 0; i < parts.length; i += 2) {
    let seg = parts[i];
    if (!seg) continue;

    seg = seg
      .replace(/([\u4e00-\u9fa5\u3001-\u303f\uff01-\uffef])--+/g, '$1——')
      .replace(/--+([\u4e00-\u9fa5\u3001-\u303f\uff01-\uffef])/g, '——$1')
      .replace(/([\u4e00-\u9fa5\u3001-\u303f\uff01-\uffef])\.{3,}/g, '$1……')
      .replace(/\.{3,}([\u4e00-\u9fa5\u3001-\u303f\uff01-\uffef])/g, '……$1');

    seg = seg
      .replace(/[ \t]+([，。！？；：、（）《》〈〉「」『』【】〔〕……])/g, '$1')
      .replace(/([，。！？；：、（）《》〈〉「」『』【】〔〕……])[ \t]+/g, '$1')
      .replace(/([\u4e00-\u9fa5])[ \t]+——/g, '$1——')
      .replace(/——[ \t]+([\u4e00-\u9fa5])/g, '——$1')
      .replace(/([“‘])[ \t]+(?=[\u4e00-\u9fa5])/g, '$1')
      .replace(/([\u4e00-\u9fa5])[ \t]+([”’])/g, '$1$2');

    seg = seg
      .replace(/([\u4e00-\u9fa5])([A-Za-z0-9])/g, '$1 $2')
      .replace(/([A-Za-z0-9][%‰℃°]?)([\u4e00-\u9fa5])/g, '$1 $2');

    parts[i] = seg;
  }

  return parts.join('');
}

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
  p[data-translit-role="body"]:not([data-translit-indent="none"]):not([data-translit-align="center"]):not([data-translit-align="right"]) {
    padding-left: 0 !important;
    margin-left: 0 !important;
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
