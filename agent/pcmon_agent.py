#!/usr/bin/env python3
"""PC Monitor agent for superfeed.

Serves this machine's specs, live power draw, energy totals, open ports and
known vulnerabilities (pcmon_cves.py) as JSON so the PC Monitor module can show them from just an IP. Standard library only.

Power is what the hardware itself reports:
  - CPU: RAPL energy counters (/sys/class/powercap, Intel and AMD Zen).
  - NVIDIA GPUs: nvidia-smi power.draw.
  - AMD GPUs: amdgpu hwmon power1_average / power1_input. One built into the
    CPU is left out when RAPL works: the CPU's own counter already has it.
  - No sensor at all (e.g. a Raspberry Pi): --estimate IDLE:MAX interpolates
    between two known wattages by CPU load, and the output says so.
The rest of the system (board, disks, fans, PSU losses) has no sensor, so the
totals cover CPU + GPU only.

Energy is accumulated into hourly UTC buckets persisted to disk, so totals
survive agent restarts and any timezone can cut them into calendar months.

Run as root: RAPL counters are root-only on current kernels.
"""

import argparse
import json
import os
import platform
import re
import shutil
import signal
import socket
import subprocess
import sys
import threading
import time
from collections import deque
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

try:
    from zoneinfo import ZoneInfo, ZoneInfoNotFoundError
except ImportError:  # Python < 3.9
    ZoneInfo = None
    ZoneInfoNotFoundError = Exception

VERSION = 1
SAMPLE_S = 10
SAVE_S = 60
PORTS_S = 60
CVES_CHECK_S = 300  # how often to look for something that calls for a new scan
CVES_MAX_AGE_S = 12 * 3600
CVES_RETRY_S = 3600
KEEP_DAYS = 400
HISTORY_STEP = 3  # samples averaged into one history point (30 s)
HISTORY_POINTS = 120  # one hour
POWERCAP = "/sys/class/powercap"


def read(path, default=None):
    try:
        with open(path) as f:
            return f.read().strip()
    except OSError:
        return default


def boot_id():
    return read("/proc/sys/kernel/random/boot_id", "")


# --------------------------------------------------------------------------
# Specs (read once at startup; hardware doesn't change under a running OS)
# --------------------------------------------------------------------------

def os_name():
    rel = {}
    for line in (read("/etc/os-release", "") or "").splitlines():
        k, _, v = line.partition("=")
        rel[k] = v.strip('"')
    return rel.get("PRETTY_NAME") or f"{platform.system()} {platform.release()}"


def cpu_info():
    model, cores = None, set()
    for block in (read("/proc/cpuinfo", "") or "").split("\n\n"):
        fields = {}
        for line in block.splitlines():
            k, _, v = line.partition(":")
            fields[k.strip()] = v.strip()
        model = model or fields.get("model name") or fields.get("Model")
        if "core id" in fields:
            cores.add((fields.get("physical id", "0"), fields["core id"]))
    threads = os.cpu_count() or 0
    return {"model": model or platform.processor() or "unknown", "cores": len(cores) or threads, "threads": threads}


def mem_total():
    for line in (read("/proc/meminfo", "") or "").splitlines():
        if line.startswith("MemTotal:"):
            return int(line.split()[1]) * 1024
    return None


def nvidia_smi(query):
    exe = shutil.which("nvidia-smi")
    if not exe:
        return []
    try:
        out = subprocess.run(
            [exe, f"--query-gpu={query}", "--format=csv,noheader,nounits"],
            capture_output=True, text=True, timeout=5,
        ).stdout
    except (OSError, subprocess.SubprocessError):
        return []
    return [[c.strip() for c in line.split(",")] for line in out.splitlines() if line.strip()]


def amd_gpu_hwmons():
    """(card name, hwmon dir) for every amdgpu card with a power sensor."""
    found = []
    drm = "/sys/class/drm"
    for card in sorted(os.listdir(drm)) if os.path.isdir(drm) else []:
        if "-" in card or not card.startswith("card"):
            continue
        dev = os.path.join(drm, card, "device")
        if read(os.path.join(dev, "vendor")) != "0x1002":
            continue
        hw = os.path.join(dev, "hwmon")
        for h in os.listdir(hw) if os.path.isdir(hw) else []:
            d = os.path.join(hw, h)
            if os.path.exists(os.path.join(d, "power1_average")) or os.path.exists(os.path.join(d, "power1_input")):
                found.append((card, d))
    return found


