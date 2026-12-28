import React, { useMemo, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Edit3,
  EyeOff,
  Loader2,
  RotateCcw,
  Sparkles,
  Wand2,
  X
} from 'lucide-react';
import {
  QualityAuditIssue,
  QualityAuditSummary,
  QualityIssueKind,
  stripLeakedProtocolTags
} from '../services/translationQualityAudit';

interface QualityAuditPanelProps {
  summary: QualityAuditSummary;
  hasTranslatedContent: boolean;
  isBusy: boolean;
  ignoredTermCount: number;
  ignoredIssueCount: number;
  isDecisionModelConfigured?: boolean;
  decisionModelName?: string;
  onOpenSettings?: () => void;
  onRestoreClearedIssue?: (issue: QualityAuditIssue) => void;
  onCleanAllProtocolTags: () => Promise<void>;
  onCleanSingleProtocolTag: (issue: QualityAuditIssue) => Promise<void>;
  onRetranslateIssue: (issue: QualityAuditIssue) => Promise<void>;
  onRetranslateAllIssues: (issues: QualityAuditIssue[]) => Promise<void>;
  onSaveManualEdit: (issue: QualityAuditIssue, nextText: string) => Promise<void>;
  onIgnoreIssue: (issue: QualityAuditIssue) => void;
  onIgnoreTerm: (term: string) => void;
  onResetIgnores: () => void;
  onJumpToChapter: (chapterIndex: number) => void;
}

const KIND_LABELS: Record<QualityIssueKind, string> = {
  protocol_tag_leak: '标记残留',
  mixed_inline_word: '句中夹生',
  untranslated_segment: '疑似漏翻',
  corrupted_char: '乱码字符'
};

function renderHighlightedParagraph(text: string, terms: string[]) {
  if (!terms || terms.length === 0) return text;
  const escaped = terms
    .filter((t) => t && t.length > 0)
    .sort((a, b) => b.length - a.length)
    .map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  if (escaped.length === 0) return text;
  const re = new RegExp(`(${escaped.join('|')})`, 'g');
  const parts = text.split(re);
  return parts.map((part, idx) => {
    const isHit = terms.some((t) => t === part);
    if (!isHit) return <React.Fragment key={idx}>{part}</React.Fragment>;
    return (
      <mark
        key={idx}
        className="bg-[#E6E6E6] text-[#0A0A0A] px-1 py-0.5 font-mono text-[13px] font-semibold border-b-2 border-[#0A0A0A]"
      >
        {part}
      </mark>
    );
  });
}

