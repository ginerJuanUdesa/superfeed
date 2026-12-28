"use client";

import { useEffect, useState, type ReactNode } from "react";
import { AppWindow, ArrowLeft, Cube, Package, ShieldCheck, ShieldWarning } from "@phosphor-icons/react";
import type { Cve, CveCounts, CveFix, CvePackage, PcCveReport, PcCves } from "@/lib/pcmonitor";

const count = new Intl.NumberFormat("en-US");

/** What you can act on yourself: Pro needs a subscription, "none" has no fix. */
const toFix = (c: CveCounts) => c.fixes.reboot + c.fixes.update + c.fixes.held;

function explain(c: CveCounts, lines: string[]): string {
  return [
    `${count.format(c.total)} known CVEs, ${count.format(c.exploited)} used in real attacks.`,
    ...lines,
    "Click for the list.",
  ].join("\n");
}

function imageAdvice(c: CveCounts): string[] {
  return [
    c.fixes.update && `${count.format(c.fixes.update)} have a fix: pull a newer image, or rebuild it if it’s yours.`,
    c.fixes.none && `${count.format(c.fixes.none)} have no known fix yet.`,
  ].filter((line): line is string => !!line);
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

/** The rows on the card. */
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
  const { kernel, software, containers, outdated } = cves;
  const rows = [
    kernel && { name: "Kernel", counts: kernel, lines: advice(kernel), Icon: toFix(kernel) ? ShieldWarning : ShieldCheck },
    { name: "Software", counts: software, lines: advice(software), Icon: Package },
    containers && {
      name: "Docker",
      counts: containers,
      lines: [...imageAdvice(containers), ...(containers.failed ? [`${containers.failed} images couldn’t be checked.`] : [])],
      Icon: Cube,
    },
  ].filter((r) => !!r);
  return (
    <ul className="pcm-specs pcm-cves">
      {rows.map(({ name, counts, lines, Icon }) => (
        <li key={name} data-exploited={counts.exploited > 0 || undefined}>
          <RowButton onOpen={onOpen} title={explain(counts, lines)}>
            <Icon size={16} />
            <span>
              {name}: {count.format(toFix(counts))}
              <em> CVEs</em> to fix
            </span>
          </RowButton>
        </li>
      ))}
      {!!outdated && (
        <li>
          <RowButton
            onOpen={onOpen}
            title="Programs from other repositories, such as Chrome or Docker, with a newer version waiting in apt. Click for the list."
          >
            <AppWindow size={16} />
            <span>
              Apps: {outdated} outdated
            </span>
          </RowButton>
        </li>
      )}
    </ul>
  );
}

function RowButton({ onOpen, title, children }: { onOpen: () => void; title: string; children: ReactNode }) {
  return (
    <button type="button" className="no-drag" onMouseDown={(e) => e.stopPropagation()} onClick={onOpen} title={title}>
      {children}
    </button>
  );
}

const FIX_LABEL: Record<CveFix, string> = {
  reboot: "reboot",
  update: "update",
  held: "blocked in apt",
  pro: "Ubuntu Pro",
  none: "no fix yet",
};

/** `distro` is undefined for containers, which run whatever they like. */
function cveUrl(id: string, distro: PcCves["distro"]): string {
  if (id.startsWith("GHSA-")) return `https://github.com/advisories/${id}`;
  if (!distro) return id.startsWith("CVE-") ? `https://www.cve.org/CVERecord?id=${id}` : `https://security-tracker.debian.org/tracker/${id}`;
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
          {report.kernel && <Summary title={`Kernel ${report.kernel.running}`} counts={report.kernel} lines={advice(report.kernel)} />}
          {report.software && (
            <Summary
              title={`Software, ${count.format(report.software.packages)} packages`}
              counts={report.software}
              lines={advice(report.software)}
            />
          )}
          <ul>
            {report.packages.map((p) => (
              <PackageRow key={p.package} pkg={p} distro={report.distro} />
            ))}
          </ul>
          {hidden > 0 && <p>And {count.format(hidden)} less urgent packages.</p>}
          {report.containers && report.containers.images.length > 0 && (
            <>
              <Summary
                title={`Docker, ${report.containers.images.length} running ${report.containers.images.length === 1 ? "image" : "images"}`}
                counts={report.containers}
                lines={imageAdvice(report.containers)}
              />
              <ul>
                {report.containers.images.map((i) => (
                  <Row key={i.image} name={i.image} counts={i} cves={i.cves} fixLabel={{ ...FIX_LABEL, update: "newer image" }}>
                    {i.error ? `Couldn’t check it: ${i.error}` : `Running as ${i.containers.join(", ")}`}
                  </Row>
                ))}
              </ul>
            </>
          )}
          {!!report.outdated?.length && (
            <>
              <section>
                <h4>Outdated apps from other repositories</h4>
                <p>Nobody publishes their CVEs per version, so all we know is that apt has a newer one.</p>
              </section>
              <ul>
                {report.outdated.map((o) => (
                  <li key={o.package} className="pcm-outdated" title={`From ${o.from}`}>
                    <strong>{o.package}</strong>
                    <span>
                      {o.version} → {o.available}
                    </span>
                  </li>
                ))}
              </ul>
            </>
          )}
          <p>
            A CVE is a known flaw, not a sign that someone got in. Snaps, and pip or npm packages outside containers,
            aren’t checked.
            {report.scannedAt &&
              ` Checked ${new Date(report.scannedAt).toLocaleString(undefined, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })}.`}
            {report.error && ` The last check failed: ${report.error}`}
          </p>
        </>
      )}
    </div>
  );
}

function Summary({ title, counts, lines }: { title: string; counts: CveCounts; lines: string[] }) {
  return (
    <section>
      <h4>{title}</h4>
      {counts.exploited > 0 && <p data-exploited>{count.format(counts.exploited)} used in real attacks.</p>}
      {lines.map((line) => (
        <p key={line}>{line}</p>
      ))}
      {counts.total === 0 && <p>No known CVEs.</p>}
    </section>
  );
}

function PackageRow({ pkg, distro }: { pkg: CvePackage; distro: PcCves["distro"] }) {
  return (
    <Row name={pkg.package} counts={pkg} cves={pkg.cves} fixLabel={FIX_LABEL} distro={distro}>
      {pkg.kernel ? "Running" : "Installed"} {pkg.version}
      {pkg.available && `, ${pkg.available} available`}
    </Row>
  );
}

/** One package or image that opens to its worst CVEs. */
function Row({
  name,
  counts,
  cves,
  fixLabel,
  distro,
  children,
}: {
  name: string;
  counts: CveCounts;
  cves: Cve[];
  fixLabel: Record<CveFix, string>;
  distro?: PcCves["distro"];
  children: ReactNode;
}) {
  const more = counts.total - cves.length;
  return (
    <li data-exploited={counts.exploited > 0 || undefined}>
      <details>
        <summary>
          <strong>{name}</strong>
          <span>
            {count.format(counts.total)}
            {counts.exploited > 0 && `, ${count.format(counts.exploited)} in real attacks`}
          </span>
        </summary>
        <p>{children}</p>
        <ol>
          {cves.map((c) => (
            <li key={c.id} data-exploited={c.exploited || undefined}>
              <a href={cveUrl(c.id, distro)} target="_blank" rel="noreferrer">
                {c.id}
              </a>
              <span>
                {[c.exploited && "in real attacks", c.severity !== "unknown" && c.severity, fixLabel[c.fix]].filter(Boolean).join(", ")}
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