def is_integrated(card):
    """amdgpu's metrics header carries a format number: 1 on graphics cards,
    2 and up on GPUs built into a CPU."""
    try:
        with open(f"/sys/class/drm/{card}/device/gpu_metrics", "rb") as f:
            return f.read(4)[2] >= 2
    except (OSError, IndexError):
        return False


def gpu_info():
    gpus = []
    for row in nvidia_smi("name,memory.total"):
        if len(row) >= 2:
            gpus.append({"name": row[0], "memoryBytes": int(float(row[1]) * 1024 * 1024) if row[1].replace(".", "").isdigit() else None})
    for card, _ in amd_gpu_hwmons():
        dev = f"/sys/class/drm/{card}/device"
        vram = read(f"{dev}/mem_info_vram_total")
        gpus.append({"name": read(f"{dev}/product_name") or "AMD GPU", "memoryBytes": int(vram) if vram and vram.isdigit() else None})
    return gpus


def disk_info():
    disks, seen = [], set()
    for line in (read("/proc/mounts", "") or "").splitlines():
        dev, mnt, fstype = line.split()[:3]
        if not dev.startswith("/dev/") or fstype in ("squashfs", "iso9660") or dev in seen:
            continue
        if mnt.startswith(("/snap", "/boot", "/var/snap")):
            continue
        seen.add(dev)
        try:
            st = os.statvfs(mnt)
        except OSError:
            continue
        disks.append({"mount": mnt, "totalBytes": st.f_blocks * st.f_frsize, "freeBytes": st.f_bavail * st.f_frsize})
    return disks


def specs():
    return {
        "hostname": socket.gethostname(),
        "os": os_name(),
        "kernel": platform.release(),
        "cpu": cpu_info(),
        "memoryBytes": mem_total(),
        "gpus": gpu_info(),
        "disks": disk_info(),
    }


# --------------------------------------------------------------------------
# Power sources
# --------------------------------------------------------------------------

def rapl_zones():
    """Top-level RAPL zones to count. psys (whole platform) supersedes the
    package zones when present; dram sits outside the package total and is
    added on top."""
    if not os.path.isdir(POWERCAP):
        return []
    top = [z for z in sorted(os.listdir(POWERCAP)) if z.count(":") == 1 and not z.startswith("intel-rapl-mmio")]
    names = {z: read(f"{POWERCAP}/{z}/name", "") for z in top}
    psys = [z for z in top if names[z] == "psys"]
    zones = psys or [z for z in top if names[z].startswith("package")]
    if not psys:
        for z in zones[:]:
            for sub in sorted(os.listdir(f"{POWERCAP}/{z}")):
                if sub.startswith(z + ":") and read(f"{POWERCAP}/{z}/{sub}/name") == "dram":
                    zones.append(f"{z}/{sub}")
    out = []
    for z in zones:
        path = f"{POWERCAP}/{z}"
        if read(f"{path}/energy_uj") is None:
            continue  # not readable (agent not running as root)
        rng = read(f"{path}/max_energy_range_uj")
        out.append({"id": z, "name": "cpu-" + read(f"{path}/name", z), "path": path, "range": int(rng) if rng else 2**32})
    return out


def cpu_times():
    """(busy, total) jiffies since boot across every core."""
    line = (read("/proc/stat", "") or "").split("\n", 1)[0]
    v = [int(x) for x in line.split()[1:9]]
    if len(v) < 5:
        return None
    return sum(v) - v[3] - v[4], sum(v)  # idle + iowait don't count as busy


