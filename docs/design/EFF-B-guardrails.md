# EFF-B：Bridge++ 会话预算、效率统计与默认路由

基线：`main @ 7415c135f572`，`package.json` 为 `0.1.25-r3`。本文只定后端与 IPC，不实现界面。下文提到的文件都用仓库相对路径；持久化均使用既有工作区 Store。

## 1. 现状与接线

| 现有机制 | 接线决定 |
|---|---|
| 余额：`app/services/providers.mjs` 的 `ProviderService.account(source,{force})`、`settleAccount`、`storeAccount`；已按源合并并发读取，默认 5 分钟缓存。余额在 `state.catalog[source].account`，`app/core/catalog.mjs` 的 `normalizeWorkbuddyAccount` 用 `credits.total`，`normalizeQoderAccount` 合计套餐和加量包。 | B2/B4/B6 复用。只认无 `error` 且有有效 `balance/fetchedAt` 的余额；缓存更新不是两次独立取样。永不从失败时保留的旧余额推导新降幅。 |
| 用量：`gateway.mjs` 的 `relayCompletion` 回调 → `app/services/sessions.mjs` 构造器 `gateway.onUsage` → `receive`。`gateway-usage.mjs` 每个终端响应发布一次 `scope:'request'`；`tools_count` 是声明的工具数，不是执行的调用数。WorkBuddy 缓存 token 是总输入子集，`usage_accounting` 可含 SDK 多次尝试，通常没有逐请求积分。长期要求分类器 `agent-rules.mjs:acceptUsage` 目前直接写父会话，不能漏算。 | B1/B3/B5 用主进程归一化后的用量，不从 UI 反算，也不把原生 `scope:'native-session'` 累计快照重复累计。请求数与 SDK 尝试数分开。 |
| 界面现有本轮/累计：`app/ui/metrics.js` 的 `readUsage`、`SessionMetrics` 请求数组、轮次 totals 和 session totals；`app/ui/app.js` 渲染；`usage-view.mjs` 只作展示投影。 | 保留原实际积分 `data.credits` 与缓存显示；另给 `estimatedCredits`，禁止把估算填回 `data.credits`。 |
| 停止与续跑：`Sessions.cancel → retractSteers / adapter.close → run.prepared / run.events → finish('interrupted')`。`endNative` 有同轮自动续发与 `taskContinuationPrompt`，`scheduleQueue` 按轮排队并保留 queueDispatch 证据。 | B1 复用 cancel 和各 adapter 的现成恢复，不发明 native resume RPC。预算中断不自动续发、不偷偷发送队列。 |
| 自动审查：`app/runtimes/claude.mjs:ClaudeAdapter` 用 `app/runtimes/claude-review.mjs:createClaudeReviewer`，目前传当前模型的端点与 variant；有审查上下文/cache、无结论回到现有人工审批。DSH 由 `dsh-host.mjs` 安装原生 auto-review bundle，`dsh.mjs:start` 切 `/permission auto`；Kimi、Codex、Antigravity 的同名模式由原生控制。 | B7a 只改变可明确选择模型的**命令审查请求**；不把标题、压缩、长期要求分类或原生权限本身改路由。 |
| 设置与 IPC：`Store.open/mutate/save` 写 `workspace.json` / backup，`Store.event` 写 `sessions/<id>.jsonl` 并广播。例：`preference:save`、`provider:account` 与 `session:prompt` 在 `app/main.mjs` 的 methods；`preload.cjs` 仅暴露 `workbench.call/onEvent/onChange`。 | 沿用 `workbench:call`、`verifyCaller`、`argsObject`、`id()` 和原事件总线。无需改 preload。 |

### 写入边界

- 新增 `app/services/eff-guardrails.mjs`（纯统计/计价/defaults + 一个 `EffGuardrails` 实例），测试 `tests/eff-{usage,budget,account,history,defaults,review}.test.mjs`。接线文件：`sessions.mjs`、`turn-completion.mjs`（共享续跑正文）、`providers.mjs`（无须改读余额协议）、`agent-rules.mjs`（辅助归属）、`app/core/store.mjs`、`app/main.mjs`、`app/runtimes/claude.mjs` / `claude-review.mjs`。DSH 有可验证配置时才改 `dsh-host.mjs` / `dsh.mjs`。
- 与网关组唯一共享写点：**`app/services/gateway.mjs` 的应用会话 chat/completions 最终出站处**。在调用 `ensureWorker/fetchGeneration` 前接下述一个 `onEffRequest` 钩子；在现有 `relayCompletion.onUsage` 包装器加计费字段、在同一 `finally` 释放租约。Responses/Anthropic 最终走此处，不在协议外壳重复计数。standalone model service 不触发预算拒绝，但可见的本源请求必须使该源标定窗口作废；不能观察到的其它客户端账单不计入会话。其余 `gateway*.mjs`、`runtime-prompts.mjs`、`anthropic-messages.mjs`、`responses.mjs`、`provider-worker.mjs`、`bridge-workers.mjs` 不改。
- 实现者先核对网关组最终把 `shape` 放在 `event.data` 还是事件顶层，并在这个包装器归一为 `event.data.shape`，不重建工具分析。确认 `shape.nudge` 单次最多一个提示且最终是布尔/枚举还是次数，归一规则见 B5。若共享分支已有等价的请求计费身份/出站生命周期，直接复用，不能另加第二套计数。

