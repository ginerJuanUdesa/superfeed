"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { loadSettings } from "@/lib/settings";
import type { ModuleDescriptor, ModuleProps } from "./types";
import type { RedmineIssue, RedmineProject, RedmineUser } from "@/lib/redmine";
import { useIsDark } from "@/lib/useIsDark";
import { useAutoRefresh } from "@/lib/useAutoRefresh";
import {
  C,
  CardMenu,
  Empty,
  FeedCurve,
  MenuCheck,
  ModuleCard,
  Notice,
  SectionTitle,
} from "@/components/ModuleCard";

const REFRESH_MS = 5 * 60 * 1000;
const SUMMARY_CACHE_PREFIX = "redmine-summary:";

/* Each IssueCard used to fire its own summarize the moment it mounted, so a
 * feed of 30 tickets hit the local LLM with 30 concurrent requests. That
 * backend processes ~one at a time, so they all just queued past the 120s
 * timeout and every card showed "timeout". This is a tiny global gate (shared
 * across every card and every Redmine module on the page) that lets only a few
 * summaries run at once; the rest wait their turn instead of piling on. */
const SUMMARY_MAX_CONCURRENT = 2;
let summaryActive = 0;
const summaryQueue: (() => void)[] = [];
function acquireSummarySlot(): Promise<() => void> {
  return new Promise((resolve) => {
    const start = () => {
      summaryActive++;
      resolve(() => {
        summaryActive--;
        summaryQueue.shift()?.();
      });
    };
    if (summaryActive < SUMMARY_MAX_CONCURRENT) start();
    else summaryQueue.push(start);
  });
}

/* Severity dot by Redmine priority id. All five levels get a color (a bare
 * card would read as "no priority set" instead of Normal). Inmediata is
 * called out with a larger dot and a soft halo since it's the "drop what
 * you're doing" tier and needs to survive a scroll. */
const SEVERITY_COLORS: Record<number, { light: string; dark: string }> = {
  5: { light: "#e70a0a", dark: "#ff3838" }, // Inmediata (saturated red)
  4: { light: "#d63030", dark: "#ff6b6b" }, // Urgente (red)
  3: { light: "#f76707", dark: "#ff922b" }, // Alta (naranja)
  2: { light: "#4dabf7", dark: "#74c0fc" }, // Normal (celeste)
  1: { light: "#adb5bd", dark: "#868e96" }, // Baja (gris)
};
function severityColor(id: number | null, dark: boolean): string | null {
  if (id == null) return null;
  const entry = SEVERITY_COLORS[id];
  return entry ? (dark ? entry.dark : entry.light) : null;
}

/* How a ticket was closed. Redmine only hands us the localized status name, so
 * classify off it: anything mentioning "rechaz" is a rejection (red), anything
 * "resuel"/"resolv" is resolved (green), and every other closed state falls
 * back to a neutral grey badge carrying the raw status name. */
function closedOutcome(status: string): { label: string; color: string } | null {
  const s = status.trim();
  if (!s) return null;
  const low = s.toLowerCase();
  if (low.includes("rechaz")) return { label: s, color: C.danger };
  if (low.includes("resuel") || low.includes("resolv"))
    return { label: s, color: "#1f883d" };
  return { label: s, color: C.muted };
}

/* "Para planificar" — an open ticket that isn't actionable yet (still needs
 * scoping/planning before anyone works it). Match on the stem so any wording
 * variant ("Para planificar", "A planificar") is caught. These sink to the
 * bottom of the open queue and carry a muted badge. */
function isToPlan(status: string): boolean {
  return status.toLowerCase().includes("planific");
}

/* Cache keys used to be `redmine-summary:<id>:<updatedAt>`; they're now just
 * `redmine-summary:<id>`. Without this, the key-format change would orphan
 * every previously-cached summary and re-run the slow LLM on the whole feed.
 * On a miss under the new key, adopt any surviving legacy entry for this id
 * (the freshest one) into the new key and drop the stale ones. */
