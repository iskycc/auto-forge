# Runner Agent 架构设计

状态：Go Runner Protocol v1 的注册、资源心跳、任务领取、lease 续期、reconcile、权威测试/依赖 JAR 获取、TestNG 类/方法执行与参数注入、cgroup v2/rlimit 资源限制、日志 spool/确认重传、完成上报和可选直连终端已实现；新版本不可变 Release 资产的 Gate E 实机记录仍须在打标签后完成。

本文中的 **Runner Agent** 指安装在执行机上的 AutoForge 守护进程，不是参与仓库开发的编码代理。Runner Agent 从控制面领取执行任务，以受控子进程运行命令，采集日志和结构化结果，并上报执行结果。

当前 `apps/runner-agent` 使用 Go 1.26.x，实现了构建信息、集中配置诊断、版本化本地执行规格、可执行文件白名单、独立工作目录、三路有序日志、有界 spool、超时和 Linux 进程组清理。`start` 支持 bootstrap 注册、受限权限身份存储、认证资源心跳、assignment claim、lease 续期、启动 reconcile、日志上传、完成上报和可选的出站终端 WebSocket。`run-once` 是执行核心的诊断入口，不会领取平台任务。

## 目标

- 同一 Runner Agent 同时兼容 Lite 和 Full，Agent 不感知服务端使用 SQLite 还是 PostgreSQL/NATS/MinIO/Redis。
- 只需从执行机主动访问 AutoForge 控制面，不要求服务端反向连接执行机。
- 正确处理重复交付、网络中断、Agent 崩溃、控制面重启、取消和超时。
- 命令、环境变量、工作目录、日志和结果具有明确安全边界。
- 安装包可离线分发、升级和回滚，不在运行时下载依赖或自动更新。

## 非目标

- 首版不宣称能够安全运行任意不可信代码。
- Runner Agent 不直接访问业务数据库、NATS、Redis 或 MinIO 长期凭据。
- Runner Agent 不承担全局调度和结果分析。
- 本地 spool 不是权威数据源，不能替代控制面记录。

## 拓扑

```mermaid
flowchart LR
    UI[Web UI] --> API[Control API]
    API --> APP[Application Services]
    DISPATCH[Dispatcher Worker] --> APP
    DISPATCH --> QUEUE[JobQueuePort]
    APP --> DB[DatabasePort]
    APP --> OBJ[ObjectStorePort]

    AGENT[Runner Agent] -->|HTTP(S): register / claim / renew / report| API
    AGENT -->|WSS: optional terminal channel| API
    UI -->|WSS: short-lived terminal session| API
    AGENT --> PROC[Child Process]
    PROC --> LOG[stdout / stderr]
    LOG --> AGENT
    AGENT -->|chunked logs / result| API
```

Agent 与控制面使用稳定的 Runner Protocol。Full 的 JetStream 和 Lite 的 SQLite 队列只位于控制面内部：

1. 调度消息驱动 Dispatcher 选择 Runner，并持久化可领取的 assignment。
2. assignment 持久化成功后，Dispatcher 才确认调度消息。
3. Runner Agent 通过控制协议原子领取 assignment 并获得有期限的 lease。
4. Agent 续租、上报日志和结果；控制面决定唯一终态。

这样不会让一个 JetStream 消息在长时间用例执行期间保持未确认，也不会把 NATS 凭据分发到所有执行机。

## 组件边界

### 控制面

- **Scheduler**：根据优先级、项目策略、Runner 标签、能力和剩余容量产生调度意图。
- **Dispatcher**：消费调度任务，选择候选 Runner，创建可领取 assignment。
- **Runner Gateway**：处理注册、心跳、领取、续租、取消、日志和完成上报。
- **Reconciler**：回收过期租约，处理失联 Agent、孤儿任务和清理任务。

### Runner Agent

- **Identity Manager**：注册、保存 Runner 身份、轮换访问凭据。
- **Capability Probe**：上报 OS、架构、Agent/协议版本、执行器和自定义标签。
- **Claim Loop**：有界长轮询领取任务，空闲时退避；本地 attempt 释放槽位或退出排空状态时立即
  唤醒，避免继续等待服务端建议的空轮询间隔。
- **Lease Manager**：独立于心跳续租，并接收取消/排空指令。
- **Workspace Manager**：准备隔离工作目录、输入文件和清理策略。
- **Process Supervisor**：启动命令、限制资源、处理超时和终止进程树。
- **Log Pipeline**：读取、脱敏、编号、缓冲和重传 stdout/stderr。
- **Artifact Collector**：按声明收集文件，校验路径、数量、大小和校验值。
- **Local Spool**：网络中断时有界保存尚未确认的日志、结果和上传状态。

## Runner 生命周期

```text
unregistered -> registering -> online -> draining -> offline
                      |           |
                      |           -> disabled
                      -> incompatible
```

- 首次安装使用一次性 bootstrap token 注册，成功后换取绑定 Runner 的可轮换凭据。
- `online` 表示控制通道健康，不表示某个执行租约仍有效。
- `draining` 停止领取新任务，已有任务在时限内完成。
- 服务端禁用后，Agent 不得继续领取或执行任务。
- 管理员把仍在线的执行机恢复为 active 后，下一次心跳会清除排空状态；同一领取循环继续工作，
  不要求重启 Agent。排空只暂停领取协程，Agent 心跳、缓存回收和既有 attempt 收尾不停止。
- Agent/协议版本不兼容时进入 `incompatible`，界面提供明确升级提示。
- Agent 通过 `POST /api/v1/runner-agents/{runnerId}/credentials/rotate` 轮换凭据（CLI `autoforge-agent rotate-credential`）：控制面签发新凭据并递增 `credentialVersion`，旧凭据保留 15 分钟宽限期，Agent 保存新身份失败时可用旧凭据安全重试；宽限期内新旧凭据均可通过认证。
- 管理员可在执行机列表撤销凭据（`credential_revoked_at`）或注销执行机（`deregistered_at`）：两者都会立即使全部 Runner Protocol 认证失败，注销还会禁用执行机并把活跃租约立即到期，由统一的过期回收重新排队。

