# Changelog

## 1.5.3 (2026-12-20)

- Codex 支持后台启动、更新进程交替和首次激活时恢复挂载，后台重开时保留前台焦点。
- Codex、Antigravity 和 Claude 共用升级状态、版本缓存和安装锁。升级时校验各后台实际加载的版本，任务记录仍按客户端独立保存。

## 1.5.2 (2026-12-15)

- **ChatGPT: sidebar rings for brand-new threads**: new ChatGPT sidebar rows expose a temporary `client-new-thread:` id while the real conversation UUID lives only in the row's React fiber, so rings/cards could bind to the wrong thread, analyze or source-locate failed. The Codex service now resolves the real `conversationId` from the fiber (Main World `Runtime.evaluate`), stores it on the row (`data-agent-things-thread-id` / `-source`), reconciles when it appears, rewrites pending requests to the UUID, and returns a clear “send a message first” error for truly uninitialized drafts. `projectGit`, `navigateSource` and `locate` also resolve the mapped id.
- **DSH installer tolerates Electron-managed profiles**: `dsh plugin add` fails with “managed exclusively by the Electron application” for DSH Desktop profiles. The installer now skips already-registered healthy `link:` profiles, recognises that error and reports `skippedProfiles` instead of aborting the remaining profiles, and only throws when nothing installed and no healthy profile exists. Uninstall also skips Electron-managed profiles.
- **Startup bridge reuse & first-run timeout**: freshly extracted bridge binaries can hit Gatekeeper/XProtect latency on first execution. `prepareStartup` reuses an existing byte-identical, executable, protocol-valid bridge instead of rewriting it each time (timeouts raised to 10s); the state-file lock prefers a hash-matching installed bridge copy and allows a 10 s claim timeout; the launchd update worker runs with `ProcessType: Standard`.

---

- **ChatGPT：新建会话也能显示进度环**：ChatGPT 新侧栏行给未初始化的会话的是临时 ID `client-new-thread:`，真实会话 UUID 只在行的 React fiber 里，导致进度环/卡片可能绑错会话，分析或来源定位失败。Codex 服务现在通过主世界 `Runtime.evaluate` 从 fiber 解析真实 `conversationId`，写到行的 `data-agent-things-thread-id` / `-source` 属性并在出现变化时重新对账，把请求里的临时 ID 改写成 UUID；对确实还没初始化的草稿给出明确的“请先发送一条消息”提示。`projectGit`、`navigateSource`、`locate` 同样使用映射后的 ID。
- **DSH 安装器兼容 Electron 托管的 profile**：对 DSH Desktop 的 profile，`dsh plugin add` 会报 “managed exclusively by the Electron application”。安装器现在会跳过已注册且健康的 `link:` profile，识别该错误并记录 `skippedProfiles` 而不是让其余 profile 安装中止，只有在所有 profile 都失败且没有健康实例时才抛出。卸载时同样跳过 Electron 托管 profile。
- **启动桥复用与首次运行超时**：新解压的桥二进制首次执行可能受 Gatekeeper/XProtect 扫描影响。`prepareStartup` 对内容一致、可执行且协议校验通过的已有桥直接复用（超时提升到 10 秒）；文件锁优先复用与捆绑桥哈希一致的已安装桥，claim 超时 10000ms；launchd 更新任务改为 `ProcessType: Standard`。

## 1.5.1 (2026-12-15)

- **DeepSeek Harness: failed analyses show a readable reason instead of `[object Object]`**: the shared session view exposes `analysis.error` as `{ code, message, retryable }`, but the DSH host forwarded it to the sidebar as `sidebarSession.analysisStatus.error` and the sidebar concatenated it into a string. The host now flattens it to a display-ready string, and the sidebar / Antigravity card tolerate object, string and empty errors.
- **DSH session summary and rings read the timeline correctly**: `timelineSummary` is an array, but the DSH host's `buildSessionSummaryItem` / `sessionPayload` and the web client's `applyDetailPayload` looked for `.pending` / `.latestStatus` / `.latestError` / `.stage` on it, so failed or running analyses were invisible in the summary. They now derive status, stage, error and timestamps from the last `source === 'analysis'` timeline entry.
- **Raw model failures are captured locally**: DSH analysis failures now write the original model error message, code and HTTP status to `<AgentThings data dir>/analysis-errors.log` (0600, rotated, credential-redacted) so a generic “check model configuration and network” hint can be diagnosed. Common DSH LLM error codes (`EMPTY_RESPONSE`, `ACCOUNT_SIGN_IN_REQUIRED`, `ACCOUNT_QUOTA`, `MODEL_UNSUPPORTED`, `CONTEXT_WINDOW_EXCEEDED`, …) now map to specific hints.

---

