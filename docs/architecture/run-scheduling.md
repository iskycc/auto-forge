# 批跑动态调度

状态：任务快照执行、资源感知调度、Lite/Full 持久化、`RunAttempt` 分配、Agent claim/lease、实际 TestNG 执行、结果上报、任务终止、失败重跑与基础设施异常重调度均已实现；优先级公平性、项目配额和完整故障注入仍待验收。

## 输入与快照

管理员先在 `CaseSuite` 中保存完整执行配置。工作台快捷执行、公开任务执行和 Jenkins API 支持可选的 `environmentAddresses` 和 `concurrency`。Runner、版本、重跑策略与其他 Adapter 配置读取任务快照；计划任务使用保存的默认配置。环境 IP 编辑与恢复规则见[任务执行环境 IP](./task-execution-environment.md)。

`POST /api/v1/run-batches/preflight` 和 `POST /api/v1/run-batches` 的 `concurrency` 接受 1～10,000 的整数，省略时读取任务默认并发。它在提交时写入 `RunBatch.policy.concurrency`，立即和倒计时执行共用这一快照。项目额度、节点槽位、资源准入和已配置的动态重跑规则共同决定实际并发。Lite 与 Full 使用同一策略和原有快照结构。单用例快捷执行仍提交一次性的显式配置，并可携带相同延时。平台在同一事务中保存：

- `CaseSuite` ID、名称与版本；
- 每个启用 `CaseDefinition` 的 ID、当前版本、类名和显示名；
- 任务指定的 Runner ID，或任务指定 Runner Group 当时的成员快照；
- 批次基础并发、`retryLimit`、重跑方式、项目版本与 Adapter 环境地址；
- 排队、领取和上传收尾三个任务级恢复时限，以及平台全局“单用例执行超时”的快照；
- 一个用例对应一个 `ExecutionRun`，一次实际调度对应一个 `RunAttempt`。
- 服务端计算的 `scheduledFor`；立即执行时等于创建时间，延时执行时是倒计时结束时间。

任务和单用例手工参数覆盖、产品级执行环境、内联环境变量和执行密文已从新建链路移除；TestNG 导入发现的只读参数元数据仍随用例版本固化。历史数据库列只用于旧库可升级和历史记录可读取，新批次固定为空。创建用例先执行相同的服务端预检，逐项检查任务状态、用例输入、Runner/工具链、项目版本的权威 JAR 对象和固定资源上限，预检通过后才创建权威批次。

## Runner 资源快照

Linux Agent 每次心跳读取：

- `/proc/stat`：相邻采样差值计算 CPU 使用率；首次采样只建立基线，不参与调度；
- `/proc/meminfo`：以 `MemTotal - MemAvailable` 计算内存使用率；
- `/proc/loadavg`：读取 1 分钟系统负载；
- `runtime.NumCPU()`：逻辑 CPU 数。

控制面使用接收心跳的服务端 UTC 时间作为指标时间，避免 Agent 时钟偏差影响新鲜度判断。资源采集失败时 Agent 仍发送心跳，但不附带快照；该节点保持在线，却不会获得新的执行分配。

## 准入规则

候选 Runner 必须同时满足：

1. 位于用户勾选范围内且没有被禁用；
2. Runner Protocol v1、Linux `amd64/arm64`、TestNG executor v1、Java 11+ 和 TestNG 7.11.0 兼容；cgroup v2 缺失只产生降级隔离提示，不阻塞调度；
3. 心跳在线，资源快照未超过配置的最长年龄；
4. `maxConcurrency - max(实时 claim 推导的 busySlots, 平台活动 RunAttempt 数) > 0`；没有实时
   claim 提示时回退到最近心跳的 `busySlots`；
5. CPU 使用率不超过阈值；
6. 内存使用率不超过阈值；
7. `loadAverage1m / logicalCpuCount` 不超过阈值。

