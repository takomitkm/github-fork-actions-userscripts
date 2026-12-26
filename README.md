# github-fork-actions-userscripts

takomitkm 的 GitHub fork / Actions 自动化用户脚本合集。当前包含 1 个脚本，后续同类脚本也会放进这里。

## [auto-enable-actions-after-fork.user.js](auto-enable-actions-after-fork.user.js) · v3.0.0

点击 **Create fork** 之后，自动等新 fork **真正创建完成**，再在**后台标签页**（`active:false`）里打开它的 Actions 页面，自动点击 GitHub 官方的
**“I understand my workflows, go ahead and enable them”** 授权按钮，完成后自动关闭后台标签页。

全程不抢前台焦点、不拦截、不重复提交 GitHub 的原生 fork 行为，且**适用于所有仓库**的 fork（不限于某一个仓库）。

### 解决的问题

fork 出来的仓库默认禁用 workflows（页面上是
“Workflows aren't being run on this forked repository”），必须手动进 Actions 页点一次授权。批量 fork 时这一步非常繁琐，而且**不能在点完 Create fork 后立刻访问 Actions**——仓库可能还没建好。本脚本把“等仓库存在 → 后台开 Actions → 自动授权 → 关标签页”整条链路自动化。

### 安装

需要 Tampermonkey 或 Violentmonkey（不支持 Greasemonkey 4 的 `GM.*` API）。

从 raw 链接安装：

```
https://raw.githubusercontent.com/takomitkm/github-fork-actions-userscripts/main/auto-enable-actions-after-fork.user.js
```

### 使用

装好后无需任何配置：正常打开任意仓库的 `/fork` 页面、点 **Create fork** 即可。想看执行过程，在浏览器开发者工具 Console 里过滤 `[Fork Auto Actions]`。

### 工作原理（3 个阶段 + 2 个存储）

| 阶段 | 触发页 | 做什么 |
|---|---|---|
| **1 记录意图** | `/{owner}/{repo}/fork` | 在 capture 阶段监听表单 `submit` + 按钮点击（按按钮文本 `Create fork` 匹配，**不依赖会变的 CSS class**，如 `span.prc-Button-Label-*`；submit 路径还会核对 submitter 按钮文本，排除「已有 fork」表单）。只记录，不拦截。任务写进 sessionStorage（预测 owner 取 Owner 下拉框选中项，回退 `meta[name=user-login]`）。 |
| **2 等仓库存在** | 跳转后的 `/{owner}/{repo}` | 轮询 `location.pathname`；仅当 **owner+repo 都与本次点击记录一致**、页面真实渲染出 “forked from ...”（fork 确实建好了）、任务未过期（10 分钟 TTL）才触发；任务**立即消费**防止 SPA 重渲染重复触发；`GM_openInTab(active:false)` 打开后台 Actions 页，URL hash 携带 attempt id。 |
| **3 后台授权** | 后台标签页的 Actions 页 | 轮询找 banner 文案 → 按文本 / Primer tooltip-host 模式（`aria-describedby` 指向的 tooltip）定位官方授权按钮 → 点击 → 20 秒内确认 banner 消失 → 结果写回 GM 存储 → 打开方收到通知后关闭后台标签页。 |

存储分工：

- `sessionStorage`（`ghfaa:task`）——本标签页的 fork 意图，随标签页生死，天然隔离“别的标签页/别的时刻的 fork”。
- GM 存储（`ghfaa:attempts`）——跨标签页握手与完成通知的 attempt 表，按 attemptId 索引，15 分钟 TTL 自动清理。

防呆设计：

- 任务 TTL 10 分钟、attempt TTL 15 分钟；打开方有 125 秒看门狗强制收尾，后台标签页不会永久残留。
- Actions 页短暂 404（“fork queued” 异步建库）时自动重载，最多 2 次。
- 授权点击后 20 秒内 banner 没消失 → 如实报 `failed`，**不假装成功**。
- 按钮定位同时兼容“文字在按钮内”与“文字在 tooltip 里（按钮本身无文字）”两种 Primer 形态。

### 覆盖范围与已知限制

- 适用于所有仓库的 fork；只对**本次点击**创建的 fork 生效（owner/repo 匹配 + 任务新鲜度双重校验），手动浏览旧 fork 不会触发。
- fork 到组织时，owner 推断依赖 Owner 下拉框选中项；推断不到就静默放弃本轮（不会误开别的仓库的 Actions）。
- `active:false` 是向浏览器请求后台打开，个别浏览器配置下仍可能短暂抢占焦点。
- GitHub 更改 banner 或授权按钮文案会导致脚本超时并报 `failed`（不会误点别的按钮）；界面语言非英文时同理（按英文文案匹配）。
- 超大仓库的 fork 进入异步队列（“fork queued”）时，redirect 可能先落回上游页；脚本会继续等，但你需在 10 分钟 TTL 内访问一次新 fork 页面才会触发。
- 仅覆盖 `github.com`，不支持 GitHub Enterprise。

### 隐私

无任何网络请求、不上传任何数据；所有状态只存在本机的 sessionStorage / GM 存储里。

### 手动测试清单

1. 打开任意上游仓库 `/fork` → 点 Create fork → Console 出现 `Fork creation intent recorded: owner/repo`。
2. 跳转到 `/{你}/{repo}` → 出现 `Fork page reached ... opening Actions in a background tab`。
3. 后台标签页打开 Actions → 自动点击授权 → `done workflows enabled` → 后台标签页自动关闭。
4. 对一个 Actions 已启用的 fork 重复一遍 → 出现 `no disabled-workflow banner (already enabled or no workflows)`。
5. 等超过 10 分钟再手动访问该 fork 首页 → 不应有任何动作（任务已过期）。

### 开发自测

`scripts/smoke.mjs` 是纯 stub 冒烟测试（无浏览器），用 Deno 跑：

```
deno run -A --no-check scripts/smoke.mjs
```

它驱动三条真实序列：fork 页面记录意图 → 跳转检测（含 4 种不该触发的守卫 + 过期任务清理）→ 后台 Actions 页授权并回报 `done`。真实浏览器行为仍以「手动测试清单」为准（stub 不能替代真 DOM）。

## License

[MIT](LICENSE)
