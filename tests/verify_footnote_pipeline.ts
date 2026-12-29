import assert from 'node:assert/strict';
import JSZip from 'jszip';
import { FootnoteResolver } from '../services/footnoteResolver';
import { PageClassifier, LightweightPagePayload } from '../services/pageClassifier';
import {
  FootnotePool,
  FOOTNOTE_SLOT_PROMPT_CONSTRAINT,
  createFootnoteSlot,
  validateAndRepairSlots,
  stripLeakedFootnoteDefinitions,
  isPureUrlOrCode,
  getFootnoteSlotTokenPattern,
  getFootnoteProtectedSegmentPattern,
  buildCompactFootnotePromptClause,
  hasFootnoteSlotTokens,
  encodeFootnoteSlotsForMarkdown,
  stripFootnoteSlotTokens,
  replaceFootnoteSlotTokens,
  extractAllFootnoteSlotIds,
  stripFootnoteWireEnvelopes,
  extractAndStripInlineFootnoteProtocol,
  salvageFootnoteDefinitionsIntoTranslation
} from '../services/footnotePool';
import { DomMutationEngine, parseEpubCssProfiles } from '../services/domMutationEngine';
import { EpubService } from '../services/epubService';
import { Chapter, FootnoteNode, AppConfig } from '../types';
import { AiService, countReplacementChars } from '../services/geminiService';
import { parseHtmlDocument } from '../utils/domAdapter';

async function runSlice1Tests() {
  console.log('--- Running Slice 1: FootnoteResolver Verification ---');

  const files: Record<string, string> = {
    'Text/chapter1.xhtml': `<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
<head><title>Chapter 1</title></head>
<body>
  <h1>Chapter 1: The Arrival</h1>
  <p>David walked into the IRS Regional Examination Center<a href="notes.xhtml#fn1">[1]</a> and sat down.</p>
  <p>He reviewed the tax code manual<a href="notes.xhtml#fn2">[2]</a> and noticed an internal cross-reference<a href="notes.xhtml#fn1">[1]</a> again.</p>
</body>
</html>`,
    'Text/chapter2.xhtml': `<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
<head><title>Chapter 2</title></head>
<body>
  <h1>Chapter 2: The Audit</h1>
  <p>Later that afternoon, the same center<a href="notes.xhtml#fn1">[1]</a> issued a new memorandum.</p>
</body>
</html>`,
    'Text/notes.xhtml': `<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
<head><title>Notes</title></head>
<body>
  <h1>Notes</h1>
  <div class="footnotes">
    <p id="fn1"><a href="chapter1.xhtml#ref1">1.</a> The Peoria REC (Regional Examination Center) was established in 1965.</p>
    <p>It employed over 800 rote examiners during peak season.</p>
    <p>See also internal archive box 42.</p>
    <p id="fn2"><a href="chapter1.xhtml#ref2">2.</a> Internal Revenue Manual § 4.10.2, revised 1981.</p>
  </div>
</body>
</html>`
  };

  const resolver = new FootnoteResolver();
  const result = resolver.resolveAll(files, [
    'Text/chapter1.xhtml',
    'Text/chapter2.xhtml',
    'Text/notes.xhtml'
  ]);

  assert.ok(result.topology.has('Text/notes.xhtml#fn1'), 'Topology should index Text/notes.xhtml#fn1');
  assert.ok(result.topology.has('Text/notes.xhtml#fn2'), 'Topology should index Text/notes.xhtml#fn2');

  const fn1Node = result.topology.get('Text/notes.xhtml#fn1')!;
  assert.equal(fn1Node.paragraphs.length, 3, 'fn1 should capture all 3 sibling paragraphs until fn2');
  assert.ok(fn1Node.plainText.includes('Peoria REC'), 'fn1 should include first paragraph');
  assert.ok(fn1Node.plainText.includes('800 rote examiners'), 'fn1 should include second paragraph');
  assert.ok(fn1Node.plainText.includes('archive box 42'), 'fn1 should include third paragraph');
  assert.ok(!fn1Node.plainText.includes('Internal Revenue Manual'), 'fn1 must stop before fn2');

  const ch1Resolved = result.chapters['Text/chapter1.xhtml'];
  assert.ok(ch1Resolved, 'Chapter 1 should be resolved');
  assert.ok(
    ch1Resolved.html.includes('href="#fn-0-1"') && ch1Resolved.html.includes('epub:type="noteref"'),
    'Chapter 1 should rewrite notes.xhtml#fn1 to #fn-0-1 with epub:type="noteref"'
  );
  assert.ok(
    ch1Resolved.html.includes('href="#fn-0-2"'),
    'Chapter 1 should rewrite notes.xhtml#fn2 to #fn-0-2'
  );
  assert.ok(
    !ch1Resolved.html.includes('notes.xhtml#fn1'),
    'Chapter 1 should not contain raw cross-file link notes.xhtml#fn1'
  );

  const ch2Resolved = result.chapters['Text/chapter2.xhtml'];
  assert.ok(
    ch2Resolved.html.includes('href="#fn-1-1"'),
    'Chapter 2 should rewrite notes.xhtml#fn1 to its own chapter-namespaced #fn-1-1'
  );

  assert.ok(
    result.footnoteSourceFiles.has('Text/notes.xhtml'),
    'Text/notes.xhtml should be identified as a standalone footnote source file'
  );
  const zeroOffsetHtml = result.zeroOffsetPlaceholders['Text/notes.xhtml'];
  assert.ok(zeroOffsetHtml, 'Should generate 0-Offset placeholder for Text/notes.xhtml');
  assert.ok(
    zeroOffsetHtml.includes('data-zero-offset="true"') && !zeroOffsetHtml.includes('800 rote examiners'),
    '0-Offset placeholder should be a clean valid XHTML skeleton without drained note content'
  );

  console.log('  [OK] Global pre-scan & topology index (Map<fileRelativePath#id, FootnoteNode>)');
  console.log('  [OK] Multi-paragraph sibling boundary extraction (3 paragraphs captured for #fn1)');
  console.log('  [OK] Cross-file link internalization & chapter-scoped namespacing (#fn-0-1, #fn-1-1)');
  console.log('  [OK] Standalone footnote source protection & 0-Offset XHTML placeholder generation');

  const externalPunctResult = resolver.resolveAll(
    {
      'Text/ch.xhtml': `<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml"><body>
  <p>Quote<a href="notes.xhtml#fn3">[3]</a> and<a href="notes.xhtml#fn4">[4]</a> and<a href="notes.xhtml#fn5">[5]</a>.</p>
</body></html>`,
      'Text/notes.xhtml': `<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml"><body>
  <p id="fn3"><a href="ch.xhtml#ref3">3</a>. “Empowering Personal Superintelligence”: Mark Zuckerberg.</p>
  <p id="fn4"><sup><a href="ch.xhtml#ref4">[4]</a></sup>. 2025年7月30日报告。</p>
  <p id="fn5"><a href="ch.xhtml#ref5">5</a> ...continued from earlier note.</p>
</body></html>`
    },
    ['Text/ch.xhtml', 'Text/notes.xhtml']
  );

  const fn3Node = externalPunctResult.topology.get('Text/notes.xhtml#fn3')!;
  const fn4Node = externalPunctResult.topology.get('Text/notes.xhtml#fn4')!;
  const fn5Node = externalPunctResult.topology.get('Text/notes.xhtml#fn5')!;
  assert.equal(
    fn3Node.plainText,
    '“Empowering Personal Superintelligence”: Mark Zuckerberg.',
    'Should strip leftover leading period outside backlink <a>'
  );
  assert.equal(
    fn4Node.plainText,
    '2025年7月30日报告。',
    'Should strip empty <sup> wrapper + leftover period while preserving leading year digits'
  );
  assert.equal(
    fn5Node.plainText,
    '...continued from earlier note.',
    'Should preserve leading ellipsis (...)'
  );
  console.log('  [OK] External backlink separator cleanup (preserving years & ellipses)');

  console.log('✓ Slice 1 (FootnoteResolver) passed!');
}

async function runSlice2Tests() {
  console.log('--- Running Slice 2: PageClassifier Verification ---');

  const sampleChapters: Chapter[] = [
    {
      id: 'cov',
      index: 0,
      fileName: 'Text/cover.xhtml',
      title: 'Cover',
      content: '<html><body><div class="cover"><img src="../Images/cover.jpg" alt="cover"/></div></body></html>',
      markdown: '![cover](../Images/cover.jpg)'
    },
    {
      id: 'cip',
      index: 1,
      fileName: 'Text/copyright.xhtml',
      title: 'Copyright',
      content: '<html><body><p>Copyright © 2011 by David Foster Wallace. All rights reserved. ISBN 978-0-316-07423-0. Library of Congress Cataloging-in-Publication Data.</p></body></html>',
      markdown: 'Copyright © 2011 by David Foster Wallace. All rights reserved. ISBN 978-0-316-07423-0.'
    },
    {
      id: 'toc',
      index: 2,
      fileName: 'Text/toc.xhtml',
      title: 'Contents',
      content: '<html><body><nav epub:type="toc"><h1>Table of Contents</h1><ol><li><a href="ch1.xhtml">Chapter 1</a></li><li><a href="ch2.xhtml">Chapter 2</a></li></ol></nav></body></html>',
      markdown: '# Table of Contents\n1. [Chapter 1](ch1.xhtml)\n2. [Chapter 2](ch2.xhtml)'
    },
    {
      id: 'ded',
      index: 3,
      fileName: 'Text/front_01.xhtml',
      title: 'Editor Note',
      content: `<html><body><h1>Author's Foreword</h1><p>${'This foreword explains the archival assembling of the manuscript after 2008. '.repeat(8)}</p></body></html>`,
      markdown: `# Author's Foreword\n\n${'This foreword explains the archival assembling of the manuscript after 2008. '.repeat(8)}`
    },
    {
      id: 'ch1',
      index: 4,
      fileName: 'Text/ch1.xhtml',
      title: 'Chapter 1',
      content: `<html><body><h1>Chapter 1</h1><p>${'Pastures of flattened rye and wild oats stretched to the horizon under a pale sky. '.repeat(35)}</p></body></html>`,
      markdown: `# Chapter 1\n\n${'Pastures of flattened rye and wild oats stretched to the horizon under a pale sky. '.repeat(35)}`,
      internalizedFootnotes: {
        '4-1': {
          key: 'Text/notes.xhtml#fn1',
          sourceFile: 'Text/notes.xhtml',
          originalId: 'fn1',
          namespaceId: '4-1',
          label: '1',
          html: '<p>Footnote 1 content</p>',
          plainText: 'Footnote 1 content',
          paragraphs: ['Footnote 1 content'],
          referencedByChapters: [4]
        }
      }
    },
    {
      id: 'notes',
      index: 5,
      fileName: 'Text/notes.xhtml',
      title: 'Notes',
      content: '<html><body><h1>Notes</h1><p id="fn1">1. Footnote 1 content</p></body></html>',
      markdown: '# Notes\n\n1. Footnote 1 content',
      isFootnoteSource: true
    }
  ];

  const classifier = new PageClassifier();

  const stage1Chapters = classifier.classifyChaptersLocal(sampleChapters);

  assert.equal(stage1Chapters[0].classification?.category, 'media_only', 'Cover should be media_only');
  assert.equal(stage1Chapters[0].classification?.disposition, 'keep_original', 'Media-only should default to keep_original');
  assert.equal(stage1Chapters[0].isReference, true, 'Media-only sets isReference=true');
  assert.equal(stage1Chapters[0].isSkippable, false, 'Media-only sets isSkippable=false');

  assert.equal(stage1Chapters[1].classification?.category, 'copyright', 'CIP page should be copyright');
  assert.equal(stage1Chapters[1].classification?.disposition, 'skip', 'Copyright page should default to skip');
  assert.equal(stage1Chapters[1].isSkippable, true, 'Copyright page sets isSkippable=true');

  assert.equal(stage1Chapters[2].classification?.category, 'toc', 'TOC page should be toc');
  assert.equal(stage1Chapters[2].classification?.disposition, 'skip', 'Inline HTML TOC page should default to skip');
  assert.equal(stage1Chapters[2].isSkippable, true, 'Inline HTML TOC page sets isSkippable=true');

  const navProtected = classifier.classifyChapterLocal({
    ...sampleChapters[2],
    id: 'nav_protected',
    fileName: 'Text/nav.xhtml',
    isNavDocument: true
  });
  assert.equal(navProtected.classification?.category, 'toc', 'properties="nav" page should be toc');
  assert.equal(navProtected.classification?.disposition, 'system_toc', 'properties="nav" page should default to system_toc');
  assert.equal(navProtected.isSystemProtected, true, 'properties="nav" page should be system protected');

  assert.equal(stage1Chapters[3].classification?.category, 'ambiguous', 'Transition page should be marked ambiguous for Stage 2 AI');

  assert.equal(stage1Chapters[4].classification?.category, 'content', 'Long narrative chapter should be content');
  assert.equal(stage1Chapters[4].classification?.disposition, 'translate', 'Narrative chapter should default to translate');

  assert.equal(stage1Chapters[5].classification?.category, 'footnote_source', 'Standalone notes page should be footnote_source');
  assert.equal(stage1Chapters[5].classification?.disposition, 'system_footnote_source', 'Standalone notes page should be system_footnote_source');
  assert.equal(stage1Chapters[5].isSystemProtected, true, 'Standalone notes page should be system protected');

  const capturedPayloads: LightweightPagePayload[] = [];
  const stage2Chapters = await classifier.classifyAmbiguousPagesAi(
    stage1Chapters,
    async (payload) => {
      capturedPayloads.push(payload);
      return {
        category: 'front_matter',
        disposition: 'translate',
        reason: 'Foreword by author is essential narrative content',
        confidence: 0.95
      };
    }
  );

  assert.equal(capturedPayloads.length, 1, 'Only the 1 ambiguous transition page should trigger Stage 2 AI');
  assert.equal(capturedPayloads[0].title, 'Editor Note');
  assert.ok(capturedPayloads[0].wordCount > 0, 'Payload must include wordCount');
  assert.ok(capturedPayloads[0].snippet.length <= 200, 'Payload snippet must be strictly <= 200 chars');
  assert.equal(stage2Chapters[3].classification?.stage, 'lightweight_ai', 'Stage should update to lightweight_ai');
  assert.equal(stage2Chapters[3].classification?.disposition, 'translate');

  stage2Chapters[5].isSkippable = true; // Even if someone tries to skip notes.xhtml
  assert.equal(
    classifier.shouldTranslateChapterFootnotes(stage2Chapters[4]),
    true,
    'Chapter 1 footnotes must be translated because Chapter 1 is translated, regardless of notes.xhtml status'
  );

  console.log('  [OK] Stage 1 zero-latency DOM/keyword rules (media_only, copyright, toc, footnote_source, content, ambiguous)');
  console.log('  [OK] Stage 2 lightweight AI async verdict (payload strictly { title, wordCount, snippet <= 200 chars })');
  console.log('  [OK] Footnote translation lifecycle bound to host body chapter, decoupled from standalone notes file');
  console.log('✓ Slice 2 (PageClassifier) passed!');
}