## 2. 数据、记账与恢复

`eff-guardrails.mjs` 导出：

```js
createEffState()                         // workspace.eff 新默认
normalizeEffState(value)                // Store.open，老版本补齐
billUsage(event, billing, rates)        // => LedgerRow | null；纯函数
foldTurn(rows)                           // => TurnStats；顺序同 journal
foldSession(turns, unassignedRows)       // => SessionStats
calibrate(previous, accountA, accountB, window)
estimateTurn(groups, {modelKey,runtimeId,multiplier,inRate,outRate})
resolveDefaults({modelKey,runtimeId,purpose}, catalog, runtimes)
class EffGuardrails {
  constructor({store, providers, now = Date.now, newId, cancel})
  openRequest(meta)                     // => {bill, assertCanSend(), end({sent,usageSeen})} 或抛 EFF_BUDGET_EXHAUSTED
  async recordUsage(session, runOrNull, event, bill)
  async finishTurn(session, run, status)
  async gate(op, binding, confirmationId)
  async setBudget(sessionId, limitCredits)
  async continueBudget(sessionId, confirmationId)
  async archive(sessionId)
  async beforeDelete(sessionIds)         // 各自返回待合并的历史贡献
  async preflight(args)
}
```

```js
// workspace.json，保留外层 version:1。不存在就初始化；不要创建第二份数据库。
eff: { version:1, rates:{workbuddy:{inPerM:53.6,outPerM:null,updatedAt:null,samples:0},
                        qoder:{inPerM:null,outPerM:null,updatedAt:null,samples:0}},
       history:{/* [JSON.stringify([modelKey,runtimeId])]: { [sessionId]: Sample[] } */} }
preferences.eff: { autoReviewModel: 'workbuddy-hy4-free' } // 特殊默认选择器；'session' 或明确模型 key
session.eff: { version:1, budget:null|{limitCredits, grantedCredits, blockedTurnId},
               estimatedCredits, lastUsageId, lastTurnId, stats, lastTurn,
               rateAlertAt, samplesByPair }
// 仅在既有 usage journal 行追加；原始 data 和 turnId 不删不改
eff: { requestId, startedAt, modelKey, source, multiplier, weightedIn, weightedOut,
       estimatedCredits, reportedCredits, pricing:'estimate'|'reported'|'free'|'unknown',
       runtimeId, contextTokens, auxiliary }
```

**入口。** 网关从 `selected.model.key/source/pricing` 取真实请求身份（不能用父会话默认模型或展示名反推）。`onEffRequest({bindingId,turnId,source,modelKey,multiplier,startedAt,auxiliary,reportKind})` 返回同请求固定 `requestId`（主进程 UUID、与提供方报告 ID 不冲突）、计价参数和 `end()`。只包实际出站一次，出错/中止同样 `end()`。从 `requestContext` 捕获归属，直连辅助别名也映射到同一父会话；原生/外部没有可信归属时不误入当前轮。`openRequest` 同步读取该 run 的预算阻断状态；在 `ensureWorker` 等待之后、`fetchGeneration` 前再次调用同一租约的 `assertCanSend()`，拦住等待 Worker 时已越线的轮，拒绝用 `EFF_BUDGET_EXHAUSTED`，不把拒绝走成可重试的上游错误。真实 usage 必须在 `finally` 释放前已经完成记账；若已出站无回执，`end({sent:true,usageSeen:false})` 仅补未知行，未出站不补。网关尚无作用域的实体禁止伪造会话；观察到同源未归属用量只废弃标定窗口。