## 一次执行的流程

```text
claim -> prepare -> start -> stream logs -> parse result -> drain logs -> report result -> cleanup
                 |                    |
                 -> cancel/timeout ---+
```

1. Agent 长轮询领取 assignment；控制面原子创建 `RunAttempt` 和 lease。
2. Agent 校验 `ExecutionSpec`、协议版本、执行器、资源上限和本机能力。
3. Workspace Manager 创建本次 attempt 的独立目录并准备输入；新任务不下发平台受管环境变量或执行密文。
4. Process Supervisor 使用参数数组启动子进程。
5. Lease Manager 定时续租；Log Pipeline 并行采集 stdout/stderr。
6. 取消、租约失效或超时触发进程树终止。
7. Artifact Collector 只收集白名单路径下与声明匹配的文件。
8. Agent 上报退出信息、结构化结果和日志水位。
9. 控制面以带版本的条件写确定终态；重复完成上报返回相同确认。
10. 得到服务端确认后清理本地 spool 和工作目录。

## Runner Protocol

任务协议基于 HTTP(S) JSON，任务领取使用有界长轮询；可信内网允许 HTTP/IP 直连，跨不可信网络应使用 HTTPS，因为 HTTP 不保护 Runner 凭据、任务和日志。WebSocket 不参与任务执行正确性。当前 WebSocket 只承载管理员显式打开的交互终端，断开即终止对应 PTY，会话不能转化为 assignment 或 lease。

协议端点：

| 方法与路径                                                     | 用途                                             |
| -------------------------------------------------------------- | ------------------------------------------------ |
| `POST /api/v1/runner-agents/register`                          | 使用 bootstrap token 注册                        |
| `POST /api/v1/runner-agents/{runnerId}/heartbeat`              | 上报在线、容量和能力摘要                         |
| `POST /api/v1/terminal-sessions`                               | 登录用户按独立 RBAC 权限换取 30 秒一次性终端票据 |
| `WS /api/v1/terminal-stream`                                   | Agent 出站通道与同源浏览器浮窗的有界终端中继     |
| `POST /api/v1/runner-agents/{runnerId}/claims`                 | 长轮询并原子领取 assignment                      |
| `POST /api/v1/runner-agents/{runnerId}/leases/{leaseId}/renew` | 续租并获取取消/排空指令                          |
| `POST /api/v1/run-attempts/{attemptId}/logs`                   | 批量上报日志块                                   |
| `POST /api/v1/run-attempts/{attemptId}/artifacts`              | 仅兼容旧 Agent 的空上传阶段握手（不接收文件）    |
| `POST /api/v1/run-attempts/{attemptId}/complete`               | 幂等上报最终结果                                 |
| `GET /api/v1/run-attempts/{attemptId}/events`                  | 登录用户按执行读取权限分页查询状态时间线         |

Runner 端点使用版本化契约和 Runner 身份；浏览器查询端点使用登录会话与服务端 RBAC。协议 v1 允许补丁版本只新增可选字段，旧 Agent 与旧 Server 会忽略未知字段；删除字段、改变既有字段语义或类型属于破坏性变更，必须提升 `schemaVersion`。服务端协商和 Agent 响应解析都会明确拒绝非 v1 版本。兼容测试同时覆盖新 Agent 请求到旧 Server、旧 Agent 接收新 Server 响应，以及同一 Agent HTTP 客户端分别连接 Lite 与 Full 控制面。

### ExecutionSpec

任务契约至少包含：

```ts
type ExecutionSpec = {
  schemaVersion: 1;
  executionRunId: string;
  batchId: string;
  attemptId: string;
  executor: "testng";
  runtimeRequirements: {
    os: "linux";
    architectures: Array<"amd64" | "arm64">;
    minimumJavaMajorVersion: number;
    testNgVersion: string;
  };
  inputs: Array<{ inputId: string; kind: "test-jar" | "dependency-jar"; sha256: string }>;
  requiredLabels: string[];
  requiredCapabilities: string[];
  /** v1 升级兼容字段；新任务固定为空，控制面不再提供领取端点。 */
  secretReferences: [];
  resourceLimits: ResourceLimits;
};
```

当前执行快照固定要求 Linux `amd64/arm64`、Java 11+、TestNG 7.11.0 和 `executor:testng-v1`。`isolation:cgroup-v2` 不再是 assignment 硬要求，服务端解析旧 v1 快照时会移除该已退役要求，避免升级前排队任务永久无法领取。产品级执行环境与执行密文已经退役；协议 v1 为历史 JSON 兼容保留空的 `environment` 与 `secretReferences` 字段，新建批次固定为空且控制面不再提供密文领取端点。

## 命令执行

默认执行器为 `process`，仅用于受信任执行机上的受信任用例：

- 使用 `spawn(executable, args, { shell: false })`，不得拼接 Shell 字符串。
- `cwdRelative` 必须解析在当前 attempt 工作目录内，拒绝绝对路径和路径穿越。
- 服务端与 Agent 双重校验可执行文件策略、参数数量、环境变量名和资源上限。
- 复杂脚本作为带 SHA-256 的输入产物下发，再通过明确解释器执行，例如 `bash script.sh` 或 `powershell -File script.ps1`。
- Shell 执行器默认禁用；如未来提供，必须由 Runner 本地策略显式允许，不能由任务自行开启。
- 超时或取消先发送温和终止信号，经过短 grace period 后强制清理整个进程树。
- Agent 默认以专用非特权账号运行；管理员可为专用、受控内网执行机显式选择 root 模式，部署文档必须说明扩大后的主机访问边界。

TestNG 方法选择器使用 `methodName+JVM descriptor` 的规范形式，例如 `checkout(Ljava/lang/String;)V`。非空方法选择或参数快照会启用随 Agent 二进制内嵌的 Java source-file launcher；launcher 通过 reflection 计算真实 descriptor，并以 TestNG `IMethodSelector` 保留配置方法、精确选择测试方法。launcher 与用户 JAR 均通过固定 Java executable 和参数数组启动，不调用 Shell、`javac` 或网络下载。

