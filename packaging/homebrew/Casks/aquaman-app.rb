cask "aquaman-app" do
  version "2.0.0"
  sha256 "0000000000000000000000000000000000000000000000000000000000000000"

  url "https://github.com/tech4242/aquaman/releases/download/v#{version}/Aquaman-#{version}.zip",
      verified: "github.com/tech4242/aquaman/"
  name "Aquaman"
  desc "Menu bar app that finds API keys in plain text and moves them into your vault"
  homepage "https://aquaman.sh/"

  depends_on macos: ">= :sonoma"
  depends_on formula: "tech4242/tap/aquaman"

  app "Aquaman.app"

  uninstall quit: "sh.aquaman.app"

  zap trash: "~/Library/Preferences/sh.aquaman.app.plist"
end
