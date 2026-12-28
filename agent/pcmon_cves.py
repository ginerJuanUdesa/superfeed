#!/usr/bin/env python3
"""Known vulnerabilities (CVEs) in this machine's running kernel and packages.

Downloads the distribution's own security feed and compares it with what dpkg
says is installed, on this machine: the package list never leaves it. The
distribution's feed is used, not upstream version ranges, because Debian and
Ubuntu backport fixes without changing the upstream version.

  - Ubuntu: Canonical's OVAL CVE feed. For kernels it only lists CVEs that
    already have a fix.
  - Debian and Raspberry Pi OS: the security tracker's debsecan feed. It rarely
    carries a severity.
  - CISA's Known Exploited Vulnerabilities catalog marks the ones attackers are
    using.

Only packages the distribution maintains are covered: not Chrome, Docker, the
NVIDIA driver, snaps, containers, pip or npm. Standard library only.

    pcmon_cves.py --cache DIR --out FILE
"""

import argparse
import bz2
import html
import json
import os
import platform
import re
import subprocess
import urllib.error
import urllib.request
import zlib
from datetime import datetime, timezone
from email.utils import formatdate, parsedate_to_datetime
from functools import cmp_to_key, lru_cache, partial

UBUNTU_FEED = "https://security-metadata.canonical.com/oval/com.ubuntu.{}.cve.oval.xml.bz2"
DEBIAN_FEED = "https://security-tracker.debian.org/tracker/debsecan/release/1/{}"
KEV_FEED = "https://www.cisa.gov/sites/default/files/feeds/known_exploited_vulnerabilities.json"

SEVERITIES = ["critical", "high", "medium", "low", "negligible", "unknown"]
# How each one gets fixed. "held": the repository has the fix but a pin or hold
# keeps apt from installing it. "none": no update carries it yet.
FIXES = ["reboot", "update", "held", "pro", "none"]
# Listed individually; the counts cover all of them.
PACKAGES_LISTED = 80
CVES_PER_PACKAGE = 8


# --------------------------------------------------------------------------
# dpkg
# --------------------------------------------------------------------------

def _order(c):
    if c == "~":
        return -1
    if c.isalpha():
        return ord(c)
    return ord(c) + 256


def _compare_part(a, b):
    while a or b:
        ta, tb = re.match(r"\D*", a).group(), re.match(r"\D*", b).group()
        a, b = a[len(ta):], b[len(tb):]
        for i in range(max(len(ta), len(tb))):
            x = _order(ta[i]) if i < len(ta) else 0
            y = _order(tb[i]) if i < len(tb) else 0
            if x != y:
                return -1 if x < y else 1
        na, nb = re.match(r"\d*", a).group(), re.match(r"\d*", b).group()
        a, b = a[len(na):], b[len(nb):]
        x, y = int(na or 0), int(nb or 0)
        if x != y:
            return -1 if x < y else 1
    return 0


@lru_cache(maxsize=None)
def compare(a, b):
    """dpkg's version ordering: negative when a is older than b."""
    def split(v):
        epoch, colon, rest = v.partition(":")
        if not colon:
            epoch, rest = "0", v
        upstream, dash, revision = rest.rpartition("-")
        return int(epoch), (upstream if dash else rest), (revision if dash else "")

    ea, ua, ra = split(a)
    eb, ub, rb = split(b)
    if ea != eb:
        return -1 if ea < eb else 1
    return _compare_part(ua, ub) or _compare_part(ra, rb)


oldest_first = cmp_to_key(compare)


def apt_versions(names):
    """{package: (version apt would install, newest version it knows of)}"""
    if not names:
        return {}
    out = subprocess.run(
        ["apt-cache", "policy", *sorted(names)],
        capture_output=True, text=True, env={**os.environ, "LC_ALL": "C"},
    ).stdout
    found = {}
    for block in re.split(r"\n(?=\S)", out):
        name = block.split(":\n", 1)[0]
        candidate = re.search(r"^  Candidate: (\S+)", block, re.M)
        known = re.findall(r"^ (?:\*\*\*|   ) (\S+) -?\d+$", block, re.M)
        if candidate and known:
            installable = None if candidate[1] == "(none)" else candidate[1]
            found[name] = (installable, max(known, key=oldest_first))
    return found