TestNG 输入固定为一个 `test-jar` 和最多 127 个 `dependency-jar`。每项输入都引用服务端管理的权威对象，并在 assignment 快照中固化 ID、相对 `.jar` 目标路径、大小和 SHA-256；控制面先验证 Runner 身份与有效 lease，再确认输入确实位于快照且权威元数据未漂移。Agent 在发起下载前校验输入总大小、attempt 磁盘上限和工作目录可用空间，逐项通过同一控制面端点下载并原子发布。输入超过策略配额返回 `EXECUTION_INPUT_DISK_LIMIT_EXCEEDED`；宿主工作目录实际可用磁盘不足返回 `WORKSPACE_DISK_INSUFFICIENT`，不得归为进程启动失败或内存不足。classpath 顺序固定为测试 JAR、按目标路径排序的依赖 JAR、Runner 预置 TestNG 工具链，不向 Agent 下发数据库或对象存储长期凭据。

CoTest Adapter assignment 另外允许一个 `jar-bundle` 和一个可选 `jdk-archive`。项目保存这些
资源，任务保存 Suite/Test 与环境地址列表并统一使用 CoTest Adapter；批次固化完整环境池，首轮按用例顺序
分散起点，后续 attempt 轮询到下一个地址。Runner 在 attempt 配额内安全解压依赖包到 `test-jars`，主测试 JAR 发布为
`test-jars/autoforge-case.jar`，Adapter 自动扫描根目录及三层子目录中的全部 JAR。上传端采用流式
暂存和对象写入，不设固定业务大小上限；Runner Protocol 的磁盘上限、按输入动态计算的展开预算、
文件数预算和底层存储配额仍是不可绕过的安全边界。

DDT CaseID 在协议中保留原文，Runner 启动 Adapter 时使用 `--case-id-base64` 传递 UTF-8 的
标准 Base64，Adapter 严格解码后注入数据提供器。文件/控制台 UTF-8 JVM 属性不能控制原生 argv
解码，ASCII 传输可避免 `C` locale 对中文的破坏，不改变系统 locale 或生成 DDT 数据文件。
主平台升级后需同步升级 Runner 与配套 Adapter；新 Adapter 仍支持旧 `--case-id` CLI。

URL 型运行时输入不再下发外部下载地址。主平台从已授权的不可变 assignment 快照解析 URL，在节点本地流式缓存、校验后，通过同一输入端点分发；上传对象也改为流式读取，避免整包进入 Web 内存。Runner 对 `jdk-archive` 和 `jar-bundle` 使用独立于批次目录的持久缓存，按 SHA-256 和大小寻址，使用后从该时刻续期 24 小时；详见[缓存生命周期与升级说明](./runtime-input-cache.md)。

资源隔离只在 cgroup v2 委派经过 doctor 验证后上报 `isolation:cgroup-v2` capability。Agent 为每个 attempt 创建子 cgroup，先写 `cpu.max`、`memory.max`、`memory.swap.max=0`、`memory.oom.group=1` 和 `pids.max`；内部包装进程再设置 `RLIMIT_FSIZE`、`RLIMIT_NOFILE`、`RLIMIT_CORE=0` 并加入 cgroup，完成父子握手后才 `execve` 用户 Java。超时、取消、资源超限和正常完成后的残留后代均通过 `cgroup.kill` 清理，旧内核回退为枚举 cgroup PID 后发送 `SIGKILL`。没有 cgroup v2 时，包装进程仍设置上述 rlimit，并使用进程组、超时和有界工作区扫描清理；CPU、内存和整个后代进程数量不具备 cgroup 等级的硬限制，因此仅适合可信执行负载。

工作目录总字节数和条目数使用 100ms 有界扫描监督，超限映射为独立稳定结果码。`RLIMIT_FSIZE` 可硬限制单个文件，但普通目录无法仅靠 cgroup/rlimit 获得严格的总容量配额，因此最多存在一个采样周期的瞬时超写窗口；严格磁盘隔离需要部署方提供专用文件系统或项目配额。进程模式仍不是完整沙箱：它不隔离网络，也不能阻止测试读取 Agent 服务账号本来可读的主机路径。

`container` 执行器是后续隔离选项。仅仅使用容器不能被描述为完整安全沙箱；网络、挂载、capability、用户、seccomp 和资源限制都必须显式配置。

## 日志协议

首条标准输出或错误输出完成脱敏并写入本地 spool 后，一次性唤醒上传协程，不再必须等待下一次 500 ms 批量节拍；Agent 自身的启动诊断不消耗这次唤醒。后续输出仍按原批量周期发送，不按每行发请求。失败后依靠原周期重试，停止时仍做最终同步并使用权威确认水位；这一优化需要更新 Runner，协议字段和 Lite/Full 控制面规则不变。

Agent 诊断额外记录 `Execution startup: phase=workspace_ready elapsedMs=N` 与 `phase=process_created`。前者在输入下载、摘要校验、解压、共享目录链接和启动器准备成功后写入；后者在操作系统创建子进程并保存其 PID/启动身份后写入，仍可能早于资源握手结束及 JVM 初始化。耗时以本次 attempt 执行准备开始为基准，使用进程内单调时间，日志时间戳仍为 UTC。这些标记不包含路径、参数或凭据，不修改执行状态和租约语义；旧 Runner 缺少标记时继续兼容。对比启动记录、这两个阶段与首条 stdout/stderr 的时间，可区分准备阶段、进程创建和 JVM/用例初始化的耗时，不能把界面“执行中”直接当作 Java 已开始输出。

stdout 和 stderr 分开采集，每个日志块至少包含：

```ts
type LogChunk = {
  attemptId: string;
  stream: "stdout" | "stderr" | "agent";
  sequence: number;
  recordedAt: string;
  content: string;
  truncated?: boolean;
};
```

