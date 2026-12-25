class Dibs < Formula
  desc "Keep coding agents on one Mac off the same simulator, emulator or port"
  homepage "https://github.com/alexxbo/dibs"
  url "https://github.com/alexxbo/dibs/releases/download/v0.0.0/dibs-cli-0.0.0.tgz"
  sha256 "0000000000000000000000000000000000000000000000000000000000000000"
  license "MIT"

  depends_on "node@24"

  def install
    system "npm", "install", *std_npm_args
    # The shebang runs whichever node is first on PATH; the command needs the Node this formula depends on.
    inreplace "#{libexec}/lib/node_modules/dibs-cli/dist/cli.js",
              "#!/usr/bin/env -S node", "#!#{Formula["node@24"].opt_bin}/node"
    bin.install_symlink Dir["#{libexec}/bin/*"]
  end

  test do
    assert_match "dibs", shell_output("#{bin}/dibs --help")
  end
end
