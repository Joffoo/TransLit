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
        className="bg-amber-200 text-black px-1 py-0.5 font-mono font-bold border border-amber-500/60"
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
      <div className="flex-1 flex flex-col items-center justify-center p-10 text-center bg-neutral-50 text-neutral-500">
        <CheckCircle2 className="w-8 h-8 mb-3 text-neutral-400" />
        <p className="text-sm font-mono font-bold text-neutral-700">尚无可检查的译文内容</p>
        <p className="text-xs font-mono mt-1">
          完成至少一个章节的翻译后，系统会自动扫描残留标记、句中夹生词与漏翻段落。
        </p>
      </div>
    );
  }

  const activeDecisionLabel = decisionModelName || 'gemini-decision-2';

  return (
    <div className="flex-1 bg-neutral-50 p-4 md:p-6">
      <div className="max-w-4xl mx-auto space-y-4">
        <div className="bg-white border border-black p-4 flex flex-wrap items-center justify-between gap-3">
          <div className="space-y-1 min-w-0">
            <div className="flex flex-wrap items-center gap-2 text-xs font-mono">
              <span className="font-bold text-black">质量检查报告</span>
              {summary.decisionModelUsed ? (
                <span className="px-2 py-0.5 bg-neutral-900 text-white font-bold">
                  决策模型 ({activeDecisionLabel}) 已复核：确认 {summary.totalIssues} 处 · 自动放行 {clearedIssues.length} 处
                </span>
              ) : (
                <span
                  className={`px-2 py-0.5 border font-bold ${
                    summary.totalIssues === 0
                      ? 'bg-emerald-50 border-emerald-300 text-emerald-800'
                      : 'bg-amber-50 border-amber-300 text-amber-900'
                  }`}
                >
                  {isDecisionModelConfigured
                    ? `本地规则回退：${summary.totalIssues} 处疑似`
                    : `本地规则初筛：${summary.totalIssues} 处疑似（待人工复核）`}
                </span>
              )}
            </div>
            <p className="text-xs text-neutral-600">
              {summary.decisionModelUsed
                ? `已由 ${activeDecisionLabel} 自动完成语义复核，剔除正文术语、引号例词及专有名词误报，仅保留真实待修片段。`
                : isDecisionModelConfigured
                  ? '辅助决策模型暂未返回结果或正在复核，当前展示本地规则初筛结果。'
                  : '当前未配置辅助决策模型：使用现有本地规则初筛。配置后可自动滤除合理术语与专名误报。'}
            </p>
          </div>
          {onOpenSettings && (
            <button
              type="button"
              onClick={onOpenSettings}
              className="px-3 py-1.5 border border-black bg-white hover:bg-neutral-100 text-xs font-mono font-bold text-black shrink-0"
            >
              {isDecisionModelConfigured ? '决策模型设置' : '配置决策模型'}
            </button>
          )}
        </div>

        <div className="bg-white border border-neutral-300 p-4 flex flex-col gap-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2 font-mono text-xs">
              {summary.totalIssues === 0 ? (
                <span className="inline-flex items-center gap-1 px-2 py-0.5 bg-emerald-50 text-emerald-700 border border-emerald-300 font-bold">
                  <CheckCircle2 className="w-3.5 h-3.5" />
                  未发现待处理异常
                </span>
              ) : (
                <>
                  <span className="px-2 py-0.5 bg-neutral-100 border border-neutral-300 text-neutral-800">
                    总计 {summary.totalIssues} 处
                  </span>
                  {summary.protocolLeakCount > 0 && (
                    <span className="px-2 py-0.5 bg-red-50 border border-red-300 text-red-700 font-bold">
                      标记残留 {summary.protocolLeakCount}
                    </span>
                  )}
                  {summary.untranslatedCount > 0 && (
                    <span className="px-2 py-0.5 bg-red-50 border border-red-300 text-red-700 font-bold">
                      疑似漏翻 {summary.untranslatedCount}
                    </span>
                  )}
                  {summary.mixedInlineCount > 0 && (
                    <span className="px-2 py-0.5 bg-amber-50 border border-amber-300 text-amber-800 font-bold">
                      句中夹生 {summary.mixedInlineCount}
                    </span>
                  )}
                  {summary.corruptedCharCount > 0 && (
                    <span className="px-2 py-0.5 bg-red-50 border border-red-300 text-red-700 font-bold">
                      乱码 {summary.corruptedCharCount}
                    </span>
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
                  className="px-3 py-1.5 text-xs font-mono font-bold bg-black text-white hover:bg-neutral-800 disabled:opacity-40 flex items-center gap-1.5"
                >
                  {isBatchCleaning ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <Wand2 className="w-3.5 h-3.5" />
                  )}
                  一键清理全部标记 ({summary.autoCleanableCount})
                </button>
              )}
              {retranslateableIssues.length > 0 && (
                <button
                  type="button"
                  disabled={isBusy || isBatchRetranslating || isBatchCleaning}
                  onClick={handleBatchRetranslate}
                  className="px-3 py-1.5 text-xs font-mono font-bold bg-white text-black border border-black hover:bg-neutral-100 disabled:opacity-40 flex items-center gap-1.5"
                >
                  {isBatchRetranslating ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <Sparkles className="w-3.5 h-3.5" />
                  )}
                  一键重译全部 ({retranslateableIssues.length})
                </button>
              )}
              {(ignoredTermCount > 0 || ignoredIssueCount > 0) && (
                <button
                  type="button"
                  onClick={onResetIgnores}
                  className="px-2.5 py-1.5 text-xs font-mono text-neutral-600 border border-neutral-300 hover:text-black hover:border-black flex items-center gap-1"
                >
                  <RotateCcw className="w-3 h-3" />
                  恢复已忽略 ({ignoredTermCount + ignoredIssueCount})
                </button>
              )}
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-1.5 text-xs font-mono">
              {(['all', 'protocol_tag_leak', 'mixed_inline_word', 'untranslated_segment', 'corrupted_char'] as const).map(
                (kind) => {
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
                      className={`px-2.5 py-1 border transition-colors ${
                        active
                          ? 'bg-black text-white border-black font-bold'
                          : 'bg-white text-neutral-600 border-neutral-300 hover:text-black'
                      }`}
                    >
                      {label} ({count})
                    </button>
                  );
                }
              )}
            </div>
            <span className="text-[11px] font-mono text-neutral-500">
              修改实时保存，不自动打包；全部修完后再点右上角「导出电子书」即可。
            </span>
          </div>
        </div>

        <div className="space-y-3">
          {filteredIssues.length === 0 ? (
            <div className="bg-white border border-neutral-300 p-8 text-center">
              <CheckCircle2 className="w-8 h-8 mx-auto mb-2 text-emerald-600" />
              <p className="text-sm font-mono font-bold text-black">
                {summary.totalIssues === 0 ? '全书译文质检通过' : '当前筛选分类下无异常项'}
              </p>
              <p className="text-xs font-mono text-neutral-500 mt-1">
                未检出残留协议标记、疑似整段漏翻或句中夹生外文词。
              </p>
            </div>
          ) : (
            filteredIssues.map((issue) => {
              const isEditing = editingIssueId === issue.id;
              const isItemBusy = busyIssueId === issue.id || isBatchRetranslating || isBatchCleaning;
              return (
                <div
                  key={issue.id}
                  className="bg-white border border-neutral-300 p-4 flex flex-col gap-3"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2 border-b border-neutral-200 pb-2">
                    <div className="flex flex-wrap items-center gap-2 text-xs font-mono">
                      <span
                        className={`px-1.5 py-0.5 font-bold border inline-flex items-center gap-1 ${
                          issue.severity === 'error'
                            ? 'bg-red-50 text-red-700 border-red-300'
                            : 'bg-amber-50 text-amber-800 border-amber-300'
                        }`}
                      >
                        <AlertTriangle className="w-3 h-3" />
                        <span>{KIND_LABELS[issue.kind]}</span>
                      </span>
                      <button
                        type="button"
                        onClick={() => onJumpToChapter(issue.chapterIndex)}
                        className="font-bold text-black hover:underline text-left"
                      >
                        {issue.chapterTitle} · 第 {issue.paragraphIndex + 1} 段
                      </button>
                      <span className="text-neutral-500">{issue.reason}</span>
                      {issue.decisionReason === '已人工撤销放行' && (
                        <span className="px-1.5 py-0.5 bg-neutral-100 border border-neutral-400 text-black font-bold">
                          已人工撤销放行
                        </span>
                      )}
                      {issue.decisionConfidence !== undefined && (
                        <span className="px-1.5 py-0.5 bg-neutral-100 border border-neutral-300 text-neutral-700">
                          置信度 {Math.round(issue.decisionConfidence * 100)}%
                        </span>
                      )}
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5">
                      {issue.autoCleanable && (
                        <button
                          type="button"
                          disabled={isBusy || isItemBusy}
                          onClick={() => handleSingleClean(issue)}
                          className="px-2.5 py-1 text-xs font-mono font-bold bg-black text-white hover:bg-neutral-800 disabled:opacity-40 flex items-center gap-1"
                        >
                          {busyIssueId === issue.id ? (
                            <Loader2 className="w-3 h-3 animate-spin" />
                          ) : (
                            <Wand2 className="w-3 h-3" />
                          )}
                          清理标记
                        </button>
                      )}
                      <button
                        type="button"
                        disabled={isBusy || isItemBusy}
                        onClick={() => handleSingleRetranslate(issue)}
                        className="px-2.5 py-1 text-xs font-mono font-bold bg-white text-black border border-black hover:bg-neutral-100 disabled:opacity-40 flex items-center gap-1"
                      >
                        {busyIssueId === issue.id ? (
                          <Loader2 className="w-3 h-3 animate-spin" />
                        ) : (
                          <Sparkles className="w-3 h-3" />
                        )}
                        重译此段
                      </button>
                      <button
                        type="button"
                        disabled={isItemBusy}
                        onClick={() => (isEditing ? setEditingIssueId(null) : handleStartEdit(issue))}
                        className="px-2.5 py-1 text-xs font-mono text-neutral-700 border border-neutral-300 hover:border-black hover:text-black flex items-center gap-1"
                      >
                        {isEditing ? <X className="w-3 h-3" /> : <Edit3 className="w-3 h-3" />}
                        {isEditing ? '取消' : '编辑'}
                      </button>
                      <button
                        type="button"
                        disabled={isItemBusy}
                        onClick={() => onIgnoreIssue(issue)}
                        className="px-2 py-1 text-xs font-mono text-neutral-500 border border-neutral-300 hover:border-black hover:text-black flex items-center gap-1"
                      >
                        <EyeOff className="w-3 h-3" />
                        忽略
                      </button>
                    </div>
                  </div>

                  {isEditing ? (
                    <div className="flex flex-col gap-2">
                      <textarea
                        value={editDraft}
                        onChange={(e) => setEditDraft(e.target.value)}
                        rows={4}
                        className="w-full border border-black p-2.5 text-sm leading-relaxed font-sans focus:outline-none"
                      />
                      <div className="flex justify-end gap-2">
                        <button
                          type="button"
                          onClick={() => setEditingIssueId(null)}
                          className="px-3 py-1 text-xs font-mono border border-neutral-300 text-neutral-600 hover:text-black"
                        >
                          取消
                        </button>
                        <button
                          type="button"
                          disabled={isItemBusy}
                          onClick={() => handleSaveEdit(issue)}
                          className="px-3 py-1 text-xs font-mono font-bold bg-black text-white hover:bg-neutral-800 disabled:opacity-40"
                        >
                          保存修改
                        </button>
                      </div>
                    </div>
                  ) : (
                    <div className="text-sm leading-relaxed text-neutral-900 whitespace-pre-wrap">
                      {renderHighlightedParagraph(issue.translatedParagraph, issue.matchedTerms)}
                    </div>
                  )}

                  {issue.kind === 'mixed_inline_word' && issue.matchedTerms.length > 0 && (
                    <div className="flex flex-wrap items-center gap-1.5 text-[11px] font-mono text-neutral-500">
                      <span>若属本书刻意保留词，可放行：</span>
                      {issue.matchedTerms.map((term) => (
                        <button
                          key={term}
                          type="button"
                          onClick={() => onIgnoreTerm(term)}
                          className="px-1.5 py-0.5 border border-neutral-300 bg-neutral-50 text-neutral-700 hover:border-black hover:text-black"
                        >
                          放行「{term}」
                        </button>
                      ))}
                    </div>
                  )}

                  {issue.sourceParagraph && (
                    <details className="text-xs font-mono text-neutral-600 bg-neutral-50 border border-neutral-200 p-2">
                      <summary className="cursor-pointer select-none font-bold text-neutral-700">
                        查看对应原文段落
                      </summary>
                      <p className="mt-2 whitespace-pre-wrap leading-relaxed font-sans text-neutral-700">
                        {issue.sourceParagraph}
                      </p>
                    </details>
                  )}
                </div>
              );
            })
          )}
        </div>

        {clearedIssues.length > 0 && (
          <details className="bg-white border border-neutral-300 p-4 text-xs">
            <summary className="cursor-pointer font-mono font-bold text-neutral-700 select-none">
              决策模型已自动放行 ({clearedIssues.length})
            </summary>
            <div className="mt-3 pt-3 border-t border-neutral-200 divide-y divide-neutral-100">
              {clearedIssues.map((item) => (
                <div
                  key={item.id}
                  className="py-2.5 flex flex-wrap items-start justify-between gap-3"
                >
                  <div className="space-y-1 min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2 font-mono">
                      <span className="font-bold text-black">
                        {item.chapterTitle} · 第 {item.paragraphIndex + 1} 段
                      </span>
                      {item.matchedTerms.length > 0 && (
                        <span className="px-1.5 py-0.5 bg-neutral-100 border border-neutral-200 text-neutral-700">
                          {item.matchedTerms.slice(0, 4).join('、')}
                        </span>
                      )}
                      {item.decisionReason && (
                        <span className="text-emerald-700">{item.decisionReason}</span>
                      )}
                      {item.decisionConfidence !== undefined && (
                        <span className="text-neutral-500">
                          ({Math.round(item.decisionConfidence * 100)}%)
                        </span>
                      )}
                    </div>
                    <p className="text-xs text-neutral-600 line-clamp-2">
                      {item.translatedParagraph}
                    </p>
                  </div>
                  {onRestoreClearedIssue && (
                    <button
                      type="button"
                      onClick={() => onRestoreClearedIssue(item)}
                      className="px-2.5 py-1 border border-neutral-300 hover:border-black bg-white text-black font-mono shrink-0"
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
