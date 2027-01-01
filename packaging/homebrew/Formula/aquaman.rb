# Installs the npm packages as they are published. `aquaman-coder` depends on
# the same version of `aquaman-proxy`, so installing it brings both commands.
class Aquaman < Formula
  desc "Local credential broker: keeps API keys in your vault and out of files"
  homepage "https://aquaman.sh"
  url "https://registry.npmjs.org/aquaman-coder/-/aquaman-coder-2.0.0.tgz"
  sha256 "0000000000000000000000000000000000000000000000000000000000000000"
  license "Apache-2.0"

  depends_on "node"

  # The commands of an npm install into Homebrew's own Node have the same place.
  link_overwrite "bin/aquaman", "bin/aquaman-coder"

  def install
    # Everything comes from the lockfile inside the package, by checksum. keytar,
    # which talks to the Keychain, is built here by its install script.
    system "npm", "ci", "--omit=dev", *std_npm_args(prefix: false, ignore_scripts: false)
    libexec.install Dir["*"]
    # npm marks the commands of what it installs as executable, and not that of
    # the package it is run in.
    chmod 0755, libexec/"dist/cli/index.js"
    bin.install_symlink libexec/"dist/cli/index.js" => "aquaman-coder"
    bin.install_symlink libexec/"node_modules/aquaman-proxy/dist/cli/index.js" => "aquaman"
  end

  def caveats
    <<~EOS
      Before you uninstall: apps whose keys you moved need aquaman running.
      Put the keys back first (aquaman keys, aquaman keys restore <id>), then
      aquaman service uninstall
    EOS
  end

  test do
    ENV["AQUAMAN_CONFIG_DIR"] = testpath/"config"
    made_up = ["sk", "proj", "Zq7Lx2Vb9N" * 6].join("-")
    (testpath/"app/.env").write "OPENAI_API_KEY=#{made_up}\n"
    assert_match "OPENAI_API_KEY", shell_output("#{bin}/aquaman scan #{testpath}/app")
    assert_match version.to_s, shell_output("#{bin}/aquaman-coder --version")
  end
end
