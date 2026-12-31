#!/usr/bin/env bash
# Builds the disk image that the website and the Homebrew cask download:
# build/Aquaman-<version>.dmg, with the app for both kinds of Mac.
#
# With SIGN_IDENTITY (a Developer ID) the app and the image are signed, sent to
# Apple's notary service and stapled, so that they also open without a network.
# That needs NOTARY_KEY (path of the App Store Connect key), NOTARY_KEY_ID and
# NOTARY_ISSUER. Without SIGN_IDENTITY the image is for trying on this Mac only.
set -euo pipefail
cd "$(dirname "$0")"
if [ -n "${SIGN_IDENTITY:-}" ]; then : "${NOTARY_KEY:?}" "${NOTARY_KEY_ID:?}" "${NOTARY_ISSUER:?}"; fi
VERSION="$(sed -n 's/^  "version": "\(.*\)",$/\1/p' ../../package.json)"
APP=build/Aquaman.app
DMG="build/Aquaman-$VERSION.dmg"

notarize() { # <file>: Apple's answer, and its log when that is not "Accepted"
  local access=(--key "$NOTARY_KEY" --key-id "$NOTARY_KEY_ID" --issuer "$NOTARY_ISSUER") answer status id
  answer="$(xcrun notarytool submit "$1" "${access[@]}" --wait --timeout 45m --output-format json)" || true
  status="$(plutil -extract status raw -o - - <<<"$answer" 2>/dev/null || true)"
  id="$(plutil -extract id raw -o - - <<<"$answer" 2>/dev/null || true)"
  echo "notary: $(basename "$1") ${status:-no answer}"
  [ "$status" = "Accepted" ] && return
  [ -z "$id" ] || xcrun notarytool log "$id" "${access[@]}" || true
  return 1
}

./build.sh --release
if [ -n "${SIGN_IDENTITY:-}" ]; then
  ditto -c -k --keepParent "$APP" build/notary.zip
  notarize build/notary.zip
  xcrun stapler staple "$APP"
fi

mkdir build/image
ditto "$APP" build/image/Aquaman.app
ln -s /Applications build/image/Applications
hdiutil create -quiet -volname Aquaman -srcfolder build/image -fs HFS+ -format UDZO "$DMG"

if [ -n "${SIGN_IDENTITY:-}" ]; then
  codesign --sign "$SIGN_IDENTITY" --timestamp "$DMG"
  notarize "$DMG"
  xcrun stapler staple "$DMG"
  # What a Mac asks before it opens a download.
  spctl --assess --type execute -v "$APP"
  spctl --assess --type open --context context:primary-signature -v "$DMG"
fi
echo "built $DMG"
