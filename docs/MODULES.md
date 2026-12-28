# Writing a module

A module is a self-contained panel that shows up on the drag rail.
Adding one takes a single file and a single line in the registry — no changes to the grid, the dispatcher, or the mobile view.

## The contract

Every module exports a `ModuleDescriptor` (see [`modules/types.ts`](../modules/types.ts)):

```ts
export interface ModuleDescriptor {
  type: string;                 // unique, stable key — persisted in saved boards, never rename
  label: string;                // rail tooltip
  defaultTitle: string;         // title seeded onto a freshly dropped instance
  defaultConfig?: () => Record<string, unknown>;
  RailIcon: ComponentType;      // 24×24 glyph for the rail tile
  Component: ComponentType<ModuleProps>;
  mobileHidden?: boolean;       // opt out of the phone carousel
}
```

The panel receives `ModuleProps`:

```ts
interface ModuleProps {
  module: ModuleInstance;                                       // { id, type, title, config }
  onRemove: (id: string) => void;
  onUpdateConfig: (id: string, config: Record<string, unknown>) => void;
}
```

`module.config` is free-form JSON owned entirely by your module.
Read it, and persist changes by calling `onUpdateConfig(module.id, nextConfig)` — the grid saves it server-side for you.

## Minimal example

Create `modules/ClockModule.tsx`:

```tsx
"use client";

import { useEffect, useState } from "react";
import type { ModuleDescriptor, ModuleProps } from "./types";

function ClockModule({ module, onRemove }: ModuleProps) {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const id = setInterval(() => setNow(new Date()), 1000);
    return () => clearInterval(id);
  }, []);

  return (
    <div className="panel group h-full w-full cursor-move flex items-center justify-center">
      <span className="mono text-2xl">{now.toLocaleTimeString()}</span>
      <button
        onClick={(e) => { e.stopPropagation(); onRemove(module.id); }}
        onMouseDown={(e) => e.stopPropagation()}
        className="no-drag absolute top-1 right-1 opacity-0 group-hover:opacity-100 w-7 h-7"
        title="Remove module"
      >
        ×
      </button>
    </div>
  );
}

function ClockRailIcon() {
  return <span className="text-lg">🕒</span>;
}

export const clockModule: ModuleDescriptor = {
  type: "clock",
  label: "Clock",
  defaultTitle: "Clock",
  RailIcon: ClockRailIcon,
  Component: ClockModule,
};
```

Then register it in [`modules/registry.ts`](../modules/registry.ts):

```ts
import { clockModule } from "./ClockModule";

export const MODULES: ModuleDescriptor[] = [
  // ...existing modules
  clockModule,
];
```

That is the whole wiring.
The tile appears on the rail in registry order, drag-to-add works, and the instance persists.

## Conventions worth matching

- **Look.** Wrap the panel in `ModuleShell` from [`components/ModuleShell.tsx`](../components/ModuleShell.tsx): it brings the remove button, the hover actions and the `CardMenu` popover, and nothing else. Every module has a design of its own, drawn in `modules/skins/<name>.css`; don't reuse another module's.
- **Color.** The skin sets the `--ui-*` variables so the shared buttons and menus match it.
- **Dragging.** Mark anything clickable inside with `no-drag` and `stopPropagation` so a click doesn't start a grid drag.
- **Refresh.** For polling feeds use `useAutoRefresh(load, { intervalMs })` from `@/lib/useAutoRefresh` — it backs off on error and refreshes on focus/visibility/online.
- **Settings.** Shared user config (tokens, accounts, LLM URL) lives in `@/lib/settings` via `loadSettings()`. Add module-specific fields to the Settings modal only if they are genuinely cross-cutting.

## Server side (optional)

If your module needs a backend, add a route under `app/api/<your-module>/route.ts` and keep its data types and fetch logic in `lib/<your-module>.ts`, mirroring the built-in modules.
The panel then talks to it with a plain `fetch("/api/<your-module>/…")`.
Secrets stay in `.env.local` on the host and are read only in the route, never shipped to the client.

## PC Monitor agent

The PC Monitor module shows whether a machine is on from its IP alone.
Specs and power need a small agent running on that machine (Linux, Python 3, systemd):

```bash
sudo ./agent/install.sh --bind <address superfeed can reach>
```

It serves read-only JSON without authentication, so bind it to a private address such as a Tailscale IP.
On machines without power sensors, such as a Raspberry Pi, add `--estimate IDLE:MAX` with its known wattages to estimate power from CPU load.
A machine without a copy of this repository can get the agent from superfeed itself:

```bash
mkdir -p /tmp/pcmon && cd /tmp/pcmon
curl -fsSO "http://<superfeed address>:3000/agent/{install.sh,pcmon_agent.py,pcmon_cves.py}"
sudo bash install.sh --bind "$(tailscale ip -4)"
```

Re-running the installer upgrades the agent and keeps the energy history.
Energy covers CPU and GPU only, and counts from the moment the agent is installed.
On Ubuntu, Debian and Raspberry Pi OS the agent also compares the running kernel and the installed packages with the distribution's security feed, twice a day and after any package change or reboot.
The comparison runs on the machine itself, so its package list is never uploaded.
CVEs in CISA's Known Exploited Vulnerabilities catalog are marked as used in real attacks, and each one carries its [EPSS](https://www.first.org/epss/) score, the estimated chance of an attack in the next 30 days.
A row turns red when it has urgent CVEs.
A CVE is urgent when it has a fix and it is in CISA's catalog, has an EPSS of 10% or more, or is critical or has an EPSS of 5% or more in something that others can reach.
Others can reach a program that listens on the network or is published through a tunnel, together with the libraries it has loaded.
The installer also downloads a pinned, checksummed [Trivy](https://github.com/aquasecurity/trivy) and the agent scans the images of running containers with it, including the pip, npm and Go packages inside them.
It also uses Trivy on the programs that are running outside containers: Python environments, Node projects and Go programs.
Trivy keeps its database under `/var/lib/pcmon/feeds/trivy` and needs about 2 GB of disk; it is refreshed daily, or weekly on an SD card.
A program from another apt repository that is already at its newest version counts as waiting instead of to fix: its publisher still has to release a version with the fixed libraries.
Snaps always count as to fix, because they can lag behind the publisher's own releases.
The card says waiting only when nothing in that row can be fixed today.
Programs from other apt repositories, such as Chrome or VS Code, have no CVE feed: they are listed only when apt has a newer version.
Programs that aren't running, and snaps other than Go programs, aren't checked.
Debian rarely publishes a severity, and Raspberry Pi kernels are matched by their upstream version, so their counts are approximate.
Prices come from the monthly schedule ENRE publishes for Edenor and Edesur.