- `(attemptId, stream, sequence)` 是去重键；上传和服务端写入都按至少一次处理。
- 按字节而不是按行读取，使用流式 UTF-8 解码处理跨块字符。
- 子进程管道先写入受单用例日志字节上限约束的异步内存队列，再由后台持久化到 spool；磁盘延迟和
  其他 attempt 的日志操作不得阻塞 Java 的 stdout/stderr。spool 按 attempt 分片加锁，同一
  attempt 的追加、读取和确认仍保持串行；平台执行已有 sink 时不再保留第二份完整内存日志。
- 建议在 `64 KiB` 或 `250ms` 任一条件达到时批量发送，最终值通过压测确定。
- 本地 spool 用于控制面暂时不可达和 Agent 重启后的未确认日志重传，不能以同步网络上报替代。
- 日志块使用临时文件关闭后原子重命名，保证 Agent 进程崩溃不会发布半块；不再对每个日志块单独
  `fsync`，避免大批量下把共享存储延迟传回测试进程。attempt 与完成元数据仍执行强持久化；整机
  或存储设备断电时，操作系统尚未刷新的最后少量日志可能丢失。
- Agent 在写本地 spool 前完成秘密脱敏；控制面再做第二层防护。仅匹配任务已知密文和带
  `Bearer`、`password`、`token`、`secret`、`api-key` 等明确上下文的凭据，不把普通点分标识符或
  Java 类路径猜测成 JWT，也不为无密文的普通日志固定扣留尾部字节。
- 日志和完成结果共享 `AUTOFORGE_AGENT_SPOOL_MAX_BYTES` 硬预算；按最大并发预留最多一半预算给原子完成元数据，负载达到上限时以 `LOG_SPOOL_QUOTA_EXCEEDED` 明确终止，禁止静默丢弃。
- 服务端只确认连续序号；Agent 根据确认水位删除 spool 并重传缺口。
- Agent 同时受配置的块数上限和控制面 2 MiB JSON 请求上限约束，按实际编码后的字节数自动拆批；
  瞬时网络/服务错误使用有界指数退避重试，代理返回 413 时立即缩小批次重试，避免重复发送
  同一个必然失败的超大请求。只有重试窗口耗尽后才报告 `LOG_UPLOAD_FAILED`。
- 保留期只清理没有本地未决 attempt 的孤立日志；仍待 reconcile/确认的日志不会仅因时间到期而删除。
- ANSI 仅保存受控语义或原文，Web 展示必须白名单解析，禁止注入 HTML。

## 执行结果与日志收尾

TestNG 执行产物已退役，详见 [ADR 0018](../adr/0018-retire-testng-execution-artifacts.md)。Adapter 与普通启动器关闭默认报告，仅在本地生成最小 XML，Runner 解析后上报结构化结果并清理目录。平台不扫描、上传、预览或下载执行报告附件。

Java 结束后，Agent 通过 `POST /api/v1/run-attempts/{attemptId}/upload-phase` 登记独立日志收尾期限，排空日志后提交完成结果。首次上传阶段时间不可被重复请求延长；新旧协议仅保留空握手兼容，不恢复文件传输。

旧 spool 文件上传清单在恢复时丢弃，原完成结果保留用于幂等回执核对；已有平台历史表和对象保留，升级不清库。

## 租约、重复与恢复

- heartbeat 表示 Agent 活性；lease 表示某个 attempt 的执行权，二者不能互相替代。
- lease 续期使用 token 和版本条件，过期 Agent 不得继续提交普通进度。
- 网络分区期间 Agent 可在有限 grace window 内继续进程，但控制面一旦拒绝续租，Agent 必须停止执行并进入 reconcile。
- Agent 重启后先读取本地 attempt 清单，再以协议允许的最多 256 条为一页向控制面 reconcile；不得未经确认自行重跑。`uploading` 是 Agent 本地持久化阶段，对 v1 控制面按等价的 `finishing` 上报，避免旧服务端拒绝恢复请求。
- `complete` 接口幂等。相同结果重复提交返回原确认；冲突终态返回明确错误并保留审计记录。
- Reconciler 回收过期 lease 后可以创建新的 attempt，原 attempt 的迟到结果不得覆盖新 attempt。

## 本地目录

建议布局：

```text
AUTOFORGE_AGENT_DATA_DIR/
├── identity/                       # Runner 身份与受限权限凭据
├── work/
│   ├── <attempt-id>-*/             # 独立执行工作目录
│   └── batches/<batch-id>/         # 批次级共享输入目录
│       ├── <输入相对路径>           # 同批次只下载一次的 JAR / archive 输入
│       └── runtime/cotest/          # 原子发布的 Adapter 批次运行时
│           ├── test-jars/           # 主 JAR、依赖 JAR 与只解压一次的依赖包
│           └── jdk/                 # 配置 JDK archive 时只解压一次
└── spool/
    ├── logs/<attempt-id>/          # 待确认的有序日志块
    └── attempts/<attempt-id>.json  # lease、完成结果和上传水位
```

同一批次的 `test-jar`、`dependency-jar`、`jar-bundle` 和 `jdk-archive` 输入在同一台 Agent 上只下载一次：`batchId` 校验为安全路径段后定位到 `work/batches/<batch-id>/`，同批次并发 attempt 通过批次锁串行化下载，已存在的输入流式重算 SHA-256，匹配则跳过、不匹配重新下载。CoTest Adapter 的主 JAR、独立依赖 JAR、依赖压缩包解压结果与可选 JDK 在临时目录完整生成后原子发布到 `runtime/cotest/`；每个 attempt 创建真实 `test-jars` 目录并以文件级硬链接复用其中 JAR（跨文件系统时回退复制），避免 Java 的非跟随式目录遍历跳过符号链接根目录；`runtime/jdk` 继续使用受控符号链接。非 Adapter 输入同样以硬链接（不支持时回退复制）进入 attempt 工作目录。

