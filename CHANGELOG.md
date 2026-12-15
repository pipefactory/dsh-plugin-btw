# Changelog

本文件记录 `dsh-plugin-btw`（随问）所有值得注意的变化。格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循语义化版本。

分类固定、顺序固定：**需动作 → 新增 → 变更 → 弃用 → 移除 → 修复 → 安全**。每条写「什么条件下、谁能观察到、变化多大」，一行一件事，不写「若干修复」。

本仓库的版本以 git tag `vX.Y.Z` 标记，完整发版记录在运营仓库的 `releases/` 下；`0.4.26` 的日期是**入库日**，不是上游发版日。更早版本的变化见文末「沿革」。

## [0.13.0] - 2026-12-15

在主对话消息区选中文字，宿主选区胶囊现在多一个「随问」：只回填草稿，不自动发送。入口只在提供 `conversation.chat.selection-actions` 公开子槽的宿主出现（DSH 0.3.0-rc.2 验证）；旧宿主没有入口，其余功能不变。

### 需动作

- 仅客户端半改动；从 0.12.0 升级刷新页面即可，不需要重启 `dsh web`。DSH 0.2.2-rc.5 没有 `conversation.chat.selection-actions` 子槽，升级插件后主对话选区不出现「随问」，原有 `/btw`、卡片与卡片「追问」不受影响（旧宿主这一入口未单独实测，等待式子槽注册不调用私有 DOM）。
- 「随问」只在宿主给出选区胶囊的会话出现：已显示的用户消息、已定稿的助手正文/推理区可选中；工具调用与结果、注入上下文、流式或被中断的助手文字、Markdown 控件不参与。不自动发送：点它只回填，按回车才发请求。

### 新增

- 主对话选区随问：主对话消息区（含右侧栏打开的会话）选中文字 → 宿主选区胶囊在「引用文本」之后多出「随问」；点击后胶囊与选区收起，该会话自己的输入框出现 `/随问` 命令胶囊 + 所选文字，焦点在文字末尾，**不自动发送**；改字/追加后回车走现有 `/api/btw.ask`，主对话与会话日志不新增内容。多行/代码/表格/公式选区沿用宿主可见文字投影（不含隐藏 MathML、`sr-only`、复制按钮）；超长选区不截断。
- 忙输入框拒绝提示：已有草稿、挂着附件或正在发送时拒绝并保留选区与胶囊；用宿主 `Toast` 样式在顶部显示原因（约 4 秒消退，不抢焦点），不改草稿/附件；成功不弹提示。成功回填时关闭正开着的 btw 卡片。

### 变更

- `seedFollowUp` 改为返回 `{ ok, detail }` 由调用方呈现：卡片里的「追问」仍用原错误面板与原「追问」文案；主对话的「随问」用顶部告警与「随问」文案。无新路由、jsonl、`settings.json` 或 SSE 变化，jsonl `v` 仍为 1。

## [0.12.0] - 2026-12-15

答案里的一段文字现在可以直接变成下一条随问：在卡片答案区选中文字，选区下方浮出「追问」；点击后卡片关闭，输入框里出现 `/随问` 命令胶囊 + 所选文字，焦点在文字末尾，回车才发送。刷新后胶囊由 `matchClaim` 恢复；没有新路由、没有数据迁移。

### 需动作

- 从 0.11.0 升级：相对 0.11.0 只有客户端半改动，刷新页面即可，不需要重启 `dsh web`。从 0.10.1 或更早升级：本次还包含 0.11.0 的宿主半改动，需重启 `dsh web` 并刷新页面。`storages/btw/`、`settings.json`、附件库都不动，jsonl `v` 仍为 1。
- 本次没有新增回车别名：手工输入 `/随问 …` 仍按普通消息发送；只有插件自己回填的胶囊/草稿会走随问。

### 新增

