import {
  CONNECTOR_CATALOG,
  type ConnectorCatalogEntry,
} from "@/lib/connectors/catalog";
import type { PiPluginAppBinding } from "@/lib/pi/pi-bridge";

export type PluginAppMatch = "id" | "provider" | "name" | "none";

export type ResolvedPluginAppBinding = {
  binding: PiPluginAppBinding;
  connector?: ConnectorCatalogEntry;
  match: PluginAppMatch;
};

function lower(v: string | undefined): string {
  return (v ?? "").trim().toLowerCase();
}

/** 按 id → provider → name（大小写不敏感）匹配 Connector 目录；找不到 ≡ none */
export function resolvePluginAppBindings(
  bindings: readonly PiPluginAppBinding[],
  catalog: readonly ConnectorCatalogEntry[] = CONNECTOR_CATALOG,
): ResolvedPluginAppBinding[] {
  return bindings.map((binding) => {
    const id = lower(binding.id);
    if (id) {
      const byId = catalog.find(
        (c) => lower(c.id) === id || lower(c.serverName) === id,
      );
      if (byId) return { binding, connector: byId, match: "id" };
    }
    const provider = lower(binding.provider);
    if (provider) {
      const byProvider = catalog.find(
        (c) =>
          lower(c.id) === provider ||
          lower(c.serverName) === provider ||
          lower(c.title) === provider,
      );
      if (byProvider) return { binding, connector: byProvider, match: "provider" };
    }
    const name = lower(binding.name);
    if (name) {
      const byName = catalog.find(
        (c) =>
          lower(c.id) === name ||
          lower(c.serverName) === name ||
          lower(c.title) === name,
      );
      if (byName) return { binding, connector: byName, match: "name" };
    }
    return { binding, match: "none" };
  });
}