class Meter:
    """Samples every source, integrates energy into hourly UTC buckets."""

    def __init__(self, state_file, estimate=None):
        self.state_file = state_file
        self.lock = threading.Lock()
        self.zones = rapl_zones()
        self.amd = [(c, d) for c, d in amd_gpu_hwmons() if not (self.zones and is_integrated(c))]
        self.has_nvidia = bool(nvidia_smi("index"))
        # Real sensors always win over an estimate.
        self.estimate = None if self.zones or self.amd or self.has_nvidia else estimate
        self.cpu_prev = None
        self.hours = {}  # "YYYY-MM-DDTHH" (UTC) -> Wh
        self.counters = {}  # rapl zone id -> last energy_uj
        self.watts = {}  # source name -> last average W
        self.sampled_at = None
        self.history = deque(maxlen=HISTORY_POINTS)
        self.pending = []
        self.load()

    # ---- persistence --------------------------------------------------
    def load(self):
        try:
            with open(self.state_file) as f:
                st = json.load(f)
        except (OSError, ValueError):
            return
        self.hours = {k: float(v) for k, v in st.get("hours", {}).items()}
        # Same boot: the RAPL counters kept running while the agent was down,
        # so the energy used in that gap is still recoverable.
        if st.get("bootId") == boot_id():
            self.counters = {k: int(v) for k, v in st.get("counters", {}).items()}

    def save(self):
        with self.lock:
            st = {"version": VERSION, "bootId": boot_id(), "counters": self.counters, "hours": self.hours}
        tmp = self.state_file + ".tmp"
        os.makedirs(os.path.dirname(self.state_file) or ".", exist_ok=True)
        with open(tmp, "w") as f:
            json.dump(st, f)
        os.replace(tmp, self.state_file)

    def prune(self):
        cutoff = (datetime.now(timezone.utc) - timedelta(days=KEEP_DAYS)).strftime("%Y-%m-%dT%H")
        for k in [k for k in self.hours if k < cutoff]:
            del self.hours[k]

    # ---- sampling -----------------------------------------------------
    def add(self, wh):
        if wh <= 0:
            return
        key = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H")
        self.hours[key] = self.hours.get(key, 0.0) + wh

    def sample(self, dt):
        watts, wh = {}, 0.0
        for z in self.zones:
            raw = read(f"{z['path']}/energy_uj")
            if raw is None:
                continue
            now = int(raw)
            prev = self.counters.get(z["id"])
            self.counters[z["id"]] = now
            if prev is None:
                continue
            delta = now - prev if now >= prev else now + z["range"] - prev
            e = delta / 3.6e9  # µJ -> Wh
            wh += e
            if dt:
                watts[z["name"]] = watts.get(z["name"], 0.0) + e * 3600 / dt
        # GPUs only expose instantaneous power: integrate over the interval.
        if dt:
            if self.has_nvidia:
                for row in nvidia_smi("index,power.draw"):
                    try:
                        w = float(row[1])
                    except (IndexError, ValueError):
                        continue
                    watts[f"gpu{row[0]}"] = w
                    wh += w * dt / 3600
            for card, d in self.amd:
                raw = read(f"{d}/power1_average") or read(f"{d}/power1_input")
                if raw and raw.isdigit():
                    w = int(raw) / 1e6
                    watts[card] = w
                    wh += w * dt / 3600
        if self.estimate:
            cur, prev = cpu_times(), self.cpu_prev
            self.cpu_prev = cur
            if dt and cur and prev and cur[1] > prev[1]:
                idle, peak = self.estimate
                w = idle + (peak - idle) * (cur[0] - prev[0]) / (cur[1] - prev[1])
                watts["board"] = w
                wh += w * dt / 3600
        with self.lock:
            self.add(wh)
            if dt:
                self.watts = watts
                self.sampled_at = time.time()
                if watts:
                    self.pending.append(sum(watts.values()))
                if len(self.pending) >= HISTORY_STEP:
                    self.history.append(round(sum(self.pending) / len(self.pending), 1))
                    self.pending = []

    def run(self):
        self.sample(0)  # prime counters (credits any same-boot gap)
        last, last_save = time.monotonic(), time.monotonic()
        while True:
            time.sleep(SAMPLE_S)
            now = time.monotonic()
            # A long gap means the machine was suspended; GPU readings can't
            # be extrapolated across it, RAPL deltas are still exact.
            dt = now - last
            self.sample(dt if dt < SAMPLE_S * 6 else 0)
            last = now
            if now - last_save >= SAVE_S:
                with self.lock:
                    self.prune()
                try:
                    self.save()
                except OSError as e:
                    print(f"pcmon: could not save state: {e}", flush=True)
                last_save = now

    # ---- reporting ----------------------------------------------------
    def energy(self, tz):
        now = datetime.now(tz)
        month = now.strftime("%Y-%m")
        prev = (now.replace(day=1) - timedelta(days=1)).strftime("%Y-%m")
        today = now.strftime("%Y-%m-%d")
        totals = {month: 0.0, prev: 0.0}
        today_wh = 0.0
        with self.lock:
            items = list(self.hours.items())
        for k, wh in items:
            local = datetime.strptime(k, "%Y-%m-%dT%H").replace(tzinfo=timezone.utc).astimezone(tz)
            m = local.strftime("%Y-%m")
            if m in totals:
                totals[m] += wh
            if local.strftime("%Y-%m-%d") == today:
                today_wh += wh
        since = min(items)[0] + ":00Z" if items else None
        return {
            "month": month,
            "monthKwh": round(totals[month] / 1000, 4),
            "prevMonth": prev,
            "prevMonthKwh": round(totals[prev] / 1000, 4),
            "todayKwh": round(today_wh / 1000, 4),
            "trackingSince": since,
        }

    def power(self):
        with self.lock:
            sources = [{"name": k, "watts": round(v, 1)} for k, v in sorted(self.watts.items())]
            at = self.sampled_at
            history = list(self.history)
        return {
            "watts": round(sum(s["watts"] for s in sources), 1) if sources else None,
            "sources": sources,
            "history": history,
            "historyStepS": SAMPLE_S * HISTORY_STEP,
            "scope": "estimate" if self.estimate else "cpu+gpu",
            "sampledAt": datetime.fromtimestamp(at, timezone.utc).isoformat() if at else None,
        }


