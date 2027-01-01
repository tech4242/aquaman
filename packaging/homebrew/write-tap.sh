#!/usr/bin/env bash
# Writes the formula and the cask of one release into a checkout of the tap.
#
#   write-tap.sh <version> <aquaman-coder .tgz> <Aquaman .dmg> <tap folder>
#
# The checksums are those of the two files given, which are the published ones.
set -euo pipefail
V="${1:?version}"; CODER="${2:?tgz}"; IMAGE="${3:?dmg}"; TAP="${4:?tap folder}"
[[ "$V" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "not a release version: $V" >&2; exit 1; }
HERE="$(cd "$(dirname "$0")" && pwd)"
sum() { shasum -a 256 "$1" | cut -d' ' -f1; }
mkdir -p "$TAP/Formula" "$TAP/Casks"
sed -e "s|aquaman-coder-[0-9.]*\.tgz|aquaman-coder-$V.tgz|" -e "s/sha256 \"[0-9a-f]*\"/sha256 \"$(sum "$CODER")\"/" "$HERE/Formula/aquaman.rb" > "$TAP/Formula/aquaman.rb"
sed -e "s/version \"[0-9.]*\"/version \"$V\"/" -e "s/sha256 \"[0-9a-f]*\"/sha256 \"$(sum "$IMAGE")\"/" "$HERE/Casks/aquaman-app.rb" > "$TAP/Casks/aquaman-app.rb"
grep -q "aquaman-coder-$V.tgz" "$TAP/Formula/aquaman.rb" && grep -q "version \"$V\"" "$TAP/Casks/aquaman-app.rb"
! grep -qE '"0{64}"' "$TAP/Formula/aquaman.rb" "$TAP/Casks/aquaman-app.rb"
