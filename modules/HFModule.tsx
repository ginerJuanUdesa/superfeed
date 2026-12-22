"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Article,
  Cube,
  Database,
  DownloadSimple,
  Heart,
  Rocket,
} from "@phosphor-icons/react";
import { HF_KINDS, HFKind, hfModuleKinds } from "@/lib/types";
import { loadSettings } from "@/lib/settings";
import type { ModuleDescriptor, ModuleProps } from "./types";
import { getSummary, keyFor, preloadSummaries, setSummary } from "@/lib/summaryCache";
import type { HFItem } from "@/lib/hf";
import { useAutoRefresh } from "@/lib/useAutoRefresh";
import { CardMenu, LoadMore, MenuCheck, ModuleShell } from "@/components/ModuleShell";
import "./skins/hf.css";

// Only reads the server's database; talking to Hugging Face is the background
// sync's job (lib/hf.ts), so reloading the page costs no API requests.
const REFRESH_MS = 5 * 60 * 1000;

const KIND_ICON = { model: Cube, dataset: Database, space: Rocket, paper: Article } satisfies Record<HFKind, unknown>;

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
  if (months < 12) return `${months}mo ago`;
  const years = Math.round(months / 12);
  return `${years}y ago`;
}

const DAY_MS = 86_400_000;

/** A release is dated by when its weights landed, not by a trailing doc
 *  commit; updates by the last commit. */
function feedDate(item: HFItem): string {
  return !item.isUpdate && item.releaseDate ? item.releaseDate : item.lastModified;
}