- **DeepSeek Harness：分析失败时显示可读原因，不再出现 `[object Object]`**：共享会话视图把 `analysis.error` 暴露为 `{ code, message, retryable }` 对象，但 DSH 宿主把它原样放进侧栏的 `analysisStatus.error`，侧栏又直接拼接进字符串。宿主现在将其压平为可直接显示的字符串；侧栏和 Antigravity 卡片同时兼容对象、字符串与空错误。
- **DSH 会话摘要与进度环正确读取时间线**：`timelineSummary` 实际是数组，而 DSH 宿主的 `buildSessionSummaryItem` / `sessionPayload` 以及 Web 客户端的 `applyDetailPayload` 却在它上面读取 `.pending` / `.latestStatus` / `.latestError` / `.stage`，导致失败或进行中的分析在摘要里不可见。现在改为从最后一条 `source === 'analysis'` 的时间线条目推导状态、阶段、错误与时间戳。
- **原始模型失败记录到本地**：DSH 分析失败时把模型原始错误消息、错误码与 HTTP 状态写入 `<AgentThings 数据目录>/analysis-errors.log`（0600、自动轮转、凭据脱敏），便于排查笼统的“请检查模型配置与网络连接”提示。常见 DSH LLM 错误码（`EMPTY_RESPONSE`、`ACCOUNT_SIGN_IN_REQUIRED`、`ACCOUNT_QUOTA`、`MODEL_UNSUPPORTED`、`CONTEXT_WINDOW_EXCEEDED` 等）现在会映射到更具体的提示。

## 1.5.0 (2026-12-06)

- **DeepSeek Harness: the row's running indicator no longer fights the ring**: `SessionNodeItem` renders `showStatus ? <SessionStatusDots/> : renderSlot('sidebar.session.row.leading')`, so while a Session is running the leading slot does not exist at all. The reconciler now falls back to the row's always-present leading cell, hides the host's `ongoing` dot and shows the ring there, and replaces the timestamp with a 14px clone of that dot.
- **Pending interaction outranks the ring**: DSH ranks `pendingInteraction` above `running`, so `warning` / `done` dots keep the leading cell and the ring only appears on hover or focus (`data-at-native-priority`).
- **Ending a turn restores the row**: hiding is written as an inline style React never undoes, so `restoreRow()` puts the timestamp back, drops the clone, clears the priority mark and un-hides the native dot — called both when the anchor returns and from the per-pass sweep.

---

- **DeepSeek Harness：进行中指示器不再和进度环抢位置**：`SessionNodeItem` 是 `showStatus ? <SessionStatusDots/> : renderSlot('sidebar.session.row.leading')`，会话进行中时前导槽根本不存在。reconcile 现在退回该行恒存的前导格，隐藏宿主的 `ongoing` 点、把环挂在那里，并用一个 14px 点的克隆替代时间戳。
- **待审批优先于进度环**：DSH 把 `pendingInteraction` 排在 `running` 之前，所以 `warning` / `done` 点保留前导格，环只在 hover / focus 时出现（`data-at-native-priority`）。
- **一轮结束会把行恢复原状**：隐藏是用内联样式写的、React 不会撤销，`restoreRow()` 负责还原时间、回收克隆、清除优先级标记、放回原生点——锚点回归时与每轮 sweep 各调一次。

## 1.4.4 (2026-12-06)

- **Per-harness data directories, no more cross-app paths**: Added `src/data-dir.cjs` as the single source for every data location (`AGENT_THINGS_DATA_DIR`, per-harness `AGENT_THINGS_*_DIR`, `AGENT_THINGS_HOST`) and rewired `i18n.cjs`, `npm-updates.cjs`, `launchd.cjs`, `codex-mcp-config.cjs`, `cli/setup-orchestrator.cjs`, `claude-inline-install.cjs` and `harnesses/deepseek/dsh-service.cjs` to use it. The DSH build resolves to `AgentThings/deepseek` and no longer touches `Application Support/CodexSessionStatus`; the Codex build keeps its historical location. Removed the last absolute user path from the shipped bundle.
- **Regression tests**: New `test/data-dir.test.cjs` covers precedence, per-platform defaults and host fallback; the npm-updates vm loader registers the new module, and the DSH installer probe no longer depends on a global `/tmp` path.
- **Sidebar rings are clickable again in ChatGPT**: The reserved leading area of a sidebar row computes `pointer-events: none` until it is hovered, so the injected ring inherited an inert hit area and clicks did nothing even though the listener was attached. `attachHost` now sets `pointer-events: auto` on the ring host and its shadow root, verified over CDP (`panels` goes 0 → 1 on click).

---

- **各 harness 独立数据目录，不再写入别家容器**：新增 `src/data-dir.cjs` 作为所有数据位置的唯一来源（`AGENT_THINGS_DATA_DIR`、各端 `AGENT_THINGS_*_DIR`、`AGENT_THINGS_HOST`），并让 `i18n.cjs`、`npm-updates.cjs`、`launchd.cjs`、`codex-mcp-config.cjs`、`cli/setup-orchestrator.cjs`、`claude-inline-install.cjs`、`harnesses/deepseek/dsh-service.cjs` 全部改走它。DSH 版本落到 `AgentThings/deepseek`，不再读写 `Application Support/CodexSessionStatus`；Codex 版本保持历史位置不动。发布产物中最后一处绝对用户路径已消失。
- **回归测试**：新增 `test/data-dir.test.cjs` 覆盖优先级、各平台默认目录与宿主回落；npm-updates 的 vm 加载器登记新模块，DSH 安装器探针不再依赖全局 `/tmp` 路径。
- **ChatGPT 侧栏圆环恢复可点**：侧栏行的前导区在未悬停时计算值是 `pointer-events: none`，注入的圆环继承了这块惰性命中区，监听器在、点击却没反应。`attachHost` 现在给宿主和 shadow root 都写 `pointer-events: auto`，并用 CDP 验证（点击后 `panels` 从 0 变 1）。

