// Resolve a shell binary for the real-shell specs without root and without
// requiring it to be preinstalled: the one on PATH, else the .debs unpacked
// into a repo-local, gitignored cache (.tmp/test-<name>/), reused on every
// subsequent run.
//
// `apt-get download` needs no root, only the local package-list cache, which
// ci.yml's own `sudo apt-get install -y tmux` step leaves populated, and
// `dpkg-deb -x` needs none either.
const { execSync, execFileSync } = require("child_process");
const fs = require("fs");
const path = require("path");

function which(bin) {
  try {
    const found = execFileSync("which", [bin], {
      stdio: ["ignore", "pipe", "ignore"],
    })
      .toString()
      .trim();
    return found || null;
  } catch (_) {
    return null;
  }
}

// `binPaths` are where the packages may put the binary, relative to the
// unpacked root. Returns `{ bin, root }`; `root` is null for a shell on PATH.
function resolveAptShell({ name, packages, binPaths }) {
  const onPath = which(name);
  if (onPath) return { bin: onPath, root: null };

  const cacheDir = path.join(__dirname, "..", "..", ".tmp", `test-${name}`);
  const root = path.join(cacheDir, "extracted");
  const extractedBin = () =>
    binPaths.map((p) => path.join(root, p)).find((p) => fs.existsSync(p));
  const cached = extractedBin();
  if (cached) return { bin: cached, root };

  const downloadDebs = () =>
    execSync(`apt-get download ${packages.join(" ")}`, {
      cwd: cacheDir,
      stdio: ["ignore", "pipe", "pipe"],
    });
  fs.mkdirSync(cacheDir, { recursive: true });
  try {
    downloadDebs();
  } catch (_) {
    // Local apt package-list cache missing/stale — refresh once (needs
    // root; the same passwordless-sudo pattern ci.yml's own
    // `sudo apt-get install -y tmux` step already relies on) and retry.
    execSync("sudo apt-get update -qq", { stdio: "inherit" });
    downloadDebs();
  }

  const debs = fs
    .readdirSync(cacheDir)
    .filter((f) => f.endsWith(".deb"))
    .map((f) => path.join(cacheDir, f));
  fs.mkdirSync(root, { recursive: true });
  for (const deb of debs) {
    execFileSync("dpkg-deb", ["-x", deb, root]);
  }

  const bin = extractedBin();
  if (!bin) {
    throw new Error(
      `${name} test fixture: expected binary at ${binPaths.join(" or ")} after extracting ${debs.join(", ")}`,
    );
  }
  return { bin, root };
}

module.exports = { resolveAptShell };
