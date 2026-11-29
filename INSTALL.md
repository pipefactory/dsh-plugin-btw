# 安装 随问（`dsh-plugin-btw`）

[README](README.md) 给了三步；这份文档收着它没写的：前置条件、Git 远程仓的写法与报错对照、不用包管理器的手动路线、校验、卸载和删记录。

## 前置

| 项 | 要求 |
|---|---|
| DSH | 作者在 `0.2.2-rc.5`（Web GUI）上验证通过；其它版本未验证 |
| Node | 作者在 `26.4.0` 上验证通过；`package.json` 没有 `engines.dsh`，宿主不会在安装或启动时挡版本 |
| 平台 | 只声明了 `dsh.client.platform: web`；Chromium 系浏览器验证过，Firefox / Safari 未验证 |
| 包来源 | 包是 `private`、没上 npm 注册表，`dsh plugin add dsh-plugin-btw`（只写包名）解析不到；交给插件管理器的必须是**本地绝对路径**（推荐）或 **Git 地址** |

依赖的宿主公开接口：`connection.fetch.register`、`sessions.get(...).deriveMessages()`、`llm`、`inputTriggers.registerSource`、`slots`、`conversation.createDrafts()` 与 `input.addAttachments()`、`MarkdownText`；0.6.0 起附件链路还用到 `inputTriggers` 的 `CommandClaim.attachments`、`sessions.binding()` + `conversation.input.for().setDraft/beginCommand`、`attachments.saveImages/readFileStream/imageLimits`、`fileUploads.resolve()`、`agents.get()`、`llm.resolveModelInfo().inputModalities`（全部经 `ctx.get` 可选读取）。升级 DSH 后如果插件不加载、卡片不出现、或带附件的随问报 `ATTACHMENTS_UNSUPPORTED`，先逐项核对这些签名。

## 一、装（一条命令）

`<profile>` 指 `dsh` 的 profile 名，常见是 `web`。把 checkout 的**绝对路径**交给插件管理器：

```powershell
dsh plugin --profile web add D:\my-playground\dsh-plugin-btw\codebase
```

```sh
# Linux / macOS
dsh plugin --profile web add /path/to/dsh-plugin-btw/codebase
```

正斜杠也认（`D:/my-playground/dsh-plugin-btw/codebase`），在 JSON 里比双反斜杠省事。跑完这一步就完事了，**不需要**再手改 `<profile>/cordis.patch.yml`。它做了三件事：

1. `<profile>/package.json` 的 `dependencies` 多一行 `"dsh-plugin-btw": "link:D:/my-playground/dsh-plugin-btw/codebase"`——`link:` 是指向 checkout 的软链，之后改代码不用重装；
2. `dsh.profile.bundles` 自动多一项 `dsh-plugin-btw`（插件管理器装完会 reconcile 一次，新装且声明了 `dsh.bundle` 的包自己登记）；
3. 宿主挂载这个 bundle 时读包自带的 `cordis.patch.yml`，等价于以前手写的那段 `insert`，于是 `id: btw` 只有一处。

想显式写软链形式就用 `add "link:D:/my-playground/dsh-plugin-btw/codebase"`，两种写法等价。重复执行同一条命令是幂等的；如果上一次是用另一种写法装的，pnpm 会提示 `Replaced "dsh-plugin-btw" … from a different source`——spec 字符串不同、指向同一个目录，可以忽略。

路径必须是绝对的：插件管理器会拒掉相对路径（`plugin-manager: a local path must be absolute: ...`），因为「当前目录」对浏览器里填进来的一行字没有意义。

核对（可选）：

```powershell
dsh --profile web --dump-config | Select-String -Context 1 'id: btw'
```

应出现：

```yaml
# == dsh-plugin-btw
- id: btw
  name: dsh-plugin-btw
```

