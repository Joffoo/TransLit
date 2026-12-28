import assert from 'node:assert/strict';
import JSZip from 'jszip';
import { EpubService } from '../services/epubService';
import { prepareEpubExportContext } from '../services/bookTranslationSession';
import { InMemorySessionStore } from '../services/persistenceService';
import { PageClassifier } from '../services/pageClassifier';
import {
  isChapterEffectivelySkippable,
  isChapterEffectivelyReference,
  isChapterNonTranslatable,
  isNavDocumentChapter
} from '../utils/chapterUtils';
import { parseXmlDocument } from '../utils/domAdapter';
import { Chapter } from '../types';

async function buildRichTocEpub(options?: {
  navSelectorKind?: 'epub_type' | 'role' | 'id';
}): Promise<Uint8Array> {
  const navSelectorKind = options?.navSelectorKind || 'epub_type';
  const navAttr =
    navSelectorKind === 'role'
      ? 'role="doc-toc"'
      : navSelectorKind === 'id'
      ? 'id="toc"'
      : 'epub:type="toc"';

  const zip = new JSZip();
  zip.file('mimetype', 'application/epub+zip', { compression: 'STORE' });
  zip.file(
    'META-INF/container.xml',
    `<?xml version="1.0" encoding="utf-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>`
  );
  zip.file(
    'OEBPS/content.opf',
    `<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="uid">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:title>TOC Sync Book</dc:title>
    <dc:language>en</dc:language>
  </metadata>
  <manifest>
    <item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>
    <item id="nav" href="Text/nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
    <item id="css" href="Styles/main.css" media-type="text/css"/>
    <item id="inline_toc" href="Text/contents.xhtml" media-type="application/xhtml+xml"/>
    <item id="part1" href="Text/part1.xhtml" media-type="application/xhtml+xml"/>
    <item id="ch1" href="Text/ch1.xhtml" media-type="application/xhtml+xml"/>
    <item id="ch2" href="Text/ch2.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine toc="ncx">
    <itemref idref="nav"/>
    <itemref idref="inline_toc"/>
    <itemref idref="part1"/>
    <itemref idref="ch1"/>
    <itemref idref="ch2"/>
  </spine>
</package>`
  );
  zip.file(
    'OEBPS/Styles/main.css',
    `p.chap-title { font-size: 1.5em; font-weight: bold; text-align: center; }`
  );
  zip.file(
    'OEBPS/toc.ncx',
    `<?xml version="1.0" encoding="utf-8"?>
<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1">
  <navMap>
    <navPoint id="np-toc" playOrder="1">
      <navLabel><text>Table of Contents</text></navLabel>
      <content src="Text/contents.xhtml"/>
    </navPoint>
    <navPoint id="np-part1" playOrder="2">
      <navLabel><text>Part I: Foundations</text></navLabel>
      <content src="Text/part1.xhtml"/>
      <navPoint id="np-ch1" playOrder="3">
        <navLabel><text>Chapter 1</text></navLabel>
        <content src="Text/ch1.xhtml"/>
        <navPoint id="np-s1" playOrder="4">
          <navLabel><text>First Section</text></navLabel>
          <content src="Text/ch1.xhtml#sec_1_1"/>
        </navPoint>
        <navPoint id="np-s2" playOrder="5">
          <navLabel><text>Second Section</text></navLabel>
          <content src="Text/ch1.xhtml#sec_1_2"/>
        </navPoint>
        <navPoint id="np-s3" playOrder="6">
          <navLabel><text>Third Section</text></navLabel>
          <content src="Text/ch1.xhtml#sec_1_3"/>
        </navPoint>
      </navPoint>
      <navPoint id="np-ch2" playOrder="7">
        <navLabel><text>Chapter 2</text></navLabel>
        <content src="Text/ch2.xhtml"/>
      </navPoint>
    </navPoint>
  </navMap>
</ncx>`
  );
  zip.file(
    'OEBPS/Text/nav.xhtml',
    `<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
<body>
  <nav ${navAttr}>
    <ol>
      <li><a href="contents.xhtml">Table of Contents</a></li>
      <li><span>Grouping Without Link</span>
        <ol>
          <li><a href="part1.xhtml">Part I: Foundations</a>
            <ol>
              <li><a href="ch1.xhtml">Chapter 1</a>
                <ol>
                  <li><a href="ch1.xhtml#sec_1_1">First Section</a></li>
                  <li><a href="ch1.xhtml#sec_1_2">Second Section</a></li>
                  <li><a href="ch1.xhtml#sec_1_3">Third Section</a></li>
                </ol>
              </li>
              <li><a href="ch2.xhtml">Chapter 2</a></li>
            </ol>
          </li>
        </ol>
      </li>
    </ol>
  </nav>
</body>
</html>`
  );
  zip.file(
    'OEBPS/Text/contents.xhtml',
    `<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
<body>
  <h1>Table of Contents</h1>
  <ul>
    <li><a href="part1.xhtml">Part I</a></li>
    <li><a href="ch1.xhtml">Chapter 1</a></li>
    <li><a href="ch2.xhtml">Chapter 2</a></li>
  </ul>
</body>
</html>`
  );
  zip.file(
    'OEBPS/Text/part1.xhtml',
    `<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
<body>
  <img src="../Images/part1.jpg" alt="Part I"/>
</body>
</html>`
  );
  zip.file(
    'OEBPS/Text/ch1.xhtml',
    `<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
<body>
  <h1 id="ch1">Chapter 1: Beginnings</h1>
  <p>Opening paragraph with enough words for body classification in chapter one.</p>
  <h2 id="sec_1_1">First Section</h2>
  <p>Details for section one go here in plain prose.</p>
  <a id="sec_1_2"></a>
  <h2>Second Section</h2>
  <p>Details for section two follow right after the anchor.</p>
  <section id="sec_1_3">
    <h3>Third Section</h3>
    <p>Details for section three live inside a section wrapper.</p>
  </section>
</body>
</html>`
  );
  zip.file(
    'OEBPS/Text/ch2.xhtml',
    `<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
<body>
  <p class="chap-title">Chapter 2: New Dawn</p>
  <p>Second chapter body paragraph with narrative prose.</p>
</body>
</html>`
  );

  return zip.generateAsync({ type: 'uint8array', compression: 'STORE' });
}

