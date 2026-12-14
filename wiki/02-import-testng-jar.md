# 02 导入 TestNG 用例 JAR

将 TestNG 测试类登记到上一章创建的阶段。本例使用 `java-cases-tests.jar`，其中的 `JavaCasesFixture` 和 `JavaCasesFailureFixture` 会在建任务时选用。

1. 核对顶栏的项目、版本和阶段。在「用例管理 → TestNG 用例」打开「导入 JAR」入口。
2. 选择 `java-cases-tests.jar`，点击「扫描测试类」。本例扫描出 7 个 TestNG 测试类和 7 个测试方法。预览中核对类路径和方法，展开类可查看具体方法。核对后点击「确认导入」。

![扫描 JAR 后显示识别到的 TestNG 类和导入入口](./images/02-jar-preview.png)

3. 返回「用例管理 → TestNG 用例」，在「页内搜索用例」输入 `JavaCases`。确认目录中能找到 `JavaCasesFixture` 和 `JavaCasesFailureFixture`。

![已导入的 TestNG 类出现在当前版本和阶段的用例目录](./images/02-imported-cases.png)

用例 JAR 用于扫描和登记类与方法。实际执行时，CoTest Adapter 从版本绑定的依赖压缩包取得运行类路径。第 05 章会上传包含测试类及其依赖的完整 ZIP。

导入后找不到类时，先确认版本与阶段，再查看导入预览的警告和类路径。由工厂或动态逻辑产生的测试项以扫描提示为准。导入需要该项目的用例管理权限。

[目录](./README.md) · [上一章 创建版本](./01-create-version.md) · [下一章 安装 Runner](./03-install-runner.md)