**计价。** 数字必须有限非负。W 以目录 `pricing.base` 为准；实现者先核对实测名称对应的目录 key，不用 prompt 或显示名模糊匹配做计费。基线标定对照：Kimi-K3.1-Pro 0.97、GLM-5.4 0.69、Step-5 0.33、DeepSeek-V4.1-Flash 0.11、GLM-5.3-Flash 0.08、Hy4-Flash 0.03、Hy4-Flash-Free 0。例：205,000 输入 × .11 × 53.6 / 1e6 = 1.20868 积分。输入含缓存，不减命中 token，不重复加 cache read/write；推理 token 若已含在输出内不重复。
- 计价基数 `weightedIn=input*multiplier`、`weightedOut=output*multiplier`；`estimatedCredits=(weightedIn*inPerM + weightedOut*outPerM)/1e6`。未证实输出单独计费时仅输入，不赋虚构输出价；有单独价时用源已核实的系数，余额不足以同时拟合两个系数。W 如有 `usage_accounting.known_prompt_tokens/known_completion_tokens`，计价用已知尝试集之和；若声明有未知尝试，记录部分覆盖（预算仍计已知部分，标定窗口作废）。统计的 input 上下文仍用单次客户端请求 `prompt_tokens`。0 尝试本地重放不计费，但真实客户端主/辅助响应仍可统计。
- Qoder 按已有 `priceFactor` 区分免费/付费，不能用其 `isFree` 标志。可用的逐请求 `data.credits` 优先作为账本金额（包括 0）；没有实报才用 Qoder 自己标定的表，绝不借用 W 的 53.6。实现者先用 `catalog-pricing.test.mjs` 和实际记账事件核对促销窗口/峰时折算：有实报不再乘一次倍率；没有实报且处在无法确认的优惠/峰时，不套常态值，标记未知并跳过该标定窗口。
- 已知免费记 0；其它缺系数/缺用量记 `null`，不是 0。IPC 的 `coverage:{pricedRequests,unknownRequests,partialRequests}` 明确区分。原生订阅/Antigravity 无可换算积分：可统计观察到的请求，但仅凭 native-session 快照不算请求/积分。预算只在可按积分计的 Bridge++ 会话生效；旧或原生会话用量不可换算时，不能宣称预算可执行，设置预算返回 `EFF_UNMETERED_SOURCE`；Qoder 用实报或已标定金额。

**记账时序。** `Sessions.receive` 的计费分支在现有 `run.events` 串行队列内，且在普通 `run.cancelled` early-return 前处理已发请求的计费用量；不让迟到的文本/工具/turn-end 穿越。常规事件仍走原 Store。对 `agent-rules.mjs:acceptUsage`，把直接写 journal 改为调用注入的 `recordAuxUsage(parentId, event, bill, originTurnId)`；分类 job 入队时捕获原 turnId，合并 job 同时替换最新文本和归属。晚到辅助写父会话、修正原轮汇总（若原轮无可靠归属，只进会话总计），绝不归到下一轮。审查备用别名同理。预算取消/删除不会等付费请求重新执行；已拿到的 usage 仍落账，没有 usage 则保留未知覆盖，不补造 token。能观察的本地请求完成后才释放保留的终止轮计费身份；归属不存在时跳过并废弃该标定窗口。
- `recordUsage` 以网关本地请求 ID 去重，写一条 usage+eff journal，再更新内存投影；等落盘成功后发布新的预算视图。写入期间可先锁住已判定越线的轮，阻止下一请求。每轮 finish 和预算配置/用尽时 checkpoint（金额、统计与 `lastUsageId` 一次 `Store.mutate`）；不要每条 usage 重写整个 workspace。打开旧工作区只补字段，按会话首次查询、发送、归档/删除时从 journal 重建；有 checkpoint 则重放其后的 eff 行，checkpoint 丢失用全部 eff 行。一次恢复不能重新按新费率定价已存行。旧 journal 无 eff 可重算请求/上下文和历史可核对的原始积分，不用当前选模给旧记录补价。旧会话默认无预算，不改变进行中的行为；新增预算用既有已知会话累计作基线，从设置时开始给一段额度，不追溯叫停。
- B3 最近 10 分钟只需保留时间窗口内的账本行；重启从 journal 恢复，冷却时间用 `rateAlertAt`。不记录余额账户身份、凭据、会话文本或工具内容到效率历史；B5 不保存文件名。统计投影和历史在 Store 内；`Store.snapshot()` 去掉 `eff.history` 和会话内部 checkpoint/样本，公开统计通过下述 IPC。

## 3. B1：预算与继续