领域调度结果为每个候选节点保留 `runner_incompatible`、指标缺失/过期、容量不足和各资源阈值超限等稳定阻塞原因。仓储在真正写 assignment 前使用同一兼容性规则再次校验，Agent 领取后还会以不可变快照中的运行时要求做本地校验。

阈值由首次启动引导或“系统设置 → 平台配置”写入私有 `platform.json`，包括 CPU/内存百分比、
每 CPU load、指标最大年龄、项目最大并发和优先级老化间隔。Lite 与 Full 读取同一 schema 并使用
相同领域算法；修改需要 revision 条件，保存后用于后续调度，已领取的执行规格不被改写。

## 评分与分配

准入后的节点按 0–100 分评分：

```text
score = 100 × (
  0.40 × 空闲槽位比例 +
  0.25 × CPU 阈值余量 +
  0.20 × 内存阈值余量 +
  0.15 × 单位 CPU 负载阈值余量
)
```

调度器依次处理持久化随机排序的等待用例。首次 attempt 每分配一个用例就立即减少该 Runner 的模拟空闲槽位并重新评分，因此会自然向更空闲的节点扩散；分数相同时按 Runner ID 排序。重试 attempt 则从上一次 Runner 的下一个稳定 Runner ID 开始严格轮询，仍先应用在线、兼容、指标和容量准入；下一个节点不可用时继续向后查找，全部候选耗尽后循环，只有一台合格节点时才复用。Adapter 环境地址以首轮地址为起点，按 attempt 编号在批次固化的完整环境池中执行相同循环。公开日志页的单用例诊断执行虽然会创建新的隐藏批次和 runId，但调度前会通过父批次与原始 ExecutionRun 关联读取该用例族最近一次 Runner，并从 assignment 的固化执行规格读取实际 Adapter 地址，因此跨诊断批次仍从两者的下一项继续轮询。

任务并发是“允许的最大在途数”，不是必须维持的目标值。算法没有固定预留槽位：已认证 claim 携带
Agent 当前计算的空闲槽位，用于纠正最多落后一个周期的心跳容量；平台活动 reservation 始终作为
占用下限，不能被该提示覆盖。健康且未越过资源阈值时可一直填充到任务、项目和 Runner 三者中最小
的并发上限。Agent 本地 attempt 结束会唤醒领取循环，空响应的服务端退避不再形成固定补槽空窗。
运行中短时低于上限仍可能来自 CPU、内存、单位 CPU 负载、指标新鲜度准入、恢复屏障或可运行队列
耗尽；可在总体/单 Runner 调度日志的稳定阻塞原因中区分，不得为追求表面满载绕过资源保护。

立即任务批次通过 SQLite 持久队列或 PostgreSQL outbox 进入调度；延时批次在同一消息上按 `scheduledFor` 持久化可用时间，到点后才进入同一调度路径。所有可调度查询和调度服务自身都检查计划时间，防止心跳、恢复或直接调用提前分配。`ExecutionRun.queueDeadlineAt` 从计划开始时间计算，优先级老化也只计算到点后的等待。之后每次认证心跳会有界扫描等待批次，使暂时过载或离线导致的未分配用例在资源恢复后继续分配。批次状态为：倒计时或全部等待时 `queued`，部分分配时 `dispatching`，全部生成分配时 `scheduled`。

### 提交确认与后续调度

任务批次创建以数据库事务提交为成功边界，返回 `201` 和已保存的 `queued` 摘要；不在提交后同步调用首轮调度。批次、全部用例及 SQLite 调度消息／PostgreSQL outbox 同事务提交，后台消费者及既有心跳恢复路径负责派发，重启后仍可继续。延时、任务并发、资源保护和预检规则保持不变；单用例即时调度路径不受此调整影响。

任务列表／详情的执行弹窗通过受信任的内部上下文传递操作人和请求编号，审计及原有读模型失效更新也并入该创建事务。审计、消息或用例写入失败时整次回滚，不能残留后台会启动的批次；SQLite 在提交前直接使用新建行和已知排队数量生成摘要，不在成功提交后再查询聚合。数据库实际繁忙仍可在创建阶段返回错误，不能把已提交后的调度暂缓映射为创建失败。

