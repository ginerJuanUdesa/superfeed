"use client";

import { useEffect, useState } from "react";
import { ArrowLeft, Package, ShieldCheck, ShieldWarning } from "@phosphor-icons/react";
import type { CveCounts, CveFix, CvePackage, PcCveReport, PcCves } from "@/lib/pcmonitor";

const count = new Intl.NumberFormat("en-US");

/** What you can act on yourself: Pro needs a subscription, "none" has no fix. */
const toFix = (c: CveCounts) => c.fixes.reboot + c.fixes.update + c.fixes.held;

function headline(c: CveCounts, kind: string): string {
  const n = toFix(c);
  return `${n ? count.format(n) : "No"} ${kind} ${n === 1 ? "CVE" : "CVEs"} to fix`;
}

function explain(c: CveCounts): string {
  return [
    `${count.format(c.total)} known CVEs, ${count.format(c.exploited)} used in real attacks.`,
    ...advice(c),
    "Click for the list.",
  ].join("\n");
}

function advice(c: CveCounts): string[] {
  const n = (f: CveFix) => count.format(c.fixes[f]);
  return [
    c.fixes.reboot && `${n("reboot")} go away with a reboot: the fix is already installed.`,
    c.fixes.update && `${n("update")} are fixed by updates waiting in apt.`,
    c.fixes.held && `${n("held")} have a fix that a pin or hold in apt is blocking.`,
    c.fixes.pro && `${n("pro")} are fixed only in Ubuntu Pro.`,
    c.fixes.none && `${n("none")} may affect it and have no known fix yet.`,
  ].filter((line): line is string => !!line);
}

/** The two rows on the card. */
export function CveRows({ cves, onOpen }: { cves: PcCves; onOpen: () => void }) {
  if (!cves.software) {
    return (
      <ul className="pcm-specs pcm-cves">
        <li title={cves.error ?? undefined}>
          <ShieldWarning size={16} />
          <span>Couldn’t check for CVEs</span>
        </li>
      </ul>
    );
  }
  const rows = [
    { kind: "kernel", counts: cves.kernel, Icon: cves.kernel && toFix(cves.kernel) ? ShieldWarning : ShieldCheck },
    { kind: "software", counts: cves.software, Icon: Package },
  ];
  return (
    <ul className="pcm-specs pcm-cves">
      {rows.map(
        ({ kind, counts, Icon }) =>
          counts && (
            <li key={kind} data-exploited={counts.exploited > 0 || undefined}>
              <button
                type="button"
                className="no-drag"
                onMouseDown={(e) => e.stopPropagation()}
                onClick={onOpen}
                title={explain(counts)}
              >
                <Icon size={16} />
                <span>{headline(counts, kind)}</span>
              </button>
            </li>
          )
      )}
    </ul>
  );
}

const FIX_LABEL: Record<CveFix, string> = {
  reboot: "reboot",
  update: "update",
  held: "blocked in apt",
  pro: "Ubuntu Pro",
  none: "no fix yet",
};

function cveUrl(id: string, distro: PcCves["distro"]): string {
  return distro === "ubuntu" ? `https://ubuntu.com/security/${id}` : `https://security-tracker.debian.org/tracker/${id}`;
}

/** The full list, in place of the card. */
export function CveList({ name, host, port, onClose }: { name: string; host: string; port: number; onClose: () => void }) {
  const [report, setReport] = useState<PcCveReport | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const ctrl = new AbortController();
    fetch(`/api/pcmonitor/cves?${new URLSearchParams({ host, port: String(port) })}`, { signal: ctrl.signal })
      .then(async (res) => {
        const data = (await res.json()) as PcCveReport & { error: string | null };
        if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
        setReport(data);
      })
      .catch((err: Error) => {
        if (err.name !== "AbortError") setError(err.message);
      });
    return () => ctrl.abort();
  }, [host, port]);

  const affected = report?.software ? report.software.packages + (report.kernel?.total ? 1 : 0) : 0;
  const hidden = report ? affected - report.packages.length : 0;

  return (
    <div className="pcm-list no-drag" onMouseDown={(e) => e.stopPropagation()}>
      <header>
        <button type="button" onClick={onClose} title="Back" aria-label="Back">
          <ArrowLeft size={16} />
        </button>
        <h3>CVEs on {name}</h3>
      </header>
      {error && <p>Couldn’t load the list: {error}</p>}
      {!report && !error && <p>Loading</p>}
      {report && (
        <>
          {report.kernel && <Summary title={`Kernel ${report.kernel.running}`} counts={report.kernel} />}
          {report.software && <Summary title={`Software, ${count.format(report.software.packages)} packages`} counts={report.software} />}
          <ul>
            {report.packages.map((p) => (
              <PackageRow key={p.package} pkg={p} distro={report.distro} />
            ))}
          </ul>
          {hidden > 0 && <p>And {count.format(hidden)} less urgent packages.</p>}
          <p>
            A CVE is a known flaw, not a sign that someone got in. Covers the distribution’s own packages: not Docker
            images, snaps, pip, npm or apps from other sources.
            {report.scannedAt &&
              ` Checked ${new Date(report.scannedAt).toLocaleString(undefined, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })}.`}
            {report.error && ` The last check failed: ${report.error}`}
          </p>
        </>
      )}
    </div>
  );
}

function Summary({ title, counts }: { title: string; counts: CveCounts }) {
  return (
    <section>
      <h4>{title}</h4>
      {counts.exploited > 0 && <p data-exploited>{count.format(counts.exploited)} used in real attacks.</p>}
      {advice(counts).map((line) => (
        <p key={line}>{line}</p>
      ))}
      {counts.total === 0 && <p>No known CVEs.</p>}
    </section>
  );
}

function PackageRow({ pkg, distro }: { pkg: CvePackage; distro: PcCves["distro"] }) {
  const more = pkg.total - pkg.cves.length;
  return (
    <li data-exploited={pkg.exploited > 0 || undefined}>
      <details>
        <summary>
          <strong>{pkg.package}</strong>
          <span>
            {count.format(pkg.total)}
            {pkg.exploited > 0 && `, ${count.format(pkg.exploited)} in real attacks`}
          </span>
        </summary>
        <p>
          {pkg.kernel ? "Running" : "Installed"} {pkg.version}
          {pkg.available && `, ${pkg.available} available`}
        </p>
        <ol>
          {pkg.cves.map((c) => (
            <li key={c.id} data-exploited={c.exploited || undefined}>
              <a href={cveUrl(c.id, distro)} target="_blank" rel="noreferrer">
                {c.id}
              </a>
              <span>
                {[c.exploited && "in real attacks", c.severity !== "unknown" && c.severity, FIX_LABEL[c.fix]].filter(Boolean).join(", ")}
              </span>
              {c.summary && <p>{c.summary}</p>}
            </li>
          ))}
        </ol>
        {more > 0 && <p>And {count.format(more)} more.</p>}
      </details>
    </li>
  );
}
