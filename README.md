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

## [auto-enable-actions-after-fork.user.js](auto-enable-actions-after-fork.user.js) · v3.7.1

点击 **Create fork** 之后，自动等新 fork **真正创建完成**，再在**后台标签页**（`active:false`）里打开它的 Actions 页面，自动点击 GitHub 官方的
**“I understand my workflows, go ahead and enable them”** 授权按钮，完成后自动关闭后台标签页。

全程不抢前台焦点、不拦截、不重复提交 GitHub 的原生 fork 行为，且**适用于所有仓库**的 fork（不限于某一个仓库）。

### 解决的问题

fork 出来的仓库默认禁用 workflows（页面上是
“Workflows aren't being run on this forked repository”），必须手动进 Actions 页点一次授权。批量 fork 时这一步非常繁琐，而且**不能在点完 Create fork 后立刻访问 Actions**——仓库可能还没建好。本脚本把“等仓库存在 → 后台开 Actions → 自动授权 → 关标签页”整条链路自动化。

### 使用

装好后无需任何配置：正常打开任意仓库的 `/fork` 页面、点 **Create fork** 即可。想看执行过程，在浏览器开发者工具 Console 里过滤 `[Fork Auto Actions]`。

### 工作原理（3 个阶段，阶段 1 分 A/B 两段 + 2 个存储）

| 阶段 | 触发页 | 做什么 |
|---|---|---|
| **1A 等待 Fork 导航** | `/{owner}/{repo}/fork` | 在 capture 阶段监听表单 `submit` + 按钮点击（按按钮文本 `Create fork` 匹配，**不依赖会变的 CSS class**，如 `span.prc-Button-Label-*`）。`submit` 用 OR 判断：`event.submitter` 存在时必须是 `Create fork` 按钮；`event.submitter === null` 时核对提交的 form 是 GitHub 的 fork 表单（action 为 `/{owner}/{repo}/fork`），不因缺少 submitter 拒绝捕获，同时排除「已有 fork」表单。`click` 用 `event.target.closest(...)` 匹配按钮外层的 `Create fork`（支持点击按钮内部 SVG/span）。**只有真实的 submit/click 意图才写 `ghfaa:pending`（`source: 'submit'`/`'click'`）；仅仅打开 `/fork` 页面不再按页面状态武装 pending**（已有 Fork 的 parent meta 只能证明 Fork 关系，不能证明是本次新建，因此取消了 page-source 创建正式任务的资格；宁可漏事件也不误触发）。pending 含上游 `/{owner}/{repo}` + 来源 + `armedAt`（绝对上限起点）+ `lastSeenAt`（仅在流程内刷新）；**不创建正式检测任务、不启动 1 小时 TTL、不消耗 fork 完成等待时间**。停在当前 fork 表单页或异步回跳的上游仓库根页会刷新 `lastSeenAt`（普通 issues/pulls/actions/blob 等子页面不会刷新）；离开流程后超过 `pendingTtl`（5 分钟）或超过绝对上限 `pendingMaxAge`（15 分钟）都会清理 pending。**不猜 fork 目标**（owner 下拉框、repo 名称字段都不采信）。 |
| **1B 确认目标 URL** | 实际跳转到的目标新仓库 URL | 只有 **真实 intent** 已在阶段 1A 记录（`source` 为 `submit` 或 `click`），**且**当前 URL 已验证是目标新仓库（`/owner/repo` 两段路径，不是上游、不在 `/fork` 流程；页面的 `octolytics-dimension-repository_parent_nwo` meta 指向上游，或在 DOM 过渡态下退而要求 `is_fork=true` 且 owner 为登录用户）时，才创建正式检测任务并开始计 **1 小时 TTL**（从确认跳转的时刻起算，不是从打开 fork 页/点击/submit 起算）。普通仓库导航、无 pending、或在 `/fork` 页面未点击后访问已有 Fork 都**不会**创建任务。重命名/组织 fork 由实际落点 URL + parent 身份验证确认。 |
| **2 等仓库完成 + 5 秒延迟** | 已确认的目标新仓库 URL | 基于阶段 1B 已创建的任务：MutationObserver 驱动快速路径，兜底轮询**起步 5s**，随任务等待时长梯度降频到 10s / 20s / 30s / 60s，任务 1 小时超时中止（从确认时刻起算）；目标仓库连续 3 次 404 也中止。**仅当**页面是完整的仓库主页（route meta + 仓库 shell + 导航 + 已渲染内容、身份 meta 与解析出的 owner/repo 一致）、fork 表单 / 进度片段已消失、**且不存在 Fork 进行中 banner**（专属结构检查 + 上下文文本正则：必须同时出现 `Forking <owner>/<repo>` 与 `It should only take a few seconds` 才算 banner；README 正文里的普通单词 `forking` 或单独那句短语**不会**阻止完成）才确认 Fork 创建完成。**确认完成之后**再额外等待完整 **`postForkReadyDelay: 5000` ms**（从确认完成时刻起算，不是从 URL 出现/轮询间隔/页面稳定等待中折算；等待期间若任务被取消、过期或身份验证失败则不会打开 Actions）；延迟结束后才 `GM_openInTab(active:false)` 打开后台 Actions 页（URL hash 携带 attempt id），任务在打开时消费（SPA 安全），同一任务只计时/打开一次。 |
| **3 后台页面交互** | 后台标签页的 Actions 页 | **纯浏览器交互，不做 API 探测 / 后端权限验证**。显式页面状态：`loading`（未渲染）/`error`（404/登录页）/`authorization-required`（已知禁用横幅）/`no-workflows`（明确无 workflow）/`usable`（渲染完成且出现正向 Actions UI 文本标记，如 `All workflows`、`Workflow runs`）/`unknown`。**只有稳定（连续两次规范化文本完全相同）且显示已知禁用横幅时**才点击官方授权按钮（按文本 / Primer tooltip-host 模式定位）**一次**（记录 `clicked:true`）；点击后有限时间内重新观察，只有页面达到**稳定的正向可用状态**（`usable` 或 `no-workflows`）才写 `done`——**仅 banner 消失不算成功**（loading/错误/其他提示/未知都不算）。有正向证据的已启用/无 workflow 且无按钮页面 → `no-action-needed`（不是失败）；404 → 自动重载最多 2 次后 `failed`；banner 一直存在 → `failed`；超时仍加载/无法识别 → `unknown`（不伪造成功）。结果写回 GM 存储，打开方收到通知后关闭后台标签页。 |

