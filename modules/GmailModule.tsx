"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { loadSettings } from "@/lib/settings";
import type { ModuleDescriptor, ModuleProps } from "./types";
import {
  clearAllGmailClassifications,
  getGmailClassification,
  preloadGmailClassifications,
  setGmailClassification,
  GmailClassification,
} from "@/lib/summaryCache";
import type { GmailItem } from "@/lib/gmail";
import { AccountChecks, CardMenu, LoadMore, ModuleShell } from "@/components/ModuleShell";
import "./skins/gmail.css";
import { useAutoRefresh } from "@/lib/useAutoRefresh";

const REFRESH_MS = 5 * 60 * 1000;

function relativeTime(iso: string): string {
  const then = Date.parse(iso);
  if (!then) return "";
  const now = new Date();
  const d = new Date(then);
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  if (sameDay) {
    return d.toLocaleTimeString(undefined, {
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    });
  }
  const sameYear = d.getFullYear() === now.getFullYear();
  if (sameYear) {
    return d.toLocaleDateString(undefined, { day: "2-digit", month: "short" });
  }
  return d.toLocaleDateString(undefined, { day: "2-digit", month: "short", year: "2-digit" });
}

const BATCH_SIZE = 6;

export default function GmailModule({ module, onRemove, onUpdateConfig }: ModuleProps) {
  const configuredAccounts = useMemo(() => {
    const s = loadSettings();
    return s.gmailAccounts.map((a) => a.label.trim()).filter(Boolean);
  }, []);

  const selectedAccounts = useMemo(() => {
    const excludedRaw = module.config.excludedAccountLabels as string[] | undefined;
    const legacyIncluded = module.config.accountLabels as string[] | undefined;
    const excluded = new Set(
      excludedRaw ??
        (legacyIncluded
          ? configuredAccounts.filter((l) => !legacyIncluded.includes(l))
          : [])
    );
    return configuredAccounts.filter((l) => !excluded.has(l));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    JSON.stringify(module.config.excludedAccountLabels ?? null),
    JSON.stringify(module.config.accountLabels ?? null),
    JSON.stringify(configuredAccounts),
  ]);

  const [items, setItems] = useState<GmailItem[] | null>(null);
  const [classifications, setClassifications] = useState<Record<string, GmailClassification>>({});
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [pageTokens, setPageTokens] = useState<Record<string, string | null>>({});
  const [regenTick, setRegenTick] = useState(0);
  const abortRef = useRef<AbortController | null>(null);
  const sentinelRef = useRef<HTMLDivElement | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);

  // hasMore: at least one selected account still has a next page.
  const hasMore = useMemo(
    () => Object.values(pageTokens).some((t) => !!t),
    [pageTokens]
  );

  const regenerate = useCallback(() => {
    void clearAllGmailClassifications();
    setClassifications({});
    setRegenTick((t) => t + 1);
  }, []);

  const fetchChunk = useCallback(
    async (opts: { pageTokens?: Record<string, string | null> }, signal: AbortSignal) => {
      const settings = loadSettings();
      const accounts = settings.gmailAccounts.filter(
        (a) => selectedAccounts.includes(a.label) && a.refreshToken
      );
      if (!accounts.length) {
        setError(null);
        setItems([]);
        setPageTokens({});
        return null;
      }
      const missing = accounts.filter((a) => !a.clientId || !a.clientSecret);
      if (missing.length) {
        setError(`Missing OAuth client for: ${missing.map((m) => m.label).join(", ")}`);
        setItems([]);
        setPageTokens({});
        return null;
      }
      const res = await fetch("/api/gmail/feed", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          accounts: accounts.map((a) => ({
            label: a.label,
            refreshToken: a.refreshToken,
            clientId: a.clientId,
            clientSecret: a.clientSecret,
          })),
          since: settings.startDate || undefined,
          pageTokens: opts.pageTokens,
        }),
        signal,
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
        throw new Error(body.error ?? `HTTP ${res.status}`);
      }
      return (await res.json()) as {
        items: GmailItem[];
        nextPageTokens: Record<string, string | null>;
      };
    },
    [selectedAccounts]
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
      setPageTokens(data.nextPageTokens);
    } catch (err) {
      if ((err as Error).name === "AbortError") return;
      setError((err as Error).message);
      setItems([]);
      setPageTokens({});
      return false;
    } finally {
      setLoading(false);
    }
  }, [fetchChunk]);

  const loadMore = useCallback(async () => {
    if (loadingMore || loading || !hasMore) return;
    // Only ask accounts that still have a cursor. Others stay at their tail.
    const active: Record<string, string | null> = {};
    for (const [k, v] of Object.entries(pageTokens)) if (v) active[k] = v;
    if (!Object.keys(active).length) return;
    const ctrl = new AbortController();
    setLoadingMore(true);
    try {
      const data = await fetchChunk({ pageTokens: active }, ctrl.signal);
      if (!data) return;
      setItems((prev) => {
        const seen = new Set((prev ?? []).map((it) => it.id));
        const merged = [...(prev ?? [])];
        for (const it of data.items) if (!seen.has(it.id)) merged.push(it);
        return merged;
      });
      // Merge the returned cursors on top of the existing map: accounts we
      // didn't query keep their prior cursor value.
      setPageTokens((prev) => ({ ...prev, ...data.nextPageTokens }));
    } catch {
      // silent
    } finally {
      setLoadingMore(false);
    }
  }, [fetchChunk, hasMore, loading, loadingMore, pageTokens]);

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

    async function runBatch(batch: GmailItem[]) {
      try {
        const res = await fetch("/api/gmail/classify", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            items: batch.map((it) => ({
              id: it.id,
              from: it.from,
              fromEmail: it.fromEmail,
              subject: it.subject,
              snippet: it.snippet,
              body: it.body,
              receivedAt: it.receivedAt,
            })),
            llmUrl: settings.localLlmUrl,
            llmModel: settings.localLlmModel || undefined,
            llmKey: settings.localLlmApiKey || undefined,
          }),
        });
        if (!res.ok) return;
        const data = (await res.json()) as {
          results?: { id: string; summary: string; isSpam: boolean; isAlert?: boolean }[];
        };
        if (cancelled) return;
        const patch: Record<string, GmailClassification> = {};
        for (const r of data.results ?? []) {
          const value: GmailClassification = {
            summary: r.summary,
            isSpam: r.isSpam,
            isAlert: (r as { isAlert?: boolean }).isAlert === true,
          };
          setGmailClassification(r.id, value);
          patch[r.id] = value;
        }
        if (Object.keys(patch).length) {
          setClassifications((prev) => ({ ...prev, ...patch }));
        }
      } catch {
        // ignore
      }
    }

    async function runAll(pending: GmailItem[]) {
      const batches: GmailItem[][] = [];
      for (let i = 0; i < pending.length; i += BATCH_SIZE) {
        batches.push(pending.slice(i, i + BATCH_SIZE));
      }
      const CONC = 2;
      let idx = 0;
      async function worker() {
        while (!cancelled && idx < batches.length) {
          const b = batches[idx++];
          await runBatch(b);
        }
      }
      await Promise.all(Array.from({ length: CONC }, () => worker()));
    }

    // Hydrate from the server-side classification store first — otherwise a
    // fresh device would treat everything as pending and re-classify the
    // whole inbox.
    void (async () => {
      await preloadGmailClassifications();
      if (cancelled) return;

      const cached: Record<string, GmailClassification> = {};
      const pending: GmailItem[] = [];
      for (const it of items) {
        const hit = getGmailClassification(it.id);
        if (hit) cached[it.id] = hit;
        else pending.push(it);
      }
      if (Object.keys(cached).length)
        setClassifications((prev) => ({ ...prev, ...cached }));
      if (!settings.localLlmUrl || !pending.length) return;
      await runAll(pending);
    })();
    return () => {
      cancelled = true;
    };
  }, [items, regenTick]);

  // Retry classification periodically. If the LLM was down when items arrived
  // (or the URL was empty), a bump here re-runs the classify effect. Only
  // ticks while there are still un-classified items.
  useEffect(() => {
    if (!items || items.length === 0) return;
    const id = window.setInterval(() => {
      const pending = items.some((it) => !getGmailClassification(it.id));
      if (pending) setRegenTick((t) => t + 1);
    }, 30_000);
    return () => window.clearInterval(id);
  }, [items]);

  const unread = items?.filter((it) => it.isUnread).length ?? null;

  return (
    <ModuleShell
      skin="gm"
      onRemove={() => onRemove(module.id)}
      actions={
        <CardMenu title="Configure module">
          {(close) => (
            <>
              <AccountChecks
                configured={configuredAccounts}
                selected={selectedAccounts}
                onChange={(next) => {
                  const excluded = configuredAccounts.filter((l) => !next.includes(l));
                  const { accountLabels: _drop, ...rest } = module.config;
                  void _drop;
                  onUpdateConfig(module.id, { ...rest, excludedAccountLabels: excluded });
                }}
              />
              <hr />
              <button
                type="button"
                onClick={() => {
                  regenerate();
                  close();
                }}
              >
                Regenerate all
              </button>
            </>
          )}
        </CardMenu>
      }
    >
      <header className="gm-head">
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src="/logos/gmail.png" alt="" draggable={false} />
        <div>
          <h3>Inbox</h3>
          <p>{loading ? "Updating" : selectedAccounts.join(", ") || "No account selected"}</p>
        </div>
        <strong title={items ? `Unread, out of the latest ${items.length}` : undefined}>
          {unread ?? "–"}
          <small>unread</small>
        </strong>
      </header>

      <div ref={scrollRef} className="gm-list">
        {error && <p className="gm-note gm-error">{error}</p>}
        {items && items.length > 0 && (
          <ul>
            {items.map((item) => (
              <MailRow key={item.id} item={item} classification={classifications[item.id]} />
            ))}
          </ul>
        )}
        {items && items.length > 0 && hasMore && <LoadMore ref={sentinelRef} loading={loadingMore} />}
        {items && items.length === 0 && !error && (
          <p className="gm-note">
            {configuredAccounts.length === 0
              ? "No Gmail accounts configured. Open Settings."
              : selectedAccounts.length === 0
              ? "No accounts selected. Open the menu to pick some."
              : "No mail yet."}
          </p>
        )}
      </div>
    </ModuleShell>
  );
}