# --------------------------------------------------------------------------
# Ports
# --------------------------------------------------------------------------

def run_text(*cmd):
    exe = shutil.which(cmd[0])
    if not exe:
        return ""
    try:
        return subprocess.run([exe, *cmd[1:]], capture_output=True, text=True, timeout=10).stdout
    except (OSError, subprocess.SubprocessError):
        return ""


def physical_addresses():
    """Addresses on real network cards, not on bridges, VPNs or loopback."""
    try:
        links = json.loads(run_text("ip", "-j", "addr") or "[]")
    except ValueError:
        return set()
    return {
        a.get("local")
        for link in links
        if os.path.exists(f"/sys/class/net/{link.get('ifname')}/device")
        for a in link.get("addr_info", [])
    }


def listening():
    """Every listening TCP socket as (address, port, process)."""
    out = []
    for line in run_text("ss", "-H", "-t", "-l", "-n", "-p").splitlines():
        cols = line.split()
        if len(cols) < 4:
            continue
        addr, _, port = cols[3].rpartition(":")
        if not port.isdigit():
            continue
        proc = re.search(r'\(\("([^"]+)"', line)
        out.append((addr.strip("[]").split("%")[0], int(port), proc.group(1) if proc else None))
    return out


def network_ports(sockets):
    """Ports other machines on the network can try: bound to every interface
    or to a real card. A firewall on this machine may still block them."""
    physical = physical_addresses()
    found = {}
    for addr, port, proc in sockets:
        if addr in ("0.0.0.0", "*", "::") or addr in physical:
            found[port] = found.get(port) or proc
    return [{"port": p, "process": found[p]} for p in sorted(found)]


def target_port(target):
    m = re.search(r":(\d+)(?:/|$)", target or "")
    if m:
        return int(m.group(1))
    return {"http": 80, "https": 443}.get((target or "").split("://")[0])