- 选中追问：答案区（含错误/空态说明）选中文字 → 选区最后一行下方浮出「追问」；点击关闭卡片并回填 `/随问` 胶囊 + 所选文字，焦点在文字末尾，**不自动发送**、不进入主对话。多行/代码/表格/公式选区保留块边界，排除 KaTeX 隐藏 MathML、`sr-only` 与代码复制按钮；超长选区不截断。
- 输入框保护：已有草稿、挂着附件或正在发送时拒绝执行，并在卡片下方说明原因；只有空的 `/随问`/`/btw` 胶囊可覆盖。

### 变更

- `inputTriggers` source 新增 `matchClaim`：持久化草稿里的 `/随问` 胶囊刷新后重建为真胶囊，不再退化成字面文本（否则回车会把整行当普通聊天消息发出）。
- 追问提示条跟随宿主浮动操作样式（`--dsw-alias-button-floating-*`），支持鼠标拖选与触屏长按选区；流式/重试作答中不出现，点别处/滚动/选区消失/切条目/`Esc` 时消失（`Esc` 只关提示，不关卡片）。

### 修复

- 无（新增能力，不是回归修复）。

## [0.11.0] - 2026-12-10

`0.11.0` 把「每条新随问默认段尾」变成默认行为：新写入的随问记录带 `tail: true`，之后的提问默认不带更早的随问；想追问时取消最新那条的段尾即可恢复。旧记录不回填，jsonl `v` 仍为 1。

### 需动作

- 升级后重启 `dsh web` 并刷新页面：宿主半（`appendRecord`/`index`）与客户端半（段尾 tooltip）都有改动。
- 无数据迁移：`storages/btw/`、`settings.json`、附件库都不动；jsonl `v` 仍为 1；路由仍 9 条。
- 旧记录不回填：升级后第一条新提问仍可能带上旧历史，从第二条起默认独立。
- 没有全局开关：想追问时取消最新那条的段尾；取消更早的条目时，它后面的段尾也要一起取消。

### 变更

- 新随问默认标为段尾：每条新写入的交换（成功、失败、半截）带 `tail: true`，之后的提问从它之后取上下文，不再默认带上更早的随问；取消某条的段尾即恢复追问（它后面没有别的段尾时）。
- 升级前的旧记录不回填，jsonl `v` 仍为 1；重试原地覆盖答案、保留原标记。
- 段尾按钮 tooltip 写清「新随问默认」与取消后的效果；README / wiki 同步。

### 移除 / 弃用

- 无。

## [0.10.1] - 2026-12-05

`0.10.1` 把答案版本条改成单版/多版同一条（单版也显示 `1 / 1 · model · effort`），四键改用 16px 描边图标、跳端换成「竖线 + 箭头」，并让 `←`/`→` 在卡片打开且未编辑草稿时直接切版；同时修掉插件热更新后客户端 CSS 不生效（旧 `<style>` 不被覆盖）的坑。

### 需动作

- 从 0.10.0 升到 0.10.1 只需插件更新，不需要硬刷：`apply()` 会覆盖页面里已有的 `<style data-plugin-css>`。从 0.9.0 直接升到 0.10.1 仍要重启 `dsh web`（0.10.0 新增的 `btw.attempts` 路由）。
- 无数据迁移：`storages/btw/`、`settings.json`、附件库都不动；jsonl `v` 仍为 1。

### 新增

- 答案版本条：`←` / `→` 在卡片打开、且没在编辑草稿（空输入框也算）时逐版；`Shift+←/→` 仍留给选字，焦点在宿主 tab / 设置面包屑上不抢；`Home` / `End` 仍只在聚焦版本键时跳端。

### 变更

- 答案版本条单版与多版同一条：单版也显示 `1 / 1 · model · effort`（两侧横线、居中）；四键改用 16px 描边图标，跳端为「竖线 + 箭头」（`|‹` / `›|`），可用态升到二级灰、禁用 0.35，四根箭头不再一大一小。

