#!/usr/bin/env python3
"""Known vulnerabilities (CVEs) in this machine's running kernel, its packages,
its running Docker containers and the libraries of its running programs.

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
  - FIRST's EPSS estimates how likely each one is to be attacked in the next 30
    days.

Those feeds only cover packages the distribution maintains. Beyond them:

  - The images of running Docker containers are scanned with Trivy, if
    install.sh put it next to this file. It also finds the pip, npm and Go
    packages inside them.
  - Trivy also checks running programs from outside the distribution: the pip
    or npm packages next to them, and the Go modules built into them.
  - Programs from other apt repositories (Chrome, Docker, VS Code...) have no
    such feed, so they are only listed when apt has a newer version.

A CVE is urgent when it has a fix and there is a reason to expect an attack:
see urgent(). Not covered: snaps that aren't Go programs, and programs that
aren't running. Standard library only.

    pcmon_cves.py --cache DIR --out FILE
"""

import argparse
import bz2
import csv
import gzip
import html
import json
import mmap
import os
import platform
import re
import shutil
import subprocess
import sys
import time
import urllib.error
import urllib.request
import zlib
from datetime import datetime, timezone
from email.utils import formatdate, parsedate_to_datetime
from functools import cmp_to_key, lru_cache, partial

from pcmon_agent import internet_ports, listening, network_ports

UBUNTU_FEED = "https://security-metadata.canonical.com/oval/com.ubuntu.{}.cve.oval.xml.bz2"
DEBIAN_FEED = "https://security-tracker.debian.org/tracker/debsecan/release/1/{}"
KEV_FEED = "https://www.cisa.gov/sites/default/files/feeds/known_exploited_vulnerabilities.json"
EPSS_FEED = "https://epss.empiricalsecurity.com/epss_scores-current.csv.gz"

# EPSS: likely enough to matter anywhere, and in something others can reach.
LIKELY = 0.1
LIKELY_IF_EXPOSED = 0.05
# Trivy's database takes 1.9 GB of writes, which wear out an SD card.
TRIVY_DB_DAYS, TRIVY_DB_DAYS_SD = 1, 7

SEVERITIES = ["critical", "high", "medium", "low", "negligible", "unknown"]
# How each one gets fixed. "held": the repository has the fix but a pin or hold
# keeps apt from installing it. "waiting": the flawed library has a fix, but
# whoever publishes the program hasn't released a version with it. "none": no
# update carries it yet.
FIXES = ["reboot", "update", "held", "waiting", "pro", "none"]
# Listed individually; the counts cover all of them.
PACKAGES_LISTED = 80
CVES_PER_PACKAGE = 8
DISTRO_HOSTS = re.compile(r"(^|\.)(ubuntu\.com|debian\.org|raspberrypi\.com|raspbian\.org)$")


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
    """{package: (version apt would install, newest version it knows of,
    hosts that version comes from)}"""
    if not names:
        return {}
    out = subprocess.run(
        ["apt-cache", "policy", *sorted(names)],
        capture_output=True, text=True, env={**os.environ, "LC_ALL": "C"},
    ).stdout
    found = {}
    for block in re.split(r"\n(?=\S)", out):
        name = block.split(":", 1)[0]  # without the :i386 of a foreign package
        candidate = re.search(r"^  Candidate: (\S+)", block, re.M)
        known = re.findall(r"^ (?:\*\*\*|   ) (\S+) -?\d+$", block, re.M)
        if candidate and known and name not in found:
            installable = None if candidate[1] == "(none)" else candidate[1]
            origin = re.search(rf"^ (?:\*\*\*|   ) {re.escape(candidate[1])} -?\d+\n((?: {{8}}.*(?:\n|$))*)", block, re.M)
            hosts = re.findall(r"https?://([^/\s]+)", origin[1]) if origin else []
            found[name] = (installable, max(known, key=oldest_first), hosts)
    return found


