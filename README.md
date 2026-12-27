# github-fork-actions-userscripts

This is the script of tampermonkey. Before using it, please make sure you have <a href="https://www.tampermonkey.net/" target="_blank">installed</a>

takomitkm 的 GitHub fork / Actions 自动化用户脚本合集。当前包含 1 个脚本，后续同类脚本也会放进这里。

## Install

Click the <a href="https://raw.githubusercontent.com/takomitkm/github-fork-actions-userscripts/main/auto-enable-actions-after-fork.user.js" target="_blank">link</a> to install

- 需要 Tampermonkey 或 Violentmonkey（不支持 Greasemonkey 4 的 `GM.*` API）。
- 点开上面的 raw `.user.js` 链接，Tampermonkey 会直接弹出安装页；脚本头带 `@updateURL`/`@downloadURL`，后续版本更新会自动提示。
- 也可以手动复制 raw 地址安装：`https://raw.githubusercontent.com/takomitkm/github-fork-actions-userscripts/main/auto-enable-actions-after-fork.user.js`

## Maintenance & Issues

本仓库是唯一维护入口，问题反馈：<a href="https://github.com/takomitkm/github-fork-actions-userscripts/issues" target="_blank">takomitkm/github-fork-actions-userscripts/issues</a>

## [auto-enable-actions-after-fork.user.js](auto-enable-actions-after-fork.user.js) · v3.3.1

点击 **Create fork** 之后，自动等新 fork **真正创建完成**，再在**后台标签页**（`active:false`）里打开它的 Actions 页面，自动点击 GitHub 官方的
**“I understand my workflows, go ahead and enable them”** 授权按钮，完成后自动关闭后台标签页。

全程不抢前台焦点、不拦截、不重复提交 GitHub 的原生 fork 行为，且**适用于所有仓库**的 fork（不限于某一个仓库）。

### 解决的问题

fork 出来的仓库默认禁用 workflows（页面上是
“Workflows aren't being run on this forked repository”），必须手动进 Actions 页点一次授权。批量 fork 时这一步非常繁琐，而且**不能在点完 Create fork 后立刻访问 Actions**——仓库可能还没建好。本脚本把“等仓库存在 → 后台开 Actions → 自动授权 → 关标签页”整条链路自动化。

### 使用

装好后无需任何配置：正常打开任意仓库的 `/fork` 页面、点 **Create fork** 即可。想看执行过程，在浏览器开发者工具 Console 里过滤 `[Fork Auto Actions]`。

### 工作原理（3 个阶段 + 2 个存储）

| 阶段 | 触发页 | 做什么 |
|---|---|---|
| **1 记录意图** | `/{owner}/{repo}/fork` | 在 capture 阶段监听表单 `submit` + 按钮点击（按按钮文本 `Create fork` 匹配，**不依赖会变的 CSS class**，如 `span.prc-Button-Label-*`）。`submit` 用 OR 判断：`event.submitter` 存在时必须是 `Create fork` 按钮；`event.submitter === null` 时核对提交的 form 是 GitHub 的 fork 表单（action 为 `/{owner}/{repo}/fork`），不因缺少 submitter 拒绝捕获，同时排除「已有 fork」表单。**停留在 fork 页本身也会按页面状态启动 URL 跳转监听**（含 Turbo/pjax SPA 进入 fork 页），所以即使 submit/click 都没捕获，跳转到新仓库 URL 后仍会启动阶段 2。只记录，不拦截；此时**只存上游 `/{owner}/{repo}` 与记录时间，不猜 fork 目标**（owner 下拉框、repo 名称字段都不采信）。 |
| **2 等仓库存在** | 点击后浏览器实际跳转到的 URL | fork 目标由**浏览器实际跳转到的两段路径**决定（第一个非上游的 `/{owner}/{repo}`），支持重命名/组织 fork。MutationObserver 驱动快速路径，兜底轮询 **起步 5s**，随等待时长梯度降频到 10s / 20s / 30s / 60s，1 小时超时中止；目标仓库连续 3 次 404 也中止。仅当页面是完整的仓库主页（route meta + 仓库 shell + 导航 + 已渲染内容、身份 meta 与解析出的 owner/repo 一致）、fork 表单 / 进度片段已消失、**且页面上不再出现 "Forking ... It should only take a few seconds." 的进行中提示**（双重验证）才触发；任务**立即消费**防止 SPA 重渲染重复触发；`GM_openInTab(active:false)` 打开后台 Actions 页，URL hash 携带 attempt id。 |
| **3 后台授权** | 后台标签页的 Actions 页 | 轮询找 banner 文案 → 按文本 / Primer tooltip-host 模式（`aria-describedby` 指向的 tooltip）定位官方授权按钮 → 点击 → 20 秒内确认 banner 消失 → 结果写回 GM 存储 → 打开方收到通知后关闭后台标签页。 |