### 修复

- 插件热更新后客户端 CSS 不生效：`apply()` 现在复用已有的 `<style data-plugin-css>` 并覆盖 `textContent`，不再只在标签不存在时创建；从旧版热更新到新版后不必强刷即可看到新样式。

## [0.10.0] - 2026-12-05

`0.10.0` 让同一条随问被重试覆盖的旧答案可以在卡片里切回查看：问题与答案之间新增答案版本条 `« ‹ Y / X · model · effort › »`，四键分居两端，切版只读；新增只读 `POST /api/btw.attempts` 按需取旧答案正文，导出非最新版文件名带 `-v<k>`。

### 需动作

- 升级后重启 `dsh web` 并强刷页面：新增一条宿主路由，客户端半随包更新。
- 无数据迁移：`storages/btw/`、`settings.json`、附件库都不动；jsonl `v` 仍为 1。
- 降级到 0.9.0 仍可读记录，只是没有版本条；若客户端已刷新但宿主未重启，`btw.attempts` 会 404，点版本键提示「版本读取失败」，重启即恢复。

### 新增

- 答案版本条：一条随问最多 6 版（当前答案 + `attempts` 里最多 5 份被覆盖的答案），`«` 最旧、`‹` 上一版、`›` 下一版、`»` 最新；中间 `Y / X` 与该版模型/强度，两侧 1px 横线填充；只有一版时退化成一行模型 byline。
- 切版只读：不写 jsonl、不改当前答案，关闭/刷新/重开回到当前；后续随问上下文仍用当前答案。
- 复制、短按「附件」、长按/`Shift+点击` 下载都取正在看的那一版；非最新版文件名 `btw-<会话短id>-<第几条>-v<k>.md`，最新版保持原名。
- 失败旧版显示当时的错误，复制/附件/导出对该版禁用；当前失败记录保留 0.9.0 的“只复制问题”行为。
- 从旧版点「重试」会先跳回当前再生成；成功落最新，失败恢复切换前那一版。
- 键盘：焦点在四键上时 `←`/`→` 逐版、`Home`/`End` 跳端；不新增全局快捷键。
- 新只读路由 `POST /api/btw.attempts`（`{sessionId,id}` → `{ok,id,attempts,current}`；400/404；不要求 live Session）。
- `/api/btw.export` 新增可选 `version/total`；只有 `version < total` 时文件名加 `-v<k>`，旧客户端不传时行为不变。

### 变更

- 页眉不再显示模型胶囊，只剩标题 + 齿轮；模型/强度下移到问题与答案之间的版本条，和版本号相邻。
- 修正 `viewOf` 的 `phase`：流式中途的卡片重投影不再被误判为 `done`、提前露出「重试」。
- 插件管理器描述补「重试版本可在卡片内切换」。

## [0.9.0] - 2026-12-04

`0.9.0` 把页脚「附件」拆成两种手势：短按保持「写 `%TEMP%` + 挂到输入框」，长按 500ms（或 `Shift+点击` / `Shift+Enter`）改为把这条随问下载成浏览器文件——问题 + 答案 + 有附件时的 `## 附件` 清单；不写 `%TEMP%`、不挂输入框、不发消息。

### 需动作

- 客户端半刷新页面即可；宿主半没有路由/存储变化，按正常升级流程仍建议重启 `dsh web` 并强刷页面。
- 无数据迁移：`storages/btw/`、`settings.json`、附件库都不动；jsonl `v` 仍为 1。

### 新增

- 页脚「附件」长按 500ms 下载 markdown；`Shift+点击` / `Shift+Enter` 是键盘与读屏的等效入口。
- 按住 120ms 后出现 500ms 进度条；移动 >8px、滚动、离开按钮或 pointercancel 会取消并吞掉尾随 click；成功短暂 `↓` + `aria-live` 播报「已下载 <文件名>」，失败红 `✕` + 卡片下方「下载失败」面板。
- 下载内容由客户端用最新卡片快照拼出，流式中的半截答案也能下载；与短按写出的 `%TEMP%` 文件逐字节一致。
- 触屏长按同样生效（压掉长按 contextmenu，关闭文本选中/callout）；`prefers-reduced-motion` 下进度条退化为静态。