- 输入 `budgetCredits` 是正有限数字（最多两位小数），`null` 表示不设。新建时倍率 ≥ .5 的付费模型必须有预算；预检给默认 300，IPC 若省略也按 300，显式 `null` 返回 `EFF_BUDGET_REQUIRED`。同一新建校验在实际 create 再跑一次。其他模型省略即不设。绑定到高倍率的新模型前也要有预算（旧会话保持原绑定可继续发送）；在 `rebind` 的确认点及 `applyRebind` 的实际应用点都验证，提示先 `setBudget`。带预算不能切到不可换算来源。改每段额度只作用于剩余额度：仅空闲、未耗尽时允许；以已用金额 + 新额度重建上限。已耗尽须点继续；可在空闲且未耗尽时清掉可选预算。
- 每段计算不先取整；`spent >= grantedCredits`（用定点微积分或末位浮点容差比较）触发一次。实时响应回执才有 token，所以该请求及已在飞的请求允许越线，不承诺首个响应之前精确止损。已知不足或未知时不估造。一旦判定越线，设置 `run.budgetStopPending`，阻止同轮新的请求和 `endNative` 的自动续发；持久化阻断和 `blockedTurnId`，放开 usage handler 后用 `queueMicrotask` 调 `Sessions.cancel(id,{reason:'budget',expectedTurnId})`，**不能在 `run.events` 内 await cancel**。cancel 单飞、用 expectedTurnId 拦旧任务；终态仍是 `interrupted`（保留现有 UI/删除/权限处理），`session.eff.budget.state` 的 IPC 派生值是 `exhausted`，`turn-end.reason={kind:'cancelled',code:'EFF_BUDGET_EXHAUSTED',message:'本段积分预算已用完'}`。如果自然终态先到但越线已登记，finish 用预算原因，不自动排队。迟到的已归属 usage 只加账，不去 cancel 一个不匹配的 turn；若已越线，仍封住下次 prompt。账户刷新走后台，不阻塞 cancel。
- `continueBudget` 仅在旧轮完全结束、会话未归档/删除、blocked 版本仍匹配时工作。在同一会话输入串行区先通过 B4，再把上限改为 `spentNow + limitCredits`，清旧阻断并开始**一个**新应用轮（不是重播上条用户任务）。发送 `budgetContinuationPrompt(plan)`：在 `turn-completion.mjs` 抽取 `taskContinuationPrompt(attempt,issue)` 的共同续跑正文（相同任务、已完成动作不重做、尊重已有权限、卡住即说明），显式加“用户已续额”，计划用 `planEntries(history.plan)`，只附未完成项数，不能冒用自动续发的次数前缀，不追加原附件，不消费普通队列。Claude 走现有 stream-json prompt，已关 adapter 用原有 `--resume`；Kimi 用 ACP `session/resume → session/prompt`；Codex 用 `thread/resume → turn/start`；DSH 重连既有原生 session 后用 `DshAdapter.prompt`。如旧轮有 nativeId 而现有启动路径确认历史缺失，不许静默新开无上下文续跑，返回 `EFF_RESUME_UNAVAILABLE`。旧轮从未发送当前任务且无原生上下文则保留原输入并提示重新发送，不猜测附件；也不自动补出一轮。
- `Sessions.prompt` 抽出校验后的私有 `dispatchPrompt(session,text,attachmentIds,options)`，让内部继续走同一输入处理且不重入输入锁；在等待 B4/读取历史之后、宣告新 run 之前再检查 session/selection/run 身份。两个继续点击只认一个 dispatch。授额和开始由会话输入锁串行；在确定尚未提交请求的失败返回保留原 exhausted、不消费额；提交不确定时保留已授额度与既有启动/送达证据，不自动重发。队列保留原样，直到合法继续轮完成；用户另点发送或正常 scheduleQueue 才重启队列。单独用户停止不增加额度。

## 4. B2/B3/B4：余额标定与提醒

**B2。** `EffGuardrails` 每 5 分钟及最终轮结束后触发 `sampleSource(source)`；合并同源正在进行的采样，重用 `account({force:true})`，在无账本活动时不反复查询。主窗口用最近一次有效余额快照做锚（第一轮如无足够新起点，先建立，不用第一轮结束余额反推）。只在两次采样间同源**至多同一个会话**消耗，且余额读取前后没有身份变化或跨边界的未归属出站请求时标定。允许该会话在跑，若恰有账号读区间内出站窗口不明确则这一轮等结算后再采；现有 `scheduleAccountRefresh` 交给这个函数，不再并行再测一次。工作区 native 窗口同源、两会话同时跑、side-job 属于其它会话、未知价格/用量、活动时套餐增减/到期/充值/签到字段变化或余额上升时跳过，重置该源锚。不同来源互不干扰。账户采集异常不清上次标定。
- `openRequest/end` 为每源记 activity generation、活跃 parent session 集合及采样间已完成账本；在采样前后核 generation/人群，并排除两端读余额时尚未完成、无法归属计费区间的请求。锚和活跃集合只存内存，重启重新建锚。主程序能看到的 standalone/未归属本源流量标记污染，不能观察到的其它程序消费不尝试换算。
- `drop = a.balance - b.balance`；至少 20 积分、加权输入至少 100,000 token 才采。若源输出单价已知，先减 `weightedOut*outPerM/1e6`；用剩余正数求 `sample=(drop-outputCharge)*1e6/weightedIn`。已存在费率时，仅接受在旧值 0.5–2× 的样本并作 `0.8*old+0.2*sample`；未初始化的 Qoder 第一个干净样本作起点。Q 校准分母用正倍率、无不明优惠的全部已知输入（即使金额本身为实报/当前系数为空），不反过来用实报替代 token。费率持久化 `updatedAt/samples` 且只影响随后新出站行。

**B3。** 已计金额的最近 600,000 ms 累计 ÷ **10**；固定十分钟分母，不按刚开始的会话分钟数放大。严格大于 10 积分/分钟发提示（100 恰好不触发）；每会话首次满足触发，之后至少 600,000 ms 才能再发，不设置独立计时提醒。用全会话可归属积分，含付费辅助请求；重启保留冷却。

