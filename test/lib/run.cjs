// The directory test/run.sh made for this run, and the shell environment inside
// it. There is no default: without a run there is nothing the specs may touch.
const path = require("path");

const DATA_DIR = process.env.MOBUX_DATA_DIR;
if (!DATA_DIR || !process.env.MOBUX_SMOKE_TMUX) {
  throw new Error(
    "no test run is active; start the tests with make, for example: make test-smoke",
  );
}
const SANDBOX_HOME = path.join(DATA_DIR, "home");
const SHELL_ENV = `-e HISTFILE=/dev/null -e HOME=${SANDBOX_HOME}`;

module.exports = { DATA_DIR, SANDBOX_HOME, SHELL_ENV };
