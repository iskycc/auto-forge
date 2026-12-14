# 03 安装 Runner Agent

Runner Agent 安装在 Linux 执行节点上。准备工作包括开通平台到执行节点的 SSH/SFTP、准备具备必要 sudo 权限的 SSH 账号，并确保执行节点能访问「平台设置」中配置的「内部访问地址（Runner）」。平台发布包已包含适用架构的 Agent 和 CoTest Adapter。

1. 用有执行节点管理权限的账号打开「执行节点」，点击「打开自动安装」。填写主机 IP 或 DNS 名、SSH 端口、用户名及密码。截图中的 `wiki-runner` 是隔离演示环境内的主机名。
2. 点击「探测并核验主机」。确认页面识别出的系统、架构和提权方式，通过主机管理员提供的记录等可信渠道核对 SSH 主机指纹，然后勾选指纹确认项。

![通过 SSH 探测 Ubuntu 执行节点并核对指纹](./images/03-host-verification.png)

3. 填写执行机名称 `回归执行机 01`、标签 `linux, regression`、最大并发 `2`。本例使用默认的专用服务账号和工作目录，终端功能保持关闭。点击「安装内置 Agent」。
4. 安装提示「服务已启动」后关闭弹窗，在执行节点列表等待该节点变为「在线」。然后核对节点名称、版本、槽位和最近心跳。

![回归执行机 01 注册成功并在执行节点页显示在线](./images/03-runner-online.png)

探测失败时核对 SSH 主机、端口、账号和 SFTP 子系统。安装已完成但节点没有上线时，在执行节点检查 `systemctl status autoforge-agent`、`journalctl -u autoforge-agent`，并验证节点能访问平台的 Runner 地址。支持的 Linux 发行版、证书和更多运维操作见 [Runner 安装文档](../docs/operations/runner-agent-install.md)。

[目录](./README.md) · [上一章 导入用例 JAR](./02-import-testng-jar.md) · [下一章 创建并配置任务](./04-create-task.md)