function migrateLegacySummary(id: number, newKey: string): string | null {
  const legacyPrefix = `${SUMMARY_CACHE_PREFIX}${id}:`;
  let best: { key: string; value: string; updatedAt: string } | null = null;
  const stale: string[] = [];
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (!k || !k.startsWith(legacyPrefix)) continue;
      const value = localStorage.getItem(k);
      if (!value) continue;
      let updatedAt = "";
      try {
        updatedAt = (JSON.parse(value) as IssueSummary).updatedAt ?? "";
      } catch {
        // keep updatedAt empty; still a candidate, just lowest priority
      }
      if (!best || updatedAt > best.updatedAt) {
        if (best) stale.push(best.key);
        best = { key: k, value, updatedAt };
      } else {
        stale.push(k);
      }
    }
    if (!best) return null;
    localStorage.setItem(newKey, best.value);
    stale.push(best.key);
    for (const k of stale) localStorage.removeItem(k);
    return best.value;
  } catch {
    return best?.value ?? null;
  }
}

function relativeTime(iso: string): string {
  const then = Date.parse(iso);
  if (!then) return "";
  const diff = Date.now() - then;
  const mins = Math.round(diff / 60000);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.round(hours / 24);
  if (days < 30) return `${days}d ago`;
  const months = Math.round(days / 30);
  return `${months}mo ago`;
}

interface IssueSummary {
  headline: string;
  statusNote: string;
  bullets: string[];
  updatedAt: string;
  journalCount: number;
}