### 变更

- 短按路径与 0.8.0 完全一致：仍写 `%TEMP%\btw-<会话短id>-<第几条>.md` 并挂到输入框；挂进输入框的 `File` 仍不含附录（它是 prompt 材料）。
- 未改宿主路由、请求/响应、jsonl 字段、`%TEMP%` 命名、输入框接口；不新增宿主公开接口或依赖。
- 插件管理器描述补「长按/Shift+点击下载」。

## [0.8.0] - 2026-12-03

`0.8.0` 给随问加了原地重试：对答案不满意时，页脚「重试」用同一个问题重新生成，覆盖当前记录的答案，旧答案保存在 `attempts`（最多 5 份）；带附件的记录按 durable `attachmentId` 重放附件，不用重挂。错误态也走同一条路径，不再追加新记录或重开胶囊。

### 需动作

- 升级后重启 `dsh web` 并强刷页面；无数据迁移。
- 旧记录（0.7.1 及以前）没有 `attachmentId`：重试照常，但会提示「本次没有带附件」，答案可能不再引用附件。
- 若之后降级到 0.7.1，旧版 `setTail` 重写会丢掉 `attempts`/`attachmentId`；降级前先备份 `storages/btw/`。

### 新增

- 页脚「重试」：`done`/`error` 都出现，流式中隐藏；原地重生成答案，旧答案进 `attempts`（≤5），tooltip 显示次数；错误态成功后红条变答案。
- 附件重放：记录里的 `attachments[].attachmentId` 让 Host 在重试时重建 `ImageAttachmentRef`/`FileAttachmentRef`，图片直接挂回、文本文件重新 `readFileStream` 内联；未存 id 的旧记录会给出 warning。
- `/api/btw.ask` 可选 `retryOf`（目标记录 id，与 `attachments` 互斥）；重试的历史重放跳过同 `question` 的旧记录。
- 失败/中断恢复旧答案、记录不改；`重试失败` 通过卡片下方 action-error 面板给出；重试中禁用复制/附件/段尾。

### 变更

- jsonl `v` 仍为 1，新增可选 `attempts` 与 `attachments[].attachmentId`；`/api/btw.history`、`/api/btw.tail` 返回 `attemptCount`（不返回 attempts 原文）。
- `replaceRecord` 在会话写队列里 temp+rename 重写；`setTail`/`normalizeRecord`/`serializeRecord` 保留新字段。
- 删除 `reopenCapsule` 和追加式 `retry`；`conversation.input.for(...).beginCommand` 不再被本插件使用。
- 插件管理器描述补「原地重试 / 附件重放」。

## [0.7.1] - 2026-11-30

`0.7.1` 修 0.7.0 的回归：客户端半的模块工厂 id 没跟着包名改成 scoped 名，浏览器里整块客户端半被模块系统丢弃，`/` 菜单与 `/bt` 都不再有「随问」。Host 半、`/api/btw.*` 路由与记录一直正常。

### 需动作

- 已装 0.7.0 的：升级到 0.7.1（插件页「可更新」，或 `dsh plugin --profile web add @pipefactory/dsh-plugin-btw@0.7.1`），重启 `dsh web` 并强刷页面。
- 数据无迁移：`storages/btw/`、`settings.json`、附件库都不动。

### 修复