class Apt:
    """What apt could install, in source package versions. The feeds use those,
    and for some packages (grub2-signed) they differ from the binary's."""

    def __init__(self, packages):
        self.installed = {b: (v, s) for b, _, s, v in packages}
        self.policy = apt_versions(self.installed)

    def source_version(self, name, version):
        binary, source = self.installed[name]
        if version is None:
            return None
        if version == binary:
            return source
        if binary == source:
            return version
        out = subprocess.run(["apt-cache", "show", f"{name}={version}"], capture_output=True, text=True).stdout
        m = re.search(r"^Source: \S+ \(([^)]+)\)", out, re.M)
        return m[1] if m else version

    def options(self, name):
        """(installable, newest known) source versions, or None."""
        if name not in self.policy:
            return None
        installable, newest, _ = self.policy[name]
        return self.source_version(name, installable), self.source_version(name, newest)

    def newest_elsewhere(self, name):
        """Whether it comes from another repository, which has nothing newer."""
        installable, newest, hosts = self.policy.get(name, (None, None, []))
        return bool(installable and hosts) and compare(newest, self.installed[name][0]) <= 0

    def outdated_elsewhere(self, source_of):
        """Packages from outside the distribution with a newer version waiting."""
        groups = {}
        for name, (installable, _, hosts) in self.policy.items():
            version = self.installed[name][0]
            if not hosts or any(DISTRO_HOSTS.search(h) for h in hosts):
                continue
            if installable and compare(installable, version) > 0:
                groups.setdefault(source_of[name], []).append((name, version, installable, hosts[0]))
        rows = []
        for source, members in sorted(groups.items()):
            name, version, available, host = min(members, key=lambda m: (m[0] != source, len(m[0]), m[0]))
            rows.append({"package": name, "version": version, "available": available, "from": host})
        return rows


def installed():
    """[(binary, source, source version, binary version)] of every package."""
    out = subprocess.run(
        ["dpkg-query", "-W", "-f", "${db:Status-Status}\t${Package}\t${source:Package}\t${source:Version}\t${Version}\n"],
        capture_output=True, text=True, check=True,
    ).stdout
    rows = [line.split("\t") for line in out.splitlines()]
    # Halfway through an update apt has nothing left to offer and the new
    # versions don't count as installed, so everything would look fixed.
    halfway = [row[1] for row in rows if row[0] not in ("installed", "config-files", "not-installed")]
    if halfway:
        print(f"an update is half installed ({len(halfway)} packages, such as {halfway[0]})", file=sys.stderr)
        sys.exit(os.EX_TEMPFAIL)
    return [tuple(row[1:]) for row in rows if row[0] == "installed"]


def kernels(packages):
    """(source, running version, newest installed version) of the kernel."""
    # Ubuntu's signed images are built from linux-signed*, the feed says linux*.
    images = {b: (re.sub(r"^linux-signed", "linux", s), v) for b, s, v, _ in packages if re.match(r"linux-image-(unsigned-)?\d", b)}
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


def likelihoods(cache):
    """{CVE: EPSS score}, without the many that are below 1%."""
    try:
        with gzip.open(fetch(EPSS_FEED, cache), "rt") as f:
            rows = csv.reader(line for line in f if not line.startswith("#"))
            next(rows)
            return {cve: float(score) for cve, score, _ in rows if float(score) >= 0.01}
    except (OSError, EOFError, ValueError, StopIteration) as e:
        print(f"no EPSS scores: {e}", file=sys.stderr)
        return {}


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

def urgent(cve, exposed):
    """Whether to fix it now. `exposed`: it is in something that others on the
    network or the internet can reach."""
    if cve["fix"] not in ("reboot", "update", "held"):
        return False
    likely = cve["epss"] or 0
    return cve["exploited"] or likely >= LIKELY or (exposed and (cve["severity"] == "critical" or likely >= LIKELY_IF_EXPOSED))


def rank(c):
    return (not c["urgent"], not c["exploited"], -(c["epss"] or 0) if c["urgent"] else 0, SEVERITIES.index(c["severity"]), FIXES.index(c["fix"]), c["id"])


def summarize(cves):
    return {
        "total": len(cves),
        "urgent": sum(c["urgent"] for c in cves),
        "exploited": sum(c["exploited"] for c in cves),
        "critical": sum(c["severity"] == "critical" for c in cves),
        "high": sum(c["severity"] == "high" for c in cves),
        "fixes": {f: sum(c["fix"] == f for c in cves) for f in FIXES},
    }


def running_images():
    """{image id: (image name, [container names])} of running containers, or
    None without Docker."""
    if not shutil.which("docker"):
        return None
    ids = subprocess.run(["docker", "ps", "-q"], capture_output=True, text=True, timeout=30)
    if ids.returncode:
        return None  # installed, but the daemon is off
    images = {}
    for container in ids.stdout.split():
        out = subprocess.run(
            ["docker", "inspect", "-f", "{{.Image}}\t{{.Config.Image}}\t{{.Name}}", container],
            capture_output=True, text=True, timeout=30,
        ).stdout.strip()
        if out:
            image, name, label = out.split("\t")
            images.setdefault(image, (name, []))[1].append(label.lstrip("/"))
    return images