export default function HFModule({ module, onRemove, onUpdateConfig }: ModuleProps) {
  const kindsKey = JSON.stringify(module.config.kinds ?? null);
  const releaseKindsKey = JSON.stringify(module.config.releaseKinds ?? null);
  const updateKindsKey = JSON.stringify(module.config.updateKinds ?? null);
  const { releaseKinds, updateKinds, anyKinds } = useMemo(() => {
    const { releaseKinds: rk, updateKinds: uk } = hfModuleKinds(module.config);
    return {
      releaseKinds: rk,
      updateKinds: uk,
      anyKinds: Array.from(new Set([...rk, ...uk])),
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [kindsKey, releaseKindsKey, updateKindsKey]);
  const [items, setItems] = useState<HFItem[] | null>(null);
  const [summaries, setSummaries] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadedAt, setLoadedAt] = useState(() => Date.now());
  const [loadingMore, setLoadingMore] = useState(false);
  const [hasMore, setHasMore] = useState(false);
  const abortRef = useRef<AbortController | null>(null);
  const sentinelRef = useRef<HTMLDivElement | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const PAGE_SIZE = 40;

  const fetchChunk = useCallback(
    async (opts: { beforeMs?: number }, signal: AbortSignal) => {
      const settings = loadSettings();
      const user = settings.hfUsername.trim();
      if (!user) {
        setError("Set your HF username in Settings");
        setItems([]);
        setHasMore(false);
        return null;
      }
      if (!anyKinds.length) {
        setItems([]);
        setError(null);
        setHasMore(false);
        return null;
      }
      const res = await fetch("/api/hf/feed", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          user,
          kinds: anyKinds,
          since: settings.startDate || undefined,
          beforeMs: opts.beforeMs,
          limit: PAGE_SIZE,
        }),
        signal,
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
        throw new Error(body.error ?? `HTTP ${res.status}`);
      }
      return (await res.json()) as { items: HFItem[]; hasMore: boolean };
    },
    [anyKinds]
  );

  const load = useCallback(async () => {
    abortRef.current?.abort();
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    setLoading(true);
    setError(null);
    try {
      const data = await fetchChunk({}, ctrl.signal);
      if (!data) return;
      setItems(data.items);
      setLoadedAt(Date.now());
      setHasMore(data.hasMore);
    } catch (err) {
      if ((err as Error).name === "AbortError") return;
      setError((err as Error).message);
      setItems([]);
      setHasMore(false);
      return false;
    } finally {
      setLoading(false);
    }
  }, [fetchChunk]);

  const loadMore = useCallback(async () => {
    if (loadingMore || loading || !hasMore || !items || items.length === 0) return;
    const tail = items[items.length - 1];
    // Cursor on the same effective date the list is ordered by (release date
    // for a (re)release, last_modified for an update) — not raw lastModified,
    // or pagination would skip or repeat rows near the release/update boundary.
    const tailDate =
      !tail.isUpdate && tail.releaseDate ? tail.releaseDate : tail.lastModified;
    const beforeMs = Date.parse(tailDate);
    if (!beforeMs) return;
    const ctrl = new AbortController();
    setLoadingMore(true);
    try {
      const data = await fetchChunk({ beforeMs }, ctrl.signal);
      if (!data) return;
      setItems((prev) => {
        const seen = new Set((prev ?? []).map((it) => `${it.kind}:${it.id}`));
        const merged = [...(prev ?? [])];
        for (const it of data.items) {
          const k = `${it.kind}:${it.id}`;
          if (!seen.has(k)) merged.push(it);
        }
        return merged;
      });
      setHasMore(data.hasMore);
    } catch {
      // silent
    } finally {
      setLoadingMore(false);
    }
  }, [fetchChunk, hasMore, items, loading, loadingMore]);

  useAutoRefresh(load, { intervalMs: REFRESH_MS });
  useEffect(() => () => abortRef.current?.abort(), []);

  useEffect(() => {
    const el = sentinelRef.current;
    const root = scrollRef.current;
    if (!el || !root || !hasMore) return;
    const obs = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) void loadMore();
      },
      { root, rootMargin: "200px" }
    );
    obs.observe(el);
    return () => obs.disconnect();
  }, [hasMore, loadMore, items]);

  useEffect(() => {
    if (!items || items.length === 0) return;
    const settings = loadSettings();

    let cancelled = false;
    // Serialize summarizer calls — most local LLM backends process one
    // request at a time anyway, and firing in parallel just wastes queue
    // pressure on the backend without arriving faster.
    const CONC = 1;
    let idx = 0;
    async function worker(pending: HFItem[]) {
      while (!cancelled && idx < pending.length) {
        const it = pending[idx++];
        const k = keyFor(it.kind, it.id, it.isUpdate);
        try {
          const res = await fetch("/api/summarize", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              item: it,
              llmUrl: settings.localLlmUrl,
              llmModel: settings.localLlmModel || undefined,
              llmKey: settings.localLlmApiKey || undefined,
            }),
          });
          if (!res.ok) continue;
          const data = (await res.json()) as { summary?: string };
          const summary = (data.summary || "").trim();
          if (cancelled) return;
          if (summary) {
            setSummary(k, summary);
            setSummaries((prev) => ({ ...prev, [k]: summary }));
          }
        } catch {
          // ignore
        }
      }
    }
    // Wait for the server-backed summary cache to hydrate before deciding
    // what's pending — otherwise the first render on a fresh device would
    // re-summarize items another device has already covered.
    void (async () => {
      await preloadSummaries();
      if (cancelled) return;

      const initSummaries: Record<string, string> = {};
      const pending: HFItem[] = [];
      for (const it of items) {
        // UPDATE cards show the accumulated commit diff, not an LLM summary.
        if (it.isUpdate) continue;
        const k = keyFor(it.kind, it.id, it.isUpdate);
        const cachedSummary = getSummary(k);
        if (cachedSummary) initSummaries[k] = cachedSummary;
        else pending.push(it);
      }
      if (Object.keys(initSummaries).length)
        setSummaries((prev) => ({ ...prev, ...initSummaries }));

      if (!settings.localLlmUrl || !pending.length) return;
      void Promise.all(Array.from({ length: CONC }, () => worker(pending)));
    })();
    return () => {
      cancelled = true;
    };
  }, [items]);

  const visibleItems = items
    ? items.filter((it) =>
        it.isUpdate
          ? updateKinds.includes(it.kind)
          : releaseKinds.includes(it.kind)
      )
    : null;
  const fresh = visibleItems?.filter((it) => loadedAt - Date.parse(feedDate(it)) < DAY_MS).length ?? null;

  return (
    <ModuleShell
      skin="hfc"
      onRemove={() => onRemove(module.id)}
      actions={
        <CardMenu title="Configure module">
          {() => (
            <>
              <KindChecks
                title="Releases"
                selected={releaseKinds}
                onChange={(next) => onUpdateConfig(module.id, { ...module.config, releaseKinds: next })}
              />
              <hr />
              <KindChecks
                title="Updates"
                selected={updateKinds}
                onChange={(next) => onUpdateConfig(module.id, { ...module.config, updateKinds: next })}
              />
            </>
          )}
        </CardMenu>
      }
    >
      <header className="hfc-head">
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src="/logos/hf.png" alt="" draggable={false} />
        <h3 title={visibleItems ? `Out of the latest ${visibleItems.length}` : undefined}>
          <strong>{fresh ?? "–"}</strong> new today
        </h3>
      </header>
      {/* What the feed is made of. Pointless with a single kind. */}
      {anyKinds.length > 1 && (
        <ul className="hfc-kinds">
          {HF_KINDS.filter(({ key }) => anyKinds.includes(key)).map(({ key, label }) => {
            const Icon = KIND_ICON[key];
            const n = visibleItems?.filter((it) => it.kind === key).length ?? 0;
            return (
              <li key={key} data-none={n === 0 || undefined} title={`${n} ${label.toLowerCase()} in the feed`}>
                <Icon size={15} />
                {n}
              </li>
            );
          })}
        </ul>
      )}

      <div ref={scrollRef} className="hfc-list">
        {error && <p className="hfc-note hfc-error">{error}</p>}
        {visibleItems && visibleItems.length > 0 && (
          <ul>
            {visibleItems.map((item) => {
              const k = keyFor(item.kind, item.id, item.isUpdate);
              return <RepoCard key={k} item={item} summary={summaries[k]} />;
            })}
          </ul>
        )}
        {visibleItems && visibleItems.length > 0 && hasMore && <LoadMore ref={sentinelRef} loading={loadingMore} />}
        {visibleItems && visibleItems.length === 0 && !error && (
          <p className="hfc-note">
            {anyKinds.length === 0 ? "No kinds selected. Open the menu to pick some." : "No matching items yet."}
          </p>
        )}
        {loading && !items && <p className="hfc-note">Loading</p>}
      </div>
    </ModuleShell>
  );
}