存储分工：

- `sessionStorage`（`ghfaa:pending`）——阶段 1A 的真实 submit/click 意图（上游 + 来源 + `armedAt` 绝对上限起点 + `lastSeenAt` 流程内刷新）；不参与 1 小时任务 TTL；离开流程按 `pendingTtl`、绝对上限按 `pendingMaxAge` 清理，随标签页生死。
- `sessionStorage`（`ghfaa:task`）——阶段 1B 在确认目标 URL 后才创建的正式检测任务（`createdAt` 即 1 小时 TTL 起点），随标签页生死，天然隔离“别的标签页/别的时刻的 fork”。
- GM 存储（`ghfaa:attempts`）——跨标签页握手与完成通知的 attempt 表，按 attemptId 索引，15 分钟 TTL 自动清理；读写全部异常隔离（损坏/过期条目在读写时剔除）。

防呆设计：

- 正式任务 TTL 1 小时（随等待时长梯度降频轮询），**从确认落到目标新仓库 URL 的时刻起算**；阶段 1A 停留不消耗它；pending 离开流程后 `pendingTtl` 5 分钟清理、并有 `pendingMaxAge` 15 分钟绝对上限（流程内再久也不会无限存活）；attempt TTL 15 分钟；打开方有看门狗强制收尾，后台标签页不会永久残留。
- Fork 创建**确认完成**后额外等待 `postForkReadyDelay: 5000` ms（独立计时，不计入 1 小时超时）才打开 Actions 页；等待期间任务取消 / 过期 / 身份验证失败不会打开；同一任务只等待、打开一次。
- 目标仓库连续 3 次 404（不可访问）立即中止；若中途恢复正常则计数清零。
- Actions 页短暂 404（“fork queued” 异步建库）时自动重载，最多 2 次。
- 授权点击前确认页面确实显示已知禁用横幅并稳定；点击只执行一次（记录 `clicked`）；点击后只有达到稳定的正向可用状态（`usable`/`no-workflows`）才 `done`；banner 一直存在 → 如实报 `failed`；仍在加载或无法识别 → `unknown`，**不假装成功**。
- 页面没有授权按钮（已渲染且稳定）→ `no-action-needed` 正常结束（**不是失败**），不等待按钮出现、不查 API、不额外证明权限。
- 按钮定位同时兼容“文字在按钮内”与“文字在 tooltip 里（按钮本身无文字）”两种 Primer 形态。
- 只有**真实 submit/click 意图** + 目标新仓库 URL 身份确认都会成立才会创建正式任务；仅在 `/fork` 页面停留不点击、随后访问已有 Fork 不会触发；普通 upstream 子页面不会续期 pending。
- GM 存储读写抛异常时监控器不崩溃、任务不静默丢失（存储恢复后可重试）；`GM_openInTab` 失败会记录明确的 `failed` attempt；listener 不可用时保留轮询 fallback；watchdog 仍会收尾。

