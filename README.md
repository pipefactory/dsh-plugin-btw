# 随问（btw）

在 DSH 的输入框里旁问一句，答案进浮层卡片——不打断主 Agent，也不进对话和会话日志。

[![CI](https://github.com/pipefactory/dsh-plugin-btw/actions/workflows/ci.yml/badge.svg)](https://github.com/pipefactory/dsh-plugin-btw/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/@pipefactory/dsh-plugin-btw)](https://www.npmjs.com/package/@pipefactory/dsh-plugin-btw)
[![license](https://img.shields.io/npm/l/@pipefactory/dsh-plugin-btw)](https://github.com/pipefactory/dsh-plugin-btw/blob/main/LICENSE)

![随问卡片](https://raw.githubusercontent.com/pipefactory/dsh-plugin-btw/main/docs/assets/btw-card.png)

主对话聊到一半，你想追问一句，但不想把这句话塞进上下文、打断正在跑的任务，或在会话日志里留下痕迹。随问把这次追问放进一张浮层卡片：答案流式出现，主 Agent 继续干活；关掉卡片，对话没有任何变化。

适合已经在用 DSH Web GUI 跑主对话、想旁问又不想污染上下文的人。不适合只想在主对话里正常追问、或不用 Web GUI 的人。

和默认做法比：

| | 主对话里追问 | 开新会话 | 随问 |
|---|---|---|---|
| 进主上下文 | 会 | 不会 | 不会 |
| 打断主 Agent | 可能 | 不打断 | 不打断 |
| 记录在哪 | 会话日志 | 另一个会话 | 本会话矩阵 |

## 为什么是随问

- **不打断**：主 Agent 在跑长任务时也能问，不排队、不打断。
- **不污染**：答案不进对话、会话日志或主上下文；主 Agent 的下一轮回复里不会出现你问过的那句。
- **可回看、可追问**：同一会话的随问排成矩阵；新随问默认独立。在卡片答案里选中文字点「追问」并真正发出后，被追问的那条到最新一条自动取消「段尾」，新记录也是段尾=否，之后普通提问继续带着这段上下文，直到你手动把某条标回「段尾」；手动取消最新一条的「段尾」同样会连续带上。主对话选区的「随问」不自动改段尾。
- **选中就能接着问**：在答案里选一句点「追问」，或在主对话消息里选中一段点选区胶囊里的「随问」；两种都把 `/随问` 胶囊 + 这段文字的宿主引用胶囊带回输入框，光标落在胶囊后，继续追加问题，回车才发。问题正文仍是纯文本（引用胶囊展开回原文）。点「追问」本身只回填；主对话选区的「随问」也不改段尾。
- **可带走**：复制、短按挂回输入框、长按下载 markdown；带附件时附清单。
- **可切换、可重试**：重试原地覆盖并保留旧版，版本条只读切回；附件按记录重放。

## 安装

前置：DSH Web GUI（`0.3.0-rc.2` 验证；主对话选区的「随问」入口依赖宿主公开的 `conversation.chat.selection-actions` 子槽，`0.2.2-rc.5` 没有该子槽，旧版只少这个入口、其余功能照旧）；Chrome 系浏览器验证，Firefox / Safari 未验证。完整环境矩阵见 [INSTALL.md](https://github.com/pipefactory/dsh-plugin-btw/blob/main/INSTALL.md)。

```sh
dsh plugin --profile web add @pipefactory/dsh-plugin-btw
```

`web` 换成你的 profile 名。重启 `dsh web`，刷新浏览器；输入框敲 `/` 出现「随问」即装好。从 npm 装的副本由插件页提示更新，点一下即可。更新、卸载、本地路径/Git 安装与排错见 [INSTALL.md](https://github.com/pipefactory/dsh-plugin-btw/blob/main/INSTALL.md)。

装好后按顺序验三条：

1. 输入框敲 `/`，菜单里出现「随问」。
2. 敲 `/btw 你好` 回车，卡片浮出并开始回答。
3. 关掉卡片，主对话没有新增消息。

## 30 秒上手

```text
/btw 上面那个 400 是哪一步造成的
```

问题换成你屏幕上正在发生的事即可。回车后卡片从上方浮出，答案逐字出现；`Esc` 关闭。对话里没有新消息，主 Agent 继续它上一轮的活。**浮框按会话绑定**：在会话 A 打开后切到会话 B 看不到它（B 自己开过的只显示 B 的内容），切回 A 恢复原来的问答位置与答案版本；A 的生成在后台继续，B 中再问不取消 A，切到设置/插件等面板会暂时隐藏，刷新页面不自动重开。旧宿主缺少可见性接口时仍按旧的全局浮框工作。

想接着问答案里的某一句：在答案里选中它，点选区下方的「追问」，输入框里就会出现 `/随问` 胶囊 + 这段文字的宿主引用胶囊（单行摘录、悬浮看全文、点 × 整块移除）；在胶囊后补完问题按回车。引用胶囊里的字不能直接改，只能整块删掉重写。点「追问」本身不会发送。真正回车发出时，卡片才把被追问的那条到最新一条的「段尾」自动撤掉，新追问记录记为段尾=否；之后普通提问继续带着这段随问，直到你手动把某条标回「段尾」。改了追加文字或删掉引用胶囊仍算这次追问；刷新后草稿还在，追问语义也还在；删掉 `/随问` 命令胶囊重新从 `/` 菜单选「随问」则是普通随问。

想就主对话里的某一句旁问：在主对话消息（自己发出的消息或已完成的助手回答）里选中它，点宿主选区胶囊里的「随问」（在「引用文本」旁）。该会话输入框里出现 `/随问` 胶囊 + 这段文字的宿主引用胶囊，光标在胶囊后的空格之后；追加问题后按回车才发送——点「随问」本身不发送、也不进主对话。回车时引用胶囊展开回所选原文，问题仍是纯文本（不带 Markdown `>`；保留宿主在胶囊后自动插入的可见空格）。输入框已有草稿/附件或正在发送时，选区和胶囊会保留，顶部提示原因。右侧栏打开的会话回填它自己的输入框。旧版 DSH 没有这个公开子槽时看不到「随问」，其余照旧；拿不到宿主引用能力时退回 `/随问` + 纯文本回填。刷新后两个胶囊都恢复，仍按随问发送。

## 卡片里有什么

| 能力 | 怎么用 |
|---|---|
| 触发 | 输入框 `/btw 问题`；带附件走 `/` 菜单选「随问」 |
| 回看 | 点卡片矩阵竖条，或焦点在卡片时按 `[` / `]` |
| 追问 | 新随问默认独立。卡片「追问」真正发出时，被追问记录到最新一条自动取消「段尾」，新记录段尾=否并延续追问链；普通提问在链开时也继续段尾=否，直到手动标回「段尾」；手动取消最新一条段尾同样开链 |
| 选中追问 | 在答案区选中文字 → 点选区下方「追问」→ 卡片关闭，输入框出现 `/随问` 胶囊 + 宿主引用胶囊（不自动发送，焦点在末尾；引用可整块 × 移除） |
| 主对话选区随问 | 在主对话消息（含右侧栏会话）选中文字 → 点宿主选区胶囊「引用文本」旁的「随问」→ 该会话输入框出现 `/随问` 胶囊 + 宿主引用胶囊（不自动发送，焦点在末尾）；需宿主提供公开选区子槽，旧版无入口 |
| 版本 | 答案版本条切回旧版；只读，关闭卡片回当前 |
| 会话绑定 | 浮框只在打开它的会话的主对话视图可见；切走隐藏、切回恢复原问答/版本；后台生成不中断，各会话互不取消；非对话面板隐藏，同会话 Chat/Trajectory 保留；刷新不自动重开 |
| 带走 | 复制；短按「附件」挂回输入框；长按 / `Shift+点击` 下载 markdown |
| 模型 | 默认跟随会话；页眉齿轮可固定随问默认模型与思考强度 |

![矩阵、段尾与版本条](https://raw.githubusercontent.com/pipefactory/dsh-plugin-btw/main/docs/assets/btw-card-details.png)

细节、键盘、附件与导出见 [USAGE.md](https://github.com/pipefactory/dsh-plugin-btw/blob/main/USAGE.md)。

## 数据与隐私

- 记录：`<DSH_HOME>/storages/btw/<sessionId>.jsonl`；设置：同目录 `settings.json`。
- 附件字节：`<DSH_HOME>/attachments`（宿主附件库）；记录里只有摘要，不含正文。
- 插件自己不向第三方发请求；问题与答案走宿主自己的模型通道。卸载不删记录，删对应 jsonl 即清。

## 限制与常见问题

- 只支持 Web GUI；DSH `0.3.0-rc.2` 验证（主对话选区「随问」依赖宿主公开的 `conversation.chat.selection-actions` 子槽；`0.2.2-rc.5` 等旧宿主没有该子槽，看不到这个入口、其余功能照旧；选区回填优先用宿主引用胶囊，拿不到 `insertQuote` 时退回 `/随问` + 纯文本），其它版本未验证。
- 长会话有 190K token 硬上限，超出时从最旧轮次静默裁剪。
- 附件上限：20 个（文件 ≤10）、文本 8 MiB / 60,000 字符、图片 50 MiB/张；不通过整次 400。
- 页面白屏多半是另一个客户端插件顶层同名变量；先卸载最近装的插件，再看 [Troubleshooting](https://github.com/pipefactory/dsh-plugin-btw/wiki/Troubleshooting)。
- 0.x：行为仍可能随版本变化；升级前看 [CHANGELOG.md](https://github.com/pipefactory/dsh-plugin-btw/blob/main/CHANGELOG.md)。

## 常见问题

- **主 Agent 会看到我旁问的内容吗？** 不会。答案不进主对话、会话日志或主上下文；侧问本身只走宿主的模型通道。
- **能替我执行操作吗？** 不能。随问请求不带 tools，只能回答。
- **第一次为什么贵？** 第一次随问换了一套系统提示词，按全量 prompt 计费（实测约 35–59K input）；之后同会话可命中缓存。
- **卸载后记录还在吗？** 在。记录在 `<DSH_HOME>/storages/btw/`，卸载不删；要清就删这个目录。安装/卸载见 [INSTALL.md](https://github.com/pipefactory/dsh-plugin-btw/blob/main/INSTALL.md)。

## 文档与参与

- 安装、更新、卸载：[INSTALL.md](https://github.com/pipefactory/dsh-plugin-btw/blob/main/INSTALL.md)
- 卡片、键盘、附件、导出：[USAGE.md](https://github.com/pipefactory/dsh-plugin-btw/blob/main/USAGE.md)
- 架构、路由、存储：[wiki Architecture](https://github.com/pipefactory/dsh-plugin-btw/wiki/Architecture)
- 排障：[wiki Troubleshooting](https://github.com/pipefactory/dsh-plugin-btw/wiki/Troubleshooting)
- 变更记录：[CHANGELOG.md](https://github.com/pipefactory/dsh-plugin-btw/blob/main/CHANGELOG.md)
- 问题与想法：[Issues](https://github.com/pipefactory/dsh-plugin-btw/issues)；PR 请按模板填，CI 会跑语法与两个自检。安全问题不要开公开 issue，直接私信 [@pipefactory](https://github.com/pipefactory)。

## License

MIT，见 [LICENSE](https://github.com/pipefactory/dsh-plugin-btw/blob/main/LICENSE)。
