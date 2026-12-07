import assert from 'node:assert/strict';
import {
  GlossaryEntry,
  filterGlossaryDeltaByPosterior,
  matchGlossaryEntriesForChunk,
  auditChunkSilentDrift,
  safeReplaceKeyword,
  isGlossaryEntryCore,
  orderGlossaryEntriesCoreFirst,
  mergeGlossaryEntries,
  hydrateGlossaryTiers
} from '../utils/glossaryUtils.ts';
import { AiService } from '../services/geminiService.ts';
import { AppConfig } from '../types.ts';

async function runTests() {
  {
    const posteriorChunks = [
      { chapterIndex: 1, text: 'CoreHero arrived at StarGate.' },
      { chapterIndex: 1, text: 'SingleChapBurst appeared again. SingleChapBurst!' },
      { chapterIndex: 1, text: 'SingleChapBurst again.' },
      { chapterIndex: 1, text: 'SingleChapBurst fourth time.' },
      { chapterIndex: 2, text: 'CoreHero met LowTail.' },
      { chapterIndex: 2, text: 'CoreHero talked to someone.' },
      { chapterIndex: 3, text: 'CoreHero left.' },
      { chapterIndex: 3, text: 'LowTail waved goodbye.' },
      { chapterIndex: 4, text: 'CoreHero returned.' },
      { chapterIndex: 4, text: 'Filler chunk one.' },
      { chapterIndex: 4, text: 'Filler chunk two.' },
      { chapterIndex: 4, text: 'Final chunk.' },
    ];

    const res = filterGlossaryDeltaByPosterior(
      'CoreHero=核心主角\nSingleChapBurst=单章高频\nLowTail=长尾词\nOneOff=一次性词',
      '',
      {
        lowerTexts: [],
        posteriorChunks
      }
    );

    const kept = res.keptEntries || [];
    assert.equal(kept.length, 3);
    assert.equal(res.coreCount, 1);
    assert.equal(res.chunkCount, 2);

    const byKey = new Map(kept.map((e) => [e.key, e]));
    assert.equal(byKey.get('CoreHero')?.tier, 'core');
    assert.equal(byKey.get('SingleChapBurst')?.tier, 'chunk');
    assert.equal(byKey.get('LowTail')?.tier, 'chunk');
    assert.equal(byKey.has('OneOff'), false);
    console.log('  [PASS] Break-even tier classification routes Core / Chunk / Drop accurately');
  }

  {
    const entries: GlossaryEntry[] = [
      { key: 'Nobel Prize', value: '诺贝尔奖', tier: 'chunk' },
      { key: 'Vernon Jordan', value: '弗农·乔丹', tier: 'chunk' },
      { key: 'James Joseph Sylvester', value: '詹姆斯·约瑟夫·西尔维斯特', tier: 'chunk' },
      { key: 'Rick Dalton', value: '里克·道尔顿', tier: 'chunk' },
      { key: 'May', value: '梅', tier: 'chunk' },
      { key: 'AI', value: '人工智能', tier: 'chunk' }
    ];

    const noisyText = [
      'It was a finalist for the Royal Society Science Book Prize.',
      'Jordan Ellenberg and James Gleick praised the book.',
      'This may be what she said about AI.',
      "Dalton walked in and inspected Rick Dalton's car. Dalton's smile faded."
    ].join(' ');

    const matched = matchGlossaryEntriesForChunk(noisyText, entries);
    const matchedKeys = matched.map((m) => m.entry.key);
    assert.deepEqual(matchedKeys, ['Rick Dalton', 'AI']);

    const rickMatch = matched.find((m) => m.entry.key === 'Rick Dalton');
    assert.equal(rickMatch?.matchType, 'exact');
    assert.equal(rickMatch?.sourceHits, 1);

    const surnameOnly = matchGlossaryEntriesForChunk('Dalton walked into the room.', [entries[3]]);
    assert.equal(surnameOnly.length, 1);
    assert.equal(surnameOnly[0].matchType, 'surname');

    const aiOnly = matchGlossaryEntriesForChunk('AI is everywhere.', [entries[5]]);
    assert.equal(aiOnly.length, 1);
    assert.equal(aiOnly[0].matchType, 'acronym');

    console.log('  [PASS] matchGlossaryEntriesForChunk prevents false component collisions');
  }

  {
    const res1 = safeReplaceKeyword(
      '<b>史蒂文·斯特罗加茨</b>（Steven Strogatz）写了这本书，Steven 又写了第二本。',
      'Steven',
      '史蒂文',
      { caseInsensitive: true }
    );
    assert.equal(res1.replacedText, '<b>史蒂文·斯特罗加茨</b>（Steven Strogatz）写了这本书，史蒂文 又写了第二本。');
    assert.equal(res1.count, 1);

    const res2 = safeReplaceKeyword(
      '<i>亚历克斯</i>(Alex) 来了，Alex 走了。',
      'Alex',
      '亚历克斯',
      { caseInsensitive: true }
    );
    assert.equal(res2.replacedText, '<i>亚历克斯</i>(Alex) 来了，亚历克斯 走了。');
    assert.equal(res2.count, 1);

    console.log('  [PASS] safeReplaceKeyword protects inline-tag-wrapped parenthetical English');
  }

  {
    const alerts = auditChunkSilentDrift(
      '卡尔·萨根提出了这个问题。至于那位先生，他没有回答。',
      { '1': '脚注里也提到了未知人物。' },
      [
        { entry: { key: 'Carl Sagan', value: '卡尔·萨根(男)', tier: 'core' }, sourceHits: 1, matchType: 'exact' },
        { entry: { key: 'Kahneman', value: '卡尼曼', tier: 'chunk' }, sourceHits: 2, matchType: 'exact' },
        { entry: { key: 'Rick Dalton', value: '里克·道尔顿', tier: 'chunk' }, sourceHits: 1, matchType: 'surname' }
      ]
    );
    assert.equal(alerts.length, 1);
    assert.equal(alerts[0].key, 'Kahneman');
    assert.equal(alerts[0].expectedTarget, '卡尼曼');
    console.log('  [PASS] auditChunkSilentDrift flags exact misses without surname false alarms');
  }

  {
    const hydrated = hydrateGlossaryTiers(
      [{ key: 'Alpha', value: '阿尔法' }, { key: 'Beta', value: '贝塔', tier: 'core' }],
      [{ key: 'alpha', value: '阿尔法', tier: 'chunk' }, { key: 'beta', value: '贝塔', tier: 'chunk' }]
    );
    assert.equal(hydrated[0].tier, 'chunk');
    assert.equal(hydrated[1].tier, 'core');
    const legacyEntry: GlossaryEntry = { key: 'Legacy', value: '旧词' };
    assert.equal(isGlossaryEntryCore(legacyEntry), true);
    console.log('  [PASS] hydrateGlossaryTiers and legacy core compatibility work');
  }

  {
    const capturedCalls: Array<{ system: string; user: string }> = [];
    const origFetch = globalThis.fetch;
    let callIdx = 0;

    const mockResponses = [
      `<translation>[B1] 核心主角与长尾词走进了房间，带着旧译[FN_REF_1]。\n\n[FN_DEF:1]\n脚注里的长尾词二号。\n[/FN_DEF]</translation><glossary>NewCore=新核心\nNewTail=新长尾</glossary>`,
      `<translation>[B1] 新核心继续前进。</translation><glossary></glossary>`
    ];

    (globalThis as any).fetch = async (_url: any, init: any) => {
      const body = JSON.parse(String(init.body));
      const sys = body.messages?.find((m: any) => m.role === 'system')?.content || '';
      const usr = body.messages?.find((m: any) => m.role === 'user')?.content || '';
      capturedCalls.push({ system: sys, user: usr });
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        text: async () =>
          JSON.stringify({
            choices: [{ message: { content: mockResponses[callIdx++] || mockResponses[1] } }]
          })
      };
    };

    try {
      const cfg: AppConfig = {
        apiKey: 'test-key',
        baseUrl: 'https://mock.local/v1',
        modelName: 'mock-model',
        sourceLanguage: 'English',
        additionalContext: '',
        enableProofreading: false,
        useRecommendedPrompts: false,
        smartSkip: true,
        enableGlossary: true
      };
      const ai = new AiService(cfg);

      const initialEntries: GlossaryEntry[] = [
        { key: 'CoreHero', value: '核心主角', tier: 'core' },
        { key: 'LongTail', value: '长尾词', tier: 'chunk' },
        { key: 'FootTail', value: '长尾词二号', tier: 'chunk' },
        { key: 'UnseenTail', value: '未现词', tier: 'chunk' },
        { key: 'DriftTail', value: '正确译名', tier: 'chunk' }
      ];

      const chunk0 = `${'A'.repeat(2500)} CoreHero met LongTail and __FN_REF_1__.`;
      const chunk1 = `${'B'.repeat(2500)} NewCore walked alone without tail terms.`;
      const content = `${chunk0}\n\n${chunk1}`;

      const posteriorBookChunks = [
        { chapterIndex: 1, text: 'NewCore appears.' },
        { chapterIndex: 2, text: 'NewCore appears.' },
        { chapterIndex: 2, text: 'NewCore appears.' },
        { chapterIndex: 3, text: 'NewCore appears.' },
        { chapterIndex: 3, text: 'NewCore appears.' },
        { chapterIndex: 4, text: 'NewCore and NewTail appear.' }
      ];

      const res = await ai.translateContent(
        content,
        'Chinese (Simplified)',
        'System Base',
        undefined,
        [],
        [],
        '',
        '',
        {
          '1': {
            originalId: '1',
            namespaceId: '1',
            key: 'fn-1',
            sourceFile: 'ch1.xhtml',
            label: '1',
            plainText: 'Note mentions FootTail.',
            html: '<p>Note mentions FootTail.</p>',
            paragraphs: ['Note mentions FootTail.'],
            referencedByChapters: [0]
          }
        },
        undefined,
        {
          initialGlossaryEntries: initialEntries,
          posteriorBookChunks,
          currentChapterIndex: 0
        }
      );

      assert.equal(capturedCalls.length, 2);
      assert.ok(capturedCalls[0].system.endsWith('CURRENT GLOSSARY:\nCoreHero=核心主角'));
      assert.ok(!capturedCalls[0].system.includes('LongTail='));
      assert.ok(!capturedCalls[0].system.includes('FootTail='));

      assert.ok(capturedCalls[0].user.includes('CHUNK GLOSSARY:\nLongTail=长尾词\nFootTail=长尾词二号\n\nCONTENT:'));
      assert.ok(!capturedCalls[0].user.includes('UnseenTail='));

      assert.ok(capturedCalls[1].system.startsWith(capturedCalls[0].system));
      assert.ok(capturedCalls[1].system.endsWith('CURRENT GLOSSARY:\nCoreHero=核心主角\nNewCore=新核心'));
      assert.ok(!capturedCalls[1].system.includes('NewTail='));
      assert.ok(!capturedCalls[1].user.includes('CHUNK GLOSSARY:'));

      const finalMap = new Map(res.glossaryEntries.map((e) => [e.key, e]));
      assert.equal(finalMap.get('NewCore')?.tier, 'core');
      assert.equal(finalMap.get('NewTail')?.tier, 'chunk');
      console.log('  [PASS] AiService.translateContent routes L1/L2, preserves prefix cache, and scans footnotes');
    } finally {
      (globalThis as any).fetch = origFetch;
    }
  }

  {
    const capturedCalls: Array<{ system: string; user: string }> = [];
    const origFetch = globalThis.fetch;

    (globalThis as any).fetch = async (_url: any, init: any) => {
      const body = JSON.parse(String(init.body));
      const sys = body.messages?.find((m: any) => m.role === 'system')?.content || '';
      const usr = body.messages?.find((m: any) => m.role === 'user')?.content || '';
      capturedCalls.push({ system: sys, user: usr });
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        text: async () =>
          JSON.stringify({
            choices: [{ message: { content: '<translation>[B1] 漂移的译法出现了。</translation><glossary>LongTail=漂移的译法</glossary>' } }]
          })
      };
    };

    try {
      const cfg: AppConfig = {
        apiKey: 'test-key',
        baseUrl: 'https://mock.local/v1',
        modelName: 'mock-model',
        sourceLanguage: 'English',
        additionalContext: '',
        enableProofreading: false,
        useRecommendedPrompts: false,
        smartSkip: true,
        enableGlossary: true
      };
      const ai = new AiService(cfg);

      const res = await ai.translateContent(
        'LongTail happened.',
        'Chinese (Simplified)',
        'System Base',
        undefined,
        [],
        [],
        '',
        '',
        {},
        undefined,
        {
          initialGlossaryEntries: [{ key: 'LongTail', value: '标准译名', tier: 'chunk' }],
          posteriorBookChunks: [],
          currentChapterIndex: 0
        }
      );

      assert.equal(capturedCalls.length, 1);
      assert.ok(capturedCalls[0].user.includes('CHUNK GLOSSARY:\nLongTail=标准译名\n\nCONTENT:'));
      assert.equal(res.content, '标准译名出现了。');
      assert.equal(res.driftFixes.length, 1);
      console.log('  [PASS] reconcileGlossaryDrift still guards L2 terms against full master glossary');
    } finally {
      (globalThis as any).fetch = origFetch;
    }
  }

  {
    const mixed: GlossaryEntry[] = [
      { key: 'Core1', value: '核心一', tier: 'core' },
      { key: 'Chunk1', value: '局部一', tier: 'chunk' },
      { key: 'Core2', value: '核心二', tier: 'core' },
      { key: 'Chunk2', value: '局部二', tier: 'chunk' },
    ];
    const ordered = orderGlossaryEntriesCoreFirst(mixed);
    assert.deepEqual(
      ordered.map((e) => e.key),
      ['Core1', 'Core2', 'Chunk1', 'Chunk2']
    );

    const merged = mergeGlossaryEntries(ordered, [
      { key: 'Core3', value: '核心三', tier: 'core' },
      { key: 'Chunk3', value: '局部三', tier: 'chunk' },
    ]);
    assert.deepEqual(
      merged.map((e) => e.key),
      ['Core1', 'Core2', 'Core3', 'Chunk1', 'Chunk2', 'Chunk3']
    );
    console.log('  [PASS] orderGlossaryEntriesCoreFirst & mergeGlossaryEntries enforce core-first append-only order');
  }

  {
    const origFetch = globalThis.fetch;
    const sentBodies: any[] = [];
    let reqCount = 0;

    (globalThis as any).fetch = async (_url: any, init: any) => {
      const parsed = JSON.parse(String(init.body));
      sentBodies.push(parsed);
      reqCount++;
      if (reqCount === 1 && parsed.reasoning_effort === 'low') {
        return {
          ok: false,
          status: 400,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify({ error: { message: 'Unknown parameter: reasoning_effort' } })
        };
      }
      const userContent = parsed.messages?.find((m: any) => m.role === 'user')?.content || '';
      const tag = userContent.includes('CHUNK_ZERO') ? '第零片' : '第一片';
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        text: async () =>
          JSON.stringify({
            choices: [{ message: { content: `<translation>[B1] ${tag}</translation><glossary></glossary>` } }]
          })
      };
    };

    try {
      const cfg: AppConfig = {
        apiKey: 'test-key',
        baseUrl: 'https://mock.local/v1',
        modelName: 'mock-model',
        reasoningEffort: 'low',
        sourceLanguage: 'English',
        additionalContext: '',
        enableProofreading: false,
        useRecommendedPrompts: false,
        smartSkip: true,
        enableGlossary: false
      };
      const ai = new AiService(cfg);
      const chunk0 = `${'A'.repeat(2500)} CHUNK_ZERO`;
      const chunk1 = `${'B'.repeat(2500)} CHUNK_ONE`;
      const res = await ai.translateContent(
        `${chunk0}\n\n${chunk1}`,
        'Chinese (Simplified)',
        'System Base',
        undefined,
        ['第零片预置', ''],
        [0, 1, 1]
      );
      assert.equal(sentBodies.length, 3);
      assert.equal(sentBodies[0].reasoning_effort, 'low');
      assert.equal(sentBodies[1].reasoning_effort, undefined);
      assert.equal(sentBodies[2].reasoning_effort, undefined);
      assert.equal(res.content, '第零片\n\n第一片');
      console.log('  [PASS] AiService deduplicates overlapping retry indices & auto-downgrades rejected reasoning_effort');
    } finally {
      (globalThis as any).fetch = origFetch;
    }
  }

  {
    const origFetch = globalThis.fetch;
    let fetchCalls = 0;
    const controller = new AbortController();

    (globalThis as any).fetch = async (_url: any, init: any) => {
      fetchCalls++;
      return new Promise((_resolve, reject) => {
        if (init?.signal?.aborted) {
          const e = new Error('Aborted');
          e.name = 'AbortError';
          reject(e);
          return;
        }
        init?.signal?.addEventListener('abort', () => {
          const e = new Error('Aborted');
          e.name = 'AbortError';
          reject(e);
        });
      });
    };

    try {
      const cfg: AppConfig = {
        apiKey: 'test-key',
        baseUrl: 'https://mock.local/v1',
        modelName: 'mock-model',
        sourceLanguage: 'English',
        additionalContext: '',
        enableProofreading: false,
        useRecommendedPrompts: false,
        smartSkip: true,
        enableGlossary: false
      };
      const ai = new AiService(cfg, undefined, controller.signal);
      setTimeout(() => controller.abort(), 20);
      await assert.rejects(
        () => ai.translateContent('Abort me immediately.', 'Chinese (Simplified)', 'System Base'),
        (err: any) => err instanceof Error && err.message === 'PAUSE_SIGNAL'
      );
      assert.equal(fetchCalls, 1, 'Aborted request must not trigger retry');
      console.log('  [PASS] AbortSignal cancels in-flight translation immediately without retry');
    } finally {
      (globalThis as any).fetch = origFetch;
    }
  }
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