## 1.4.3 (2026-12-03)

- **Task short summaries are truncated instead of rejected**: `update_session_tasks` and analysis merges in `src/analysis-ledger.cjs` now measure each task `summary` by display width (Han characters, full-width symbols and emoji count 2; Latin letters, digits and half-width punctuation count 1) with a limit of 40 in Chinese (about 20 Han characters or 40 Latin characters) and 60 in English. Longer text is truncated with an ellipsis, a blank summary keeps the previous one, and the tool schema no longer declares a hard `maxLength`.
- **Validation errors are reported as they are**: Ledger validation failures on the manual write path now carry `INVALID_ARGUMENT`, so the real reason reaches the caller. Unclassified service errors report a new `INTERNAL_ERROR` without exposing raw text, and `HOST_UNAVAILABLE` ("Host connection unavailable") is kept for real connection failures such as `ECONNREFUSED`. Previously a 21-character summary surfaced as "Host connection unavailable; check plugin status".

---

- **任务短总结超长时自动截断，不再拒收**：`src/analysis-ledger.cjs` 对 `update_session_tasks` 与分析合并中的任务 `summary` 改按显示宽度计（汉字、全角符号与表情占 2，英文、数字与半角标点占 1），中文上限 40（约 20 个汉字或 40 个英文字符）、英文上限 60；超出部分截断并补省略号，空白短总结沿用原值，工具 Schema 不再声明硬性 `maxLength`。
- **校验失败如实报错**：手动写入路径的账本校验失败改带 `INVALID_ARGUMENT`，真实原因原样返回调用方；未分类的服务端异常改报新增的 `INTERNAL_ERROR`（不外泄原始文本），“宿主连接不可用”只在 `ECONNREFUSED` 等真实连接失败时出现。此前 21 个字符的短总结会被误报为“宿主连接不可用，请检查插件状态”。

## 1.4.2 (2026-12-03)

- **Claude Desktop `localhost:6665` debugger compatibility & WHATWG bad-port bypass**: Updated `src/harnesses/claude/claude-injector.cjs` to probe `6665`, `9229`, and dynamically discovered codesign-verified Claude loopback debugger ports while resetting `Enable Main Process Debugger*` menu items by prefix; replaced `fetch` and `undici` `WebSocket` on restricted loopback ports (`6665–6669`) in `src/cdp.cjs` with `node:http` and a zero-dependency RFC 6455 `LoopbackWebSocket` client so newer Claude Desktop builds attach and mount sidebar rings reliably.
- **Claude sidebar ring vertical centering fix**: Expanded `.status-slot-injected` height from `24px` to `28px` with flex centering (`align-items: center; justify-content: center`) in `src/harnesses/claude/claude-harness.js` to match the `28px` inner ring host and eliminate the `2px` downward offset relative to the selected row highlight.

---

- **适配新版 Claude Desktop `localhost:6665` 调试端口并绕过 WHATWG 禁口拦截**：优化 `src/harnesses/claude/claude-injector.cjs`，依次验签探测 `6665`、`9229` 及动态发现的本机回环调试端口，并按前缀复位 `Enable Main Process Debugger*` 菜单勾选状态；在 `src/cdp.cjs` 中将 `listTargets` 改为原生 `node:http`，并为 Node.js `undici` 拦截的 `6665–6669` 禁口段新增零依赖 RFC 6455 `LoopbackWebSocket` 客户端，修复新版 Claude Desktop 开启主进程调试器后无法挂载侧栏圆环的问题。
- **修复 Claude 侧栏圆环相对选中条垂直偏下未居中**：将 `src/harnesses/claude/claude-harness.js` 中 `.status-slot-injected` 高度由 `24px` 调整为 `28px` 并启用 Flex 居中对齐，与内部 `28px` 圆环宿主保持一致，消除相对灰色选中条 `2px` 的垂直下偏。

## 1.4.1 (2026-12-02)

- **ChatGPT (`com.openai.codex`) cold-start modal error fix**: Updated the macOS startup watcher (`src/startup/controller.cjs`, `src/startup/watch.cjs`) to wait for `com.openai.codex` startup critical-path completion markers in its per-PID launch log (with a 7 s conservative fallback when logs are absent and automatic skip on bootstrap failure) before sending `terminate()`, eliminating the "ChatGPT failed to start / RPC session was shut down by disposing the main stub" dialog on first launch.
- **Claude sidebar unread-row ring alignment fix**: Replaced static one-shot inline `paddingInlineStart` writes in `src/harnesses/claude/claude-harness.js` with declarative CSS rules driven by Claude's live `--df-row-px` and `--df-row-indent` variables (`data-agent-things-mounted="1"`), keeping ring-to-title spacing aligned across unread blue-dot transitions, `<button>`/`<a>` swaps, multi-level nesting, and inline rename mode.

---