任务容量不以 UI 或单条 SQL 的参数上限定义。当前 Lite/Full 均支持至少 100,000 个任务成员和同规模 `ExecutionRun`：成员校验、关联查询和写入按固定批次执行，批次摘要使用数据库聚合；每轮调度只按索引读取随机排队键最前面的至多 4,096 个可调度 run 及其 attempt 历史。这个窗口覆盖当前 Runner 总槽位上限，完成或心跳继续触发下一窗口，不会为补调度把 10 万行及全部 attempt 载入内存。随机作用于整个等待范围，不只是在原自然顺序窗口内洗牌。

### 用例随机执行顺序

普通、DDT 和混合任务共用随机下发顺序。创建批次时，基础设施为每个 ExecutionRun 生成独立的 128 位随机排队键，随业务数据持久化；SQLite 和 PostgreSQL 都通过 `(batch_id, status, held_round, 随机键, id)` 索引取有界窗口，不使用每次扫描全表的 `ORDER BY RANDOM()`。同一快照在进程重启后保留排列，不重复随机抽样造成漏项或重复领取。

每次成功预留 assignment 的同一条件更新会刷新该 run 下一次排队使用的随机键。因此自动重跑、轮次推进和租约恢复重新排队时会获得新排列；当前已分配的 assignment 继续按原租约执行。批次优先级、Runner 评分/均衡、容量保护、重跑节点轮询和 Adapter 环境轮询沿用原规则，页面的用例排序和任务成员顺序独立保留。

SQLite `0089_random_execution_dispatch_order.sql` 与 PostgreSQL `0087_random_execution_dispatch_order.sql` 新增可空键和索引；迁移不回写历史。旧的等待记录使用平台 UUIDv7 的随机尾段作为兼容键，首次成功分配后进入同样的随机键生命周期。DDL 事务失败可回滚后重试；升级前备份主库，Full Web 和 worker 同步升级，不需要更新 Runner Agent。

`RunBatch`、`ExecutionRun`、`RunAttempt`、assignment 和 lease 都使用正整数版本。批次创建、调度、领取、完成、超时回收和终止在短事务中以当前版本做条件更新；版本冲突会中止事务，不以最后写入覆盖并发结果。批次每次状态变化同时追加不可变 `run_batch_status_events`，记录前后状态、变更后版本、原因和服务端 UTC 时间；从旧库升级时为已有批次写入 `history.baseline`，因此详情可以从创建或升级基线开始审计完整状态路径。

## 并发与双模式

- SQLite 在短写事务内重新读取 Runner、活动 attempt 和等待 run，使用条件更新防止重复分配；批次状态也使用版本条件写。
- Lite 自托管服务把调度、领取、续租、完成、恢复扫描、批次终止和日志文件写入分派到最多四条控制 lane 与四条日志 lane；同一 Runner、attempt 或批次使用稳定哈希保持顺序。同键调度突发合并为一次先导扫描和最多一次尾随扫描，既限制完成风暴的重复扫描，也覆盖先导快照之后提交的完成结果。worker 使用独立 SQLite WAL 连接，所有读后写控制事务从入口使用 `BEGIN IMMEDIATE` 有序竞争单写锁，避免延迟事务快照升级产生 `SQLITE_BUSY`；事务仍保持短小，不在锁内执行网络或进程操作。
- 领取和恢复事件所需的 attempt 上下文按一波请求分批读取，不再逐 assignment 查询；执行记录一页的 Runner、状态和结果计数也一次聚合读取，并使用项目/创建时间/ID 复合索引。完成上报以索引存在性查询短路批次运行态，批次状态未变化时不写热点批次行，避免随任务大小形成 O(n²) 状态扫描。日志路径元数据使用有界进程缓存抑制重复主库写入，日志块和水位仍写权威的每批次日志库。
- 页面查询仍可从权威库恢复全部状态。批次终止使用集合式条件更新，10 万个 queued run 不在应用层逐项读写。
- PostgreSQL 按 Runner ID 固定顺序取得行锁，再重新执行同一准入规则和容量计算，避免并发批次超卖同一执行机。
- claim 实时容量（缺失时使用心跳 `busySlots`）与平台活动 attempt 可能描述同一工作，容量计算取
  二者最大值而不是相加，避免重复扣减；仓储在 reservation 事务中重复应用该规则以防并发超卖。