**B4。** 选择实际来源，`pricing.base > 0` 视为付费，0 跳过；目录不明不伪称免费，有明确付费但余额读取不可用时返回余额未知状态，不把未知当低于 500，也不缓存放行。已知余额 **<500** 才出确认，500 不出。新建、普通发送、继续、插话/入队都走 `gate`，在任何附件 claim、原生命令或新增会话前执行。扣费由已获准的会话内部请求驱动，不在每个模型请求弹窗。
- 首次 gate 返回结构化 `confirmation_required`，派发零副作用。令牌是主进程内存一次性 ID、有效 5 分钟，绑定操作、project/session、model key+identity/源、会话轮/阻断版本，以及规范化输入摘要（文字/附件 ID/送达方式/队列项/创建预算等，不在响应回显正文）。原 IPC 带同 `confirmationId` 重试，匹配才消费；期间选择、待发项或预算阻断变了须重新预检。余额恢复到门槛可以直接放行；不给永久豁免。不保存令牌到磁盘。
- 自动排队发送前重新检查 **当前**选择和余额；若低余额，停止这次自动发送、原项目和附件不变，播 `eff:queue-confirmation-required`，禁止 `scheduleQueue.finally` 自旋。使用明确的 `session:eff-send-queued` 从队首按原 `queuedBatch` 批次重试，令牌绑定当前批次；确认后复用原 claim/queueDispatch。自动续发是已确认的同轮，不弹 B4，但服从 B1。旧状态照常；原生完整界面不是此 IPC，预算/提示只覆盖 Bridge++ 管理的发送，不改变原生权限。

## 5. B5/B6：统计与启动预估

`TurnStats/SessionStats` 对外字段：

```js
{ mainRequests, auxiliaryRequests, avgCallsPerMainRequest, consecutiveSingleEditRatio,
  avgContextTokens, maxContextTokens, estimatedCredits, creditsPerRequest,
  reportedCredits, nudgeCount, truncatedChars,
  coverage:{ pricedRequests, unknownRequests, partialRequests, shapedMainRequests, contextSamples } }
```

- 主/辅按网关 `auxiliary === true`（另含捕获的分类/审查），不按有无最终文字猜。每条唯一 request usage 算一条；已知发出但未返回 usage 可在同一个网关 lease `end` 补一条无 tokens/金额的 request 行，不能与稍后同 ID 的真实 usage 重计；未出站不算。无可确认 request scope 的原生累计事件不进分母。
- 每请求工具数：`sum(shape.calls)/shapedMainRequests`。edit-only 定义为 `calls===1 && kinds.edit===1` 且其它种类总和 0；不看路径、不过问是否同文件。相邻对以同一应用轮内 journal 落盘的主回复顺序为准，辅请求跳过，缺 shape 打断相邻链；分母为两端 shape 都已知的相邻主回复对，分子为其中两端均 edit-only 的对。轮界断开；会话累加分子/分母，不平均百分比。若 `shape` 缺失，不把 `tools_count` 当已执行工具，也不当 0。
- 上下文 = 主请求的实际 `prompt_tokens`（缓存已含，不是配置容量）；忽略未知样本，均值/峰值都无样本则 null。费用每请求用 main+aux 总数作分母，部分覆盖注明；全无费用证据为 null。提示注入：`nudge` 为正整数取该数，true/非空已知标签为 1，false/null 为 0；截断累加 `shape.truncated.chars`。旧数据这两项未观察到时标为 null；不把 `sanitized` 计作注入。
- 轮末 `finishTurn` 更新统计、广播；晚到有归属的辅助补正同轮。会话归档（现有 `session:archive`）或删除前写历史。历史是 `workspace.eff.history[pair][sessionId]`，pair 用上面 JSON 二元组，按**每轮开始的主模型与运行环境**，跨轮 rebind 分组不串；样本 `{turnId,endedAt, multiplier,mainRequests,inputSum,inputSamples,auxWeightedIn,weightedOut,complete}`，只留实际完成且主请求和输入完整的轮作预测。记录样本不存标题、文字、附件、工作目录或工具文件名。每 pair 保留最近 100 个完成轮；归档后再删/再次归档按 sessionId+turnId 覆盖不累加，工作区关闭不是临时断线后的会话结束，不全库再入表。删除在 `Store.removeSessions(ids,plans,historyPatch)` 现有写 backup→主文件事务内同时更新历史并删索引；失败保留索引，不写双份历史。归档同一次 mutate。删除前收已归属的活跃辅助（完成或取消并记已有账）；不等无主请求，也不写空样本。