- **修复新版 `ChatGPT.app` 首次启动弹窗报错**：优化 macOS 启动守卫（`src/startup/controller.cjs`、`src/startup/watch.cjs`），动态识别 `com.openai.codex` 并在发送退出重启前只读等待对应 PID 启动日志写入关键路径完成标记（无日志时按 7 秒保守窗口降级、启动已失败时自动跳过），彻底解决首次冷启动触发 `ChatGPT failed to start / RPC session was shut down by disposing the main stub` 阻塞弹窗的问题。
- **修复 Claude 侧栏未读蓝点行圆环错位重叠**：将 `src/harnesses/claude/claude-harness.js` 中的一次性静态内联 `paddingInlineStart` 改为基于 Claude 原生动态变量 `--df-row-px` + `--df-row-indent` 的声明式 CSS 规则，免疫未读蓝点切换、`<button>`/`<a>` 主按钮重建与多层嵌套缩进变化导致的圆环压字错位，并在行内重命名编辑态自动卸载避让。

## 1.4.0 (2026-12-01)

- **Cross-host transcript dehydration**: Added prefix-invariant Claude dehydration (retaining only the initial compact summary, replacing mid-session duplicate summaries, dropping pure interim subagent blurbs, and bounding message lengths), idempotent long Markdown table folding in shared `analysis-history.cjs`, and unified message length caps in Antigravity and DeepSeek Harness—cutting long-session analysis payload and latency dramatically without invalidating incremental checkpoints.
- **Claude sidebar title deduplication & icon-glyph cleanup**: Published clean local session titles via `syncSnapshot().sessionTitles`, stripped Unicode Private Use Area icon glyphs (such as `U+F003`) and zero-width characters before deduplication in `claude-harness.js`, and kept open popover headings synced in `session-status.js`.
- **OKtaMind instant Shadow DOM compact cards**: Replaced per-open `EmbeddedPage` iframe cold starts and fixed `240px` placeholders for sidebar popovers and `/things` cards with direct in-page Shadow DOM mounting via inlined `installCodexSessionStatus`, paired with hover/pointerDown `getCard` prefetch caching and instant first-frame rendering.
- **OKtaMind update checks & npm plugin distribution**: Enabled 1-hour cached and manual npm version checks (`agent-things/latest`) across OKtaMind popovers, `/things` cards, and the workbench sidebar with manual-upgrade-only notices (`canUpgrade: false`, no automatic self-upgrade); included `outputs/oktamind/session-progress/**/*` in the `agent-things` npm package with `"oktamindPlugin"` metadata for direct npm-based installation in OKtaMind.

---

- **全端长会话分析脱水优化**：实现 Claude 三层前缀不变脱水（仅保留首条前情摘要、中途重复 `/compact` 摘要占位折叠、过滤子代理纯过渡播报、收口单条长度），在公共清洗层（`analysis-history.cjs`）增加幂等长 Markdown 表格折叠，并统一收口 Antigravity 与 DeepSeek Harness 单条文本上限，在不破坏增量检查点的前提下大幅压缩体积与分析耗时。
- **Claude 侧栏标题去重与异常符号净化**：后端快照新增本地权威 `sessionTitles` 映射，前端 `claude-harness.js` 在去重前自动剔除 Unicode 私有使用区图标字形（如 `U+F003`）与零宽控制字符，`session-status.js` 同步实时更新浮层标题，彻底消除重复标题与末尾乱码符号。
- **OKtaMind 精简卡片直出 Shadow DOM 秒开**：移除侧栏圆环 Popover 与 `/things` 对话流卡片的 `EmbeddedPage`（iframe）冷启动及 `240px` 固定占位，改为内联 `installCodexSessionStatus` 在 `useLayoutEffect` 中直接挂载 Shadow DOM，结合悬停预取缓存与首帧即时渲染，实现零白屏、零高度跳变。
- **OKtaMind 版本检查更新与 npm 插件分发**：OKtaMind 精简卡片与右侧工作台面板接入对齐其他端的 1 小时缓存与手动「检查更新」（仅提示新版本与手动更新指引，不做自动升级）；同时将 `outputs/oktamind/session-progress/**/*` 正式纳入 `agent-things` npm 发布包并在 `package.json` 声明 `oktamindPlugin` 路径，支持 OKtaMind 通过 npm 安装与更新。

## 1.3.8 (2026-12-01)

- **Long-context analysis task-ID resilience**: Sanitized model-returned `knownTaskId` and `removedTaskIds` before ledger merge (`src/analysis-service.cjs`)—recovering slightly misquoted UUIDs by unique task title match, deduplicating repeated updates, resolving update-vs-remove collisions, and safely demoting unknown IDs to new tasks—so long-session updates never abort with "Conflicting task identifier".
- **Background updater & DSH `pnpm` PATH fix**: Augmented `launchd` updater `EnvironmentVariables.PATH` (`src/npm-updates.cjs`) and `buildDshExecEnv` (`src/harnesses/deepseek/dsh-installer.cjs`) with Homebrew, standard, and user `pnpm` locations, and cleared stale `failed` update state after successful manual setup (`src/cli/setup-orchestrator.cjs`).
- **Antigravity sidebar ring & light-mode fixes**: Selected the sidebar row's title container structurally and migrated any displaced slot (`antigravity-harness.js`) so third-party beam overlays never push the ring onto the title text; added CSS Color 4 `color(srgb ...)` and space-separated `rgb()` luminance parsing (`session-status.js`) so light themes no longer render dark popovers.

