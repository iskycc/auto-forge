export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  // 启动期注册执行机协议快路径桥接器并预热平台服务：组合根快路径直接读取
  // globalThis 记忆化的桥接器与服务实例，未就绪时首批请求回退 Next.js 路由。
  // 自托管 Lite 由控制面入口协调 SQLite 恢复和工作线程启动。
  const { registerRunnerFastPathBridge } = await import("./lib/runner-fast-path-bridge");
  registerRunnerFastPathBridge();
  const [{ getPlatformServices }, { logServerError }, { supervisePlatformStartup }] =
    await Promise.all([
      import("./lib/services"),
      import("./lib/api-error-mapping"),
      import("./lib/work-runtime"),
    ]);
  if (supervisePlatformStartup(getPlatformServices)) return;
  void getPlatformServices().catch((error: unknown) => {
    logServerError(error, "platform-startup", "Platform services initialization failed");
  });
}