**B6 算法。** 对目标源、精确 `modelKey × runtimeId` 样本优先。对每轮用 `mainRequests × (inputSum/inputSamples) × 目标 multiplier × 当前目标源 inPerM / 1e6`；若该轮的辅助/输出有完整同源证据，以轮实际记录的辅助加权输入和输出权重加项（使用当前目标源费率）；不同源的辅助或旧样本不折成目标倍率，输出标记 `includesAuxiliary:false`，所有样本使用同一口径。输出相同口径的低高分位（排序后的 nearest-rank P20/P80；1 条时区间两端相同），返回平均主请求数和加权平均输入。无精确样本，**同源且同运行环境**的同倍率档 `[0],(0,.1),[.1,.5),[.5,∞)` 按轮取平均，输入与请求数分别求均值；区间仍用该档逐轮套目标价的 P20/P80。该档在同环境无样本则同源全环境取同档均值；再无样本或付费目标无有效费率返回 `status:'no_data'`，余额仍返回来源快照，无量不拍数字。免费目标有样本时给零主请求费；若预计还有已知付费辅助则不宣称整轮零费。历史显示来源 `exact|tier|none`、样本数与计价时间，不使用预算上限做预测。

## 6. B7：默认值与审查路由

### a. 自动审查

- `resolveReviewModel(preference, catalog, mainModel)`：默认只选择 WorkBuddy 中正式 Hy4-Flash-Free 条目，要求 enabled 且目录明确 `pricing.base===0`；不选付费 Hy4，不用显示名子串猜 free。实现者先核对 WorkBuddy 目录返回的 canonical ID（测试夹具 ID 不等于产品 ID），把确认的 ID 写成常量；默认选择器 `'workbuddy-hy4-free'` 保持稳定。设置允许明确的已发现 Qoder/WorkBuddy 模型 key，或 `'session'` 明确跟随。选择缺失、停用或端点不可用均回退到会话模型，不切换主会话模型。
- `Sessions.createAdapter` 给 Claude 传 `reviewTargets(session, signal)`：按当前设置为这次审查懒解析，而不是让已热驻留的 adapter 固化旧设置。对另一个模型使用 `rw-<sessionId>` 作为独立网关绑定 id（会话 ID 由应用生成，仍符合现有长度校验）；`gateway.register(reviewModel, variantFor(...), selection,'claude',alias)`。同源也必须有独立 alias：现有 Gateway 单绑定会锁定 variant，复用主 id 会覆盖主模型或者得到 409。会话 close/delete、设置变更及 rebind 后释放旧 alias；允许已在路上的 usage 用已捕获的父会话/turnId 结账。在 `requestContext/onUsage` 内把 alias 对应到父会话，保留实际 `bill.modelKey/source`、`auxiliary:true, request_kind:'bridge_review'`；review 不触发父轮普通成功/故障覆盖。规则分类器沿用它自己的独立 routing。
- `createClaudeReviewer` 的单目标实现加内部 `unavailable:true` 结果（仅目标不可用/HTTP 拒绝/网络超时等，无用户取消）；对降级在 ClaudeAdapter 一处编排：首选 → 当前模型最多一次，使用**原共享 180 秒总时限与同一 AbortSignal**，网络超时后没有时间就返回现有人工审批。任何有效 `allow/deny/ask` 都是结果，不因想绕开提问而重问；无有效判定格式也不当许可。每个 variant 保存各自 reviewer/cache lane，设置改变不沿用另一模型缓存。权限提示、工具范围、失败回人工不变；不扩大 auto-review 的权限。
- DSH：实现者先用已安装 bundle 的 `settings/describe` 和实际出站记录核对是否可单独绑定 reviewer 的 provider/model，且可按 **native session** 配置而不是共享 profile 全局模型；证实后，在 `DshHost.configureOne` 注册第二个 provider（同一套 alias/归属），在 `DshAdapter.start` 得到 native session ID 后、切 `/permission auto` 前应用已核实的 reviewer 配置；不可配、不能只影响 reviewer、无法沿用失败回父模型契约时保持原生会话模型，不假造 RPC 字段、不改所有无工具请求。Kimi ACP / Codex / Antigravity 在本基线没有 Bridge++ 可用的独立命令 reviewer 模型参数，保持原生审查；不要凭 auto-review 名字劫持原生审批。
- IPC defaults 响应给 `autoReview:{selection,requestedModelKey,resolvedModelKey,route:'bridge'|'native'|'session',reason}`。原生保留时 `resolvedModelKey` 为会话模型（不知则 null）；若未核实 DSH 配置写 `reason:'native_reviewer_unconfigurable'`。界面不显示“免费审查已启用”来冒充原生接入。

### b/c. 环境配对与实现类默认模型

