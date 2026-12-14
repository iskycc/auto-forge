# 05 上传 JDK 和用例依赖

在 `1.2.0` 版本绑定两个运行包。**JDK** 提供 Runner 执行 Java 所需的工具链，**用例依赖包** 提供测试类、TestNG、业务依赖以及用例所需的其他运行 JAR。选择与目标 Runner 系统、CPU 架构和测试类字节码版本匹配的 JDK。

1. 确认顶栏选中 `订单服务 / 1.2.0`。在「版本」下拉框点击「执行资源配置」，进入「项目设置 → JDK 与依赖 JAR 压缩包」。
2. 展开「上传本地压缩包」，选资源类型「JDK 压缩包」、压缩格式 `tar.gz`，选择 `temurin-21-linux-amd64.tar.gz`，点击「上传并启用」。本例的归档内包含完整的 Temurin 21 JDK 目录。

![在 1.2.0 版本选择 JDK 归档并准备上传](./images/05-upload-jdk.png)

3. 在同一表单将资源类型选为「依赖 JAR 压缩包」，格式选 `zip`，选择 `java-cases-dependencies.zip`，点击「上传并启用」。本例的 ZIP 同时包含 `java-cases-tests.jar`、TestNG 与配套依赖。
4. 检查页面显示两个文件名、JDK 上传时间和依赖更新时间，确认它们绑定到操作中的版本。在资源管理中上传并启用新版依赖后，后续批次会使用新绑定，已创建批次按其执行快照读取资源。

![项目设置显示已绑定的 JDK 和用例依赖包](./images/05-runtime-assets.png)

预检提示缺少依赖时，查看当前版本的资源卡片是否显示已绑定的文件。遇到类找不到时，检查 ZIP 是否包含实际测试类和依赖。平台也支持内网链接和 Jenkins 更新依赖。 [运行资源说明](../docs/operations/runtime-assets.md) · [Jenkins 依赖上传接入](../docs/architecture/jenkins-dependency-upload.md)

[目录](./README.md) · [上一章 配置任务](./04-create-task.md) · [下一章 执行任务](./06-run-task.md)
