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

## [auto-enable-actions-after-fork.user.js](auto-enable-actions-after-fork.user.js) · v3.6.0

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
| **1A 等待 Fork 导航** | `/{owner}/{repo}/fork` | 在 capture 阶段监听表单 `submit` + 按钮点击（按按钮文本 `Create fork` 匹配，**不依赖会变的 CSS class**，如 `span.prc-Button-Label-*`）。`submit` 用 OR 判断：`event.submitter` 存在时必须是 `Create fork` 按钮；`event.submitter === null` 时核对提交的 form 是 GitHub 的 fork 表单（action 为 `/{owner}/{repo}/fork`），不因缺少 submitter 拒绝捕获，同时排除「已有 fork」表单。**停留在 fork 页本身也会按页面状态启动轻量 URL 跳转监听**（含 Turbo/pjax SPA 进入 fork 页）。这一阶段只写轻量 `ghfaa:pending`（上游 `/{owner}/{repo}` + 来源 `submit`/`click`/`page` + `armedAt`），**不创建正式检测任务、不启动 1 小时 TTL、不消耗 fork 完成等待时间**；用户停留在 fork 页多久都不计入超时。停留在上游仓库路径下时 `armedAt` 自动续期（等待是“活的”），离开 fork 流程却未确认到目标 URL 时以 30 分钟 `pendingTtl` 清理（非 1 小时任务 TTL），避免临时状态无限积累；`armedAt` 每次新意图/重新进入 fork 页会重置。**不猜 fork 目标**（owner 下拉框、repo 名称字段都不采信）。 |
| **1B 确认目标 URL** | 实际跳转到的目标新仓库 URL | 只有 intent 已在阶段 1A 记录（submit/click 捕获，或 fork 页状态武装的 pending），**且**当前 URL 已验证是目标新仓库（`/owner/repo` 两段路径，不是上游、不在 `/fork` 流程；页面的 `octolytics-dimension-repository_parent_nwo` meta 指向上游，或在 DOM 过渡态下退而要求 `is_fork=true` 且 owner 为登录用户）时，才创建正式检测任务并开始计 **1 小时 TTL**（从确认跳转的时刻起算，不是从打开 fork 页/点击/submit 起算）。普通仓库导航（无 pending、或 identity 不匹配）**不会**创建任务。重命名/组织 fork 由实际落点 URL + parent 身份验证确认。 |
| **2 等仓库完成 + 5 秒延迟** | 已确认的目标新仓库 URL | 基于阶段 1B 已创建的任务：MutationObserver 驱动快速路径，兜底轮询**起步 5s**，随任务等待时长梯度降频到 10s / 20s / 30s / 60s，任务 1 小时超时中止（从确认时刻起算）；目标仓库连续 3 次 404 也中止。**仅当**页面是完整的仓库主页（route meta + 仓库 shell + 导航 + 已渲染内容、身份 meta 与解析出的 owner/repo 一致）、fork 表单 / 进度片段已消失、**且页面上不再出现 "Forking ... It should only take a few seconds." 的进行中提示**（双重验证）才确认 Fork 创建完成。**确认完成之后**再额外等待完整 **`postForkReadyDelay: 5000` ms**（从确认完成时刻起算，不是从 URL 出现/轮询间隔/页面稳定等待中折算；等待期间若任务被取消、过期或身份验证失败则不会打开 Actions）；延迟结束后才 `GM_openInTab(active:false)` 打开后台 Actions 页（URL hash 携带 attempt id），任务在打开时消费（SPA 安全），同一任务只计时/打开一次。 |
| **3 后台页面交互** | 后台标签页的 Actions 页 | **纯浏览器交互，不做 API 探测 / 后端权限验证**（并已删除旧的双探测）。页面无授权按钮（已渲染）→ 以 `no-action-needed` 结束（不是失败）；找到官方授权按钮 → 按文本 / Primer tooltip-host 模式（`aria-describedby` 指向的 tooltip）定位 → **只点击一次**（记录 `clicked:true`）→ 有限时间内等待页面导航/渲染：预期 Actions 页已渲染、无待授权 banner 且无明确错误 → `done`；404 / 离开 Actions 页 / banner 仍在 → `failed`；仍在加载或无法识别 → `unknown`（不伪造成功）。404 仍自动重载最多 2 次；结果写回 GM 存储，打开方收到通知后关闭后台标签页。 |

存储分工：

- `sessionStorage`（`ghfaa:pending`）——阶段 1A 的轻量 fork 导航观察状态（上游 + 意图来源 + `armedAt`）；不参与 1 小时任务 TTL，离开流程后按 `pendingTtl` 清理，随标签页生死。
- `sessionStorage`（`ghfaa:task`）——阶段 1B 在确认目标 URL 后才创建的正式检测任务（`createdAt` 即 1 小时 TTL 起点），随标签页生死，天然隔离“别的标签页/别的时刻的 fork”。
- GM 存储（`ghfaa:attempts`）——跨标签页握手与完成通知的 attempt 表，按 attemptId 索引，15 分钟 TTL 自动清理。

