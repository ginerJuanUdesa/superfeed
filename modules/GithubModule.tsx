"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  ChatCircle,
  GitBranch,
  GitCommit,
  GitFork,
  GitMerge,
  GitPullRequest,
  Package,
  RecordIcon,
  Star,
} from "@phosphor-icons/react";
import { loadSettings } from "@/lib/settings";
import type { ModuleDescriptor, ModuleProps } from "./types";
import type {
  GithubItem,
  GithubItemKind,
  GithubReviewDecision,
} from "@/lib/github";
import { useAutoRefresh } from "@/lib/useAutoRefresh";
import { CardMenu, LoadMore, MenuCheck, ModuleShell } from "@/components/ModuleShell";
import "./skins/github.css";
import { getSummary, keyFor, preloadSummaries, setSummary } from "@/lib/summaryCache";

const REFRESH_MS = 5 * 60 * 1000;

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

const DAY_MS = 86_400_000;
/** Weeks in the contribution graph; 7 rows, one column per week. */
const WEEKS = 22;

/** Items per day as GitHub's own green squares, today in the last column. */
function Contributions({ dates, now, noun }: { dates: string[]; now: number; noun: string }) {
  const today = new Date(now);
  const lastSunday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - today.getDay());
  const start = new Date(lastSunday.getFullYear(), lastSunday.getMonth(), lastSunday.getDate() - 7 * (WEEKS - 1));
  const counts = new Map<number, number>();
  for (const iso of dates) {
    const day = Math.round((new Date(iso).setHours(0, 0, 0, 0) - start.getTime()) / DAY_MS);
    counts.set(day, (counts.get(day) ?? 0) + 1);
  }
  const lastDay = 7 * (WEEKS - 1) + today.getDay();
  return (
    <div className="ght-graph" title={`${noun}, last ${WEEKS} weeks`}>
      {Array.from({ length: WEEKS * 7 }, (_, i) => (
        <i key={i} data-n={i > lastDay ? "future" : Math.min(counts.get(i) ?? 0, 3)} />
      ))}
    </div>
  );
}

