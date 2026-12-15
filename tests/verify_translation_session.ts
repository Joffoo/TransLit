import assert from 'node:assert/strict';
import JSZip from 'jszip';
import {
  BookTranslationSession,
  SOURCE_LANG_ZH_MAP,
  buildEffectiveSystemInstruction,
  buildPosteriorChunksForChapter,
  buildPrecomputedBookChunks,
  detectChapterFallbacks,
  resolvePendingTermKeyRename,
  resolveTranslationChunkLength,
  resolveTranslationChunkSize,
  slicePosteriorChunksFromPrecomputed,
  SessionEvent
} from '../services/bookTranslationSession';
import { InMemorySessionStore } from '../services/persistenceService';
import { ChatCompletionRequest, ChatCompletionResult, OpenAiTransportPort } from '../services/openAiTransport';
import { splitTextIntoChunks } from '../services/geminiService';
import { AppConfig, AppStatus, Chapter, FootnoteNode } from '../types';

function makeConfig(overrides?: Partial<AppConfig>): AppConfig {
  return {
    apiKey: 'test-key',
    baseUrl: 'https://mock.example.com/v1',
    modelName: 'gpt-4o-mini',
    reasoningEffort: 'default',
    sourceLanguage: 'English',
    additionalContext: '',
    enableProofreading: false,
    useRecommendedPrompts: false,
    smartSkip: true,
    enableGlossary: true,
    ...overrides
  };
}

function makeChapter(overrides: Partial<Chapter> & { id: string; index: number }): Chapter {
  return {
    fileName: `OEBPS/ch${overrides.index}.xhtml`,
    title: `Chapter ${overrides.index}`,
    content: `<p>${overrides.markdown || ''}</p>`,
    markdown: '',
    slottedMarkdown: '',
    ...overrides
  };
}

function createScriptedTransport(
  handler: (request: ChatCompletionRequest, callIndex: number) => Promise<ChatCompletionResult> | ChatCompletionResult
): { transport: OpenAiTransportPort; requests: ChatCompletionRequest[] } {
  const requests: ChatCompletionRequest[] = [];
  const transport: OpenAiTransportPort = {
    async completeChat(request: ChatCompletionRequest): Promise<ChatCompletionResult> {
      const idx = requests.length;
      requests.push(request);
      if (request.signal?.aborted) {
        const err = new Error('Aborted');
        err.name = 'AbortError';
        throw err;
      }
      return await handler(request, idx);
    },
    async listModels(): Promise<string[]> {
      return ['gpt-4o-mini'];
    }
  };
  return { transport, requests };
}

async function testInMemorySessionStore(): Promise<void> {
  console.log('--- 1. Testing InMemorySessionStore seam ---');
  const store = new InMemorySessionStore();
  await store.init();

  const ch1 = makeChapter({ id: 'c1', index: 0, markdown: 'Hello world from chapter one.' });
  const ch2 = makeChapter({ id: 'c2', index: 1, markdown: 'Hello world from chapter two.' });
  await store.saveChapters([ch1, ch2]);
  assert.equal((await store.loadChapters()).length, 2);

  await store.updateChapter({ ...ch1, translatedMarkdown: '第一章译文。' });
  const reloaded = await store.loadChapters();
  assert.equal(reloaded.find((c) => c.id === 'c1')?.translatedMarkdown, '第一章译文。');

  const added1 = await store.saveGlossaryTerms([
    { key: 'Wintermute', value: '冬寂', tier: 'core' },
    { key: 'Sprawl', value: '蔓延城', tier: 'chunk' }
  ]);
  assert.equal(added1, 2);
  const added2 = await store.saveGlossaryTerms([
    { key: 'wintermute', value: '重复', tier: 'core' },
    { key: 'Matrix', value: '矩阵', tier: 'core' }
  ]);
  assert.equal(added2, 1);

  const meta = await store.loadGlossaryEntriesWithMeta();
  assert.equal(meta.isLegacyUnordered, false);
  assert.deepEqual(
    meta.entries.map((e) => `${e.key}:${e.tier}`),
    ['Wintermute:core', 'Matrix:core', 'Sprawl:chunk']
  );

  await store.saveLog({ timestamp: 200, message: 'second', type: 'info' });
  await store.saveLog({ timestamp: 100, message: 'first', type: 'info' });
  const logs = await store.loadLogs();
  assert.deepEqual(
    logs.map((l) => l.message),
    ['first', 'second']
  );

  const rawBuf = new Uint8Array([1, 2, 3, 4]).buffer;
  await store.saveOriginalZip(rawBuf);
  assert.equal((await store.loadOriginalZip())?.byteLength, 4);

  await store.clearSession();
  assert.equal((await store.loadChapters()).length, 0);
  assert.equal((await store.loadGlossaryEntries()).length, 0);
  assert.equal(await store.loadOriginalZip(), null);
  console.log('  [PASS] InMemorySessionStore seam');
}

