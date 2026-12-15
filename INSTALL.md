# 安装 随问（`@pipefactory/dsh-plugin-btw`）

[README](README.md) 给了三步；这份文档收着它没写的：前置条件、三种包来源、更新的行为、不用包管理器的手动路线、校验、卸载和删记录。

## 前置

| 项 | 要求 |
|---|---|
| DSH | `0.3.0-rc.2` 与 `0.2.2-rc.5`（Web GUI）的既有功能验证通过；主对话选区的「随问」入口只在宿主提供公开子槽 `conversation.chat.selection-actions` 的版本出现（`0.3.0-rc.2` 有，`0.2.2-rc.5` 没有，旧版只少这个入口、其余照旧）；其它版本未验证 |
| Node | 作者在 `26.4.0` 上验证通过；包没有 npm 运行时依赖，也没有 `engines.dsh`，宿主不会在安装或启动时挡版本 |
| 平台 | 只声明了 `dsh.client.platform: web`；Chromium 系浏览器验证过，Firefox / Safari 未验证 |
| 包来源 | 公开 npm 包 `@pipefactory/dsh-plugin-btw`（`npm view @pipefactory/dsh-plugin-btw version` 可查）。本地 checkout 用**绝对路径**装（改代码即时生效）；Git 地址只用于装未发布的提交 |

依赖的宿主公开接口：`connection.fetch.register`、`sessions.get(...).deriveMessages()`、`llm`、`inputTriggers.registerSource`、`slots`（含 0.3.0-rc.2 起声明 `conversation.chat.selection-actions` 子槽：主对话选区入口等待它出现，旧宿主没有则不显示、不报错）、`conversation.createDrafts()` 与 `input.addAttachments()`、`MarkdownText`；0.6.0 起附件链路还用到 `inputTriggers` 的 `CommandClaim.attachments`、`sessions.binding()` + `conversation.input.for().setDraft/beginCommand`、`insertQuote()`（0.3.0-rc.2 的 `SessionInput` 公开方法，要求 plain 阶段；拿不到或返回 false 时退回 0.13.0 的纯文本回填）、`attachments.saveImages/readFileStream/imageLimits`、`fileUploads.resolve()`、`agents.get()`、`llm.resolveModelInfo().inputModalities`（全部经 `ctx.get` 可选读取）。选区提交时还守卫读取 `conversation.input.for(...).draftSnapshot.quotes`——它是 0.3.0-rc.2 输入框实例上的公开 getter，但不在 `SessionInput` 类型声明里；读不到就退化为点击时记住的种子前缀还原，刷新后原样使用宿主参数。升级 DSH 后如果插件不加载、卡片不出现、或带附件的随问报 `ATTACHMENTS_UNSUPPORTED`，先逐项核对这些签名。

## 一、从 npm 装（推荐）

`<profile>` 指 `dsh` 的 profile 名，常见是 `web`：

```powershell
dsh plugin --profile web add @pipefactory/dsh-plugin-btw
```

这一步做了三件事：

1. `<profile>/package.json` 的 `dependencies` 多一行 `"@pipefactory/dsh-plugin-btw": "^0.7.0"`——registry 版本范围，之后插件页照着它比对更新；
2. `dsh.profile.bundles` 自动多一项 `@pipefactory/dsh-plugin-btw`（插件管理器装完 reconcile 一次，新装且声明了 `dsh.bundle` 的包自己登记）；
3. 宿主挂载这个 bundle 时读包自带的 `cordis.patch.yml`，等价于以前手写的那段 `insert`，于是 `id: btw` 只有一处。

重复执行同一条命令是幂等的。想固定版本就在后面加 `@`，例如 `add @pipefactory/dsh-plugin-btw@0.7.0`——定版依赖仍是 registry spec，照样能被插件页更新。

核对（可选）：

```powershell
dsh --profile web --dump-config | Select-String -Context 1 'id: btw'
```

应出现：

```yaml
# == @pipefactory/dsh-plugin-btw
- id: btw
  name: '@pipefactory/dsh-plugin-btw'
```

