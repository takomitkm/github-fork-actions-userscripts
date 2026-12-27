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

## [auto-enable-actions-after-fork.user.js](auto-enable-actions-after-fork.user.js) · v3.5.0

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
| **2 等仓库完成** | 已确认的目标新仓库 URL | 基于阶段 1B 已创建的任务：MutationObserver 驱动快速路径，兜底轮询**起步 5s**，随任务等待时长梯度降频到 10s / 20s / 30s / 60s，任务 1 小时超时中止（从确认时刻起算）；目标仓库连续 3 次 404 也中止。仅当页面是完整的仓库主页（route meta + 仓库 shell + 导航 + 已渲染内容、身份 meta 与解析出的 owner/repo 一致）、fork 表单 / 进度片段已消失、**且页面上不再出现 "Forking ... It should only take a few seconds." 的进行中提示**（双重验证）才触发；任务**立即消费**防止 SPA 重渲染重复触发；`GM_openInTab(active:false)` 打开后台 Actions 页，URL hash 携带 attempt id。 |
| **3 后台授权** | 后台标签页的 Actions 页 | 每轮轮询并行跑「Actions 已启用状态双探测」（见下）：API 探测（`GET /repos/{owner}/{repo}/actions/permissions`，当前浏览器会话）与页面探测（复用现有横幅检测）。任一探测 `enabled` 立即判定已启用并结束；否则按原流程：轮询找 banner 文案 → 按文本 / Primer tooltip-host 模式（`aria-describedby` 指向的 tooltip）定位官方授权按钮 → 点击 → 20 秒内确认 banner 消失 → 结果写回 GM 存储 → 打开方收到通知后关闭后台标签页。 |

存储分工：

- `sessionStorage`（`ghfaa:pending`）——阶段 1A 的轻量 fork 导航观察状态（上游 + 意图来源 + `armedAt`）；不参与 1 小时任务 TTL，离开流程后按 `pendingTtl` 清理，随标签页生死。
- `sessionStorage`（`ghfaa:task`）——阶段 1B 在确认目标 URL 后才创建的正式检测任务（`createdAt` 即 1 小时 TTL 起点），随标签页生死，天然隔离“别的标签页/别的时刻的 fork”。
- GM 存储（`ghfaa:attempts`）——跨标签页握手与完成通知的 attempt 表，按 attemptId 索引，15 分钟 TTL 自动清理。

防呆设计：

- 正式任务 TTL 1 小时（随等待时长梯度降频轮询），**从确认落到目标新仓库 URL 的时刻起算**；阶段 1A 停留不消耗它；`pendingTtl` 30 分钟仅用于清理离开 fork 流程后的临时观察状态；attempt TTL 15 分钟；打开方有 125 秒看门狗强制收尾，后台标签页不会永久残留。
- 目标仓库连续 3 次 404（不可访问）立即中止；若中途恢复正常则计数清零。
- Actions 页短暂 404（“fork queued” 异步建库）时自动重载，最多 2 次。
- 授权点击后 20 秒内 banner 没消失 → 如实报 `failed`，**不假装成功**。
- 按钮定位同时兼容“文字在按钮内”与“文字在 tooltip 里（按钮本身无文字）”两种 Primer 形态。
- 只有确认落到目标新仓库 URL（两段仓库路径 ≠ 上游，且页面 identity 指向该上游的 fork）才会创建正式任务；随便导航到别的仓库不会触发。

### Actions 启用状态双探测（v3.5.0）

后台标签页（阶段 3）在**每轮轮询**里并行触发两个探测器，用 OR 逻辑组合，决定「Actions 是否已经启用」，无需任何 PAT：

- **API 探测** — `GET https://api.github.com/repos/{owner}/{repo}/actions/permissions`，经 `GM_xmlhttpRequest` 发送（`@grant GM_xmlhttpRequest` + `@connect api.github.com`，带当前浏览器会话、不配置 PAT），`fetch` 作为兜底。
  - 仅当 HTTP 2xx **且**响应 JSON 中 `enabled === true` → `enabled`；`enabled === false` → `disabled`。
  - 401/403/404、网络错误、超时（`apiProbeTimeout` 8s）、JSON 解析失败、2xx 但无布尔 `enabled` 以及其他任何异常 → `unknown`。