async function testSystemInstructionAndPrecomputedChunking(): Promise<void> {
  console.log('--- 2. Testing system instruction assembly & precomputed posterior chunking ---');

  assert.equal(SOURCE_LANG_ZH_MAP.Japanese, '日语');
  assert.equal(SOURCE_LANG_ZH_MAP.Greek, '希腊语');
  assert.equal(SOURCE_LANG_ZH_MAP.Chinese, '中文');

  const basePrompt = buildEffectiveSystemInstruction(makeConfig({ sourceLanguage: 'Japanese' }));
  assert.ok(basePrompt.includes('日语'));
  assert.ok(!basePrompt.includes('书籍元信息与特定翻译要求'));

  const withContext = buildEffectiveSystemInstruction(
    makeConfig({
      sourceLanguage: 'Greek',
      useRecommendedPrompts: true,
      additionalContext: 'Keep philosophical tone.'
    })
  );
  assert.ok(withContext.includes('希腊语'));
  assert.ok(withContext.includes('【书籍元信息与特定翻译要求】\nKeep philosophical tone.'));

  const twoStep = buildEffectiveSystemInstruction(
    makeConfig({ sourceLanguage: 'French', enableProofreading: true })
  );
  assert.ok(twoStep.includes('法语'));
  assert.equal(resolveTranslationChunkSize(true), 1800);
  assert.equal(resolveTranslationChunkSize(false), undefined);
  assert.equal(resolveTranslationChunkLength(true), 1800);
  assert.equal(resolveTranslationChunkLength(false), 3000);

  const sharedFn: FootnoteNode = {
    key: 'notes.xhtml#n1',
    sourceFile: 'notes.xhtml',
    originalId: 'n1',
    namespaceId: '1-1',
    label: '1',
    html: '<p>Shared note mentions Cyberdeck.</p>',
    plainText: 'Shared note mentions Cyberdeck.',
    paragraphs: ['Shared note mentions Cyberdeck.'],
    referencedByChapters: [1, 2]
  };
  const ch0 = makeChapter({
    id: 'ch0',
    index: 0,
    markdown: 'Chapter zero body paragraph with enough text.',
    slottedMarkdown: 'Chapter zero body paragraph with enough text.'
  });
  const chSkip = makeChapter({
    id: 'chSkip',
    index: 1,
    isSkippable: true,
    markdown: 'Copyright 2026 Publisher.',
    slottedMarkdown: 'Copyright 2026 Publisher.'
  });
  const ch1 = makeChapter({
    id: 'ch1',
    index: 2,
    markdown: 'Chapter one references __FN_REF_1-1__ here.',
    slottedMarkdown: 'Chapter one references __FN_REF_1-1__ here.',
    internalizedFootnotes: { '1-1': sharedFn }
  });
  const ch2 = makeChapter({
    id: 'ch2',
    index: 3,
    markdown: 'Chapter two also references __FN_REF_1-1__ here.',
    slottedMarkdown: 'Chapter two also references __FN_REF_1-1__ here.',
    internalizedFootnotes: { '1-1': sharedFn }
  });
  const chapters = [ch0, chSkip, ch1, ch2];

  const precomputed = buildPrecomputedBookChunks(chapters, { enableProofreading: false });
  const sliced = slicePosteriorChunksFromPrecomputed(precomputed, chapters, 0, true);
  const direct = buildPosteriorChunksForChapter(chapters, 0, true, (t) =>
    splitTextIntoChunks(t, 3000)
  );
  assert.deepEqual(sliced, direct);
  assert.equal(sliced.length, 2);
  assert.ok(sliced[0].text.includes('Shared note mentions Cyberdeck.'));
  assert.ok(!sliced[1].text.includes('Shared note mentions Cyberdeck.'));
  console.log('  [PASS] System instruction & precomputed posterior chunking');
}

