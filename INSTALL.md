# 安装 随问（`dsh-plugin-btw`）

[README](README.md) 给了三步；这份文档收着它没写的：前置条件、Windows 写法、校验、卸载和删记录。

## 前置

| 项 | 要求 |
|---|---|
| DSH | 作者在 `0.2.2-rc.5`（Web GUI）上验证通过；其它版本未验证 |
| Node | 作者在 `26.4.0` 上验证通过；`package.json` 没有 `engines.dsh`，宿主不会在安装或启动时挡版本 |
| 平台 | 只声明了 `dsh.client.platform: web`；Chromium 系浏览器验证过，Firefox / Safari 未验证 |
| 包来源 | 包是 `private`、没上 npm，`dsh plugin add dsh-plugin-btw` 不可用；要手动放进 profile |

依赖的宿主公开接口：`connection.fetch.register`、`sessions.get(...).deriveMessages()`、`llm`、`inputTriggers.registerSource`、`slots`、`conversation.createDrafts()` 与 `input.addAttachments()`、`MarkdownText`。升级 DSH 后如果插件不加载或卡片不出现，先逐项核对这些签名。

## 一、让 profile 能解析到这个包

`<profile>` 指 `dsh` 的 profile 目录，默认在 `~/.dsh/profiles/<名字>/`（Windows 是 `%USERPROFILE%\.dsh\profiles\<名字>\`）。二选一。

### 拷贝（最省事）

```sh
cp -r dsh-plugin-btw ~/.dsh/profiles/web/node_modules/
```

```powershell
Copy-Item -Recurse dsh-plugin-btw "$env:USERPROFILE\.dsh\profiles\web\node_modules\"
```

结果应是 `<profile>/node_modules/dsh-plugin-btw/package.json` 存在。

### 链接（方便改代码）

把目录放在任意位置，在 `<profile>/package.json` 的 `dependencies` 里加一行：

```json
"dsh-plugin-btw": "link:C:/path/to/dsh-plugin-btw"
```

Windows 下正斜杠也认，比在 JSON 里写双反斜杠省事。

然后在 profile 目录装一次（`npm install` 或 `pnpm install`，跟着该 profile 用的包管理器走），让它建立链接。

## 二、在 profile 的 `cordis.patch.yml` 末尾加挂载

文件是 YAML 列表，在末尾**顶格**追加一项：

```yaml
- insert:
    - id: btw
      name: 'dsh-plugin-btw'
```

`id` 是挂载标识，profile 里必须唯一。

> **不要**同时把包写进 `<profile>/package.json` 的 `dsh.profile.bundles`。包自带的 `cordis.patch.yml` 也会插入 `id: btw`，两处叠加就成了重复 id，profile 直接加载失败。

## 三、生效并校验

重启 `dsh web`，刷新浏览器页面。然后按顺序验三条：

1. 输入框敲 `/`：菜单里出现「随问」一行（带分叉图标）。
2. 敲 `/bt` 按 `Tab`，得到一颗 `/随问` 胶囊；在后面写一句话回车，卡片浮出并流式作答。
3. 问完之后看 `<DSH_HOME>/storages/btw/`（默认 `~/.dsh/storages/btw/`）：该会话的 `.jsonl` 出现，里面多了一行。

三条都过就装好了。只过第一条说明浏览器半加载了但 Host 半没生效，重启后刷新；一条都不过，看下面的「装不上时」。

## 卸载

1. 删掉 `<profile>/cordis.patch.yml` 里那段 `insert`。
2. 删掉 `<profile>/node_modules/dsh-plugin-btw`（或 `dependencies` 里那行 `link:`），再装一次。
3. 重启 DSH，刷新浏览器。`/` 菜单里的「随问」应消失。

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

## 装不上时

| 现象 | 多半是 | 处理 |
|---|---|---|
| `/` 菜单里没有「随问」 | patch 里没有 `id: btw`，或写到了错误的 profile | 核对 `<profile>/cordis.patch.yml`；确认重启的是同一个 `dsh web` |
| 整个 GUI 白屏 / 插件加载失败 | 重复挂载（patch + `dsh.profile.bundles` 各一份） | 只留一处；删掉另一处后重启 |
| 白屏，但日志说重复声明（`Identifier 'PLUGIN_ID' has already been declared`） | 另一个客户端插件在顶层声明了同名变量 | 卸载最近装的那个插件，重启刷新 |
| 敲 `/btw` 没反应 | 浏览器半还是旧缓存 | 刷新页面（不是重启 DSH）；Host 半改动才需要重启或重载 profile patch |
| 卡片出现，但历史是空的 | 之前没有成功写入记录 | 看 `storages/btw/` 是否有该会话的 jsonl；没有说明 Host 半没生效 |

更多使用上的问题见 [README](README.md)。