---

- **长会话分析任务标识容错**：在账本合并前增加任务 ID 安全归一化（`src/analysis-service.cjs`），支持抄错的 UUID 按唯一标题自动找回、同任务重复输出去重、更新与移除冲突消解及未知 ID 安全降级新建，避免长对话分析因偶发模型偏差报「任务标识冲突」。
- **后台自升级与 DSH `pnpm` 路径修复**：为 `launchd` 后台升级器与 DeepSeek Harness 插件安装器（`npm-updates.cjs`、`dsh-installer.cjs`）自动补齐 Homebrew、标准路径及用户级 `pnpm` 目录，并在手动同步安装提交成功后自动清理旧失败状态（`setup-orchestrator.cjs`）。
- **Antigravity 圆环防错位与浅色模式修复**：按 DOM 语义精准定位侧栏标题容器并自动迁回误挂槽位（`antigravity-harness.js`），避免第三方流光层插入后将圆环挤进居中链接与文字重叠；兼容 CSS Color 4 `color(srgb ...)` 与空格分隔 `rgb()` 背景亮度解析（`session-status.js`），修复浅色模式下浮层误判为深色的问题。

## 1.3.7 (2026-11-29)

- **OKtaMind session rings**: Selecting or hovering an untracked session shows an empty ring. Clicking it opens that session's progress card.
- **OKtaMind Git progress**: With a host that supplies the session workspace, Agent Things checks the local Git remote configuration and offers **Completed & pushed**. Automatic updates require all tasks to be done and evidence in the conversation that the current work was pushed.

---

- **OKtaMind 会话圆环**：选中或悬停在尚无进度记录的会话上，会显示空圆环。点击即可打开该会话的进度卡。
- **OKtaMind Git 进度**：宿主提供会话工作区后，插件会在本地检测 Git 远端配置，并显示「全部完成并已推送」。自动更新还要求任务全部完成，且对话中有当前改动已推送的依据。

## 1.3.6