def internet_ports():
    """Services this machine publishes to the internet through a tunnel.
    Port forwards live in the router and can't be seen from here."""
    out = []
    try:
        ts = json.loads(run_text("tailscale", "funnel", "status", "--json") or "{}")
    except ValueError:
        ts = {}
    for name, on in (ts.get("AllowFunnel") or {}).items():
        if not on:
            continue
        host, _, public = name.rpartition(":")
        url = f"https://{host}" + ("" if public == "443" else f":{public}")
        handlers = ((ts.get("Web") or {}).get(name) or {}).get("Handlers") or {}
        targets = {target_port(h.get("Proxy")) for h in handlers.values()} or {int(public)}
        for port in targets:
            out.append({"port": port or int(public), "via": "Tailscale Funnel", "url": url})

    for pid in filter(str.isdigit, os.listdir("/proc")):
        args = (read(f"/proc/{pid}/cmdline", "") or "").split("\0")
        if os.path.basename(args[0]) != "cloudflared":
            continue
        cfg = "/etc/cloudflared/config.yml"
        for i, a in enumerate(args):
            if a == "--config" and i + 1 < len(args):
                cfg = args[i + 1]
            elif a.startswith("--config="):
                cfg = a.split("=", 1)[1]
        # Enough YAML for the ingress list: each rule is hostname, then service.
        rules = re.findall(r"hostname:\s*(\S+)[^\n]*\n(?:(?!\s*-).*\n)*?\s*service:\s*(\S+)", (read(cfg, "") or "") + "\n")
        for host, service in rules:
            out.append({"port": target_port(service), "via": "Cloudflare Tunnel", "url": f"https://{host}"})
        if not rules:  # configured from Cloudflare's dashboard
            out.append({"port": None, "via": "Cloudflare Tunnel", "url": None})
    return out


class Ports:
    """Refreshed on its own thread so slow commands never delay a power sample."""

    def __init__(self):
        self.value = None

    def run(self):
        while True:
            try:
                sockets = listening()
                live = {p for _, p, _ in sockets}
                internet = [{**s, "listening": s["port"] in live} for s in internet_ports()]
                self.value = {"internet": internet, "network": network_ports(sockets)}
            except Exception as e:  # keep the last good list
                print(f"pcmon: port scan failed: {e}", flush=True)
            time.sleep(PORTS_S)


# --------------------------------------------------------------------------
# CVEs
# --------------------------------------------------------------------------

def running_images():
    """Image ids of the running Docker containers."""
    ids = run_text("docker", "ps", "-q").split()
    return set(run_text("docker", "inspect", "-f", "{{.Image}}", *ids).split()) if ids else set()


class Cves:
    """Runs pcmon_cves.py twice a day, and soon after a reboot, a package change
    or a container starting from a new image. It is a separate process so its memory is freed and a scan never
    delays a power sample."""

    def __init__(self, state_dir):
        self.out = os.path.join(state_dir, "cves.json")
        self.cache = os.path.join(state_dir, "feeds")
        self.script = os.path.join(os.path.dirname(os.path.abspath(__file__)), "pcmon_cves.py")
        self.report = None
        self.error = None
        self.busy = False  # apt is halfway through an update: try again soon
        self.load()

    def load(self):
        try:
            with open(self.out) as f:
                self.report = json.load(f)
        except (OSError, ValueError):
            pass

    def stale(self):
        try:
            scanned = os.path.getmtime(self.out)
            changed = max(os.path.getmtime(p) for p in ("/var/lib/dpkg/status", self.script))
        except OSError:
            return True
        booted = time.time() - (uptime_s() or 0)
        if scanned < max(changed, booted) or time.time() - scanned > CVES_MAX_AGE_S:
            return True
        known = (self.report or {}).get("containers")
        return bool(known) and not running_images() <= {i["id"] for i in known["images"]}

    def scan(self):
        try:
            res = subprocess.run(
                [sys.executable, self.script, "--cache", self.cache, "--out", self.out],
                capture_output=True, text=True, timeout=2 * 3600, preexec_fn=lambda: os.nice(19),
            )
        except (OSError, subprocess.SubprocessError) as e:
            self.error = str(e)
            self.busy = False
        else:
            self.busy = res.returncode == os.EX_TEMPFAIL
            self.error = (res.stderr.strip().splitlines() or ["scan failed"])[-1] if res.returncode else None
        if self.error:
            print(f"pcmon: CVE scan failed: {self.error}", flush=True)
        else:
            self.load()

    def run(self):
        if not shutil.which("dpkg-query"):
            self.error = "only Debian and Ubuntu based systems are supported"
            return
        while True:
            if self.stale():
                self.scan()
            time.sleep(CVES_RETRY_S if self.error and not self.busy else CVES_CHECK_S)

    def summary(self):
        if not self.report:
            return {"error": self.error} if self.error else None
        r = self.report
        containers, programs = r.get("containers"), r.get("programs")
        return {
            **{k: v for k, v in r.items() if k not in ("packages", "outdated", "containers", "programs")},
            "outdated": len(r.get("outdated", [])),
            "containers": containers and {
                **{k: v for k, v in containers.items() if k != "images"},
                "images": len(containers["images"]),
                "failed": sum(bool(i["error"]) for i in containers["images"]),
            },
            "programs": programs and {
                **{k: v for k, v in programs.items() if k != "programs"},
                "scanned": len(programs["programs"]),
                "failed": sum(bool(p["error"]) for p in programs["programs"]),
            },
            "error": self.error,
        }