批次注册表记录本机在途 attempt 数与已确认终态：完成响应的 `batchClosed=true` 会持久到最后一个本地 attempt 收尾，避免并发完成次序造成目录泄漏。Agent 还会在 heartbeat 与 claim 中上报本机已空闲的 `cachedBatchIds`；控制面仅把该 Runner 仍被选中且尚未终态的批次视为可复用，其余 ID 通过 `closedBatchIds` 通知回收。因此多 Runner 批次中没有提交最后一份结果的节点以及已进入排空、暂停 claim 的节点都能及时清理。禁用状态只保留心跳认证以便下发 drain 和执行该回收握手，claim、续租、完成和凭据轮换仍被拒绝；恢复 active 后心跳返回 `draining=false`，领取循环恢复。

启动 reconcile 前只清理 `work/` 下无本地状态引用的 `<attemptId>-*` 独立工作目录；目录扫描只保留 attempt ID，完整状态按 256 条有界解码与提交，不因历史未决记录超过单次协议上限而拒绝启动。启用直连终端时，Agent 在这段恢复前先获取短期票据并建立出站通道。有状态引用的崩溃 attempt 会保存进程组 leader PID 与 Linux 内核启动时钟，重启后先核对两者以防 PID 复用误杀，再终止仍存活的原进程组，并在完成 reconcile、日志/结果重传后连同状态一起回收。reconcile 后再次扫描孤儿目录，关闭状态已确认删除而旧进程刚结束写入的崩溃窗口；本地 attempt 状态 v2 可读取并自动升级不含进程身份的 v1 记录。安全的 `batches/<batch-id>` 会恢复为空闲缓存，避免 Agent 崩溃后同批次的后续用例重新下载或解压。reconcile 完成后由上述 heartbeat/claim 核对批次是否仍可能派发；终态、已删除或不属于该 Runner 的目录才会回收，非法批次路径和非目录内容直接清理。

目录权限遵循最小权限。spool 和 diagnostics 都必须有配额、保留期和启动时恢复策略；清理不得跟随越界符号链接。

## 配置草案

| 变量                                    | 说明                                  |
| --------------------------------------- | ------------------------------------- |
| `AUTOFORGE_SERVER_URL`                  | 控制面基础地址，必须显式配置          |
| `AUTOFORGE_AGENT_DATA_DIR`              | Agent 身份、spool 和工作目录根路径    |
| `AUTOFORGE_AGENT_NAME`                  | 用户可识别的执行机名称                |
| `AUTOFORGE_AGENT_LABELS`                | 调度标签，格式在契约中定义            |
| `AUTOFORGE_AGENT_MAX_CONCURRENCY`       | 本机最大并发，必须有安全上限          |
| `AUTOFORGE_AGENT_SPOOL_MAX_BYTES`       | 日志、结果和上传文件共享字节上限      |
| `AUTOFORGE_AGENT_SPOOL_RETENTION`       | 无未决 attempt 的孤立日志保留期       |
| `AUTOFORGE_AGENT_LOG_UPLOAD_BATCH`      | 单次日志上传块数，范围 1–256          |
| `AUTOFORGE_AGENT_BOOTSTRAP_TOKEN`       | 仅首次注册使用，成功后移除            |
| `AUTOFORGE_AGENT_CA_FILE`               | 私有 CA 文件，支持离线内网 TLS        |
| `AUTOFORGE_AGENT_ADAPTER_JAR`           | 内置 CoTest Adapter JAR 绝对路径      |
| `AUTOFORGE_AGENT_TERMINAL_ENABLED`      | 显式开启交互终端；默认关闭            |
| `AUTOFORGE_AGENT_TERMINAL_SHELL`        | 固定 Shell 绝对路径；默认 `/bin/bash` |
| `AUTOFORGE_AGENT_TERMINAL_MAX_SESSIONS` | 并发终端上限，范围 1–4                |
| `AUTOFORGE_AGENT_TERMINAL_MAX_DURATION` | 单会话时限，范围 1m–8h                |
| `AUTOFORGE_AGENT_LOG_LEVEL`             | Agent 自身日志级别，不影响用例日志    |

Agent 配置同样集中解析和校验，秘密不得出现在命令行参数、进程列表或日志中。

## 离线交付

- Runner Agent 与服务端发布版本建立明确兼容矩阵。
- GitHub Release 的两个 CPU 架构后端镜像均内置 `amd64`、`arm64` Agent、安装脚本和 CoTest Adapter，不提供独立 Agent 或工具链 Release 资产。
- 两种 Agent 二进制均使用 `CGO_ENABLED=0` 静态编译，并校验 ELF 无程序解释器和动态库依赖，不依赖目标机 glibc 或 musl。
- 安装包包含运行所需代码与依赖，不在首次运行时下载浏览器、驱动或 npm 包。
- 用例确需浏览器/SDK 时，由管理员制作版本化 Runner 镜像或预置工具链，并通过 capability 上报。
- Agent 默认不自动更新；离线升级由管理员验证校验和后执行，失败可回滚上一版本。界面在内置资源版本高于执行机上报版本时给出“可更新”提示；批量更新上传资源时逐文件校验 SHA-256，只替换 Agent/Adapter 程序并生成一致的 `.autoforge-previous` 备份，现有配置、systemd unit、执行机身份与历史记录保持不变。该路径不新增 Agent 下载端点，Agent 进程自身仍无权替换二进制（`ProtectSystem=strict`）。

### SSH 安装与更新诊断

自动安装、单节点更新、批量升级和卸载共用 SSH 传输。上传及 SHA-256 校验结束后，平台先关闭 SFTP 通道并等待远端确认，再启动安装／升级／卸载命令；命令结束后重新打开 SFTP 清理本次临时文件。这样不会同时占用文件传输和命令执行两个会话，兼容 `sshd MaxSessions=1`，无需放宽执行机的 SSH 配置。SFTP 关闭等待最多 15 秒，超时结束连接并显示失败。OpenSSH 收到关闭后可能稍晚才回收子进程与会话名额；仅对尚未成功打开的通道遇到 SSH 原因码 2／4 时增加最多四次重试，分别等待 50／100／200／400 毫秒。命令已启动后的失败不重试，防止安装、升级或卸载重复执行。