async function testChapterTranslationAndFootnotePoolReuse(): Promise<void> {
  console.log('--- 3. Testing chapter translation & FootnotePool cross-chapter reuse ---');

  const sharedNoteCh1: FootnoteNode = {
    key: 'Notes.xhtml#fn1',
    sourceFile: 'Notes.xhtml',
    originalId: 'fn1',
    namespaceId: '0-1',
    label: '1',
    html: '<p>See Gibson 1984.</p>',
    plainText: 'See Gibson 1984.',
    paragraphs: ['See Gibson 1984.'],
    referencedByChapters: [0, 1]
  };
  const sharedNoteCh2: FootnoteNode = {
    ...sharedNoteCh1,
    namespaceId: '1-1'
  };

  const ch1 = makeChapter({
    id: 'ch1',
    index: 0,
    title: 'Chapter 1',
    markdown: 'Case walked into the Sprawl __FN_REF_0-1__ under neon rain.',
    slottedMarkdown: 'Case walked into the Sprawl __FN_REF_0-1__ under neon rain.',
    internalizedFootnotes: { '0-1': sharedNoteCh1 }
  });
  const chRef = makeChapter({
    id: 'chRef',
    index: 1,
    title: 'Bibliography',
    isReference: true,
    markdown: 'Gibson, William. Neuromancer. 1984.',
    slottedMarkdown: 'Gibson, William. Neuromancer. 1984.',
    translatedMarkdown: 'Stale reference translation that should be cleared.'
  });
  const ch2 = makeChapter({
    id: 'ch2',
    index: 2,
    title: 'Chapter 2',
    markdown: 'Molly returned to the Sprawl __FN_REF_1-1__ before dawn.',
    slottedMarkdown: 'Molly returned to the Sprawl __FN_REF_1-1__ before dawn.',
    internalizedFootnotes: { '1-1': sharedNoteCh2 }
  });

  const { transport, requests } = createScriptedTransport((req, idx) => {
    const userMsg = req.messages.find((m) => m.role === 'user')?.content || '';
    if (idx === 0) {
      assert.ok(userMsg.includes('[FOOTNOTES_TO_TRANSLATE]'));
      assert.ok(userMsg.includes('[FN_DEF:0-1]'));
      return {
        content: `<translation>\n[B1] 凯斯冒着霓虹雨走进了蔓延城 __FN_REF_0-1__。\n\n[FN_DEF:0-1]\n见吉布森1984年著作。\n[/FN_DEF]\n</translation>\n<glossary>\nSprawl=蔓延城\n</glossary>`,
        usage: { promptTokens: 120, cachedTokens: 20, completionTokens: 60, reasoningTokens: 0, totalTokens: 180 }
      };
    }
    assert.ok(userMsg.includes('[FOOTNOTES_REFERENCE_ONLY]'));
    assert.ok(!userMsg.includes('[FOOTNOTES_TO_TRANSLATE]'));
    assert.ok(userMsg.includes('见吉布森1984年著作。'));
    return {
      content: `<translation>\n[B1] 莫莉在黎明前返回了蔓延城 __FN_REF_1-1__。\n</translation>\n<glossary>\n</glossary>`,
      usage: { promptTokens: 110, cachedTokens: 50, completionTokens: 45, reasoningTokens: 0, totalTokens: 155 }
    };
  });

  const store = new InMemorySessionStore();
  const events: SessionEvent[] = [];
  const session = new BookTranslationSession({
    store,
    config: makeConfig({ enableGlossary: true, smartSkip: true }),
    aiServiceOptions: { transport },
    onEvent: (e) => events.push(e)
  });

  await session.hydrateBook({
    fileName: 'neuromancer.epub',
    chapters: [ch1, chRef, ch2],
    persist: true
  });

  const result = await session.translateBook();
  assert.equal(result.paused, false);
  assert.equal(requests.length, 2);
  assert.deepEqual(result.translatedChapterIndices, [0, 2]);
  assert.ok(ch1.translatedMarkdown?.includes('凯斯冒着霓虹雨走进了蔓延城'));
  assert.equal(ch1.translatedFootnotes?.['0-1'], '见吉布森1984年著作。');
  assert.equal(chRef.translatedMarkdown, undefined);
  assert.ok(ch2.translatedMarkdown?.includes('莫莉在黎明前返回了蔓延城'));
  assert.equal(ch2.translatedFootnotes?.['1-1'], '见吉布森1984年著作。');
  assert.equal(result.tokenStats.requestCount, 2);
  assert.equal(result.tokenStats.totalTokens, 335);
  assert.equal(result.tokenStats.cachedTokens, 70);
  assert.ok(events.some((e) => e.type === 'glossary' && e.entries.some((g) => g.key === 'Sprawl')));
  console.log('  [PASS] Chapter translation & FootnotePool cross-chapter reuse');
}