def published(image, images):
    """Whether any of the image's containers takes connections from outside."""
    out = subprocess.run(
        ["docker", "inspect", "-f", "{{.HostConfig.NetworkMode}} {{json .NetworkSettings.Ports}}", *images[image][1]],
        capture_output=True, text=True, timeout=30,
    ).stdout
    local = re.compile(r'"HostIp":"(?!127\.|::1)')
    return any(line.startswith("host ") or local.search(line) for line in out.splitlines())


class Trivy:
    def __init__(self, cache, exploited, likely):
        self.path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "trivy")
        self.available = os.path.exists(self.path)
        self.cache = os.path.join(cache, "trivy")
        # Images are unpacked to TMPDIR; /tmp can be a small RAM disk.
        self.tmp = os.path.join(cache, "tmp")
        self.exploited, self.likely = exploited, likely

    def fresh(self):
        """Whether the database can wait: it is young enough for this disk."""
        try:
            age = time.time() - os.path.getmtime(os.path.join(self.cache, "db", "metadata.json"))
        except OSError:
            return False
        source = subprocess.run(["findmnt", "-no", "SOURCE", "-T", self.cache], capture_output=True, text=True).stdout
        return age < 86400 * (TRIVY_DB_DAYS_SD if "/mmcblk" in source else TRIVY_DB_DAYS)

    def check(self, kind, target, exposed, *options, fix="update"):
        """(error, {id: cve}) of an image or a path. `fix`: how to get the
        libraries that already have one."""
        shutil.rmtree(self.tmp, ignore_errors=True)
        os.makedirs(self.tmp)
        res = subprocess.run(
            [self.path, kind, "--quiet", "--format", "json", "--scanners", "vuln", "--disable-telemetry",
             "--skip-version-check", "--parallel", "1", "--timeout", "30m", "--cache-dir", self.cache,
             *(["--skip-db-update"] if self.fresh() else []), *options, target],
            # Run from an empty folder: Trivy obeys settings files it finds.
            capture_output=True, text=True, cwd=self.tmp, env={**os.environ, "TMPDIR": self.tmp, "GOMAXPROCS": "2"},
        )
        shutil.rmtree(self.tmp, ignore_errors=True)
        if res.returncode:
            return (res.stderr.strip().splitlines() or ["scan failed"])[-1][:300], {}
        found = {}
        for result in json.loads(res.stdout).get("Results") or []:
            for v in result.get("Vulnerabilities") or []:
                severity = v.get("Severity", "").lower()
                title = " ".join((v.get("Title") or "").split())
                cve = {
                    "id": v["VulnerabilityID"],
                    "severity": severity if severity in SEVERITIES else "unknown",
                    "exploited": v["VulnerabilityID"] in self.exploited,
                    "epss": self.likely.get(v["VulnerabilityID"]),
                    "fix": fix if v.get("FixedVersion") else "none",
                    "fixedIn": v.get("FixedVersion") or None,
                    "summary": f"{v['PkgName']} {v.get('InstalledVersion', '')}: {title}"[:200],
                }
                cve["urgent"] = urgent(cve, exposed)
                if cve["id"] not in found or rank(cve) < rank(found[cve["id"]]):
                    found[cve["id"]] = cve
        return None, found


def together(rows):
    """Adds up [(row, {id: cve})], counting a CVE found in several once."""
    unique, listed = {}, []
    for row, found in rows:
        for key, cve in found.items():
            if key not in unique or rank(cve) < rank(unique[key]):
                unique[key] = cve
        cves = sorted(found.values(), key=rank)
        listed.append({**row, **summarize(cves), "cves": cves[:CVES_PER_PACKAGE]})
    listed.sort(key=lambda r: (-r["urgent"], -r["exploited"], -r["critical"], -r["high"], -r["total"]))
    return summarize(list(unique.values())), listed


def containers(trivy):
    images = running_images()
    if images is None or not trivy.available:
        return None
    rows = []
    for image, (name, labels) in images.items():
        exposed = published(image, images)
        error, found = trivy.check("image", image, exposed, "--image-src", "docker")
        rows.append(({"image": name, "id": image, "containers": sorted(labels), "exposed": exposed, "error": error}, found))
    counts, listed = together(rows)
    return {**counts, "images": listed}