export default function RedmineModule({ module, onRemove, onUpdateConfig }: ModuleProps) {
  const selectedProjectIds = useMemo(
    () => (module.config.projectIds as number[] | undefined) ?? [],
    [module.config.projectIds]
  );
  const selectedUserIds = useMemo(
    () => (module.config.userIds as number[] | undefined) ?? [],
    [module.config.userIds]
  );
  const selectedKey = useMemo(
    () =>
      JSON.stringify({
        p: [...selectedProjectIds].sort(),
        u: [...selectedUserIds].sort(),
      }),
    [selectedProjectIds, selectedUserIds]
  );

  const [items, setItems] = useState<RedmineIssue[] | null>(null);
  const [projects, setProjects] = useState<RedmineProject[] | null>(null);
  const [users, setUsers] = useState<RedmineUser[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadedAt, setLoadedAt] = useState(() => Date.now());
  const abortRef = useRef<AbortController | null>(null);

  const loadProjects = useCallback(async () => {
    try {
      const res = await fetch("/api/redmine/projects");
      if (!res.ok) return;
      const data = (await res.json()) as { projects: RedmineProject[] };
      setProjects(data.projects);
    } catch {
      // best-effort
    }
  }, []);

  const loadUsers = useCallback(async () => {
    try {
      const res = await fetch("/api/redmine/members");
      if (!res.ok) return;
      const data = (await res.json()) as { users: RedmineUser[] };
      setUsers(data.users);
    } catch {
      // best-effort
    }
  }, []);

  const load = useCallback(async () => {
    if (!selectedProjectIds.length && !selectedUserIds.length) {
      setItems([]);
      setError(null);
      return;
    }
    abortRef.current?.abort();
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    setLoading(true);
    setError(null);
    try {
      const settings = loadSettings();
      const res = await fetch("/api/redmine/feed", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          projectIds: selectedProjectIds,
          assigneeIds: selectedUserIds.length ? selectedUserIds : undefined,
          since: settings.startDate || undefined,
        }),
        signal: ctrl.signal,
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
        throw new Error(body.error ?? `HTTP ${res.status}`);
      }
      const data = (await res.json()) as { items: RedmineIssue[] };
      setItems(data.items);
      setLoadedAt(Date.now());
    } catch (err) {
      if ((err as Error).name === "AbortError") return;
      setError((err as Error).message);
      setItems([]);
      return false;
    } finally {
      setLoading(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedKey]);

  useEffect(() => {
    void loadProjects();
  }, [loadProjects]);

  useEffect(() => {
    void loadUsers();
  }, [loadUsers]);

  useAutoRefresh(load, { intervalMs: REFRESH_MS });
  useEffect(() => () => abortRef.current?.abort(), []);

  // Open tickets lead, sorted by severity then recency (the working queue).
  // "Para planificar" tickets are open but not yet actionable, so they sink
  // below the rest of the open queue regardless of priority. Closed ones drop
  // below a "Cerrados" divider, most-recently-closed first — priority is
  // meaningless once a ticket is done.
  const openItems = useMemo(() => {
    if (!items) return null;
    return items
      .filter((it) => !it.statusIsClosed)
      .sort(
        (a, b) =>
          Number(isToPlan(a.status)) - Number(isToPlan(b.status)) ||
          (b.priorityId ?? 0) - (a.priorityId ?? 0) ||
          Date.parse(b.updatedAt) - Date.parse(a.updatedAt)
      );
  }, [items]);
  const closedItems = useMemo(() => {
    if (!items) return null;
    return items
      .filter((it) => it.statusIsClosed)
      .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
  }, [items]);

  const noneSelected =
    selectedProjectIds.length === 0 && selectedUserIds.length === 0;

  const urgent = openItems?.filter((it) => (it.priorityId ?? 0) >= 4).length ?? 0;
  const toPlanCount = openItems?.filter((it) => isToPlan(it.status)).length ?? 0;
  const breakdown = [
    urgent && `${urgent} urgent`,
    toPlanCount && `${toPlanCount} to plan`,
    closedItems?.length && `${closedItems.length} closed`,
  ].filter(Boolean);

  return (
    <ModuleCard
      tone="redmine"
      title="Redmine"
      subtitle={breakdown.join(", ") || "Tickets"}
      stat={openItems?.length ?? null}
      unit={openItems?.length === 1 ? "open ticket" : "open tickets"}
      loading={loading}
      divider={<FeedCurve dates={items?.map((it) => it.updatedAt) ?? []} noun="Tickets updated" now={loadedAt} />}
      onRemove={() => onRemove(module.id)}
      actions={
        <CardMenu title="Filter" width={250}>
          {() => (
            <>
              <FilterList
                title="Projects"
                items={projects?.map((p) => ({ id: p.id, name: p.name, tag: p.identifier })) ?? null}
                selected={selectedProjectIds}
                onChange={(next) => onUpdateConfig(module.id, { ...module.config, projectIds: next })}
                onRetry={loadProjects}
                emptyHint="No projects."
              />
              <hr />
              <FilterList
                title="Users"
                items={users?.map((u) => ({ id: u.id, name: u.name })) ?? null}
                selected={selectedUserIds}
                onChange={(next) => onUpdateConfig(module.id, { ...module.config, userIds: next })}
                emptyHint="No members visible to this API key."
                subtitle={selectedUserIds.length > 0 ? "Only open tickets assigned to them" : undefined}
              />
            </>
          )}
        </CardMenu>
      }
    >
      {error && <Notice danger>{error}</Notice>}
      {items && items.length === 0 && !error && (
        <Empty>
          {noneSelected
            ? "Nothing selected. Open the menu and pick projects or users."
            : "No issues in the current window."}
        </Empty>
      )}
      {openItems && openItems.length > 0 && (
        <ul className="mod-list mod-list-tiles">
          {openItems.map((it) => (
            <IssueCard key={`${it.projectId}-${it.id}`} item={it} />
          ))}
        </ul>
      )}
      {closedItems && closedItems.length > 0 && (
        <>
          <SectionTitle count={closedItems.length}>Cerrados</SectionTitle>
          <ul className="mod-list">
            {closedItems.map((it) => (
              <IssueCard key={`${it.projectId}-${it.id}`} item={it} />
            ))}
          </ul>
        </>
      )}
    </ModuleCard>
  );
}

