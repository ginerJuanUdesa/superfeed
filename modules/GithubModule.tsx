"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  GitBranch,
  GitCommit,
  GitFork,
  GitMerge,
  GitPullRequest,
  ChatCircle,
  Package,
  Star,
  Warning,
} from "@phosphor-icons/react";
import { loadSettings } from "@/lib/settings";
import type { ModuleDescriptor, ModuleProps } from "./types";
import type {
  GithubItem,
  GithubItemKind,
  GithubItemState,
  GithubReviewDecision,
} from "@/lib/github";
import { useAutoRefresh } from "@/lib/useAutoRefresh";
import {
  C,
  CardMenu,
  Empty,
  FeedCurve,
  LoadMore,
  MenuCheck,
  ModuleCard,
  Notice,
  SectionTitle,
} from "@/components/ModuleCard";
import { getSummary, keyFor, preloadSummaries, setSummary } from "@/lib/summaryCache";

const REFRESH_MS = 5 * 60 * 1000;

/** GitHub's own state colors: people read these by hue. */
const STATE = {
  merged: "#8250df",
  open: "#1f883d",
  closed: "#cf222e",
  draft: "#6e7781",
};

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

function KindIcon({ kind, size = 12 }: { kind: GithubItemKind; size?: number }) {
  const c = C.accent;
  switch (kind) {
    case "pr":
      return <GitPullRequest size={size} color={c} weight="regular" />;
    case "issue":
      return <Warning size={size} color={c} weight="regular" />;
    case "release":
      return <Package size={size} color={c} weight="regular" />;
    case "push":
      return <GitCommit size={size} color={c} weight="regular" />;
    case "create":
      return <GitBranch size={size} color={c} weight="regular" />;
    case "star":
      return <Star size={size} color={c} weight="regular" />;
    case "fork":
      return <GitFork size={size} color={c} weight="regular" />;
    case "comment":
      return <ChatCircle size={size} color={c} weight="regular" />;
    default:
      return <GitCommit size={size} color={c} weight="regular" />;
  }
}