# --------------------------------------------------------------------------
# Running programs
# --------------------------------------------------------------------------

def processes():
    """{pid: its executable} of every process outside a container."""
    found = {}
    for pid in filter(str.isdigit, os.listdir("/proc")):
        try:
            with open(f"/proc/{pid}/cgroup") as f:
                if re.search(r"docker|containerd|kubepods|lxc|libpod", f.read().replace("docker.service", "").replace("containerd.service", "")):
                    continue
            found[pid] = os.readlink(f"/proc/{pid}/exe").removesuffix(" (deleted)")
        except OSError:  # a kernel thread, or it just ended
            continue
    return found


def exposed_pids(running):
    """Processes that others on the network or the internet can reach."""
    ports = {p["port"] for p in network_ports(listening())} | {p["port"] for p in internet_ports()}
    out = subprocess.run(["ss", "-Htlnp"], capture_output=True, text=True).stdout
    pids = {pid for pid, exe in running.items() if os.path.basename(exe) in ("cloudflared", "tailscaled")}
    for line in out.splitlines():
        cols = line.split()
        if len(cols) > 3 and cols[3].rpartition(":")[2].isdigit() and int(cols[3].rpartition(":")[2]) in ports:
            pids.update(re.findall(r"pid=(\d+)", line))
    return pids & running.keys()


def owners(paths):
    """{path: package that installed it}"""
    asked = {}
    for p in paths:
        asked[p] = p
        if p.startswith("/usr/"):
            asked[p[4:]] = p  # some packages still say /lib for /usr/lib
    if not asked:
        return {}
    out = subprocess.run(["dpkg-query", "-S", *asked], capture_output=True, text=True, env={**os.environ, "LC_ALL": "C"}).stdout
    found = {}
    for line in out.splitlines():
        names, _, path = line.rpartition(": ")
        if path in asked:
            found[asked[path]] = names.split(",")[0].split(":")[0]
    return found


def loaded_files(pids):
    """Programs and libraries those processes have in memory."""
    files = set()
    for pid in pids:
        try:
            with open(f"/proc/{pid}/maps") as f:
                files.update(line.split(None, 5)[5].strip() for line in f if " r-xp " in line and "/" in line)
        except OSError:
            continue
    return files


def is_go(path):
    try:
        with open(path, "rb") as f, mmap.mmap(f.fileno(), 0, access=mmap.ACCESS_READ) as m:
            return m[:4] == b"\x7fELF" and m.find(b"\xff Go buildinf:") >= 0
    except (OSError, ValueError):
        return False


def program(pid, exe):
    """(name, what to scan) of a process: a Python environment, a Node project
    or a Go program. None for the rest, whose libraries can't be told apart."""
    with open(f"/proc/{pid}/cmdline", "rb") as f:
        args = f.read().decode(errors="replace").split("\0")
    cwd = os.readlink(f"/proc/{pid}/cwd")
    base = os.path.basename(exe)
    if base.startswith("python"):
        # argv[0] keeps the environment's own path; exe is the real interpreter.
        for candidate in (os.path.join(cwd, args[0]), exe):
            prefix = os.path.dirname(os.path.dirname(os.path.normpath(candidate)))
            if any(os.path.exists(os.path.join(prefix, mark)) for mark in ("pyvenv.cfg", "conda-meta")):
                generic = os.path.basename(prefix) in ("venv", ".venv", "env", ".env")
                name = os.path.basename(os.path.dirname(prefix) if generic else prefix)
                if name.startswith(".tmp"):  # uv runs some tools from a throwaway one
                    name = next((os.path.basename(a) for a in args[1:] if a and not a.startswith("-")), name)
                return name, prefix
    elif base in ("node", "nodejs"):
        script = next((a for a in args[1:] if a and not a.startswith("-")), "")
        folder = os.path.dirname(os.path.realpath(os.path.join(cwd, script)))
        while script and folder != "/":
            if os.path.isdir(os.path.join(folder, "node_modules")):
                # npx keeps tools in folders named after a hash.
                inside = re.match(r"node_modules/((?:@[^/]+/)?[^/]+)", os.path.relpath(os.path.realpath(os.path.join(cwd, script)), folder))
                return inside[1] if inside else os.path.basename(folder), folder
            folder = os.path.dirname(folder)
    elif is_go(exe):
        return base, exe
    return None