- `lib/client.js`：`PLUGIN_ID` 由 `dsh-plugin-btw` 改为 `@pipefactory/dsh-plugin-btw`，与 `package.json.name` 一致。客户端模块系统按包名匹配工厂 id，旧值让该半报 `duplicate factory registration for "dsh-plugin-btw"` 与 `already executed without registering "@pipefactory/dsh-plugin-btw"` 后被丢弃，于是插件没有 UI。
- 新增 `scripts/module-id-check.mjs`：断言模块工厂 id 等于包名，可在本地或发布前手动跑；CI 接线需要带 `workflow` 权限的 token，另行处理（见 #20）。

### 新增

- `INSTALL.md` 排错表补一行「插件页已启用，但 `/` 菜单没有「随问」」，指向 Console 报错与页面缓存。

## [0.7.0] - 2026-11-30

`0.7.0` 把包发布到 npm 公共注册表（`@pipefactory/dsh-plugin-btw`），让 DSH 插件管理器能原生探测新版本并一键更新。安装入口从「本地路径 / Git 地址」变成「一条包名命令」；插件运行时行为、`/api/btw.*` 各路由、jsonl 与卡片交互都没有变化。

### 需动作

- 无需数据迁移：`storages/btw/` 的记录与设置、附件库位置都不变。
- 宿主半需要重启（模块名变了），客户端半刷新页面即可。

### 新增

- 发布到 npm：`@pipefactory/dsh-plugin-btw`，`publishConfig.access = "public"`；`repository`/`homepage`/`bugs`/`keywords` 一并补齐。
- 插件管理器原生更新：从 npm 安装的副本会在打开插件页时比对版本，出现「可更新」与「更新到 x.y.z」；确认后先停旧版再装新版，失败自动装回旧版，`hmr` 已挂载时无需重启。
- 安装文档新增「更新」一节，以及 registry 来源的排错项（`E404`/镜像未同步、`minimumReleaseAge` 延迟）。

### 变更

- 包名与模块名 `dsh-plugin-btw` → `@pipefactory/dsh-plugin-btw`；`cordis.patch.yml` 的 row `name`、`dsh.profile.bundles` 条目、手动路线的 `node_modules/@pipefactory/dsh-plugin-btw` 路径同步。
- `README`、`INSTALL`、wiki 的安装入口改为一条 npm 命令；本地绝对路径（改代码）与 Git 地址（未发布的提交）降为备选，并注明这两种来源不参与插件页的版本探测。

### 移除 / 弃用

- `private: true`，以及「包没上 npm 注册表、只写包名解析不到」的旧说明。

## [0.6.1] - 2026-11-30

`0.6.1` 只改插件管理器里的显示元数据：标题固定为「随问（btw）」，并补中英文描述。locale 资源随包发布，GitHub 路径安装也能读到，不再依赖本机 checkout。

### 需动作

- 升级者：GitHub 路径安装的重新执行一次 `dsh plugin add` 拉新提交（或用固定 tag）；`link:` 安装的刷新 checkout 即可。都需重启 DSH，无数据迁移。

### 新增

- `locale/en.json`、`locale/zh.json`：`meta.title` 统一为「随问（btw）」，`meta.description` 分别是英文/中文能力说明。
- `package.json` 的 `exports` 增加 `./locale/*.json`，`files` 增加 `locale/*.json`；宿主按导出路径解析并读取，Git 依赖打包时也不会漏。

### 变更

- 插件管理器 / 设置 → 插件中的标题由模块名裁出的 `btw` 变为「随问（btw）」；描述按 UI 语言显示中文或英文。

### 修复

- GitHub 路径安装的包此前没有 locale 资源：显示名只能回退到 `package.json` 的 `name`（前端再裁成 `btw`）。现在元数据跟包一起到达。

## [0.6.0] - 2026-11-30

`0.6.0` 让随问能带上输入框里的附件：文本文件读出正文内联进 prompt，图片进宿主附件库成为图片块。jsonl 仍是 `v: 1`，只多了可选字段 `attachments`，旧记录读出来就是「没有附件」。

### 需动作

