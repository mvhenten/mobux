// Resolve a usable `zsh` binary for the real-shell specs. GitHub's
// `ubuntu-latest` runner does not ship zsh, so it usually comes unpacked from
// its .debs — see apt-shell.cjs.
//
// The extracted binary prints one harmless startup warning ("failed to
// load module `zsh/zle'") because its compiled-in module search path
// points at the real system location zsh would occupy if actually
// installed via dpkg, not this extracted copy — zsh still runs as a full
// interactive shell without it (falls back to a simpler line reader).
// Tests that rely on that stray line being real terminal content (not a
// prompt) can use it as a natural non-prompt fixture.
const { resolveAptShell } = require("./apt-shell.cjs");

function resolveZshBin() {
  return resolveAptShell({
    name: "zsh",
    packages: ["zsh", "zsh-common"],
    // Ubuntu 26.04 ships zsh in /usr/bin, older releases in /bin.
    binPaths: ["usr/bin/zsh", "bin/zsh"],
  }).bin;
}

module.exports = { resolveZshBin };