防呆设计：

- 正式任务 TTL 1 小时（随等待时长梯度降频轮询），**从确认落到目标新仓库 URL 的时刻起算**；阶段 1A 停留不消耗它；`pendingTtl` 30 分钟仅用于清理离开 fork 流程后的临时观察状态；attempt TTL 15 分钟；打开方有 125 秒看门狗强制收尾，后台标签页不会永久残留。
- Fork 创建**确认完成**后额外等待 `postForkReadyDelay: 5000` ms（独立计时，不计入 1 小时超时）才打开 Actions 页；等待期间任务取消 / 过期 / 身份验证失败不会打开；同一任务只等待、打开一次。
- 目标仓库连续 3 次 404（不可访问）立即中止；若中途恢复正常则计数清零。
- Actions 页短暂 404（“fork queued” 异步建库）时自动重载，最多 2 次。
- 授权按钮点击只执行一次（记录 `clicked`）；点击后有限等待页面导航/渲染：正常进入预期 Actions 页且无待授权状态/明确错误才 `done`；banner 一直不消失 → 如实报 `failed`，**不假装成功**；仍在加载或无法识别 → `unknown`。
- 页面没有授权按钮（且已渲染）→ `no-action-needed` 正常结束（**不是失败**），不等待按钮出现、不查 API、不额外证明权限。
- 按钮定位同时兼容“文字在按钮内”与“文字在 tooltip 里（按钮本身无文字）”两种 Primer 形态。
- 只有确认落到目标新仓库 URL（两段仓库路径 ≠ 上游，且页面 identity 指向该上游的 fork）才会创建正式任务；随便导航到别的仓库不会触发。

### Actions 页面交互（v3.6.0：移除 API 探测，纯浏览器交互）

阶段 3 的职责是**尝试完成 GitHub Fork Actions 首次授权操作**，而不是证明 GitHub 后端权限状态。因此：

- **已完全移除** `GET /repos/{owner}/{repo}/actions/permissions` 的 API 探测、`GM_xmlhttpRequest` 权限与 `@connect api.github.com` 声明、`probeActionsApi` / `combineProbeVerdicts` / 并行探测调度与迟到响应清理。原因：该 API 的 `enabled` 只代表仓库级 Actions 权限开关，不能判断 Fork 是否完成首次启用确认（community Discussion #211109 中有 API 返回 `enabled:true` 而页面仍显示待启用的案例）。
- **没有授权按钮**（页面已渲染）→ 直接以 `no-action-needed` 结束；不等待按钮出现、不查询 API、不额外证明权限、不报告为失败。
- **找到授权按钮** → 点击**一次**（记录 `clicked: true`，避免重复点击）→ 有限时间内等待必要的页面导航/渲染。
- **点击后结果**：页面正常进入预期的 Actions 页且没有明确错误或待授权状态 → `done`；404 / 离开 Actions 页 / 待授权 banner 仍在 → `failed`；页面仍在加载超出有限时间或无法识别 → `unknown`（停止，不伪造成功）。
- 按钮/横幅消失本身**不是**点击成功的充分证据（加载中或 404 页面不算成功）；但点击后不再做额外后端权限验证，也不增加 API 请求或复杂轮询。
- 404 处理与自动重载、`finish()` 幂等、任务清理与收尾机制保持不变。

### 覆盖范围与已知限制

- 适用于所有仓库的 fork；只对**本次 fork 流程**生效（正式任务仅在 pending 存在且有证据确认落到目标新仓库 URL 时创建，之后还有任务新鲜度校验），手动浏览普通仓库/旧 fork 不会触发。为避免漏检，仅停留在 fork 页 `/{owner}/{repo}/fork` 也会启动轻量 URL 跳转监听（即使 submit/click 监听器都没捕获），但该监听只记录 pending，不创建任务、不消耗 1 小时 TTL。
- `active:false` 是向浏览器请求后台打开，个别浏览器配置下仍可能短暂抢占焦点。
- GitHub 更改 banner 或授权按钮文案会导致脚本超时并报 `failed`（不会误点别的按钮）；界面语言非英文时同理（按英文文案匹配）。
- 超大仓库的 fork 进入异步队列（“fork queued”）时，redirect 可能先落回上游页；脚本会继续等（停在流程内 pending 自动续期），目标 URL 落定后按上面的 identity 验证创建任务。
- 正式任务的 1 小时 TTL 只在确认落到目标新仓库 URL 时开始；**在 Fork 页久留不消耗它**（阶段 1A 只维护轻量 `ghfaa:pending`，与 1 小时 TTL 无关）。
- 仅覆盖 `github.com`，不支持 GitHub Enterprise。