def installed():
    """[(binary, source, source version)] of every installed package."""
    out = subprocess.run(
        ["dpkg-query", "-W", "-f", "${db:Status-Status}\t${Package}\t${source:Package}\t${source:Version}\n"],
        capture_output=True, text=True, check=True,
    ).stdout
    rows = [line.split("\t") for line in out.splitlines()]
    return [(b, s, v) for status, b, s, v in rows if status == "installed"]


def kernels(packages):
    """(source, running version, newest installed version) of the kernel."""
    # Ubuntu's signed images are built from linux-signed*, the feed says linux*.
    images = {b: (re.sub(r"^linux-signed", "linux", s), v) for b, s, v in packages if re.match(r"linux-image-(unsigned-)?\d", b)}
    release = platform.release()
    running = images.get(f"linux-image-{release}") or images.get(f"linux-image-unsigned-{release}")
    if not running:
        return None
    source, version = running
    flavour = release.rsplit("-", 1)[-1]
    newest = max((v for b, (s, v) in images.items() if s == source and b.endswith("-" + flavour)), key=oldest_first)
    return source, version, newest


# --------------------------------------------------------------------------
# Feeds
# --------------------------------------------------------------------------

def fetch(url, cache):
    """Download into the cache unless the copy there is still current. Falls
    back to that copy when the site can't be reached."""
    path = os.path.join(cache, url.rsplit("/", 1)[-1])
    headers = {"User-Agent": "pcmon"}
    if os.path.exists(path):
        headers["If-Modified-Since"] = formatdate(os.path.getmtime(path), usegmt=True)
    try:
        with urllib.request.urlopen(urllib.request.Request(url, headers=headers), timeout=60) as res:
            with open(path + ".tmp", "wb") as f:
                while chunk := res.read(1 << 16):
                    f.write(chunk)
            modified = res.headers.get("Last-Modified")
        if modified:
            at = parsedate_to_datetime(modified).timestamp()
            os.utime(path + ".tmp", (at, at))
        os.replace(path + ".tmp", path)
    except urllib.error.HTTPError as e:
        if e.code != 304 and not os.path.exists(path):
            raise
    except OSError:
        if not os.path.exists(path):
            raise
    return path


def exploited_ids(cache):
    with open(fetch(KEV_FEED, cache), encoding="utf-8") as f:
        return {v["cveID"] for v in json.load(f)["vulnerabilities"]}


def ubuntu_findings(path, sources, kernel):
    """Yields (package, cve, severity, summary, fixed version, needs Pro,
    test for whether a given version has the fix)."""
    def at_least(fixed):
        return lambda v: compare(v, fixed) >= 0

    fixed_re = re.compile(r'comment="(\S+) source package in (esm-\w+/)?\S+, is affected and has been fixed \(note: \'([^\']+)\'\)')
    open_re = re.compile(r'comment="(\S+) source package in (esm-\w+/)?\S+, might be affected')
    kernel_re = re.compile(r"comment=\"'(\S+)' kernel in \S+ was vulnerable but has been fixed \(note: '([^']+)'\)")
    cve = severity = summary = None
    with bz2.open(path, "rt", encoding="utf-8") as f:
        for line in f:
            if "<criterion " in line:
                if " running?" in line:
                    continue
                m = kernel_re.search(line)
                if m:
                    if kernel and m[1] == kernel[0] and compare(kernel[1], m[2]) < 0:
                        yield m[1], cve, severity, summary, m[2], False, at_least(m[2])
                    continue
                m = fixed_re.search(line)
                if m:
                    if m[1] in sources and compare(sources[m[1]], m[3]) < 0:
                        yield m[1], cve, severity, summary, m[3], bool(m[2]), at_least(m[3])
                    continue
                m = open_re.search(line)
                if m and m[1] in sources:
                    yield m[1], cve, severity, summary, None, False, None
            elif "<definition " in line:
                cve = severity = summary = None
            elif "<description>" in line:
                summary = html.unescape(line.split("<description>", 1)[1].split("</description>")[0])
            elif "<cve " in line:
                m = re.search(r'priority="(\w+)".*>([^<]+)</cve>', line)
                if m:
                    severity, cve = m[1], m[2]
            elif "</definitions>" in line:
                return


