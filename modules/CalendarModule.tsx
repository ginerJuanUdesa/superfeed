"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { loadSettings } from "@/lib/settings";
import type { ModuleDescriptor, ModuleProps } from "./types";
import type { CalendarEvent } from "@/lib/calendar";
import { AccountChecks, CardMenu, ModuleShell } from "@/components/ModuleShell";
import "./skins/calendar.css";
import { useAutoRefresh } from "@/lib/useAutoRefresh";

const REFRESH_MS = 5 * 60 * 1000;

/** A pinned event is one whose summary carries a 📍. Google Calendar has no
 *  "pinned" flag — Juan encodes importance directly in the title. */
function isPinned(ev: CalendarEvent): boolean {
  return ev.summary.includes("📍");
}

/** Group key that reads like Google Calendar's day headers ("Today", "Tomorrow", "Wed, Aug 6"). */
function dayKey(iso: string): { key: string; label: string } {
  const d = new Date(iso);
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const target = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  const diffDays = Math.round((target.getTime() - today.getTime()) / 86400000);
  const key = target.toISOString().slice(0, 10);
  let label: string;
  if (diffDays === 0) label = "Today";
  else if (diffDays === 1) label = "Tomorrow";
  else if (diffDays > 0 && diffDays < 7)
    label = d.toLocaleDateString(undefined, { weekday: "long" });
  else
    label = d.toLocaleDateString(undefined, {
      weekday: "short",
      day: "numeric",
      month: "short",
    });
  return { key, label };
}

const CLOCK: Intl.DateTimeFormatOptions = { hour: "2-digit", minute: "2-digit", hour12: false };
const clock = (iso: string) => new Date(iso).toLocaleTimeString(undefined, CLOCK);

export default function CalendarModule({ module, onRemove, onUpdateConfig }: ModuleProps) {
  const configuredAccounts = useMemo(() => {
    const s = loadSettings();
    return s.gmailAccounts.map((a) => a.label.trim()).filter(Boolean);
  }, []);

  const selectedAccounts = useMemo(() => {
    const excludedRaw = module.config.excludedAccountLabels as string[] | undefined;
    const excluded = new Set(excludedRaw ?? []);
    return configuredAccounts.filter((l) => !excluded.has(l));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    JSON.stringify(module.config.excludedAccountLabels ?? null),
    JSON.stringify(configuredAccounts),
  ]);

  const [items, setItems] = useState<CalendarEvent[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadedAt, setLoadedAt] = useState(() => Date.now());
  const abortRef = useRef<AbortController | null>(null);

  const load = useCallback(async () => {
    const settings = loadSettings();
    const accounts = settings.gmailAccounts.filter(
      (a) => selectedAccounts.includes(a.label) && a.refreshToken
    );
    if (!accounts.length) {
      setError(null);
      setItems([]);
      return;
    }
    const missing = accounts.filter((a) => !a.clientId || !a.clientSecret);
    if (missing.length) {
      setError(`Missing OAuth client for: ${missing.map((m) => m.label).join(", ")}`);
      setItems([]);
      return;
    }

    abortRef.current?.abort();
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    setLoading(true);
    setError(null);
    try {
      const res = await fetch("/api/calendar/feed", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          accounts: accounts.map((a) => ({
            label: a.label,
            refreshToken: a.refreshToken,
            clientId: a.clientId,
            clientSecret: a.clientSecret,
          })),
        }),
        signal: ctrl.signal,
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
        throw new Error(body.error ?? `HTTP ${res.status}`);
      }
      const data = (await res.json()) as { items: CalendarEvent[] };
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
  }, [selectedAccounts]);

  useAutoRefresh(load, { intervalMs: REFRESH_MS });
  useEffect(() => () => abortRef.current?.abort(), []);

  const grouped = useMemo(() => {
    if (!items) return null;
    const out = new Map<string, { label: string; events: CalendarEvent[] }>();
    for (const ev of items) {
      const { key, label } = dayKey(ev.start);
      const bucket = out.get(key);
      if (bucket) bucket.events.push(ev);
      else out.set(key, { label, events: [ev] });
    }
    return [...out.entries()].map(([key, v]) => ({ key, ...v }));
  }, [items]);

  const todayKey = dayKey(new Date(loadedAt).toISOString()).key;
  const today = grouped?.find((g) => g.key === todayKey)?.events.length ?? 0;
  const now = new Date(loadedAt);

  return (
    <ModuleShell
      skin="cal"
      onRemove={() => onRemove(module.id)}
      actions={
        <CardMenu title="Configure module">
          {() => (
            <AccountChecks
              configured={configuredAccounts}
              selected={selectedAccounts}
              onChange={(nextAccounts) =>
                onUpdateConfig(module.id, {
                  ...module.config,
                  excludedAccountLabels: configuredAccounts.filter((l) => !nextAccounts.includes(l)),
                })
              }
            />
          )}
        </CardMenu>
      }
    >
      <header className="cal-head">
        <h3>{now.toLocaleDateString(undefined, { month: "long" })}</h3>
        <p>{!items ? (loading ? "Loading" : "") : today === 0 ? "Free today" : `${today} today`}</p>
      </header>
      <DayBar events={grouped?.find((g) => g.key === todayKey)?.events ?? []} now={loadedAt} />

      <div className="cal-agenda">
        {error && <p className="cal-note cal-error">{error}</p>}
        {grouped?.map((group) => {
          const day = new Date(group.events[0].start);
          return (
            <section key={group.key} data-today={group.key === todayKey || undefined}>
              <div className="cal-day" title={group.label}>
                {day.toLocaleDateString(undefined, { weekday: "short" })}
                <b>{day.getDate()}</b>
              </div>
              <ul>
                {group.events.map((ev) => (
                  <EventChip key={`${ev.account}:${ev.id}`} ev={ev} />
                ))}
              </ul>
            </section>
          );
        })}
        {items && items.length === 0 && !error && (
          <p className="cal-note">
            {configuredAccounts.length === 0
              ? "No accounts configured. Open Settings."
              : selectedAccounts.length === 0
              ? "No accounts selected. Open the menu to pick some."
              : "Nothing scheduled."}
          </p>
        )}
      </div>
    </ModuleShell>
  );
}