### Actions 页面交互与状态机（v3.7.1）

阶段 3 的职责是**尝试完成 GitHub Fork Actions 首次授权操作**，而不是证明 GitHub 后端权限状态；**不存在对 `/repos/{owner}/{repo}/actions/permissions` 的 API 探测**（该端点 `enabled` 不能证明 Fork 首次工作流启用已完成，见背景中的 Discussion #211109）。

显式状态（全部基于路径/标题/readyState/文本，不编造 CSS selector）：

- `loading`：`document.readyState !== 'complete'` 或规范化正文过短 / DOM 读取失败。
- `error`：404 页面或登录页（标题 `Sign in to GitHub...`）。
- `authorization-required`：出现已知禁用横幅 `Workflows aren't being run on this forked repository`（并找到官方按钮）。
- `no-workflows`：已渲染页面出现明确的 no-workflows 文案。
- `usable`：已渲染页面出现正向 Actions UI 文本标记（`All workflows` / `Workflow runs`；这些标记在 2026-12-29 的公开 Actions 页观察到，Fork 首次启用后的真实页面仍需按手动测试清单验证）。
- `unknown`：已渲染但以上都不匹配（例如按钮存在却没有已知横幅、或只有普通正文）。

判定规则：

- **点击前**：必须确认已知禁用横幅出现、找到官方授权按钮，且连续两次规范化文本完全相同（稳定）才点击一次并记录 `clicked: true`；否则不点击。
- **点击后**：在 `verifyTimeout` 内重新观察；只有页面达到稳定的 `usable` 或 `no-workflows` 才写 `done`。banner/按钮消失本身**不是**成功证据（loading/错误/其他授权提示/无正向证据都不算）；banner 持续 → `failed`；超时仍无法识别 → `unknown`（不伪造成功）。
- **无按钮**的已渲染稳定页面：`usable` 或 `no-workflows` → `no-action-needed`（正常结束，不报告失败）。
- 404 自动重载（最多 2 次）、`finish()` 幂等、资源清理保持不变。

### 覆盖范围与已知限制