- **页面探测** — 复用现有 Actions 页禁用状态检测逻辑：页面出现 `Workflows aren't being run on this forked repository` 横幅 → `disabled`；页面完整渲染且连续 16 个 calm tick（≈8s）没有该横幅 → `enabled`；过渡态（404 重载中、仍在渲染、DOM 读取失败）→ `unknown`。**只是没看到禁用横幅 ≠ enabled**，故 `unknown` 不会触发提前结束。
- **组合（OR）**：任一探测 `enabled` → 组合立即 `enabled`（立即结束 attempt：写 `done`，打开方 `stopAll()` 停掉轮询 interval、价值变更监听器、看门狗，1.5s 后关闭后台标签页；正在跑的循环与 verify 循环也立刻返回）；只有两者都 `disabled` → `disabled`（**继续检测**：按原授权流程在横幅可见时找按钮、点击、验证）；其余组合一律 `unknown`（继续检测）。一个探测器的 `false`/`unknown` 永远不会覆盖另一个的 `true`。
- **调度与清理**：API 请求每个 poll tick 触发一次但从不 `await`（不阻塞页面探测与授权流程），同一时刻最多一个在飞（`apiInFlight` 防重复请求）；`finish()` 幂等、`terminated`/`disposed` 标志让终止后（或 reload 交接后）迟到的 API 响应、verify tick、定时器都变成空操作，不会重建任务也不会再触发清理。

**API 实测结果（2026-12-27，本机 curl 验证，未假设权限/请求方式必然可用）**：

- `api.github.com` 从 `github.com` 页面可达：github.com CSP `connect-src` 明确包含 `api.github.com`，且 CORS 返回 `Access-Control-Allow-Origin: *`（OPTIONS 预检 204 且允许 `Authorization`）。
- 但该端点**强制要求认证**：未认证（含公开仓库 `octocat/Hello-World`）返回 `401 {"message":"Requires authentication"}`。
- GitHub 的会话 cookie `_gh_sess` 是 **host-only**（`Set-Cookie` 没有 `domain=`，只发给 `github.com`），不会发给 `api.github.com`；且 CORS 只有通配 `*`、没有 `Access-Control-Allow-Credentials`，页面内 `fetch(credentials:'include')` 会被浏览器拦截。
- 细粒度/经典 PAT 在该端点也返回 `403 Resource not accessible by personal access token`（需要对应 Actions 读取权限）。
- 结论：**以当前浏览器会话、不配置 PAT 访问该接口，现实里大概率得到 `unknown`**；实现仍按规格保留双探测（`GM_xmlhttpRequest` 优先、`fetch` 兜底），任何时候若会话作用域/管理器能成功读到 2xx+`enabled`，它就会生效；OR 组合保证 API 侧 `unknown` 不会拖累页面探测这条主路径。另注意 README 引用的 Discussion #211109 提醒：API 返回 `enabled:true` 不等于 Fork 的首次启用确认已完成——按本规格的 OR 语义，任一探测 `enabled` 即提前结束（即使横幅仍在），请知悉这一取舍。

### 覆盖范围与已知限制

- 适用于所有仓库的 fork；只对**本次 fork 流程**生效（正式任务仅在 pending 存在且有证据确认落到目标新仓库 URL 时创建，之后还有任务新鲜度校验），手动浏览普通仓库/旧 fork 不会触发。为避免漏检，仅停留在 fork 页 `/{owner}/{repo}/fork` 也会启动轻量 URL 跳转监听（即使 submit/click 监听器都没捕获），但该监听只记录 pending，不创建任务、不消耗 1 小时 TTL。
- `active:false` 是向浏览器请求后台打开，个别浏览器配置下仍可能短暂抢占焦点。
- GitHub 更改 banner 或授权按钮文案会导致脚本超时并报 `failed`（不会误点别的按钮）；界面语言非英文时同理（按英文文案匹配）。
- 超大仓库的 fork 进入异步队列（“fork queued”）时，redirect 可能先落回上游页；脚本会继续等（停在流程内 pending 自动续期），目标 URL 落定后按上面的 identity 验证创建任务。
- 正式任务的 1 小时 TTL 只在确认落到目标新仓库 URL 时开始；**在 Fork 页久留不消耗它**（阶段 1A 只维护轻量 `ghfaa:pending`，与 1 小时 TTL 无关）。
- 仅覆盖 `github.com`，不支持 GitHub Enterprise。

