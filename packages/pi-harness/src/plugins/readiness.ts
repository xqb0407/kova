/** 插件就绪度读模型：配置/依赖/授权策略的组合（不新增持久事实）。 */
export type PluginReadiness = {
  config?: "missing" | "stale";
  auth: { policy: "on_install" | "on_use" };
  depsMissing?: boolean;
};

export function pluginReadinessOf(input: {
  authPolicy?: "on_install" | "on_use";
  configState?: { state: "configured" | "missing" | "stale" };
  depsMissing?: boolean;
}): PluginReadiness {
  const config =
    input.configState && input.configState.state !== "configured"
      ? input.configState.state
      : undefined;
  return {
    ...(config ? { config } : {}),
    auth: { policy: input.authPolicy ?? "on_use" },
    ...(input.depsMissing ? { depsMissing: true } : {}),
  };
}