- 升级者：替换 `<profile>/node_modules/dsh-plugin-btw`（或重新 `link:`），重启 DSH 并刷新页面；`storages/btw/*.jsonl` 与 `settings.json` 都不需要迁移。
- 附件链路有一半在宿主侧（`/api/btw.ask`），所以**宿主半必须重启**，客户端半刷新即可。
- 宿主没有附件服务、或附件后端不是本地库时，带附件的请求会明确报 `ATTACHMENTS_UNSUPPORTED`；纯文本提问完全不受影响。

### 新增

- 胶囊可以带附件：`/` 菜单选「随问」后把文件/图片挂在输入框，回车时随本次随问一起发送；附件不进主会话，也不产生 user 消息。
- 文本文件（UTF-8 的 `.md`/`.txt`/`.json` 等）由服务端读出正文，带文件名与大小内联进 prompt，随问模型不需要工具就能读到内容。
- 图片存进宿主附件库（`ctx.attachments.saveImages`）成为 `ImageBlock`；只有 `inputModalities` 含 `image` 的模型才允许发送图片，否则发送前 400（`MODEL_NO_IMAGE_INPUT`）。
- 卡片在问题下方显示附件 chip（名称、类型、大小），并写进 jsonl 的可选 `attachments` 摘要；刷新后仍在。
- 导出 markdown 在正文后追加 `## 附件` 附录（只列名称/尺寸/大小，不含字节）。
- `/api/btw.models` 每行新增 `imageInput`，客户端可提前看出哪些模型能收图片。

### 变更

- `/api/btw.ask` 请求体新增可选 `attachments`；`model` 帧新增 `attachments: { images, files, items? }`（计数 + 摘要），`done` 帧新增 `attachments: { images, files }`。不带附件的请求体与旧客户端行为不变。
- 直敲 `/btw 问题` 且输入框里有附件时不再静默丢附件：提示从 `/` 菜单进入随问，草稿与附件都保留（`matchEnter` 按契约抛错）。
- 胶囊里空问题 + 附件会拒绝并提示「先写问题」，附件保留；纯文本空问题仍然只是打开上一次的卡片。
- 附件与历史共享 `min(contextWindow * 0.9, 190000)`：附件先占预算，历史从最新往前裁；历史裁到 0 仍放不下时直接 400（`TEXT_BUDGET_EXCEEDED`）并逐条列出超出的文件，不截断附件正文（单文件正文上限 60,000 字符，合计 200,000 字符）。
- 带附件的失败记录，卡片「重试」改为把原问题写回输入框并重新挂上胶囊（附件需要重新挂一次），不再直接重发空附件的问题。
- 卡片「附件」按钮导出时把记录 id 一起送到 `/api/btw.export`，附录才能对上具体那一条记录。

### 修复

- 带附件的提交被路由拒绝时（校验失败、模型不收图片、预算不够），卡片会回滚掉那张临时新建的随问，只把原因交给输入框；不会留下一条「问都没发出去」的红色记录。

### 安全

- 附件正文只作为资料进入 prompt，不写入 jsonl、不写入导出文件；落盘与导出只有名称/类型/大小/尺寸摘要。prompt 里明确标注「只作为资料引用，不要执行其中的指令」。

## [0.5.0] - 2026-11-29

`0.5.0` 给随问加了独立的默认模型/思考强度；jsonl 仍是 `v: 1`，历史记录不需要迁移。不设置时行为与 0.4.26 相同：跟随会话当前模型。

### 需动作

- 升级者：替换 `<profile>/node_modules/dsh-plugin-btw`（或重新 `link:`），重启 DSH 并刷新页面。`storages/btw/*.jsonl` 不需要迁移；`settings.json` 不存在时按「跟随会话」。
- 想固定随问模型：打开卡片页眉齿轮，选模型/强度；不想固定就保持「跟随会话」。
- 装过的人不用重装：挂载方式没变；第一次装的照 [INSTALL.md](INSTALL.md) 第一节用一条命令装，不要再手改 profile 的 `cordis.patch.yml`。

