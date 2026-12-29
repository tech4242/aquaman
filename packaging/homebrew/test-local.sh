#!/usr/bin/env bash
# Installs the formula and the cask from this checkout through a tap on this
# machine only, tries them, and removes them again. Nothing is published:
# the two npm packages come from a small registry on 127.0.0.1, everything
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

for p in proxy coder; do
  mkdir "$WORK/$p"
  (cd "packages/$p" && npm pack --silent --ignore-scripts --pack-destination "$WORK/$p" >/dev/null)
  (cd "$WORK/$p" && tar xzf ./*.tgz && rm ./*.tgz && node -e '
    const fs = require("fs"), f = "package/package.json", p = JSON.parse(fs.readFileSync(f)); p.version = process.argv[1];
    if (p.dependencies["aquaman-proxy"]) p.dependencies["aquaman-proxy"] = process.argv[1];
    fs.writeFileSync(f, JSON.stringify(p));' "$V" && tar czf "../aquaman-$p-$V.tgz" package)
done
cat > "$WORK/registry.cjs" <<'JS'
const fs = require('fs'), http = require('http'), path = require('path'); const [, , dir, v, port] = process.argv;
http.createServer((q, s) => {
  const file = /^\/(aquaman-(?:proxy|coder)-[\d.]+\.tgz)$/.exec(q.url), name = /^\/(aquaman-(proxy|coder))$/.exec(q.url);
  if (file) return void fs.createReadStream(path.join(dir, file[1])).pipe(s);
  if (!name) { s.statusCode = 302; s.setHeader('location', 'https://registry.npmjs.org' + q.url); return void s.end(); }
  const pkg = JSON.parse(fs.readFileSync(path.join(dir, name[2], 'package/package.json')));
  s.setHeader('content-type', 'application/json');
  s.end(JSON.stringify({ name: name[1], 'dist-tags': { latest: v }, versions: { [v]: { ...pkg, dist: { tarball: `http://127.0.0.1:${port}/${name[1]}-${v}.tgz` } } } }));
}).listen(Number(port), '127.0.0.1');
JS
node "$WORK/registry.cjs" "$WORK" "$V" "$PORT" & REG=$!
apps/macos/build.sh --release >/dev/null
ditto -c -k --keepParent apps/macos/build/Aquaman.app "$WORK/Aquaman-$V.zip"

brew tap-new --no-git "$TAP" >/dev/null
DIR="$(brew --repository "$TAP")"; mkdir -p "$DIR/Casks" "$DIR/Formula"
sum() { shasum -a 256 "$1" | cut -d' ' -f1; }
sed -e "s|https://registry.npmjs.org/aquaman-coder/-/|file://$WORK/|" -e "s/sha256 \"0*\"/sha256 \"$(sum "$WORK/aquaman-coder-$V.tgz")\"/" \
    -e "s|ignore_scripts: false)|ignore_scripts: false), \"--registry=http://127.0.0.1:$PORT\"|" packaging/homebrew/Formula/aquaman.rb > "$DIR/Formula/aquaman.rb"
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