async function testSourceAlignedTocAndInlineTocHiding() {
  const epubService = new EpubService();
  const rawBuffer = await buildRichTocEpub({ navSelectorKind: 'epub_type' });
  const parsed = await epubService.parseEpub(rawBuffer);

  const navChapter = parsed.chapters.find((c) => c.fileName === 'Text/nav.xhtml');
  const inlineTocChapter = parsed.chapters.find((c) => c.fileName === 'Text/contents.xhtml');
  const part1Chapter = parsed.chapters.find((c) => c.fileName === 'Text/part1.xhtml');
  const ch1Chapter = parsed.chapters.find((c) => c.fileName === 'Text/ch1.xhtml');
  const ch2Chapter = parsed.chapters.find((c) => c.fileName === 'Text/ch2.xhtml');

  assert.ok(navChapter, 'nav.xhtml must be parsed');
  assert.ok(inlineTocChapter, 'contents.xhtml must be parsed');
  assert.ok(ch1Chapter && ch2Chapter && part1Chapter, 'content chapters must be parsed');

  assert.equal(inlineTocChapter.classification?.category, 'toc');
  assert.equal(inlineTocChapter.classification?.disposition, 'skip');
  assert.equal(inlineTocChapter.isSkippable, true);
  assert.equal(isChapterEffectivelySkippable(inlineTocChapter, true), true);

  assert.equal(navChapter.classification?.category, 'toc');
  assert.equal(navChapter.classification?.disposition, 'system_toc');
  assert.equal(navChapter.isNavDocument, true);
  assert.equal(isNavDocumentChapter(navChapter), true);
  assert.equal(isChapterEffectivelySkippable(navChapter, true), false);
  assert.equal(isChapterEffectivelyReference(navChapter, false), true);
  assert.equal(isChapterNonTranslatable(navChapter, false), true);

  ch1Chapter.translatedMarkdown = [
    '# 第一章：起点',
    '第一章开篇正文段落。',
    '## 第一节：初探',
    '第一节正文内容。',
    '## 第二节：深入',
    '第二节正文内容。',
    '### 第三节：尾声',
    '第三节正文内容。'
  ].join('\n\n');

  ch2Chapter.translatedMarkdown = [
    '# 第二章：新曙光',
    '第二章正文叙述内容。'
  ].join('\n\n');

  const store = new InMemorySessionStore();
  await store.saveOriginalZip(rawBuffer.slice().buffer);

  const exportCtx = await prepareEpubExportContext({
    chapters: parsed.chapters,
    config: { smartSkip: true },
    store,
    fileName: 'toc-sync.epub',
    opfPath: parsed.opfPath,
    opfDir: parsed.opfDir,
    cssFiles: parsed.cssFiles
  });

  assert.ok(
    exportCtx.excludeFileNames.includes('Text/contents.xhtml'),
    'Inline HTML TOC page must be scheduled for exclusion'
  );
  assert.ok(
    !exportCtx.excludeFileNames.includes('Text/nav.xhtml'),
    'EPUB 3 properties="nav" file must NOT be excluded'
  );

  const variants = await epubService.generateEpubVariantsFromBuffer(
    exportCtx.chaptersToPack,
    exportCtx.zipBuffer,
    exportCtx.opfPath,
    exportCtx.opfDir,
    exportCtx.cssFiles,
    exportCtx.baseName,
    'Chinese (Simplified)',
    undefined,
    exportCtx.excludeFileNames,
    [
      { mode: 'none', wereadMode: false, suffix: '' },
      { mode: 'source_first', wereadMode: false, suffix: '_bi' }
    ],
    undefined,
    {
      'Text/part1.xhtml': '第一部分：基础',
      'Grouping Without Link': '无链接分组',
      'Text/ch1.xhtml': '错误的回退标题'
    }
  );

  for (const variant of variants) {
    const outZip = await JSZip.loadAsync(variant.data);

    assert.equal(
      outZip.file('OEBPS/Text/contents.xhtml'),
      null,
      `Variant ${variant.mode}: inline HTML TOC must be omitted from archive`
    );
    assert.notEqual(
      outZip.file('OEBPS/Text/nav.xhtml'),
      null,
      `Variant ${variant.mode}: properties="nav" file must remain in archive`
    );

    const outOpf = await outZip.file('OEBPS/content.opf')!.async('string');
    const opfDoc = parseXmlDocument(outOpf);
    const itemrefs = Array.from(opfDoc.querySelectorAll('spine > itemref'));
    assert.equal(
      itemrefs.some((r) => r.getAttribute('idref') === 'inline_toc'),
      false,
      `Variant ${variant.mode}: inline HTML TOC must be omitted from <spine>`
    );
    const navRef = itemrefs.find((r) => r.getAttribute('idref') === 'nav');
    assert.ok(navRef, `Variant ${variant.mode}: nav <itemref> should remain when present in spine`);
    assert.equal(
      navRef.getAttribute('linear'),
      'no',
      `Variant ${variant.mode}: nav <itemref> must have linear="no"`
    );

    const navItem = Array.from(opfDoc.querySelectorAll('manifest > item')).find(
      (i) => i.getAttribute('id') === 'nav'
    );
    assert.ok(navItem?.getAttribute('properties')?.includes('nav'), 'Manifest must keep properties="nav"');

    const outNcx = await outZip.file('OEBPS/toc.ncx')!.async('string');
    const ncxDoc = parseXmlDocument(outNcx);
    const ncxById = new Map<string, { label: string; src: string; parentId: string | null }>();
    for (const np of Array.from(ncxDoc.querySelectorAll('navPoint'))) {
      const id = np.getAttribute('id') || '';
      const navLabel = Array.from(np.children).find((c) => c.localName === 'navLabel');
      const textEl = navLabel
        ? Array.from(navLabel.children).find((c) => c.localName === 'text')
        : undefined;
      const contentEl = Array.from(np.children).find((c) => c.localName === 'content');
      const parentNp = np.parentElement?.localName === 'navPoint' ? np.parentElement.getAttribute('id') : null;
      ncxById.set(id, {
        label: textEl?.textContent?.trim() || '',
        src: contentEl?.getAttribute('src') || '',
        parentId: parentNp
      });
    }

    assert.equal(ncxById.has('np-toc'), false, 'Inline TOC entry must be removed from toc.ncx');
    assert.equal(ncxById.get('np-part1')?.label, '第一部分：基础');
    assert.equal(ncxById.get('np-ch1')?.label, '第一章：起点');
    assert.equal(ncxById.get('np-ch1')?.src, 'Text/ch1.xhtml');
    assert.equal(ncxById.get('np-ch1')?.parentId, 'np-part1');
    assert.equal(ncxById.get('np-s1')?.label, '第一节：初探');
    assert.equal(ncxById.get('np-s1')?.src, 'Text/ch1.xhtml#sec_1_1');
    assert.equal(ncxById.get('np-s1')?.parentId, 'np-ch1');
    assert.equal(ncxById.get('np-s2')?.label, '第二节：深入');
    assert.equal(ncxById.get('np-s2')?.src, 'Text/ch1.xhtml#sec_1_2');
    assert.equal(ncxById.get('np-s3')?.label, '第三节：尾声');
    assert.equal(ncxById.get('np-s3')?.src, 'Text/ch1.xhtml#sec_1_3');
    assert.equal(ncxById.get('np-ch2')?.label, '第二章：新曙光');
    assert.equal(ncxById.get('np-ch2')?.src, 'Text/ch2.xhtml');
    assert.ok(!outNcx.includes('错误的回退标题'), 'Fallback must never overwrite in-body match');

    const outNav = await outZip.file('OEBPS/Text/nav.xhtml')!.async('string');
    const navDoc = parseXmlDocument(outNav);
    const navLinks = new Map<string, string>();
    for (const a of Array.from(navDoc.querySelectorAll('a'))) {
      navLinks.set(a.getAttribute('href') || '', a.textContent?.trim() || '');
    }
    assert.equal(navLinks.has('contents.xhtml'), false, 'Inline TOC entry must be removed from nav.xhtml');
    assert.equal(navLinks.get('part1.xhtml'), '第一部分：基础');
    assert.equal(navLinks.get('ch1.xhtml'), '第一章：起点');
    assert.equal(navLinks.get('ch1.xhtml#sec_1_1'), '第一节：初探');
    assert.equal(navLinks.get('ch1.xhtml#sec_1_2'), '第二节：深入');
    assert.equal(navLinks.get('ch1.xhtml#sec_1_3'), '第三节：尾声');
    assert.equal(navLinks.get('ch2.xhtml'), '第二章：新曙光');
    assert.ok(outNav.includes('无链接分组'), 'Unmatched span grouping label should use fallback');
    assert.ok(!outNav.includes('错误的回退标题'), 'Fallback must never overwrite in-body match in nav.xhtml');
  }
}