- `resolveDefaults` 从规范化模型族（目录 canonical ID/name 的 Kimi 前缀，由可用目录核对）、`boundRuntime` 和 `Sessions.validate` 推导；优先显式用户 `runtimeId`，再 `boundRuntime`（例 Antigravity），再已有且仍兼容的 `preferences.modelDefaults[key].runtimeId` 手动配对，再 Kimi→`kimi`、其它 bridge→`claude`。显式选择不兼容返回 `EFF_SELECTION_INVALID`，不静默改环境；环境未装由原 `ensureReady` 的错误带回，预检可显示未就绪。
- 只有 `purpose:'implementation'` 且用户未选模型，默认已发现且启用的 DeepSeek-V4.1-Flash；两个源同时可用时先 W，再 Qoder **仅当目录确认是同一型号**，不把任意 Flash 或 `native` 当同款。没有就返回待选择，不能静默换付费旗舰。已选模型/明确手动环境、旧会话、普通新建均不被覆盖。创建接收 `purpose` 仅决策复用，不创建新的 UI 流程或请求模型分类。

## 7. IPC 合同

统一走 `window.workbench.call(method,args)`，外层保持 `{ok:true,value}` 或 `{ok:false,error,code?}`。凡需要确认的业务接口在成功 envelope 内返回 `{status:'confirmation_required',code:'EFF_LOW_BALANCE',confirmationId,expiresAt,source,balance,threshold:500}`（不是普通异常）。只有同接口同内容确认后才有真实副作用。成功操作的既有返回形状保持（create 返回 session，prompt 返回 delivery；不要逼已有调用方解新 envelope）。

| 方法 | 入参 | 成功 value |
|---|---|---|
| `session:eff-preflight` | `{modelKey?,runtimeId?,purpose?:'implementation'}` | `{selection,runtimeId,needsModelSelection,budget:{required,defaultCredits,supported},balance:{source,amount,fetchedAt,state},autoReview,estimate:{status:'ok'|'no_data',basis:'exact'|'tier'|'none',samples,lowCredits,highCredits,avgMainRequests,avgInputTokens,includesAuxiliary,pricedAt}}`；无数据字段 null。余额 state 为 fresh/unavailable/not_applicable；只读，不生成授权令牌。 |
| `session:create`（扩展） | 原参 + `budgetCredits?,purpose?,confirmationId?` | 原 session；`effBudget` 视图可随返回；或确认对象。 |
| `session:prompt`（扩展） | 原参 + `confirmationId?` | 原 delivery 结果或确认对象。 |
| `session:eff-read` | `{sessionId}` | `{sessionId,budget:BudgetView,session:SessionStats,lastTurn:{turnId,stats}|null}`，未看到数据返回对应 null 而非猜测。 |
| `session:eff-set-budget` | `{sessionId,limitCredits:number|null}` | `BudgetView`。 |
| `session:eff-continue` | `{sessionId,confirmationId?}` | `{status:'started',turnId,budget:BudgetView}` 或确认对象。 |
| `session:eff-send-queued` | `{sessionId,confirmationId?}` | `{status:'started',turnId,queueIds}` 或确认对象；无待发项返回 `EFF_QUEUE_EMPTY`。 |
| `preference:eff-review` | `{model:'workbuddy-hy4-free'|'session'|modelKey}` | `{autoReviewModel}`；preferences 可通过既有 snapshot 读取。 |

`BudgetView={state:'unset'|'active'|'exhausted'|'unsupported',limitCredits,grantedCredits,spentCredits,remainingCredits,blockedTurnId,coverage}`，余额/金额单位积分，秒以毫秒字段或 ISO 传输（`expiresAt/fetchedAt/pricedAt` 统一 ISO UTC）。剩余额显示 `max(0,granted-spent)`，实际用量不截断。IPC 参数的 budget 与原 `selection.contextBudget` **不是同一个字段**。环境依赖的新操作加入 `environmentMethods`；`eff-read` / 设置独立于引擎启动。

事件仍由 `Store.event` / `emit('event')` 发 `workbench:event`，`type` 如下，带 `sessionId,turnId?,at`；持久标记先保存再通知。轮统计回执可与普通事件一起发，不为每个 token 写额外一条日志。

| 事件 | 负载 |
|---|---|
| `eff:budget-updated` | `{budget}`；每个已计价 usage 累计后，和设置/续额后。 |
| `eff:budget-exhausted` | `{budget,turnId,code:'EFF_BUDGET_EXHAUSTED'}`；一段一次。 |
| `eff:rate-alert` | `{creditsPerMinute,creditsInWindow,windowMs:600000,threshold:10}`。 |
| `eff:turn-stats` | `{turnId,stats,sessionStats}`；同 turnId 允许带晚到辅账更新，界面替换而非增量加。 |
| `eff:queue-confirmation-required` | `{source,balance,threshold:500,queueIds}`；界面点击后调用 `eff-send-queued` 取确认对象，事件不发令牌。 |

错误码：`EFF_BUDGET_REQUIRED`（必设未填）、`EFF_BUDGET_INVALID`（数值非法）、`EFF_BUDGET_EXHAUSTED`（必须先继续）、`EFF_UNMETERED_SOURCE`（该源不能承诺预算）、`EFF_CONFIRMATION_STALE`（已用、过期、绑定变更，重新请求）、`EFF_SESSION_BUSY`（不能修改额度/继续）、`EFF_NOT_EXHAUSTED`（重复或不适用的继续）、`EFF_RESUME_UNAVAILABLE`、`EFF_QUEUE_EMPTY`、`EFF_SELECTION_INVALID`、`EFF_REVIEW_MODEL_INVALID`。原权限、附件、运行环境、原生错误保留，不借 B4 确认跳过。

