import { mathjax } from 'mathjax-full/js/mathjax.js';
import { TeX } from 'mathjax-full/js/input/tex.js';
import { MathML } from 'mathjax-full/js/input/mathml.js';
import { SVG } from 'mathjax-full/js/output/svg.js';
import { liteAdaptor } from 'mathjax-full/js/adaptors/liteAdaptor.js';
import { RegisterHTMLHandler } from 'mathjax-full/js/handlers/html.js';
import { AllPackages } from 'mathjax-full/js/input/tex/AllPackages.js';

let initialized = false;
let adaptor: ReturnType<typeof liteAdaptor> | null = null;
let texDoc: ReturnType<typeof mathjax.document> | null = null;
let mmlDoc: ReturnType<typeof mathjax.document> | null = null;
const MAX_MATH_CACHE_ENTRIES = 2048;
const latexSvgCache = new Map<string, string>();
const mathMlSvgCache = new Map<string, string>();

function setBoundedCache(cache: Map<string, string>, key: string, value: string): void {
  if (cache.size >= MAX_MATH_CACHE_ENTRIES) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey !== undefined) {
      cache.delete(oldestKey);
    }
  }
  cache.set(key, value);
}

function ensureMathJaxInitialized(): void {
  if (initialized) return;
  adaptor = liteAdaptor();
  RegisterHTMLHandler(adaptor);
  const svgJax = new SVG({ fontCache: 'none' });
  texDoc = mathjax.document('', {
    InputJax: new TeX({ packages: AllPackages }),
    OutputJax: svgJax
  });
  mmlDoc = mathjax.document('', {
    InputJax: new MathML(),
    OutputJax: new SVG({ fontCache: 'none' })
  });
  initialized = true;
}

function extractCleanMathSvg(containerHtml: string, display: boolean): string {
  const svgMatch = containerHtml.match(/<svg\b[\s\S]*?<\/svg>/i);
  if (!svgMatch) return '';

  let svg = svgMatch[0]
    .replace(/\brole=["']img["']\s*/gi, '')
    .replace(/\bfocusable=["']false["']\s*/gi, '')
    .replace(/\bxmlns:xlink=/gi, 'xmlns:xlink=');

  if (!/\bxmlns=["']http:\/\/www\.w3\.org\/2000\/svg["']/i.test(svg)) {
    svg = svg.replace(/^<svg\b/i, '<svg xmlns="http://www.w3.org/2000/svg"');
  }

  const roleClass = display ? 'translit-math-svg translit-math-svg-block' : 'translit-math-svg translit-math-svg-inline';
  if (/\bclass=["']([^"']*)["']/i.test(svg)) {
    svg = svg.replace(/\bclass=["']([^"']*)["']/i, (_m, existing) => `class="${existing} ${roleClass}"`);
  } else {
    svg = svg.replace(/^<svg\b/i, `<svg class="${roleClass}"`);
  }

  svg = svg.replace(/&nbsp;/g, '&#160;');

  if (display) {
    return `<span class="translit-math-block">${svg}</span>`;
  }
  return svg;
}

export function renderLatexToSvg(tex: string, display: boolean): string {
  const trimmed = (tex || '').trim();
  if (!trimmed) return '';
  const cacheKey = `${display ? '1' : '0'}:${trimmed}`;
  const cached = latexSvgCache.get(cacheKey);
  if (cached !== undefined) return cached;
  try {
    ensureMathJaxInitialized();
    const node = texDoc!.convert(trimmed, { display });
    const html = adaptor!.innerHTML(node);
    const cleaned = extractCleanMathSvg(html, display);
    const out = cleaned || (display ? `$$${trimmed}$$` : `$${trimmed}$`);
    setBoundedCache(latexSvgCache, cacheKey, out);
    return out;
  } catch (e) {
    console.warn('MathJax TeX->SVG render error:', e);
    return display ? `$$${trimmed}$$` : `$${trimmed}$`;
  }
}

export function renderMathMlToSvg(mathMl: string, displayOverride?: boolean): string {
  const raw = (mathMl || '').trim();
  if (!raw) return '';
  const isBlock =
    displayOverride !== undefined
      ? displayOverride
      : /\bdisplay\s*=\s*["']block["']/i.test(raw);
  const cacheKey = `${isBlock ? '1' : '0'}:${raw}`;
  const cached = mathMlSvgCache.get(cacheKey);
  if (cached !== undefined) return cached;
  try {
    ensureMathJaxInitialized();
    const node = mmlDoc!.convert(raw, { display: isBlock });
    const html = adaptor!.innerHTML(node);
    const cleaned = extractCleanMathSvg(html, isBlock);
    const out = cleaned || raw;
    setBoundedCache(mathMlSvgCache, cacheKey, out);
    return out;
  } catch (e) {
    console.warn('MathJax MathML->SVG render error:', e);
    return raw;
  }
}

function stampMathBlockContainers(xhtml: string): string {
  if (!xhtml || !xhtml.includes('translit-math-block')) return xhtml;
  return xhtml.replace(
    /<(p|div)\b([^>]*)>\s*(<span class="translit-math-block">[\s\S]*?<\/span>)\s*<\/\1>/gi,
    (_m, tagName: string, attrs: string, span: string) => {
      const updatedAttrs = /\bdata-translit-role=/i.test(attrs)
        ? attrs.replace(/\bdata-translit-role=["'][^"']*["']/gi, 'data-translit-role="math-block"')
        : `${attrs} data-translit-role="math-block"`;
      return `<${tagName}${updatedAttrs}>${span}</${tagName}>`;
    }
  );
}

export function convertMathElementsInXhtmlToSvg(xhtml: string): string {
  if (!xhtml || !/<(?:[a-z0-9_-]+:)?math\b/i.test(xhtml)) {
    return stampMathBlockContainers(xhtml);
  }

  const updated = xhtml.replace(
    /<(?:([a-z0-9_-]+):)?math\b([^>]*)>([\s\S]*?)<\/(?:\1:)?math>/gi,
    (fullMatch, prefix: string | undefined, attrs: string, inner: string) => {
      const normalizedMath = prefix
        ? `<math${attrs}>${inner.replace(new RegExp(`<(/?)${prefix}:`, 'gi'), '<$1')}</math>`
        : fullMatch;
      const isBlock = /\bdisplay\s*=\s*["']block["']/i.test(attrs);
      return renderMathMlToSvg(normalizedMath, isBlock);
    }
  );

  return stampMathBlockContainers(updated);
}

export function convertLatexInTextToSvg(htmlOrText: string): string {
  if (!htmlOrText || !htmlOrText.includes('$')) return htmlOrText;

  const tokenRegex = /(<(?:code|pre|svg|script|style)\b[^>]*>[\s\S]*?<\/(?:code|pre|svg|script|style)>|<[^>]+>)/gi;
  const parts = htmlOrText.split(tokenRegex);

  for (let i = 0; i < parts.length; i += 2) {
    let seg = parts[i];
    if (!seg || !seg.includes('$')) continue;

    seg = seg.replace(/\$\$([\s\S]+?)\$\$/g, (_m, tex: string) => {
      return renderLatexToSvg(tex, true);
    });

    seg = seg.replace(/\$(?!\s)([^\s$](?:[^$\n]*?[^\s$])?)\$(?!\d)/g, (_m, tex: string) => {
      return renderLatexToSvg(tex, false);
    });

    parts[i] = seg;
  }

  return parts.join('');
}