def programs(trivy, running, exposed, from_distro, newest):
    if not trivy.available:
        return None
    targets, go = {}, {}
    for pid, exe in running.items():
        if exe in go:  # many processes of one program
            found = go[exe]
        else:
            try:
                found = program(pid, exe)
            except OSError:
                continue
            if not os.path.basename(exe).startswith(("python", "node")):
                go[exe] = found
        if found and not from_distro(found[1]):
            row = targets.setdefault(found[1], {"name": found[0], "path": found[1], "exposed": False})
            row["exposed"] |= pid in exposed
    rows = []
    for path, row in targets.items():
        error, found = trivy.check("rootfs", path, row["exposed"], "--pkg-types", "library",
                                   fix="waiting" if newest(path) else "update")
        rows.append(({**row, "error": error}, found))
    counts, listed = together(rows)
    return {**counts, "programs": listed}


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
    for binary, source, version, _ in packages:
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
    exploited, likely = exploited_ids(cache), likelihoods(cache)
    running = processes()
    reachable = exposed_pids(running)
    source_of = {b: s for b, s, *_ in packages}
    exposed = {source_of.get(b) for b in owners(loaded_files(reachable)).values()}

    findings = list(findings)
    # What apt could install today for every package that needs a fix.
    metas = {b for b, *_ in packages if re.match(r"linux-image-(?!unsigned-)\D", b)}
    apt = Apt(packages)

    def available(package, version, is_kernel):
        """The newer version apt would install, if there is one."""
        names = metas if is_kernel else [binary_of.get(package, package)]
        options = [o[0] for o in map(apt.options, names) if o and o[0]]
        newer = [v for v in options if compare(v, version) > 0]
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
        options = [o for o in map(apt.options, names) if o]
        if any(installable and fixed_by(installable) for installable, _ in options):
            return "update"
        return "held" if any(fixed_by(newest) for _, newest in options) else "none"

    found = {}
    for package, cve, severity, summary, fixed, pro, fixed_by in findings:
        summary = " ".join((summary or "").split())
        found.setdefault(package, {})[cve] = row = {
            "id": cve,
            "severity": severity if severity in SEVERITIES else "unknown",
            "exploited": cve in exploited,
            "epss": likely.get(cve),
            "fix": how(package, fixed_by, pro),
            "fixedIn": fixed,
            "summary": summary if len(summary) <= 160 else summary[:159].rstrip() + "…",
        }
        row["urgent"] = urgent(row, package in exposed)

    groups, software = [], {}
    for package, by_id in found.items():
        is_kernel = bool(kernel) and package == kernel[0]
        cves = sorted(by_id.values(), key=rank)
        version = kernel[1] if is_kernel else sources.get(package) or binaries.get(package)
        groups.append({
            "package": package,
            "kernel": is_kernel,
            "exposed": package in exposed,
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
        return -g["urgent"], -g["exploited"], not g["kernel"], not fixable, -g["critical"], -g["high"], -g["total"], g["package"]

    groups.sort(key=urgency)
    trivy = Trivy(cache, exploited, likely)

    def from_distro(path):
        """The distribution's own programs are already in its feed."""
        package = owners([path]).get(path)
        hosts = apt.policy.get(package, (None, None, []))[2]
        return any(DISTRO_HOSTS.search(h) for h in hosts)

    def newest(path):
        """Installed from its publisher's repository, which has nothing newer.
        Never a snap: those can lag behind the publisher's own releases."""
        package = owners([path]).get(path)
        return package is not None and apt.newest_elsewhere(package)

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
        "outdated": apt.outdated_elsewhere(source_of),
        "containers": containers(trivy),
        "programs": programs(trivy, running, reachable, from_distro, newest),
    }


def main():
    ap = argparse.ArgumentParser(description="CVEs in the running kernel and installed packages")
    ap.add_argument("--cache", required=True, help="directory for the downloaded feeds")
    ap.add_argument("--out", required=True, help="JSON file to write")
    args = ap.parse_args()
    os.makedirs(args.cache, exist_ok=True)
    started = time.time()
    report = scan(args.cache)
    with open(args.out + ".tmp", "w") as f:
        json.dump(report, f)
    # Dated when it began, so a package that changed meanwhile calls for another.
    os.utime(args.out + ".tmp", (started, started))
    os.replace(args.out + ".tmp", args.out)


if __name__ == "__main__":
    main()
