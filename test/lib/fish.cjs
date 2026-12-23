// Resolve a command line that starts fish for the real-shell specs, unpacked
// from its .debs when it is not installed — see apt-shell.cjs.
const { execFileSync } = require("child_process");
const fs = require("fs");
const path = require("path");
const { resolveAptShell } = require("./apt-shell.cjs");

function resolveFishCommand() {
  const { bin, root } = resolveAptShell({
    name: "fish",
    packages: ["fish", "fish-common", "libpcre2-32-0"],
    binPaths: ["usr/bin/fish"],
  });
  if (!root) return bin;

  // fish 3 only takes its functions and key bindings from beside its own
  // binary when both share/fish and etc/fish are there.
  const etc = path.join(root, "usr", "etc");
  if (!fs.existsSync(etc)) fs.symlinkSync("../etc", etc);
  const libs = execFileSync("find", [root, "-name", "libpcre2-32.so.0"])
    .toString()
    .trim();
  return `env LD_LIBRARY_PATH=${path.dirname(libs)} ${bin}`;
}

module.exports = { resolveFishCommand };