失败仍使用兼容的 `RUNNER_INSTALLATION_FAILED` 错误码，但消息和 `details.stage` 会区分命令启动、SFTP 建连、临时目录创建、文件上传、回读校验与清理，并保留远端错误码／SSH 拒绝原因。权限不足、SFTP 子系统不可用和磁盘空间／inode／配额不足分别给出排查建议；返回内容有长度限制并执行通用凭据脱敏，不返回异常堆栈。清理失败不会盖掉原始失败阶段，两项原因都会显示。

这些行为属于 Lite／Full 共用的控制面适配器，不更改 Agent 协议、安装权限、单节点配置更新或批量升级的配置保留规则。旧版页面只显示“无法在执行机上启动安装命令”时，不能仅据此断定具体主机配置错误：旧实现把 SFTP／目录／文件错误也映射成了同一句话。

2026-11-13 验证包括真实 SSH 协议的单节点更新、升级、卸载及故障注入，并在独立监听本机回环地址的真实 OpenSSH 服务上以 `MaxSessions=1` 完成上传、摘要校验、测试安装命令和临时文件清理。该 OpenSSH 场景使用临时测试密钥与无副作用的安装脚本，不替换本机真实 Agent；真实业务执行机的系统服务安装仍由既有 SSH／systemd 验收覆盖，不以该测试替代。

## 安全模型

- Agent 仅信任明确配置的控制面地址和 CA，所有请求都带 Runner 身份并使用 TLS。
- bootstrap token 一次性、短时有效、最小权限；注册后使用可撤销和轮换的凭据。
- 控制面记录任务创建、调度、领取、命令摘要、取消和完成审计，但不记录秘密值。
- 命令摘要包含 executable、参数的脱敏表示和输入摘要，支持追溯。
- Runner 本地策略可以收紧服务端任务，但不能放宽服务端限制。
- Agent API 需要速率限制、请求体上限、重放防护和稳定的幂等键。

## 测试要求

- 契约：相邻 Agent/Server 版本兼容、不兼容版本明确拒绝。
- 进程：成功、非零退出、启动失败、超时、取消和进程树清理。
- 日志：中文跨块、stdout/stderr 交错、重复块、缺口、断线重传、截断和脱敏。
- 退役兼容：旧产物规则不生效、旧文件传输清单丢弃、旧完成回执保持幂等，日志上传阶段可独立登记。
- 租约：续期、过期、网络分区、Agent 重启、迟到结果和重复完成。
- 安全：Shell 注入、环境泄露、恶意文件名、越界 cwd 和失效凭据。
- 模式：同一 Agent 测试套件分别连接 Lite 与 Full 控制面。
- 离线：禁止出站网络，从离线包安装、注册并完成一个命令用例。

## 当前实现顺序

assignment/lease、Agent claim/续期、process supervisor、权威测试/依赖 JAR 输入、TestNG descriptor 精确方法选择与参数注入、取消、reconcile、有序日志、双层脱敏、有界 spool、幂等完成、结构化 TestNG 报告解析、凭据轮换（15 分钟宽限期）与管理员撤销/注销已落地。结构化报告采用有界流式 XML 解析，拒绝 DTD/实体扩展，明细达到上限后继续累计汇总；控制面在双数据库保存结果，原始 XML 仅在工作目录用于本地结果解析，解析后清理。后续按以下顺序继续，未列为完成的能力不得用于生产声明：

1. 补齐离线服务安装和相邻版本兼容矩阵。
2. 完成专用文件系统/项目配额部署验证。
3. 完成 Lite/Full 断网端到端与故障恢复验收。

## 节点资源历史与终端登录环境

### 节点磁盘空间提醒

Runner Protocol v1 心跳的 `resourceSnapshot.disk` 为可选对象，包含 `path`（Agent 数据目录）、`totalBytes` 和 `availableBytes`。Linux Agent 使用标准系统调用 `statfs` 读取数据目录所在文件系统；可用量使用 `Bavail`，排除文件系统为其他用户预留的块，不用根分区空间代替独立数据分区，也不依赖 cgroup v2、`df` 或公网。容量使用安全整数，允许可用量为零，拒绝零总量、溢出或可用量大于总量；采集失败记录诊断并省略磁盘信息，其他资源心跳及执行控制继续工作。

Lite/Full 在原节点心跳短事务内保存最新磁盘快照，分别通过 SQLite `0086_runner_disk_capacity.sql` 和 PostgreSQL `0084_runner_disk_capacity.sql` 新增可空 `disk_path`、`disk_total_bytes`、`disk_available_bytes`。旧节点升级前保持未知；带资源快照但不含磁盘字段的心跳清空旧磁盘值，完全不含资源快照时保留最后一次采样及原时间。没有后台磁盘清理或新写事务，磁盘数据不加入六小时 CPU／内存趋势，也不改变调度准入。

执行节点页在可用量／总量严格低于 20% 时显示右下角悬浮提醒，鼠标悬停或点击查看节点、可用比例／容量、数据目录和采样时间，可按节点跳转列表。提醒覆盖节点列表加载的全部节点（最多 500 台），不受当前筛选和分页影响；面板每页五个节点，多页时固定内容窗口高度，避免翻页移位导致悬浮面板关闭。页面可见时每 30 秒通过现有鉴权列表接口更新，单次请求最多 10 秒且不重叠；隐藏或离开页面取消读取。离线或采样超过 90 秒标记为历史数据，读取失败保留上次结果并说明错误。新版平台需配套升级 Agent 才有数据；无上报不等同于空间充足。该提示用于排查，不是磁盘配额或 OOM 保证。

迁移可在迁移事务中整体回滚；失败后排除原因并重启重试。降级应用可保留三个新增字段，旧代码不会使用；不要修改已发布迁移或摘要。全新建库、旧节点升级、事务失败回滚以及新旧心跳覆盖由 SQLite／PostgreSQL 共享测试验证。