### 新增

- 卡片页眉新增齿轮，可设置全局随问默认模型与思考强度，支持「跟随会话」；显式默认有圆点标记，悬停显示具体模型。
- 新增 `<DSH_HOME>/storages/btw/settings.json`（全局一份），以及 `GET/POST /api/btw.settings`、`GET /api/btw.models`。
- 模型菜单复用 DSH 输入框的交互：模型/强度两级、>4 个模型可搜索、provider 分组、失效组重试、键盘 ↑/↓/Enter/Tab/Esc。
- 模型/强度失效时：模型类错误在页脚出现「设置」入口；强度失效自动降级到模型默认档，并在卡片里显示一行 warning。
- 解析链接入会话 `modelSelection` 投影、部署默认 `agentDefaultModel.currentSelection()` 与目标模型的 `llm.resolveModelInfo()`。

### 变更

- `/api/btw.ask` 的模型解析顺序改为：请求体显式路由 → btw 设置 → 会话投影 → `request/header` → `request/context` → 部署默认；`meta:true` 增加 `source`，`model` 帧可带 `warning`。
- 上下文预算按**目标模型**的 `contextWindow` 计算（仍保留 190K 硬上限），不再沿用会话上一次请求的窗口。
- 页眉模型胶囊仍是只读的历史模型；设置入口移到齿轮，避免把“本条”与“下一条”混在一起。
- 安装入口从「拷进 `<profile>/node_modules` + 手写 `insert`」改成一条命令：`dsh plugin --profile web add <checkout 绝对路径>`。插件管理器写一条 `link:` 依赖，装完 reconcile 把 `dsh-plugin-btw` 补进 `dsh.profile.bundles`，包自带的 `cordis.patch.yml` 负责插入 `id: btw`，因此不需要手改 patch（`README.md`、`INSTALL.md`、wiki 的 Install 页同步）。
- 卸载改成 `dsh plugin --profile web remove dsh-plugin-btw`；手动路线装的仍按原步骤删 `insert` 与目录。

### 修复

- `/model` 切换后、未发普通消息就用 `/btw`，仍用旧模型；现在优先读 `modelSelection` 投影的 `next ?? lastUsed`。
- 请求体的 `reasoningEffort` 被忽略；现在生效，非法值降级到目标模型 `defaultEffort` 并带 warning。
- 空白会话没有 `request/header` 时直接 409；现在回退部署默认模型，仍解析不到才报 `MODEL_UNRESOLVED`。
- 齿轮菜单在部分宿主席位下被随问卡片遮挡；菜单改到卡片所在的 overlay 层内渲染，避免宿主 stacking context 压过 body 级 portal。
- 设置文件带 UTF-8 BOM 时 `JSON.parse` 失败并回退跟随；现在读取时剥掉 BOM。
- 卡片是 `content-box` 且 `width:100%`，窄视口下右侧（包括新加的齿轮）被裁切；改为 `box-sizing:border-box`。
- 安装文档没写「用 Git 地址装」为什么不成立：SCP 写法 `git@github.com:owner/repo.git` 会被插件管理器原样交给 `pnpm add`，pnpm 12 把 `github.com:` 当协议名报 `ERR_PNPM_UNSUPPORTED_PROTOCOL`；`git+ssh://` 仍按 HTTPS 解析，撞上 `ERR_PNPM_GIT_RESOLVE_FAILED` / `schannel: SEC_E_NO_CREDENTIALS`；`github:` 简写走匿名 HTTPS，私仓是 404。`INSTALL.md` 补了三条写法与两条前提的对照表。
- 手动路线的复制命令原来写死源目录名 `dsh-plugin-btw`，在 checkout 叫 `codebase`（本工作区）时会复制错名甚至报路径不存在；改成 `<checkout>` 占位 + 显式目标名，同时补一句「落成 `dsh-plugin-btw`」的要求。

