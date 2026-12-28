#!/usr/bin/env bash
# Install the PC Monitor agent as a systemd service on this machine.
#
#   sudo ./install.sh                 # listen on every interface, port 9183
#   sudo ./install.sh --bind 100.x.y.z  # only on one address (e.g. Tailscale)
#   sudo ./install.sh --port 9200
#   sudo ./install.sh --estimate 1.9:5.1  # no power sensor: watts at idle and
#                                         # full load (these are a Pi 3B+'s)
#
# With Docker present it also installs Trivy, to check the running containers.
#
# Re-running upgrades the agent in place and keeps the energy history.
set -euo pipefail

BIND=0.0.0.0
PORT=9183
ESTIMATE=
while [[ $# -gt 0 ]]; do
  case "$1" in
    --bind) BIND="$2"; shift 2 ;;
    --port) PORT="$2"; shift 2 ;;
    --estimate) ESTIMATE="$2"; shift 2 ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
done

if [[ $EUID -ne 0 ]]; then
  echo "run as root (RAPL power counters are root-only)" >&2
  exit 1
fi
command -v python3 >/dev/null || { echo "python3 is required" >&2; exit 1; }

here="$(cd "$(dirname "$0")" && pwd)"
install -D -m 0755 "$here/pcmon_agent.py" /usr/local/lib/pcmon/pcmon_agent.py
install -m 0755 "$here/pcmon_cves.py" /usr/local/lib/pcmon/pcmon_cves.py
install -d -m 0755 /var/lib/pcmon

# Pinned to a release and its checksum: whatever is published later under the
# same name is refused instead of run as root.
TRIVY=0.77.0
case "$(uname -m)" in
  x86_64) arch=64bit sum=c9504e6ff8184b91e8e7266c84ad8538f76347f1e5488e07cb083855883cd9a6 ;;
  aarch64) arch=ARM64 sum=fd74c0251b136a68532f1cdbe38c3a52c2da1b4f11b0b81f643babfbc36ca595 ;;
  *) arch= ;;
esac
if command -v docker >/dev/null && [[ -n $arch ]] &&
  ! /usr/local/lib/pcmon/trivy --version 2>/dev/null | grep -qF "Version: $TRIVY"; then
  tmp="$(mktemp -d)"
  trap 'rm -rf "$tmp"' EXIT
  echo "downloading Trivy $TRIVY to check containers"
  if curl -fsSL -o "$tmp/trivy.tar.gz" \
      "https://github.com/aquasecurity/trivy/releases/download/v$TRIVY/trivy_${TRIVY}_Linux-$arch.tar.gz" &&
    echo "$sum  $tmp/trivy.tar.gz" | sha256sum --check --status; then
    tar -xzf "$tmp/trivy.tar.gz" -C "$tmp" --no-same-owner trivy
    install -m 0755 "$tmp/trivy" /usr/local/lib/pcmon/trivy
  else
    echo "couldn't download or verify Trivy: containers won't be checked" >&2
  fi
fi

cat > /etc/systemd/system/pcmon-agent.service <<EOF
[Unit]
Description=superfeed PC Monitor agent
After=network-online.target
Wants=network-online.target

[Service]
ExecStart=/usr/bin/env python3 /usr/local/lib/pcmon/pcmon_agent.py --bind $BIND --port $PORT --state /var/lib/pcmon/energy.json${ESTIMATE:+ --estimate $ESTIMATE}
Restart=always
RestartSec=5
Nice=10

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable pcmon-agent.service >/dev/null
systemctl restart pcmon-agent.service
echo "pcmon-agent running on $BIND:$PORT"
