import assert from 'node:assert/strict';
import { Chapter, AppConfig } from '../types';
import { parseTranslationXmlResponse } from '../services/geminiService';
import {
  auditBookTranslationQuality,
  stripLeakedProtocolTags
} from '../services/translationQualityAudit';
import { BookTranslationSession } from '../services/bookTranslationSession';
import { InMemorySessionStore } from '../services/persistenceService';
import { OpenAiTransportPort } from '../services/openAiTransport';

const DEFAULT_CFG: AppConfig = {
  apiKey: 'test-key',
  baseUrl: 'https://example.com/v1',
  modelName: 'test-model',
  sourceLanguage: 'English',
  additionalContext: '',
  useRecommendedPrompts: true,
  enableProofreading: false,
  smartSkip: true,
  enableGlossary: true
};

async function runTests() {
  {
    const parsed1 = parseTranslationXmlResponse(
      '<translation>[B1] 嗯，这确实有坏处。他们的喜怒哀乐，全系于自己想象中别人对他们的看法。 [/translation]'
    );
    assert.equal(
      parsed1.translation,
      '[B1] 嗯，这确实有坏处。他们的喜怒哀乐，全系于自己想象中别人对他们的看法。'
    );

    const parsed2 = parseTranslationXmlResponse(
      '<translations>第一段译文。</translations>'
    );
    assert.equal(parsed2.translation, '第一段译文。');

    const parsed3 = parseTranslationXmlResponse(
      '[translation]第二段译文。[/translation]\n[glossary]Dilbert: 呆伯特[/glossary]'
    );
    assert.equal(parsed3.translation, '第二段译文。');

    const parsed4 = parseTranslationXmlResponse(
      '那你多半会更享受这一程。[/翻译] [词汇表] [/词汇表]'
    );
    assert.equal(parsed4.translation, '那你多半会更享受这一程。');

    const cleanedLocalized = stripLeakedProtocolTags(
      '那你多半会更享受这一程。[/翻译] [词汇表] [/词汇表]'
    );
    assert.equal(cleanedLocalized.cleanedText, '那你多半会更享受这一程。');
    assert.equal(cleanedLocalized.removedTags.length, 3);
  }

  {
    const sample1 =
      '嗯，这确实有坏处。你用来评判别人的那套框架，很可能就是你日后看待自己的框架，更糟的是，还会成为你想象中别人看待你的方式。这会从内部把你腐蚀掉。随便问哪个青少年都知道。他们的喜怒哀乐，全系于自己想象中别人对他们的看法。 [/translation]';

    const sample2 =
      '举个例子，X 平台上一位知名律师指责我的疫情评论有误，理由是我倾向于“相信机构数据”。我觉得有必要提醒他的粉丝：我是《呆伯特》漫画的创作者，三十多年来一直在嘲讽机构数据。于是我在 X 上朝他喷了一些 insults，外加一些辟谣，确保看到更正的人不比看到最初指控的人少。';

    const cleanWithLegitTerms =
      '在 Scott Adams 使用 iPhone 查看 NASA 与 FDA 的 COVID-19 报告时，他在括号中附注了机构数据（institutional data），并贴出 https://example.com/report 与 50mg 样本。';

    const untranslatedPara =
      'This entire paragraph was returned directly in English without being translated into Chinese at all.';

    const chapters: Chapter[] = [
      {
        id: 'ch1',
        index: 0,
        fileName: 'ch1.xhtml',
        title: 'Chapter 1',
        content: '<p>dummy</p>',
        markdown: [
          'Well, there is a downside to that.',
          'For example, a prominent lawyer on X accused me of being wrong, so I threw some insults at him on X.',
          'Scott Adams checked NASA and FDA COVID-19 reports on his iPhone.',
          untranslatedPara
        ].join('\n\n'),
        translatedMarkdown: [sample1, sample2, cleanWithLegitTerms, untranslatedPara].join('\n\n')
      }
    ];

    const report = auditBookTranslationQuality(chapters, {
      targetLanguage: 'Chinese (Simplified)'
    });

    assert.equal(report.protocolLeakCount, 1, 'should detect [/translation] leak');
    assert.equal(report.mixedInlineCount, 1, 'should detect insults without false positive on X');
    assert.equal(report.untranslatedCount, 1, 'should detect whole untranslated paragraph');
    assert.equal(report.totalIssues, 3, 'should have zero false positives on legitimate English terms');

    const leakIssue = report.issues.find((i) => i.kind === 'protocol_tag_leak');
    assert.ok(leakIssue);
    assert.equal(leakIssue.autoCleanable, true);
    assert.deepEqual(leakIssue.matchedTerms, ['[/translation]']);

    const mixedIssue = report.issues.find((i) => i.kind === 'mixed_inline_word');
    assert.ok(mixedIssue);
    assert.deepEqual(mixedIssue.matchedTerms, ['insults']);
  }

  {
    const preserved = stripLeakedProtocolTags(
      '作者在文中提到了标签 [/translation] 的用法。',
      'The author mentioned the [/translation] tag.'
    );
    assert.equal(preserved.removedTags.length, 0, 'source-present tag should not trigger false positive');
  }

  {
    const chapters: Chapter[] = [
      {
        id: 'ch-glossary',
        index: 0,
        fileName: 'ch-glossary.xhtml',
        title: 'Glossary Safe',
        content: '<p>dummy</p>',
        markdown: 'We discuss serendipity in daily work.',
        translatedMarkdown: '我们在日常工作中讨论 serendipity 的作用。'
      }
    ];

    const withGlossary = auditBookTranslationQuality(chapters, {
      glossaryEntries: [{ key: 'serendipity', value: 'serendipity（意外发现）' }]
    });
    assert.equal(withGlossary.totalIssues, 0, 'glossary target English term should not false-alarm');

    const withIgnored = auditBookTranslationQuality(chapters, {
      ignoredTerms: ['serendipity']
    });
    assert.equal(withIgnored.totalIssues, 0, 'ignored term should be suppressed');
  }

  {
    const nbspRes = stripLeakedProtocolTags('超出预期地付出&nbsp;');
    assert.equal(nbspRes.cleanedText, '超出预期地付出');
    assert.deepEqual(nbspRes.removedTags, ['&nbsp;']);

    const nbspBetweenLatin = stripLeakedProtocolTags('作者 Scott&nbsp;Adams 提到这一点。');
    assert.equal(nbspBetweenLatin.cleanedText, '作者 Scott Adams 提到这一点。');

    const entityChapters: Chapter[] = [
      {
        id: 'ch-entity',
        index: 0,
        fileName: 'ch-entity.xhtml',
        title: 'Entity Check',
        content: '<p>dummy</p>',
        markdown: [
          'Overdeliver&nbsp;',
          'A &amp; B &mdash; this is normal.',
          '<b>usual</b> framework: I cannot think of anything.'
        ].join('\n\n'),
        translatedMarkdown: [
          '超出预期地付出&nbsp;',
          '甲 &amp; 乙 &mdash; 这句话很正常。',
          '<b>usual 框架：</b>我想不出有什么可写的。'
        ].join('\n\n')
      }
    ];

    const entityAudit = auditBookTranslationQuality(entityChapters);
    assert.equal(entityAudit.protocolLeakCount, 1, '&nbsp; should be flagged as auto-cleanable leak');
    assert.equal(entityAudit.mixedInlineCount, 1, 'usual should be flagged, amp/mdash/nbsp must not be mixed words');
    assert.deepEqual(
      entityAudit.issues.find((i) => i.kind === 'mixed_inline_word')?.matchedTerms,
      ['usual']
    );
    assert.equal(
      entityAudit.issues.find((i) => i.kind === 'protocol_tag_leak')?.autoCleanable,
      true
    );
  }

  {
    const store = new InMemorySessionStore();
    let capturedPrompt = '';
    const mockTransport: OpenAiTransportPort = {
      async listModels() {
        return ['test-model'];
      },
      async completeChat(req) {
        capturedPrompt = req.messages.map((m) => m.content).join('\n');
        return {
          content: '<translation>于是我在 X 上朝他喷了一些辱骂，外加一些辟谣。</translation>',
          usage: {
            promptTokens: 80,
            cachedTokens: 0,
            completionTokens: 25,
            reasoningTokens: 0,
            totalTokens: 105
          }
        };
      }
    };

    const session = new BookTranslationSession({
      store,
      config: DEFAULT_CFG,
      aiServiceOptions: { transport: mockTransport }
    });

    await session.hydrateBook({
      fileName: 'test.epub',
      chapters: [
        {
          id: 'ch1',
          index: 0,
          fileName: 'ch1.xhtml',
          title: '第一章',
          content: '<p>dummy</p>',
          markdown: [
            'Well, there is a downside.',
            'So I threw some insults at him on X, plus some debunks.'
          ].join('\n\n'),
          translatedMarkdown: [
            '嗯，这确实有坏处。 [/translation]',
            '于是我在 X 上朝他喷了一些 insults，外加一些辟谣。',
            '[/translation]'
          ].join('\n\n')
        },
        {
          id: 'ch2',
          index: 1,
          fileName: 'ch2.xhtml',
          title: '第二章',
          content: '<p>dummy</p>',
          markdown: [
            'Overdeliver&nbsp;',
            'Enjoy the journey.'
          ].join('\n\n'),
          translatedMarkdown: [
            '超出预期地付出&nbsp;',
            '那你多半会更享受这一程。 [/翻译] [词汇表] [/词汇表]'
          ].join('\n\n')
        }
      ],
      images: {},
      opfPath: 'content.opf',
      opfDir: '',
      cssFiles: [],
      cssContents: []
    });

    const cleanRes = await session.cleanAllLeakedProtocolTags();
    assert.equal(cleanRes.cleanedParagraphs, 4);
    assert.equal(cleanRes.cleanedChapters, 2);
    assert.equal(
      session.getChapters()[0].translatedMarkdown?.split(/\n\s*\n/).length,
      2,
      'standalone tag-only paragraph should be removed cleanly'
    );

    const retrRes = await session.retranslateChapterParagraph(0, 1, { hintTerms: ['insults'] });
    assert.equal(retrRes.success, true);
    assert.ok(capturedPrompt.includes('insults'), 'retranslate prompt should include hint term');
    assert.ok(capturedPrompt.includes('嗯，这确实有坏处。'), 'retranslate prompt should include previous paragraph context');

    const finalAudit = auditBookTranslationQuality(session.getChapters(), {
      targetLanguage: 'Chinese (Simplified)'
    });
    assert.equal(finalAudit.totalIssues, 0, 'all audit issues should be resolved after clean + retranslate');
  }

  console.log('verify_quality_audit: all assertions passed');
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