export const QualityAuditPanel: React.FC<QualityAuditPanelProps> = ({
  summary,
  hasTranslatedContent,
  isBusy,
  ignoredTermCount,
  ignoredIssueCount,
  isDecisionModelConfigured = false,
  decisionModelName,
  onOpenSettings,
  onRestoreClearedIssue,
  onCleanAllProtocolTags,
  onCleanSingleProtocolTag,
  onRetranslateIssue,
  onRetranslateAllIssues,
  onSaveManualEdit,
  onIgnoreIssue,
  onIgnoreTerm,
  onResetIgnores,
  onJumpToChapter
}) => {
  const [filterKind, setFilterKind] = useState<'all' | QualityIssueKind>('all');
  const [editingIssueId, setEditingIssueId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState<string>('');
  const [busyIssueId, setBusyIssueId] = useState<string | null>(null);
  const [isBatchRetranslating, setIsBatchRetranslating] = useState(false);
  const [isBatchCleaning, setIsBatchCleaning] = useState(false);

  const clearedIssues = summary.clearedIssues || [];

  const filteredIssues = useMemo(() => {
    if (filterKind === 'all') return summary.issues;
    return summary.issues.filter((i) => i.kind === filterKind);
  }, [summary.issues, filterKind]);

  const retranslateableIssues = useMemo(
    () => summary.issues.filter((i) => !i.autoCleanable),
    [summary.issues]
  );

  const handleStartEdit = (issue: QualityAuditIssue) => {
    setEditingIssueId(issue.id);
    setEditDraft(
      issue.autoCleanable
        ? stripLeakedProtocolTags(issue.translatedParagraph, issue.sourceParagraph).cleanedText
        : issue.translatedParagraph
    );
  };

  const handleSaveEdit = async (issue: QualityAuditIssue) => {
    setBusyIssueId(issue.id);
    try {
      await onSaveManualEdit(issue, editDraft);
      setEditingIssueId(null);
    } finally {
      setBusyIssueId(null);
    }
  };

  const handleSingleClean = async (issue: QualityAuditIssue) => {
    setBusyIssueId(issue.id);
    try {
      await onCleanSingleProtocolTag(issue);
    } finally {
      setBusyIssueId(null);
    }
  };

  const handleSingleRetranslate = async (issue: QualityAuditIssue) => {
    setBusyIssueId(issue.id);
    try {
      await onRetranslateIssue(issue);
    } finally {
      setBusyIssueId(null);
    }
  };

  const handleBatchClean = async () => {
    setIsBatchCleaning(true);
    try {
      await onCleanAllProtocolTags();
    } finally {
      setIsBatchCleaning(false);
    }
  };

  const handleBatchRetranslate = async () => {
    if (retranslateableIssues.length === 0) return;
    setIsBatchRetranslating(true);
    try {
      await onRetranslateAllIssues(retranslateableIssues);
    } finally {
      setIsBatchRetranslating(false);
    }
  };

  if (!hasTranslatedContent) {
    return (
      <div className="flex-1 flex flex-col items-center justify-center p-12 text-center bg-white">
        <div className="max-w-md space-y-3">
          <h3 className="font-serif text-2xl font-semibold text-[#0A0A0A]">尚无可检查的译文内容</h3>
          <p className="text-[13px] leading-relaxed text-[#404040]">
            完成至少一个章节的翻译后，系统将自动扫描残留协议标记、句中夹生外文词与疑似漏翻段落。
          </p>
        </div>
      </div>
    );
  }

  const activeDecisionLabel = decisionModelName || 'gemini-decision-2';

  return (
    <div className="flex-1 bg-[#F5F5F5] px-4 py-6 md:px-8 md:py-9">
      <div className="max-w-4xl mx-auto space-y-6">
        {/* Editorial Report Header */}
        <section className="bg-white border border-[#0A0A0A] p-6 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div className="space-y-2 min-w-0">
            <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
              <h2 className="font-serif text-xl font-semibold text-[#0A0A0A]">译文校对报告</h2>
              <span className="text-[#767676]" aria-hidden="true">·</span>
              {summary.decisionModelUsed ? (
                <span className="text-xs font-semibold text-[#0A0A0A] tabular-nums">
                  决策模型 ({activeDecisionLabel}) 已复核：确认 {summary.totalIssues} 处 · 自动放行 {clearedIssues.length} 处
                </span>
              ) : (
                <span className="text-xs font-semibold text-[#0A0A0A] tabular-nums">
                  {isDecisionModelConfigured
                    ? `本地规则回退：${summary.totalIssues} 处疑似`
                    : `本地规则初筛：${summary.totalIssues} 处疑似（待人工复核）`}
                </span>
              )}
            </div>
            <p className="text-[13px] leading-relaxed text-[#404040]">
              {summary.decisionModelUsed
                ? `已由 ${activeDecisionLabel} 完成语义复核，滤除正文术语、引号例词及专有名词误报，仅保留真实待修片段。`
                : isDecisionModelConfigured
                  ? '辅助决策模型暂未返回结果或正在复核，当前展示本地规则初筛结果。'
                  : '当前未配置辅助决策模型，采用本地规则初筛。配置后可自动滤除合理术语与专名误报。'}
            </p>
          </div>
          {onOpenSettings && (
            <button
              type="button"
              onClick={onOpenSettings}
              className="px-4 py-2 border border-[#0A0A0A] bg-white hover:bg-[#F2F2F2] text-xs font-medium text-[#0A0A0A] transition-colors shrink-0 whitespace-nowrap"
            >
              {isDecisionModelConfigured ? '决策模型设置' : '配置决策模型'}
            </button>
          )}
        </section>

        {/* Summary Metrics & Filter Controls */}
        <section className="bg-white border border-[#D9D9D9] p-5 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3 pb-4 border-b border-[#E5E5E5]">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs tabular-nums">
              {summary.totalIssues === 0 ? (
                <span className="inline-flex items-center gap-1.5 text-[#0A0A0A] font-semibold">
                  <CheckCircle2 className="w-3.5 h-3.5" />
                  <span>未发现待处理异常</span>
                </span>
              ) : (
                <>
                  <span className="font-mono font-semibold text-[#0A0A0A]">
                    总计 {summary.totalIssues} 处
                  </span>
                  {summary.protocolLeakCount > 0 && (
                    <>
                      <span className="text-[#999999]" aria-hidden="true">/</span>
                      <span className="text-[#0A0A0A] font-semibold">
                        标记残留 {summary.protocolLeakCount}
                      </span>
                    </>
                  )}
                  {summary.untranslatedCount > 0 && (
                    <>
                      <span className="text-[#999999]" aria-hidden="true">/</span>
                      <span className="text-[#0A0A0A] font-semibold">
                        疑似漏翻 {summary.untranslatedCount}
                      </span>
                    </>
                  )}
                  {summary.mixedInlineCount > 0 && (
                    <>
                      <span className="text-[#999999]" aria-hidden="true">/</span>
                      <span className="text-[#3A3A3A] font-medium">
                        句中夹生 {summary.mixedInlineCount}
                      </span>
                    </>
                  )}
                  {summary.corruptedCharCount > 0 && (
                    <>
                      <span className="text-[#999999]" aria-hidden="true">/</span>
                      <span className="text-[#0A0A0A] font-semibold">
                        乱码 {summary.corruptedCharCount}
                      </span>
                    </>
                  )}
                </>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {summary.autoCleanableCount > 0 && (
                <button
                  type="button"
                  disabled={isBusy || isBatchCleaning || isBatchRetranslating}
                  onClick={handleBatchClean}
                  className="px-3.5 py-1.5 text-xs font-medium bg-[#0A0A0A] text-white hover:bg-[#262626] disabled:opacity-40 inline-flex items-center gap-1.5 transition-colors whitespace-nowrap"
                >
                  {isBatchCleaning ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <Wand2 className="w-3.5 h-3.5" />
                  )}
                  <span>一键清理全部标记 ({summary.autoCleanableCount})</span>
                </button>
              )}
              {retranslateableIssues.length > 0 && (
                <button
                  type="button"
                  disabled={isBusy || isBatchRetranslating || isBatchCleaning}
                  onClick={handleBatchRetranslate}
                  className="px-3.5 py-1.5 text-xs font-medium bg-white text-[#0A0A0A] border border-[#0A0A0A] hover:bg-[#F2F2F2] disabled:opacity-40 inline-flex items-center gap-1.5 transition-colors whitespace-nowrap"
                >
                  {isBatchRetranslating ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <Sparkles className="w-3.5 h-3.5" />
                  )}
                  <span>一键重译全部 ({retranslateableIssues.length})</span>
                </button>
              )}
              {(ignoredTermCount > 0 || ignoredIssueCount > 0) && (
                <button
                  type="button"
                  onClick={onResetIgnores}
                  className="px-3 py-1.5 text-xs text-[#3A3A3A] border border-[#BDBDBD] hover:text-[#0A0A0A] hover:border-[#0A0A0A] inline-flex items-center gap-1.5 transition-colors whitespace-nowrap"
                >
                  <RotateCcw className="w-3 h-3" />
                  <span>恢复已忽略 ({ignoredTermCount + ignoredIssueCount})</span>
                </button>
              )}
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-1 border border-[#D9D9D9] bg-[#F5F5F5] p-0.5">
              {(
                [
                  'all',
                  'protocol_tag_leak',
                  'mixed_inline_word',
                  'untranslated_segment',
                  'corrupted_char'
                ] as const
              ).map((kind) => {
                const count =
                  kind === 'all'
                    ? summary.totalIssues
                    : kind === 'protocol_tag_leak'
                      ? summary.protocolLeakCount
                      : kind === 'mixed_inline_word'
                        ? summary.mixedInlineCount
                        : kind === 'untranslated_segment'
                          ? summary.untranslatedCount
                          : summary.corruptedCharCount;
                const label = kind === 'all' ? '全部' : KIND_LABELS[kind];
                const active = filterKind === kind;
                return (
                  <button
                    key={kind}
                    type="button"
                    onClick={() => setFilterKind(kind)}
                    className={`px-3 py-1 text-xs tabular-nums transition-colors whitespace-nowrap ${
                      active
                        ? 'bg-[#0A0A0A] text-white font-medium'
                        : 'text-[#404040] hover:text-[#0A0A0A]'
                    }`}
                  >
                    {label} ({count})
                  </button>
                );
              })}
            </div>
            <span className="text-xs text-[#636363]">
              修改实时保存；全部校毕后点击右上角「导出电子书」即可重新成册。
            </span>
          </div>
        </section>

        {/* Issue Galley Cards */}
        <div className="space-y-4">
          {filteredIssues.length === 0 ? (
            <div className="bg-white border border-[#D9D9D9] p-12 text-center space-y-2">
              <CheckCircle2 className="w-7 h-7 mx-auto text-[#0A0A0A] stroke-[1.5]" />
              <p className="font-serif text-lg font-semibold text-[#0A0A0A]">
                {summary.totalIssues === 0 ? '全书译文质检通过' : '当前筛选分类下无异常项'}
              </p>
              <p className="text-xs text-[#636363]">
                未检出残留协议标记、疑似整段漏翻或句中夹生外文词。
              </p>
            </div>
          ) : (
            filteredIssues.map((issue) => {
              const isEditing = editingIssueId === issue.id;
              const isItemBusy = busyIssueId === issue.id || isBatchRetranslating || isBatchCleaning;
              return (
                <article
                  key={issue.id}
                  className="bg-white border border-[#D9D9D9] p-5 flex flex-col gap-4"
                >
                  <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#E5E5E5] pb-3">
                    <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs">
                      <span className="inline-flex items-center gap-1 font-semibold text-[#0A0A0A]">
                        <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                        <span>{KIND_LABELS[issue.kind]}</span>
                      </span>
                      <span className="text-[#8C8C8C]" aria-hidden="true">·</span>
                      <button
                        type="button"
                        onClick={() => onJumpToChapter(issue.chapterIndex)}
                        className="font-medium text-[#0A0A0A] underline underline-offset-4 decoration-[#0A0A0A] hover:opacity-70 text-left transition-opacity"
                      >
                        {issue.chapterTitle} · 第 {issue.paragraphIndex + 1} 段
                      </button>
                      <span className="text-[#8C8C8C]" aria-hidden="true">·</span>
                      <span className="text-[#404040]">{issue.reason}</span>
                      {issue.decisionReason === '已人工撤销放行' && (
                        <>
                          <span className="text-[#8C8C8C]" aria-hidden="true">·</span>
                          <span className="text-[#0A0A0A] font-semibold">已人工撤销放行</span>
                        </>
                      )}
                      {issue.decisionConfidence !== undefined && (
                        <>
                          <span className="text-[#8C8C8C]" aria-hidden="true">·</span>
                          <span className="font-mono text-[#636363] tabular-nums">
                            置信度 {Math.round(issue.decisionConfidence * 100)}%
                          </span>
                        </>
                      )}
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5">
                      {issue.autoCleanable && (
                        <button
                          type="button"
                          disabled={isBusy || isItemBusy}
                          onClick={() => handleSingleClean(issue)}
                          className="px-3 py-1.5 text-xs font-medium bg-[#0A0A0A] text-white hover:bg-[#262626] disabled:opacity-40 inline-flex items-center gap-1.5 transition-colors whitespace-nowrap"
                        >
                          {busyIssueId === issue.id ? (
                            <Loader2 className="w-3 h-3 animate-spin" />
                          ) : (
                            <Wand2 className="w-3 h-3" />
                          )}
                          <span>清理标记</span>
                        </button>
                      )}
                      <button
                        type="button"
                        disabled={isBusy || isItemBusy}
                        onClick={() => handleSingleRetranslate(issue)}
                        className="px-3 py-1.5 text-xs font-medium bg-white text-[#0A0A0A] border border-[#0A0A0A] hover:bg-[#F2F2F2] disabled:opacity-40 inline-flex items-center gap-1.5 transition-colors whitespace-nowrap"
                      >
                        {busyIssueId === issue.id ? (
                          <Loader2 className="w-3 h-3 animate-spin" />
                        ) : (
                          <Sparkles className="w-3 h-3" />
                        )}
                        <span>重译此段</span>
                      </button>
                      <button
                        type="button"
                        disabled={isItemBusy}
                        onClick={() => (isEditing ? setEditingIssueId(null) : handleStartEdit(issue))}
                        className="px-2.5 py-1.5 text-xs text-[#3A3A3A] border border-[#BDBDBD] hover:border-[#0A0A0A] hover:text-[#0A0A0A] inline-flex items-center gap-1 transition-colors whitespace-nowrap"
                      >
                        {isEditing ? <X className="w-3 h-3" /> : <Edit3 className="w-3 h-3" />}
                        <span>{isEditing ? '取消' : '编辑'}</span>
                      </button>
                      <button
                        type="button"
                        disabled={isItemBusy}
                        onClick={() => onIgnoreIssue(issue)}
                        className="px-2.5 py-1.5 text-xs text-[#636363] border border-[#D9D9D9] hover:border-[#0A0A0A] hover:text-[#0A0A0A] inline-flex items-center gap-1 transition-colors whitespace-nowrap"
                      >
                        <EyeOff className="w-3 h-3" />
                        <span>忽略</span>
                      </button>
                    </div>
                  </div>

                  {isEditing ? (
                    <div className="flex flex-col gap-3">
                      <textarea
                        value={editDraft}
                        onChange={(e) => setEditDraft(e.target.value)}
                        rows={4}
                        className="w-full border border-[#0A0A0A] bg-white p-3.5 text-[15px] leading-relaxed font-serif text-[#0A0A0A] focus:outline-none"
                      />
                      <div className="flex justify-end gap-2">
                        <button
                          type="button"
                          onClick={() => setEditingIssueId(null)}
                          className="px-3.5 py-1.5 text-xs border border-[#BDBDBD] text-[#3A3A3A] hover:text-[#0A0A0A] hover:border-[#0A0A0A] transition-colors"
                        >
                          取消
                        </button>
                        <button
                          type="button"
                          disabled={isItemBusy}
                          onClick={() => handleSaveEdit(issue)}
                          className="px-4 py-1.5 text-xs font-medium bg-[#0A0A0A] text-white hover:bg-[#262626] disabled:opacity-40 transition-colors"
                        >
                          保存修改
                        </button>
                      </div>
                    </div>
                  ) : (
                    <div className="text-[15px] font-serif leading-[1.88] text-[#0A0A0A] whitespace-pre-wrap">
                      {renderHighlightedParagraph(issue.translatedParagraph, issue.matchedTerms)}
                    </div>
                  )}

                  {issue.kind === 'mixed_inline_word' && issue.matchedTerms.length > 0 && (
                    <div className="flex flex-wrap items-center gap-2 text-xs text-[#636363]">
                      <span>若属本书刻意保留词，可放行：</span>
                      {issue.matchedTerms.map((term) => (
                        <button
                          key={term}
                          type="button"
                          onClick={() => onIgnoreTerm(term)}
                          className="px-2 py-0.5 border border-[#BDBDBD] bg-[#F5F5F5] text-[#0A0A0A] hover:border-[#0A0A0A] hover:bg-[#EBEBEB] font-mono text-[11px] transition-colors"
                        >
                          放行「{term}」
                        </button>
                      ))}
                    </div>
                  )}

                  {issue.sourceParagraph && (
                    <details className="text-xs text-[#3A3A3A] bg-[#F5F5F5] border border-[#D9D9D9] px-3.5 py-2.5">
                      <summary className="cursor-pointer select-none font-medium text-[#0A0A0A]">
                        查看对应原文段落
                      </summary>
                      <p className="mt-2.5 whitespace-pre-wrap leading-relaxed font-serif text-[13.5px] text-[#3A3A3A]">
                        {issue.sourceParagraph}
                      </p>
                    </details>
                  )}
                </article>
              );
            })
          )}
        </div>

        {/* Cleared Issues Ledger */}
        {clearedIssues.length > 0 && (
          <details className="bg-white border border-[#D9D9D9] p-5 text-xs">
            <summary className="cursor-pointer font-medium text-[#0A0A0A] select-none tabular-nums">
              决策模型已自动放行 ({clearedIssues.length})
            </summary>
            <div className="mt-4 pt-3 border-t border-[#E5E5E5] divide-y divide-[#E8E8E8]">
              {clearedIssues.map((item) => (
                <div
                  key={item.id}
                  className="py-3 flex flex-wrap items-start justify-between gap-4"
                >
                  <div className="space-y-1.5 min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                      <span className="font-medium text-[#0A0A0A]">
                        {item.chapterTitle} · 第 {item.paragraphIndex + 1} 段
                      </span>
                      {item.matchedTerms.length > 0 && (
                        <>
                          <span className="text-[#8C8C8C]" aria-hidden="true">·</span>
                          <span className="font-mono text-[#3A3A3A]">
                            {item.matchedTerms.slice(0, 4).join('、')}
                          </span>
                        </>
                      )}
                      {item.decisionReason && (
                        <>
                          <span className="text-[#8C8C8C]" aria-hidden="true">·</span>
                          <span className="text-[#0A0A0A] font-medium">{item.decisionReason}</span>
                        </>
                      )}
                      {item.decisionConfidence !== undefined && (
                        <span className="font-mono text-[#636363] tabular-nums">
                          ({Math.round(item.decisionConfidence * 100)}%)
                        </span>
                      )}
                    </div>
                    <p className="text-[13px] font-serif text-[#404040] line-clamp-2 leading-relaxed">
                      {item.translatedParagraph}
                    </p>
                  </div>
                  {onRestoreClearedIssue && (
                    <button
                      type="button"
                      onClick={() => onRestoreClearedIssue(item)}
                      className="px-3 py-1 border border-[#0A0A0A] bg-white hover:bg-[#F2F2F2] text-[#0A0A0A] transition-colors shrink-0"
                    >
                      撤销放行
                    </button>
                  )}
                </div>
              ))}
            </div>
          </details>
        )}
      </div>
    </div>
  );
};