def debian_base(version, like):
    """The Debian version a Raspberry Pi OS rebuild comes from, so it can be
    compared with `like`: 1:142.0-1+rpt1 -> 142.0-1. The rebuilds append +rptN
    and sometimes raise the epoch, which would make them look newer than any
    Debian fix."""
    if "+rpt" not in version:
        return version
    version = re.sub(r"\+rpt\d*", "", version).split(":", 1)[-1]
    epoch, colon, _ = like.partition(":")
    return f"{epoch}:{version}" if colon else version


def debian_has(version, unstable, others):
    """Whether `version` is free of a CVE, by debsecan's own rule."""
    return any(debian_base(version, o) == o for o in others) or bool(
        unstable and compare(debian_base(version, unstable), unstable) >= 0
    )


def debian_kernel_target(version, unstable, others):
    """The oldest kernel without the CVE in the same series. The feed only
    knows Debian's own builds, so a Raspberry Pi kernel has to be placed by its
    upstream version instead of looked up."""
    series = ".".join(debian_base(version, "").split(".")[:2]) + "."
    same = [v for v in others if v.startswith(series)]
    return min(same, key=oldest_first) if same else unstable


def debian_findings(path, sources, binaries, kernel):
    with open(path, "rb") as f:
        lines = iter(zlib.decompress(f.read()).decode("utf-8", "replace").split("\n"))
    next(lines)  # VERSION 1
    names = []
    for line in lines:
        if not line:
            break
        cve, _, summary = line.split(",", 2)
        names.append((cve, summary))
    urgency = {"H": "high", "M": "medium", "L": "low"}
    for line in lines:
        if not line:
            break
        package, index, flags, unstable, others = line.split(",", 4)
        is_kernel = bool(kernel) and package == kernel[0]
        version = kernel[1] if is_kernel else (binaries if flags[0] == "B" else sources).get(package)
        if version is None:
            continue
        others = others.split()
        if is_kernel:
            unstable, others = debian_kernel_target(version, unstable, others), []
        if debian_has(version, unstable, others):
            continue
        newer = [v for v in others if compare(v, debian_base(version, v)) > 0]
        fixed = min(newer, key=oldest_first) if newer else unstable or None
        cve, summary = names[int(index)]
        yield (package, cve, urgency.get(flags[1], "unknown"), summary, fixed, False,
               partial(debian_has, unstable=unstable, others=others) if fixed else None)


# --------------------------------------------------------------------------
# Report
# --------------------------------------------------------------------------

def rank(c):
    return (not c["exploited"], SEVERITIES.index(c["severity"]), FIXES.index(c["fix"]), c["id"])


def summarize(cves):
    return {
        "total": len(cves),
        "exploited": sum(c["exploited"] for c in cves),
        "critical": sum(c["severity"] == "critical" for c in cves),
        "high": sum(c["severity"] == "high" for c in cves),
        "fixes": {f: sum(c["fix"] == f for c in cves) for f in FIXES},
    }