- Full 在同一 PostgreSQL 事务中保存调度事实和 outbox，独立 Dispatcher 将消息幂等发布到 JetStream；SQLite 与 JetStream 运行相同的至少一次投递契约，Redis 不参与正确性判断。

## 失败重跑边界

`retryLimit` 表示首次执行之外允许的用例失败重跑次数。例如配置 2 时，TestNG 失败的 attempt 1 和 attempt 2 后重新排队，attempt 3 失败后形成该用例最终结果。普通失败与 Runner/传输异常的后续 attempt 都按 Runner 和 Adapter 环境池轮询；Runner/传输异常另有两次恢复预算，并持续避开已产生基础设施异常的节点，不消耗这里的重跑次数。Agent 完成上报在权威事务中固化终态、状态事件和下一次 attempt；重复或迟到上报不会覆盖新租约持有者的结果。

整轮模式可保存有序动态并发阶段。上下文使用实际执行轮次（首轮为 1、第一次重跑为
2）、上一轮仅终态 attempt 的通过率，以及当前轮仍处于 queued/assigned/running 的用例数。首个
命中阶段写入批次级权威状态并持续作为在途上限；每条规则只在自己的 `executionRound` 内判断，
该轮结束前未命中时不在后续轮次补判。只有列表中位于当前阶段之后的规则在其指定轮次命中才会切换。全部规则
从未命中时才使用该批次的基础并发。规则随 `RunBatch.policy` 固化，活动阶段在 Lite/Full 数据库中持久化，
因此任务修改、Web/worker 重启或 Full 副本切换都不会改变既有批次的并发状态。

整轮模式还可在第 N 轮结束与第 N+1 轮释放之间配置一个或多个 Jenkins 恢复步骤。批次保存各步骤
的 Jenkins 链接、等待时间和加密凭据快照；Lite/Full 使用同一有租约恢复契约，并发触发同一边界
的所有步骤。每个步骤先读取 `lastBuild`，再调用 Rebuilder 的 `lastBuild/rebuild/?autorebuild=1`，
并只接受引用该源构建的 `RebuildCause`。构建成功后各自进入持久等待；只有全部步骤完成各自等待，
才在一个事务中释放 held run 并推进 `currentRound`。最后一个步骤随后保留在有租约的
`releasing` 交接态，调度成功后才确认 `succeeded`；进程退出或调度暂时失败时只重试下一轮调度，
不会再次触发 Jenkins，也不会丢失已经释放的轮次。任一步骤失败会以
`JENKINS_ROUND_RECOVERY_FAILED` 结束剩余用例和批次；终止批次会取消尚未完成的恢复。返回的构建
URL 必须与任务链接同源且位于相同 job 路径，避免凭据被重定向到其他地址。

Jenkins 已返回明确失败结果时立即结束恢复。仅状态查询出现超时、临时网络或响应解析异常时，恢复
记录持久化连续失败次数，并以 5 秒起、最长 60 秒的退避重试；连续 10 次仍无法读取状态才按恢复
异常终止。任何一次有效的 discovering/running/succeeded 响应都会清零计数，因此 Web/worker
重启或 Full 副本切换不会丢失重试预算，也不会因单次控制面抖动误判 Jenkins 构建失败。

