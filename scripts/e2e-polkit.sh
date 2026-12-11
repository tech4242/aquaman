#!/usr/bin/env bash
# End-to-end: aquaman's approval by password against the polkit a distribution ships.
#
#   scripts/e2e-polkit.sh [debian|fedora|ubuntu ...]      (default: debian fedora ubuntu)
#
# Each run makes a throwaway container (podman or docker; CONTAINER=... chooses), installs
# polkit there, starts a system bus and polkitd by hand, and runs scripts/polkit-e2e/inside.sh:
# the real polkitApprove(), polkitStatus() and terminal agent, and on an image whose Node is
# 18 or later the real CLI and daemon. The password prompt is answered on a pseudo-terminal
# by expect; no desktop authentication agent (GNOME, KDE) is part of this.
#
#   debian  Debian 12, polkit 122
#   fedora  Fedora, polkit 127 when this was written
#   ubuntu  Ubuntu 22.04, polkit 0.105 (no rules.d; its Node is too old for the CLI cases)
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
HERE="$REPO_ROOT/scripts/polkit-e2e"
ENGINE="${CONTAINER:-$(command -v podman || command -v docker || true)}"
[ -n "$ENGINE" ] || { echo "needs podman or docker" >&2; exit 1; }
ESBUILD="$REPO_ROOT/node_modules/.bin/esbuild"
[ -x "$ESBUILD" ] || { echo "needs esbuild in node_modules (npm ci)" >&2; exit 1; }

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
mkdir -p "$WORK/t" "$WORK/aquaman/packages/proxy/dist/cli"
# One file each, so the container needs Node and nothing else. Optional native modules stay outside.
BANNER="import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);"
"$ESBUILD" "$HERE/driver.ts" --bundle --platform=node --format=cjs --target=node12 --log-level=warning --outfile="$WORK/t/driver.cjs"
"$ESBUILD" "$REPO_ROOT/packages/proxy/src/cli/index.ts" --bundle --platform=node --format=esm --target=node18 --log-level=error \
  --external:keytar --external:kdbxweb --external:argon2 --external:@grpc/grpc-js --external:@grpc/proto-loader \
  --banner:js="$BANNER" --outfile="$WORK/aquaman/packages/proxy/dist/cli/index.mjs"
cp "$REPO_ROOT/packages/proxy/package.json" "$WORK/aquaman/packages/proxy/package.json"
cp "$REPO_ROOT/packages/proxy/package.json" "$WORK/aquaman/packages/proxy/dist/package.json"
cp "$HERE/inside.sh" "$HERE/answer.exp" "$HERE/attacker-agent.py" "$WORK/t/"

status=0
for which in "${@:-debian fedora ubuntu}"; do for distro in $which; do
  case "$distro" in
    debian) image=docker.io/library/debian:12
            install='export DEBIAN_FRONTEND=noninteractive; apt-get update -qq && apt-get install -y -qq dbus polkitd pkexec expect procps python3 python3-gi gir1.2-polkit-1.0 nodejs >/dev/null' ;;
    ubuntu) image=docker.io/library/ubuntu:22.04
            install='export DEBIAN_FRONTEND=noninteractive; apt-get update -qq && apt-get install -y -qq dbus policykit-1 expect procps python3 python3-gi gir1.2-polkit-1.0 nodejs >/dev/null' ;;
    fedora) image=registry.fedoraproject.org/fedora:latest
            install='dnf install -y -q dbus-daemon polkit expect procps-ng python3 python3-gobject util-linux passwd shadow-utils nodejs >/dev/null' ;;
    *) echo "usage: $0 [debian|fedora|ubuntu ...]" >&2; exit 1 ;;
  esac
  name="aquaman-polkit-e2e-$distro-$$"
  echo "===== $distro ($image)"
  "$ENGINE" run -d --init --name "$name" "$image" sleep infinity >/dev/null
  "$ENGINE" exec "$name" bash -c "$install"
  "$ENGINE" exec "$name" bash -c '
    useradd -m -s /bin/bash alice && echo "alice:correct-horse" | chpasswd
    useradd -m -s /bin/bash bob && echo "bob:bobpw" | chpasswd
    mkdir -p /t /opt /run/dbus
    dbus-daemon --system --fork --nopidfile
    for p in /usr/lib/polkit-1/polkitd /usr/libexec/polkitd /usr/lib/policykit-1/polkitd /usr/libexec/polkit-1/polkitd; do [ -x "$p" ] && polkitd=$p; done
    setsid "$polkitd" --no-debug >/var/log/polkitd.log 2>&1 &
    sleep 1'
  "$ENGINE" cp "$WORK/t/." "$name:/t/"
  "$ENGINE" cp "$WORK/aquaman" "$name:/opt/aquaman"
  "$ENGINE" exec "$name" bash -c 'chmod -R a+rX /t /opt/aquaman; chmod +x /t/*.sh /t/*.exp /t/*.py'
  "$ENGINE" exec "$name" /t/inside.sh || status=1
  "$ENGINE" rm -f "$name" >/dev/null
done; done
exit $status