存储分工：

- `sessionStorage`（`ghfaa:task`）——本标签页的 fork 意图（fork 页的页面状态也会武装它），随标签页生死，天然隔离“别的标签页/别的时刻的 fork”。
- GM 存储（`ghfaa:attempts`）——跨标签页握手与完成通知的 attempt 表，按 attemptId 索引，15 分钟 TTL 自动清理。

防呆设计：

- 任务 TTL 1 小时（随等待时长梯度降频轮询）、attempt TTL 15 分钟；打开方有 125 秒看门狗强制收尾，后台标签页不会永久残留。
- 目标仓库连续 3 次 404（不可访问）立即中止；若中途恢复正常则计数清零。
- Actions 页短暂 404（“fork queued” 异步建库）时自动重载，最多 2 次。
- 授权点击后 20 秒内 banner 没消失 → 如实报 `failed`，**不假装成功**。
- 按钮定位同时兼容“文字在按钮内”与“文字在 tooltip 里（按钮本身无文字）”两种 Primer 形态。

### 覆盖范围与已知限制

- 适用于所有仓库的 fork；只对**本次 fork 流程**生效（fork 目标必须来自实际跳转 URL + 任务新鲜度校验），手动浏览普通仓库/旧 fork 不会触发。为避免漏检，仅停留在 fork 页 `/{owner}/{repo}/fork` 也会开启 1 小时 TTL 的 URL 跳转监听（即使 submit/click 监听器都没捕获）；未跳转到新仓库 URL 时不会触发。
- `active:false` 是向浏览器请求后台打开，个别浏览器配置下仍可能短暂抢占焦点。
- GitHub 更改 banner 或授权按钮文案会导致脚本超时并报 `failed`（不会误点别的按钮）；界面语言非英文时同理（按英文文案匹配）。
- 超大仓库的 fork 进入异步队列（“fork queued”）时，redirect 可能先落回上游页；脚本会继续等，但你需在 1 小时 TTL 内访问一次新 fork 页面才会触发。
- 仅覆盖 `github.com`，不支持 GitHub Enterprise。

### 隐私

脚本运行期间不会通过 XHR、fetch 等方式主动向第三方服务器上传用户数据。Fork 任务状态保存在本地 `sessionStorage`，跨标签页的尝试状态保存在 Tampermonkey GM 存储中。脚本会通过页面导航访问 GitHub 仓库及 Actions 页面，这是功能正常运行所需的网络活动。脚本配置了 `@updateURL` 和 `@downloadURL`；用户脚本管理器可能据此访问 GitHub 检查或下载脚本更新，这是管理器的更新行为，不是脚本运行逻辑。

### 手动测试清单

1. 打开任意上游仓库 `/fork` → 点 Create fork → Console 出现 `Fork creation intent recorded: /upstream/repo ... target comes from the actual URL after redirect`。
2. 跳转到浏览器实际的目标 `/{你}/{repo}` → Console 出现 `Fork target resolved from the actual browser URL: ...`，然后 `Fork page reached ... opening Actions in a background tab`。
3. 后台标签页打开 Actions → 自动点击授权 → `done workflows enabled` → 后台标签页自动关闭。
4. 对一个 Actions 已启用的 fork 重复一遍 → 出现 `no disabled-workflow banner (already enabled or no workflows)`。
5. 等超过 1 小时再手动访问该 fork 首页 → 不应有任何动作（任务已过期）；目标仓库连续 3 次 404 也会中止。

### 开发自测

`scripts/smoke.mjs` 与 `scripts/fork-completion.test.mjs` 是纯 stub 测试（无浏览器），用 Deno / Node 跑：

```
deno run -A --no-check scripts/smoke.mjs
node scripts/fork-completion.test.mjs
```

覆盖意图记录（submit 的 OR 判断 + 页面状态武装）、submit 未捕获时的目标 URL 检测、实际 URL 解析目标（含重命名 fork）、fork 进行中提示双重验证、梯度降频/TTL/404 三次中止、后台授权与去重。真实浏览器行为仍以「手动测试清单」为准（stub 不能替代真 DOM）。

### 背景与现状（社区讨论 · 功能建议 · 替代方案）

GitHub 目前没有「新 Fork 自动启用 Actions」的账号级设置。相关社区讨论与做这个脚本的背景：

**社区讨论**

