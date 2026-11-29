## 关联 issue

Fixes #

## 改了什么

<!-- 一两句，指向具体文件/行为；不要贴大段 diff。 -->

## 为什么

<!-- 用户可见的问题、触发条件、上次修复的版本（回归时）。 -->

## 验证

- [ ] `node --check lib/index.js lib/client.js lib/store.js` 通过
- [ ] 本地 `/btw` 流式、翻页、段尾、附件至少各走一遍
- [ ] 涉及模型解析/设置时，`meta: true` 的 `version/provider/model/effort/source` 正确
- [ ] 涉及 UI 时，桌面与窄视口各看一眼（菜单不被裁切/遮挡）

## 兼容性

- [ ] 未改公开接口与 `dsh.client` 注入
- [ ] 未改 jsonl 格式；若改了，写明迁移与回滚
- [ ] DSH / Node 版本要求无变化（有变化写在下方）

## 回滚

<!-- revert 本 PR 是否安全；需要备份哪些数据。 -->

## 自检

- [ ] 一个 PR 只解决一个 issue
- [ ] 提交信息 `type(scope): 摘要`，正文带 `Refs #N`
- [ ] 未 force push、未改写已推送历史