function IssueCard({ item }: { item: RedmineIssue }) {
  const dark = useIsDark();
  const sevColor = severityColor(item.priorityId, dark);
  // Closed tickets carry an outcome badge (rejected vs resolved vs other).
  const outcome = item.statusIsClosed ? closedOutcome(item.status) : null;
  // Open-but-not-actionable tickets ("Para planificar") carry a muted badge.
  const toPlan = !item.statusIsClosed && isToPlan(item.status);
  // Stable per-ticket key (no updatedAt). The cached body carries the
  // updatedAt it was made for, so we can tell a stale open ticket from a
  // closed one without letting every updated_on bump churn a fresh key.
  const cacheKey = `${SUMMARY_CACHE_PREFIX}${item.id}`;
  const [summary, setSummary] = useState<IssueSummary | null>(null);
  const [sumErr, setSumErr] = useState<string | null>(null);
  const [sumLoading, setSumLoading] = useState(false);
  const fetchedRef = useRef(false);

  const fetchSummary = useCallback(async () => {
    if (fetchedRef.current) return;
    fetchedRef.current = true;
    const settings = loadSettings();
    if (!settings.localLlmUrl) {
      setSumErr("no LLM configured");
      return;
    }
    setSumLoading(true);
    setSumErr(null);
    // Wait for a slot before touching the network so 30 cards don't stampede
    // the single-threaded local LLM (which just makes them all time out).
    const release = await acquireSummarySlot();
    try {
      const res = await fetch("/api/redmine/summarize", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          issueId: item.id,
          llmUrl: settings.localLlmUrl,
          llmModel: settings.localLlmModel || undefined,
          llmKey: settings.localLlmApiKey || undefined,
        }),
      });
      const body = (await res.json()) as
        | (IssueSummary & { error?: never })
        | { error: string };
      if (!res.ok || "error" in body) {
        throw new Error(("error" in body && body.error) || `HTTP ${res.status}`);
      }
      setSummary(body);
      try {
        localStorage.setItem(cacheKey, JSON.stringify(body));
      } catch {
        // localStorage may be full — non-fatal
      }
    } catch (err) {
      setSumErr((err as Error).message);
      fetchedRef.current = false; // allow retry
    } finally {
      release();
      setSumLoading(false);
    }
  }, [cacheKey, item.id]);

  // Load cache and only fetch on a real miss. Two separate effects (one to
  // read cache, one to fetch on null-summary) used to race on the first
  // render: the fetch effect saw summary=null before the cache-read effect
  // had a chance to set it, and every reload re-called the LLM.
  useEffect(() => {
    try {
      const raw = localStorage.getItem(cacheKey) ?? migrateLegacySummary(item.id, cacheKey);
      if (raw) {
        const cached = JSON.parse(raw) as IssueSummary;
        setSummary(cached);
        // One summary per ticket, kept as-is. A cached summary is final: we
        // don't re-run the slow local LLM just because the ticket got new
        // activity (a new note / updated_on bump). Only a real cache miss
        // triggers a fetch.
        return;
      }
    } catch {
      // ignore
    }
    void fetchSummary();
  }, [cacheKey, fetchSummary, item.id]);

  const summaryText = summary?.headline ?? "";
  const badge = outcome ?? (toPlan ? { label: item.status, color: C.muted } : null);

  return (
    <li>
      <a
        href={item.url}
        target="_blank"
        rel="noreferrer noopener"
        className={item.statusIsClosed ? "no-drag mod-row" : "no-drag mod-row mod-tile"}
        draggable={false}
        onMouseDown={(e) => e.stopPropagation()}
        title={item.priority ? `Priority: ${item.priority}` : undefined}
      >
        <div className="mod-line">
          {sevColor && (
            <i
              className="mod-dot"
              style={{
                background: sevColor,
                boxShadow: item.priorityId === 5 ? `0 0 0 3px ${sevColor}33` : undefined,
              }}
            />
          )}
          <span className="tabular-nums shrink-0">#{item.id}</span>
          <span className="truncate flex-1">{item.author}</span>
          {badge && (
            <b className="truncate shrink-0 max-w-[45%]" style={{ color: badge.color }} title={item.status}>
              {badge.label}
            </b>
          )}
          <time>{relativeTime(item.updatedAt)}</time>
        </div>
        <div
          className="mod-strong line-clamp-2"
          style={item.statusIsClosed ? { color: C.muted, textDecoration: "line-through" } : undefined}
        >
          {item.subject}
        </div>
        {summaryText ? (
          <div className="mod-text">{summaryText}</div>
        ) : sumErr ? (
          <div className="mod-text">
            <span style={{ color: C.danger }}>{sumErr}</span>{" "}
            <button
              type="button"
              className="no-drag underline cursor-pointer"
              style={{ color: C.accent }}
              onClick={(e) => {
                e.preventDefault();
                e.stopPropagation();
                fetchedRef.current = false;
                void fetchSummary();
              }}
              onMouseDown={(e) => e.stopPropagation()}
            >
              retry
            </button>
          </div>
        ) : sumLoading ? (
          <div className="mod-text italic">summarizing</div>
        ) : null}
      </a>
    </li>
  );
}

