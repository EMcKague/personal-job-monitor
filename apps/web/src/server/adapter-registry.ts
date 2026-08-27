import type { SourceAdapter } from "@job-monitor/adapters";

export type AdapterRegistry = {
  get(adapterType: string): SourceAdapter | undefined;
};

export function createAdapterRegistry(adapters: readonly SourceAdapter[]): AdapterRegistry {
  const byType = new Map<string, SourceAdapter>();
  for (const adapter of adapters) {
    if (byType.has(adapter.adapterType)) {
      throw new Error(`duplicate adapter registration: ${adapter.adapterType}`);
    }
    byType.set(adapter.adapterType, adapter);
  }
  return {
    get(adapterType) {
      return byType.get(adapterType);
    },
  };
}