看到这段就说明 profile 组成里有它了，接着做[第四节](#四生效并校验)。

> **软链的代价**：移动或删掉 checkout 目录，profile 就指向空，`/` 菜单里的「随问」跟着消失——把 checkout 放回去，或换路径重装一次。

## 二、Git 地址安装（换机器 / 团队共享）

本包在私有仓 `git@github.com:pipefactory/dsh-plugin-btw.git` 上。插件管理器接受 Git 地址，但 pnpm 12 + 私有仓 + 沙箱 SSH 三者叠起来有几处坎，两条前提缺一条都会在 pnpm 那步失败：

```powershell
dsh plugin --profile web add "git+ssh://git@github.com/pipefactory/dsh-plugin-btw.git"
```

| 前提 | 检查 | 不满足时 |
|---|---|---|
| Git 读得到私仓 | `git ls-remote git@github.com:pipefactory/dsh-plugin-btw.git` | `ERR_PNPM_GIT_RESOLVE_FAILED` + `git ls-remote failed`；沙箱里还可能是 `couldn't create signal pipe, Win32 error 5`（Git-for-Windows 的 ssh 在沙箱里起不来，改用 `C:/Windows/System32/OpenSSH/ssh.exe`） |
| pnpm 改走 HTTPS 时 Git 能把它换回 SSH | `git config --get-regexp 'url\..*insteadof'` | `schannel: AcquireCredentialsHandle failed: SEC_E_NO_CREDENTIALS (0x8009030e)`——HTTPS 侧拿不到凭据 |

第二条的修法就是 pnpm 自己在 help 里给的那句：

```powershell
git config --global url."git@github.com:".insteadOf "https://github.com/"
```

### 三条 Git 写法各自的坑

| 写法 | 结果 |
|---|---|
| `git@github.com:pipefactory/dsh-plugin-btw.git` | `ERR_PNPM_UNSUPPORTED_PROTOCOL`：pnpm 12 把 `github.com:` 当成协议名。插件管理器把这个 spec **原样**转给 `pnpm add`，不会替它转成 URL 形式 |
| `git+ssh://git@github.com/pipefactory/dsh-plugin-btw.git` | 不再报协议错，但 pnpm 12 一律按宿主的规范 HTTPS 地址解析，于是要么撞上表里第二条的 `schannel` 报错，要么去问私有仓的匿名地址 |
| `github:pipefactory/dsh-plugin-btw` | 简写走 npm 的 GitHub 通道，取的是**匿名 HTTPS**；私仓匿名是 404，装不了 |

所以在本机（Windows + 沙箱 + 私仓）能稳定走通的只有第一节的路径安装。Git 路线适合有凭据的 CI 或另一台已配好 SSH 的机器，配好上面两条前提再用。

## 三、不用插件管理器的手动路线（最后手段）

profile 装不了包时（离线、包管理器被锁、profile 只读）可以手放，代价是要自己挂载：

1. 把整个 checkout 放进 `<profile>/node_modules/`，并**把目录名落成 `dsh-plugin-btw`**，即 `<profile>/node_modules/dsh-plugin-btw/package.json` 存在：

   ```powershell
   Copy-Item -Recurse <checkout> "$env:USERPROFILE\.dsh\profiles\web\node_modules\dsh-plugin-btw"
   ```

   `<checkout>` 是这份代码所在的目录（本工作区里是 `D:\my-playground\dsh-plugin-btw\codebase`；克隆到别处时目录名可能是 `dsh-plugin-btw`）。命令里显式写了目标名，所以源目录叫什么都不会装成 `<profile>/node_modules/codebase`。

2. 在 `<profile>/cordis.patch.yml` 末尾**顶格**追加：

   ```yaml
   - insert:
       - id: btw
         name: 'dsh-plugin-btw'
   ```

   这就是包自带 `cordis.patch.yml` 的内容；手写是因为这条路没有 bundle 登记，宿主不会自己去读它。

> **两种路线别混用。** 走这条路就**不要**把 `dsh-plugin-btw` 留在 `<profile>/package.json` 的 `dsh.profile.bundles` 里——包自带 patch 与手写 `insert` 各插一次，重复 `id: btw`，profile 直接加载失败（表现为整个 GUI 白屏）。之前用第一节装过的，先 `dsh plugin --profile web remove dsh-plugin-btw` 再走这条路。

## 四、生效并校验

重启 `dsh web`，刷新浏览器页面（浏览器半随插件下发，不刷新看不到新代码）。然后按顺序验三条：

1. 输入框敲 `/`：菜单里出现「随问」一行（带分叉图标）。
2. 敲 `/bt` 按 `Tab`，得到一颗 `/随问` 胶囊；在后面写一句话回车，卡片浮出并流式作答。
3. 问完之后看 `<DSH_HOME>/storages/btw/`（默认 `~/.dsh/storages/btw/`）：该会话的 `.jsonl` 出现，里面多了一行。

三条都过就装好了。只过第一条说明浏览器半加载了但 Host 半没生效，重启后刷新；一条都不过，看下面的「装不上时」。

## 卸载

插件管理器装的：

```powershell
dsh plugin --profile web remove dsh-plugin-btw
```

然后重启 DSH、刷新页面。`dependencies` 与 `dsh.profile.bundles` 都会被摘掉。

手动路线装的：删掉 `<profile>/cordis.patch.yml` 里的那段 `insert`，再删 `<profile>/node_modules/dsh-plugin-btw`。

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
- **路径安装是软链**：checkout 挪位置后 profile 指向空，需要重装；拷进 `node_modules` 的手动路线没有这个问题。

## 装不上时

| 现象 | 多半是 | 处理 |
|---|---|---|
| `ERR_PNPM_UNSUPPORTED_PROTOCOL`，`Unsupported protocol "github.com:"` | 给的是 `git@github.com:owner/repo.git` 这种 SCP 写法 | 改成本地绝对路径（第一节）；或按第二节配好改写成 `git+ssh://` |
| `ERR_PNPM_GIT_RESOLVE_FAILED`，`git ls-remote failed` | pnpm 12 把 Git 依赖按 HTTPS 解析，而私仓只认 SSH；沙箱里的 ssh 还可能起不来 | 做第二节的 `insteadOf` 改写；沙箱里另把 `core.sshCommand` 指向 `C:/Windows/System32/OpenSSH/ssh.exe` |
| `schannel: AcquireCredentialsHandle failed: SEC_E_NO_CREDENTIALS` | 同上，HTTPS 侧没有可用凭据 | 做 `insteadOf` 改写，或直接走路径安装 |
| `plugin-manager: a local path must be absolute` | 路径写成了相对的 | 写完整盘符路径 |
| `/` 菜单里没有「随问」 | bundle 没登记，或 `insert` 写到了另一个 profile | `dsh --profile web --dump-config` 查 `id: btw`；确认重启的是同一个 `dsh web` |
| 整个 GUI 白屏 / 重复 `id: btw` | 手写 `insert` 与 `dsh.profile.bundles` 各挂了一次 | 只留一处：管理器装的就删掉手写的 `insert`，手动装的就从 bundles 里摘掉 |
| 白屏，但日志说重复声明（`Identifier 'PLUGIN_ID' has already been declared`） | 另一个客户端插件在顶层声明了同名变量 | 卸载最近装的那个插件，重启刷新 |
| 敲 `/btw` 没反应 | 浏览器半还是旧缓存 | 刷新页面（不是重启 DSH）；Host 半改动才需要重启或重载 profile patch |
| 卡片出现，但历史是空的 | 之前没有成功写入记录 | 看 `storages/btw/` 是否有该会话的 jsonl；没有说明 Host 半没生效 |

更多使用上的问题见 [README](README.md)。