const HOUR_MS = 3_600_000;

/** Today at a glance: when it's busy, and where we are in it. Covers 8 to 22,
 *  stretched if something falls outside. */
function DayBar({ events, now }: { events: CalendarEvent[]; now: number }) {
  const midnight = new Date(now).setHours(0, 0, 0, 0);
  const hour = (iso: string) => Math.min(24, Math.max(0, (Date.parse(iso) - midnight) / HOUR_MS));
  const timed = events.filter((ev) => !ev.allDay).map((ev) => ({ ev, from: hour(ev.start), to: hour(ev.end) }));
  const nowHour = (now - midnight) / HOUR_MS;
  const start = Math.floor(Math.min(8, nowHour, ...timed.map((t) => t.from)));
  const end = Math.ceil(Math.max(22, nowHour, ...timed.map((t) => t.to)));
  const pct = (h: number) => `${((h - start) / (end - start)) * 100}%`;
  const ticks = [0, 4, 8, 12, 16, 20].filter((h) => h >= start && h < end);
  return (
    <div className="cal-bar" aria-hidden="true">
      <div>
        {timed.map(({ ev, from, to }) => (
          <i
            key={`${ev.account}:${ev.id}`}
            style={{ left: pct(from), width: pct(start + Math.max(to - from, 0.25)) }}
            title={`${clock(ev.start)} ${ev.summary}`}
          />
        ))}
        <u style={{ left: pct(nowHour) }} />
      </div>
      {ticks.map((h) => (
        <span key={h} style={{ left: pct(h) }}>
          {h}
        </span>
      ))}
    </div>
  );
}

/** Pinned events are solid, the rest are tinted. */
function EventChip({ ev }: { ev: CalendarEvent }) {
  const href =
    ev.htmlLink ||
    (ev.accountEmail
      ? `https://calendar.google.com/calendar/u/${encodeURIComponent(ev.accountEmail)}/r`
      : "https://calendar.google.com/calendar/r");
  return (
    <li>
      <a
        href={href}
        target="_blank"
        rel="noreferrer noopener"
        draggable={false}
        className="cal-chip"
        data-pinned={isPinned(ev) || undefined}
        title={ev.account}
      >
        <b>{ev.summary}</b>
        <span>
          {ev.allDay ? "All day" : `${clock(ev.start)} – ${clock(ev.end)}`}
          {ev.location && `, ${ev.location}`}
        </span>
      </a>
    </li>
  );
}

function CalendarRailIcon() {
  // eslint-disable-next-line @next/next/no-img-element
  return <img src="/logos/calendar.png" alt="Google Calendar" width={24} height={24} className="pointer-events-none" draggable={false} />;
}

export const calendarModule: ModuleDescriptor = {
  type: "calendar",
  label: "Google Calendar",
  defaultTitle: "Upcoming",
  RailIcon: CalendarRailIcon,
  Component: CalendarModule,
};