### 隐私

脚本运行期间不会通过 XHR、fetch 等方式主动向第三方服务器上传用户数据。Fork 任务状态保存在本地 `sessionStorage`，跨标签页的尝试状态保存在 Tampermonkey GM 存储中。脚本会通过页面导航访问 GitHub 仓库及 Actions 页面，这是功能正常运行所需的网络活动；阶段 3 的双探测会向 GitHub 自己的 API 端点 `GET https://api.github.com/repos/{owner}/{repo}/actions/permissions` 发只读 GET 请求（经 `GM_xmlhttpRequest`，随当前浏览器会话、不携带任何 PAT），不向任何非 GitHub 第三方发送数据。脚本配置了 `@updateURL` 和 `@downloadURL`；用户脚本管理器可能据此访问 GitHub 检查或下载脚本更新，这是管理器的更新行为，不是脚本运行逻辑。

### 手动测试清单

1. 打开任意上游仓库 `/fork` → Console 出现 `Fork page armed for URL-transition watch (stage A — no formal task, no 1h TTL yet): /upstream/repo`（只武装轻量观察，无正式任务）。
2. 点 Create fork → Console 出现 `Fork creation intent recorded via click (stage A — no formal task, no 1h TTL yet): /upstream/repo`。
3. 跳转到浏览器实际的目标 `/{你}/{repo}` → Console 出现 `Target repository URL confirmed: ... (fork of /upstream/repo) — formal task created; the 1h completion TTL starts now.`，然后 `Fork page reached ... opening Actions in a background tab`。
4. 后台标签页打开 Actions → 自动点击授权 → `done workflows enabled` → 后台标签页自动关闭。
5. 对一个 Actions 已启用的 fork 重复一遍 → 出现 `no disabled-workflow banner (already enabled or no workflows)`。
6. 在 fork 页停留超过 1 小时再点 Create fork 并完成跳转 → 仍应正常创建任务并触发（阶段 1A 的久留不消耗 1 小时 TTL）；确认目标 URL 后 1 小时内仓库页仍未完成才会超时（`Fork task timed out ...`）。目标仓库连续 3 次 404 也会中止。
7. 停在 fork 页不动、不点 Create fork → 不应创建正式任务，也不应有任何 Actions 标签页。

### 开发自测

`scripts/smoke.mjs`、`scripts/fork-completion.test.mjs` 与 `scripts/actions-probe.test.mjs` 是纯 stub 测试（无浏览器），用 Deno / Node 跑：

```
deno run -A --no-check scripts/smoke.mjs
node scripts/fork-completion.test.mjs
deno run -A --no-check scripts/actions-probe.test.mjs
```

覆盖：阶段 1A（打开 fork 页/捕获 submit/click 只写 `ghfaa:pending`，**不**创建正式任务、**不**启动 1 小时 TTL；submit OR 判断含 `submitter === null` + fork 表单）；阶段 1B（只有确认落到目标新仓库 URL——parent identity meta 与上游一致，或过渡态 fallback `is_fork` + owner=登录用户——才创建正式任务并从此起算 TTL；无 pending/无 identity 的任意仓库导航不触发；URL 离开 /fork 但身份不符不触发；`pendingTtl` 到期清理不留残留）；阶段 2（原有完成判定：仓库 shell/内容/身份、fork 表单消失、`Forking ...` 提示双重验证、梯度降频/TTL/404 三次中止、隐藏标签页、SPA 重渲染去重、重命名 fork、跨文档加载续接）；阶段 3（后台授权与关闭）；阶段 3 双探测（`actions-probe.test.mjs`：API enabled+页面 unknown、API unknown+页面 enabled 立即终止；API disabled+页面 disabled、API unknown+页面 disabled、API disabled+页面 unknown、两者 unknown 均继续检测；API 失败不影响页面检测；页面检测失败不影响 API 探测；并发轮询只发一个在飞请求、只清理一次；终止后迟到 API 响应不触发任何后续动作）。真实浏览器行为仍以「手动测试清单」为准（stub 不能替代真 DOM/真会话）。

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
