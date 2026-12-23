// Playwright config — runs every spec under BOTH renderer projects so
// the xterm-default (real-user) path and the sterk-experimental path
// both get CI coverage. The previous attempt (PR #94 → reverted in
// PR #96) only exercised sterk and shipped a regression that bricked
// the TWA on first load. See PR #95 / the relanding PR for context.
//
// How renderer selection works:
//   1. The page-level boot script in `render_terminal_page()` reads
//      `localStorage['mobux:renderer']` (default 'xterm') and
//      synchronously injects the matching bundle script tag.
//   2. The shared fixture in `test/fixtures.cjs` reads
//      `testInfo.project.use.renderer` and seeds the localStorage key
//      via `context.addInitScript` so the boot script picks the right
//      bundle. The 'xterm' project actively REMOVES the key so the
//      first-time boot defaults to xterm — i.e. the path real users
//      hit on a fresh device.

const { defineConfig, devices } = require('@playwright/test');

// The specs install into and uninstall from the server's own shell config, so
// they never run against the live instance on :5151. They fall back to it when
// MOBUX_URL is not set; this address goes nowhere and says why.
process.env.MOBUX_URL ||= 'http://mobux-url-not-set.invalid';
for (const name of ['MOBUX_URL', 'MOBUX_STT_URL']) {
  if (process.env[name] && new URL(process.env[name]).port === '5151') {
    throw new Error(`${name} points at the live instance on :5151; use make test-e2e`);
  }
}

module.exports = defineConfig({
  testDir: './test',
  testMatch: '**/*.spec.cjs',
  timeout: 30000,
  retries: 0,
  // Force a single worker so the xterm and sterk projects don't both
  // try to drive the same tmux test session at once. The suite shares
  // server-side state (the MOBUX_TEST_SESSION tmux session) which
  // each project's beforeAll creates and tears down — running them
  // in parallel races on that resource and the boot tests flake.
  workers: 1,
  use: {
    ignoreHTTPSErrors: true,
  },
  projects: [
    {
      name: 'xterm',
      use: {
        browserName: 'chromium',
        ...devices['Pixel 7'],
        // Read by test/fixtures.cjs to seed localStorage['mobux:renderer'].
        renderer: 'xterm',
      },
    },
    {
      name: 'sterk',
      use: {
        browserName: 'chromium',
        ...devices['Pixel 7'],
        renderer: 'sterk',
      },
    },
  ],
});