### 隐私

脚本运行期间不会通过 XHR、fetch 等方式主动向第三方服务器上传用户数据。Fork 任务状态保存在本地 `sessionStorage`，跨标签页的尝试状态保存在 Tampermonkey GM 存储中。脚本会通过页面导航访问 GitHub 仓库及 Actions 页面，这是功能正常运行所需的网络活动；脚本不包含任何 API 探测请求（已移除 `GM_xmlhttpRequest` / `@connect api.github.com`），不向任何非 GitHub 第三方发送数据。脚本配置了 `@updateURL` 和 `@downloadURL`；用户脚本管理器可能据此访问 GitHub 检查或下载脚本更新，这是管理器的更新行为，不是脚本运行逻辑。

### 手动测试清单

1. 打开任意上游仓库 `/fork` → Console 出现 `Fork page armed for URL-transition watch (stage A — no formal task, no 1h TTL yet): /upstream/repo`（只武装轻量观察，无正式任务）。
2. 点 Create fork → Console 出现 `Fork creation intent recorded via click (stage A — no formal task, no 1h TTL yet): /upstream/repo`。
3. 跳转到浏览器实际的目标 `/{你}/{repo}` → Console 出现 `Target repository URL confirmed: ... (fork of /upstream/repo) — formal task created; the 1h completion TTL starts now.`；等仓库主页完整且 `Forking ...` 提示消失后出现 `Fork creation confirmed complete: ... — waiting 5000ms after completion before opening Actions.`，**完整 5 秒后**出现 `Post-fork 5000ms delay complete: opening Actions ...` 与 `Fork page reached ... opening Actions in a background tab.`。5 秒内不该提前打开 Actions 标签页。
4. 后台标签页打开 Actions → 有授权按钮则自动点击一次 → 页面正常进入 Actions → `done workflows enabled` → 后台标签页自动关闭。
5. 对一个 Actions 已启用（无授权按钮）的 fork 重复一遍 → 出现 `no-action-needed ...`（正常结束，不是失败）。
6. 在 fork 页停留超过 1 小时再点 Create fork 并完成跳转 → 仍应正常创建任务并触发（阶段 1A 的久留不消耗 1 小时 TTL）；确认目标 URL 后 1 小时内仓库页仍未完成才会超时（`Fork task timed out ...`）。目标仓库连续 3 次 404 也会中止。
7. 停在 fork 页不动、不点 Create fork → 不应创建正式任务，也不应有任何 Actions 标签页。
8. 点击授权后在 5 秒延迟等待期间删除 `ghfaa:task`（取消）或让页面离开已确认的 fork 身份 → 不应打开 Actions 标签页。

### 开发自测

`scripts/smoke.mjs`、`scripts/fork-completion.test.mjs` 与 `scripts/phase3-page.test.mjs` 是纯 stub 测试（无浏览器），用 Deno / Node 跑：

```
deno run -A --no-check scripts/smoke.mjs
node scripts/fork-completion.test.mjs
deno run -A --no-check scripts/phase3-page.test.mjs
```

覆盖：阶段 1A（打开 fork 页/捕获 submit/click 只写 `ghfaa:pending`，**不**创建正式任务、**不**启动 1 小时 TTL；submit OR 判断含 `submitter === null` + fork 表单）；阶段 1B（只有确认落到目标新仓库 URL——parent identity meta 与上游一致，或过渡态 fallback `is_fork` + owner=登录用户——才创建正式任务并从此起算 TTL；无 pending/无 identity 的任意仓库导航不触发；URL 离开 /fork 但身份不符不触发；`pendingTtl` 到期清理不留残留）；阶段 2（完成判定：仓库 shell/内容/身份、fork 表单消失、`Forking ...` 提示双重验证、梯度降频/TTL/404 三次中止、隐藏标签页、SPA 重渲染去重、重命名 fork、跨文档加载续接）；**5 秒延迟**（生产配置 `postForkReadyDelay: 5000`；实际时序：Fork 仍在创建时不打开，确认完成起算完整延迟，延迟内不提前打开、多次 DOM 变化不重置/不重复打开，任务取消/过期/身份验证失败期间不打开，同一任务只打开一次）；阶段 3（`phase3-page.test.mjs`：无授权按钮 → `no-action-needed` 正常结束且非失败；找到按钮 → 只点击一次并记录 `clicked`；点击后页面正常渲染 → `done`；点击后 404 / banner 不消失 → `failed`；banner 消失但仍在加载 → 不提前 `done`；加载/持续 churn / DOM 读取异常超时 → `unknown` 且绝不伪造成功；404 重载最多 2 次；`finish()` 幂等与结束后不再检测）。真实浏览器行为仍以「手动测试清单」为准（stub 不能替代真 DOM/真会话）。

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
