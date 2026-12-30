# 备份、恢复与升级

## 共同安全边界

备份包含账号摘要、LDAP bind 密文、Runner 安装连接档案、平台主密钥和 Runner/API 身份，必须视为最高敏感
离线介质：使用组织批准的全盘/归档加密，限制读取者，记录介质流转并单独保管解密材料。脚本只
生成校验和，不声称提供加密。恢复后轮换平台可访问的数据库/MinIO/LDAP 凭据、所有 Runner 与
API 令牌，并按密文 ADR 评估主密钥轮换。

## Lite

停止 AutoForge 后执行：

```bash
operations/lite-backup.sh --data-dir /srv/autoforge-data \
  --output /secure/autoforge-lite-2026-08-11.tar.gz --platform-stopped
operations/lite-restore.sh --input /secure/autoforge-lite-2026-08-11.tar.gz \
  --data-dir /srv/autoforge-restored --platform-stopped
```

备份把 SQLite（含 WAL/SHM）、对象目录、平台配置和密钥作为同一个停止状态集合。恢复拒绝非空
目标，不会静默覆盖现有数据。启动前运行迁移，然后验证 readiness、登录、对象摘要和最近执行。

### Lite 数据库锁与启动排查

`Running next.config took …` 表示 Next.js 已加载配置。已应用的迁移及已有的默认角色和保留期配置可直接检查，缺失或变更的配置仍需写入。遇到 SQLite 锁竞争，Lite 保持 Web 探针在线并自动退避恢复。读模型和 AI 工作线程在服务初始化后启动。

用 `docker compose ps` 查看容器状态，用 `docker compose logs --tail=100 autoforge` 查看启动日志。`/api/v1/health/live` 反映 Web 是否响应，`/api/v1/health/ready` 反映平台是否能提供业务服务。若启动日志出现 `Lite startup is waiting for SQLite` 并带有 `SQLITE_BUSY`，首页会返回可重试的 503，就绪接口返回 `PLATFORM_BUSY`。锁释放后服务会自行恢复，可刷新页面继续操作。

SQLite 允许并行读取时，首页和执行记录仍可读取已有批次。暂时无法登记新统计时，会显示最近的统计快照或待更新状态。

使用命名卷时，可运行 `docker ps --filter volume=<数据卷名>` 核对运行中的实例。使用宿主机目录时，在 Compose 中核对挂载源。升级时让旧实例及维护任务先正常退出，再由单个 Lite 实例接管该卷。保留原数据卷和 SQLite 的 WAL／SHM 文件。站内说明位于 `/docs/platform-settings#lite-startup`。

## Full 单机 Compose

停止 `autoforge` 与 `worker`，保持 PostgreSQL/MinIO 可用：

```bash
operations/full-backup.sh --compose-file full/docker-compose.yml \
  --output /secure/autoforge-full-2026-08-11.tar.gz --platform-stopped
operations/full-restore.sh --compose-file full/docker-compose.yml \
  --input /secure/autoforge-full-2026-08-11.tar.gz --platform-stopped --replace-existing
```

Full 集合包含 PostgreSQL custom dump、MinIO 全量对象以及平台配置和本地日志数据卷。NATS 的调度投递与 Redis
缓存/限速状态可由 PostgreSQL outbox/权威表重建，不作为业务备份。恢复会清空目标 PostgreSQL
public schema、平台数据卷和 MinIO bucket，因此必须显式传 `--replace-existing`，且只能针对核对
过的 Compose 文件执行。

## Full 多机器部署

启用独立 PostgreSQL 日志库时，还须在同一停止窗口备份所有已登记日志库，包括迁移历史和
`log_storage_identity`；记录库 ID 与备份的对应关系。主库中的批次绑定不能代替正文，
平台主密钥用于恢复加密连接串。现有 Full 单机备份脚本不自动收集这些额外数据库。

上述 `full-backup.sh` / `full-restore.sh` 只适用于单机 Full Compose，不能自动收集分布在各机器上的日志。
分布式备份前暂停入口写入并停止全部 Web、worker；在同一停止窗口保存共享 PostgreSQL、MinIO，
以及每个节点的 `config/platform.json` 和完整日志卷（含 SQLite WAL/SHM）。同时保存节点 ID 与机器、
数据卷之间的对应关系。PostgreSQL 中的日志归属和水位不能还原日志正文，Redis 缓存也不能代替日志备份。

恢复时先还原共享基础设施，再将各日志卷和原节点 ID 配对还原，使用同一构建的镜像启动节点。
核对平台节点页面的地址、跨节点日志读取与 Runner 重连后再恢复入口流量。缺少任一节点的日志卷时，
应保留该节点归属记录并明确标记恢复不完整，不能通过修改节点 ID 或清空归属表伪装成空日志。
当前版本不提供分布式自动备份、节点日志迁移或日志多副本。

## 升级、失败与回滚

Full 从 v1.25.20 或更早版本升级时，v1.25.21 的质量洞察索引可能长时间占用 PostgreSQL 迁移锁，表现为 Compose 中 Web 的健康状态持续为 starting。修复版本保留原迁移校验摘要，将大型统计索引交给质量洞察 Worker 按需在线准备，Web 和 Worker 启动只等待必要的 schema 变更。已提交的 v1.25.21 迁移继续有效；未提交的旧迁移在旧进程停止后可由修复版本重新执行。

如果仍处于启动等待状态，可由数据库管理员执行以下只读查询，核对主库的等待事件和持锁会话。

```sql
SELECT pid, application_name, state, wait_event_type, wait_event,
       pg_blocking_pids(pid) AS blocking_pids,
       now() - query_start AS elapsed
FROM pg_stat_activity
WHERE datname = current_database() AND state <> 'idle';
```

平台日志中的 `PostgreSQL schema migration is waiting for a database lock` 表示必要 schema 变更正在有限退避重试。在线索引会话的 `application_name` 为 `autoforge-quality-index`，运行进度可通过 `pg_stat_progress_create_index` 核对。保持数据库、配置卷和迁移历史完整，先停止旧 Web／Worker 再启动同步升级后的镜像。

1. 下载同一 Release 的 manifest、SHA256SUMS、目标镜像、metadata 包与部署包并离线验证；
   metadata 包内包含对应 SBOM 和法律声明。
2. 完成停止状态备份，运行 `operations/upgrade-preflight.sh` 检查摘要、配置 schema 与空间。
3. 导入新镜像，保持旧镜像和备份可用；运行 `operations/migrate.sh --compose-file …`。
4. 启动 Web，再启动 worker/Agent，检查 liveness/readiness、迁移记录、队列和对象健康。
5. 迁移失败时不要修改 SQL 或使用 schema push；保存错误诊断，恢复完整备份并启动旧镜像。

数据库迁移一经提交不支持原地降级。回滚必须同时恢复数据库、对象/平台数据和旧镜像，不能只
切换镜像 tag。建议每个候选版本在隔离环境使用真实规模脱敏夹具完成一次恢复演练。
