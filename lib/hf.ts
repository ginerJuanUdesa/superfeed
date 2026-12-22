import {
  selectHFItems,
  upsertHFItems,
  insertHFItemsIfAbsent,
  selectHFAccounts,
  upsertHFAccounts,
  selectHFItemsByAuthorKind,
  selectHFItemsByKeys,
  deleteHFItems,
  getKV,
  setKV,
  selectHFNthNewest,
  selectHFChecks,
  upsertHFChecks,
} from "./db";
import { hfModuleKinds, type ModuleInstance } from "./types";

export type HFKind = "model" | "dataset" | "space" | "paper";

const KIND_TO_API: Record<Exclude<HFKind, "paper">, string> = {
  model: "models",
  dataset: "datasets",
  space: "spaces",
};

export interface HFItem {
  id: string;
  name: string;
  author: string;
  kind: HFKind;
  description: string;
  pipeline?: string;
  tags?: string[];
  url: string;
  lastModified: string;
  downloads?: number;
  likes?: number;
  /** Last commit title — what actually changed in this update. */
  lastCommit?: string;
  /** Who pushed the last commit. */
  lastCommitBy?: string;
  /** True when the head commit is NOT part of the repo's initial release burst. */
  isUpdate?: boolean;
  /** Deduplicated commit titles after the initial release burst — what changed
   * since the first release. Populated for UPDATE items only. */
  updateCommits?: string[];
  createdAt?: string;
  /** When the weights/data last landed (the release moment), ISO. The feed dates
   * a RELEASE by this, not by lastModified — a trailing "add bib" doc commit
   * shouldn't make a model read as "released 2d ago" when it dropped 6d ago. */
  releaseDate?: string;
  /** True when this is a release of NEW weights on an already-existing repo
   * (weights changed long after creation) rather than a first drop — the card
   * says "re-released" instead of "released". */
  isReRelease?: boolean;
  /** Profile picture of the org/user that owns the repo — drives the card color. */
  avatarUrl?: string;
  /** Total parameter count from the safetensors index (models only). Fed to
   *  the summarizer so it states the real size instead of guessing one. */
  params?: number;
  /** `base_model` from the model card — what a finetune/quant is derived from. */
  baseModel?: string;
}

/** A followed account: the namespace releases are published under. */
export interface HFAccount {
  name: string;
  avatarUrl?: string;
}

const HF_BASE = "https://huggingface.co";

function headers(token?: string) {
  const h: Record<string, string> = { Accept: "application/json" };
  if (token) h.Authorization = `Bearer ${token}`;
  return h;
}

/** Longest we'll sleep on a 429 before giving up on that request. */
const MAX_RATE_LIMIT_WAIT_MS = 90_000;

/** One state per process: Next bundles this file separately for the scheduler
 *  and for the API route, and they must share the budget and the running sync. */
const shared = ((globalThis as unknown as { __sfHF?: HFState }).__sfHF ??= {
  blockedUntil: 0,
  spent: [],
  syncing: null,
});
interface HFState {
  /** No request leaves before this moment. HF's limit is per token (1000
   *  requests / 5 min), so one 429 means every request is about to get one. */
  blockedUntil: number;
  /** When each request of the current budget window was made. */
  spent: number[];
  syncing: Promise<void> | null;
}

/** Other tools share the token's quota. The sync may use this
 *  many requests per window, and stops early if HF says little is left. */
const BUDGET = 200;
const BUDGET_WINDOW_MS = 5 * 60_000;
const QUOTA_RESERVE = 300;

/** Wait for a free slot in the budget and for any block to pass. */
async function takeSlot(): Promise<void> {
  for (;;) {
    const now = Date.now();
    while (shared.spent.length && shared.spent[0] <= now - BUDGET_WINDOW_MS) shared.spent.shift();
    const blocked = shared.blockedUntil - now;
    const full = shared.spent.length >= BUDGET ? shared.spent[0] + BUDGET_WINDOW_MS - now : 0;
    const wait = Math.max(blocked, full);
    if (wait <= 0) {
      shared.spent.push(now);
      return;
    }
    await new Promise((r) => setTimeout(r, wait));
  }
}

/** HF reports the quota on every response: `"api";r=<remaining>;t=<seconds to
 *  reset>`. Back off before running into a 429. */
function heedQuota(res: Response) {
  const h = res.headers.get("ratelimit") ?? "";
  const left = /\br=(\d+)/.exec(h);
  const reset = /\bt=(\d+)/.exec(h);
  if (left && reset && Number(left[1]) < QUOTA_RESERVE) {
    shared.blockedUntil = Math.max(shared.blockedUntil, Date.now() + Number(reset[1]) * 1000 + 250);
  }
}

/** Fetch with retries for the two ways HF's API flakes:
 *  - network-level failures (undici's `TypeError: fetch failed`, timeouts,
 *    resets): one quick retry, which makes a single blip transparent;
 *  - HTTP 429: HF rate-limits bursts and says when to come back in
 *    `Retry-After`. We wait that long (capped) and try again, instead of
 *    handing the caller a 429 it would read as "no data".
 *  Rejects only if every attempt fails at the network level. */