const compact = new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 });

/** A repo: logo and name up front, then age, downloads and likes. */
function RepoCard({ item, summary }: { item: HFItem; summary?: string }) {
  // Releases: LLM summary of the model. Updates: the actual commit-title
  // diff since the initial release burst.
  const commits = item.isUpdate ? item.updateCommits ?? [] : [];
  const subline = item.isUpdate ? undefined : summary ?? item.description ?? item.lastCommit;
  const Icon = KIND_ICON[item.kind];
  return (
    <li>
      <a href={item.url} target="_blank" rel="noreferrer noopener" className="hfc-card" draggable={false}>
        <div className="hfc-top">
          {item.avatarUrl ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img src={item.avatarUrl} alt="" draggable={false} />
          ) : (
            <i>
              <Icon size={22} />
            </i>
          )}
          <div>
            <span>{item.author}</span>
            <h4>{item.name}</h4>
          </div>
        </div>
        <div className="hfc-meta">
          <Icon size={13} />
          <span>
            {item.isUpdate ? "Updated" : item.isReRelease ? "Re-released" : "Released"} {relativeTime(feedDate(item))}
          </span>
          {!!item.downloads && (
            <span>
              <DownloadSimple size={13} /> {compact.format(item.downloads)}
            </span>
          )}
          {!!item.likes && (
            <span>
              <Heart size={13} /> {compact.format(item.likes)}
            </span>
          )}
        </div>
        {item.isUpdate ? (
          commits.length > 0 && (
            <ul>
              {commits.map((t, i) => (
                <li key={i}>{t}</li>
              ))}
            </ul>
          )
        ) : (
          <p>{subline ?? "Summarizing"}</p>
        )}
      </a>
    </li>
  );
}

function KindChecks({
  title,
  selected,
  onChange,
}: {
  title: string;
  selected: HFKind[];
  onChange: (kinds: HFKind[]) => void;
}) {
  return (
    <>
      <h4>{title}</h4>
      {HF_KINDS.map(({ key, label }) => (
        <MenuCheck
          key={key}
          label={label}
          checked={selected.includes(key)}
          onChange={(on) => onChange(on ? [...selected, key] : selected.filter((k) => k !== key))}
        />
      ))}
    </>
  );
}

function HFRailIcon() {
  // eslint-disable-next-line @next/next/no-img-element
  return <img src="/logos/hf.png" alt="HuggingFace" width={28} height={28} className="pointer-events-none" draggable={false} />;
}

const ALL_HF_KINDS: HFKind[] = ["model", "dataset", "space", "paper"];

export const hfModule: ModuleDescriptor = {
  type: "hf",
  label: "HuggingFace feed",
  defaultTitle: "HF Feed",
  defaultConfig: () => ({ releaseKinds: ALL_HF_KINDS, updateKinds: ALL_HF_KINDS }),
  RailIcon: HFRailIcon,
  Component: HFModule,
};