async function runSlice3And4Tests() {
  console.log('--- Running Slice 3 & 4: FootnotePool & Context-Aware Chunker Verification ---');

  assert.equal(createFootnoteSlot('0-1'), '__FN_REF_0-1__');
  assert.ok(
    FOOTNOTE_SLOT_PROMPT_CONSTRAINT.includes('__FN_REF_{id}__'),
    'Prompt constraint must explicitly mention __FN_REF_{id}__'
  );

  const validationRes = validateAndRepairSlots(
    'Hello __FN_REF_0-1__ and __FN_REF_0-2__.',
    '你好 __fn_ref_ 0-1 __ 以及遗漏了第二个。'
  );
  assert.equal(validationRes.isValidAfterRepair, true);
  assert.ok(validationRes.repairedText.includes('__FN_REF_0-1__'), 'Should normalize mangled slot');
  assert.ok(validationRes.repairedText.includes('__FN_REF_0-2__'), 'Should recover dropped slot');

  const giantParagraphs = [
    'Giant footnote paragraph 1: Historical tax statute analysis of 1965. '.repeat(6),
    'Giant footnote paragraph 2: Administrative procedures and regional sub-clauses. '.repeat(6),
    'Giant footnote paragraph 3: Final judicial review notes and archival citations. '.repeat(6)
  ];

  const internalizedFootnotes: Record<string, FootnoteNode> = {
    '0-1': {
      key: 'Text/notes.xhtml#fn1',
      sourceFile: 'Text/notes.xhtml',
      originalId: 'fn1',
      namespaceId: '0-1',
      label: '1',
      html: '<p>Short note about Peoria REC.</p>',
      plainText: 'Short note about Peoria REC.',
      paragraphs: ['Short note about Peoria REC.'],
      referencedByChapters: [0]
    },
    '0-2': {
      key: 'Text/notes.xhtml#fn2',
      sourceFile: 'Text/notes.xhtml',
      originalId: 'fn2',
      namespaceId: '0-2',
      label: '2',
      html: giantParagraphs.map((p) => `<p>${p}</p>`).join(''),
      plainText: giantParagraphs.join('\n\n'),
      paragraphs: giantParagraphs,
      referencedByChapters: [0]
    }
  };

  const chapterHtml = `<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
<body>
  <h1>Chapter 1</h1>
  <p>Paragraph A introduces the Peoria facility<a id="fnref-0-1" href="#fn-0-1" epub:type="noteref" class="noteref" data-fn-id="0-1">[1]</a> in detail. ${'More narrative text here. '.repeat(10)}</p>
  <p>Paragraph B cites the giant statutory note<a id="fnref-0-2" href="#fn-0-2" epub:type="noteref" class="noteref" data-fn-id="0-2">[2]</a> for reference.</p>
  <p>Paragraph C in a later chunk cites the first note<a id="fnref-0-1-2" href="#fn-0-1" epub:type="noteref" class="noteref" data-fn-id="0-1">[1]</a> a second time! ${'Closing narrative text here. '.repeat(10)}</p>
</body>
</html>`;

  const pool = new FootnotePool({
    maxChunkChars: 450,
    oversizedFootnoteThresholdChars: 500
  });

  const blocks = pool.parseChapterToBlocks(chapterHtml, internalizedFootnotes);
  assert.ok(blocks.length >= 3, 'Should parse chapter into top-level blocks');
  assert.ok(
    blocks.some((b) => b.slottedMarkdown.includes('__FN_REF_0-1__')),
    'Block should replace noteref anchor with __FN_REF_0-1__ slot'
  );

  const translatedFootnoteCalls: string[] = [];
  const referenceContextHits: string[] = [];

  const mockTranslateChunk = async (payload: string): Promise<string> => {
    if (payload.includes('[FOOTNOTES_TO_TRANSLATE]')) {
      const matches = [...payload.matchAll(/\[FN_DEF:([^\]]+)\]([\s\S]*?)\[\/FN_DEF\]/g)];
      for (const m of matches) {
        translatedFootnoteCalls.push(m[1]);
      }
    }
    if (payload.includes('[FOOTNOTES_REFERENCE_ONLY]')) {
      const refMatches = [...payload.matchAll(/\[FN_REF_CTX:([^\]]+)\]/g)];
      for (const m of refMatches) {
        referenceContextHits.push(m[1]);
      }
    }

    return payload
      .replace(/Paragraph A introduces the Peoria facility/g, '段落A介绍了皮奥里亚中心')
      .replace(/Paragraph B cites the giant statutory note/g, '段落B引用了巨型法规注脚')
      .replace(/Paragraph C in a later chunk cites the first note/g, '后序切片中的段落C再次引用了第一条注脚')
      .replace(/Short note about Peoria REC\./g, '关于皮奥里亚审查中心的简短注释。')
      .replace(/Giant footnote paragraph 1/g, '巨型注脚第一段')
      .replace(/Giant footnote paragraph 2/g, '巨型注脚第二段')
      .replace(/Giant footnote paragraph 3/g, '巨型注脚第三段');
  };

  const chapterTranslationResult = await pool.translateChapterWithPool(
    chapterHtml,
    internalizedFootnotes,
    mockTranslateChunk
  );

  const fn01TranslateCount = translatedFootnoteCalls.filter((id) => id === '0-1').length;
  assert.equal(fn01TranslateCount, 1, 'Footnote 0-1 must only be translated ONCE across chunks');
  assert.ok(
    referenceContextHits.includes('0-1'),
    'Subsequent chunk citing 0-1 must receive it in [FOOTNOTES_REFERENCE_ONLY]'
  );

  const translatedFn02 = pool.getTranslatedFootnote('0-2', 'Text/notes.xhtml#fn2');
  assert.ok(translatedFn02, 'Oversized footnote 0-2 should be stored in pool');
  assert.ok(
    translatedFn02.translatedText.includes('巨型注脚第一段') &&
      translatedFn02.translatedText.includes('巨型注脚第三段'),
    'Oversized footnote 0-2 should have all paragraphs translated and reassembled'
  );
  assert.equal(
    translatedFn02.wasOversizedShunted,
    true,
    'Oversized footnote 0-2 should be marked as shunted'
  );

  assert.ok(
    chapterTranslationResult.slottedTranslatedMarkdown.includes('__FN_REF_0-1__') &&
      chapterTranslationResult.slottedTranslatedMarkdown.includes('__FN_REF_0-2__'),
    'Translated markdown must preserve all __FN_REF_{id}__ slots'
  );

  console.log('  [OK] Opaque footnote slotting (__FN_REF_{id}__) & deterministic slot validation/repair');
  console.log('  [OK] Global FootnoteTranslationPool deduplication (first appearance translated; subsequent chunks injected as [FOOTNOTES_REFERENCE_ONLY])');
  console.log('  [OK] Oversized footnote token-budget shunting & multi-chunk reassembly');
  console.log('  [OK] Top-level block mapping & dual-channel translateChunk(string) -> Promise<string> contract');
  console.log('✓ Slice 3 & 4 (FootnotePool & Context-Aware Chunker) passed!');
}