## 8. 单测、实机验收与施工顺序

**纯离线命令**（Node 按 `package.json` 最低 22.19；测试 doubles 直接调函数；使用临时 Store、假时钟、假 Provider/Gateway/adapter、内存 Response 或 `ReadableStream`，禁止 listen、fetch localhost、启动 Electron/SDK；`node --test` 不传全仓 glob）：

```sh
node --test tests/eff-usage.test.mjs tests/eff-budget.test.mjs tests/eff-account.test.mjs tests/eff-history.test.mjs tests/eff-defaults.test.mjs tests/eff-review.test.mjs
```

1. `eff-usage`：W 七档、205K 标定样例、97–99% 命中不扣输入、SDK 多尝试/未知/本地重放、输出明确单价与 reasoning 不重算、Q 实报优先含 0、无费率 null；同请求去重/协议只一次、rules/review 归父轮、预算停止后账单、重启 journal 回放、旧原生累计不重复；shape 缺失/辅助穿插/跨轮、分母与峰值、注入/截断校验。
2. `eff-budget`：.5 边界、默认 300 与 null 拒绝、可选预算、恰好上限与越线只 cancel 一次，回调不死锁；自然结束并发、迟到回执、旧 turn 不误停新轮；连续点击只续一轮、余额拒绝不授额、确定未提交失败不重复；rebind 高倍率/原生、首轮未发送、历史缺失、队列保留。对 Claude/Kimi/Codex/DSH 用 fake adapter 检查调用现有 prompt，不发送旧附件。
3. `eff-account`：<500/==500、未知/过期余额不当成 0、免确认免费、令牌单用/过期/换源/改参数、确认前附件未 claim；队列自动发重查且不会自旋，插话/继续复用门。B2 分源、无采样锚、同源多会话/辅助跨源、跨边界 in-flight、套餐变化、最小降幅、EMA、重启，B3 100/100.01 及十分钟滑窗与冷却。
4. `eff-history`：归档/删除同事务失败不丢索引，去重、跨轮 rebind、旧日志迁移、无主样本、部分用量不污染历史，精准与同档 fallback、nearest-rank、小样本、无数据与免费，费率改动只重算预估不重写过去，历史不含文件名/文本。
5. `eff-defaults`：两源命中优先 W、无确切 DeepSeek 不乱选、Kimi/其余配对、boundRuntime、手动覆盖、旧设置保留与不可用运行环境。
6. `eff-review`：W 免费主路径、同源隔离 alias、辅账真实 0、跨源挂父 turn、显式设置与热 adapter、不可用一次回退、有效 ask/deny 不回退、取消不重试、保持不同 variant 审查缓存；未核实原生配置时原模式不变。用 fake method table 检查 IPC envelope/event payload；不 import 会启动 Electron 的 main。

**需要本机服务，单列，不放进沙箱命令。** 已登录的 WorkBuddy 用小预算跑一轮并对照余额实降，包含中止→继续、不重送附件；用两会话同源/两源分别跑，验证标定跳过/独立。逐运行环境验证已有 native resume 与排队、不放宽权限；实测 Claude auto-review 免费路由与 forced fallback，DSH 仅在探测到可独立配置时验真实审查出站。验 Qoder 实报/费率与 W 免费选项不可用，检查 Electron 真实 IPC 确认卡契约、原 `catalog-pricing`、`gateway-auxiliary-usage`、`task-continuation`、`session-delete`、`claude-review` 的相关回归。实现者先核对这些测试是否 listen 本地端口，再决定是否纳入离线集合。

**顺序和验收点**：
1. Store migration + usage normalize + 网关单钩子，先把 W/Q、辅助别名、shape 契约与两次 protocol relay 的一次记账做绿；并行网关分支对齐 payload 后再合。
2. B1/B3/B4，先 budget 状态机/取消回执，再接入所有用户发送、queue 和继续；验额度触发后无额外自动轮、确认前无写入/claim。
3. B2，接余额有效快照、污染识别与独立系数；验同源并发不校正且 W 示例账在可解释范围。
4. B5/B6，轮汇总/归档删除事务/预估与全部 IPC；验历史幂等与稀疏旧日志。
5. B7 默认配对/实现缺省，再接 Claude reviewer 独立路由；原生能力只有核实后启用。执行整套离线验证和本机接口复核。

**本次不做**：界面、上下文压缩或拼接策略、限速/并发调度器、预扣或余额预留、自动充值、提交计费凭证/上游私有扩展、改模型权限、全量回填历史、独立 DB、遥测上传。网关组的提示/参数清洗/截断和 shape 生产由原任务负责。