function FilterList({
  title,
  subtitle,
  items,
  selected,
  onChange,
  onRetry,
  emptyHint,
}: {
  title: string;
  subtitle?: string;
  items: { id: number; name: string; tag?: string }[] | null;
  selected: number[];
  onChange: (ids: number[]) => void;
  onRetry?: () => void;
  emptyHint: string;
}) {
  const [filter, setFilter] = useState("");
  const visible = useMemo(() => {
    if (!items) return null;
    const q = filter.trim().toLowerCase();
    if (!q) return items;
    return items.filter((it) => it.name.toLowerCase().includes(q) || (it.tag ?? "").toLowerCase().includes(q));
  }, [items, filter]);

  return (
    <>
      <h4>
        {title}
        <span>{selected.length} selected</span>
      </h4>
      {subtitle && <p>{subtitle}</p>}
      <input
        className="mod-filter"
        value={filter}
        onChange={(e) => setFilter(e.target.value)}
        placeholder="Filter"
        aria-label={`Filter ${title.toLowerCase()}`}
        autoComplete="off"
        spellCheck={false}
      />
      <div className="mod-options">
        {visible === null && <p>Loading</p>}
        {visible === null && onRetry && (
          <button type="button" onClick={onRetry}>
            Retry
          </button>
        )}
        {visible && visible.length === 0 && <p>{emptyHint}</p>}
        {visible?.map((it) => (
          <MenuCheck
            key={it.id}
            label={it.name}
            hint={it.tag}
            checked={selected.includes(it.id)}
            onChange={(on) => onChange(on ? [...selected, it.id] : selected.filter((x) => x !== it.id))}
          />
        ))}
      </div>
    </>
  );
}

/** Rail glyph: the Redmine logo if /logos/redmine.png exists, else a red "R"
 *  tile. Lets the module ship without bundling the trademark asset. */
function RedmineRailIcon() {
  const [failed, setFailed] = useState(false);
  if (failed) {
    return (
      <div
        className="pointer-events-none flex items-center justify-center rounded-sm"
        style={{ width: 24, height: 24, background: "#a01515", color: "#fff", fontWeight: 700, fontSize: 13, fontFamily: "ui-monospace, monospace" }}
      >
        R
      </div>
    );
  }
  return (
    // eslint-disable-next-line @next/next/no-img-element
    <img src="/logos/redmine.png" alt="Redmine" width={24} height={24} className="pointer-events-none" draggable={false} onError={() => setFailed(true)} />
  );
}

export const redmineModule: ModuleDescriptor = {
  type: "redmine",
  label: "Redmine issues",
  defaultTitle: "Issues",
  RailIcon: RedmineRailIcon,
  Component: RedmineModule,
};
