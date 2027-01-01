export interface FootnoteNode {
  key: string; // Normalized "fileRelativePath#id"
  sourceFile: string; // File path relative to opfDir
  originalId: string; // Original DOM id attribute
  namespaceId?: string; // Chapter-scoped ID: "{chIndex}-{uniqueIndex}" (used as fn-{id} and __FN_REF_{id}__)
  label: string; // Display label or number
  html: string; // Cleaned HTML (backlinks stripped)
  plainText: string; // Plain text content
  paragraphs: string[]; // Individual paragraphs for multi-paragraph footnotes
  referencedByChapters: number[]; // Indices of chapters referencing this footnote
}

export type PageCategory =
  | 'copyright'
  | 'media_only'
  | 'toc'
  | 'footnote_source'
  | 'front_matter'
  | 'back_matter'
  | 'ambiguous'
  | 'content';

export type PageDisposition =
  | 'skip'
  | 'keep_original'
  | 'system_toc'
  | 'system_footnote_source'
  | 'translate';

export interface PageClassification {
  category: PageCategory;
  disposition: PageDisposition;
  reason: string;
  stage: 'local_rule' | 'lightweight_ai' | 'decision_model' | 'user_override';
  confidence: number;
  isSystemProtected?: boolean;
}

export interface Chapter {
  id: string;
  index: number; // Added for sorting persistence
  fileName: string;
  title: string;
  content: string; // HTML content
  markdown?: string; // Converted markdown
  slottedMarkdown?: string; // Markdown with __FN_REF_{id}__ slots
  translatedMarkdown?: string; // After AI
  translatedChunks?: string[]; // Intermediate translation chunks
  fallbackChunks?: number[]; // Indices of chunks that returned errors/empty
  proofreadMarkdown?: string; // After 2nd pass
  proofreadChunks?: string[]; // Intermediate proofread chunks
  fallbackProofreadChunks?: number[]; // Indices of chunks that returned errors/empty
  isSkippable?: boolean; // Pages to remove completely (Copyright, TOC, Title Page)
  isReference?: boolean; // Pages to keep but NOT translate (References, Notes)
  isTocPoint?: boolean; // Whether this file is an explicit entry in the original TOC
  isNavDocument?: boolean;
  isFootnoteSource?: boolean; // Standalone footnote file detected by FootnoteResolver
  isSystemProtected?: boolean; // Protected footnote source file (0-Offset placeholder on export)
  classification?: PageClassification; // Two-stage page classifier result
  internalizedFootnotes?: Record<string, FootnoteNode>; // Footnotes internalized into this chapter keyed by namespaceId
  translatedFootnotes?: Record<string, string>; // Translated footnotes keyed by namespaceId
  glossary?: string; // Cumulative glossary up to the end of this chapter
  chunkGlossaries?: string[]; // Glossary state after each chunk
}

export interface ProcessingLog {
  timestamp: number;
  message: string;
  type: 'info' | 'success' | 'error' | 'process';
}

export interface TokenUsage {
  promptTokens: number;
  cachedTokens: number;
  completionTokens: number;
  reasoningTokens: number;
  totalTokens: number;
}

export interface TokenUsageStats extends TokenUsage {
  requestCount: number;
}

export type BlockStyleRole =
  | 'h1'
  | 'h2'
  | 'h3'
  | 'h4'
  | 'kicker'
  | 'subtitle'
  | 'body'
  | 'quote'
  | 'epigraph'
  | 'verse'
  | 'attribution'
  | 'callout'
  | 'caption'
  | 'hanging'
  | 'meta'
  | 'divider'
  | 'ignore';

export type InlineStyleRole =
  | 'emphasis'
  | 'strong'
  | 'dropcap'
  | 'code'
  | 'ignore';

export type BookStyleRole = BlockStyleRole | InlineStyleRole;

export interface CssClassSemanticMapping {
  role: BookStyleRole;
  scope?: 'block' | 'inline';
  align?: 'left' | 'center' | 'right';
  weight?: 'bold';
  indent?: 'none';
}

export type BookStyleRoleMap = Record<string, CssClassSemanticMapping>;

export interface SessionState {
  status: AppStatus;
  config: AppConfig;
  progress: number;
  fileName: string;
  coverPath?: string;
  lastUpdated: number;
  opfPath?: string;
  opfDir?: string;
  cssFiles?: string[];
  cssContents?: string[];
  bookStyleRoles?: BookStyleRoleMap;
  bookStyleRolesAiDone?: boolean;
  tokenStats?: TokenUsageStats;
}

export enum AppStatus {
  IDLE = 'IDLE',
  PARSING = 'PARSING',
  TRANSLATING = 'TRANSLATING',
  PACKAGING = 'PACKAGING',
  COMPLETED = 'COMPLETED',
  ERROR = 'ERROR',
  PAUSED = 'PAUSED'
}

export type ReasoningEffort = 'default' | 'none' | 'minimal' | 'low' | 'medium' | 'high';

export type DecisionModelProvider = 'gemini-decision-2' | 'jev';

export interface DecisionModelConfig {
  enabled: boolean;
  provider: DecisionModelProvider;
  apiKey: string;
  modelName: string;
  baseUrl?: string;
}

export interface DecisionModelProfile {
  id: string;
  name: string;
  provider: DecisionModelProvider;
  baseUrl: string;
  apiKey: string;
  modelName: string;
  updatedAt: number;
}

export interface DecisionModelProfileStore {
  enabled: boolean;
  activeProfileId: string | null;
  profiles: DecisionModelProfile[];
}

export interface AppConfig {
  apiKey: string;
  baseUrl: string;
  modelName: string;
  reasoningEffort?: ReasoningEffort;
  
  sourceLanguage: string;
  additionalContext: string;
  
  enableProofreading: boolean;
  useRecommendedPrompts: boolean;
  smartSkip: boolean; // Toggle for skipping non-content pages
  enableGlossary: boolean; // Toggle for terminology system
  decisionModel?: DecisionModelConfig;
  defaultExportVersion?: ExportVersionOption;
}

export interface ApiProfile {
  id: string;
  name: string;
  baseUrl: string;
  apiKey: string;
  modelName: string;
  reasoningEffort?: ReasoningEffort;
  updatedAt: number;
}

export interface ApiProfileStore {
  activeProfileId: string | null;
  profiles: ApiProfile[];
}

export type BilingualMode = 'none' | 'target_only' | 'source_first' | 'target_first';

export type ExportVersionOption =
  | 'weread_none'
  | 'weread_source_first'
  | 'weread_target_first'
  | 'general_none'
  | 'general_source_first'
  | 'general_target_first'
  | 'all_zip';
