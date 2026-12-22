class Dibs < Formula
  desc "Exclusive leases of simulators, emulators, devices and ports on one Mac"
  homepage "https://github.com/alexxbo/dibs"
  url "https://github.com/alexxbo/dibs/releases/download/v0.0.0/dibs-cli-0.0.0.tgz"
  sha256 "0000000000000000000000000000000000000000000000000000000000000000"
  license "MIT"

  depends_on "node"

  def install
    system "npm", "install", *std_npm_args
    bin.install_symlink Dir["#{libexec}/bin/*"]
  end

  test do
    assert_match "dibs", shell_output("#{bin}/dibs --help")
    assert_match "dibs", shell_output("#{bin}/machine --help")
  end
end
