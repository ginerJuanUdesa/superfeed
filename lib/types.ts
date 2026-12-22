/** A module's key in the registry (see modules/registry.ts). */
export type ModuleType = string;

export type HFKind = "model" | "dataset" | "space" | "paper";

export const HF_KINDS: { key: HFKind; label: string }[] = [
  { key: "model", label: "Models" },
  { key: "dataset", label: "Datasets" },
  { key: "space", label: "Spaces" },
  { key: "paper", label: "Papers" },
];

/** Kinds an HF module shows, read from its config. The sync only asks Hugging
 *  Face for kinds some module on the board uses. */
export function hfModuleKinds(config: Record<string, unknown>): { releaseKinds: HFKind[]; updateKinds: HFKind[] } {
  const legacy = (config.kinds as HFKind[] | undefined) ?? [];
  return {
    releaseKinds: (config.releaseKinds as HFKind[] | undefined) ?? legacy,
    updateKinds: (config.updateKinds as HFKind[] | undefined) ?? legacy,
  };
}

/** A live module on the dashboard. `config` is module-defined free-form JSON. */
export interface ModuleInstance {
  id: string;
  type: ModuleType;
  title: string;
  config: Record<string, unknown>;
}

export interface GridPos {
  i: string;
  x: number;
  y: number;
  w: number;
  h: number;
  minW?: number;
  minH?: number;
}
