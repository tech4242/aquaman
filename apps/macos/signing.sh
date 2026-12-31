#!/usr/bin/env bash
# Puts the signing certificate of a CI run into a keychain of its own, and takes
# it out again. For a machine that is thrown away afterwards: it changes which
# keychains are searched.
#
#   signing.sh up <folder>    reads CERTIFICATE (base64 of a .p12), CERTIFICATE_PASSWORD and
#                             NOTARY_KEY_TEXT; prints SIGN_IDENTITY=… and NOTARY_KEY=…
#   signing.sh down <folder>
set -euo pipefail
[ -n "${CI:-}" ] || { echo "only for CI" >&2; exit 1; }
WORK="${2:?folder}"
CHAIN="$WORK/signing.keychain-db"
if [ "$1" = "down" ]; then
  security delete-keychain "$CHAIN" 2>/dev/null || true
  rm -rf "$WORK"
  exit 0
fi
umask 077
mkdir -p "$WORK"
for name in CERTIFICATE CERTIFICATE_PASSWORD NOTARY_KEY_TEXT; do
  [ -n "${!name:-}" ] || { echo "::error::the secret for $name is not set" >&2; exit 1; }
done
PASSWORD="$(openssl rand -hex 24)"
echo "::add-mask::$PASSWORD" >&2
base64 --decode <<<"$CERTIFICATE" > "$WORK/certificate.p12"
printf '%s\n' "$NOTARY_KEY_TEXT" > "$WORK/notary.p8"
{
  security create-keychain -p "$PASSWORD" "$CHAIN"
  security set-keychain-settings -lut 7200 "$CHAIN"
  security unlock-keychain -p "$PASSWORD" "$CHAIN"
  security import "$WORK/certificate.p12" -k "$CHAIN" -P "$CERTIFICATE_PASSWORD" -f pkcs12 -T /usr/bin/codesign
  security set-key-partition-list -S apple-tool:,apple: -s -k "$PASSWORD" "$CHAIN"
  security list-keychains -d user -s "$CHAIN" login.keychain-db
} >/dev/null
rm "$WORK/certificate.p12"
IDENTITY="$(security find-identity -v -p codesigning "$CHAIN" | sed -n 's/.*) \([0-9A-F]\{40\}\) "Developer ID Application: .*/\1/p' | head -1)"
[ -n "$IDENTITY" ] || { echo "::error::the certificate is not a valid Developer ID Application certificate" >&2; exit 1; }
echo "SIGN_IDENTITY=$IDENTITY"
echo "NOTARY_KEY=$WORK/notary.p8"