看到这段就说明 profile 组成里有它了，接着做[第五节](#五生效并校验)。

## 二、本地 checkout（改代码时用）

把 checkout 的**绝对路径**交给插件管理器：

```powershell
dsh plugin --profile web add D:\path\to\dsh-plugin-btw\codebase
```

```sh
# Linux / macOS
dsh plugin --profile web add /path/to/dsh-plugin-btw/codebase
```

正斜杠也认（`D:/path/to/dsh-plugin-btw/codebase`），在 JSON 里比双反斜杠省事。它写的是 `"@pipefactory/dsh-plugin-btw": "link:D:/path/to/dsh-plugin-btw/codebase"`——`link:` 是指向 checkout 的软链，之后改代码不用重装。想显式写软链形式就用 `add "link:D:/path/to/dsh-plugin-btw/codebase"`，两种等价；如果上一次是用另一种来源装的，pnpm 会提示 `Replaced … from a different source`——spec 字符串不同、指向同一份代码，可以忽略。

路径必须是绝对的：插件管理器会拒掉相对路径（`plugin-manager: a local path must be absolute: ...`），因为「当前目录」对浏览器里填进来的一行字没有意义。

> **软链的代价**：移动或删掉 checkout 目录，profile 就指向空，`/` 菜单里的「随问」跟着消失——把 checkout 放回去，或换路径重装一次。
>
> `link:` 安装的副本不参与插件页的版本比对（插件管理器只把 registry 依赖视为可更新），所以调试期间不会误触更新。

## 三、Git 地址（装未发布的提交）

仓库已公开：`https://github.com/pipefactory/dsh-plugin-btw`，匿名 HTTPS 就能读。插件管理器把参数原样转给 pnpm，以下两种写法等价：

```powershell
# 显式 git+https
dsh plugin --profile web add "git+https://github.com/pipefactory/dsh-plugin-btw.git"

# GitHub 简写（pnpm 走 codeload 的匿名 HTTPS）
dsh plugin --profile web add "github:pipefactory/dsh-plugin-btw"
```

要固定版本可以在 spec 后加 `#v0.7.0`（tag）或 `#<40 位 commit>`。**Git 来源的副本不参与插件页的版本探测与一键更新**：未 pin commit 的依赖没有可更新标记，pin 了 commit 的副本也只接受由调用方给出的目标 commit。要长期跟着更新走，请用第一节的 npm 来源。

SSH 路线只在你有登记的 key、或要访问私仓时才需要：

```powershell
dsh plugin --profile web add "git+ssh://git@github.com:pipefactory/dsh-plugin-btw.git"
```

| 路线 | 检查 | 不满足时 |
|---|---|---|
| 匿名 HTTPS（公开仓默认） | `git ls-remote https://github.com/pipefactory/dsh-plugin-btw.git` | `ERR_PNPM_GIT_RESOLVE_FAILED` + `git ls-remote failed`；多为网络/代理问题 |
| SSH（可选） | `git ls-remote git@github.com:pipefactory/dsh-plugin-btw.git` | 需要已登记的 key；沙箱里还可能是 `couldn't create signal pipe, Win32 error 5`（Git-for-Windows 的 ssh 在沙箱里起不来，改用 `C:/Windows/System32/OpenSSH/ssh.exe`） |

如果本机把 HTTPS 全局改写成 SSH（`url."git@github.com:".insteadOf "https://github.com/"`），匿名 HTTPS 会被换回 SSH；用 `git config --get-regexp 'url\..*insteadof'` 查，必要时临时去掉改写。

### 四条 Git 写法各自的坑

| 写法 | 结果 |
|---|---|
| `git@github.com:pipefactory/dsh-plugin-btw.git` | `ERR_PNPM_UNSUPPORTED_PROTOCOL`：pnpm 12 把 `github.com:` 当成协议名。插件管理器把这个 spec **原样**转给 `pnpm add`，不会替它转成 URL 形式 |
| `git+https://github.com/pipefactory/dsh-plugin-btw.git` | 公开仓可用；pnpm 12 按 HTTPS 解析并走匿名 codeload |
| `git+ssh://git@github.com:pipefactory/dsh-plugin-btw.git` | 公开仓也可用，但要求本机 SSH key 已登记；沙箱里另见上表的 ssh 问题 |
| `github:pipefactory/dsh-plugin-btw` | 简写走 npm 的 GitHub 通道（匿名 HTTPS）。仓库公开后可用；私有仓匿名是 404 |

## 四、更新

从 npm 装的副本由 DSH 的插件管理器负责更新，插件本身不发请求、不检查版本：

1. 打开侧栏 **Plugins** → 已安装。页面会向注册表比对版本，有新版时卡片和详情页出现「可更新」标记与「更新到 x.y.z」按钮；列表顶部还有一句「N 个插件可更新」。
2. 点更新 → 确认框写明从哪个版本到哪个版本 → 插件管理器先停掉旧版、再装目标版本；**装失败会自动把旧版装回来**。
3. 装了 `hmr` 的 profile（标准 profile 默认有）不需要重启，页面按宿主事件刷新；没有 `hmr` 时会提示重启后生效。

两个已知边界：比对发生在**打开/刷新插件页**时，不是后台轮询，也不会在角落弹提示；若 profile 的 pnpm 启用了 `minimumReleaseAge`，安装/更新时 pnpm 会提示把该版本加入 `minimumReleaseAgeExclude`（DSH 的安装输出会列出具体条目）。

## 五、生效并校验

重启 `dsh web`，刷新浏览器页面（浏览器半随插件下发，不刷新看不到新代码）。然后按顺序验四条：

1. 输入框敲 `/`：菜单里出现「随问」一行（带分叉图标）。
2. 敲 `/bt` 按 `Tab`，得到一颗 `/随问` 胶囊；在后面写一句话回车，卡片浮出并流式作答。
3. 问完之后看 `<DSH_HOME>/storages/btw/`（默认 `~/.dsh/storages/btw/`）：该会话的 `.jsonl` 出现，里面多了一行。
4. 点卡片页脚「附件」（短按）：`%TEMP%` 多一个 `btw-<会话短id>-<第几条>.md`，输入框多一张附件卡（不会自动发送）。再对同一条**长按「附件」500ms**（或 `Shift+点击`）：浏览器下载目录多一个同名 `.md`，不写 `%TEMP%`、不挂输入框；内容与短按那份一致（挂了附件时带 `## 附件` 清单）。

四条都过就装好了。只过第一条说明浏览器半加载了但 Host 半没生效，重启后刷新；一条都不过，看下面的「装不上时」。

## 六、不用插件管理器的手动路线（最后手段）

profile 装不了包时（离线、包管理器被锁、profile 只读）可以手放，代价是要自己挂载，而且**拿不到插件页的更新提示**：

1. 把整个 checkout 放进 `<profile>/node_modules/@pipefactory/`，并**把目录名落成 `dsh-plugin-btw`**，即 `<profile>/node_modules/@pipefactory/dsh-plugin-btw/package.json` 存在：

   ```powershell
   New-Item -ItemType Directory -Force "$env:USERPROFILE\.dsh\profiles\web\node_modules\@pipefactory" | Out-Null
   Copy-Item -Recurse <checkout> "$env:USERPROFILE\.dsh\profiles\web\node_modules\@pipefactory\dsh-plugin-btw"
   ```

   `<checkout>` 是这份代码所在的目录（克隆后通常就叫 `dsh-plugin-btw`；本工作区里是 `codebase`）。命令里显式写了目标名，所以源目录叫什么都不会装成 `codebase`。

2. 在 `<profile>/cordis.patch.yml` 末尾**顶格**追加：

   ```yaml
   - insert:
       - id: btw
         name: '@pipefactory/dsh-plugin-btw'
   ```

   这就是包自带 `cordis.patch.yml` 的内容；手写是因为这条路没有 bundle 登记，宿主不会自己去读它。

> **两种路线别混用。** 走这条路就**不要**把 `@pipefactory/dsh-plugin-btw` 留在 `<profile>/package.json` 的 `dsh.profile.bundles` 里——包自带 patch 与手写 `insert` 各插一次，重复 `id: btw`，profile 直接加载失败（表现为整个 GUI 白屏）。之前用第一节装过的，先 `dsh plugin --profile web remove @pipefactory/dsh-plugin-btw` 再走这条路。

## 卸载

插件管理器装的：

```powershell
dsh plugin --profile web remove @pipefactory/dsh-plugin-btw
```

然后重启 DSH、刷新页面。`dependencies` 与 `dsh.profile.bundles` 都会被摘掉。

手动路线装的：删掉 `<profile>/cordis.patch.yml` 里的那段 `insert`，再删 `<profile>/node_modules/@pipefactory/dsh-plugin-btw`。

**记录不会自动删。** 插件卸载后以下内容还在，需要手动清理：

| 内容 | 位置 |
|---|---|
| 随问记录 | `<DSH_HOME>/storages/btw/<会话 id>.jsonl`（整个目录都是本插件的） |
| 导出的 markdown | `%TEMP%\btw-*.md`（Linux / macOS 在 `$TMPDIR`） |

## 已知边界

- **没有 `engines.dsh`**：宿主不会挡版本，版本不对时表现为加载失败或卡片行为异常，而不是一个明确的错误提示。
- **只支持 Web GUI**：其它形态的客户端没有对应的注入点。
- **不走压缩管线**：随问有独立的 190K token 预算，超了静默丢最旧的轮次，不报 413。
- **记录不跟着会话走**：删除会话不会删 `storages/btw/` 里的文件。
- **顶层变量**：本包整个文件包在独立作用域里，避免与其它客户端插件撞名；新增客户端插件若不这么做，整批插件会因重复声明起不来。
- **路径安装是软链**：checkout 挪位置后 profile 指向空，需要重装；拷进 `node_modules` 的手动路线没有这个问题，但也没有更新提示。
- **Git 安装不更新**：Git 来源的副本不参与版本探测；要自动更新请改用 npm 来源。

## 装不上时

| 现象 | 多半是 | 处理 |
|---|---|---|
| `E404` / `No matching version found for @pipefactory/dsh-plugin-btw` | profile 的 registry 不是 npm 官方源，或镜像还没同步 | 确认 `npm view @pipefactory/dsh-plugin-btw version` 能查到；换回官方源重试 |
| `ERR_PNPM_UNSUPPORTED_PROTOCOL`，`Unsupported protocol "github.com:"` | 给的是 `git@github.com:owner/repo.git` 这种 SCP 写法 | 改用 `git+https://github.com/pipefactory/dsh-plugin-btw.git`、`github:pipefactory/dsh-plugin-btw`（第三节），或本地绝对路径（第二节） |
| `ERR_PNPM_GIT_RESOLVE_FAILED`，`git ls-remote failed` | 公开仓走匿名 HTTPS，失败多为网络/代理；仅私有仓才需要 SSH 凭据 | 先跑 `git ls-remote https://github.com/pipefactory/dsh-plugin-btw.git`；能通就重试，不能通查网络/代理 |
| `schannel: AcquireCredentialsHandle failed: SEC_E_NO_CREDENTIALS` | 本机把 HTTPS 改写成 SSH，但没有可用 key | 去掉 `insteadOf` 改写，或配好 key 并确认 `git ls-remote git@github.com:pipefactory/dsh-plugin-btw.git` 能通 |
| `plugin-manager: a local path must be absolute` | 路径写成了相对的 | 写完整盘符路径 |
| `/` 菜单里没有「随问」 | bundle 没登记，或 `insert` 写到了另一个 profile | `dsh --profile web --dump-config` 查 `id: btw`；确认重启的是同一个 `dsh web` |
| 整个 GUI 白屏 / 重复 `id: btw` | 手写 `insert` 与 `dsh.profile.bundles` 各挂了一次 | 只留一处：管理器装的就删掉手写的 `insert`，手动装的就从 bundles 里摘掉 |
| 白屏，但日志说重复声明（`Identifier 'PLUGIN_ID' has already been declared`） | 另一个客户端插件在顶层声明了同名变量 | 卸载最近装的那个插件，重启刷新 |
| 插件页一直显示「所有插件均为最新版本」，但 npm 上已经发了新版 | pnpm 的 `minimumReleaseAge` 还没放过这个版本，或页面缓存 | 等一两天再刷新插件页；必要时 `pnpm view @pipefactory/dsh-plugin-btw time` 看发布时间 |
| 插件页显示已启用，但 `/` 菜单没有「随问」 | 客户端半没有注册成功：最常见是浏览器还在用改名前的页面缓存，其次是客户端模块 id 与包名不一致 | 强刷页面（`Ctrl+Shift+R`）；仍不行就看 DevTools Console 是否有 `duplicate factory registration` / `already executed without registering`——有就是包装错了版本（0.7.0 有此缺陷，升到 0.7.1 起） |
| 敲 `/btw` 没反应 | 浏览器半还是旧缓存 | 刷新页面（不是重启 DSH）；Host 半改动才需要重启或重载 profile patch |
| 卡片出现，但历史是空的 | 之前没有成功写入记录 | 看 `storages/btw/` 是否有该会话的 jsonl；没有说明 Host 半没生效 |

更多使用上的问题见 [README](README.md)。