2026-10-28 验证：契约、应用、前端判断和双数据库集成共 86 项定向测试通过；Go 1.26.5 `go test ./...`、`go vet ./...` 通过，双架构静态 Agent 及资源清单摘要通过校验。Lite Playwright 使用 27 台节点验证跨筛选／分页告警、20% 边界、零余量、旧 Agent、历史样本、真实 30 秒刷新、读取失败和恢复；原有节点分页场景也通过回归。实际检查 1024×768、1536×960 深浅色截图，确认长名称／目录换行、浮层边界和分页布局正常。类型检查、受影响文件 ESLint、Web 生产构建、格式及许可证检查通过。本次未运行整个 Full 服务集群和整套离线验收，Full 持久化语义由 PostgreSQL 集成及迁移测试覆盖。

资源监控读取心跳中的 CPU、内存、负载和槽位信息。SQLite `0071_runner_resource_samples.sql` 与
PostgreSQL `0069_runner_resource_samples.sql` 在原心跳 UPDATE 的短事务内采样，按平台接收时间每分钟
保留第一份资源样本；每节点循环覆盖 360 个固定槽位。没有独立维护线程、额外写事务或 Redis 事实依赖，
跨主平台写入通过数据库约束及条件更新去重。查询最多读取 360 行，仅返回最近 6 小时内样本；延迟到达的
旧采样不能覆盖新槽位，purge 删除对应监控记录。趋势不用于调度判定，调度仍读取最新资源快照。

两种迁移都只新增表、函数/触发器，不回填旧数据；全新安装、上版本升级和事务失败回滚有契约测试。
迁移失败由迁移事务整体回滚，排除错误后重启重试。回退应用版本可保留新表和触发器，旧版本心跳字段
仍兼容；需要删除历史设施时必须在停机备份后同步处理触发器、表和迁移记录，不修改已发布迁移摘要。

显式授权的 PTY 会话采用 `argv[0] = -<shell>` 与 `-i`，让配置的 Shell 执行自身的登录初始化规则；
Bourne 兼容 Shell 读取 `/etc/profile`，其他 Shell 以各自文档为准。白名单过滤仍在进程启动前执行，
平台/Agent 凭据不从服务环境继承；用例执行路径不受此改动影响。系统 profile 自身的错误或阻塞会影响
Shell 初始化，可通过宿主机运维修复，不静默跳过 profile。

## 内存准入与进程终止诊断（2026-10-24）

资源心跳保留可选的 `memoryTotalBytes`、`memoryAvailableBytes`，并兼容新增 `memoryExecutionCreditBytes`。容量成对出现、使用安全整数，允许可用量及抵扣量为零；抵扣不得超过当前有效已用内存。宿主机继续读取 `/proc/meminfo` 的 `MemAvailable`，其中已含内核认为可回收的缓存，禁止再加整份 `Cached`。有限 cgroup 可用量使用 `limit - (usage - cleanInactiveFile)`，其中 `cleanInactiveFile = max(0, inactive_file - file_dirty - file_writeback)`；v1 使用 `total_*` 对应字段。缺失统计按零回收处理，读取有限约束失败则不上报伪造快照。

cgroup v2 开启时，Agent 在宿主机采样前后读取受委派目录内、由当前 supervisor 跟踪的执行子组，只累计两次都存在的同一子组较小 `anon` 值；文件缓存、共享内存、Agent 自身和其他进程不产生执行抵扣。按最多 64 个当前执行组直接读取，不扫描宿主机进程或整个 cgroup 目录；崩溃遗留或非当前执行组只计入普通占用，不授予抵扣。两次采样都完成后再与宿主机、自身及执行目录所有祖先的限制求交；某个限制不包含执行子组时，该限制不授予抵扣，避免把兄弟 cgroup 的内存当成自身可用量。第二条路径仍使用原宿主机总量判定有限上限，不因第一条路径更小而漏掉另一条路径中接近耗尽的较大限制。

共享调度器使用下列同一预算进行规划、SQLite/PostgreSQL 原子预留及并发诊断：

```text
系统保留 = ceil(有效总量 × (1 - 内存阈值 / 100))
已占用 = max(权威 assignment 预留, 心跳或实时 claim 占用)
执行抵扣 = min(Agent 抵扣, 实时/心跳忙碌槽位 × 每例执行上限, 已占用 × 每例执行上限)
增长预留 = 已占用 × 每例执行上限 - 执行抵扣
内存可增 = floor(max(0, 有效可用 - 系统保留 - 增长预留) / 每例执行上限)
```

每例上限继续复用 `DEFAULT_EXECUTION_RESOURCE_LIMITS.memoryBytes`（2 GiB），不下调硬限制、不根据平均 RSS 猜测未来内存，也不提供第二份资源配置。未启动执行尚无匿名内存抵扣，因此完整占用预算；已有执行的匿名占用已经从有效可用量扣除，仅补足其剩余增长。实时 claim 表明旧执行已结束时，旧心跳抵扣不再借给新 assignment。每个规划决策立刻增加占用，心跳忙碌数高于数据库预留时也会逐项增加，避免同轮重复利用同一空槽。资源过期、使用率超限或预算不足时只保持排队，不为了腾内存终止已有执行。

例如有效总量 31.4 GiB、可用 13.26 GiB、内存阈值 90%、已有五个执行时，旧规则需再预留完整 10 GiB，无法继续派发；若 Agent 确认 8 GiB 匿名内存已计入当前占用，则增长预留为 2 GiB，保留约 3.14 GiB 后可再派四个。实际数量取决于真实采样，不能仅凭百分比推断抵扣量。

首次执行优先选择健康且仍有预算、共享在途占用较少的节点，同占用再比较 CPU／内存／负载评分和稳定节点 ID。八台同规格、资源足够的节点承接任务 30＋40 个并发时，最终各占 8 或 9 个；不同容量或受资源限制的节点不强求相同数量，不迁移已有执行。重试同样优先均衡共享占用，同占用时仍从上次节点之后按稳定顺序轮换；基础设施故障节点的优先排除及单节点回退保持有效。