async function testConcurrentGlossaryQueueAndCascadeSync(): Promise<void> {
  console.log('--- 4. Testing concurrent glossary delta merge, pending queue & cascade sync ---');

  let resolveOptimizer!: (val: ChatCompletionResult) => void;
  const optimizerPending = new Promise<ChatCompletionResult>((resolve) => {
    resolveOptimizer = resolve;
  });

  const { transport } = createScriptedTransport(() => optimizerPending);
  const store = new InMemorySessionStore();
  await store.saveGlossaryTerms([
    { key: 'Sprawl', value: '斯普劳尔', tier: 'core' },
    { key: 'Wintermute', value: '冬寂', tier: 'core' }
  ]);

  const ch1 = makeChapter({
    id: 'ch1',
    index: 0,
    title: 'Chapter 1',
    markdown: 'The Sprawl and Neuromancer stood in silence.',
    slottedMarkdown: 'The Sprawl and Neuromancer stood in silence.',
    translatedMarkdown: '斯普劳尔与 Neuromancer 在静默中矗立。',
    translatedChunks: ['斯普劳尔与 Neuromancer 在静默中矗立。'],
    translatedFootnotes: { '0-1': '注释中提到斯普劳尔与 Neuromancer。' }
  });

  const events: SessionEvent[] = [];
  const session = new BookTranslationSession({
    store,
    config: makeConfig(),
    aiServiceOptions: { transport },
    onEvent: (e) => events.push(e)
  });

  await session.hydrateBook({
    fileName: 'book.epub',
    chapters: [ch1],
    persist: true
  });
  await session.loadGlossaryFromStore();

  const optPromise = session.optimizeGlossary();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(session.isGlossaryCleaning(), true);

  const deltaDuringCleanup = await session.mergeLiveGlossaryDelta(
    [{ key: 'Neuromancer', value: '神经漫游者', tier: 'core' }],
    session.getLiveGlossary()
  );
  assert.equal(session.getPendingGlossaryQueueLength(), 1);
  assert.ok(deltaDuringCleanup.currentGlossary.includes('Neuromancer=神经漫游者'));
  assert.equal(
    (await store.loadGlossaryEntries()).some((e) => e.key === 'Neuromancer'),
    false
  );

  resolveOptimizer({
    content: 'Sprawl=斯普劳尔\nWintermute=冬寂'
  });
  const optRes = await optPromise;
  assert.equal(optRes.kept, 2);
  assert.equal(session.isGlossaryCleaning(), false);
  assert.equal(session.getPendingGlossaryQueueLength(), 0);

  const afterFlushEntries = await store.loadGlossaryEntries();
  assert.ok(afterFlushEntries.some((e) => e.key === 'Neuromancer' && e.value === '神经漫游者'));
  assert.equal(ch1.translatedMarkdown, '斯普劳尔与 神经漫游者 在静默中矗立。');
  assert.equal(ch1.translatedFootnotes?.['0-1'], '注释中提到斯普劳尔与 神经漫游者。');

  session.setStatus(AppStatus.COMPLETED);
  const manualRes = await session.saveGlossaryFromText('Sprawl=蔓延城\nWintermute=冬寂\nNeuromancer=神经漫游者');
  assert.equal(manualRes.replacedCount, 1);
  assert.equal(ch1.translatedMarkdown, '蔓延城与 神经漫游者 在静默中矗立。');
  assert.equal(ch1.translatedFootnotes?.['0-1'], '注释中提到蔓延城与 神经漫游者。');
  assert.ok(events.some((e) => e.type === 'downloadInvalidated' && e.reason === 'glossary_sync'));

  const renameConflict = resolvePendingTermKeyRename(
    [
      { key: 'Sprawl', value: '蔓延城' },
      { key: 'Wintermute', value: '冬寂' }
    ],
    { origKey: 'Sprawl', draft: 'wintermute' }
  );
  assert.equal(renameConflict.conflictKey, 'wintermute');
  console.log('  [PASS] Concurrent glossary queue & cascade sync');
}