async function testBilingualOnlyAndNavSelectorsWithoutExclusions() {
  const epubService = new EpubService();
  for (const navSelectorKind of ['role', 'id'] as const) {
    const rawBuffer = await buildRichTocEpub({ navSelectorKind });
    const parsed = await epubService.parseEpub(rawBuffer);

    const ch1 = parsed.chapters.find((c) => c.fileName === 'Text/ch1.xhtml')!;
    const ch2 = parsed.chapters.find((c) => c.fileName === 'Text/ch2.xhtml')!;
    ch1.translatedMarkdown = [
      '# 第一章：双语',
      '正文。',
      '## 第一节：双语小节',
      '正文。',
      '## 第二节：双语锚点',
      '正文。',
      '### 第三节：双语容器',
      '正文。'
    ].join('\n\n');
    ch2.translatedMarkdown = ['# 第二章：伪标题', '正文。'].join('\n\n');

    const variants = await epubService.generateEpubVariantsFromBuffer(
      parsed.chapters,
      rawBuffer,
      parsed.opfPath,
      parsed.opfDir,
      parsed.cssFiles,
      'TOC Sync Book',
      'Chinese (Simplified)',
      undefined,
      [],
      [{ mode: 'source_first', wereadMode: false, suffix: '' }]
    );

    const outZip = await JSZip.loadAsync(variants[0].data);
    const outOpf = await outZip.file('OEBPS/content.opf')!.async('string');
    const opfDoc = parseXmlDocument(outOpf);
    const navRef = Array.from(opfDoc.querySelectorAll('spine > itemref')).find(
      (r) => r.getAttribute('idref') === 'nav'
    );
    assert.equal(
      navRef?.getAttribute('linear'),
      'no',
      `Selector ${navSelectorKind}: nav <itemref> must get linear="no" even with empty excludeFileNames`
    );

    const outNav = await outZip.file('OEBPS/Text/nav.xhtml')!.async('string');
    const navDoc = parseXmlDocument(outNav);
    const navLinks = new Map<string, string>();
    for (const a of Array.from(navDoc.querySelectorAll('a'))) {
      navLinks.set(a.getAttribute('href') || '', a.textContent?.trim() || '');
    }

    assert.equal(navLinks.get('ch1.xhtml'), '第一章：双语');
    assert.equal(navLinks.get('ch1.xhtml#sec_1_1'), '第一节：双语小节');
    assert.equal(navLinks.get('ch1.xhtml#sec_1_2'), '第二节：双语锚点');
    assert.equal(navLinks.get('ch1.xhtml#sec_1_3'), '第三节：双语容器');
    assert.equal(navLinks.get('ch2.xhtml'), '第二章：伪标题');
  }
}