SQLite `0083_runner_memory_credit.sql`、PostgreSQL `0081_runner_memory_credit.sql` 在现有 Runner 容量列外新增可空抵扣列，不回填估计值，不扩展资源采样历史环。此前容量列迁移为 SQLite 0081／PostgreSQL 0079。旧 Agent 上报新快照但无抵扣字段时清空该列，继续完整预留；没有绝对容量的更旧 Agent 保留百分比准入。无新增配置、依赖或离线资源；启用更充分的预算需要同时升级平台、Full worker 和独立节点 Agent，并使用现有 cgroup v2 配置。

迁移在事务内执行，失败整体回滚，排除原因后重启重试。回退应用可保留新增可空列，不手工改已应用迁移摘要；回退前按既有运维流程备份数据库。新增字段为协议 v1 的可选扩展，旧平台忽略抵扣，旧节点继续工作。未启用 cgroup、采集无法确认的占用不会获得抵扣。

平台配置 `scheduler.memoryAdmissionMode` 提供三种共享准入策略，Lite/Full 使用相同规则：

| 策略                           | 内存使用率阈值 | 每例内存预留               | cgroup v2 要求              |
| ------------------------------ | -------------- | -------------------------- | --------------------------- |
| `reserved`：阈值与预留（默认） | 检查           | 检查系统预算与执行增长空间 | 非必需；缺失时完整预留      |
| `threshold`：仅按内存使用率    | 检查           | 不检查                     | 无要求，可用于 SLES 12 节点 |
| `disabled`：不限制内存         | 不检查         | 不检查                     | 无要求                      |

策略只影响调度准入，不改变 Agent 的执行器、进程资源限制、取消、超时及租约语义。三种策略均保留 CPU、负载、节点槽位、任务／项目并发、兼容性与指标新鲜度校验，并继续优先补齐更空闲的健康节点。兼容策略依赖当前内存使用率，不预留全部新 JVM 的未来增长；关闭策略进一步移除内存准入保护，两者都可能增加 OOM 风险。没有 cgroup v2 时每例 2 GiB 是预算，不是内核硬限制。

平台内存阈值继续只接受 1–100%，100% 不等于关闭预留，200% 被入口校验拒绝；希望忽略内存限制应显式选择 `disabled`，避免负数系统保留等隐式行为。旧配置缺失策略字段时默认 `reserved`；旧 v1 客户端保存时省略该字段会保留管理员已保存的策略。无需数据库迁移、Agent 协议变化或节点升级即可选择新策略；平台配置集中保存在 `platform.json`，分布式模式沿用部署配置管理规则。

内存策略及 CPU／内存／负载阈值、指标有效期、项目并发和优先级老化间隔保存后无需重启：Web、隔离调度线程和 Full worker 在每次后续调度读取最新配置，一轮计划及其数据库原子预留使用同一份快照。文件未变化时复用校验结果，变化后重新校验，不按每个用例解析完整配置。并发诊断同样读取最新设置；已有执行和已获得的预留不会因收紧限制被强行终止，后续分配等待额度释放。单机 Full 的 Web 与 worker 共用配置文件；分布式部署仍需由部署方同步全部节点文件，不能通过单节点页面写入分裂集群配置。监听和基础设施等变更继续需要重启。配置回退旧平台可能丢失新选项，恢复默认保留保护。

默认的阈值与预留模式为受控执行保留到各自上限的增长空间，但外部进程突发占用、运维下调 cgroup 限额、用例自身突破 2 GiB 或内核异常仍可能导致 OOM；调度不能对这些边界作绝对承诺。
执行器保留内核观察到的终止信号；已知取消、执行超时、资源超限仍优先于数值退出码。未被这些原因解释的 143/137 或被信号终止记为 `PROCESS_INTERRUPTED`，附执行节点系统/服务日志排查提示；TestNG 部分 XML 仍附带保存，但不再覆盖进程中断原因。143 通常与 SIGTERM 对应，137 通常与 SIGKILL 对应，单独退出码不能证明 OOM；只有执行 cgroup 的 `oom_kill` 证据才归为内存异常，该证据也可能来自宿主机或祖先压力。普通断言失败和 Adapter 超时规则保留，不增加未知原因的自动重跑。

## 用例进程资源采样

执行节点列表的“用例进程”读取活动用例的进程级数据。TestNG 和 DDT 使用同一采样路径。进程启动后 5 秒首采，之后每隔 25 秒读取一次 Linux `/proc/<pid>/stat`。核对 PID 和内核启动时间后，用用户态及内核态累计 CPU ticks 除以进程已执行的墙钟时间，得到按时间加权的平均 CPU 百分比，单核为 100%。RSS 页数按本机页大小转换成字节，每个成功样本进入算术平均值。存储量与节点槽位数成正比，CPU 覆盖主进程的全部线程。

容器执行首次采样时通过本机运行时取得容器主进程 PID，并校验该进程挂载的是本次尝试的工作目录。定位后继续使用 `/proc` 采样。宿主机无法读取容器进程或校验工作目录时显示无法采样。统计范围仅含执行主进程，不含独立子进程或容器运行时客户端。

Runner Protocol v1 的可选 `caseProcesses` 随现有心跳发送，最多 64 条。早于首次采样的进程显示等待首采，读不到或 PID 已变化时显示无法采样。进程退出时在 Agent 移除。旧端点可忽略新字段，旧 Agent 的心跳依然有效。平台升级后需更新 Agent 才能采集指标。

Lite 保留最近一份进程内快照，Full 通过 Redis 在 Web 副本间共享 45 秒有效的快照。重启后由下一份心跳恢复，无额外数据库写入或迁移。快照保存发生在心跳响应之后。弹窗打开后才请求数据，按已上报的尝试 ID 有界查询主库，核对节点归属、尝试仍在运行、未开始结果上传，以及操作者对项目的 `runner.read` 和 `run.read` 权限。快照用于诊断观察，调度继续使用节点原有资源指标。