async function testPauseResumeAndFailedChunkRetry(): Promise<void> {
  console.log('--- 5. Testing pause/resume & failed-chunk retry behavior ---');

  const paraA = 'A'.repeat(1200) + ' first chunk content.';
  const paraB = 'B'.repeat(1200) + ' second chunk content.';
  const twoChunkText = `${paraA}\n\n${paraB}`;
  const splitCheck = splitTextIntoChunks(twoChunkText, 1800);
  assert.equal(splitCheck.length, 2);

  let failSecondChunkOnce = true;
  const ch1 = makeChapter({
    id: 'ch1',
    index: 0,
    title: 'Chapter 1',
    markdown: twoChunkText,
    slottedMarkdown: twoChunkText
  });
  const ch2 = makeChapter({
    id: 'ch2',
    index: 1,
    title: 'Chapter 2',
    markdown: 'Second chapter body text ready for resume translation.',
    slottedMarkdown: 'Second chapter body text ready for resume translation.'
  });

  const { transport, requests } = createScriptedTransport((req) => {
    const userMsg = req.messages.find((m) => m.role === 'user')?.content || '';
    if (userMsg.includes('first chunk content')) {
      return { content: '<translation>[B1] 第一段已译。</translation>' };
    }
    if (userMsg.includes('second chunk content')) {
      if (failSecondChunkOnce) {
        failSecondChunkOnce = false;
        throw new Error('Simulated 500 chunk failure');
      }
      return { content: '<translation>[B1] 第二段重译成功。</translation>' };
    }
    return { content: '<translation>[B1] 第二章续译完成。</translation>' };
  });

  const store = new InMemorySessionStore();
  const session = new BookTranslationSession({
    store,
    config: makeConfig({ enableProofreading: true, enableGlossary: false }),
    aiServiceOptions: { transport, maxRetries: 1, initialRetryDelayMs: 1 }
  });

  await session.hydrateBook({
    fileName: 'resume.epub',
    chapters: [ch1, ch2],
    persist: true
  });

  const pausedRun = await session.translateBook({
    onChapterStart: (_ch, idx) => {
      if (idx === 1) {
        session.requestPause();
      }
    }
  });
  assert.equal(pausedRun.paused, true);
  assert.equal(session.getStatus(), AppStatus.PAUSED);
  assert.deepEqual(ch1.fallbackChunks, [1]);
  assert.equal(ch2.translatedMarkdown, undefined);

  const detected = detectChapterFallbacks(ch1, true, true);
  assert.deepEqual(detected.detectedFallbacks, [1]);

  const savedSession = await store.loadSession();
  assert.equal(savedSession?.status, AppStatus.PAUSED);

  const retryRes = await session.retryChapter(0);
  assert.equal(retryRes.paused, false);
  assert.equal(retryRes.failed, false);
  assert.deepEqual(ch1.fallbackChunks, []);
  assert.ok(ch1.translatedMarkdown?.includes('第一段已译。'));
  assert.ok(ch1.translatedMarkdown?.includes('第二段重译成功。'));

  const reqCountBeforeResume = requests.length;
  const resumedRun = await session.translateBook({ mode: 'normal' });
  assert.equal(resumedRun.paused, false);
  assert.equal(requests.length, reqCountBeforeResume + 1);
  assert.equal(ch2.translatedMarkdown, '第二章续译完成。');
  console.log('  [PASS] Pause/resume & failed-chunk retry');
}