- **Added OKtaMind support**: a native `session-progress` plugin for OKtaMind, built by `scripts/build-oktamind-plugin.cjs` into `outputs/oktamind/session-progress/` and `outputs/agent-things-oktamind.zip` (part of `npm run build:bundles`). It adds progress rings to session rows, a **Progress** tab in the workbench that embeds the shared sidebar, and an MCP server with tools to read, update and clear a session's progress. Changes made by the model are detected from the ledger file and pushed to the open page. The ledger is kept in the plugin's own data folder.
- **OKtaMind: six features on par with the other clients.** (1) Click a session-row ring to open a compact progress card in a popover; clicks never reach the row. (2) `/things` shows the card in the conversation without a model call. (3) The MCP tools and skill are unchanged. (4) Both cards have an **打开侧栏** button that opens the workbench card (`ctx.workbench.open`). (5) **更新进度** now runs for real: a background model (`ctx.sideAsk`, default the host's background chain, or a model pinned on the plugin settings page) reads the whole conversation and the result is written to the ledger like `update_session_tasks`; running and failed states are shown, and the old "paste a prompt into the composer" behaviour is removed. (6) Rings, popover and cards follow the host's light/dark mode and accent colour. Needs an OKtaMind build with the matching plugin APIs.
- **`/things` followed by a sentence goes to the model, in OKtaMind and Claude Code.** `/things` on its own still only shows the card. `/things 更新一下最新进度` shows the card at once and sends the sentence to the model with the progress skill, as the user's own message; the model updates the checklist through the MCP and the card refreshes when the write lands. The shortcut arguments (`analyze`, `0`-`100`, `done`, `clear`, `note …`) are gone: progress is adjusted on the card, and a sentence is no longer saved as the note (that used to overwrite the note with an instruction). OKtaMind needs a build with view-command forwarding; in Claude Code the sentence is submitted after the command returns, and waits for a running answer to finish.
- Also: a session whose first update failed is now announced to open pages (the ledger watcher used to look only at sessions with a record).

---

- **新增 OKtaMind 支持**：为 OKtaMind 提供原生 `session-progress` 插件，由 `scripts/build-oktamind-plugin.cjs` 构建到 `outputs/oktamind/session-progress/` 和 `outputs/agent-things-oktamind.zip`（包含在 `npm run build:bundles` 中）。包含会话列表进度圆环、嵌入共享侧栏的工作台「进度」标签页，以及用于读取、更新和清除会话进度的 MCP 服务；模型写入的变更通过监听账本文件检测并推送到已打开的页面。账本保存在插件自己的数据目录中。
- **OKtaMind 补齐六项功能**：（1）点击会话行圆环，在气泡里打开精简进度卡片，点击不会传到会话行；（2）`/things` 在会话里直接显示卡片，不调用模型；（3）MCP 工具与技能不变；（4）两处卡片都有「打开侧栏」按钮，调用 `ctx.workbench.open` 打开工作台卡片；（5）「更新进度」真正执行：由后台模型（`ctx.sideAsk`，默认宿主的后台候选链，或在插件设置页钉住的模型）读取整段对话，结果按 `update_session_tasks` 的规则写入账本，并显示进行中与失败状态，原先“往输入框塞提示词”的做法已移除；（6）圆环、气泡与卡片跟随宿主的深浅色与主题色。需要提供对应插件接口的 OKtaMind 版本。
- **OKtaMind 与 Claude Code 中，`/things` 后面跟一句话会发给模型**：只输入 `/things` 仍然只显示卡片；输入 `/things 更新一下最新进度` 会立即显示卡片，同时把这句话作为用户自己的消息、连同进度技能发给模型，模型通过 MCP 更新清单，写入后卡片自动刷新。快捷参数（`analyze`、`0`-`100`、`done`、`clear`、`note …`）已移除：进度在卡片上调整，这句话也不再被存成备注（以前会把一句指令覆盖成备注）。OKtaMind 需要支持命令转发的版本；Claude Code 中这句话在命令返回后再提交，模型正在回答时会等这一轮结束。
- 另外：首次更新就失败的会话现在也会通知已打开的页面（账本监听此前只看有记录的会话）。

## 1.3.5 (2026-11-21)

- **Fixed Antigravity client support**: Added a native cold-launch startup watcher (`--watch-startup`, `127.0.0.1:29222`) for `Antigravity.app` so recent Antigravity builds that only enable CDP via CLI flags cleanly quit and reopen with `--remote-debugging-port=29222` on normal Dock/Finder launches, restoring sidebar progress rings and message locate navigation alongside the Things pane and `/things` command; added `doctor` port diagnostics, setup restart prompts, and `autostart.json` opt-out (`~/.gemini/antigravity/session-status/autostart.json`).

---

- **修复了 Antigravity 客户端的支持**：为 `Antigravity.app` 接入原生冷启动守护（`--watch-startup`，默认调试端口 `127.0.0.1:29222`），解决新版 Antigravity 默认不再开放调试端口导致侧边栏进度圆环与定位跳转无法生效的问题；正常从 Dock/图标冷启动后自动完成正常退出并附带调试端口重开，并补齐 `doctor` 诊断、安装重开提示及 `~/.gemini/antigravity/session-status/autostart.json` 关闭开关。

## 1.3.4 (2026-11-20)

- **DeepSeek Harness (`dsh`) full integration**: Added native support for DeepSeek Harness (`dsh --profile web`) via the bundled Cordis package `packages/dsh-agent-things` (`agent-things-dsh`) and standalone stdio MCP server (`bin/dsh-mcp.cjs`), bringing left-sidebar progress rings, the `things` right-pane detail view, `/things` inline command cards, incremental AI task extraction, and local ledger persistence (`~/Library/Application Support/AgentThings/deepseek/manual-state.json`).
- **Task analysis model & reasoning selector in Plugin Manager**: Added the `plugins.bundle.config` slot (`ThingsAnalysisSettings`) using `@deepseek-ai/dsh-client-ui-primitives` (`MenuSurface`, `MenuGroup`, `SegmentedControl`, `Button`, `Tag`, `Input`) so users can pick any DeepSeek account, official API, or custom/third-party `dsh` model and reasoning level (`Off / Low / High / Max`, defaulting to `DeepSeek-V4.1-Flash · Low`), with automatic temporary fallback when a saved custom model becomes unavailable and responsive Refresh button sizing across narrow/mobile widths.
- **CLI, `doctor`, and upgrade parity**: Updated `agent-things` environment probing, `doctor` diagnostics, interactive wizard, `--help`, and `npm-updates` verification to check `dsh` Node `>= 24.9` compatibility, profile `link:` integrity, live bridge/ledger/model routing status, and bundle health.

---

- **新增 DeepSeek Harness（`dsh`）完整接入**：通过内置 Cordis 插件包 `packages/dsh-agent-things`（`agent-things-dsh`）与独立 MCP 入口 `bin/dsh-mcp.cjs`，为 `dsh --profile web` 带来会话列表进度圆环、右侧 `things` 任务面板、`/things` 对话内嵌卡片、增量 AI 任务整理与本地账本持久化（`~/Library/Application Support/AgentThings/deepseek/manual-state.json`）。
- **插件详情页「任务解析模型」与思考程度配置**：接入官方 `plugins.bundle.config` 配置槽位与 `@deepseek-ai/dsh-client-ui-primitives` 原生组件（`MenuSurface`、`SegmentedControl`、`Tag`、`Button` 等），支持读取当前全部可用模型（含 DeepSeek 账号、官方 API 与 `dsh` 自定义 API 模型），默认优选 `DeepSeek-V4.1-Flash · Low`；当原选自定义模型不可用时支持在设置页警示并临时回退到默认可用模型，且头部刷新按钮支持随容器宽度自动切换「刷新模型 / 刷新 / 仅图标」。
- **终端 CLI 与 `doctor` 检查对齐四端**：补全 `agent-things` 探针、`doctor` 诊断、交互向导、`--help` 与自升级校验对 DeepSeek Harness 的支持，涵盖 Node `>= 24.9` 兼容性校验、profile 挂载链接完整性检查、Web 桥接健康状态与解析模型路线展示。

## 1.3.3 (2026-11-17)

- **One-click updates & manual checks across every surface**: Added the `.app-update` banner (`Update available` / `Upgrade` / stage progress / retry / MCP reconnect hint) and wired `app-update-info` / `app-update-start` RPC proxying to both Antigravity inline `/things` cards (`src/antigravity-card.cjs`, `antigravity-harness.js`) and the Antigravity Things side panel (`things_board/main.mjs` & `index.html`).
- **Lightweight version footer with instant `Check updates`**: Added a subtle bottom `.version-bar` across the floating status panel, Codex MCP card, Antigravity inline card, Things side panel, and Claude Mod card/pane (`register.js`), powered by a shared `updateBannerState` helper (`ui-foundation.cjs`) that switches seamlessly into the upgrade banner when a newer version is found via `force: true`.
- **1-hour version cache & Claude alignment**: Reduced automatic npm check caching from 24 hours to 1 hour (`CHECK_INTERVAL_MS = 3600000` in `src/npm-updates.cjs`), forwarded `force` through `codex-card.cjs`, `codex-card-bridge.js`, and `claude-service.cjs`, and aligned Claude Mod hourly re-checks plus upgrade completion messages.

---

- **全端补齐「立即升级」与「检查更新」能力**：为 Antigravity 对话内 `/things` 卡片（`src/antigravity-card.cjs`、宿主代理 `antigravity-harness.js`）以及 Antigravity Things 侧边栏面板（`things_board/main.mjs`、`index.html`）完整接入 `app-update-info` / `app-update-start` 链路与底部升级条 UI。
- **底部轻量版本号栏 + 主动检查更新**：基于 `src/ui-foundation.cjs` 抽离的共享状态机 `updateBannerState`，在悬浮状态面板、Codex MCP 卡片、Antigravity 内联卡片、Things 侧边栏与 Claude 会话卡片/扩展面板统一新增极简 `.version-bar`（显示当前版本号 + `检查更新` 按钮）；平时克制不占空间，点击 `检查更新`（传 `force: true` 绕过缓存）若发现新版立即原地无缝切换为 `发现新版本 vX.Y.Z · 立即升级`。
- **缓存周期缩短为 1 小时 & Claude 插件对齐**：将后台自动检查 npm 版本的缓存窗口从 24 小时缩短为 1 小时（`src/npm-updates.cjs`）；补全 Codex MCP 卡片工具（`codex-card.cjs` / `codex-card-bridge.js`）与 Claude `inline` 接口的 `force` 参数透传，并对齐 Claude 插件的长会话周期检查、升级阶段与完成重连提示。

## 1.3.2 (2026-11-17)

- **Task titles displayed clearly across all panels**: Unified the floating status panel (`src/session-status.js`) and the Claude `/things` Mod card to display the full `task.title` before falling back to `task.summary`—matching Antigravity cards and preventing short status remarks from hiding what the task actually is.
- **Cleaner Claude transcript extraction**: Filtered out `isMeta` internal prompt injections, stripped leading Claude Code machine envelopes (`<system-reminder>`, `<task-notification>`, `<side-sessions-event>`, `<local-command-caveat>`, slash-command tags) across multi-part messages without losing user replies, and trimmed compaction resume boilerplate and raw `.jsonl` paths from compact summaries.
- **Tighter analysis prompts & schemas (`v5`)**: Added explicit field descriptions in `output.schema.json` and `output.en.schema.json`, tightened bilingual analysis rules so both `title` and short `summary` must name "action + target" rather than status/deferral notes, and bumped `versions.prompt` / `versions.schema` to `5` so existing sessions cleanly refresh on the next update.
- **Release CI fix**: Fixed `npm publish ./dist/*.tgz` path resolution in `.github/workflows/release.yml` for npm 11+.

---

- **三端统一优先展示完整任务标题**：将悬浮状态面板（`src/session-status.js`）与 Claude `/things` 对话内卡片统一为优先展示 `task.title`（无标题时再回退 `task.summary`），与 Antigravity 保持一致，避免“待定”“未做，待安排”等短批注盖住具体任务名称。
- **净化 Claude 会话清洗结构**：过滤 `isMeta` 内部系统注入消息，按消息分块剥离 Claude Code 前导机器信封（`<system-reminder>`、`<task-notification>`、`<side-sessions-event>`、`<local-command-caveat>` 及内置命令标签）且无损保留用户正文发言，并移除上下文压缩摘要首尾英文恢复套话与本地 `.jsonl` 路径。
- **加固分析提示词与 Schema 约束（`v5`）**：为中英文 Output Schema 补充 `title` 与 `summary` 字段职责说明，收紧提示词规则明确要求两者均须采用“动作 + 对象”短标题、严禁写入纯状态批注，并将规则版本升至 `5`，以便旧会话下次“更新进度”时同步纠正历史偏差。
- **发布工作流修复**：修复 `.github/workflows/release.yml` 在 npm 11+ 下缺少 `./` 前缀导致 `npm publish` 误判文件路径为仓库名的问题。

## 1.3.1 (2026-11-17)

- **Theme accent colors and UI polish**: Progress panels, inline `/things` cards, and the Antigravity side panel now follow each host client's active accent color (ChatGPT `--color-ring-primary`, Antigravity `customThemeSeeds`, and Claude Desktop Code's 32 Appearance themes across light and dark modes) with automatic foreground contrast protection. Refined button, progress slider, tooltip, and panel interaction transitions.
- **No light-mode first-frame flash**: Added pre-paint color-scheme initialization, immediate host theme sync, and fallback light rules across the floating panel, Codex MCP card, Antigravity inline card, and Things side panel (`--at-panel-bg`).
- **Faster `/things` and Antigravity card fixes**: Switched Antigravity `/things` hooks to a single-turn `ephemeralMessage` fast-path with duplicate-invocation guards and eager `render_things_card` registration across both `~/.gemini/antigravity/mcp_config.json` and `~/.gemini/config/mcp_config.json`; inline `/things` cards now auto-resize smoothly to full height, stay isolated when the Things side panel is open, sync manual edits/clears immediately into the inline card without waiting for SSE, and open the side panel without reloading when already mounted.
- **Claude Desktop i18n fix**: Bundled `ui-foundation` presentation data into Claude's host helper with an inline fallback and completed missing dictionary keys so labels switch cleanly between English and Simplified Chinese.