export default function GithubModule({ module, onRemove, onUpdateConfig }: ModuleProps) {
  // Feed on by default; PRs opt-in. `undefined` means never-touched → default.
  const showFeed = module.config.showFeed !== false;
  const showPRs = module.config.showPRs === true;
  const [items, setItems] = useState<GithubItem[] | null>(null);
  const [prs, setPrs] = useState<GithubItem[] | null>(null);
  // LLM summaries for the user's own PRs, keyed by summaryCache key.
  const [summaries, setSummaries] = useState<Record<string, string>>({});
  // Assume a token until a fetch proves otherwise — avoids a hint flash on load.
  const [hasToken, setHasToken] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadedAt, setLoadedAt] = useState(() => Date.now());
  const [loadingMore, setLoadingMore] = useState(false);
  const [page, setPage] = useState(1);
  const [hasMore, setHasMore] = useState(false);
  const abortRef = useRef<AbortController | null>(null);
  const sentinelRef = useRef<HTMLDivElement | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);

  const fetchPage = useCallback(async (nextPage: number, signal: AbortSignal) => {
    const settings = loadSettings();
    const user = settings.githubUsername.trim();
    if (!user) {
      setError("Set your GitHub username in Settings");
      setItems([]);
      setHasMore(false);
      return null;
    }
    const res = await fetch("/api/github/feed", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        user,
        token: settings.githubToken || undefined,
        since: settings.startDate || undefined,
        page: nextPage,
      }),
      signal,
    });
    if (!res.ok) {
      const body = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
      throw new Error(body.error ?? `HTTP ${res.status}`);
    }
    return (await res.json()) as { items: GithubItem[]; hasMore: boolean };
  }, []);

  const fetchPRs = useCallback(async (signal: AbortSignal): Promise<GithubItem[] | null> => {
    const settings = loadSettings();
    const user = settings.githubUsername.trim();
    setHasToken(!!settings.githubToken.trim());
    if (!user) {
      setError("Set your GitHub username in Settings");
      return [];
    }
    const res = await fetch("/api/github/prs", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ user, token: settings.githubToken || undefined }),
      signal,
    });
    if (!res.ok) {
      const body = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
      throw new Error(body.error ?? `HTTP ${res.status}`);
    }
    return ((await res.json()) as { items: GithubItem[] }).items;
  }, []);

  const load = useCallback(async () => {
    abortRef.current?.abort();
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    setLoading(true);
    setError(null);
    try {
      const [prData, feedData] = await Promise.all([
        showPRs ? fetchPRs(ctrl.signal) : Promise.resolve<GithubItem[] | null>(null),
        showFeed ? fetchPage(1, ctrl.signal) : Promise.resolve(null),
      ]);
      setPrs(showPRs ? prData : null);
      setLoadedAt(Date.now());
      setItems(showFeed ? (feedData?.items ?? null) : null);
      setHasMore(showFeed ? (feedData?.hasMore ?? false) : false);
      setPage(1);
    } catch (err) {
      if ((err as Error).name === "AbortError") return;
      setError((err as Error).message);
      setItems([]);
      setPrs([]);
      setHasMore(false);
      return false;
    } finally {
      setLoading(false);
    }
  }, [fetchPage, fetchPRs, showFeed, showPRs]);

  const loadMore = useCallback(async () => {
    if (loadingMore || loading || !hasMore) return;
    const ctrl = new AbortController();
    setLoadingMore(true);
    try {
      const next = page + 1;
      const data = await fetchPage(next, ctrl.signal);
      if (!data) return;
      setItems((prev) => {
        const seen = new Set((prev ?? []).map((it) => it.id));
        const merged = [...(prev ?? [])];
        for (const it of data.items) if (!seen.has(it.id)) merged.push(it);
        return merged;
      });
      setHasMore(data.hasMore);
      setPage(next);
    } catch {
      // silent — user can try scrolling again
    } finally {
      setLoadingMore(false);
    }
  }, [fetchPage, hasMore, loading, loadingMore, page]);

  useAutoRefresh(load, { intervalMs: REFRESH_MS });
  useEffect(() => () => abortRef.current?.abort(), []);

  // Reload immediately when the user flips Feed / Pull requests. useAutoRefresh
  // pins `load` in a ref and never re-fires on identity change, so drive it here.
  const mounted = useRef(false);
  useEffect(() => {
    if (!mounted.current) {
      mounted.current = true;
      return;
    }
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [showFeed, showPRs]);

  // Summarize the user's own PRs with the local LLM (same plumbing as the HF
  // module). Cached server-side via summaryCache, so it's generated once per PR
  // across devices. Falls back to the raw description when no LLM is set.
  useEffect(() => {
    if (!showPRs || !prs || prs.length === 0) return;
    const settings = loadSettings();
    let cancelled = false;
    let idx = 0;
    async function worker(pending: GithubItem[]) {
      while (!cancelled && idx < pending.length) {
        const it = pending[idx++];
        const k = keyFor("pr", it.id);
        try {
          const res = await fetch("/api/github/pr-summary", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              title: it.title,
              body: it.body,
              repo: it.repo,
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
          // ignore — the card falls back to the raw description
        }
      }
    }
    void (async () => {
      await preloadSummaries();
      if (cancelled) return;
      const init: Record<string, string> = {};
      const pending: GithubItem[] = [];
      for (const it of prs) {
        const k = keyFor("pr", it.id);
        const cached = getSummary(k);
        if (cached) init[k] = cached;
        else pending.push(it);
      }
      if (Object.keys(init).length) setSummaries((prev) => ({ ...prev, ...init }));
      if (!settings.localLlmUrl || !pending.length) return;
      void worker(pending);
    })();
    return () => {
      cancelled = true;
    };
  }, [prs, showPRs]);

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

  const prCount = prs?.length ?? 0;
  const feedCount = items?.length ?? 0;
  const totalCount = prCount + feedCount;
  const loaded = (!showPRs || prs !== null) && (!showFeed || items !== null);
  const nothingOn = !showPRs && !showFeed;
  const empty = loaded && totalCount === 0 && !nothingOn;
  const bothOn = showPRs && showFeed;
  const llmConfigured = !!loadSettings().localLlmUrl;

  const onlyFeed = showFeed && !showPRs;
  const shown = [...(showPRs ? prs ?? [] : []), ...(showFeed ? items ?? [] : [])];

  return (
    <ModuleShell
      skin="ght"
      onRemove={() => onRemove(module.id)}
      actions={
        <CardMenu title="View options">
          {() => (
            <>
              <h4>Show</h4>
              <MenuCheck
                label="Pull requests"
                checked={showPRs}
                onChange={(on) => onUpdateConfig(module.id, { ...module.config, showPRs: on })}
              />
              <MenuCheck
                label="Feed"
                checked={showFeed}
                onChange={(on) => onUpdateConfig(module.id, { ...module.config, showFeed: on })}
              />
            </>
          )}
        </CardMenu>
      }
    >
      <header className="ght-head">
        <h3>
          <strong>{!loaded || nothingOn ? "–" : onlyFeed ? feedCount : prCount}</strong>
          {onlyFeed ? "recent events" : prCount === 1 ? "open pull request" : "open pull requests"}
        </h3>
        <Contributions
          dates={shown.map((it) => it.createdAt)}
          now={loadedAt}
          noun={onlyFeed ? "Activity" : showFeed ? "Pull requests and activity" : "Pull requests opened"}
        />
      </header>

      <div ref={scrollRef} className="ght-list">
        {error && <p className="ght-note ght-error">{error}</p>}
        {showPRs && !hasToken && (
          <p className="ght-note">Private-repo PRs need a GitHub token with scope repo. Add one in Settings.</p>
        )}
        {showPRs && prCount > 0 && (
          <ul>
            {prs!.map((it) => {
              const k = keyFor("pr", it.id);
              return (
                <PullRequest key={it.id} item={it} summary={summaries[k]} summarizing={!summaries[k] && llmConfigured} />
              );
            })}
          </ul>
        )}
        {bothOn && feedCount > 0 && <h4 className="ght-section">Activity</h4>}
        {showFeed && feedCount > 0 && (
          <ul>
            {items!.map((it) => (
              <Activity key={it.id} item={it} />
            ))}
          </ul>
        )}
        {showFeed && feedCount > 0 && hasMore && <LoadMore ref={sentinelRef} loading={loadingMore} />}
        {nothingOn && !error && <p className="ght-note">Nothing selected. Open the menu and pick Feed or Pull requests.</p>}
        {empty && !error && <p className="ght-note">{showPRs && !showFeed ? "No open pull requests." : "No activity yet."}</p>}
        {loading && !loaded && <p className="ght-note">Loading</p>}
      </div>
    </ModuleShell>
  );
}

const KIND_ICON = {
  pr: GitPullRequest,
  issue: RecordIcon,
  release: Package,
  push: GitCommit,
  create: GitBranch,
  star: Star,
  fork: GitFork,
  comment: ChatCircle,
} satisfies Partial<Record<GithubItemKind, unknown>>;

/** The item's icon in GitHub's state colors: green open, purple merged… */
function StateIcon({ item }: { item: GithubItem }) {
  const Icon = item.state === "merged" ? GitMerge : KIND_ICON[item.kind as keyof typeof KIND_ICON] ?? GitCommit;
  return <Icon size={17} weight="bold" className="ght-icon" data-state={item.state} />;
}

const REVIEW: Record<NonNullable<GithubReviewDecision>, string> = {
  APPROVED: "Approved",
  CHANGES_REQUESTED: "Changes requested",
  REVIEW_REQUIRED: "Needs review",
};

/** One of the user's own open PRs, with a short gist (LLM summary, falling
 *  back to the raw description). */
function PullRequest({ item, summary, summarizing }: { item: GithubItem; summary?: string; summarizing?: boolean }) {
  const gist = summary ?? item.body;
  return (
    <li>
      <a
        href={item.url}
        target="_blank"
        rel="noreferrer noopener"
        draggable={false}
        onMouseDown={(e) => e.stopPropagation()}
        className="no-drag ght-row"
      >
        <StateIcon item={item} />
        <div>
          <h4>{item.title}</h4>
          <div className="ght-meta">
            <span>
              {item.repo}
              {typeof item.number === "number" && ` #${item.number}`}
            </span>
            <time>{relativeTime(item.createdAt)}</time>
          </div>
          {(gist || summarizing) && <p>{gist || "Summarizing"}</p>}
          {item.reviewDecision && (
            <b data-review={item.reviewDecision}>{REVIEW[item.reviewDecision]}</b>
          )}
        </div>
      </a>
    </li>
  );
}

function Activity({ item }: { item: GithubItem }) {
  return (
    <li className="ght-row">
      <StateIcon item={item} />
      <div>
        <div className="ght-meta">
          <span>
            <a href={`https://github.com/${item.actor}`} target="_blank" rel="noreferrer noopener">
              {item.actor}
            </a>{" "}
            {item.action}
          </span>
          <time>{relativeTime(item.createdAt)}</time>
        </div>
        <a href={item.url} target="_blank" rel="noreferrer noopener" draggable={false}>
          <h4>{item.title}</h4>
        </a>
        <div className="ght-meta">
          <a href={item.repoUrl} target="_blank" rel="noreferrer noopener">
            {item.repo}
            {typeof item.number === "number" && ` #${item.number}`}
          </a>
        </div>
        {item.body && <p>{item.body}</p>}
      </div>
    </li>
  );
}

function GithubRailIcon() {
  // eslint-disable-next-line @next/next/no-img-element
  return <img src="/logos/github.png" alt="GitHub" width={24} height={24} className="pointer-events-none" style={{ filter: "invert(1)" }} draggable={false} />;
}

export const githubModule: ModuleDescriptor = {
  type: "github",
  label: "GitHub feed",
  defaultTitle: "Feed",
  RailIcon: GithubRailIcon,
  Component: GithubModule,
};
