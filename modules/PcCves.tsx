"use client";

import { useEffect, useState, type ReactNode } from "react";
import { AppWindow, ArrowLeft, Cube, Package, ShieldCheck, ShieldWarning, TerminalWindow } from "@phosphor-icons/react";
import type { Cve, CveCounts, CveFix, CvePackage, PcCveReport, PcCves } from "@/lib/pcmonitor";

const count = new Intl.NumberFormat("en-US");

/** What you can act on yourself: Pro needs a subscription, "none" has no fix. */
const toFix = (c: CveCounts) => c.fixes.reboot + c.fixes.update + c.fixes.held;

/** What calls for attention. Older agents can't tell, so it's all of it. */
const isAlert = (c: CveCounts) => (c.urgent ?? toFix(c)) > 0;

const URGENT = "Urgent: it has a fix, and it is used in real attacks, likely to be soon, or serious in something others can reach.";

function explain(c: CveCounts, lines: string[]): string {
  return [
    `${count.format(c.total)} known CVEs, ${count.format(c.exploited)} used in real attacks.`,
    ...(c.urgent ? [URGENT] : []),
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

function programAdvice(c: CveCounts): string[] {
  return [
    c.fixes.update && `${count.format(c.fixes.update)} have a fix: update the program, or its dependencies if it’s yours.`,
    c.fixes.none && `${count.format(c.fixes.none)} have no known fix yet.`,
  ].filter((line): line is string => !!line);
}

const unchecked = (failed: number, what: string) => (failed ? [`${failed} ${what} couldn’t be checked.`] : []);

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

/** The items on the card, short enough for a small tile: what is urgent, then
 *  one line for all the rest. Whatever has nothing to do is left out. */
export function CveRows({ cves, onOpen }: { cves: PcCves; onOpen: () => void }) {
  if (!cves.software) {
    return (
      <li title={cves.error ?? undefined}>
        <ShieldWarning size={16} />
        <span>CVE check failed</span>
      </li>
    );
  }
  const { kernel, software, containers, programs, outdated } = cves;
  const groups = [
    kernel && { name: "Kernel", counts: kernel, lines: advice(kernel), Icon: ShieldWarning },
    { name: "System", counts: software, lines: advice(software), Icon: Package },
    containers && {
      name: "Docker",
      counts: containers,
      lines: [...imageAdvice(containers), ...unchecked(containers.failed, "images")],
      Icon: Cube,
    },
    programs && {
      name: "Apps",
      counts: programs,
      lines: [...programAdvice(programs), ...unchecked(programs.failed, "programs")],
      Icon: TerminalWindow,
    },
  ].filter((g) => !!g);
  const alerts = groups.filter((g) => isAlert(g.counts));
  const rest = groups
    .map((g) => ({ name: g.name, left: toFix(g.counts) - (g.counts.urgent ?? toFix(g.counts)) }))
    .filter((g) => g.left > 0);
  const left = rest.reduce((sum, g) => sum + g.left, 0);
  return (
    <>
      {alerts.map(({ name, counts, lines, Icon }) => (
        <li key={name} data-alert>
          <RowButton onOpen={onOpen} title={explain(counts, lines)}>
            <Icon size={16} />
            <span>
              {name}: {counts.urgent ? `${count.format(counts.urgent)} urgent` : `${count.format(toFix(counts))} to fix`}
            </span>
          </RowButton>
        </li>
      ))}
      {left > 0 && (
        <li>
          <RowButton
            onOpen={onOpen}
            title={[
              "CVEs with a fix that aren’t urgent.",
              ...rest.map((g) => `${g.name}: ${count.format(g.left)}`),
              "Click for the list.",
            ].join("\n")}
          >
            <ShieldCheck size={16} />
            <span>{count.format(left)} not urgent</span>
          </RowButton>
        </li>
      )}
      {!alerts.length && !left && (
        <li>
          <RowButton onOpen={onOpen} title="No known CVE here has a fix waiting. Click for the ones without a fix.">
            <ShieldCheck size={16} />
            <span>No CVEs to fix</span>
          </RowButton>
        </li>
      )}
      {!!outdated && (
        <li>
          <RowButton
            onOpen={onOpen}
            title="Programs from other repositories, such as Chrome or Docker, with a newer version waiting in apt. Click for the list."
          >
            <AppWindow size={16} />
            <span>{outdated} old {outdated === 1 ? "app" : "apps"}</span>
          </RowButton>
        </li>
      )}
    </>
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
              title={`System, ${count.format(report.software.packages)} packages`}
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
          {report.programs && report.programs.total > 0 && (
            <>
              <Summary
                title={`Apps running now, ${report.programs.programs.length} checked`}
                counts={report.programs}
                lines={[
                  ...programAdvice(report.programs),
                  "These are in the libraries each app carries. The app may not use the part that is flawed.",
                ]}
              />
              <ul>
                {report.programs.programs
                  .filter((p) => p.total > 0 || p.error)
                  .map((p) => (
                    <Row key={p.path} name={p.name} counts={p} cves={p.cves} fixLabel={FIX_LABEL}>
                      {p.error ? `Couldn’t check it: ${p.error}` : `${p.path}${p.exposed ? ". Others can reach it." : ""}`}
                    </Row>
                  ))}
              </ul>
            </>
          )}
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
                    {i.error ? `Couldn’t check it: ${i.error}` : `Running as ${i.containers.join(", ")}${i.exposed ? ". Others can reach it." : ""}`}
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
            A CVE is a known flaw, not a sign that someone got in. Programs that aren’t running, and most snaps, aren’t
            checked.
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
      {!!counts.urgent && (
        <p data-alert title={URGENT}>
          {count.format(counts.urgent)} urgent.
        </p>
      )}
      {counts.exploited > 0 && <p>{count.format(counts.exploited)} used in real attacks.</p>}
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
      {pkg.exposed && ". Others can reach it."}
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
    <li data-alert={!!counts.urgent || undefined}>
      <details>
        <summary>
          <strong>{name}</strong>
          <span>
            {!!counts.urgent && `${count.format(counts.urgent)} urgent of `}
            {count.format(counts.total)}
          </span>
        </summary>
        <p>{children}</p>
        <ol>
          {cves.map((c) => (
            <li key={c.id} data-alert={c.urgent || undefined}>
              <a href={cveUrl(c.id, distro)} target="_blank" rel="noreferrer">
                {c.id}
              </a>
              <span>
                {[c.urgent && "urgent", c.exploited && "in real attacks", !!c.epss && `${Math.round(c.epss * 100)}% likely in 30 days`, c.severity !== "unknown" && c.severity, fixLabel[c.fix]].filter(Boolean).join(", ")}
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