- 适用于所有仓库的 fork；只对**本次 fork 流程**生效（正式任务仅在真实 submit/click 意图 + 目标新仓库 URL 身份确认后创建）。**仅在 `/fork` 页面打开但不点击、随后访问已有 Fork 不会触发**（已移除 page-source pending 兜底）。
- 普通 upstream 子页面（issues/pulls/actions/blob 等）不会续期 pending；pending 有 `pendingMaxAge` 绝对上限。
- `active:false` 是向浏览器请求后台打开，个别浏览器配置下仍可能短暂抢占焦点。
- GitHub 更改 banner / 授权按钮文案 / Actions 正向 UI 文本标记会导致超时并报 `failed` 或 `unknown`（不会误点别的按钮、不会伪造成功）；界面语言非英文时同理（按英文文案匹配）。
- 超大仓库的 fork 进入异步队列（“fork queued”）时，redirect 可能先落回上游仓库根页；脚本会继续等（根页在流程内刷新 `lastSeenAt`，受绝对上限约束），目标 URL 落定后按 identity 验证创建任务。
- 正式任务的 1 小时 TTL 只在确认落到目标新仓库 URL 时开始；**在 Fork 页久留不消耗它**（阶段 1A 只维护轻量 `ghfaa:pending`，与 1 小时 TTL 无关）。
- 已在真实 Firefox 登录态（2026-12-29）完成一次完整验证：`actions/first-interaction` → Fork → Phase 2 完成确认 → 5 秒延迟 → 后台 Actions → 自动点击启用 → 页面无待启用横幅并显示 `All workflows`/`Workflow runs`；同时发现并修复了弯引号横幅匹配问题。
- 已支持基于真实 Firefox 登录态核对的新版 React 仓库页标记（`react-app-name=code-view`、`data-router-route-id=codeViewRepoRoute`、`current-repo-nwo`、`data-testid=fork-parent`/`directory-content`/`repo-name-link`、`main#ui-service-main-content`），同时保留经典仓库页标记；GitHub 若再次改版需真实浏览器复核并更新。
- 正向 `usable`/`no-workflows` 文本标记来自公开 Actions 页观察；Fork 首次启用完成后的真实 DOM（含无 workflow 的 fork）**尚未在真实浏览器确认**，需按手动测试清单验证，不可把 stub 测试当作 E2E。
- Fork 进度 banner 的专属 DOM 结构尚未在真实页面确认；当前使用既有 fork 表单/进度片段结构 + 上下文文本正则（`Forking <owner>/<repo>` 与 `It should only take a few seconds` 同现），如 GitHub 结构/文案变化需真实浏览器复核并更新。
- **不再拦截/阻止 GitHub 原生 fork 提交**；脚本只做被动 capture 监听。
- 仅覆盖 `github.com`，不支持 GitHub Enterprise。

### 隐私

脚本运行期间不会通过 XHR、fetch 等方式主动向第三方服务器上传用户数据。Fork 任务状态保存在本地 `sessionStorage`，跨标签页的尝试状态保存在 Tampermonkey GM 存储中。脚本会通过页面导航访问 GitHub 仓库及 Actions 页面，这是功能正常运行所需的网络活动；脚本不包含任何 API 探测或权限查询请求，不向任何非 GitHub 第三方发送数据。脚本配置了 `@updateURL` 和 `@downloadURL`；用户脚本管理器可能据此访问 GitHub 检查或下载脚本更新，这是管理器的更新行为，不是脚本运行逻辑。

### 手动测试清单