恢复屏障激活时间、Jenkins 返回的实际构建开始时间、由 `timestamp + duration` 得到的结束时间、
构建号、构建 URL 和原始结果会随批次持久化。执行详情把恢复屏障插入第 N 轮与第 N+1 轮之间，
恢复节点时长覆盖并行构建、各自构建后等待和下一轮释放交接；多个流水线在节点详情中逐项展示。
这些时间同样位于批次计划开始与最终更新时间之间，因此计入任务总执行时长。详情查询不读取或
返回恢复凭据密文。

配置测试复用同一 URL、Basic 鉴权、重定向拒绝和 10 秒超时边界，但只读取 job `api/json` 的名称、
可构建状态、排队状态和 `lastBuild` 摘要，不访问 Rebuilder endpoint。未保存密钥直接用于该次请求；
留空时只允许服务端解密该任务同规则 ID 的已保存密钥，响应和审计均不包含密钥。

批次终态描述生命周期是否完整，而不是用例断言结果：全部用例按策略正常执行完毕为 `succeeded`（界面“执行完成”），即使其中仍有最终失败用例；Runner/控制面等非正常异常耗尽恢复预算为 `failed`（“执行异常”）；用户终止为 `cancelled`（“已终止”）。用例通过/失败只在批次计数、总结轮次和分析事实中表达。

执行记录与“总结”使用同一最终结果口径：一个用例只要任一 attempt 成功就计入通过；从未成功时取 `attemptNumber` 最大的一轮作为失败、超时或取消。SQLite/PostgreSQL 的批次计数与失败用例复制共用最终结果 SQL：每个 run 只贡献一次计数，不依赖 `attempt_count` 判断是否需要去重；最新 attempt 没有终态结果时回退到 run 已保存的终态。查询通过 run/attempt 索引在数据库内选取并聚合，列表不会加载全部 attempt，也不会在重跑开始后暂时把上一轮失败误当作最终失败。单轮通过率只以该轮已进入成功、失败、超时或取消终态的 attempt 为分母；assigned/running 只显示为进行中，不提前计入未通过。

失败用例任务的成员必须与源批次最终失败数加超时数一致，普通 TestNG 与 DDT 使用相同规则，曾经通过、取消和未执行用例不纳入。复制仍以 500 条游标页读取并在写事务中重新验证整个选集，任何已删除、回收或越界成员都会拒绝整次创建。执行详情统计快照版本升级为 3，执行列表批次计数快照增加版本 2，旧持久化统计不会继续作为新页面的结果；旧查询仍可被后台识别，不需要数据库迁移或修改执行历史。

`POST /api/v1/run-batches/{batchId}/terminate` 保存不可逆的终止请求。事务立即把 queued、未领取或
已经失去有效 lease 的 run 关闭为 `BATCH_TERMINATED_BEFORE_EXECUTION`，随后所有调度查询、预留和
claim 都排除该批次。持有有效 lease 的 attempt 不设置取消指令，Runner 继续执行和续租；完成上报
保留真实成功/失败结果，但禁止再次重跑。最后一个在途 attempt 完成或被恢复扫描裁决后，批次进入
`cancelled`。旧 `/cancel` 路由保留同语义兼容，不再逐条强制把 completed assignment 转为 cancelled。

## 暂停与继续调度

活动批次可以持久化暂停新增派发，已生成的 assignment 继续执行并收尾；未执行用例及重试在继续后恢复。暂停期间不计算排队超时，恢复时至少给予一个完整排队窗口；领取、租约、执行及上传时限继续有效。标准和公开页面入口、授权、迁移与回退限制见[暂停与继续调度](./batch-scheduling-pause.md)。

## 超时与恢复

任务可配置 `queueTimeoutMs`、`claimTimeoutMs` 和 `uploadTimeoutMs`，入口分别限制在 7 天、1 小时和 1 小时以内。任务不再保存 `executionTimeoutMs`；批次创建统一读取平台配置的 `caseExecutionTimeoutSeconds`，避免同一概念出现两份冲突配置。所有 deadline 由控制面 UTC 时钟计算并持久化，恢复扫描不依赖 Web/worker 进程内定时器：

