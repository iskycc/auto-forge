# 普通 TestNG 用例执行 Wiki

用「订单服务」做一次回归。先创建项目版本、导入用例和准备执行节点，再用两条普通 TestNG 用例执行一批任务，查看日志、完成 AI 初析并下载 Excel。可以从第一章开始实操，也可以直接打开对应步骤。

## 培训课件

[下载 AutoForge 平台使用培训（PPTX）](./autoforge-platform-training.pptx)。24 页可编辑课件包含系统介绍、Lite／Full 运行原理、同一个订单服务回归实例、DDT 与 Jenkins 接入、日志与故障排查。演讲者备注配有操作路径和参考文档。

## 全流程示意图

按 01–09 跟随箭头操作。卡片底部可核对每一步是否完成，虚线表示从执行详情直接导出。 [打开全流程大图](./images/testng-workflow.svg)

![普通 TestNG 用例从建版本到导出结果的九步流程，包含每步的核对项、预检处理及可选 AI 初析分支](./images/testng-workflow.svg)

## 分步操作

| 顺序 | 操作                                                 | 完成时可以核对                                           |
| ---- | ---------------------------------------------------- | -------------------------------------------------------- |
| 01   | [创建版本与测试阶段](./01-create-version.md)         | 顶栏显示「订单服务 / 1.2.0 / 回归测试」                  |
| 02   | [导入 TestNG 用例 JAR](./02-import-testng-jar.md)    | 在用例目录找到通过和失败的两个示例类                     |
| 03   | [安装 Runner Agent](./03-install-runner.md)          | 「回归执行机 01」在线并上报心跳                          |
| 04   | [创建用例任务并配置 Runner](./04-create-task.md)     | 任务保存了两条用例、默认环境 IP 和指定执行机             |
| 05   | [上传 JDK 和用例依赖](./05-import-runtime-assets.md) | 版本设置显示已绑定的两个压缩包                           |
| 06   | [执行用例任务](./06-run-task.md)                     | 执行记录中出现带环境 IP 的新批次                         |
| 07   | [查看任务执行详情](./07-view-execution.md)           | 总结显示通过 1、失败 1，可以打开失败日志                 |
| 08   | [进行 AI 初步分析](./08-ai-analysis.md)              | 批次弹窗显示失败用例的初析结果和原因                     |
| 09   | [导出执行结果](./09-export-results.md)               | 标准结果表含两条用例，失败分析表含一条失败用例及 AI 初析 |

## 实例与准备

| 项目                   | 示例值                                                              |
| ---------------------- | ------------------------------------------------------------------- |
| 项目、版本、阶段       | 订单服务 · `1.2.0` · 回归测试                                       |
| 任务                   | 订单服务 · TestNG 回归                                              |
| 执行机                 | 回归执行机 01                                                       |
| 测试类                 | `JavaCasesFixture` 通过，`JavaCasesFailureFixture` 有意触发断言失败 |
| 默认环境 IP            | `10.20.30.40`，用于校验用例是否收到环境地址。                       |
| 任务并发、重试次数上限 | `1`、`0`                                                            |

截图来自 AutoForge `v1.25.6` 的 Lite 实例。Runner Agent 在隔离的 Linux 执行节点上实际运行 TestNG，AI 初析使用本地的 OpenAI 兼容演示端点。Full 部署使用相同的工作台入口，基础设施准备见 [部署说明](../fast-deploy/README.md)。

开始前准备可管理项目和执行节点的账号、平台能够通过 SSH 访问的 Linux 节点，以及与节点架构匹配的 JDK 压缩包。示例包由仓库的 `bash scripts/quality/build-java-cases.sh` 生成，输出到 `tests/fixtures/java-cases/dist/`。构建所需 Java 工具及依赖说明见 [TestNG 示例源码](../tests/fixtures/java-cases/README.md)。