async function fetchWithRetry(
  url: string,
  init: RequestInit,
  timeoutMs = 15_000
): Promise<Response> {
  let lastErr: unknown;
  for (let attempt = 0; attempt < 3; attempt++) {
    await takeSlot();
    let res: Response;
    try {
      res = await fetch(url, {
        ...init,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      lastErr = err;
      // Short backoff. Not exponential — a second attempt is usually enough,
      // and dragging the whole request out just makes the module feel slow.
      await new Promise((r) => setTimeout(r, 400));
      continue;
    }
    heedQuota(res);
    if (res.status !== 429 || attempt === 2) return res;
    const retryAfter = Number(res.headers.get("retry-after"));
    const waitMs = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 10_000;
    await res.body?.cancel();
    shared.blockedUntil = Math.max(shared.blockedUntil, Date.now() + waitMs + 250);
    await new Promise((r) => setTimeout(r, Math.min(waitMs + 250, MAX_RATE_LIMIT_WAIT_MS)));
  }
  throw lastErr;
}

/** Follow `Link: rel="next"` cursor pagination until exhausted. Never
 *  throws — a mid-pagination failure returns whatever pages we already
 *  collected, instead of tanking the whole feed. */
async function fetchAllPages(
  startUrl: string,
  token: string | undefined,
  maxPages = 10
): Promise<{ user?: string; name?: string; avatarUrl?: string }[]> {
  const out: { user?: string; name?: string; avatarUrl?: string }[] = [];
  let url: string | null = startUrl;
  for (let i = 0; i < maxPages && url; i++) {
    let res: Response;
    try {
      res = await fetchWithRetry(url, { headers: headers(token), cache: "no-store" });
    } catch {
      break;
    }
    if (!res.ok) break;
    try {
      out.push(
        ...((await res.json()) as { user?: string; name?: string; avatarUrl?: string }[])
      );
    } catch {
      break;
    }
    const link = res.headers.get("link") ?? "";
    const m = link.match(/<([^>]+)>;\s*rel="next"/);
    url = m ? m[1] : null;
  }
  return out;
}

/** Orgs the user is a member of — surfaced through the profile overview. */
async function fetchMemberOrgs(
  user: string,
  token: string | undefined
): Promise<{ user?: string; name?: string; avatarUrl?: string }[]> {
  const url = `${HF_BASE}/api/users/${encodeURIComponent(user)}/overview`;
  try {
    const res = await fetchWithRetry(url, { headers: headers(token), cache: "no-store" });
    if (!res.ok) return [];
    const data = (await res.json()) as {
      orgs?: { name?: string; avatarUrl?: string }[];
    };
    return data.orgs ?? [];
  } catch {
    return [];
  }
}

/**
 * Accounts whose activity should surface in the feed. Sources:
 * - `/following` (users you follow)
 * - `/following/orgs` (orgs you follow)
 * - `/overview` orgs of the main user (orgs you're a MEMBER of — includes
 *   private ones with a token)
 * - `/overview` orgs of each followed USER (so a commit by someone you follow
 *   into an org repo — e.g. mlabonne pushing to LiquidAI/... — still surfaces,
 *   which is how HF's own activity feed works)
 */
export async function fetchFollowing(user: string, token?: string): Promise<HFAccount[]> {
  const base = `${HF_BASE}/api/users/${encodeURIComponent(user)}`;
  const [users, followedOrgs, memberOrgs] = await Promise.all([
    fetchAllPages(`${base}/following`, token),
    fetchAllPages(`${base}/following/orgs`, token),
    fetchMemberOrgs(user, token),
  ]);
  const followedUserNames = users.map((r) => r.user ?? r.name ?? "").filter(Boolean);
  const followedUserOrgs = (
    await pool(
      followedUserNames.map((name) => () => fetchMemberOrgs(name, token)),
      12
    )
  ).flat();
  const merged = new Map<string, HFAccount>();
  for (const r of [...users, ...followedOrgs, ...memberOrgs, ...followedUserOrgs]) {
    const name = r.user ?? r.name ?? "";
    if (!name || merged.has(name)) continue;
    merged.set(name, {
      name,
      // default identicons come back as a site-relative path
      avatarUrl: r.avatarUrl?.startsWith("/") ? `${HF_BASE}${r.avatarUrl}` : r.avatarUrl,
    });
  }
  // Don't throw when this comes back empty — the caller UNIONs with the
  // persisted follow set, so a transient HF blip on the follow endpoints
  // shouldn't leave us with zero authors and drop the whole feed.
  return [...merged.values()];
}

/** An account's latest repos of a kind; null when HF couldn't tell, which must
 *  never be read as "it has none". */
async function fetchAuthorItems(
  author: string,
  kind: Exclude<HFKind, "paper">,
  token: string | undefined,
  limit: number
): Promise<HFItem[] | null> {
  const api = KIND_TO_API[kind];
  // For models, ask for the parameter count (safetensors) and card metadata
  // explicitly; `full=true` doesn't include them. `expand` replaces the
  // default field set, so every field read below is listed.
  const fields =
    kind === "model"
      ? MODEL_EXPAND.map((f) => `&expand[]=${f}`).join("")
      : "&full=true";
  const url = `${HF_BASE}/api/${api}?author=${encodeURIComponent(author)}&sort=lastModified&direction=-1&limit=${limit}${fields}`;
  let res: Response;
  try {
    res = await fetchWithRetry(url, { headers: headers(token), cache: "no-store" });
  } catch {
    return null;
  }
  if (!res.ok) return null;
  const raw = (await res.json()) as Array<{
    id: string;
    author?: string;
    lastModified?: string;
    createdAt?: string;
    description?: string;
    pipeline_tag?: string;
    tags?: string[];
    downloads?: number;
    likes?: number;
    cardData?: { pipeline_tag?: string; base_model?: string | string[] };
    safetensors?: { total?: number };
  }>;
  return raw.map((r) => {
    const [org, name] = r.id.includes("/") ? r.id.split("/", 2) : [r.author ?? author, r.id];
    const created = r.createdAt;
    const modified = r.lastModified ?? new Date(0).toISOString();
    return {
      id: r.id,
      name: name ?? r.id,
      author: org,
      kind,
      description: (r.description ?? "").trim(),
      pipeline: r.pipeline_tag ?? r.cardData?.pipeline_tag,
      tags: r.tags,
      url: `${HF_BASE}/${kind === "space" ? "spaces/" : kind === "dataset" ? "datasets/" : ""}${r.id}`,
      lastModified: modified,
      createdAt: created,
      // classified later by fetchFeed once we know `since`
      isUpdate: false,
      downloads: r.downloads,
      likes: r.likes,
      params: r.safetensors?.total || undefined,
      baseModel:
        (Array.isArray(r.cardData?.base_model) ? r.cardData.base_model[0] : r.cardData?.base_model) ||
        undefined,
    } satisfies HFItem;
  });
}

const MODEL_EXPAND = [
  "author",
  "lastModified",
  "createdAt",
  "pipeline_tag",
  "tags",
  "downloads",
  "likes",
  "cardData",
  "safetensors",
];

const COMMIT_PATH: Record<Exclude<HFKind, "paper">, string> = {
  model: "models",
  dataset: "datasets",
  space: "spaces",
};

interface CommitInfo {
  title?: string;
  by?: string;
  date?: string;
}

/**
 * Fetch recent commits — title/author of the head commit powers the UI, and
 * the timing of previous commits drives release-vs-update classification.
 * We ask for a handful so we can see whether the latest commit is part of an
 * initial-release burst (many commits clustered) or an isolated follow-up.
 */
async function fetchRecentCommits(
  item: HFItem,
  token: string | undefined
): Promise<CommitInfo[] | null> {
  if (item.kind === "paper") return [];
  const url = `${HF_BASE}/api/${COMMIT_PATH[item.kind]}/${item.id}/commits/main?limit=30`;
  try {
    const res = await fetchWithRetry(url, { headers: headers(token), cache: "no-store" }, 10_000);
    // null = "couldn't tell" (rate limit, outage), which the caller must not
    // confuse with a repo that genuinely has no commits.
    if (!res.ok) return null;
    const raw = (await res.json()) as Array<{
      title?: string;
      date?: string;
      authors?: { user?: string }[];
    }>;
    return raw.map((c) => ({
      title: c.title?.trim(),
      by: c.authors?.[0]?.user,
      date: c.date,
    }));
  } catch {
    return null;
  }
}

/* File extensions that ARE the release: model weights and the big binary data
 * artifacts a dataset ships. A repo "releases" when these first land; anything
 * committed afterwards (README/model-card/recipe polish, or a second weight
 * format added months later) is an UPDATE. This is only a secondary signal —
 * any LFS-tracked file counts as an artifact too, so a weight format we didn't
 * enumerate (e.g. NeMo's `.nemo`) is still caught. */
const ARTIFACT_EXT = new Set([
  ".safetensors", ".bin", ".gguf", ".ggml", ".pt", ".pth", ".ckpt", ".onnx",
  ".h5", ".msgpack", ".tflite", ".npz", ".pb", ".params", ".pdparams", ".model",
  ".pkl", ".nemo", ".parquet", ".arrow", // + dataset artifacts
]);

/** Titles for the scaffolding that lands with the initial release (empty repo
 * placeholder, first config/code push, the large-folder weight upload) — not
 * meaningful "what changed" entries for an update card. */
function isReleaseScaffoldTitle(title: string): boolean {
  const t = title.trim().toLowerCase();
  return (
    t === "init" ||
    t === "initial commit" ||
    t.startsWith("add files using upload-large-folder") ||
    t.startsWith("duplicate from")
  );
}

/**
 * When a repo last (re)shipped weights/data — the NEWEST commit that touched an
 * artifact file, read from the tree where every file carries the commit that
 * last modified it. Changing the weights is a release, even for an old model:
 * nvidia/canary-1b-v2 shipping a `.safetensors` a year after its original
 * `.nemo` is a re-release, not a doc update. So the release moment is the most
 * recent artifact touch; when the head commit is well past it, nothing but
 * docs/config has changed since → UPDATE. Any LFS file counts as an artifact
 * (that's how the `.nemo` gets seen). Returns ms, or null when the tree is
 * unreadable or holds no artifacts, in which case the caller falls back to the
 * commit-burst heuristic.
 */
async function fetchLatestArtifactDate(
  item: HFItem,
  token: string | undefined
): Promise<number | null> {
  if (item.kind === "paper") return null;
  const url = `${HF_BASE}/api/${COMMIT_PATH[item.kind]}/${item.id}/tree/main?recursive=true&expand=true`;
  try {
    const res = await fetchWithRetry(url, { headers: headers(token), cache: "no-store" }, 12_000);
    if (!res.ok) return null;
    const raw = (await res.json()) as Array<{
      type?: string;
      path?: string;
      lfs?: unknown;
      lastCommit?: { date?: string };
    }>;
    if (!Array.isArray(raw)) return null;
    const artifactDates: number[] = [];
    for (const e of raw) {
      if (e?.type !== "file") continue;
      const ts = e.lastCommit?.date ? Date.parse(e.lastCommit.date) : NaN;
      if (!Number.isFinite(ts)) continue;
      const path = (e.path ?? "").toLowerCase();
      const dot = path.lastIndexOf(".");
      const ext = dot >= 0 ? path.slice(dot) : "";
      if (ARTIFACT_EXT.has(ext) || e.lfs != null) artifactDates.push(ts);
    }
    return artifactDates.length ? Math.max(...artifactDates) : null;
  } catch {
    return null;
  }
}

async function fetchAuthorPapers(author: string, token: string | undefined): Promise<HFItem[] | null> {
  const url = `${HF_BASE}/api/users/${encodeURIComponent(author)}/papers`;
  let res: Response;
  try {
    res = await fetchWithRetry(url, { headers: headers(token), cache: "no-store" });
  } catch {
    return null;
  }
  if (!res.ok) return null;
  const raw = (await res.json()) as Array<{
    paper: { id: string; title: string; summary?: string; publishedAt?: string };
  }>;
  return raw.map((r) => ({
    id: r.paper.id,
    name: r.paper.title,
    author,
    kind: "paper" as const,
    description: (r.paper.summary ?? "").trim(),
    url: `${HF_BASE}/papers/${r.paper.id}`,
    lastModified: r.paper.publishedAt ?? new Date(0).toISOString(),
  }));
}

/** Run tasks with a bounded number of concurrent executions. */
async function pool<T>(tasks: (() => Promise<T>)[], concurrency: number): Promise<T[]> {
  const out: T[] = new Array(tasks.length);
  let cursor = 0;
  async function worker() {
    while (cursor < tasks.length) {
      const i = cursor++;
      try {
        out[i] = await tasks[i]();
      } catch {
        out[i] = [] as unknown as T;
      }
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(concurrency, tasks.length) }, () => worker())
  );
  return out;
}

/** The feed, straight from the database. Never talks to HF. */
export function readFeed(opts: {
  kinds: HFKind[];
  since?: string;
  maxItems?: number;
  /** Cursor for infinite scroll: return items strictly older than this ms. */
  beforeMs?: number;
}): HFItem[] {
  const rows = selectHFItems({
    kinds: opts.kinds,
    sinceMs: (opts.since && Date.parse(opts.since)) || undefined,
    beforeMs: opts.beforeMs || undefined,
    limit: opts.maxItems ?? 80,
  });
  return rows.map((r) => JSON.parse(r.itemJson) as HFItem);
}

/** The date the feed sorts and paginates by, matching what the card displays:
 *  a (re)release shows when its weights/data landed; an update shows its last
 *  commit. Keeping sort and display on the same clock is what stops a release
 *  with a trailing doc commit from jumping above genuinely newer items. */
function effectiveSortMs(it: HFItem): number {
  if (!it.isUpdate && it.releaseDate) {
    const rel = Date.parse(it.releaseDate);
    if (Number.isFinite(rel)) return rel;
  }
  return Date.parse(it.lastModified) || 0;
}

interface Check {
  author: string;
  kind: HFKind;
}

/** How many of the newest repos get the commit and tree lookups. */
const ENRICH_WINDOW = 80;
const PER_AUTHOR_LIMIT = 30;

/** Look at a few accounts and bring the database up to date with them.
 *  Returns when each account last did something (0 = nothing), or null for
 *  the ones HF didn't answer for. */
async function syncBatch(
  checks: Check[],
  opts: { token?: string; since?: string; kinds: HFKind[]; avatars: Map<string, string | undefined> }
): Promise<(number | null)[]> {
  const { token, since, kinds, avatars } = opts;
  const results = await pool(
    checks.map(({ author, kind }) => async () => {
      const items =
        kind === "paper"
          ? await fetchAuthorPapers(author, token)
          : await fetchAuthorItems(author, kind, token, PER_AUTHOR_LIMIT);
      return { author, kind, items, windowFull: (items?.length ?? 0) >= PER_AUTHOR_LIMIT };
    }),
    6
  );
  const flat = results.flatMap((r) => r?.items ?? []);

  // Reconcile with the DB: for every (author, kind) we just refreshed,
  // detect items that disappeared upstream and delete them so they stop
  // showing up in future reads. See the comment on selectHFItemsByAuthorKind.
  //
  // Papers are per-user profile listings and a single paper can be listed
  // under multiple co-authors we follow — we skip paper pruning here rather
  // than risk deleting a paper that another followed author still lists.
  const toDelete: { kind: string; id: string }[] = [];
  for (const r of results) {
    // No answer is not an empty answer: pruning on it would wipe the account.
    if (!r?.items || r.kind === "paper") continue;
    const seenIds = new Set(r.items.map((it) => it.id));
    const dbRows = selectHFItemsByAuthorKind(r.author, r.kind);
    if (r.windowFull) {
      // Only prune inside the visible window: anything with lastModified
      // >= min(response.lastModified) should have shown up in the response.
      // If it didn't, it was deleted upstream.
      let minMs = Infinity;
      for (const it of r.items) {
        const t = Date.parse(it.lastModified);
        if (t && t < minMs) minMs = t;
      }
      if (minMs !== Infinity) {
        for (const row of dbRows) {
          if (row.lastModified >= minMs && !seenIds.has(row.id)) {
            toDelete.push({ kind: r.kind, id: row.id });
          }
        }
      }
    } else {
      // Response wasn't full → we saw the author's whole inventory for
      // this kind. Anything in DB that isn't in the response is deleted.
      for (const row of dbRows) {
        if (!seenIds.has(row.id)) toDelete.push({ kind: r.kind, id: row.id });
      }
    }
  }
  if (toDelete.length) deleteHFItems(toDelete);

  const sinceMs = since ? Date.parse(since) : 0;
  const filtered = sinceMs
    ? flat.filter((it) => Date.parse(it.lastModified) >= sinceMs)
    : flat;

  filtered.sort((a, b) => Date.parse(b.lastModified) - Date.parse(a.lastModified));
  const dedup = new Map<string, HFItem>();
  for (const it of filtered) {
    const key = `${it.kind}:${it.id}`;
    if (!dedup.has(key)) dedup.set(key, it);
  }
  const allItems = [...dedup.values()];
  // Only repos that make the feed's first page get the expensive commit + tree
  // lookups and full release-vs-update classification. Older ones are still
  // PERSISTED below (insert-if-absent) so nothing followed is ever dropped just
  // because noisier accounts outrank it.
  const cutoff = selectHFNthNewest(ENRICH_WINDOW, kinds);
  const topN = allItems.filter((it, i) => i < ENRICH_WINDOW && Date.parse(it.lastModified) >= cutoff);
  const older = allItems.filter((it) => !topN.includes(it));

  // A repo whose lastModified hasn't moved since we last enriched it
  // has the same commits and tree, so reuse that classification instead of
  // spending two API calls on it again. Only changed or new repos are looked up.
  const stored = selectHFItemsByKeys(topN);
  const reused: HFItem[] = [];
  const items: HFItem[] = [];
  for (const it of topN) {
    const prev = stored.get(`${it.kind}:${it.id}`);
    const prevItem = prev ? (JSON.parse(prev.itemJson) as HFItem) : null;
    if (prevItem?.lastCommit && prevItem.lastModified === it.lastModified) {
      reused.push({
        ...it,
        lastCommit: prevItem.lastCommit,
        lastCommitBy: prevItem.lastCommitBy,
        isUpdate: prevItem.isUpdate,
        isReRelease: prevItem.isReRelease,
        releaseDate: prevItem.releaseDate,
        updateCommits: prevItem.updateCommits,
      });
    } else {
      items.push(it);
    }
  }

  // Only the items we actually return get a commit lookup.
  // Kept low on purpose: HF rate-limits bursts, and at 12-way concurrency a
  // run of ~80 repos (two lookups each) got almost every call 429'd.
  const ENRICH_CONCURRENCY = 4;
  const commits = await pool(
    items.map((it) => () => fetchRecentCommits(it, token)),
    ENRICH_CONCURRENCY
  );
  // …and a tree lookup, to date the release by when its weights/data last landed.
  const releaseDates = await pool(
    items.map((it) => () => fetchLatestArtifactDate(it, token)),
    ENRICH_CONCURRENCY
  );
  // Repos whose commit lookup failed this time. Classifying them from no data
  // would label any old repo a fresh "release" dated at its last edit, so they
  // keep whatever is already stored and only get a cheap placeholder if
  // they're brand new to us.
  const unenriched = new Set<HFItem>();

  // Classify RELEASE vs UPDATE by finding the repo's initial-release burst
  // and asking whether the head commit is still inside it.
  //
  // A "burst" is a run of commits with no gap larger than CLUSTER_GAP_MS.
  // The initial burst is the first such run, starting from the oldest commit
  // we can see. If the head commit is inside that first burst, this is still
  // the initial release (READMEs/shards/tokenizer landing over a day or two).
  // Anything after the first >12h gap is an UPDATE, no matter how many
  // subsequent commits cluster together.
  //
  // If our fetched window doesn't reach back to createdAt, the initial burst
  // is off-screen — so the head can't possibly be in it → UPDATE.
  //
  // For UPDATE items we also collect the commit titles that fall after the
  // initial burst (deduplicating consecutive repeats like "Update README.md"
  // × 5) so the UI can show what actually changed instead of the stale repo
  // description.
  // 24h absorbs day-after README polish / arXiv citation adds as part of the
  // initial release; real follow-up updates land days or weeks later.
  const CLUSTER_GAP_MS = 24 * 60 * 60 * 1000;
  // A repo whose head commit is still within this window of its creation counts
  // as a RELEASE regardless of what the head commit is: the whole repo just
  // dropped, and trailing "fix readme"/"add bib" commits on a days-old model
  // shouldn't demote it to an update and hide it from the releases view.
  const NEW_REPO_MS = 14 * 24 * 60 * 60 * 1000;
  const UPDATE_TITLES_CAP = 10;
  const COMMITS_LIMIT = 30;
  items.forEach((it, i) => {
    const fetched = commits[i];
    if (fetched === null) {
      unenriched.add(it);
      return;
    }
    const list = fetched ?? [];
    const head = list[0];
    it.lastCommit = head?.title;
    it.lastCommitBy = head?.by;
    it.avatarUrl = avatars.get(it.author);

    // Preferred signal: a (re)release is when the weights/data were last
    // touched. Changing the weights — including adding a new weight format to
    // an old model — is a release. It's only an UPDATE once the head commit is
    // more than a launch-day window past that last artifact change, i.e.
    // nothing but README/config/recipes has moved since. Fall through to the
    // commit-burst heuristic only when we couldn't read the tree.
    const releaseDate = releaseDates[i];
    const headDate = head ? Date.parse(head.date ?? "") : NaN;
    if (releaseDate != null && Number.isFinite(headDate)) {
      it.releaseDate = new Date(releaseDate).toISOString();
      // Fresh repo → release, no matter how late its head doc-commit lands.
      const createdMs = it.createdAt ? Date.parse(it.createdAt) : NaN;
      const repoIsFresh =
        Number.isFinite(createdMs) && headDate - createdMs <= NEW_REPO_MS;
      it.isUpdate = !repoIsFresh && headDate - releaseDate > CLUSTER_GAP_MS;
      // A release on a non-fresh repo means new weights landed on a model that
      // already existed → re-release, not a first drop.
      it.isReRelease = !it.isUpdate && !repoIsFresh;
      if (it.isUpdate) {
        const chrono = [...list].reverse(); // oldest → newest
        const titles: string[] = [];
        for (let j = chrono.length - 1; j >= 0; j--) {
          const c = chrono[j];
          if (!(Date.parse(c.date ?? "") > releaseDate)) continue;
          const t = c.title?.trim();
          if (!t) continue;
          // Weights land first via the large-folder uploader, then the initial
          // config/code lands under "init"/"initial commit" a beat later — that
          // scaffolding is part of the release, not a change worth listing.
          if (isReleaseScaffoldTitle(t)) continue;
          if (titles.length && titles[titles.length - 1] === t) continue;
          titles.push(t);
          if (titles.length >= UPDATE_TITLES_CAP) break;
        }
        it.updateCommits = titles;
      }
      return;
    }

    // A repo created via HF's "Duplicate" button gets a synthetic
    // "Duplicate from <source>" commit — it isn't user-authored content,
    // and (crucially) the underlying weights/data ALREADY existed publicly
    // in the source repo. So a private mirror of a public model isn't a
    // NEW release from the follower's POV. Any real commit the user makes
    // after the duplicate is a genuine edit → UPDATE.
    const isDupScaffold = (t: string | undefined) =>
      (t?.trim().toLowerCase() ?? "").startsWith("duplicate from");

    if (list.length === 0) {
      it.isUpdate = false;
      return;
    }
    if (list.length === 1) {
      // A lone "Duplicate from" is a re-hosting, not a release. Anything
      // else that stands alone is the repo's actual first commit → release.
      it.isUpdate = isDupScaffold(list[0].title);
      return;
    }

    // Commits arrive newest-first; walk chronologically to find the end of
    // the initial burst (index in `chrono` of the last commit still inside it).
    // HF auto-creates an "initial commit" (empty placeholder) at repo creation
    // time — the real release lands days later. Skip that placeholder when it's
    // isolated from the rest, so the burst starts at the real first push.
    const chrono = [...list].reverse();
    let burstStart = 0;
    if (
      chrono.length >= 2 &&
      chrono[0].title?.trim().toLowerCase() === "initial commit"
    ) {
      const first = Date.parse(chrono[0].date ?? "");
      const second = Date.parse(chrono[1].date ?? "");
      if (
        Number.isFinite(first) &&
        Number.isFinite(second) &&
        second - first > CLUSTER_GAP_MS
      ) {
        burstStart = 1;
      }
    }

    // If the (post-"initial commit") first commit is a "Duplicate from"
    // scaffold, treat the initial burst as empty — the release moment
    // belongs to the source repo, not to this mirror. Every real user
    // commit becomes an update.
    if (chrono.length > burstStart && isDupScaffold(chrono[burstStart].title)) {
      const postDupCommits = chrono.slice(burstStart + 1);
      const titles: string[] = [];
      for (let j = postDupCommits.length - 1; j >= 0; j--) {
        const t = postDupCommits[j].title?.trim();
        if (!t) continue;
        if (titles.length && titles[titles.length - 1] === t) continue;
        titles.push(t);
        if (titles.length >= UPDATE_TITLES_CAP) break;
      }
      it.isUpdate = true;
      it.updateCommits = titles;
      return;
    }
    let initialBurstEnd = burstStart;
    for (let j = burstStart + 1; j < chrono.length; j++) {
      const prev = Date.parse(chrono[j - 1].date ?? "");
      const cur = Date.parse(chrono[j].date ?? "");
      if (!Number.isFinite(prev) || !Number.isFinite(cur)) break;
      if (cur - prev > CLUSTER_GAP_MS) break;
      initialBurstEnd = j;
    }

    // Only check "initial burst off-screen" when we hit the fetch limit —
    // if we got fewer commits than we asked for, we have the entire history
    // and the oldest fetched commit IS the repo's very first commit (even
    // when it's dated well after createdAt — authors sometimes create the
    // repo and start pushing days later).
    const oldestDate = Date.parse(chrono[0].date ?? "");
    const createdDate = it.createdAt ? Date.parse(it.createdAt) : NaN;
    const initialBurstOffscreen =
      list.length >= COMMITS_LIMIT &&
      Number.isFinite(oldestDate) &&
      Number.isFinite(createdDate) &&
      oldestDate - createdDate > CLUSTER_GAP_MS;

    const headInInitialBurst =
      !initialBurstOffscreen && initialBurstEnd === chrono.length - 1;
    it.isUpdate = !headInInitialBurst;

    if (it.isUpdate) {
      // Commits after the initial burst, newest-first, deduped for consecutive
      // identical titles. If the initial burst is off-screen, everything we
      // fetched is post-release.
      const postBurst = initialBurstOffscreen
        ? chrono
        : chrono.slice(initialBurstEnd + 1);
      const titles: string[] = [];
      for (let j = postBurst.length - 1; j >= 0; j--) {
        const t = postBurst[j].title?.trim();
        if (!t) continue;
        if (titles.length && titles[titles.length - 1] === t) continue;
        titles.push(t);
        if (titles.length >= UPDATE_TITLES_CAP) break;
      }
      it.updateCommits = titles;
    }
  });

  // Persist everything we successfully classified. `upsertHFItems` merges
  // by (kind, id): if we failed to fetch author X, X's items simply
  // don't appear in `items` and their existing DB rows are untouched.
  for (const it of reused) it.avatarUrl = avatars.get(it.author);
  upsertHFItems(
    [...reused, ...items.filter((it) => !unenriched.has(it))].map((it) => ({
      kind: it.kind,
      id: it.id,
      lastModified: Date.parse(it.lastModified) || 0,
      sortMs: effectiveSortMs(it),
      isUpdate: !!it.isUpdate,
      itemJson: JSON.stringify(it),
    }))
  );

  // The long tail past the enrichment window, plus the repos whose lookups
  // failed above: persist WITHOUT a commit/tree
  // lookup so we never lose a followed repo, and insert-if-absent so we never
  // downgrade a row that is already enriched. Classification here is a
  // cheap heuristic (no HTTP): a repo whose last change is well after creation
  // is an update, otherwise a release. These rows still surface via scroll and
  // get upgraded to full classification if a later change pulls them into the
  // top-N window.
  const rest = [...unenriched, ...older];
  if (rest.length) {
    for (const it of rest) {
      it.avatarUrl = avatars.get(it.author);
      const created = it.createdAt ? Date.parse(it.createdAt) : NaN;
      const modified = Date.parse(it.lastModified);
      it.isUpdate =
        Number.isFinite(created) && Number.isFinite(modified)
          ? modified - created > CLUSTER_GAP_MS
          : false;
    }
    insertHFItemsIfAbsent(
      rest.map((it) => ({
        kind: it.kind,
        id: it.id,
        lastModified: Date.parse(it.lastModified) || 0,
        sortMs: effectiveSortMs(it),
        isUpdate: !!it.isUpdate,
        itemJson: JSON.stringify(it),
      }))
    );
  }

  return results.map((r) =>
    r?.items ? Math.max(0, ...r.items.map((it) => Date.parse(it.lastModified) || 0)) : null
  );
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** How long until an account is worth another look, by how recently it did
 *  something. Most followed accounts go months without publishing. */
function checkInterval(lastActiveMs: number): number {
  const quiet = Date.now() - lastActiveMs;
  if (quiet < 3 * DAY) return 30 * MINUTE;
  if (quiet < 30 * DAY) return 2 * HOUR;
  return 4 * HOUR;
}
/** Spread checks out so they don't all come due in the same minute. */
const jitter = (ms: number) => ms * (0.85 + Math.random() * 0.3);

const RETRY_MS = 15 * MINUTE;
/** The follow list costs a request per followed user, and rarely changes. */
const FOLLOW_TTL_MS = DAY;
const FOLLOW_KEY = "hf_follow_sync";
const BATCH = 40;

async function followedAccounts(user: string, token?: string): Promise<Map<string, string | undefined>> {
  const avatars = new Map<string, string | undefined>();
  const last = getKV<{ user: string; at: number }>(FOLLOW_KEY);
  if (last?.user !== user || Date.now() - last.at > FOLLOW_TTL_MS) {
    const following = await fetchFollowing(user, token);
    for (const a of following) avatars.set(a.name, a.avatarUrl);
    // Merged with what's stored, so a flaky answer can't lose accounts.
    upsertHFAccounts(following);
    if (following.length) setKV(FOLLOW_KEY, { user, at: Date.now() });
  }
  for (const a of selectHFAccounts()) {
    if (!avatars.has(a.name)) avatars.set(a.name, a.avatarUrl ?? undefined);
  }
  return avatars;
}

/**
 * Bring the database up to date with Hugging Face, asking only for what's due.
 * Called on a timer from instrumentation.ts; overlapping calls share one run.
 * No-op until the app has an HF username and a module that shows something.
 */
export function syncHF(): Promise<void> {
  shared.syncing ??= runSync().finally(() => {
    shared.syncing = null;
  });
  return shared.syncing;
}

/** Start syncing right away on a board that has never done it. */
export function ensureFirstSync(): void {
  if (shared.syncing || getKV(FOLLOW_KEY) || selectHFAccounts().length) return;
  syncHF().catch((err) => console.error("[hf] first sync failed:", err));
}

async function runSync(): Promise<void> {
  const settings = getKV<{ hfUsername?: string; hfToken?: string; startDate?: string }>("settings");
  const user = settings?.hfUsername?.trim();
  if (!user) return;
  const token = settings?.hfToken?.trim() || undefined;

  const grid = getKV<{ modules?: ModuleInstance[] }>("grid");
  const kinds = [
    ...new Set(
      (grid?.modules ?? [])
        .filter((m) => m.type === "hf")
        .flatMap((m) => {
          const k = hfModuleKinds(m.config);
          return [...k.releaseKinds, ...k.updateKinds];
        })
    ),
  ];
  if (!kinds.length) return;

  const avatars = await followedAccounts(user, token);
  const checks = selectHFChecks();
  // A database filled before the schedule existed is already up to date:
  // ease into it instead of asking for every account at once.
  if (checks.size === 0) {
    const seeded: { author: string; kind: string; nextAt: number }[] = [];
    for (const author of avatars.keys()) {
      for (const kind of kinds) {
        const last = Math.max(0, ...selectHFItemsByAuthorKind(author, kind).map((r) => r.lastModified));
        if (last) seeded.push({ author, kind, nextAt: Date.now() + Math.random() * checkInterval(last) });
      }
    }
    upsertHFChecks(seeded);
    for (const c of seeded) checks.set(`${c.kind}:${c.author}`, c.nextAt);
  }

  const now = Date.now();
  const dueAt = (c: Check) => checks.get(`${c.kind}:${c.author}`) ?? 0;
  const due = [...avatars.keys()]
    .flatMap((author) => kinds.map((kind): Check => ({ author, kind })))
    .filter((c) => dueAt(c) <= now)
    .sort((a, b) => dueAt(a) - dueAt(b));

  // In batches, saving after each: what's done stays done if we're restarted.
  for (let i = 0; i < due.length; i += BATCH) {
    const batch = due.slice(i, i + BATCH);
    const active = await syncBatch(batch, { token, since: settings?.startDate, kinds, avatars });
    upsertHFChecks(
      batch.map((c, k) => {
        const last = active[k];
        return { ...c, nextAt: Date.now() + (last === null ? RETRY_MS : jitter(checkInterval(last))) };
      })
    );
  }
}