function StateChip({ state, kind }: { state: GithubItemState; kind: GithubItemKind }) {
  if (!state) return null;
  const label = { merged: "Merged", draft: "Draft", closed: "Closed", open: "Open" }[state];
  const Icon = state === "merged" ? GitMerge : kind === "issue" ? Warning : GitPullRequest;
  return (
    <span className="mod-chip" style={{ background: STATE[state] }}>
      <Icon size={11} weight="bold" />
      {label}
    </span>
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
  const approved = prs?.filter((p) => p.reviewDecision === "APPROVED").length ?? 0;
  const changes = prs?.filter((p) => p.reviewDecision === "CHANGES_REQUESTED").length ?? 0;
  const reviews = [approved && `${approved} approved`, changes && `${changes} with changes requested`].filter(Boolean);
  const shown = [...(showPRs ? prs ?? [] : []), ...(showFeed ? items ?? [] : [])];

  return (
    <ModuleCard
      tone="github"
      title="GitHub"
      subtitle={onlyFeed ? "Activity from people you follow" : reviews.join(", ") || "Your pull requests"}
      stat={!loaded || nothingOn ? null : onlyFeed ? feedCount : prCount}
      unit={onlyFeed ? "events" : prCount === 1 ? "open PR" : "open PRs"}
      loading={loading}
      divider={
        <FeedCurve
          dates={shown.map((it) => it.createdAt)}
          noun={onlyFeed ? "Activity" : showFeed ? "Pull requests and activity" : "Pull requests opened"}
          now={loadedAt}
        />
      }
      scrollRef={scrollRef}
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
      {error && <Notice danger>{error}</Notice>}
      {showPRs && !hasToken && (
        <Notice>
          Private-repo PRs need a GitHub token. Add one (scope <code>repo</code>) in Settings to include them.
        </Notice>
      )}
      {showPRs && prCount > 0 && (
        <>
          {bothOn && <SectionTitle count={prCount}>Open pull requests</SectionTitle>}
          <ul className="mod-list mod-list-tiles">
            {prs!.map((it) => {
              const k = keyFor("pr", it.id);
              return (
                <PRCard key={it.id} item={it} summary={summaries[k]} summarizing={!summaries[k] && llmConfigured} />
              );
            })}
          </ul>
        </>
      )}
      {showFeed && feedCount > 0 && (
        <>
          {bothOn && <SectionTitle>Activity</SectionTitle>}
          <ul className="mod-list mod-list-tiles">
            {items!.map((it) => (
              <FeedCard key={it.id} item={it} />
            ))}
          </ul>
        </>
      )}
      {showFeed && feedCount > 0 && hasMore && <LoadMore ref={sentinelRef} loading={loadingMore} />}
      {nothingOn && !error && <Empty>Nothing selected. Open the menu and pick Feed or Pull requests.</Empty>}
      {empty && !error && <Empty>{showPRs && !showFeed ? "No open pull requests." : "No activity yet."}</Empty>}
    </ModuleCard>
  );
}

function ReviewLabel({ decision }: { decision: GithubReviewDecision }) {
  if (!decision) return null;
  const { label, color } = {
    APPROVED: { label: "Approved", color: STATE.open },
    CHANGES_REQUESTED: { label: "Changes requested", color: STATE.closed },
    REVIEW_REQUIRED: { label: "Needs review", color: C.muted },
  }[decision];
  return (
    <span className="ml-auto shrink-0 font-semibold" style={{ color }}>
      {label}
    </span>
  );
}

/** One of the user's own open PRs, with a short gist (LLM summary, falling
 *  back to the raw description). */
function PRCard({ item, summary, summarizing }: { item: GithubItem; summary?: string; summarizing?: boolean }) {
  const gist = summary ?? item.body;
  return (
    <li>
      <a
        href={item.url}
        target="_blank"
        rel="noreferrer noopener"
        draggable={false}
        onMouseDown={(e) => e.stopPropagation()}
        className="no-drag mod-row mod-tile"
      >
        <div className="mod-line">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={item.actorAvatar} alt="" className="w-5 h-5 rounded-full shrink-0" draggable={false} />
          <span className="truncate flex-1">{item.repo}</span>
          <StateChip state={item.state} kind={item.kind} />
        </div>
        <div className="mod-strong">
          {typeof item.number === "number" && <span style={{ color: C.accent }}>#{item.number} </span>}
          {item.title}
        </div>
        {gist ? (
          <div className="mod-text">{gist}</div>
        ) : summarizing ? (
          <div className="mod-text italic">summarizing</div>
        ) : null}
        <div className="mod-line mod-foot">
          <span>opened {relativeTime(item.createdAt)}</span>
          <ReviewLabel decision={item.reviewDecision ?? null} />
        </div>
      </a>
    </li>
  );
}

function FeedCard({ item }: { item: GithubItem }) {
  return (
    <li className="mod-row mod-tile">
      <div className="mod-line">
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src={item.actorAvatar} alt="" className="w-5 h-5 rounded-full shrink-0" draggable={false} />
        <span className="flex-1 min-w-0 line-clamp-2">
          <a href={`https://github.com/${item.actor}`} target="_blank" rel="noreferrer noopener" className="hover:underline">
            <b>{item.actor}</b>
          </a>{" "}
          {item.action}{" "}
          <a href={item.repoUrl} target="_blank" rel="noreferrer noopener" className="hover:underline">
            <b>{item.repo}</b>
          </a>
        </span>
        <KindIcon kind={item.kind} size={14} />
      </div>
      <a href={item.url} target="_blank" rel="noreferrer noopener" className="mod-strong block hover:underline" draggable={false}>
        {item.title}
        {typeof item.number === "number" && <span style={{ color: C.muted }}> #{item.number}</span>}
      </a>
      {item.body && <div className="mod-text">{item.body}</div>}
      <div className="mod-line mod-foot">
        <span>{relativeTime(item.createdAt)}</span>
        <span className="ml-auto">
          <StateChip state={item.state} kind={item.kind} />
        </span>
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