- queued run 仅在 `held_round = 0`、实际可调度期间计算排队时间；越过期限后进入最终
  `failed/timed_out`，原因码为 `QUEUE_TIMEOUT`，assignment 条件更新也检查排队期限以防扫描前
  的竞态领取。整轮失败用例在等待本轮结束及 Jenkins 环境恢复时暂停排队计时并清空 deadline；
  下一轮释放时从释放时刻按批次固化的 `queueTimeoutMs` 启动新窗口。立即重跑和 Runner 异常回排
  则从本次重新可调度时刻直接启动新窗口，不继承上一次 attempt 已消耗的排队时间。
- pending assignment 越过领取期限后 attempt 使用 `ASSIGNMENT_CLAIM_TIMEOUT`，并按已固化重试策略回排或终结。
- 已领取 attempt 在上传阶段开始前使用 `EXECUTION_TIMEOUT`；lease 提前失效仍使用独立 `LEASE_EXPIRED`。
- Agent 完成进程执行后总会调用产物声明，零产物时发送空数组。服务端首次声明原子记录 `upload_started_at`，此后恢复扫描停止计算执行期限并改用 `UPLOAD_TIMEOUT`。

四类裁决都先条件写入权威状态和状态历史，再允许重复扫描返回零变更；迟到完成上报不会覆盖已确认的超时终态。

## Jenkins 与只读进展

Jenkins Pipeline 使用服务账号签发的最小权限 `af_api_` API Key。`POST /api/v1/jenkins/runs` 需要项目级 `run.create`。请求必填 `suiteId`，选填 `delaySeconds`、`environmentAddresses` 和 `concurrency`。接口返回批次 ID、30 秒建议轮询周期、带批次绑定 HMAC 的七天只读进度轮询 API 地址，以及永久只读执行详情地址 `/Execution?BatchId=<batchId>`（`progressUrl` 与 `resultUrl` 相同）。Jenkins 步骤轮询到批次终态，并打印当前轮次、本轮完成/通过/失败、累计通过、最终失败和详情链接。启动、超时及终态均链接到同一详情页。批次执行异常或中断时，Jenkins 步骤失败。

`GET /api/v1/run-batches/{batchId}/progress` 可使用 `run.read` API Key，或使用只绑定该批次的临时/旧版永久签名参数。旧版 `/progress/{batchId}` 继续支持七天临时令牌并只渲染进度卡片。公开详情统一生成 `/Execution?BatchId=<batchId>`，以持久化公开授权复用执行历史详情的概览、轮次、图表、分页用例及异常原因；公开日志使用 `/CaseLog?ExecutionId=<attemptId>`。执行记录对所有状态的批次提供“公开详情”按钮。公开页不渲染应用顶栏、侧栏、执行控制、私有产物或调度事件入口。`/share/run/{token}` 及其日志子路径保留旧签名读取，签名不能访问其他批次或普通鉴权 API。新公开授权不依赖主密钥，删除对应批次后失效；旧签名仍要求主密钥保持稳定。完整迁移和访问边界见[执行公开地址](./public-execution-urls.md)。

## 调度事件完整性

`scheduling_events` 是只追加的诊断流水（批次调度汇总、run 分配、领取/完成、资源快照与轮次恢复）。自 PostgreSQL 0050 / SQLite 0051 迁移起，该表不再以外键引用 `run_batches`、`runners`、`execution_runs` 与 `run_attempts`：

- 事件总在引用对象创建或校验之后由同一应用流程写入，引用完整性由写入路径保证。
- 外键检查会让每条事件写入对父表行持有共享锁，与完成上报事务的批次行排他锁互相排队，高并发下显著拖慢调度、领取与完成链路；移除后事件写入不再阻塞执行热路径。
- 批次被保留周期删除时，诊断流水由保留周期显式清理（PostgreSQL 与 SQLite 行为一致）；执行机注销采用墓碑式 purge，历史记录中的事件引用保留。