- [Discussion #123380 — Disable actions for all forks by default](https://github.com/orgs/community/discussions/123380)（2024 年）：提议把 Fork 的 Actions 默认关闭；状态 Closed · Unanswered，标记 In Backlog。
- [Discussion #202396 — Account-level controls to block GitHub Actions runs from forks](https://github.com/orgs/community/discussions/202396)。
- [#26704 — Stop github actions running on a fork](https://github.com/orgs/community/discussions/26704)：比较完整的历史讨论。主要争议：默认开启——Fork 后可以直接使用 CI，但可能继承上游的定时任务，浪费运行资源、产生通知；默认关闭——避免不必要的工作流运行，但真正想开发和维护 Fork 的人必须手动启用。GitHub 官方文档目前也明确说明 Fork 的工作流默认不运行，需要在 Actions 页面启用。
- 当时的建议：既然有人提出将 Fork 的 Actions 默认关闭，GitHub 也应该提供对称的可选设置，让用户可以选择默认开启，而不是强制所有 Fork 都采用同一种默认策略。

**tkm 提交的正式功能建议**

- [Discussion #214925 — Account-level preference to automatically enable GitHub Actions on forked repositories](https://github.com/orgs/community/discussions/214925)：takomitkm 于 2026 年 12 月 7 日提交，状态 Unanswered。提议内容：
  - 新 Fork 自动启用 Actions；
  - 提供批量启用已有 Fork 的选项；
  - 作为个人账号级别的 opt-in 设置，不改变其他人的默认行为。
- 注：#123380 是引用的反方背景，不是本人提交的 Discussion。

**目前能找到的替代实现**

1. **GitHub CLI：批量启用已有 Fork**（#214925 下面评论里给出的可直接使用的命令）

   ```bash
   gh repo list --fork --limit 100 \
     --json nameWithOwner \
     -q '.[].nameWithOwner' |
   while read -r repo; do
     gh api -X PUT "repos/$repo/actions/permissions" \
       -f enabled=true
   done
   ```

   它通过 GitHub REST API 修改仓库的 Actions 权限。限制：只能处理已有 Fork；新 Fork 仍然默认关闭；需要有对应仓库的管理权限；`--limit 100` 可以调整，但要注意 GitHub CLI 的分页和数量限制。

2. **Tampermonkey / 油猴脚本**：检索到过 GitHub Fork 相关的油猴脚本，但「GitHub Fork Default」实际上是修改 PR 默认目标分支的，不是启用 Actions 的；暂时没有找到一个能够可靠地在创建 Fork 后自动启用 Actions 的现成油猴脚本。

3. **一个值得注意的 API 陷阱**：[Discussion #211109 — How can I detect pending workflow enablement on a fork when the permissions API returns enabled: true?](https://github.com/orgs/community/discussions/211109) 指出：
   - `GET /repos/{owner}/{repo}/actions/permissions` 返回 `enabled: true`，不代表 Fork 的工作流已经通过首次启用确认；
   - GitHub 的 Fork 初始启用状态并没有一个明确公开的只读 API 字段；
   - 所以不能单纯依靠这个 API 判断是否已经完成 Fork 的首次授权。

   另一个相关讨论 [#104281 — Enable actions via API forked repos](https://github.com/orgs/community/discussions/104281)：有人验证了使用 PUT 请求启用 Actions 的方式；但要区分仓库级权限与 Fork 首次启用状态。

**方案对照（调研结论）**

| 方案 | 新 Fork 自动开启 | 已有 Fork 批量开启 |
|---|---|---|
| GitHub 原生设置 | 不支持 | 不支持 |
| GitHub CLI / REST API | 不支持自动应用新 Fork | 有条件支持，不能保证绕过首次启用确认 |
| Tampermonkey | 暂未找到现成实现 | 暂未找到现成实现 |

→ 本仓库就是「Tampermonkey · 新 Fork 自动开启」这一格的实现（已有 Fork 批量开启仍走上表的 gh CLI 方案）。

**为什么值得做 Tampermonkey 用户脚本**

1. 监听 GitHub 新建 Fork 后的页面跳转；
2. 识别 Fork 的 Actions 初始禁用提示；
3. 提供自动启用选项，或者自动点击 GitHub 的确认按钮；
4. 可以设置只对自己创建的 Fork 生效；
5. 提供全局开关，允许临时保留默认关闭行为。

它不需要等待 GitHub 修改产品，也不需要修改仓库里的 workflow YAML。调研时没有找到已经实现这一完整功能的现成脚本，因此没有用功能不匹配的油猴脚本冒充解决方案。

## License

[Apache-2.0](LICENSE)