async function testClassifierNonNavTocDefaultsToSkip() {
  const classifier = new PageClassifier();
  const inlineToc: Chapter = {
    id: 'toc-inline',
    index: 0,
    fileName: 'Text/toc.xhtml',
    title: 'Contents',
    content: '<html><body><h1>Contents</h1><ul><li><a href="ch1.xhtml">Ch 1</a></li></ul></body></html>'
  };
  const navDoc: Chapter = {
    id: 'nav-doc',
    index: 1,
    fileName: 'Text/nav.xhtml',
    title: 'Navigation',
    isNavDocument: true,
    content: '<html><body><nav epub:type="toc"><ol><li><a href="ch1.xhtml">Ch 1</a></li></ol></nav></body></html>'
  };
  const classified = classifier.classifyChaptersLocal([inlineToc, navDoc]);
  assert.equal(classified[0].classification?.category, 'toc');
  assert.equal(classified[0].classification?.disposition, 'skip');
  assert.equal(classified[0].isSkippable, true);
  assert.equal(classified[1].classification?.category, 'toc');
  assert.equal(classified[1].classification?.disposition, 'system_toc');
  assert.equal(classified[1].isSkippable, false);
  assert.equal(classified[1].isSystemProtected, true);
}

async function main() {
  await testSourceAlignedTocAndInlineTocHiding();
  await testBilingualOnlyAndNavSelectorsWithoutExclusions();
  await testClassifierNonNavTocDefaultsToSkip();
  console.log('[PASS] ALL_TOC_TRANSLATION_TESTS_SUCCESSFUL');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