---

- **主题强调色联动与界面打磨**：状态面板、对话内 `/things` 卡片及 Antigravity Things 侧栏现自动跟随宿主客户端当前主题色（ChatGPT `--color-ring-primary`、Antigravity `customThemeSeeds` 与 Claude Desktop Code 的 32 套浅色/深色代码主题），并自动计算高对比度按钮前景色；同步优化按钮、进度滑块、提示浮层及面板交互动效。
- **消除浅色模式首帧闪烁**：为悬浮状态面板、Codex MCP 卡片、Antigravity 内联卡片与 Things 侧栏（修复 `--at-panel-bg` 拼写）加入渲染前配色初始化、同步 `<head>` 主题检测与浅色兜底样式。
- **Antigravity `/things` 提速与卡片/侧栏修复**：为 `/things` 接入单轮 `ephemeralMessage` 快速通道（带 `invocationNum` 防重入保护），并在 `~/.gemini/antigravity/mcp_config.json` 与 `~/.gemini/config/mcp_config.json` 中启用 `render_things_card` 的 `eager` 原生工具配置；修复内联卡片高度被宿主截断在 200px 的问题（自动撑开至完整高度）、修复侧栏与内联卡片共存隔离、修复在卡片内手动保存/清除进度时本地视图与侧边/SSE 同步竞态，并在侧栏已挂载时无重载复用打开。
- **Claude Desktop 双语修复**：在 Claude 宿主注入链中加载 `ui-foundation` 字典并提供内嵌兜底，补全缺失的多语言键名，修复切换中英文时局部文本回退或缺失的问题。