def scan(cache):
    release = {}
    with open("/etc/os-release") as f:
        for line in f:
            k, _, v = line.strip().partition("=")
            release[k] = v.strip('"')
    distro, codename = release.get("ID"), release.get("VERSION_CODENAME")

    packages = installed()
    kernel = kernels(packages)
    sources, binaries, binary_of = {}, {}, {}
    for binary, source, version in packages:
        binaries[binary] = version
        # Headers and old images aren't running code: the kernel is judged by
        # the version that is booted, not by what is on disk.
        if re.match(r"linux(-signed.*|-hwe.*)?$", source):
            continue
        if source not in sources or compare(version, sources[source]) < 0:
            sources[source], binary_of[source] = version, binary

    if distro == "ubuntu":
        feed = fetch(UBUNTU_FEED.format(codename), cache)
        findings = ubuntu_findings(feed, sources, kernel)
    elif distro in ("debian", "raspbian"):
        feed = fetch(DEBIAN_FEED.format(codename), cache)
        findings = debian_findings(feed, sources, binaries, kernel)
    else:
        raise RuntimeError(f"no security feed for {release.get('PRETTY_NAME', distro)}")
    exploited = exploited_ids(cache)

    findings = list(findings)
    # What apt could install today for every package that needs a fix.
    metas = {b for b, _, _ in packages if re.match(r"linux-image-(?!unsigned-)\D", b)}
    apt = apt_versions(metas | {binary_of.get(f[0], f[0]) for f in findings})

    def available(package, version, is_kernel):
        """The newer version apt would install, if there is one."""
        names = metas if is_kernel else [binary_of.get(package, package)]
        newer = [apt[n][0] for n in names if n in apt and apt[n][0] and compare(apt[n][0], version) > 0]
        return max(newer, key=oldest_first, default=None)

    def how(package, fixed_by, pro):
        if not fixed_by:
            return "none"
        if pro:
            return "pro"
        is_kernel = bool(kernel) and package == kernel[0]
        if is_kernel and fixed_by(kernel[2]):
            return "reboot"
        names = metas if is_kernel else [binary_of.get(package, package)]
        options = [apt[n] for n in names if n in apt]
        if any(installable and fixed_by(installable) for installable, _ in options):
            return "update"
        return "held" if any(fixed_by(newest) for _, newest in options) else "none"

    found = {}
    for package, cve, severity, summary, fixed, pro, fixed_by in findings:
        summary = " ".join((summary or "").split())
        found.setdefault(package, {})[cve] = {
            "id": cve,
            "severity": severity if severity in SEVERITIES else "unknown",
            "exploited": cve in exploited,
            "fix": how(package, fixed_by, pro),
            "fixedIn": fixed,
            "summary": summary if len(summary) <= 160 else summary[:159].rstrip() + "…",
        }

    groups, software = [], {}
    for package, by_id in found.items():
        is_kernel = bool(kernel) and package == kernel[0]
        cves = sorted(by_id.values(), key=rank)
        version = kernel[1] if is_kernel else sources.get(package) or binaries.get(package)
        groups.append({
            "package": package,
            "kernel": is_kernel,
            "version": version,
            "available": available(package, kernel[2] if is_kernel else version, is_kernel),
            **summarize(cves),
            "cves": cves[:CVES_PER_PACKAGE],
        })
        if not is_kernel:  # one CVE can affect several packages: count it once
            for c in cves:
                if c["id"] not in software or rank(c) < rank(software[c["id"]]):
                    software[c["id"]] = c

    def urgency(g):
        fixable = g["fixes"]["reboot"] + g["fixes"]["update"] + g["fixes"]["held"]
        return -g["exploited"], not g["kernel"], not fixable, -g["critical"], -g["high"], -g["total"], g["package"]

    groups.sort(key=urgency)
    kernel_group = next((g for g in groups if g["kernel"]), None)
    return {
        "scannedAt": datetime.now(timezone.utc).isoformat(),
        "distro": "ubuntu" if distro == "ubuntu" else "debian",
        "kernel": {
            "running": kernel[1],
            "installed": kernel[2],
            **({k: kernel_group[k] for k in summarize([])} if kernel_group else summarize([])),
        } if kernel else None,
        "software": {"packages": len(groups) - bool(kernel_group), **summarize(list(software.values()))},
        "packages": groups[:PACKAGES_LISTED],
    }


def main():
    ap = argparse.ArgumentParser(description="CVEs in the running kernel and installed packages")
    ap.add_argument("--cache", required=True, help="directory for the downloaded feeds")
    ap.add_argument("--out", required=True, help="JSON file to write")
    args = ap.parse_args()
    os.makedirs(args.cache, exist_ok=True)
    report = scan(args.cache)
    with open(args.out + ".tmp", "w") as f:
        json.dump(report, f)
    os.replace(args.out + ".tmp", args.out)


if __name__ == "__main__":
    main()
