# Installs the npm packages as they are published. `aquaman-coder` depends on
# the same version of `aquaman-proxy`, so installing it brings both commands.
class Aquaman < Formula
  desc "Local credential broker: keeps API keys in your vault and out of files"
  homepage "https://aquaman.sh"
  url "https://registry.npmjs.org/aquaman-coder/-/aquaman-coder-2.0.0.tgz"
  sha256 "0000000000000000000000000000000000000000000000000000000000000000"
  license "Apache-2.0"

  depends_on "node"

  def install
    # keytar, which talks to the Keychain, sets up its native part in an install script.
    system "npm", "install", *std_npm_args(ignore_scripts: false)
    bin.install_symlink libexec/"bin/aquaman-coder"
    bin.install_symlink libexec/"lib/node_modules/aquaman-coder/node_modules/aquaman-proxy/dist/cli/index.js" => "aquaman"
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
    (testpath/"app/.env").write "OPENAI_API_KEY=#{"sk-"}proj-#{"Zq7Lx2Vb9N" * 6}\n"
    assert_match "OPENAI_API_KEY", shell_output("#{bin}/aquaman scan #{testpath}/app")
    assert_match version.to_s, shell_output("#{bin}/aquaman-coder --version")
  end
end