/** Gmail's own letter-avatar colors; a sender always gets the same one. */
const AVATARS = ["#c5221f", "#b06000", "#188038", "#1967d2", "#8430ce", "#b80672", "#007b83", "#5f6368"];
function avatarColor(name: string): string {
  let h = 0;
  for (const c of name) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return AVATARS[h % AVATARS.length];
}

function MailRow({ item, classification }: { item: GmailItem; classification?: GmailClassification }) {
  // `/mail/u/{email}/` 404s when Chrome isn't already signed into that account.
  // `?authuser={email}` makes Google resolve the right session (or prompt to switch).
  const href = item.accountEmail
    ? `https://mail.google.com/mail/?authuser=${encodeURIComponent(item.accountEmail)}#all/${item.id}`
    : `https://mail.google.com/mail/u/0/#all/${item.id}`;

  const sender = item.from || item.fromEmail;
  const initial = /[\p{L}\p{N}]/u.exec(sender)?.[0].toUpperCase() ?? "?";
  const summary = classification?.summary;
  const snippetText = summary ?? item.snippet ?? "";

  return (
    <li>
      <a
        href={href}
        target="_blank"
        rel="noreferrer noopener"
        className="gm-row"
        data-unread={item.isUnread || undefined}
        data-spam={classification?.isSpam || undefined}
        draggable={false}
        title={item.account}
      >
        <i style={{ background: avatarColor(sender) }}>{initial}</i>
        <div>
          <div className="gm-from">
            <span>{sender}</span>
            <time>{relativeTime(item.receivedAt)}</time>
          </div>
          <h4>
            {classification?.isAlert && <em>Alert</em>}
            {item.subject}
          </h4>
          {/* Raw snippet is italic to distinguish it from an LLM summary. */}
          {snippetText && <p style={summary ? undefined : { fontStyle: "italic" }}>{snippetText}</p>}
        </div>
      </a>
    </li>
  );
}

function GmailRailIcon() {
  // eslint-disable-next-line @next/next/no-img-element
  return <img src="/logos/gmail.png" alt="Gmail" width={24} height={20} className="pointer-events-none" draggable={false} />;
}

export const gmailModule: ModuleDescriptor = {
  type: "gmail",
  label: "Gmail inbox",
  defaultTitle: "Inbox",
  RailIcon: GmailRailIcon,
  Component: GmailModule,
};