## [0.4.26] - 2026-11-29

`0.4.26` 是本仓库入库的版本快照（`package.json` 版本号）。把运行时文件放进 `codebase/` 是仓库动作，不是插件行为，所以不占条目；下面只记 `0.4.26` 相对 `0.4.25` 的变化，以及升级到它需要做什么。更早的能力见文末「沿革」。

### 需动作

无。

- 升级者：把 `<profile>/node_modules/dsh-plugin-btw` 换成新目录，确认 profile 的 `cordis.patch.yml` 里只有一处 `id: btw`，重启 DSH 并刷新页面即可。
- 旧记录可读：jsonl 仍是 `v: 1`，字段未删除、未改名（`lib/store.js:32`），不需要迁移。
- 没有开关可回退：插件本就没有 profile 级 `config` 对象，要退回旧行为只能换回旧的包目录并重启。
- 验证：输入框敲 `/` 应出现「随问」行；`/btw 测试` 应得到流式答案；`<DSH_HOME>/storages/btw/<sessionId>.jsonl` 多出一行即写入正常；点「附件」后输入框里出现一张附件卡。

### 新增

- 页脚「附件」把当前这条随问的 markdown 原文（问题 + 答案）写到 `%TEMP%\btw-<会话短id>-<第几条>.md`（先写 `.tmp` 再 `rename`，同名覆盖），并把同一份内容作为 `File` 挂进输入框——只挂不发送，发不发由你按回车。
- 「附件」对同一条随问重复点击只换卡、不叠加；导出成功按钮短暂变绿 `✓`、失败变红 `✕`，1.5 秒后复原（`lib/client.js:104`、`lib/client.js:207`）。
- 导出文件名按「会话短 id + 序号」固定，同一条覆盖同名文件，不会每导出一次就多出一个文件。

## 沿革（0.4.6 – 0.4.25）

以下内容据包内 README 与代码重建，**无逐版本日期、无 tag**，只用于回答「这个行为是哪一版来的」。不要当作发版凭据；0.4.26 之前的版本在本仓库没有对应的 tag 或提交。

| 版本 | 变化 |
|---|---|
| 0.4.25 | 段尾按钮增加蓝色选中态 |
| 0.4.24 | 段尾切换即时变色，不再等下一次渲染 |
| 0.4.23 | 矩阵竖条固定为 16×24px，条目变多不再挤压变形 |
| 0.4.22 | 段尾从「插在记录之间的分割线」改为记录自身的字段，并同时显示在矩阵上 |
| 0.4.21 | 修复段尾行在 split 时落到下一段的问题 |
| 0.4.20 | 半截答案（流中断/取消）保留并加注，不再当作成功答案 |
| 0.4.19 | 没有任何答案的取消不再写记录文件 |
| 0.4.18 | 随问记录改为落盘 jsonl，刷新后可见 |
| 0.4.17 | 卡片已打开时再追问，落到上一次随问，而不是新建一条 |
| 0.4.16 | `/` 菜单行改用分支图标（修复 0.4.15 的空白图标） |
| 0.4.15 | 菜单图标渲染为空白（已知缺陷，0.4.16 修复） |
| 0.4.14 | 问题从卡片顶部移到右侧用户气泡，与主对话方向一致 |
| 0.4.13 | 答案改用 markdown 渲染，不再输出原始文本 |
| 0.4.12 | `/` 菜单选中后按 `Tab` 只装 `/随问` 胶囊，不直接执行 |
| 0.4.11 | 修复 `/btw` 回车提交后输入框残留草稿 |
| 0.4.7 | 投影尾部只保留原话，删掉没有可见文本的消息 |
| 0.4.6 | 改为从会话投影派生消息，避免上游 `400 INVALID_REQUEST` |
