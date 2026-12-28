class Dibs < Formula
  desc "Keep coding agents on one Mac off the same simulator, emulator or port"
  homepage "https://github.com/alexxbo/dibs"
  url "https://github.com/alexxbo/dibs/releases/download/v0.4.2/dibs-cli-0.4.2.tgz"
  sha256 "650e95f882c02a3a8c4e9d17496a97af9fb5114e4e8faf823085e1a40d73139c"
  license "MIT"

  depends_on "node@24"

  def install
    system "npm", "install", *std_npm_args
    # The shebang runs whichever node is first on PATH; the command needs the Node this formula depends on.
    inreplace "#{libexec}/lib/node_modules/dibs-cli/dist/bin.js",
              "#!/usr/bin/env node", "#!#{formula_opt_bin("node@24")}/node"
    bin.install_symlink Dir["#{libexec}/bin/*"]
  end

  def caveats
    <<~EOS
      Homebrew does not update the agent skill in your home folder.
      After the install and after each upgrade, run:
        dibs skill install
    EOS
  end

  test do
    assert_match "dibs", shell_output("#{bin}/dibs --help")
    # The command that the caveat gives.
    system bin/"dibs", "skill", "install"
    assert_path_exists testpath/".claude/skills/dibs/SKILL.md"
  end
end