async function runSlice5EndToEndTests() {
  console.log('--- Running Slice 5: Full End-to-End EPUB 3 Native Popup & 0-Offset Verification ---');

  const inputZip = new JSZip();
  inputZip.file('mimetype', 'application/epub+zip', { compression: 'STORE' });
  inputZip.file(
    'META-INF/container.xml',
    `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>`
  );

  inputZip.file(
    'OEBPS/content.opf',
    `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" unique-identifier="BookId" version="2.0">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:title>The Pale King</dc:title>
    <dc:language>en</dc:language>
    <dc:identifier id="BookId">urn:uuid:12345678-1234-1234-1234-1234567890ab</dc:identifier>
  </metadata>
  <manifest>
    <item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>
    <item id="css" href="Styles/styles.css" media-type="text/css"/>
    <item id="cip" href="Text/copyright.xhtml" media-type="application/xhtml+xml"/>
    <item id="ch1" href="Text/chapter1.xhtml" media-type="application/xhtml+xml"/>
    <item id="ch2" href="Text/chapter2.xhtml" media-type="application/xhtml+xml"/>
    <item id="notes" href="Text/notes.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine toc="ncx">
    <itemref idref="cip"/>
    <itemref idref="ch1"/>
    <itemref idref="ch2"/>
    <itemref idref="notes"/>
  </spine>
</package>`
  );

  inputZip.file(
    'OEBPS/toc.ncx',
    `<?xml version="1.0" encoding="UTF-8"?>
<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1">
  <navMap>
    <navPoint id="navPoint-1" playOrder="1">
      <navLabel><text>Copyright</text></navLabel>
      <content src="Text/copyright.xhtml"/>
    </navPoint>
    <navPoint id="navPoint-2" playOrder="2">
      <navLabel><text>Chapter 1</text></navLabel>
      <content src="Text/chapter1.xhtml"/>
    </navPoint>
    <navPoint id="navPoint-3" playOrder="3">
      <navLabel><text>Chapter 2</text></navLabel>
      <content src="Text/chapter2.xhtml"/>
    </navPoint>
    <navPoint id="navPoint-4" playOrder="4">
      <navLabel><text>Notes</text></navLabel>
      <content src="Text/notes.xhtml"/>
    </navPoint>
  </navMap>
</ncx>`
  );

  inputZip.file('OEBPS/Styles/styles.css', 'body { font-family: serif; }');

  inputZip.file(
    'OEBPS/Text/copyright.xhtml',
    `<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
<head><title>Copyright</title></head>
<body>
  <p>Copyright © 2011 by David Foster Wallace. All rights reserved. ISBN 978-0-316-07423-0.</p>
</body>
</html>`
  );

  inputZip.file(
    'OEBPS/Text/chapter1.xhtml',
    `<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
<head><title>Chapter 1</title></head>
<body>
  <h1>Chapter 1</h1>
  <p>Claude Sylvanshine arrived at the Peoria Regional Examination Center<a href="notes.xhtml#fn1">1</a> in the morning.</p>
  <p>He studied the tax regulations<a href="notes.xhtml#fn2">2</a> all afternoon.</p>
</body>
</html>`
  );

  inputZip.file(
    'OEBPS/Text/chapter2.xhtml',
    `<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
<head><title>Chapter 2</title></head>
<body>
  <h1>Chapter 2</h1>
  <p>Meanwhile, Leonard Stecyk also reported to the same center<a href="notes.xhtml#fn1">1</a> on Monday.</p>
</body>
</html>`
  );

  inputZip.file(
    'OEBPS/Text/notes.xhtml',
    `<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
<head><title>Notes</title></head>
<body>
  <h1 id="notes-top">Notes</h1>
  <div class="footnotes">
    <p id="fn1"><a href="chapter1.xhtml#r1">1.</a> The Peoria REC is located at 047 Industry Way.</p>
    <p>It processes Midwest returns.</p>
    <p id="fn2"><a href="chapter1.xhtml#r2">2.</a> See IRC Section 61(a) regarding gross income.</p>
  </div>
</body>
</html>`
  );

  const epubArrayBuffer = await inputZip.generateAsync({ type: 'arraybuffer' });
  const epubService = new EpubService();

  const parsed = await epubService.parseEpub(epubArrayBuffer as any);
  assert.equal(parsed.chapters.length, 4, 'Should extract 4 spine chapters');

  const cipChapter = parsed.chapters[0];
  const ch1 = parsed.chapters[1];
  const ch2 = parsed.chapters[2];
  const notesCh = parsed.chapters[3];

  assert.equal(cipChapter.isSkippable, true, 'Copyright page should be marked skippable');
  assert.equal(notesCh.isFootnoteSource, true, 'notes.xhtml should be marked isFootnoteSource');
  assert.equal(notesCh.isSystemProtected, true, 'notes.xhtml should be marked isSystemProtected');
  assert.ok(
    ch1.internalizedFootnotes && Object.keys(ch1.internalizedFootnotes).length === 2,
    'Chapter 1 should have 2 internalized footnotes'
  );
  assert.ok(
    ch2.internalizedFootnotes && Object.keys(ch2.internalizedFootnotes).length === 1,
    'Chapter 2 should have 1 internalized footnote'
  );

  const pool = new FootnotePool();
  const mockTranslate = async (payload: string): Promise<string> => {
    return payload
      .replace(/Claude Sylvanshine arrived at the Peoria Regional Examination Center/g, '克劳德·西尔万夏恩抵达了皮奥里亚区域审查中心')
      .replace(/in the morning\./g, '在清晨时分。')
      .replace(/He studied the tax regulations/g, '他研读了税务条例')
      .replace(/all afternoon\./g, '整整一个下午。')
      .replace(/Meanwhile, Leonard Stecyk also reported to the same center/g, '与此同时，伦纳德·斯泰西克也向同一中心报到')
      .replace(/on Monday\./g, '在周一那天。')
      .replace(/The Peoria REC is located at 047 Industry Way\./g, '皮奥里亚审查中心位于工业大道047号。')
      .replace(/It processes Midwest returns\./g, '该中心负责处理中西部税表。')
      .replace(/See IRC Section 61\(a\) regarding gross income\./g, '参见《国内税收法典》第61(a)条关于总收入之规定。');
  };

  for (const ch of [ch1, ch2]) {
    const res = await pool.translateChapterWithPool(
      ch.content,
      ch.internalizedFootnotes || {},
      mockTranslate
    );
    ch.translatedMarkdown = res.slottedTranslatedMarkdown;
    ch.proofreadMarkdown = res.slottedTranslatedMarkdown;
    ch.translatedFootnotes = res.translatedFootnotes;
  }

  const reloadedZip = await new JSZip().loadAsync(epubArrayBuffer);
  const excludeFileNames = parsed.chapters
    .filter((c) => c.isSkippable && !c.isFootnoteSource)
    .map((c) => c.fileName);

  const outputBlob = await epubService.generateEpub(
    parsed.chapters.filter((c) => !c.isSkippable || c.isFootnoteSource),
    reloadedZip,
    parsed.opfPath,
    parsed.opfDir,
    parsed.cssFiles,
    'The Pale King',
    'Chinese (Simplified)',
    undefined,
    excludeFileNames
  );

  const outputBuffer = await outputBlob.arrayBuffer();
  const outZip = await new JSZip().loadAsync(outputBuffer);

  const outOpf = await outZip.file('OEBPS/content.opf')!.async('string');
  assert.ok(
    /version=["']3\.0["']/i.test(outOpf),
    'OPF version should be automatically upgraded to 3.0'
  );

  const outCh1 = await outZip.file('OEBPS/Text/chapter1.xhtml')!.async('string');
  assert.ok(
    outCh1.includes('xmlns:epub="http://www.idpf.org/2007/ops"'),
    'Generated XHTML must include xmlns:epub="http://www.idpf.org/2007/ops"'
  );
  assert.ok(
    outCh1.includes('href="#fn-1-1"') && outCh1.includes('epub:type="noteref"') && outCh1.includes('class="noteref'),
    `Chapter 1 must contain standard EPUB 3 noteref anchor for note 1-1. Actual outCh1:\n${outCh1}`
  );
  assert.ok(
    outCh1.includes('id="fn-1-1"') && outCh1.includes('epub:type="footnote"') && outCh1.includes('footnote-popup'),
    'Chapter 1 must contain standard <aside id="fn-1-1" epub:type="footnote" class="footnote-popup">'
  );
  assert.ok(
    outCh1.includes('<a href="#fnref-1-1" class="footnote-backref">[1]</a>'),
    'Chapter 1 aside must contain <a href="#fnref-1-1" class="footnote-backref">[1]</a>'
  );
  assert.ok(
    outCh1.includes('皮奥里亚审查中心位于工业大道047号。') &&
      outCh1.includes('该中心负责处理中西部税表。'),
    'Chapter 1 aside must contain the translated multi-paragraph footnote text'
  );
  assert.ok(
    !outCh1.includes('<section class="footnotes"'),
    'Chapter 1 must NOT use legacy <section class="footnotes">'
  );

  const outCss = await outZip.file('OEBPS/Styles/styles.css')!.async('string');
  assert.ok(
    outCss.includes('.footnote-popup') &&
      outCss.includes('.noteref') &&
      outCss.includes('.footnote-backref'),
    'Stylesheet must include EPUB 3 popup footnote CSS rules'
  );

  const outNotesFile = outZip.file('OEBPS/Text/notes.xhtml');
  assert.ok(
    outNotesFile,
    'Standalone notes.xhtml MUST NOT be physically deleted from ZIP (0-Offset guarantee)'
  );
  const outNotesHtml = await outNotesFile.async('string');
  assert.ok(
    outNotesHtml.includes('data-zero-offset="true"'),
    'Drained notes.xhtml must contain the 0-Offset XHTML placeholder'
  );
  assert.ok(
    outOpf.includes('Text/notes.xhtml'),
    'OPF manifest must retain Text/notes.xhtml'
  );
  const outNcx = await outZip.file('OEBPS/toc.ncx')!.async('string');
  assert.ok(
    outNcx.includes('Text/notes.xhtml'),
    'toc.ncx must retain Text/notes.xhtml without dead links'
  );
  assert.equal(
    outZip.file('OEBPS/Text/copyright.xhtml'),
    null,
    'Skipped copyright.xhtml should be removed from ZIP'
  );

  console.log('  [OK] OPF 2.0 -> EPUB 3.0 header auto-upgrade & XHTML xmlns:epub="http://www.idpf.org/2007/ops" injection');
  console.log('  [OK] Standard EPUB 3 noteref anchor (<a id="fnref-{id}" href="#fn-{id}" epub:type="noteref" class="noteref"><sup>[{n}]</sup></a>)');
  console.log('  [OK] Standard EPUB 3 popup aside (<aside id="fn-{id}" epub:type="footnote" class="footnote-popup">)');
  console.log('  [OK] Popup CSS rules injected into stylesheet (.footnote-popup, .noteref, .footnote-backref)');
  console.log('  [OK] 0-Offset placeholder preserved in ZIP, content.opf (Manifest/Spine), and toc.ncx');
  console.log('✓ Slice 5 (Full E2E EPUB 3 Native Popup & 0-Offset Packaging) passed!');
}

async function runSlice6RealWorldEpub3RegressionTests() {
  console.log('--- Running Slice 6: Real-World EPUB 3 Regression Verification (Simon & Schuster / Pagebreak / Backlink / Index) ---');

  const files: Record<string, string> = {
    'xhtml/ch01.xhtml': `<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
<head><title>Chapter 1: Why You Can’t See Your Own Life Clearly</title></head>
<body>
  <section aria-labelledby="ch01_hd" role="doc-chapter">
    <span aria-label="10" id="page_10" role="doc-pagebreak"/>
    <h1 id="ch01_hd">Chapter 1: Why You Can’t See Your Own Life Clearly</h1>
    <p>This is what psychotherapists call<span id="note1"/> “unresolved trauma” in daily life.<sup class="sup"><a href="#footnote-025" id="footnote-025-backlink" role="doc-noteref">1</a></sup></p>
    <aside class="box">
      <p class="boxh">Sidebar Box</p>
      <p class="box1">Even inside a callout box, footnotes work<sup class="sup"><a href="#footnote-024" id="footnote-024-backlink" role="doc-noteref">2</a></sup> seamlessly.</p>
    </aside>
    <section role="doc-endnotes">
      <hr class="fn-hr"/>
      <ol class="fnlist">
        <li class="footnote1"><a href="ch01.xhtml#footnote-025-backlink" id="footnote-025" role="doc-backlink">1</a> By analogy to Peak Oil, attention has limits.</li>
        <li class="footnote"><a href="ch01.xhtml#footnote-024-backlink" id="footnote-024" role="doc-backlink">2</a> As one of my students put it, perspective matters.</li>
      </ol>
    </section>
  </section>
</body>
</html>`,
    'xhtml/ch04_sub02.xhtml': `<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
<head><title>Diagram</title></head>
<body>
  <section role="doc-chapter">
    <span aria-label="77" id="page_77" role="doc-pagebreak"/>
    <figure class="large" id="det02">
      <img alt="Diagram" src="../images/f0077-01.jpg"/>
      <figcaption><a href="longdesc.xhtml#desc02">Description 2</a></figcaption>
    </figure>
  </section>
</body>
</html>`,
    'xhtml/endnotes.xhtml': `<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
<head><title>Notes</title></head>
<body>
  <section aria-labelledby="endnotes_hd" role="doc-endnotes">
    <h1 id="endnotes_hd">Notes</h1>
    <ol class="Notes">
      <li class="ennote"><a href="ch01.xhtml#note1"><i>This is what psychotherapists call</i></a>: Oliver Burkeman, Four Thousand Weeks.</li>
    </ol>
  </section>
</body>
</html>`,
    'xhtml/index.xhtml': `<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
<head><title>Index</title></head>
<body>
  <section aria-labelledby="index_hd" role="doc-index">
    <h1 id="index_hd">Index</h1>
    <p class="ind">A, <a class="indref" href="ch01.xhtml#page_10">10</a></p>
  </section>
</body>
</html>`,
    'xhtml/longdesc.xhtml': `<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
<head><title>Image Descriptions</title></head>
<body>
  <section aria-labelledby="longdesc_hd">
    <h1 id="longdesc_hd">Image Descriptions</h1>
    <div class="longdesc" id="desc02">
      <p>Full text description of diagram 2.</p>
      <p><a href="ch04_sub02.xhtml#det02">Return to image.</a></p>
    </div>
  </section>
</body>
</html>`
  };

  const resolver = new FootnoteResolver();
  const res = resolver.resolveAll(files, [
    'xhtml/ch01.xhtml',
    'xhtml/ch04_sub02.xhtml',
    'xhtml/endnotes.xhtml',
    'xhtml/index.xhtml',
    'xhtml/longdesc.xhtml'
  ]);

  assert.equal(
    res.footnoteSourceFiles.size,
    0,
    'No chapter or unreferenced endnotes file should be falsely marked as a 0-Offset drained footnote source'
  );

  const ch1 = res.chapters['xhtml/ch01.xhtml'];
  assert.equal(
    Object.keys(ch1.internalizedFootnotes).length,
    2,
    'ch01.xhtml must internalize both same-page doc-noteref footnotes even when anchor has id="*-backlink"'
  );
  assert.ok(
    !ch1.html.includes('By analogy to Peak Oil'),
    'Drained same-page <section role="doc-endnotes"> must be removed from ch01.xhtml body'
  );

  assert.equal(
    Object.keys(res.chapters['xhtml/index.xhtml'].internalizedFootnotes).length,
    0,
    'index.xhtml page links (#page_10) must never be internalized as footnotes'
  );
  assert.equal(
    Object.keys(res.chapters['xhtml/endnotes.xhtml'].internalizedFootnotes).length,
    0,
    'endnotes.xhtml outgoing quote links (ch01.xhtml#note1) must never internalize body paragraphs'
  );

  console.log('  [OK] Self-closing XHTML tags (<span id="page_10"/>, <span id="note1"/>) expanded without swallowing DOM siblings');
  console.log('  [OK] In-text <a role="doc-noteref" id="footnote-025-backlink"> accurately internalized and <section role="doc-endnotes"> cleaned up');
  console.log('  [OK] Unreferenced bibliographic endnotes.xhtml preserved intact (never overwritten with 0-Offset placeholder)');
  console.log('  [OK] Index (#page_10) and Longdesc (#desc02) links ignored by footnote resolver');
  console.log('✓ Slice 6 (Real-World EPUB 3 Regression Verification) passed!');
}

async function runSlice7Tests() {
  console.log('--- Running Slice 7: Real-World Dual-Channel Footnote Robustness Suite ---');

  const pool = new FootnotePool();

  const fn28_1: FootnoteNode = {
    key: 'Text/notes.xhtml#fn1',
    sourceFile: 'Text/notes.xhtml',
    originalId: 'fn1',
    namespaceId: '28-1',
    label: '1',
    html: '<p>Original footnote 1 content</p>',
    plainText: 'Original footnote 1 content',
    paragraphs: ['Original footnote 1 content'],
    referencedByChapters: [28]
  };

  const fn28_2: FootnoteNode = {
    key: 'Text/notes.xhtml#fn2',
    sourceFile: 'Text/notes.xhtml',
    originalId: 'fn2',
    namespaceId: '28-2',
    label: '2',
    html: '<p>Original footnote 2 content</p>',
    plainText: 'Original footnote 2 content',
    paragraphs: ['Original footnote 2 content'],
    referencedByChapters: [28]
  };

  const resp1 = `
[MAIN_CONTENT]
第一段正文__FN_REF_28-1__，第二段正文__FN_REF_28-2__。
[/MAIN_CONTENT]

【FN_DEF：28-1】
全角中文括号与全角冒号测试内容
【/FN_DEF】

[FN_DEF: 28-2]
半角括号与多余空格测试内容
[/FN_DEF]
`;
  const parsed1 = pool.parseDualChannelResponse(
    resp1,
    '第一段正文__FN_REF_28-1__，第二段正文__FN_REF_28-2__。',
    [fn28_1, fn28_2]
  );
  assert.equal(
    parsed1.translatedFootnotes['28-1'],
    '全角中文括号与全角冒号测试内容',
    'Scenario 1: Should extract 【FN_DEF：28-1】 with full-width colon and Chinese brackets'
  );
  assert.equal(
    parsed1.translatedFootnotes['28-2'],
    '半角括号与多余空格测试内容',
    'Scenario 1: Should extract [FN_DEF: 28-2] with whitespace'
  );
  assert.ok(
    !parsed1.translatedBody.includes('FN_DEF'),
    'Scenario 1: translatedBody must not leak FN_DEF tags'
  );

  const resp2 = `
[MAIN_CONTENT]
正文段落__FN_REF_28-1__与__FN_REF_28-2__。
[/MAIN_CONTENT]

[^28-1]: 标准Markdown命名空间脚注1
[^28-2]: 标准Markdown命名空间脚注2
`;
  const parsed2 = pool.parseDualChannelResponse(
    resp2,
    '正文段落__FN_REF_28-1__与__FN_REF_28-2__。',
    [fn28_1, fn28_2]
  );
  assert.equal(
    parsed2.translatedFootnotes['28-1'],
    '标准Markdown命名空间脚注1',
    'Scenario 2: Should extract standard markdown syntax [^28-1]:'
  );
  assert.equal(
    parsed2.translatedFootnotes['28-2'],
    '标准Markdown命名空间脚注2',
    'Scenario 2: Should extract standard markdown syntax [^28-2]:'
  );
  assert.ok(
    !parsed2.translatedBody.includes('[^28-1]:'),
    'Scenario 2: translatedBody must strip markdown footnote definitions'
  );

  const resp3Natural = `
[MAIN_CONTENT]
自然序号正文__FN_REF_28-1__与__FN_REF_28-2__。
[/MAIN_CONTENT]

[FN_DEF: 1]
自然数字1映射到28-1
[/FN_DEF]

[FN_DEF: 2]
自然数字2映射到28-2
[/FN_DEF]
`;
  const parsed3Natural = pool.parseDualChannelResponse(
    resp3Natural,
    '自然序号正文__FN_REF_28-1__与__FN_REF_28-2__。',
    [fn28_1, fn28_2]
  );
  assert.equal(
    parsed3Natural.translatedFootnotes['28-1'],
    '自然数字1映射到28-1',
    'Scenario 3: Level 2 natural number "1" must map to "28-1"'
  );
  assert.equal(
    parsed3Natural.translatedFootnotes['28-2'],
    '自然数字2映射到28-2',
    'Scenario 3: Level 2 natural number "2" must map to "28-2"'
  );

  const resp3Positional = `
[MAIN_CONTENT]
位置回退正文__FN_REF_28-1__与__FN_REF_28-2__。
[/MAIN_CONTENT]

[FN_DEF: alpha]
第一条位置回退内容
[/FN_DEF]

[FN_DEF: beta]
第二条位置回退内容
[/FN_DEF]
`;
  const parsed3Positional = pool.parseDualChannelResponse(
    resp3Positional,
    '位置回退正文__FN_REF_28-1__与__FN_REF_28-2__。',
    [fn28_1, fn28_2]
  );
  assert.equal(
    parsed3Positional.translatedFootnotes['28-1'],
    '第一条位置回退内容',
    'Scenario 3: Level 3 position index 0 must map to "28-1"'
  );
  assert.equal(
    parsed3Positional.translatedFootnotes['28-2'],
    '第二条位置回退内容',
    'Scenario 3: Level 3 position index 1 must map to "28-2"'
  );

  const dummyConfig: AppConfig = {
    apiKey: 'mock-key',
    baseUrl: 'https://mock.api',
    modelName: 'mock-model',
    sourceLanguage: 'English',
    enableGlossary: false,
    enableProofreading: true,
    smartSkip: true,
    useRecommendedPrompts: true,
    additionalContext: ''
  };
  const aiService = new AiService(dummyConfig);

  const rawTwoStepLeaked = `
<think>思考内容</think>
<translation_draft>
初稿正文
[FN_DEF:28-1]
草稿标签内遗留的脚注1
[/FN_DEF]
</translation_draft>
<translation>
第二步：最终审校润色后的内容
这是润色后的正文__FN_REF_28-1__与__FN_REF_28-2__。
</translation>
[FN_DEF:28-2]
闭合标签外部遗留的脚注2
[/FN_DEF]
[^28-3]: 外部遗留的Markdown脚注3
`;
  const parsedResponse = (aiService as any).parseResponse(rawTwoStepLeaked);
  assert.ok(
    parsedResponse.translation.includes('[FN_DEF:28-1]'),
    'Scenario 4: Leaked [FN_DEF:28-1] in <translation_draft> must be salvaged into result.translation'
  );
  assert.ok(
    parsedResponse.translation.includes('草稿标签内遗留的脚注1'),
    'Scenario 4: Salvaged draft footnote text must be preserved'
  );
  assert.ok(
    parsedResponse.translation.includes('[FN_DEF:28-2]'),
    'Scenario 4: Leaked [FN_DEF:28-2] outside </translation> must be salvaged into result.translation'
  );
  assert.ok(
    parsedResponse.translation.includes('闭合标签外部遗留的脚注2'),
    'Scenario 4: Salvaged trailing footnote text must be preserved'
  );
  assert.ok(
    parsedResponse.translation.includes('[^28-3]: 外部遗留的Markdown脚注3'),
    'Scenario 4: Salvaged trailing markdown footnote must be preserved'
  );

  const originalChunkText = '第一段原文__FN_REF_28-1__。\n\n第二段原文__FN_REF_28-2__。';
  const llmMarkdownTranslated = '第一段译文[^1]。\n\n第二段译文[^2]。';
  const slotRepairResult = validateAndRepairSlots(originalChunkText, llmMarkdownTranslated);

  assert.equal(
    slotRepairResult.repairedText,
    '第一段译文__FN_REF_28-1__。\n\n第二段译文__FN_REF_28-2__。',
    'Scenario 5: [^1] and [^2] must map in-place to __FN_REF_28-1__ and __FN_REF_28-2__'
  );
  assert.equal(
    slotRepairResult.missingIds.length,
    0,
    'Scenario 5: missingIds must be empty after in-place mapping'
  );
  assert.ok(
    !slotRepairResult.repairedText.endsWith('__FN_REF_28-1____FN_REF_28-2__'),
    'Scenario 5: Must never append duplicate trailing slot markers to paragraph end'
  );

  const llmNaturalSlotText = '第一段译文__FN_REF_1__。\n\n第二段译文__FN_REF_2__。';
  const naturalSlotRepair = validateAndRepairSlots(originalChunkText, llmNaturalSlotText);
  assert.equal(
    naturalSlotRepair.repairedText,
    '第一段译文__FN_REF_28-1__。\n\n第二段译文__FN_REF_28-2__。',
    'Scenario 5b: Simplified __FN_REF_1__ must map in-place to __FN_REF_28-1__'
  );
  assert.equal(
    naturalSlotRepair.missingIds.length,
    0,
    'Scenario 5b: missingIds must be empty after in-place natural-number slot repair'
  );

  const fn13_1: FootnoteNode = {
    key: 'Text/ch13.xhtml#fn1',
    sourceFile: 'Text/ch13.xhtml',
    originalId: 'fn1',
    namespaceId: '13-1',
    label: '1',
    html: '<p>https://www.irs.gov/pub/irs-pdf/p17.pdf</p>',
    plainText: 'https://www.irs.gov/pub/irs-pdf/p17.pdf',
    paragraphs: ['https://www.irs.gov/pub/irs-pdf/p17.pdf'],
    referencedByChapters: [13]
  };

  assert.equal(isPureUrlOrCode('https://www.irs.gov/pub/irs-pdf/p17.pdf'), true, 'Should detect pure URL');
  assert.equal(isPureUrlOrCode('<https://www.irs.gov/pub/irs-pdf/p17.pdf>'), true, 'Should detect markdown autolink URL');
  assert.equal(isPureUrlOrCode('`SELECT * FROM users`'), true, 'Should detect inline code');
  assert.equal(isPureUrlOrCode('Ordinary English sentence without links'), false, 'Ordinary sentence is not pure URL/code');

  const resp6Url = `
[MAIN_CONTENT]
参见国税局出版物__FN_REF_13-1__。
[/MAIN_CONTENT]

[FN_DEF:13-1]
https://www.irs.gov/pub/irs-pdf/p17.pdf
[/FN_DEF]
`;
  const parsed6 = pool.parseDualChannelResponse(
    resp6Url,
    '参见国税局出版物__FN_REF_13-1__。',
    [fn13_1]
  );
  assert.equal(
    parsed6.translatedFootnotes['13-1'],
    'https://www.irs.gov/pub/irs-pdf/p17.pdf',
    'Scenario 6: Verbatim URL in FN_DEF must be adopted as valid translation'
  );

  const respMdChinese = `
[MAIN_CONTENT]
中文全角括号段落__FN_REF_28-1__。
[/MAIN_CONTENT]

【^28-1】：全角中文括号定义
这是第二行内容。
`;
  const parsedMdChinese = pool.parseDualChannelResponse(
    respMdChinese,
    '中文全角括号段落__FN_REF_28-1__。',
    [fn28_1]
  );
  assert.equal(
    parsedMdChinese.translatedFootnotes['28-1'],
    '全角中文括号定义\n这是第二行内容。',
    'Scenario 6b: Chinese brackets multiline markdown definition must be extracted'
  );
  assert.ok(
    !parsedMdChinese.translatedBody.includes('【^28-1】：'),
    'Scenario 6b: Chinese brackets definition must be stripped from body'
  );

  const testPool = new FootnotePool();
  const mockChapters: any[] = [
    {
      index: 0,
      translatedFootnotes: {
        '28-1': '已翻译的第28章脚注1',
        '28-2': '已翻译的第28章脚注2'
      },
      internalizedFootnotes: {
        '28-1': fn28_1,
        '28-2': fn28_2
      }
    }
  ];
  testPool.restoreFromChapters(mockChapters);
  const restored1 = testPool.getTranslatedFootnote('28-1');
  assert.ok(restored1, 'Restored pool must find 28-1');
  assert.equal(restored1?.translatedText, '已翻译的第28章脚注1');
  const restoredByCanonical = testPool.getTranslatedFootnote('anything', 'Text/notes.xhtml#fn2');
  assert.ok(restoredByCanonical, 'Restored pool must find canonical key Text/notes.xhtml#fn2');
  assert.equal(restoredByCanonical?.translatedText, '已翻译的第28章脚注2');

  console.log('  [OK] Scenario 1: Full-width colon & Chinese brackets (【FN_DEF：...】) parsed accurately');
  console.log('  [OK] Scenario 2: Standard Markdown footnote syntax ([^1]: / [^28-1]:) parsed & stripped from body');
  console.log('  [OK] Scenario 3: Natural number mapping (Level 2) and in-slice position index fallback (Level 3)');
  console.log('  [OK] Scenario 4: Leaked footnotes salvaged from <translation_draft> and after </translation>');
  console.log('  [OK] Scenario 5: Slot repair maps [^1], [^2] in-place without duplicate trailing markers');
  console.log('  [OK] Scenario 6: Pure URL/code adoption & FootnotePool restoreFromChapters rehydration');
  console.log('✓ Slice 7 (Real-World Dual-Channel Footnote Robustness Suite) passed!');
}

async function runSlice8LeakStripAndEncodingTests() {
  console.log('--- Running Slice 8: Leaked (ch-n) Footnote Stripping, Paragraph-Aware Repair & Encoding Check ---');

  const leakedSample = [
    '这是主正文段落__FN_REF_8-1____FN_REF_8-2__。',
    '这句提到 (1956) 年和算式 (3 - 1 = 2) 应当保留。',
    '(8 -1) “这项研究将基于这样一个猜想展开”：约翰·麦卡锡，1955 年 8 月 31 日。',
    '<sup>(8 -2)</sup> “制造智能机器的科学与工程”：约翰·麦卡锡主页，2007 年 11 月 12 日。__FN_REF_8-1____FN_REF_8-2__'
  ].join('\n\n');

  const stripped = stripLeakedFootnoteDefinitions(leakedSample, ['8-1', '8-2']);
  assert.ok(!stripped.cleanedText.includes('(8 -1)'), 'Must strip (8 -1) leaked paragraph');
  assert.ok(!stripped.cleanedText.includes('<sup>(8 -2)</sup>'), 'Must strip <sup>(8 -2)</sup> leaked paragraph');
  assert.ok(stripped.cleanedText.includes('(1956)'), 'Ordinary year parenthetical (1956) must be preserved');
  assert.ok(stripped.cleanedText.includes('(3 - 1 = 2)'), 'Ordinary arithmetic parenthetical must be preserved');
  assert.ok(
    stripped.extractedDefs['8-1']?.includes('约翰·麦卡锡，1955 年 8 月 31 日'),
    'Salvaged 8-1 definition must retain clean prose'
  );
  assert.ok(
    !stripped.extractedDefs['8-2']?.includes('__FN_REF_'),
    'Salvaged 8-2 definition must strip trailing stuck __FN_REF_ slots'
  );

  const fn8_1: FootnoteNode = {
    key: 'Text/Notes.xhtml#fn_8-1',
    sourceFile: 'Text/Notes.xhtml',
    originalId: 'fn_8-1',
    namespaceId: '8-1',
    label: '1',
    html: '<p>Proposal for the Dartmouth Summer Research Project, 1955.</p>',
    plainText: 'Proposal for the Dartmouth Summer Research Project, 1955.',
    paragraphs: ['Proposal for the Dartmouth Summer Research Project, 1955.'],
    referencedByChapters: [8]
  };
  const fn8_2: FootnoteNode = {
    key: 'Text/Notes.xhtml#fn_8-2',
    sourceFile: 'Text/Notes.xhtml',
    originalId: 'fn_8-2',
    namespaceId: '8-2',
    label: '2',
    html: '<p>John McCarthy, What is Artificial Intelligence, 2007.</p>',
    plainText: 'John McCarthy, What is Artificial Intelligence, 2007.',
    paragraphs: ['John McCarthy, What is Artificial Intelligence, 2007.'],
    referencedByChapters: [8]
  };

  const pool = new FootnotePool();
  const dualSrc = '第一段提到麦卡锡__FN_REF_8-1__。\n\n第二段给出定义__FN_REF_8-2__。';
  const dualRespWithLeaks = [
    '[MAIN_CONTENT]',
    '第一段提到麦卡锡。',
    '',
    '第二段给出定义。',
    '',
    '(8 -1) 达特茅斯夏季人工智能研究项目提案，1955 年。',
    '',
    '(8 -2) 约翰·麦卡锡，《什么是人工智能？》，2007 年。',
    '[/MAIN_CONTENT]'
  ].join('\n');

  const dualParsed = pool.parseDualChannelResponse(dualRespWithLeaks, dualSrc, [fn8_1, fn8_2]);
  assert.ok(!dualParsed.translatedBody.includes('(8 -1)'), 'parseDualChannelResponse must strip (8 -1) from body');
  assert.ok(!dualParsed.translatedBody.includes('(8 -2)'), 'parseDualChannelResponse must strip (8 -2) from body');
  assert.ok(dualParsed.translatedFootnotes['8-1']?.includes('达特茅斯夏季人工智能研究项目提案'));
  assert.ok(dualParsed.translatedFootnotes['8-2']?.includes('约翰·麦卡锡'));

  const multiSrc = [
    '## Section Title',
    'Paragraph one cites proposal __FN_REF_8-1__.',
    'Paragraph two cites website __FN_REF_8-2__.',
    'Trailing closing paragraph without footnotes.'
  ].join('\n\n');
  const multiTgtMissingSlots = [
    '## 章节标题',
    '第一段引用了提案。',
    '第二段引用了网页。',
    '最后一段没有任何脚注。'
  ].join('\n\n');
  const repairedMulti = validateAndRepairSlots(multiSrc, multiTgtMissingSlots);
  const repairedParas = repairedMulti.repairedText.split(/\n{2,}/);
  assert.ok(!repairedParas[0].includes('__FN_REF_'), 'Heading must never receive re-injected slots');
  assert.ok(repairedParas[1].includes('__FN_REF_8-1__'), `Paragraph 1 must receive 8-1, got: ${repairedParas[1]}`);
  assert.ok(repairedParas[2].includes('__FN_REF_8-2__'), `Paragraph 2 must receive 8-2, got: ${repairedParas[2]}`);
  assert.ok(!repairedParas[3].includes('__FN_REF_'), 'Unrelated trailing paragraph must not collect dumped slots');

  const domEngine = new DomMutationEngine();
  const sampleXhtml = `<html xmlns="http://www.w3.org/1999/xhtml"><body>
    <h2>Are You My AI?</h2>
    <p>McCarthy proposed the term.<a epub:type="noteref" href="#fn-8-1" data-fn-id="8-1">[1]</a></p>
    <p>AI means smart machines.<a epub:type="noteref" href="#fn-8-2" data-fn-id="8-2">[2]</a></p>
  </body></html>`;
  const legacyCachedTranslation = [
    '你是我的 AI 吗？',
    '麦卡锡提出了这个词。__FN_REF_8-1__',
    '人工智能是指智能机器。__FN_REF_8-2__',
    '(8 -1) “这项研究将基于这样一个猜想展开”：约翰·麦卡锡。',
    '<sup>(8 -2)</sup> “制造智能机器的科学与工程”：麦卡锡主页。__FN_REF_8-1____FN_REF_8-2__'
  ].join('\n\n');

  const cleanedMutated = domEngine.mutateDomInPlace(sampleXhtml, legacyCachedTranslation, {
    internalizedFootnotes: { '8-1': fn8_1, '8-2': fn8_2 }
  });
  const mutatedDoc = parseHtmlDocument(cleanedMutated);
  const bodyNonAsideText = Array.from(mutatedDoc.body!.querySelectorAll('h2, p'))
    .filter((el) => !el.closest('aside'))
    .map((el) => el.textContent || '')
    .join('\n');
  assert.ok(!bodyNonAsideText.includes('(8 -1)'), 'Exported body paragraphs must not contain leaked (8 -1)');
  assert.ok(!bodyNonAsideText.includes('(8 -2)'), 'Exported body paragraphs must not contain leaked (8 -2)');
  assert.equal(mutatedDoc.querySelectorAll('aside.footnote-popup').length, 2, 'Salvaged 8-1 and 8-2 must appear inside EPUB3 aside popups');

  assert.equal(countReplacementChars('一个我可以反复■到的精确\uFFFD\uFFFD\uFFFD义'), 3, 'Must count exact 3 \\uFFFD chars');
  assert.equal(countReplacementChars('被螺栓■定在素白墙上'), 0, 'Must NOT treat geometric black square ■ as \\uFFFD');

  const fn0_1: FootnoteNode = {
    key: 'Text/Notes.xhtml#en000',
    sourceFile: 'Text/Notes.xhtml',
    originalId: 'en000',
    namespaceId: '0-1',
    label: '1',
    html: '<p>Bill Gates on The Tonight Show.</p>',
    plainText: 'Bill Gates on The Tonight Show.',
    paragraphs: ['Bill Gates on The Tonight Show.'],
    referencedByChapters: [0]
  };
  const fn0_2: FootnoteNode = {
    key: 'Text/Notes.xhtml#en001',
    sourceFile: 'Text/Notes.xhtml',
    originalId: 'en001',
    namespaceId: '0-2',
    label: '2',
    html: '<p>Google CEO on AI.</p>',
    plainText: 'Google CEO on AI.',
    paragraphs: ['Google CEO on AI.'],
    referencedByChapters: [0]
  };

  const introSrcWithNotes = [
    '## Why Would Anyone Choose to Live Like This?',
    '2025 began my experiment with AI.__FN_REF_0-1__ Google CEO even compared it to fire and electricity.__FN_REF_0-2__'
  ].join('\n\n');
  const introRespChineseLocalized = [
    '[MAIN_CONTENT]',
    '为什么会有人选择这样生活？',
    '',
    '2025 年初我开始这项实验（脚注 1），谷歌 CEO 甚至称它比火和电更深刻（脚注 2）。',
    '',
    '脚注 1：比尔·盖茨在《今夜秀》上的访谈记录。',
    '',
    '脚注 2：桑达尔·皮查伊关于人工智能的演讲。',
    '[/MAIN_CONTENT]'
  ].join('\n');

  const parsedLocalizedIntro = pool.parseDualChannelResponse(
    introRespChineseLocalized,
    introSrcWithNotes,
    [fn0_1, fn0_2]
  );
  assert.ok(
    parsedLocalizedIntro.translatedBody.includes('2025 年初我开始这项实验'),
    `Body starting with digit year 2025 must NEVER be eaten by footnote Level 4 fuzzy matcher, got:\n${parsedLocalizedIntro.translatedBody}`
  );
  assert.ok(
    parsedLocalizedIntro.translatedBody.includes('为什么会有人选择这样生活？'),
    'Heading above digit-starting paragraph must stay intact'
  );
  assert.ok(
    !parsedLocalizedIntro.translatedBody.includes('（脚注 1）') &&
      !parsedLocalizedIntro.translatedBody.includes('（脚注 2）') &&
      !parsedLocalizedIntro.translatedBody.includes('脚注 1：') &&
      !parsedLocalizedIntro.translatedBody.includes('脚注 2：'),
    `Localized inline citations & leaked keyword definitions must be replaced/stripped cleanly, got:\n${parsedLocalizedIntro.translatedBody}`
  );
  assert.ok(
    parsedLocalizedIntro.translatedBody.includes('__FN_REF_0-1__') &&
      parsedLocalizedIntro.translatedBody.includes('__FN_REF_0-2__'),
    'Localized（脚注 1）/（脚注 2）citations must normalize in-place to __FN_REF_0-1__/__FN_REF_0-2__'
  );
  assert.equal(
    parsedLocalizedIntro.translatedFootnotes['0-1'],
    '比尔·盖茨在《今夜秀》上的访谈记录。'
  );
  assert.equal(
    parsedLocalizedIntro.translatedFootnotes['0-2'],
    '桑达尔·皮查伊关于人工智能的演讲。'
  );

  const fn0_3: FootnoteNode = {
    key: 'notes.xhtml#fn3',
    sourceFile: 'notes.xhtml',
    originalId: 'fn3',
    namespaceId: '0-3',
    label: '3',
    html: '<p>Sam Altman Senate testimony.</p>',
    plainText: 'Sam Altman Senate testimony.',
    paragraphs: ['Sam Altman Senate testimony.'],
    referencedByChapters: [0]
  };
  const tortoiseSrc =
    'Bill Gates spoke on TV.__FN_REF_0-1__ Google CEO agreed.__FN_REF_0-2__ Sam Altman testified.__FN_REF_0-3__';
  const tortoiseResp = [
    '[MAIN_CONTENT]',
    '比尔·盖茨在《今夜秀》〔1〕大力宣传 AI，谷歌 CEO〔2〕表示赞同，萨姆·奥尔特曼〔3〕在参议院作证。',
    '',
    '〔1〕比尔·盖茨在《今夜秀》上大力宣传 AI 革命：访谈记录。〔2〕AI“比火与电更为深刻”：世界经济论坛报道。',
    '',
    '〔3〕“我相信好的将比坏的大出几个数量级”：参议院证词。',
    '[/MAIN_CONTENT]'
  ].join('\n');

  const parsedTortoise = pool.parseDualChannelResponse(tortoiseResp, tortoiseSrc, [fn0_1, fn0_2, fn0_3]);
  assert.ok(
    parsedTortoise.translatedBody.includes('__FN_REF_0-1__') &&
      parsedTortoise.translatedBody.includes('__FN_REF_0-2__') &&
      parsedTortoise.translatedBody.includes('__FN_REF_0-3__'),
    `Tortoise-shell citations 〔1〕/〔2〕/〔3〕 must normalize in-place to __FN_REF__ slots, got:\n${parsedTortoise.translatedBody}`
  );
  assert.ok(
    !/〔[123]〕/.test(parsedTortoise.translatedBody) &&
      !parsedTortoise.translatedBody.includes('访谈记录') &&
      !parsedTortoise.translatedBody.includes('参议院证词'),
    `Leaked inline & standalone 〔n〕 footnote definitions must be stripped from body, got:\n${parsedTortoise.translatedBody}`
  );
  assert.equal(parsedTortoise.translatedFootnotes['0-1'], '比尔·盖茨在《今夜秀》上大力宣传 AI 革命：访谈记录。');
  assert.equal(parsedTortoise.translatedFootnotes['0-2'], 'AI“比火与电更为深刻”：世界经济论坛报道。');
  assert.equal(parsedTortoise.translatedFootnotes['0-3'], '“我相信好的将比坏的大出几个数量级”：参议院证词。');

  console.log('✓ Slice 8 passed!');
}

async function runSlice9MultiAnchorAndHiddenTagTests() {
  console.log('--- Running Slice 9: Multi-Anchor Footnote & display:none Hidden Tag Guard ---');

  const files: Record<string, string> = {
    'OEBPS/xhtml/009_chapter_002.xhtml': `<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
<head><title>Chapter 2</title></head>
<body>
  <section epub:type="bodymatter chapter" role="doc-chapter">
    <h1 class="CN" id="ji_264">Chapter 2</h1>
    <p class="TX" id="ji_269">Mary Portas described IVF.<span class="EN_REF"><a epub:type="noteref" href="024_BM_004.xhtml#note114" id="note_114" role="doc-noteref">1</a></span></p>
    <p class="hidden-tag1" epub:type="rearnote" id="note-en195"><a href="024_BM_004.xhtml#note_en195"><sup>82</sup></a></p>
  </section>
</body>
</html>`,
    'OEBPS/xhtml/024_BM_004.xhtml': `<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
<head><title>Notes</title></head>
<body>
  <section epub:type="backmatter endnotes" id="sec-bm24" role="doc-endnotes">
    <h1 class="BMH" id="ji_1137">NOTES</h1>
    <h2 class="BM1" id="ji_1255">Chapter 2: Reproduction</h2>
    <ol class="none">
      <li class="N_TX" id="ji_1256"><a epub:type="rearnote" href="009_chapter_002.xhtml#note_114" id="note114">1</a>. The headline put “father” in quotes.</li>
    </ol>
  </section>
</body>
</html>`
  };

  const resolver = new FootnoteResolver();
  const res = resolver.resolveAll(files, [
    'OEBPS/xhtml/009_chapter_002.xhtml',
    'OEBPS/xhtml/024_BM_004.xhtml'
  ]);

  const ch2 = res.chapters['OEBPS/xhtml/009_chapter_002.xhtml'];
  assert.equal(
    Object.keys(ch2.internalizedFootnotes).length,
    1,
    'Multi-anchor <li id="ji_1256"><a id="note114">...</li> must resolve and internalize #note114'
  );
  const fnNode = Object.values(ch2.internalizedFootnotes)[0];
  assert.equal(fnNode.originalId, 'note114', 'Targeted anchor ID note114 must win over container ID ji_1256');
  assert.ok(fnNode.plainText.includes('The headline put'), 'Extracted footnote text must match');
  assert.ok(
    res.footnoteSourceFiles.has('OEBPS/xhtml/024_BM_004.xhtml'),
    'Non-standard filename 024_BM_004.xhtml must be detected as standalone footnote source file'
  );

  const cssProfiles = parseEpubCssProfiles(['.hidden-tag1 { display: none; visibility: hidden; }']);
  const engine = new DomMutationEngine();
  const extracted = engine.extractTranslatablePayload(ch2.html, ch2.internalizedFootnotes, cssProfiles);
  assert.equal(
    extracted.blocks.length,
    2,
    `Expected 2 visible blocks (h1 + p.TX) with .hidden-tag1 skipped, got ${extracted.blocks.length}`
  );
  assert.ok(!extracted.payloadText.includes('82'), 'Hidden rearnote <sup>82</sup> must not be extracted');

  console.log('✓ Slice 9 passed!');
}

async function runSlice10WireProtocolTests() {
  console.log('--- Running Slice 10: Footnote Wire Protocol Encapsulation Verification ---');

  const existingNotes: Record<string, string> = {
    '1-1': 'Existing note 1-1',
    '1-2': 'Existing note 1-2'
  };
  const rawInlinePayload = [
    '【MAIN_CONTENT】',
    '正文第一句__FN_REF_1-1____FN_REF_1-2__，还有__FN_REF_1-3__。',
    '【/MAIN_CONTENT】',
    '【FOOTNOTES_TO_TRANSLATE】',
    '【FN_DEF：fn-1-1】',
    '覆盖后的全角脚注1-1',
    '【/FN_DEF】',
    '[FN_DEF:1-3]',
    '未闭合直接接下一条的脚注1-3',
    '[FN_DEF:1-4]',
    '第四条脚注1-4',
    '[/FN_DEF]',
    '【/FOOTNOTES_TO_TRANSLATE】',
    '[FOOTNOTES_REFERENCE_ONLY]',
    '[FN_REF_CTX:1-0]',
    'Original: Ref',
    'Translated: 参考',
    '[/FN_REF_CTX]',
    '[/FOOTNOTES_REFERENCE_ONLY]',
    '【^1-2】：不应覆盖已有译文',
    '[^fn-1-5]: Markdown 补充脚注1-5',
    '',
    '(1-6) 泄漏到正文的脚注1-6'
  ].join('\n');

  const extracted = extractAndStripInlineFootnoteProtocol(rawInlinePayload, {
    existingFootnotes: existingNotes,
    knownFootnoteIds: ['1-1', '1-2', '1-3', '1-4', '1-5', '1-6']
  });
  assert.equal(existingNotes['1-1'], 'Existing note 1-1', 'Must not mutate caller existingFootnotes');
  assert.equal(extracted.footnotes['1-1'], '覆盖后的全角脚注1-1', 'Explicit FN_DEF must override existingFootnotes');
  assert.equal(extracted.footnotes['1-2'], 'Existing note 1-2', 'Markdown def must not override existingFootnotes');
  assert.equal(extracted.footnotes['1-3'], '未闭合直接接下一条的脚注1-3', 'Unclosed FN_DEF before next FN_DEF must be extracted');
  assert.equal(extracted.footnotes['1-4'], '第四条脚注1-4');
  assert.equal(extracted.footnotes['1-5'], 'Markdown 补充脚注1-5');
  assert.equal(extracted.footnotes['1-6'], '泄漏到正文的脚注1-6');
  assert.ok(extracted.cleanedText.includes('正文第一句__FN_REF_1-1____FN_REF_1-2__'));
  assert.ok(
    !extracted.cleanedText.includes('FN_DEF') &&
      !extracted.cleanedText.includes('MAIN_CONTENT') &&
      !extracted.cleanedText.includes('FOOTNOTES_TO_TRANSLATE') &&
      !extracted.cleanedText.includes('FOOTNOTES_REFERENCE_ONLY') &&
      !extracted.cleanedText.includes('(1-6)'),
    `Cleaned text must strip all wire envelopes and leaked defs, got:\n${extracted.cleanedText}`
  );

  const keepMdDefs = extractAndStripInlineFootnoteProtocol('Body\n[^1]: keep me', {
    stripMarkdownDefinitions: false
  });
  assert.ok(keepMdDefs.cleanedText.includes('[^1]: keep me'));

  const envelopeStripped = stripFootnoteWireEnvelopes(
    '[MAIN_CONTENT]\nHello __FN_REF_2-1__\n[/MAIN_CONTENT]\n[FOOTNOTES_REFERENCE_ONLY]\n[FN_REF_CTX:2-1]\nRef\n[/FN_REF_CTX]\n[/FOOTNOTES_REFERENCE_ONLY]\n[FN_DEF:2-2]\nDrop\n[/FN_DEF]'
  );
  assert.equal(envelopeStripped.trim(), 'Hello __FN_REF_2-1__');

  const rawXmlForSalvage = [
    '<translation_draft>',
    '[FN_DEF:9-1]',
    'Draft note 9-1',
    '[/FN_DEF]',
    '[FN_DEF:9-2]',
    'Draft note 9-2 already in final',
    '</translation_draft>',
    '<translation>',
    'Final body __FN_REF_9-1____FN_REF_9-2____FN_REF_9-3__',
    '[FN_DEF:9-2]',
    'Final note 9-2',
    '[/FN_DEF]',
    '</translation>',
    '[^9-3]: Trailing markdown note 9-3'
  ].join('\n');
  const finalInsideTag = 'Final body __FN_REF_9-1____FN_REF_9-2____FN_REF_9-3__\n[FN_DEF:9-2]\nFinal note 9-2\n[/FN_DEF]';
  const salvaged = salvageFootnoteDefinitionsIntoTranslation(rawXmlForSalvage, finalInsideTag);
  assert.ok(salvaged.includes('[FN_DEF:9-1]\nDraft note 9-1\n[/FN_DEF]'));
  assert.ok(salvaged.includes('[^9-3]: Trailing markdown note 9-3'));
  assert.equal(
    (salvaged.match(/\[FN_DEF:9-2\]/g) || []).length,
    1,
    'Already-present FN_DEF must not be duplicated during salvage'
  );
  assert.equal(
    salvageFootnoteDefinitionsIntoTranslation('<translation>No notes here</translation>', 'No notes here'),
    'No notes here'
  );

  assert.equal(
    encodeFootnoteSlotsForMarkdown('A__FN_REF_8-1____FN_REF_8-2__B'),
    'A{{TRANSLITFNSLOT:8-1}}{{TRANSLITFNSLOT:8-2}}B'
  );
  assert.equal(
    stripFootnoteSlotTokens('A__FN_REF_8-1____FN_REF_8-2__ {{TRANSLITFNSLOT:8-3}}B'),
    'A B'
  );
  assert.equal(
    stripFootnoteSlotTokens('A__FN_REF_8-1__B{{TRANSLITFNSLOT:8-2}}C', ' '),
    'A B C'
  );

  const mixedSlots = 'Start __FN_REF_1-1____FN_REF_1-2__ mid {{TRANSLITFNSLOT:fn-1-3}} end [^fn-1-4] repeat __FN_REF_1-1__.';
  assert.equal(hasFootnoteSlotTokens(mixedSlots), true);
  assert.equal(hasFootnoteSlotTokens('Plain prose without slots'), false);
  assert.equal(
    hasFootnoteSlotTokens('Only [^1]', { includeOpaqueSlots: false, includeMarkdownSafeSlots: false, includeMarkdownRefs: true }),
    true
  );
  assert.equal(
    hasFootnoteSlotTokens('Only [^1]', { includeOpaqueSlots: true, includeMarkdownSafeSlots: true, includeMarkdownRefs: false }),
    false
  );
  assert.deepEqual(extractAllFootnoteSlotIds(mixedSlots), ['1-1', '1-2', '1-3', '1-4']);
  const replaced = replaceFootnoteSlotTokens(mixedSlots, (id) => `<${id}>`);
  assert.equal(replaced, 'Start <1-1><1-2> mid <1-3> end <1-4> repeat <1-1>.');

  const slotTokenRe = new RegExp(`(${getFootnoteSlotTokenPattern()})`, 'g');
  const slotMatches = 'word__FN_REF_1-1__hello__FN_REF_1-2__ {{TRANSLITFNSLOT:2-1}} [^fn-3]'.match(slotTokenRe);
  assert.deepEqual(slotMatches, ['__FN_REF_1-1__', '__FN_REF_1-2__', '{{TRANSLITFNSLOT:2-1}}', '[^fn-3]']);

  const protectedRe = new RegExp(`(${getFootnoteProtectedSegmentPattern()})`, 'g');
  const protectedMatches =
    'A__FN_REF_1-1__B{{TRANSLITFNSLOT:1-2}}C[^note]D【FN_DEF：1-3】body【/FN_DEF】E'.match(protectedRe);
  assert.deepEqual(protectedMatches, [
    '__FN_REF_1-1__',
    '{{TRANSLITFNSLOT:1-2}}',
    '[^note]',
    '【FN_DEF：1-3】body【/FN_DEF】'
  ]);

  assert.equal(
    buildCompactFootnotePromptClause(false),
    'preserve any __FN_REF_{id}__ / [FN_DEF:{id}] tags.'
  );
  assert.equal(
    buildCompactFootnotePromptClause(true),
    'preserve any __FN_REF_{id}__ / [FN_DEF:{id}] tags. Do NOT repeat [FOOTNOTES_REFERENCE_ONLY] entries.'
  );

  console.log('✓ Slice 10 (Footnote Wire Protocol Encapsulation) passed!');
}

async function runSlice11InlineCitationAndGuardTests() {
  console.log('--- Running Slice 11: Inline Citation IDs, Heading Anchors, Drain Guards & Hashless Single-Note Files ---');

  const resolver = new FootnoteResolver();

  const appendixRes = resolver.resolveAll(
    {
      'Text/appendix_a.xhtml': `<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
<head><title>Appendix A</title></head>
<body>
  <h2 class="chapterNumber"><a id="bm02">Appendix A</a><span class="footnoteRef"><a href="footnote_a.xhtml#footnote_a"><sup>*</sup></a></span></h2>
  <p class="para">People judge by similarity.<span class="xrefInternal" id="en_01"><a href="dm02.xhtml#en01"><sup>1</sup></a></span> This leads to bias.</p>
  <p class="para">Odds ratio should be (.7/.3)<sup>2</sup> in theory.<span class="xrefInternal" id="en_02"><a href="dm02.xhtml#en02"><sup>2</sup></a></span></p>
</body>
</html>`,
      'Text/dm02.xhtml': `<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
<head><title>Notes</title></head>
<body>
  <div class="endnotes">
    <h2 class="chapterTitle1"><a href="con01.xhtml" id="dm02"><span class="bold">Notes</span></a></h2>
    <p class="endnote"><span class="endnoteNumber" id="en01"><a href="appendix_a.xhtml#en_01">1.</a></span> <span class="endnotePara">Kahneman and Tversky, 1973.</span></p>
    <p class="endnote"><span class="endnoteNumber" id="en02"><a href="appendix_a.xhtml#en_02">2.</a></span> <span class="endnotePara">Ibid.</span></p>
  </div>
</body>
</html>`,
      'Text/footnote_a.xhtml': `<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
<head><title>Footnote</title></head>
<body>
  <p class="footnote" id="footnote_a"><span class="footnotePara"><a href="appendix_a.xhtml"><sup>*</sup></a>Originally published in 1974.</span></p>
</body>
</html>`
    },
    ['Text/appendix_a.xhtml', 'Text/dm02.xhtml', 'Text/footnote_a.xhtml']
  );

  assert.equal(
    appendixRes.topology.has('Text/appendix_a.xhtml#en_01'),
    false,
    'In-body inline citation span#en_01 must not enter topology as a footnote definition'
  );
  assert.equal(
    appendixRes.topology.has('Text/appendix_a.xhtml#en_02'),
    false,
    'In-body inline citation span#en_02 must not enter topology as a footnote definition'
  );
  assert.equal(
    appendixRes.topology.has('Text/dm02.xhtml#dm02'),
    false,
    'Heading anchor a#dm02 inside h2 must not enter topology as a footnote definition'
  );

  const appendixCh = appendixRes.chapters['Text/appendix_a.xhtml'];
  assert.equal(
    Object.keys(appendixCh.internalizedFootnotes).length,
    3,
    'Appendix A should internalize 1 title footnote plus 2 body endnotes'
  );
  assert.equal(
    (appendixCh.html.match(/epub:type="noteref"/g) || []).length,
    3,
    'Appendix A HTML should contain 3 epub:type="noteref" anchors'
  );
  assert.ok(
    !appendixCh.html.includes('dm02.xhtml#en01') && !appendixCh.html.includes('dm02.xhtml#en02'),
    'Appendix A HTML should rewrite all dm02.xhtml endnote links'
  );
  assert.ok(
    appendixCh.html.includes('(.7/.3)<sup>2</sup>'),
    'Mathematical superscript (.7/.3)<sup>2</sup> must be preserved intact'
  );
  assert.equal(
    appendixRes.footnoteSourceFiles.has('Text/dm02.xhtml'),
    true,
    'Text/dm02.xhtml should be marked as a standalone footnote source file'
  );
  assert.equal(
    appendixRes.footnoteSourceFiles.has('Text/footnote_a.xhtml'),
    true,
    'Text/footnote_a.xhtml should be marked as a standalone footnote source file'
  );

  const partialGuardRes = resolver.resolveAll(
    {
      'Text/ch1.xhtml': `<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml"><body>
  <p>Only one note cited here.<a href="partial_notes.xhtml#en01"><sup>1</sup></a></p>
</body></html>`,
      'Text/partial_notes.xhtml': `<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml"><body>
  <h1>Notes</h1>
  <p id="en01"><a href="ch1.xhtml">1.</a> Cited note.</p>
  <p id="en02">2. Uncited note two.</p>
  <p id="en03">3. Uncited note three.</p>
  <p id="en04">4. Uncited note four.</p>
</body></html>`
    },
    ['Text/ch1.xhtml', 'Text/partial_notes.xhtml']
  );
  assert.equal(
    partialGuardRes.footnoteSourceFiles.has('Text/partial_notes.xhtml'),
    false,
    'Notes file with < 50% internalized notes must not be drained to ZeroOffsetPlaceholder'
  );
  assert.equal(
    partialGuardRes.zeroOffsetPlaceholders['Text/partial_notes.xhtml'],
    undefined,
    'Partial notes file must not produce a ZeroOffsetPlaceholder'
  );

  const zeroInternalizedRes = resolver.resolveAll(
    {
      'Text/ch1.xhtml': `<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml"><body><p>Body without citations.</p></body></html>`,
      'Text/non_spine.xhtml': `<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml"><body>
  <p>Cited only outside spine<a href="uninternalized_notes.xhtml#en01">1</a> and <a href="uninternalized_notes.xhtml#en02">2</a>.</p>
</body></html>`,
      'Text/uninternalized_notes.xhtml': `<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml"><body>
  <h1>Notes</h1>
  <p id="en01"><a href="non_spine.xhtml">1.</a> First note.</p>
  <p id="en02"><a href="non_spine.xhtml">2.</a> Second note.</p>
</body></html>`
    },
    ['Text/ch1.xhtml', 'Text/uninternalized_notes.xhtml']
  );
  assert.equal(
    zeroInternalizedRes.footnoteSourceFiles.has('Text/uninternalized_notes.xhtml'),
    false,
    'Notes file with 0 internalized notes across spine chapters must never be drained'
  );

  const hashlessRes = resolver.resolveAll(
    {
      'Text/ch5.xhtml': `<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml"><body>
  <p>The answer is at the bottom.<span class="footnoteRef"><a href="footnote1.xhtml" id="footnote1"><sup>*</sup></a></span></p>
  <p>See also <a href="ch6.xhtml">Chapter 6</a> and <a href="notes_multi.xhtml">Notes</a>.</p>
</body></html>`,
      'Text/footnote1.xhtml': `<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml"><body>
  <p class="footnote" id="footnote1"><span class="footnotePara"><a href="ch5.xhtml#footnote1"><sup>*</sup></a>5, 47.</span></p>
</body></html>`,
      'Text/notes_multi.xhtml': `<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml"><body>
  <p id="fn1">Note 1</p>
  <p id="fn2">Note 2</p>
</body></html>`,
      'Text/ch6.xhtml': `<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml"><body>
  <p id="fn1">Normal chapter paragraph</p>
</body></html>`
    },
    ['Text/ch5.xhtml', 'Text/ch6.xhtml', 'Text/notes_multi.xhtml', 'Text/footnote1.xhtml']
  );

  assert.equal(
    hashlessRes.topology.has('Text/ch5.xhtml#footnote1'),
    false,
    'Inline footnoteRef anchor a#footnote1 inside chapter must not enter topology'
  );
  const ch5Footnotes = Object.values(hashlessRes.chapters['Text/ch5.xhtml'].internalizedFootnotes);
  assert.equal(
    ch5Footnotes.length,
    1,
    'Hashless link to dedicated single-note file Text/footnote1.xhtml must be internalized'
  );
  assert.equal(ch5Footnotes[0].plainText, '5, 47.');
  assert.equal(ch5Footnotes[0].sourceFile, 'Text/footnote1.xhtml');
  assert.ok(
    hashlessRes.chapters['Text/ch5.xhtml'].html.includes('<a href="ch6.xhtml">Chapter 6</a>') &&
      hashlessRes.chapters['Text/ch5.xhtml'].html.includes('<a href="notes_multi.xhtml">Notes</a>'),
    'Ordinary hashless links to chapters or multi-note files must remain untouched'
  );
  assert.equal(
    hashlessRes.footnoteSourceFiles.has('Text/footnote1.xhtml'),
    true,
    'Single-note file Text/footnote1.xhtml must be marked as footnote source'
  );
  assert.equal(hashlessRes.footnoteSourceFiles.has('Text/notes_multi.xhtml'), false);
  assert.equal(hashlessRes.footnoteSourceFiles.has('Text/ch6.xhtml'), false);

  console.log('✓ Slice 11 passed!');
}

async function runSlice12InlineEndnoteE2ETests() {
  console.log('--- Running Slice 12: Seam 2 E2E Inline Endnotes & Hashless Single-Note Packaging ---');

  const inputZip = new JSZip();
  inputZip.file('mimetype', 'application/epub+zip', { compression: 'STORE' });
  inputZip.file(
    'META-INF/container.xml',
    `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>`
  );
  inputZip.file(
    'OEBPS/content.opf',
    `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" unique-identifier="BookId" version="3.0">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:title>Thinking Sample</dc:title>
    <dc:language>en</dc:language>
    <dc:identifier id="BookId">urn:uuid:11111111-2222-3333-4444-555555555555</dc:identifier>
  </metadata>
  <manifest>
    <item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>
    <item id="css" href="styles.css" media-type="text/css"/>
    <item id="ch05" href="ch05.xhtml" media-type="application/xhtml+xml"/>
    <item id="bm02" href="bm02.xhtml" media-type="application/xhtml+xml"/>
    <item id="dm02" href="dm02.xhtml" media-type="application/xhtml+xml"/>
    <item id="footnote1" href="footnote1.xhtml" media-type="application/xhtml+xml"/>
    <item id="footnote7" href="footnote7.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine toc="ncx">
    <itemref idref="ch05"/>
    <itemref idref="bm02"/>
    <itemref idref="dm02"/>
    <itemref idref="footnote1"/>
    <itemref idref="footnote7"/>
  </spine>
</package>`
  );
  inputZip.file(
    'OEBPS/toc.ncx',
    `<?xml version="1.0" encoding="UTF-8"?>
<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1">
  <navMap>
    <navPoint id="n1" playOrder="1"><navLabel><text>Chapter 5</text></navLabel><content src="ch05.xhtml"/></navPoint>
    <navPoint id="n2" playOrder="2"><navLabel><text>Appendix A</text></navLabel><content src="bm02.xhtml"/></navPoint>
    <navPoint id="n3" playOrder="3"><navLabel><text>Notes</text></navLabel><content src="dm02.xhtml"/></navPoint>
  </navMap>
</ncx>`
  );
  inputZip.file('OEBPS/styles.css', 'body { font-family: serif; }');
  inputZip.file(
    'OEBPS/ch05.xhtml',
    `<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
<head><title>Chapter 5</title></head>
<body>
  <h2>Chapter 5</h2>
  <p class="para">The answer is at the bottom.<span class="footnoteRef"><a href="footnote1.xhtml" id="footnote1"><sup>*</sup></a></span> Students stayed attentive.</p>
</body>
</html>`
  );
  inputZip.file(
    'OEBPS/bm02.xhtml',
    `<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
<head><title>Appendix A</title></head>
<body>
  <h2 class="chapterNumber"><a id="bm02">Appendix A</a><span class="footnoteRef"><a href="footnote7.xhtml#footnote7"><sup>*</sup></a></span></h2>
  <p class="para">People judge by similarity.<span class="xrefInternal" id="en_01"><a href="dm02.xhtml#en01"><sup>1</sup></a></span> This leads to bias.</p>
  <p class="para">Odds ratio should be (.7/.3)<sup>2</sup> in theory.<span class="xrefInternal" id="en_02"><a href="dm02.xhtml#en02"><sup>2</sup></a></span></p>
</body>
</html>`
  );
  inputZip.file(
    'OEBPS/dm02.xhtml',
    `<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
<head><title>Notes</title></head>
<body>
  <div class="endnotes">
    <h2 class="chapterTitle1"><a id="dm02"><span class="bold">Notes</span></a></h2>
    <p class="endnote"><span class="endnoteNumber" id="en01"><a href="bm02.xhtml#en_01">1.</a></span> <span class="endnotePara">D. Kahneman and A. Tversky, 1973.</span></p>
    <p class="endnote"><span class="endnoteNumber" id="en02"><a href="bm02.xhtml#en_02">2.</a></span> <span class="endnotePara">Ibid.</span></p>
  </div>
</body>
</html>`
  );
  inputZip.file(
    'OEBPS/footnote1.xhtml',
    `<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
<head><title>Footnote 1</title></head>
<body>
  <p class="footnote" id="footnote1"><span class="footnotePara"><a href="ch05.xhtml#footnote1"><sup>*</sup></a>5, 47.</span></p>
</body>
</html>`
  );
  inputZip.file(
    'OEBPS/footnote7.xhtml',
    `<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
<head><title>Footnote 7</title></head>
<body>
  <p class="footnote" id="footnote7"><span class="footnotePara"><a href="bm02.xhtml"><sup>*</sup></a>Originally published in Science, 1974.</span></p>
</body>
</html>`
  );

  const epubArrayBuffer = await inputZip.generateAsync({ type: 'arraybuffer' });
  const epubService = new EpubService();
  const parsed = await epubService.parseEpub(epubArrayBuffer as any);

  const ch05 = parsed.chapters.find((c) => c.fileName === 'ch05.xhtml')!;
  const bm02 = parsed.chapters.find((c) => c.fileName === 'bm02.xhtml')!;
  const dm02 = parsed.chapters.find((c) => c.fileName === 'dm02.xhtml')!;
  const fn1 = parsed.chapters.find((c) => c.fileName === 'footnote1.xhtml')!;
  const fn7 = parsed.chapters.find((c) => c.fileName === 'footnote7.xhtml')!;

  assert.equal(Object.keys(ch05.internalizedFootnotes || {}).length, 1);
  assert.equal(Object.keys(bm02.internalizedFootnotes || {}).length, 3);
  assert.equal(dm02.isFootnoteSource, true);
  assert.equal(fn1.isFootnoteSource, true);
  assert.equal(fn7.isFootnoteSource, true);

  const engine = new DomMutationEngine();
  const bm02Payload = engine.extractTranslatablePayload(bm02.content, bm02.internalizedFootnotes || {});
  const bm02Slots = bm02Payload.payloadText.match(/__FN_REF_[^_]+__/g) || [];
  assert.equal(bm02Slots.length, 3, 'bm02 extractTranslatablePayload must emit 3 __FN_REF__ slots');
  assert.ok(
    bm02Payload.payloadText.includes('<sup>2</sup>'),
    'bm02 extractTranslatablePayload must preserve math superscript <sup>2</sup>'
  );

  const ch05Payload = engine.extractTranslatablePayload(ch05.content, ch05.internalizedFootnotes || {});
  const ch05Slots = ch05Payload.payloadText.match(/__FN_REF_[^_]+__/g) || [];
  assert.equal(ch05Slots.length, 1, 'ch05 extractTranslatablePayload must emit 1 __FN_REF__ slot');

  const pool = new FootnotePool();
  const mockTranslate = async (payload: string): Promise<string> => {
    return payload
      .replace(/Chapter 5/g, '第 5 章')
      .replace(/The answer is at the bottom\./g, '答案就在页脚处。')
      .replace(/Students stayed attentive\./g, '学生们依然很专注。')
      .replace(/Appendix A/g, '附录 A')
      .replace(/People judge by similarity\./g, '人们依据相似性作出判断。')
      .replace(/This leads to bias\./g, '这会导致偏差。')
      .replace(/Odds ratio should be \(.7\/.3\)/g, '优势比应为 (.7/.3)')
      .replace(/in theory\./g, '在理论上。')
      .replace(/5, 47\./g, '5，47。')
      .replace(/Originally published in Science, 1974\./g, '原载于《科学》，1974 年。')
      .replace(/D\. Kahneman and A\. Tversky, 1973\./g, '卡尼曼与特沃斯基，1973。')
      .replace(/Ibid\./g, '同上。');
  };

  for (const ch of [ch05, bm02]) {
    const res = await pool.translateChapterWithPool(
      ch.content,
      ch.internalizedFootnotes || {},
      mockTranslate
    );
    ch.translatedMarkdown = res.slottedTranslatedMarkdown;
    ch.proofreadMarkdown = res.slottedTranslatedMarkdown;
    ch.translatedFootnotes = res.translatedFootnotes;
  }

  const reloadedZip = await new JSZip().loadAsync(epubArrayBuffer);
  const outputBlob = await epubService.generateEpub(
    parsed.chapters,
    reloadedZip,
    parsed.opfPath,
    parsed.opfDir,
    parsed.cssFiles,
    'Thinking Sample',
    'Chinese (Simplified)'
  );
  const outZip = await new JSZip().loadAsync(await outputBlob.arrayBuffer());

  const outBm02 = await outZip.file('OEBPS/bm02.xhtml')!.async('string');
  const outBm02Doc = parseHtmlDocument(outBm02);
  const bm02Noterefs = Array.from(outBm02Doc.querySelectorAll('a.noteref')).filter(
    (a) => a.getAttribute('epub:type') === 'noteref'
  );
  const bm02Asides = outBm02Doc.querySelectorAll('aside.footnote-popup');
  assert.equal(bm02Noterefs.length, 3, 'Exported bm02 must have 3 epub:type="noteref" anchors');
  assert.equal(bm02Asides.length, 3, 'Exported bm02 must have 3 aside.footnote-popup elements');
  assert.ok(outBm02.includes('原载于《科学》，1974 年。'));
  assert.ok(outBm02.includes('卡尼曼与特沃斯基，1973。'));
  assert.ok(outBm02.includes('同上。'));

  const outCh05 = await outZip.file('OEBPS/ch05.xhtml')!.async('string');
  const outCh05Doc = parseHtmlDocument(outCh05);
  const ch05Noterefs = Array.from(outCh05Doc.querySelectorAll('a.noteref')).filter(
    (a) => a.getAttribute('epub:type') === 'noteref'
  );
  assert.equal(ch05Noterefs.length, 1);
  assert.equal(outCh05Doc.querySelectorAll('aside.footnote-popup').length, 1);
  assert.ok(outCh05.includes('5，47。'));
  assert.ok(!outCh05.includes('id="footnote1"'), 'Exported ch05 must not leave stray id="footnote1"');

  for (const sourcePath of ['OEBPS/dm02.xhtml', 'OEBPS/footnote1.xhtml', 'OEBPS/footnote7.xhtml']) {
    const outSource = await outZip.file(sourcePath)!.async('string');
    assert.ok(
      outSource.includes('data-zero-offset="true"'),
      `${sourcePath} must be written as a 0-Offset placeholder`
    );
  }

  console.log('✓ Slice 12 (Seam 2 E2E Inline Endnotes & Hashless Single-Note Packaging) passed!');
}

async function main() {
  await runSlice1Tests();
  await runSlice2Tests();
  await runSlice3And4Tests();
  await runSlice5EndToEndTests();
  await runSlice6RealWorldEpub3RegressionTests();
  await runSlice7Tests();
  await runSlice8LeakStripAndEncodingTests();
  await runSlice9MultiAnchorAndHiddenTagTests();
  await runSlice10WireProtocolTests();
  await runSlice11InlineCitationAndGuardTests();
  await runSlice12InlineEndnoteE2ETests();
  console.log('\n[PASS] ALL_PIPELINE_VERIFICATIONS_SUCCESSFUL');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

