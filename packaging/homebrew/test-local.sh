#!/usr/bin/env bash
# Installs the formula and the cask from this checkout through a tap on this
# machine only, tries them, and removes them again. Nothing is published:
# aquaman's own npm packages come from a small registry on 127.0.0.1, everything
# else from the public one.
set -euo pipefail
cd "$(dirname "$0")/../.."
ROOT="$PWD"; WORK="$(mktemp -d)"; V=2.0.0; PORT=4879; TAP=tech4242/tap
export HOMEBREW_NO_AUTO_UPDATE=1 HOMEBREW_NO_INSTALL_CLEANUP=1 HOMEBREW_NO_ENV_HINTS=1 HOMEBREW_NO_INSTALL_UPGRADE=1 HOMEBREW_NO_AUTOREMOVE=1
if brew tap | grep -qx "$TAP"; then echo "$TAP is there already; not touching it"; exit 1; fi
if brew list aquaman >/dev/null 2>&1; then echo "aquaman is installed with Homebrew already"; exit 1; fi
cleanup() {
  brew uninstall --cask aquaman-app >/dev/null 2>&1 || true
  brew uninstall aquaman >/dev/null 2>&1 || true
  brew untrust --formula "$TAP/aquaman" >/dev/null 2>&1 || true
  brew untrust --cask "$TAP/aquaman-app" >/dev/null 2>&1 || true
  brew untap "$TAP" >/dev/null 2>&1 || true
  [ -n "${REG:-}" ] && kill "$REG" 2>/dev/null || true
  rm -rf "$WORK"
}
trap cleanup EXIT

pack() { # <package>: as it would be published, with the version of the release
  mkdir "$WORK/$1"
  (cd "packages/$1" && npm pack --silent --ignore-scripts --pack-destination "$WORK/$1" >/dev/null)
  (cd "$WORK/$1" && tar xzf ./*.tgz && rm ./*.tgz && node -e '
    const fs = require("fs"), f = "package/package.json", p = JSON.parse(fs.readFileSync(f)); p.version = process.argv[1];
    if (p.dependencies["aquaman-proxy"]) p.dependencies["aquaman-proxy"] = process.argv[1];
    fs.writeFileSync(f, JSON.stringify(p));' "$V")
}
# Published this minute, as on the day of a release.
cat > "$WORK/registry.cjs" <<'JS'
const fs = require('fs'), http = require('http'), path = require('path'), crypto = require('crypto'); const [, , dir, v, port] = process.argv;
const at = new Date().toISOString(), tarball = path.join(dir, `aquaman-proxy-${v}.tgz`);
http.createServer((q, s) => {
  if (q.url === `/aquaman-proxy-${v}.tgz`) return void fs.createReadStream(tarball).pipe(s);
  if (q.url !== '/aquaman-proxy') { s.statusCode = 302; s.setHeader('location', 'https://registry.npmjs.org' + q.url); return void s.end(); }
  const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'proxy/package/package.json')));
  const integrity = 'sha512-' + crypto.createHash('sha512').update(fs.readFileSync(tarball)).digest('base64');
  s.setHeader('content-type', 'application/json');
  s.end(JSON.stringify({ name: 'aquaman-proxy', 'dist-tags': { latest: v }, time: { created: at, modified: at, [v]: at }, versions: { [v]: { ...pkg, dist: { integrity, tarball: `http://127.0.0.1:${port}/aquaman-proxy-${v}.tgz` } } } }));
}).listen(Number(port), '127.0.0.1');
JS
pack proxy; tar czf "$WORK/aquaman-proxy-$V.tgz" -C "$WORK/proxy" package
node "$WORK/registry.cjs" "$WORK" "$V" "$PORT" & REG=$!
sleep 1
pack coder; npm_config_cache="$WORK/npm" npm_config_registry="http://127.0.0.1:$PORT" node scripts/lock-coder.mjs "$WORK/coder/package"
(cd "$WORK/coder/package" && npm pack --silent --ignore-scripts --pack-destination "$WORK" >/dev/null)
tar tzf "$WORK/aquaman-coder-$V.tgz" package/npm-shrinkwrap.json >/dev/null || { echo "the lockfile is not in the package"; exit 1; }
apps/macos/build.sh --release >/dev/null
ditto -c -k --keepParent apps/macos/build/Aquaman.app "$WORK/Aquaman-$V.zip"

brew tap-new --no-git "$TAP" >/dev/null
DIR="$(brew --repository "$TAP")"; mkdir -p "$DIR/Casks" "$DIR/Formula"
sum() { shasum -a 256 "$1" | cut -d' ' -f1; }
sed -e "s|https://registry.npmjs.org/aquaman-coder/-/|file://$WORK/|" -e "s/sha256 \"0*\"/sha256 \"$(sum "$WORK/aquaman-coder-$V.tgz")\"/" \
packaging/homebrew/Formula/aquaman.rb > "$DIR/Formula/aquaman.rb"
sed -e "s|url \"https.*\",|url \"file://$WORK/Aquaman-$V.zip\"|" -e '/verified:/d' -e "s/sha256 \"0*\"/sha256 \"$(sum "$WORK/Aquaman-$V.zip")\"/" packaging/homebrew/Casks/aquaman-app.rb > "$DIR/Casks/aquaman-app.rb"
brew trust --formula "$TAP/aquaman" >/dev/null; brew trust --cask "$TAP/aquaman-app" >/dev/null

brew style "$DIR/Formula/aquaman.rb" "$DIR/Casks/aquaman-app.rb" || echo "STYLE PROBLEMS"
brew install --cask --appdir="$WORK/Applications" "$TAP/aquaman-app"
P="$(brew --prefix)"
"$P/bin/aquaman" --version; "$P/bin/aquaman-coder" --version
"$P/bin/aquaman" move --help | head -2
brew test aquaman
find "$(brew --prefix aquaman)/" -name keytar.node | grep Release
ls "$WORK/Applications"; xattr "$WORK/Applications/Aquaman.app" || true
spctl --assess --type execute -v "$WORK/Applications/Aquaman.app" || true
if [ -n "${THEN:-}" ]; then WORK="$WORK" bash "$THEN"; fi
echo "Homebrew: installed, tried, removing again."
