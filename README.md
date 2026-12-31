<div align="center">
  <img src="logo.svg" alt="TransLit Logo" width="84" />
  <h1>TransLit</h1>
  <p>纯前端 EPUB 电子书 AI 翻译、术语一致性控制与出版级排版工坊</p>

  [![Vite](https://img.shields.io/badge/Vite-6.x-646CFF.svg?style=flat-square&logo=vite)](https://vite.dev/)
  [![React](https://img.shields.io/badge/React-19.x-61DAFB.svg?style=flat-square&logo=react)](https://react.dev/)
  [![TypeScript](https://img.shields.io/badge/TypeScript-5.x-3178C6.svg?style=flat-square&logo=typescript)](https://www.typescriptlang.org/)
  [![Tailwind CSS](https://img.shields.io/badge/Tailwind_CSS-3.x-06B6D4.svg?style=flat-square&logo=tailwindcss)](https://tailwindcss.com/)
  ![License](https://img.shields.io/badge/License-MIT-black.svg?style=flat-square)
</div>

* [中文说明](#中文说明) | [English Description](#english-description)

---

# 中文说明

**TransLit** 是一款纯前端实现的 EPUB 电子书 AI 翻译与排版重构工具。整条解析、页面分类、脚注内化、翻译分包、术语联动、双语对齐与 EPUB 3 重新打包流程完全在浏览器本地完成，采用 **BYOK**（Bring Your Own Key）直连模式，无需自建中转后端即可保护书籍原文与隐私。

应用采用「首页上传页面 → 左右分屏工作台」两段式界面，承载「**翻译排版一遍过**」的完整流程，专注长篇非虚构、社科与文学著作的高保真中文翻译体验。

## 界面预览

| 双语对照与 EPUB 3 悬浮注脚气泡 | 译文单语书卷感实时排版预览 |
| :---: | :---: |
| ![双语对照与悬浮注脚气泡](docs/screenshots/studio-bilingual.png) | ![译文单语排版预览](docs/screenshots/studio-translation.png) |

| 双阶页面分类与章节目录管理 | 全书术语库表格编辑与联动同步 |
| :---: | :---: |
| ![章节目录与页面分类](docs/screenshots/studio-chapters.png) | ![全书术语库管理](docs/screenshots/studio-glossary.png) |

## 博客与设计思想

关于 TransLit 的开发思考与 AI 翻译演进记录，欢迎阅读作者的相关博客：
- [TransLit：AI 翻译电子书之我见](https://joffoo.pages.dev/2026/05/02/translit-ai-translation-ebook/)
- [TransLit：AI 翻译，多人一步](https://joffoo.pages.dev/2026/05/10/translit-evolution-two-step/)

## 核心特性

- **BYOK、多接口档案管理与推理强度配置**（[SettingsPanel.tsx](components/SettingsPanel.tsx) / [apiProfileService.ts](services/apiProfileService.ts) / [openAiTransport.ts](services/openAiTransport.ts)）
  - 支持在浏览器 `localStorage` 中管理多套 OpenAI 兼容接口档案，内置常用预设（OpenAI / DeepSeek / OpenRouter / Gemini），支持实时拉取可用模型列表、测试接口连通性与切换配置，重置书籍进度不会清除个人接口档案；支持配置 `reasoning_effort`（推理强度），若目标接口不支持该参数则自动降级重试。
  - 内置同源轻量 CORS 代理（`/__api_proxy`），同时支持本地 Vite 开发/预览中间件、Cloudflare Workers（[wrangler.jsonc](wrangler.jsonc) + [cloudflare/worker.ts](cloudflare/worker.ts)）与 Cloudflare Pages Functions（[functions/__api_proxy.ts](functions/__api_proxy.ts)），并自动兼容省略 `/v1` 的裸域名接口地址；本地 Vite 中间件自动感知环境变量代理（失败时回退直连），浏览器端在代理不可用或纯静态托管环境下自动回退浏览器直连。
- **原位 DOM 变异引擎与显式块编号协议**（[domMutationEngine.ts](services/domMutationEngine.ts) / [blockProtocol.ts](utils/blockProtocol.ts)）
  - **显式块编号协议**：发送模型前为每个提取出的 DOM 叶子块赋予 `[B1]`、`[B2]`……确定性编号并在传输层剥离前缀 `#`，避免与提示词规则冲突；回写前按编号严格重排还原原始顺序并将块内意外空行折叠为 `<br/>`，从协议层杜绝段落调换、章标题并入正文与双语错行，同时向下兼容无块编号标记的旧缓存；分片时强制标题不孤立，避免小标题被单独切在分片末尾。
  - **双向 XHTML 语法屏障**：直接在原 DOM 树上提取叶子块内容并原地回写，彻底替代传统有损的 HTML-Markdown 往返转换。输入侧剥离装饰性标签与非脚注回链、保留锚点并归一化强调/加粗/代码语义；输出侧抢救畸形标签、清洗属性中文引号、剥离非白名单 HTML 外壳标签并转义正文特殊字符。
  - **容错对齐与编码哨兵**：支持单换行列表/小标题边界恢复、动态对齐合并块隐藏、相邻标题/正文倒挂兜底，以及 `\uFFFD` 编码乱码字符检测预警。
  - 预览工坊通过独立组件 [EpubFinishedPreview.tsx](components/EpubFinishedPreview.tsx) 在 `sandbox="allow-same-origin"` 隔离沙箱 `iframe` 中实时渲染成书排版与交互式注脚浮窗。
- **跨文件注脚内化、EPUB 3 原生弹注与目录同步**（[footnoteResolver.ts](services/footnoteResolver.ts) / [footnotePool.ts](services/footnotePool.ts) / [epubService.ts](services/epubService.ts)）
  - **拓扑扫描与内化**：全书解包即时扫描跨文件与同页注脚，按章节命名空间克隆内化至正文章节，支持多段落注脚完整边界提取与清理；被抽空的独立注脚文件改写为 0-Offset 合规占位页，避免破坏 `content.opf` 与 `toc.ncx` / `nav.xhtml` 结构。
  - **双通道槽位与四级容错**：引用角标封装为不可变槽位 `__FN_REF_{id}__`，正文与待译脚注同车并发翻译，支持上下文引用去重缓存、四级容错回填、中文六角括号 `〔1〕` 与 `（脚注 1）` 内联还原及同行连排泄漏注释剥离；导出时写入标准 `<aside epub:type="footnote">` 并进行严格 XML 转义，在微信读书、Apple Books 等现代阅读器中可直接唤起原地浮窗气泡。
  - **目录翻译同步与线性阅读流优化**：导出时自动将译后章节标题同步写入 `toc.ncx` 与 EPUB 3 `nav.xhtml`，并将原书内嵌目录页在 spine 中标记为 `linear="no"`，让阅读器在正序翻页时跳过未译的冗余目录页。
- **原书语种自动检测与双阶页面分类**（[languageDetectionService.ts](services/languageDetectionService.ts) / [pageClassifier.ts](services/pageClassifier.ts)）
  - 基于 `franc-min` 结合 OPF `<dc:language>` 自动识别原书语言（同时剥离内部占位符防止干扰统计），并自动将语言名称本地化嵌入提示词。
  - **双阶分类器**：阶段一基于本地规则毫秒级识别版权页/推广页（跳过）、纯图封面（保持原文）、目录及注脚源文件（锁定保护）；阶段二仅对边缘过渡页以受限并发轻量模型裁决，且严格尊重用户手动覆盖结果。
- **辅助决策模型与智能跳页**（[decisionModelService.ts](services/decisionModelService.ts)）
  - 支持多档案管理、内置预设（Google Decision 2 / TypeSafe JEV / OpenRouter JEV）与连通性测试；支持 Gemini `generativelanguage` decisions 端点（密钥经同源代理以 `X-Goog-Api-Key` 头透传）与 JEV 协议，单次请求可批量下发最多 100 道选择题/布尔题并返回选项概率与置信度。
  - 开启「**智能跳页**」后，导入阶段即由决策模型完成全书页面智能分类（跳过 / 参考 / 翻译），失败自动回退本地轻量分类；用户手动改判结果始终优先。
- **按需样式分类、无色自适应中文排版与公式渲染**（[styleClassifier.ts](services/styleClassifier.ts) / [epubTypography.ts](services/epubTypography.ts) / [mathSvgService.ts](services/mathSvgService.ts) / [epubService.ts](services/epubService.ts)）
  - **1-Shot AI CSS 语义样式分类**：导入 EPUB 与恢复会话零 token 消耗；仅在用户点击「**开始翻译**」后按需执行一次全书 1-Shot AI 语义分类（辅以本地零 token 确定性兜底），将类名映射为 17 种块级角色（`h1`–`h4`、`kicker`、`subtitle`、`body`、`quote`、`epigraph`、`verse`、`attribution`、`callout`、`caption`、`hanging`、`meta`、`divider`、`ignore`）与 5 种行内角色（`emphasis`、`strong`、`dropcap`、`code`、`ignore`），并结合行首标记识别悬挂缩进。
  - **无色自适应中文排版 CSS**：零硬编码色值，全面继承阅读器文字与背景色，适配日间/护眼/深色主题；允许阅读器自定义正文字体并保留楷体等语义角色；中和西文首字下沉、隔离数据表格与列表、抑制手工编号列表的重复序号（避免 `1. 1.`），同时保留原书 CSS 间距占位；遇到无自带样式表的原生 EPUB 时，自动生成 `translit.css` 并挂载到清单与章节 `<head>`。
  - **高兼容数学公式渲染**：使用 `mathjax-full` 将 LaTeX 公式及 EPUB 中已有的 `<math>`（MathML）节点统一渲染为内联 SVG 以适配各类电子书阅读器；若 MathJax 渲染失败则自动回退为 KaTeX MathML，并对货币金额（如 `$10 and $20`）提供防误匹配保护。
  - **6 种导出变体**：一键导出或打包全部 6 个版本（**纯译文** / **双语原文在前** / **双语译文在前** × **微信读书专版** / **通用电子版**），保证 `mimetype` 作为 ZIP 首个未压缩条目并保留既有 OPF 元数据属性。
- **互斥翻译策略与持久化断点续传**（[geminiService.ts](services/geminiService.ts) / [persistenceService.ts](services/persistenceService.ts)）
  - **Lit 单步精译与两步翻译**：默认采用 Lit 单 Pass 精译模式（内置推荐提示词），可选高精双阶段模式（初译 + 审校润色），UI 开关互斥避免策略冲突。
  - **全自动断点续传**：章节正文、图片资产、运行日志、术语库与注脚池实时写入浏览器 `IndexedDB`，配置改动亦会防抖持久化。
- **SSE 流式调用与统一传输层**（[openAiTransport.ts](services/openAiTransport.ts)）
  - 翻译调用优先走 `chat/completions` SSE 流式输出，并回传分片 token 用量统计；对不支持流式的接口自动回退普通 JSON 响应。
- **两级术语库架构、缓存友好排序与章节联动**（[glossaryUtils.ts](utils/glossaryUtils.ts) / [bookTranslationSession.ts](services/bookTranslationSession.ts)）
  - 翻译过程中自动增量抽取并按后文语境智能过滤冗余术语，采用**两级核心/分片术语架构**与静默漂移审计保证全书译名一致；词条按出现顺序追加（append-only）排列，友好配合大模型提示词前缀缓存（Prefix Caching）。
  - 表格视图支持原位编辑、重命名冲突检测、搜索筛选与一键「**联动已译章节**」批量回写；变更后不会强制弹窗下载，可随时按需点击导出最新版。
- **翻译后质量审计与批量修复**（[translationQualityAudit.ts](services/translationQualityAudit.ts) / [QualityAuditPanel.tsx](components/QualityAuditPanel.tsx)）
  - 本地规则初筛四类问题：**协议标签泄漏**、**行内中外文混杂**、**疑似未译段落**与**乱码字符**（支持自动可清理项一键修复）。
  - 配置辅助决策模型后自动复核并放行合理误报（术语、专名等），支持单条重译、批量重译与原位手动编辑，忽略词条与忽略问题均持久化保存。

## 本地开发与测试

### 前提条件
- 本地安装 [Node.js](https://nodejs.org/)（推荐 v18+）

### 1. 安装依赖
```bash
npm install
```

### 2. 启动开发服务器
```bash
npm run dev
```
启动后在浏览器访问 `http://127.0.0.1:3000` 即可。所有接口密钥与偏好设置均位于页面右上角的设置抽屉（「**API 接口**」/「**翻译偏好**」标签页），可从首页上传页面或工作台顶栏随时打开并保存于浏览器本地，无需手工编写环境变量文件。

### 3. 类型检查、测试、CLI 审计与生产构建
```bash
npm run lint    # TypeScript 严格检查（含未使用变量与参数检查）
npm test        # 运行全套自包含核心单元测试（22 项测试）
npm run cli     # 命令行质量审计与翻译工具（sample / inspect / classify-styles / render --strict / translate）
npm run build   # 分包打包生成 dist/
```

## 项目目录结构

```text
TransLit/
├── cloudflare/
│   └── worker.ts                   # Cloudflare Workers 同源 CORS 代理与错误透传入口
├── functions/
│   └── __api_proxy.ts              # Cloudflare Pages Functions 同源 CORS 代理入口
├── components/
│   ├── EpubFinishedPreview.tsx     # 沙箱隔离 iframe 预览与交互式脚注浮窗组件
│   ├── FileUpload.tsx              # EPUB 拖拽上传与进度交互组件
│   ├── LandingAtelier.tsx          # 首页上传页面（配置摘要与设置抽屉入口）
│   ├── QualityAuditPanel.tsx       # 翻译后质量审计面板（初筛、决策模型复核与批量修复）
│   └── SettingsPanel.tsx           # 多 API Profile、决策模型、语种选择与翻译策略抽屉面板
├── scripts/
│   └── translit-cli.ts             # CLI 抽样、结构检查、样式分类、严格渲染审计与翻译工具
├── services/
│   ├── apiProfileService.ts        # Multi-API 档案存储、决策模型配置与旧版迁移
│   ├── bookTranslationSession.ts   # 模块化整书翻译会话编排（分类、分片、术语与审计联动）
│   ├── decisionModelService.ts     # 辅助决策模型客户端（Gemini decisions / JEV 协议）
│   ├── domMutationEngine.ts        # 原位 DOM 变异引擎、双向 XHTML 语法屏障与容错对齐
│   ├── epubService.ts              # EPUB 解析、NCX/NAV 目录翻译同步、EPUB 3 打包与排版/公式渲染协调
│   ├── epubTypography.ts           # 无色自适应中文排版 CSS、首字下沉中和与列表/引文规则
│   ├── footnotePool.ts             # 槽位封装、双通道切片、六角括号/泄漏注释处理与四级容错
│   ├── footnoteResolver.ts         # 跨文件/同页注脚拓扑解析与 0-Offset 占位生成
│   ├── geminiService.ts            # 翻译调用编排、标题不孤立分包与乱码预警
│   ├── languageDetectionService.ts # franc-min 文本与 OPF 元数据原书语种识别
│   ├── mathSvgService.ts           # 基于 mathjax-full 的 LaTeX / MathML 转内联 SVG 渲染服务
│   ├── openAiTransport.ts          # OpenAI 兼容统一传输层（SSE 流式、推理强度降级与代理回退）
│   ├── pageClassifier.ts           # 双阶页面智能分类器（本地规则 + 决策模型/受限并发 AI）
│   ├── persistenceService.ts       # IndexedDB 会话、章节、图片、日志与术语库持久化
│   ├── styleClassifier.ts          # 全书 CSS 普查、零 token 本地兜底与按需 1-Shot AI 语义样式分类
│   └── translationQualityAudit.ts  # 翻译后本地规则质量审计与决策模型批量复核
├── utils/
│   ├── blockProtocol.ts            # 显式块编号协议（[B1]/[B2]... 编解码、# 剥离与顺序重排）
│   ├── chapterUtils.ts             # 章节跳过、仅参考与注脚源判定工具
│   ├── domAdapter.ts               # 浏览器原生 DOM 与 Node/jsdom 双端 XML/HTML 适配器
│   ├── glossaryUtils.ts            # 两级术语表解析、先后顺序维护、语境去重与安全联动回写
│   └── htmlStructure.ts            # HTML 块级/叶子标签、非翻译子树与空占位元素结构定义
├── tests/
│   ├── run_all.ts                  # 一键运行 22 项核心非 UI 测试入口
│   └── verify_*.ts                 # 单元测试（决策模型、质量审计、样式分类、公式渲染、目录同步等）与 Playwright UI 测试
├── docs/
│   ├── screenshots/                # README 高清界面演示截图
│   └── adr/                        # 架构决策记录
├── App.tsx                         # 主控工作台、按需 1-Shot 样式分类与打包编排入口
├── prompts.ts                      # 一步/两步翻译提示词、块编号铁律与术语提取规则
├── types.ts                        # 全局 TypeScript 数据结构定义
├── logo.svg                        # 极简几何矢量 Logo
├── vite.config.ts                  # Vite 构建分包与支持环境代理感知的本地 CORS 调试代理
├── wrangler.jsonc                  # Cloudflare Workers 静态资产与路由配置
└── package.json                    # 项目依赖与 npm scripts 定义
```

---

# English Description

**TransLit** is a pure client-side **AI translation and typesetting studio for EPUB e-books**. Parsing, page classification, cross-file footnote internalization, chunked translation, terminology alignment, bilingual weaving, and EPUB 3 packaging all run locally in the browser using the **BYOK** (Bring Your Own Key) model—no backend relay server is required.

The interface follows a two-stage workflow—an upload landing page up front, followed by a split-screen workbench with an expandable chapter rail—designed to deliver high-fidelity Chinese translations and publication-ready typography in a single streamlined pass.

## Studio Screenshots

| Bilingual Preview & Footnote Popover | Monolingual Heti Chinese Preview |
| :---: | :---: |
| ![Bilingual Preview with Footnote Popover](docs/screenshots/studio-bilingual.png) | ![Monolingual Chinese Preview](docs/screenshots/studio-translation.png) |

| Two-Stage Page Classification & Chapters | Structured Glossary Management & Sync |
| :---: | :---: |
| ![Chapters Directory](docs/screenshots/studio-chapters.png) | ![Glossary Manager](docs/screenshots/studio-glossary.png) |

## Blogs & Design Philosophy

For design background and translation engineering notes (in Chinese):
- [TransLit: My Take on AI Translation of E-books](https://joffoo.pages.dev/2026/05/02/translit-ai-translation-ebook/)
- [TransLit: AI Translation, One Step Ahead](https://joffoo.pages.dev/2026/05/10/translit-evolution-two-step/)

## Key Features

- **BYOK, Multi-API Profiles & Reasoning Effort** ([SettingsPanel.tsx](components/SettingsPanel.tsx) / [apiProfileService.ts](services/apiProfileService.ts) / [openAiTransport.ts](services/openAiTransport.ts))
  - Manage multiple OpenAI-compatible API profiles in `localStorage` with built-in presets (OpenAI / DeepSeek / OpenRouter / Gemini), live model fetching, connectivity testing, and profile switching without clearing your saved profiles when resetting book progress. Supports configuring `reasoning_effort` with automatic fallback retry when an endpoint rejects the parameter.
  - Includes a built-in same-origin CORS proxy (`/__api_proxy`) across Vite dev/preview, Cloudflare Workers ([wrangler.jsonc](wrangler.jsonc) + [cloudflare/worker.ts](cloudflare/worker.ts)), and Cloudflare Pages Functions ([functions/__api_proxy.ts](functions/__api_proxy.ts)), with automatic `/v1` path fallback for bare domain URLs. Local Vite middleware detects `HTTP_PROXY`/`HTTPS_PROXY` automatically and falls back to direct connection on error; the browser transport also falls back to direct fetch on proxy failures or static-only hosts.
- **In-Place DOM Mutation & Explicit Block-ID Wire Protocol** ([domMutationEngine.ts](services/domMutationEngine.ts) / [blockProtocol.ts](utils/blockProtocol.ts))
  - **Explicit Block-ID Wire Protocol**: Assigns deterministic `[B1]`, `[B2]`, ... prefixes to each extracted DOM leaf block (stripping leading `#` on the wire to avoid conflicts with prompt rules), strictly reorders translated blocks back to `1..K` before write-back, folds accidental intra-block blank lines into `<br/>`, enforces heading non-isolation during chunking, and remains compatible with legacy caches without block-ID markers.
  - **Bidirectional XHTML Syntax Barrier**: Extracts and writes back directly on the original DOM tree instead of lossy HTML-to-Markdown roundtrips. Input extraction strips decorative spans and non-footnote backlinks while preserving anchors and normalizing emphasis/bold/code semantics; output sanitization rescues malformed tags, cleans Chinese quotes inside attributes, strips non-whitelisted HTML shell tags, and escapes literal special characters.
  - **Resilient Alignment & Garble Guard**: Supports single-newline list/subheading boundary recovery, dynamic alignment hiding for merged blocks, adjacent heading/body swap safeguards, and `\uFFFD` replacement-character warnings.
  - [EpubFinishedPreview.tsx](components/EpubFinishedPreview.tsx) renders chapters inside an isolated `sandbox="allow-same-origin"` `iframe` with interactive footnote popovers.
- **Cross-File Footnote Internalization, EPUB 3 Popups & TOC Sync** ([footnoteResolver.ts](services/footnoteResolver.ts) / [footnotePool.ts](services/footnotePool.ts) / [epubService.ts](services/epubService.ts))
  - `FootnoteResolver` scans cross-file and same-page footnotes globally, clones multi-paragraph notes into chapters with per-chapter namespaces, and rewrites drained standalone note files into 0-Offset placeholders so `content.opf` and `toc.ncx` / `nav.xhtml` remain intact.
  - `FootnotePool` seals citations in opaque `__FN_REF_{id}__` slots with 4-level fallback recovery, restores inline notations such as `〔1〕` and `（脚注 1）`, strips leaked inline definitions on the same line, and emits XML-escaped `<aside epub:type="footnote">` popups compatible with WeChat Read and Apple Books.
  - **TOC Translation Sync & Reading Flow Optimization**: Automatically synchronizes translated chapter titles into both `toc.ncx` and EPUB 3 `nav.xhtml`, and marks original inline TOC pages as `linear="no"` in the spine so readers skip redundant untranslated TOC pages in the reading flow.
- **Language Auto-Detection & Two-Stage Page Classifier** ([languageDetectionService.ts](services/languageDetectionService.ts) / [pageClassifier.ts](services/pageClassifier.ts))
  - Automatically identifies the source language via `franc-min` (stripping internal slot tokens so short chapters are not biased) with OPF `<dc:language>` fallback.
  - `PageClassifier` applies instant local heuristics (skipping copyright/promo pages, keeping media-only covers untouched, locking footnote source files) and bounded-concurrency lightweight AI verdicts for ambiguous transition pages; manual user overrides always win.
- **Auxiliary Decision Model & Smart Skip** ([decisionModelService.ts](services/decisionModelService.ts))
  - Supports multi-profile management, built-in presets (Google Decision 2 / TypeSafe JEV / OpenRouter JEV), and connectivity testing; supports the Gemini `generativelanguage` decisions endpoint (API key forwarded via same-origin proxy `X-Goog-Api-Key`) and the JEV protocol, batching up to 100 choice/boolean questions per request with option probabilities and confidence.
  - With **Smart Skip** enabled, the decision model classifies every page (skip / reference / translate) at import time, automatically falling back to local lightweight classification on failure; manual overrides always take precedence.
- **On-Demand Style Classification, Monochrome Adaptive Typography & Math Rendering** ([styleClassifier.ts](services/styleClassifier.ts) / [epubTypography.ts](services/epubTypography.ts) / [mathSvgService.ts](services/mathSvgService.ts) / [epubService.ts](services/epubService.ts))
  - **1-Shot AI Style Classifier**: Consumes zero tokens on EPUB import or session resume; runs an on-demand 1-Shot AI classification when translation starts (backed by a zero-token deterministic local baseline), mapping CSS classes to 17 block roles (`h1`–`h4`, `kicker`, `subtitle`, `body`, `quote`, `epigraph`, `verse`, `attribution`, `callout`, `caption`, `hanging`, `meta`, `divider`, `ignore`) and 5 inline roles (`emphasis`, `strong`, `dropcap`, `code`, `ignore`), plus leading-marker detection for hanging indents.
  - **Adaptive Chinese Typography CSS**: Uses zero hardcoded colors so reader day/sepia/dark themes work seamlessly, allows reader custom body fonts while preserving semantic KaiTi roles, neutralizes Western dropcaps, isolates data tables and lists, suppresses duplicate reader numbering on manually numbered lists, preserves original indent spacing, and auto-generates `translit.css` when an EPUB lacks stylesheets.
  - **Math Rendering**: Uses `mathjax-full` to render both LaTeX formulas and existing EPUB `<math>` (MathML) elements into inline SVG for broad e-reader compatibility, falling back to KaTeX MathML if MathJax rendering fails, while guarding currency amounts (e.g., `$10 and $20`) against false math matching.
  - **6 Export Editions**: Exports any single variant or all 6 editions in a bundle (**Monolingual** / **Bilingual Source-First** / **Bilingual Target-First** × **WeChat Read Edition** / **Universal Edition**), ensuring `mimetype` is written as the first uncompressed ZIP entry while preserving existing OPF metadata attributes.
- **Translation Strategies & Resumable Persistence** ([geminiService.ts](services/geminiService.ts) / [persistenceService.ts](services/persistenceService.ts))
  - **Lit Single-Pass vs. Two-Step Proofreading**: Defaults to the Lit single-pass literary translation mode with a curated built-in prompt, with an optional high-precision two-step mode (draft translation + proofreading/polishing) controlled via mutually exclusive switches.
  - **Resumable Persistence**: Saves chapters, extracted images, token statistics, console logs, glossary entries, footnote pool state, and debounced configuration updates automatically in `IndexedDB`.
- **SSE Streaming & Unified Transport Layer** ([openAiTransport.ts](services/openAiTransport.ts))
  - Translation calls prefer `chat/completions` SSE streaming with per-chunk token usage statistics, falling back to plain JSON responses for endpoints without streaming support.
- **Tiered Glossary Architecture, Cache-Friendly Ordering & Chapter Sync** ([glossaryUtils.ts](utils/glossaryUtils.ts) / [bookTranslationSession.ts](services/bookTranslationSession.ts))
  - Incrementally extracts terminology during translation with context-aware posterior filtering, backed by a **two-tier core/chunk glossary architecture** and silent-drift auditing. Entries follow chronological append-only ordering to stay friendly to LLM prompt prefix caching.
  - Supports inline glossary editing with rename collision checks and one-click cascading replacement back into translated chapters without forcing export popups.
- **Post-Translation Quality Audit & Batch Repair** ([translationQualityAudit.ts](services/translationQualityAudit.ts) / [QualityAuditPanel.tsx](components/QualityAuditPanel.tsx))
  - Local heuristics screen four issue kinds: protocol tag leaks, mixed inline foreign words, suspected untranslated segments, and corrupted characters (auto-cleanable items can be fixed with one click).
  - When a decision model is configured, it re-verifies findings and auto-clears legitimate false positives (terms, proper nouns); supports single-issue and batch retranslation plus in-place manual edits, with ignored terms and issues persisted.

## Local Development & Verification

### Prerequisites
- [Node.js](https://nodejs.org/) v18+

### Setup & Commands
```bash
npm install       # Install dependencies
npm run dev       # Start local dev server at http://127.0.0.1:3000
npm run lint      # Run TypeScript check (noUnusedLocals + noUnusedParameters)
npm test          # Execute self-contained verification suite (22 suites)
npm run cli       # Run CLI audit & translation tool (sample / inspect / classify-styles / render --strict / translate)
npm run build     # Build production bundle into dist/
```

Configure API keys and preferences in the top-right Settings drawer (`API 接口` / `翻译偏好` tabs), accessible from both the landing upload page and the workbench header—saved locally in your browser without needing `.env` files.

---

## License

This project is open source under the MIT License.