1. 打开任意上游仓库 `/fork`，**不点击** Create fork → Console 不出现 pending 武装日志、不创建任务；随后手动访问一个已存在的、parent 指向该上游的 Fork → 不应创建正式任务、不应打开 Actions 标签页。
2. 点 Create fork（或点按钮内部文字/SVG）→ Console 出现 `Fork creation intent recorded via ... (stage A — no formal task, no 1h TTL yet): /upstream/repo`。
3. 跳转到浏览器实际的目标 `/{你}/{repo}` → Console 出现 `Target repository URL confirmed: ... — formal task created; the 1h completion TTL starts now.`；等仓库主页完整且 Forking banner 消失后出现 `Fork creation confirmed complete: ... — waiting 5000ms after completion before opening Actions.`，**完整 5 秒后**出现 `Post-fork 5000ms delay complete: opening Actions ...` 与 `Fork page reached ... opening Actions in a background tab.`。5 秒内不该提前打开 Actions 标签页。
4. 后台标签页打开 Actions → 有已知禁用横幅且找到官方按钮（页面稳定）→ 自动点击一次 → 页面达到稳定的可用状态（出现 `All workflows`/`Workflow runs` 等正向标记）→ `done workflows enabled ...` → 后台标签页自动关闭。
5. 对一个 Actions 已启用/无 workflow（无授权按钮）的 fork 重复一遍 → 若页面含正向标记或无 workflow 文案 → `no-action-needed ...`（正常结束，不是失败）；若页面无法识别正向标记则会超时报 `unknown`（不是成功）。
6. Fork 页长时间停留（> `pendingTtl` 5 分钟但 < `pendingMaxAge` 15 分钟）再点 Create fork 并跳转 → 仍可工作；停在普通 upstream 子页（issues/pulls/actions/blob）不会无限续期；超过绝对上限 `pendingMaxAge` 后 pending 被清理。
7. 异步 Fork 回跳到上游仓库根页时继续等待，随后落到目标 Fork URL 才能创建任务；reload 后若已有真实 pending/task 会恢复。
8. 目标仓库 README 含普通单词 `forking` 或单独 `It should only take a few seconds`（不是 Forking banner）→ 不应阻止 Fork 完成；真正的 `Forking <owner>/<repo>. It should only take a few seconds.` banner 存在时必须继续等待；banner 消失但仓库 shell 未完整时不能提前打开 Actions。
9. 点击授权后在 5 秒延迟等待期间删除 `ghfaa:task`（取消）或让页面离开已确认的 fork 身份 → 不应打开 Actions 标签页。
10. 真实浏览器专项验证（stub 无法覆盖）：在真实的、刚完成首次启用（有 workflow / 无 workflow 两种情况）的 Fork Actions 页确认 `usable`/`no-workflows` 文本标记是否成立；若 GitHub 更改 DOM/文案需更新标记。GM 存储/`GM_openInTab` 抛异常场景为 stub 模拟，真实管理器异常行为需人工抽查。

### 开发自测

`scripts/smoke.mjs`、`scripts/fork-completion.test.mjs` 与 `scripts/phase3-page.test.mjs` 是纯 stub 测试（无浏览器），用 Deno / Node 跑：

```
deno run -A --no-check scripts/smoke.mjs
node scripts/fork-completion.test.mjs
deno run -A --no-check scripts/phase3-page.test.mjs
```

覆盖：阶段 1A（仅真实 submit/click 记录 `ghfaa:pending`；`submitter === null` + fork 表单；按钮内部子元素 click；无关按钮不捕获；重复事件不产生重复任务；多 upstream 切换；打开 `/fork` 不点击后访问已有 Fork 不触发）；阶段 1B（只有确认落到目标新仓库 URL 且来源为 submit/click 才创建正式任务并起算 1 小时 TTL；身份 fallback）；pending 生命周期（流程内长停留、普通 upstream 子页不续期、异步回跳上游根页、离开流程到期、`pendingMaxAge` 绝对上限）；阶段 2（完成判定、Forking banner 上下文匹配、README 普通 `forking`/短语不误判、shell 未完整不提前打开、梯度降频/TTL/404 三次中止、SPA 重渲染、重命名 fork、跨文档加载续接）；**5 秒延迟**（固定延迟、确认起算、取消/过期/身份失败不打开、只一次）；阶段 3（正向证据状态机：无按钮 `no-action-needed`、no-workflows、点击前稳定禁用态确认、只点一次并记录 `clicked`、点击后稳定 `usable` 才 `done`、banner 不消失/404/登录页/按钮消失无正向证据 → failed/unknown 且绝不伪造成功、加载/churn/DOM 异常、404 重载、`finish()` 幂等）；跨标签页与 GM 异常（`GM_openInTab` 失败、GM 读写抛异常不丢任务并可恢复重试、listener 不可用轮询 fallback、watchdog、多 attempt、损坏/过期地图清理、迟到回调不影响终态）。真实浏览器行为仍以「手动测试清单」为准（stub 不能替代真 DOM/真会话）。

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