async function testPrepareEpubExportContext(): Promise<void> {
  console.log('--- 6. Testing prepareEpubExportContext ---');

  const zip = new JSZip();
  zip.file('mimetype', 'application/epub+zip', { compression: 'STORE' });
  zip.file(
    'META-INF/container.xml',
    `<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`
  );
  zip.file(
    'OEBPS/content.opf',
    `<package><manifest><item id="css1" href="styles/main.css" media-type="text/css"/></manifest></package>`
  );
  zip.file('OEBPS/styles/main.css', 'body { margin: 0; }');
  const zipArrayBuffer = await zip.generateAsync({ type: 'arraybuffer' });

  const store = new InMemorySessionStore();
  const session = new BookTranslationSession({
    store,
    config: makeConfig({ smartSkip: true })
  });

  const chSkip = makeChapter({
    id: 'skip',
    index: 0,
    fileName: 'OEBPS/cover.xhtml',
    isSkippable: true,
    markdown: 'Cover page'
  });
  const chRef = makeChapter({
    id: 'ref',
    index: 1,
    fileName: 'OEBPS/refs.xhtml',
    isReference: true,
    markdown: 'Reference entry',
    translatedMarkdown: 'Should be stripped on export'
  });
  const chBody = makeChapter({
    id: 'body',
    index: 2,
    fileName: 'OEBPS/ch1.xhtml',
    markdown: 'Main body paragraph text.',
    translatedMarkdown: '正文翻译内容。'
  });

  await session.hydrateBook({
    fileName: 'SampleBook.epub',
    chapters: [chSkip, chRef, chBody],
    persist: true
  });

  let missingZipTriggered = false;
  await assert.rejects(
    () =>
      session.prepareEpubExportContext({
        onMissingZip: () => {
          missingZipTriggered = true;
        }
      }),
    /原始文件/
  );
  assert.equal(missingZipTriggered, true);

  const ctx = await session.prepareEpubExportContext({
    fallbackZipProvider: async () => zipArrayBuffer
  });
  assert.equal(ctx.baseName, 'SampleBook');
  assert.equal(ctx.opfPath, 'OEBPS/content.opf');
  assert.equal(ctx.opfDir, 'OEBPS/');
  assert.deepEqual(ctx.cssFiles, ['OEBPS/styles/main.css']);
  assert.deepEqual(ctx.excludeFileNames, ['OEBPS/cover.xhtml']);
  assert.equal(ctx.chaptersToPack.length, 2);
  const packedRef = ctx.chaptersToPack.find((c) => c.id === 'ref');
  assert.equal(packedRef?.isReference, true);
  assert.equal(packedRef?.translatedMarkdown, undefined);
  assert.ok((await store.loadOriginalZip()) !== null);

  await assert.rejects(
    () =>
      session.prepareEpubExportContext({
        chaptersList: [chSkip]
      }),
    /没有可导出的章节内容/
  );
  console.log('  [PASS] prepareEpubExportContext');
}

async function main(): Promise<void> {
  await testInMemorySessionStore();
  await testSystemInstructionAndPrecomputedChunking();
  await testChapterTranslationAndFootnotePoolReuse();
  await testConcurrentGlossaryQueueAndCascadeSync();
  await testPauseResumeAndFailedChunkRetry();
  await testPrepareEpubExportContext();
  console.log('\n[PASS] ALL_TRANSLATION_SESSION_TESTS_SUCCESSFUL\n');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