def uptime_s():
    raw = read("/proc/uptime")
    return int(float(raw.split()[0])) if raw else None


def make_handler(meter, ports, cves, static_specs):
    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            url = urlparse(self.path)
            if url.path == "/v1/cves":
                self.reply({"agent": "pcmon", "error": cves.error, "report": cves.report})
                return
            if url.path not in ("/", "/v1"):
                self.send_error(404)
                return
            tzname = (parse_qs(url.query).get("tz") or ["UTC"])[0]
            try:
                tz = ZoneInfo(tzname) if ZoneInfo else timezone.utc
            except (ZoneInfoNotFoundError, ValueError):
                tz = timezone.utc
                tzname = "UTC"
            self.reply({
                "agent": "pcmon",
                "version": VERSION,
                **static_specs,
                "uptimeS": uptime_s(),
                "ports": ports.value,
                "cves": cves.summary(),
                "power": meter.power(),
                "energy": {**meter.energy(tz), "tz": tzname},
            })

        def reply(self, data):
            body = json.dumps(data).encode()
            self.send_response(200)
            self.send_header("content-type", "application/json")
            self.send_header("content-length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *args):
            pass

    return Handler


def watt_range(text):
    try:
        idle, peak = (float(x) for x in text.split(":"))
    except ValueError:
        raise argparse.ArgumentTypeError("expected IDLE:MAX in watts, e.g. 1.9:5.1")
    if not 0 <= idle <= peak:
        raise argparse.ArgumentTypeError("IDLE must be between 0 and MAX")
    return idle, peak


def _exit_on_term(*_):
    raise SystemExit(0)


def main():
    ap = argparse.ArgumentParser(description="superfeed PC Monitor agent")
    ap.add_argument("--bind", default="0.0.0.0")
    ap.add_argument("--port", type=int, default=9183)
    ap.add_argument("--state", default="/var/lib/pcmon/energy.json")
    ap.add_argument("--estimate", type=watt_range, metavar="IDLE:MAX",
                    help="watts at idle and full CPU load, for machines without power sensors")
    args = ap.parse_args()

    meter = Meter(args.state, args.estimate)
    if not meter.zones and not meter.estimate:
        print("pcmon: no readable RAPL counters (run as root?) — CPU power not tracked", flush=True)
    threading.Thread(target=meter.run, daemon=True).start()
    ports = Ports()
    threading.Thread(target=ports.run, daemon=True).start()
    cves = Cves(os.path.dirname(os.path.abspath(args.state)))
    threading.Thread(target=cves.run, daemon=True).start()
    server = ThreadingHTTPServer((args.bind, args.port), make_handler(meter, ports, cves, specs()))
    print(f"pcmon: listening on {args.bind}:{args.port}", flush=True)
    # systemd stops us with SIGTERM: turn it into SystemExit so the last
    # minute of energy gets written below.
    signal.signal(signal.SIGTERM, _exit_on_term)
    try:
        server.serve_forever()
    finally:
        meter.save()


if __name__ == "__main__":
    main()