## 1.2.2 (2026-11-15)

- The npm package page now shows the English README; the Chinese README moved to `docs/README.zh-CN.md` and is linked from the top of the English one.
- Analysis tests no longer depend on ChatGPT.app being installed, and the browser check tolerates slower CI machines.

---

- npm 包页面改为显示英文 README；中文 README 移到 `docs/README.zh-CN.md`，英文 README 顶部有链接。
- 分析相关测试不再依赖本机安装 ChatGPT.app，界面浏览器检查适应较慢的 CI 机器。

## 1.2.1 (2026-11-14)

First public release. Agent Things is a session task progress plugin for ChatGPT, Antigravity and Claude Desktop.

- Progress rings in the session list open a status panel with manual records, model-organized tasks, completed and remaining tasks, links back to the source messages, and notes.
- The `npx agent-things` wizard lets you choose clients and installs the plugin runtime, background service, MCP tools and `/things` skills in one go; uninstalling keeps your ledger and backups.
- English and Chinese: the interface, the `/things` card, the skills and the model-written tasks follow the chosen language. The first install suggests the system language; switch with `setup --lang en|zh` or from the management menu, and existing tasks are rewritten in the new language at the next analysis.
- Checks npm for a new version once a day, with one-click updates from the panel and the management menu; updates run as a separate background job and wait for any running analysis to finish.
- ChatGPT startup handoff: the plugin asks the client to quit only once its window is ready, so an early request can't bypass the client's quit lifecycle; the handoff is kept while the client shuts down and the client reopens with the debugging port once it exits; if the client cancels the quit, the request is retried as long as there is no user input.

---

首个公开版本。Agent Things 是会话任务进度插件，支持 ChatGPT、Antigravity 与 Claude Desktop。

- 会话列表显示进度标记，点击打开状态面板：手动记录、模型整理任务、已完成与剩余任务、原文来源定位、备注。
- 通过 `npx agent-things` 向导选择客户端，统一安装插件运行时、后台服务、MCP 工具与 `/things` 技能；卸载保留账本与备份。
- 中英双语：界面、`/things` 卡片、技能和模型整理的任务跟随所选语言；首次安装按系统语言推荐，可用 `setup --lang zh|en` 或管理菜单切换，切换后已有任务在下次分析时改写为新语言。
- 每天检查 npm 新版本，面板与管理菜单可一键升级；升级在独立后台任务中执行，等待进行中的分析结束。
- ChatGPT 启动交接：等待客户端窗口就绪后才请求正常退出，避免启动早期请求绕过客户端退出流程；客户端收尾期间保留交接，退出后自动以调试端口重开；客户端取消退出时在无输入的情况下重试。
