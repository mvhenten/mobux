// SPA coverage — the modern Preact/Wouter UI served by the Rust binary at
// `/app` (web/spa → web/static/spa, embedded via RustEmbed, served by
// serve_spa_index + serve_static). The old Rust-rendered UI at `/` is covered
// by smoke.spec.cjs / critical-path.spec.cjs; this spec is the SPA's own
// CI safety net so `/app` can never silently regress to feature parity gaps.
//
// Runs against the SAME isolated smoke instance as the rest of the suite
// (MOBUX_URL, basic auth from MOBUX_USER/MOBUX_PASS), so it never touches the
// live :5151 server or the live sqlite DB. The smoke harness builds the SPA
// via `make build` before it starts, so `/app` is live.
//
// Routing: the SPA uses hash locations under the /app route
// (`/app#/`, `/app#/settings`, `/app#/install`, `/app#/s/<name>`), parallel to
// the Rust pages. Modeled on web/spa/verify.prod.spec.mjs, adapted to the
// standard fixtures + smoke harness and extended with the full session
// create → terminal → rename → kill lifecycle.

const { test, expect } = require("./fixtures.cjs");
const { execSync } = require("child_process");
const fs = require("fs");
const http = require("http");
const path = require("path");
const { resolveZshBin } = require("./lib/zsh.cjs");

const BASE = process.env.MOBUX_URL || "https://localhost:5151";
const APP = `${BASE}/app`;
const USER = process.env.MOBUX_USER || "";
const PASS = process.env.MOBUX_PASS || "";
const AUTH =
  USER && PASS
    ? "Basic " + Buffer.from(`${USER}:${PASS}`).toString("base64")
    : null;

const {
  createTmuxRunner,
  SMOKE_TMUX_SOCKET,
  waitForClientAttached,
} = require("./lib/tmux.cjs");

// Dedicated tmux server/session, identical convention to smoke.spec.cjs, so
// SPA session ops drive the smoke instance's tmux without colliding with the
// host's default tmux server.
const SANDBOX_HOME = process.env.MOBUX_TEST_HOME || "/tmp/mobux-smoke/home";
const SHELL_ENV = `-e HISTFILE=/dev/null -e HOME=${SANDBOX_HOME}`;
const OSC_CWD = `${SANDBOX_HOME}/osc133-cwd`;
const tmux = createTmuxRunner(SMOKE_TMUX_SOCKET);

// Unique session names per run so the create/rename/kill lifecycle never
// collides with a leftover from a previous run or the smoke seed session.
const SEED = `spa-seed-${process.pid}`;

test.use({
  ...(AUTH ? { extraHTTPHeaders: { Authorization: AUTH } } : {}),
});

test.beforeAll(() => {
  // A guaranteed session so Home always has a row to render even on a fresh
  // smoke instance, and so the terminal-island test has something to attach to
  // if the in-test create races tmux startup.
  try {
    tmux(`kill-session -t ${SEED}`);
  } catch (_) {}
  tmux(`new-session -d -s ${SEED} ${SHELL_ENV} "bash --norc --noprofile"`);
  tmux(`send-keys -t ${SEED} "PS1='\\$ '" Enter`);
  tmux(`send-keys -t ${SEED} "clear" Enter`);
  execSync("sleep 0.3");
});

test.afterAll(() => {
  try {
    tmux(`kill-session -t ${SEED}`);
  } catch (_) {}
});

// ── app shell + home ────────────────────────────────────────────────────────

test("app route serves the SPA shell and Home lists sessions", async ({
  page,
}) => {
  await page.goto(`${APP}#/`, { waitUntil: "networkidle" });
  await expect(page.locator("#app")).toHaveCount(1);

  // Current header: `mobux` wordmark (home link), gear button.
  // No old-style text tabs (.spa-nav / Home / Install tabs).
  await expect(page.locator(".app-wordmark")).toBeVisible();
  await expect(
    page.locator('button.header-icon-btn[aria-label="Settings"]'),
  ).toBeVisible();

  // Explicitly assert old nav tabs are gone (regression guard).
  await expect(page.locator(".spa-nav")).toHaveCount(0);
  await expect(page.locator(".spa-nav a", { hasText: "Home" })).toHaveCount(0);
  await expect(page.locator(".spa-nav a", { hasText: "Install" })).toHaveCount(
    0,
  );

  // The seed session renders a row.
  await expect(page.locator("#sessionList .session-item").first()).toBeVisible({
    timeout: 8000,
  });
  const names = await page
    .locator("#sessionList .session-name")
    .allTextContents();
  expect(names.some((n) => n.trim() === SEED)).toBeTruthy();

  // Create FAB present.
  await expect(page.locator("#fabNew")).toBeVisible();
});

// lib/base.js derives the SPA's mount prefix from the entry script's own URL.
// A shell that stopped matching that selector would send the helper silently
// back to the bare root, so pin the coupling to the really-served document.
test("the served shell carries the entry script the base helper reads", async ({
  page,
}) => {
  await page.goto(`${APP}#/`, { waitUntil: "networkidle" });
  const src = await page.evaluate(
    () =>
      document.querySelector('script[type="module"][src*="/static/spa/"]')
        ?.src || null,
  );
  expect(src).toBeTruthy();
  expect(new URL(src).pathname).toMatch(/^\/static\/spa\//);
});

// Android Chrome opens a navigation outside the installed app's scope in a
// browser-chromed window (#366), so the shell must link a manifest whose
// scope covers /app.
test("/app links a standalone manifest whose scope covers /app", async ({
  page,
}) => {
  await page.goto(`${APP}#/`, { waitUntil: "networkidle" });
  const href = await page.evaluate(
    () => document.querySelector('link[rel="manifest"]')?.href || null,
  );
  expect(href).toBeTruthy();

  const res = await page.request.get(href);
  expect(res.status()).toBe(200);
  const manifest = await res.json();
  expect(manifest.display).toBe("standalone");

  const scope = new URL(manifest.scope, href);
  const app = new URL(APP);
  expect(scope.origin).toBe(app.origin);
  expect(app.pathname.startsWith(scope.pathname)).toBeTruthy();
  expect(new URL(manifest.start_url, href).pathname).toBe(app.pathname);
});

test("opening a session from Home stays in the same document", async ({
  page,
}) => {
  const popups = [];
  page.context().on("page", (p) => popups.push(p));
  page.on("popup", (p) => popups.push(p));

  await page.goto(`${APP}#/`, { waitUntil: "networkidle" });
  await page.evaluate(() => {
    window.__mobuxMarker = "kept";
  });

  const row = page
    .locator("#sessionList .session-item")
    .filter({ has: page.locator(".session-name", { hasText: SEED }) });
  await row.first().click();
  await expect(page).toHaveURL(new RegExp(`/s/.*${SEED}`), { timeout: 8000 });

  expect(await page.evaluate(() => window.__mobuxMarker)).toBe("kept");
  expect(popups).toHaveLength(0);
});

// ── server-synced UI preferences (#211) ───────────────────────────────

const PREF_DEFAULTS = {
  renderer: "xterm",
  theme: "tomorrow-night-soft",
  default_view: "xterm",
  osc133_hint_dismissed: false,
  listen_voice: "",
  listen_rate: 1.0,
  listen_pitch: 1.0,
  selected_node: "",
  drawer_favourites: [],
};

async function putPrefs(page, prefs) {
  const res = await page.request.put(`${BASE}/api/settings/preferences`, {
    data: prefs,
  });
  if (!res.ok()) throw new Error(`PUT preferences: ${res.status()}`);
}

// The selected Home node is a server-held preference now (no client storage),
// so seed and read it through /api/settings/preferences, not localStorage.
async function seedSelectedNode(page, name) {
  const cur = await (
    await page.request.get(`${BASE}/api/settings/preferences`)
  ).json();
  await putPrefs(page, { ...cur, selected_node: name });
}

async function readSelectedNode(page) {
  const p = await (
    await page.request.get(`${BASE}/api/settings/preferences`)
  ).json();
  return p.selected_node;
}

test("preferences API round-trips the whole blob", async ({ page }) => {
  await page.goto(`${APP}#/`, { waitUntil: "networkidle" });

  // A fresh row seeds to defaults; renderer/theme are always present strings.
  const initial = await page.evaluate(async () =>
    (await fetch("/api/settings/preferences")).json(),
  );
  expect(typeof initial.renderer).toBe("string");
  expect(typeof initial.theme).toBe("string");

  const put = {
    renderer: "sterk",
    theme: "nord",
    default_view: "reader",
    osc133_hint_dismissed: true,
    listen_voice: "Daniel",
    listen_rate: 1.4,
    listen_pitch: 0.8,
  };
  try {
    const status = await page.evaluate(async (body) => {
      const r = await fetch("/api/settings/preferences", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      return r.status;
    }, put);
    expect(status).toBe(204);

    const got = await page.evaluate(async () =>
      (await fetch("/api/settings/preferences")).json(),
    );
    expect(got).toMatchObject(put);
  } finally {
    await putPrefs(page, PREF_DEFAULTS);
  }
});

test("terminal island reads the server renderer preference", async ({
  page,
}) => {
  // Set the renderer to sterk on the server, then load a terminal fresh: the
  // island must load the sterk vendor bundle, proving it booted from the
  // server preference — there is no per-device localStorage renderer anymore.
  await page.goto(`${APP}#/`, { waitUntil: "networkidle" });
  await putPrefs(page, { ...PREF_DEFAULTS, renderer: "sterk" });
  try {
    // about:blank first, so navigating to the terminal route is a full document
    // load (not a hash-only change) and main.jsx re-runs — re-hydrating prefs
    // before the island boots.
    await page.goto("about:blank");
    const sterkBundle = page.waitForRequest(
      /\/static\/vendor\/sterk\.bundle\.js/,
      { timeout: 20000 },
    );
    await page.goto(`${APP}#/s/${SEED}`, { waitUntil: "domcontentloaded" });
    await sterkBundle;
  } finally {
    await putPrefs(page, PREF_DEFAULTS);
  }
});

test("settings cards render the seeded server preferences, not built-in defaults", async ({
  page,
}) => {
  // Regression test for a bug caught in review: RendererCard/ListenCard used
  // to initialize their signals from getPref() at module-eval time, which
  // runs before main.jsx's boot() has awaited hydrate(). That raced hydrate
  // and rendered built-in defaults (xterm/1.0/1.0) even though the server
  // held sterk/1.4 — and saving from that stale state reset the untouched
  // prefs back to defaults. Both cards now read on mount instead (like
  // ThemeCard already did), so a fresh load must show the seeded values.
  const seeded = {
    renderer: "sterk",
    theme: "nord",
    default_view: "reader",
    osc133_hint_dismissed: true,
    listen_voice: "",
    listen_rate: 1.4,
    listen_pitch: 0.6,
  };
  await page.goto(`${APP}#/`, { waitUntil: "networkidle" });
  await putPrefs(page, seeded);
  try {
    await page.goto("about:blank");
    await page.goto(`${APP}#/settings`, { waitUntil: "networkidle" });

    await expect(page.locator("#renderer-picker select")).toHaveValue("sterk");

    await page.goto(`${APP}#/settings/listen`, { waitUntil: "networkidle" });
    const capable = await page.locator("#listenCapable").isVisible();
    if (capable) {
      await expect(page.locator("#listenRate")).toHaveValue("1.4");
      await expect(page.locator("#listenPitch")).toHaveValue("0.6");
    }
  } finally {
    await putPrefs(page, PREF_DEFAULTS);
  }
});

test("changing one preference does not reset the others (GET-merge-PUT)", async ({
  page,
}) => {
  // Regression test for a bug caught in review: prefs.js used to PUT the
  // tab's boot-time snapshot on every change. Seed a full set of non-default
  // values, change only the renderer through the UI, and confirm every other
  // field the seed set is still intact server-side afterward.
  const seeded = {
    renderer: "xterm",
    theme: "nord",
    default_view: "reader",
    osc133_hint_dismissed: true,
    listen_voice: "",
    listen_rate: 1.4,
    listen_pitch: 0.6,
  };
  await page.goto(`${APP}#/`, { waitUntil: "networkidle" });
  await putPrefs(page, seeded);
  try {
    await page.goto("about:blank");
    await page.goto(`${APP}#/settings`, { waitUntil: "networkidle" });

    await page.locator("#renderer-picker select").selectOption("sterk");
    await expect(
      page.locator("#renderer-picker .settings-status"),
    ).toContainText("Saved", { timeout: 10000 });
    await expect(page.locator("[data-renderer-probe]")).toHaveCount(0);

    const after = await page.evaluate(async () =>
      (await fetch("/api/settings/preferences")).json(),
    );
    expect(after.renderer).toBe("sterk");
    expect(after).toMatchObject({
      theme: "nord",
      default_view: "reader",
      osc133_hint_dismissed: true,
      listen_rate: 1.4,
      listen_pitch: 0.6,
    });
  } finally {
    await putPrefs(page, PREF_DEFAULTS);
  }
});

const RENDERER_BUNDLES = {
  xterm: /\/static\/vendor\/xterm\.bundle\.js/,
  sterk: /\/static\/vendor\/sterk\.bundle\.js/,
};

function rendererSwitch(testInfo) {
  const from = testInfo.project.use.renderer || "xterm";
  return { from, to: from === "sterk" ? "xterm" : "sterk" };
}

async function storedRenderer(page) {
  return page
    .evaluate(async () => (await fetch("/api/settings/preferences")).json())
    .then((p) => p.renderer);
}

test("a renderer switch is refused when the target bundle is missing", async ({
  page,
}, testInfo) => {
  const { from, to } = rendererSwitch(testInfo);
  await page.route(RENDERER_BUNDLES[to], (route) =>
    route.fulfill({ status: 404, body: "not found" }),
  );
  await page.goto(`${APP}#/settings`, { waitUntil: "networkidle" });
  await page.locator("#renderer-picker select").selectOption(to);

  const error = page.locator("#renderer-probe-error");
  await expect(error).toContainText(
    `/static/vendor/${to}.bundle.js returned HTTP 404`,
    { timeout: 10000 },
  );
  await expect(error).toContainText("reinstall mobux");
  await expect(
    error.locator("a", { hasText: "Report an issue" }),
  ).toHaveAttribute("href", /github\.com\/mvhenten\/mobux\/issues\/new/);
  await expect(page.locator("#renderer-picker select")).toHaveValue(from);
  await expect(page.locator("#renderer-picker select")).toBeEnabled();
  expect(await storedRenderer(page)).toBe(from);
});

test("PUT rejects an invalid renderer/default_view with 400", async ({
  page,
}) => {
  await page.goto(`${APP}#/`, { waitUntil: "networkidle" });
  const badRenderer = await page.evaluate(async () => {
    const r = await fetch("/api/settings/preferences", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        renderer: "not-a-renderer",
        theme: "nord",
        default_view: "xterm",
        osc133_hint_dismissed: false,
        listen_voice: "",
        listen_rate: 1.0,
        listen_pitch: 1.0,
      }),
    });
    return r.status;
  });
  expect(badRenderer).toBe(400);

  const badView = await page.evaluate(async () => {
    const r = await fetch("/api/settings/preferences", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        renderer: "xterm",
        theme: "nord",
        default_view: "not-a-view",
        osc133_hint_dismissed: false,
        listen_voice: "",
        listen_rate: 1.0,
        listen_pitch: 1.0,
      }),
    });
    return r.status;
  });
  expect(badView).toBe(400);

  // Neither rejected write should have touched the stored row.
  const got = await page.evaluate(async () =>
    (await fetch("/api/settings/preferences")).json(),
  );
  expect(got.renderer).not.toBe("not-a-renderer");
  expect(got.default_view).not.toBe("not-a-view");
});

// ── session lifecycle: create → rename → kill, all via the SPA UI ───────────

// Reveal a row's hidden swipe action (rename/kill sit behind .session-item).
// Drives the same touch gesture a user would: swipe right (dir=1) to reveal
// rename, left (dir=-1) to reveal kill. Mirrors Home.jsx's swipe handler.
async function swipeReveal(page, rowName, dir) {
  await page.evaluate(
    ({ rowName, dir }) => {
      const row = document.querySelector(
        `#sessionList .swipe-row[data-name="${rowName}"]`,
      );
      const item = row.querySelector(".session-item");
      const rect = item.getBoundingClientRect();
      const y = rect.top + rect.height / 2;
      const x0 = rect.left + rect.width / 2;
      const mkTouch = (clientX) =>
        new Touch({ identifier: 0, target: item, clientX, clientY: y });
      const fire = (type, touches) =>
        item.dispatchEvent(
          new TouchEvent(type, { bubbles: true, cancelable: true, touches }),
        );
      fire("touchstart", [mkTouch(x0)]);
      fire("touchmove", [mkTouch(x0 + dir * 90)]);
      // touchend reads currentX from the last move; touches list is empty.
      fire("touchend", []);
    },
    { rowName, dir },
  );
}

test("session lifecycle: create, rename, and kill through the SPA", async ({
  page,
}) => {
  const name = `spa-life-${process.pid}-${Date.now() % 100000}`;
  const renamed = `${name}-r`;

  await page.goto(`${APP}#/`, { waitUntil: "networkidle" });

  // CREATE via the FAB dialog.
  await page.locator("#fabNew").click();
  await expect(page.locator("#newSessionDialog")).toBeVisible();
  await page.locator("#sessionName").fill(name);
  await page.locator("#newSessionForm .btn-create").click();
  const row = page.locator(`#sessionList .swipe-row[data-name="${name}"]`);
  await expect(row).toBeVisible({ timeout: 8000 });
  // Confirm the backend actually has it.
  let api = await page.evaluate(async () =>
    (await fetch("/api/sessions")).json(),
  );
  let list = (Array.isArray(api) ? api : api.sessions || []).map((s) =>
    typeof s === "string" ? s : s.name,
  );
  expect(list).toContain(name);

  // RENAME (prompt-driven) — swipe right to reveal, then accept the prompt.
  page.once("dialog", (d) => d.accept(renamed));
  await swipeReveal(page, name, 1);
  await row.locator(".rename-btn").click();
  await expect(
    page.locator(`#sessionList .swipe-row[data-name="${renamed}"]`),
  ).toBeVisible({ timeout: 8000 });
  api = await page.evaluate(async () => (await fetch("/api/sessions")).json());
  list = (Array.isArray(api) ? api : api.sessions || []).map((s) =>
    typeof s === "string" ? s : s.name,
  );
  expect(list).toContain(renamed);
  expect(list).not.toContain(name);

  // KILL (confirm-driven) — swipe left to reveal, then accept the confirm.
  page.once("dialog", (d) => d.accept());
  await swipeReveal(page, renamed, -1);
  await page
    .locator(`#sessionList .swipe-row[data-name="${renamed}"] .kill-btn`)
    .click();
  await expect(
    page.locator(`#sessionList .swipe-row[data-name="${renamed}"]`),
  ).toHaveCount(0, { timeout: 8000 });
  api = await page.evaluate(async () => (await fetch("/api/sessions")).json());
  list = (Array.isArray(api) ? api : api.sessions || []).map((s) =>
    typeof s === "string" ? s : s.name,
  );
  expect(list).not.toContain(renamed);
});

// ── terminal island: mounts + PTY WebSocket connects ───────────────────────

test("terminal island mounts and the PTY websocket connects", async ({
  page,
}) => {
  // Attach to the guaranteed seed session.
  const wsConnected = new Promise((resolve) => {
    page.on("websocket", (ws) => {
      if (ws.url().includes(`/ws/${encodeURIComponent(SEED)}`))
        resolve(ws.url());
    });
  });

  await page.goto(`${APP}#/s/${encodeURIComponent(SEED)}`, {
    waitUntil: "networkidle",
  });

  // Island scaffold present (the engine binds to #terminal).
  await expect(page.locator("#terminal")).toHaveCount(1);

  const wsUrl = await Promise.race([
    wsConnected,
    new Promise((_, rej) =>
      setTimeout(() => rej(new Error("ws timeout")), 15000),
    ),
  ]);
  expect(wsUrl).toContain(`/ws/${encodeURIComponent(SEED)}`);

  // Observability (#213): the attach carries the SPA's own loaded-bundle hash
  // as `&build=<hash>` so a stale tab identifies itself in the server's attach
  // log. The value is Vite's `assets/index-<hash>.js` filename hash, so it's
  // present in any real built SPA.
  expect(wsUrl).toMatch(/[?&]build=[\w-]+/);

  // Engine actually rendered into the host (xterm/sterk attaches a child).
  await page.waitForFunction(
    () => {
      const t = document.getElementById("terminal");
      return t && t.childElementCount > 0;
    },
    { timeout: 15000 },
  );
});

// Regression: the desktop top bar's attach button used to be a dead button
// on any upload failure — createAttachAction was wired with no `onError`
// and top-bar.js had no error surface at all. That was always a gap, but
// remote uploads (this PR) added a whole new likely-failure class (ssh
// down, remote mkdir denied, disk full) on top of a local `fs::write` that
// essentially never fails. This drives the real desktop code path (forces
// non-touch so the top bar mounts instead of the mobile input bar) and
// asserts the server's actual error text reaches the user, not silence.
// Standing rule: no toast/snackbar/auto-dismissing banner, anywhere — it
// vanishes before it can be read or acted on. The attach failure surface
// (input-actions.js's createAttachErrorSurface, shared by both bars) is a
// PERSISTENT inline element instead: it stays until dismissed or the next
// attempt succeeds. These specs assert against computed visibility
// (`toBeVisible()`/`not.toBeVisible()`), never `el.hidden` or a `.hidden`
// class check alone — an author `display` rule can beat the `[hidden]`
// attribute, so only the rendered result proves the element is actually
// shown or hidden.
const ATTACH_SERVER_ERROR =
  "remote upload to gpubox failed: mkdir: cannot create directory: Permission denied";

function mockUploadFailure(page) {
  return page.route(/\/api\/upload(\?.*)?$/, (route) =>
    route.fulfill({
      status: 500,
      contentType: "text/plain",
      body: ATTACH_SERVER_ERROR,
    }),
  );
}

function mockUploadSuccess(page) {
  return page.route(/\/api\/upload(\?.*)?$/, (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        path: "/tmp/mobux-uploads/1-note.txt",
        size: 5,
        name: "note.txt",
      }),
    }),
  );
}

async function attachFile(page) {
  await page.locator('input[type="file"]').setInputFiles({
    name: "note.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("hello"),
  });
}

test.describe("desktop top bar: attach failure surfaces a real, persistent error", () => {
  test.use({ viewport: { width: 1280, height: 800 }, hasTouch: false });

  test("a failed upload shows the server's error text and never auto-dismisses", async ({
    page,
  }) => {
    await mockUploadFailure(page);

    await page.goto(`${APP}#/s/${encodeURIComponent(SEED)}`, {
      waitUntil: "networkidle",
    });

    await expect(page.locator("#mobux-top-bar")).toHaveCount(1);
    const surface = page.locator("#mobux-top-bar .mobux-attach-error");
    await expect(surface).not.toBeVisible();

    await attachFile(page);

    await expect(surface).toBeVisible();
    await expect(surface).toContainText(
      `Attach failed: ${ATTACH_SERVER_ERROR}`,
    );
    // The old toast auto-hid after 4s — wait well past that and confirm it
    // is still rendered, proving there is no timer making it disappear.
    await page.waitForTimeout(4500);
    await expect(surface).toBeVisible();
    await expect(surface).toContainText(
      `Attach failed: ${ATTACH_SERVER_ERROR}`,
    );
  });

  test("dismissing the error hides it; a later successful attempt also clears it", async ({
    page,
  }) => {
    await mockUploadFailure(page);
    await page.goto(`${APP}#/s/${encodeURIComponent(SEED)}`, {
      waitUntil: "networkidle",
    });
    const surface = page.locator("#mobux-top-bar .mobux-attach-error");

    await attachFile(page);
    await expect(surface).toBeVisible();

    await surface.locator(".mobux-attach-error-dismiss").click();
    await expect(surface).not.toBeVisible();

    // Re-show it, then prove a SUCCESSFUL attempt clears it too (not just
    // manual dismissal).
    await attachFile(page);
    await expect(surface).toBeVisible();

    await mockUploadSuccess(page);
    await attachFile(page);
    await expect(surface).not.toBeVisible();

    // The successful attach just dropped an uploaded path onto SEED's shell
    // prompt, uncommitted (createAttachAction's send(path) never follows
    // with Enter — the path is meant for the user to review/extend). SEED
    // is a real, persistent shell shared by every other test in this file;
    // left as-is, that dangling text sits on the prompt and corrupts
    // whatever the next test sends into the same session. Clear it back to
    // a bare prompt (Ctrl-U discards the uncommitted line).
    tmux(`send-keys -t ${SEED} C-u`);
  });

  test("the failure surface carries a prefilled report-issue link", async ({
    page,
  }) => {
    await mockUploadFailure(page);
    await page.goto(`${APP}#/s/${encodeURIComponent(SEED)}`, {
      waitUntil: "networkidle",
    });
    const surface = page.locator("#mobux-top-bar .mobux-attach-error");

    await attachFile(page);
    await expect(surface).toBeVisible();

    const reportLink = surface.locator(".mobux-attach-error-link");
    await expect(reportLink).toBeVisible();
    const href = await reportLink.getAttribute("href");
    const url = new URL(href);
    expect(url.origin + url.pathname).toBe(
      "https://github.com/mvhenten/mobux/issues/new",
    );
    // URLSearchParams (not raw decodeURIComponent) correctly turns the
    // `+`-for-space form-encoding back into spaces.
    expect(url.searchParams.get("body")).toContain(ATTACH_SERVER_ERROR);
  });

  // Regression: `#mobux-top-bar button` (id + type selector, specificity
  // 1,0,1) beat `.mobux-attach-error .mobux-attach-error-dismiss` (two
  // classes, specificity 0,2,0) — every declaration on the dismiss button
  // lost the cascade and it rendered as a full grey bordered top-bar
  // button (min-width 32px, height 28px, the same chrome as 📎/🎤/⚙).
  // Scoping the top-bar rule to `#mobux-top-bar-row button` fixes it. This
  // asserts the actual COMPUTED style, not just that some CSS text exists.
  test("the dismiss button keeps its own compact styling, not the top-bar button chrome", async ({
    page,
  }) => {
    await mockUploadFailure(page);
    await page.goto(`${APP}#/s/${encodeURIComponent(SEED)}`, {
      waitUntil: "networkidle",
    });
    const surface = page.locator("#mobux-top-bar .mobux-attach-error");

    await attachFile(page);
    await expect(surface).toBeVisible();

    const dismiss = surface.locator(".mobux-attach-error-dismiss");
    const style = await dismiss.evaluate((el) => {
      const cs = getComputedStyle(el);
      return {
        minWidth: cs.minWidth,
        height: cs.height,
        background: cs.backgroundColor,
        border: cs.borderStyle,
      };
    });
    // The top-bar toolbar button chrome this must NOT have.
    expect(style.minWidth).not.toBe("32px");
    expect(style.height).not.toBe("28px");
    expect(style.background).not.toBe("rgb(29, 33, 39)");
    expect(style.border).not.toBe("solid");
    // input-actions.js's own rule: transparent background, no border.
    expect(style.background).toBe("rgba(0, 0, 0, 0)");
    expect(style.border).toBe("none");
  });

  // A persistent, dismissible error demanding action is role="alert", not
  // role="status"/aria-live="polite" — and scoped to the text that actually
  // changes, not the whole surface (so re-showing an error doesn't also
  // re-announce the report-issue link and dismiss button's labels).
  test("the error text carries role=alert, scoped to the text itself", async ({
    page,
  }) => {
    await mockUploadFailure(page);
    await page.goto(`${APP}#/s/${encodeURIComponent(SEED)}`, {
      waitUntil: "networkidle",
    });
    const surface = page.locator("#mobux-top-bar .mobux-attach-error");
    await attachFile(page);
    await expect(surface).toBeVisible();

    await expect(surface.locator(".mobux-attach-error-text")).toHaveAttribute(
      "role",
      "alert",
    );
    // The link/dismiss button must not be inside their own separate live
    // region, and the container itself carries no role of its own.
    await expect(surface).not.toHaveAttribute("role", /.+/);
  });

  // A proxy's HTML error page or a runaway stack trace must not grow the
  // bar without bound, and the full unbounded text must not leak into the
  // report URL either (only the title was clipped before).
  test("an unbounded server error is clamped in both the display and the report link", async ({
    page,
  }) => {
    const hugeError = "x".repeat(5000);
    await page.route(/\/api\/upload(\?.*)?$/, (route) =>
      route.fulfill({
        status: 500,
        contentType: "text/plain",
        body: hugeError,
      }),
    );
    await page.goto(`${APP}#/s/${encodeURIComponent(SEED)}`, {
      waitUntil: "networkidle",
    });
    const surface = page.locator("#mobux-top-bar .mobux-attach-error");
    await attachFile(page);
    await expect(surface).toBeVisible();

    const text = await surface.locator(".mobux-attach-error-text").innerText();
    expect(text.length).toBeLessThan(600);

    const href = await surface
      .locator(".mobux-attach-error-link")
      .getAttribute("href");
    expect(href.length).toBeLessThan(1500);
  });
});

// Regression: createAttachAction's own JSDoc always said errorContainer was
// "Required — a failure with nowhere to show is a dead button", but the
// code silently no-opped via `errorContainer ? … : null`. A missing
// container (a future markup regression, a bad wiring change) would
// reproduce the exact dead button this PR exists to fix, with no signal
// that anything was wrong. It must fail loud at construction instead.
test("createAttachAction throws immediately when errorContainer is missing", async ({
  page,
}) => {
  await page.goto(`${APP}#/`, { waitUntil: "domcontentloaded" });
  const message = await page.evaluate(async () => {
    const { createAttachAction } = await import("/static/input-actions.js");
    try {
      createAttachAction({ send: () => {}, node: "" });
      return null;
    } catch (err) {
      return err.message;
    }
  });
  expect(message).toContain("errorContainer");
});

test.describe("mobile input bar: attach failure surfaces a real, persistent error", () => {
  test("a failed upload shows the server's error text in #inputToast and never auto-dismisses", async ({
    page,
  }) => {
    await mockUploadFailure(page);

    await page.goto(`${APP}#/s/${encodeURIComponent(SEED)}`, {
      waitUntil: "networkidle",
    });
    await page.waitForFunction(
      () => document.getElementById("terminal")?.childElementCount > 0,
      { timeout: 15000 },
    );

    const surface = page.locator("#inputToast");
    // Engage first, exactly like a phone user tapping to type — the bar
    // (and #inputToast inside it) starts hidden, same as every other
    // mobile input-bar affordance (#201).
    await doubleTapOverlay(page);
    await expect(surface).not.toBeVisible();

    await attachFile(page);

    await expect(surface).toBeVisible();
    await expect(surface).toContainText(
      `Attach failed: ${ATTACH_SERVER_ERROR}`,
    );
    await page.waitForTimeout(4500);
    await expect(surface).toBeVisible();

    await surface.locator(".mobux-attach-error-dismiss").click();
    await expect(surface).not.toBeVisible();
  });

  // Regression: a container CAN outlive the createAttachAction instance
  // that renders into it — the mobile bar's #inputToast is JSX-owned, and
  // more generally nothing stops a future caller from reusing one. Before
  // destroy() cleared it, a second instance's build() just appended a
  // SECOND set of text/link/dismiss nodes alongside the first's (controls
  // accumulate every remount), and an error still showing at teardown time
  // stayed visible — concatenated with whatever the new instance showed
  // next. Exercised directly against the real module (not through SPA
  // routing) so this holds regardless of how any particular call site
  // happens to key its remounts today.
  test("destroying an attach action clears its error surface so a reused container starts clean", async ({
    page,
  }) => {
    await page.goto(`${APP}#/`, { waitUntil: "domcontentloaded" });

    const result = await page.evaluate(async () => {
      const { createAttachAction } = await import("/static/input-actions.js");

      async function attachAndFail(container, node) {
        const button = document.createElement("button");
        const origFetch = window.fetch;
        window.fetch = async () =>
          new Response(`upload failed on ${node}`, { status: 500 });
        const action = createAttachAction({
          send: () => {},
          node,
          button,
          errorContainer: container,
        });
        const fileInputs = document.body.querySelectorAll("input[type=file]");
        const fileInput = fileInputs[fileInputs.length - 1];
        const dt = new DataTransfer();
        dt.items.add(new File(["x"], "x.txt"));
        fileInput.files = dt.files;
        fileInput.dispatchEvent(new Event("change"));
        // Let the async change handler (fetch → throw → show()) settle.
        await new Promise((r) => setTimeout(r, 50));
        window.fetch = origFetch;
        return action;
      }

      const container = document.createElement("div");
      document.body.appendChild(container);

      const first = await attachAndFail(container, "node-a");
      const afterFirst = {
        children: container.children.length,
        visible: container.classList.contains("mobux-attach-error-visible"),
      };

      first.destroy();
      const afterDestroy = {
        children: container.children.length,
        visible: container.classList.contains("mobux-attach-error-visible"),
      };

      // A fresh instance on the SAME (now-cleared) container, exactly as a
      // remount would create — it must start clean, then behave normally.
      const second = await attachAndFail(container, "node-b");
      const afterSecond = {
        children: container.children.length,
        text: container.textContent,
      };
      second.destroy();

      return { afterFirst, afterDestroy, afterSecond };
    });

    expect(result.afterFirst).toEqual({ children: 3, visible: true });
    expect(result.afterDestroy).toEqual({ children: 0, visible: false });
    // Exactly one instance's worth of nodes — no leftovers from the first,
    // and the message names the CURRENT node, not a concatenation of both.
    expect(result.afterSecond.children).toBe(3);
    expect(result.afterSecond.text).toContain("node-b");
    expect(result.afterSecond.text).not.toContain("node-a");
  });
});

// ── ws URL carries the node segment (node-drop guard, #185/#210) ────────────
//
// The node rides only in the hash URL (`#/s/<node>/<name>`) and must reach the
// server on the PTY WebSocket as `?node=<node>` — a dropped node silently
// attaches the wrong tmux (the "can't find session" bug class). The node here
// isn't configured on the smoke instance, so the server rejects the upgrade;
// that's fine — this asserts the URL the client BUILDS, captured before the
// server's verdict, alongside the `build=` observability param.
test("node-qualified route threads ?node= and &build= onto the PTY ws", async ({
  page,
}) => {
  const NODE = "nodeprobe";
  const wsSeen = new Promise((resolve) => {
    page.on("websocket", (ws) => {
      if (ws.url().includes(`/ws/${encodeURIComponent(SEED)}`))
        resolve(ws.url());
    });
  });

  await page.goto(`${APP}#/s/${NODE}/${encodeURIComponent(SEED)}`, {
    waitUntil: "networkidle",
  });

  const wsUrl = await Promise.race([
    wsSeen,
    new Promise((_, rej) =>
      setTimeout(() => rej(new Error("ws timeout")), 15000),
    ),
  ]);

  expect(wsUrl).toContain(`/ws/${encodeURIComponent(SEED)}`);
  expect(wsUrl).toContain(`node=${NODE}`);
  expect(wsUrl).toMatch(/[?&]build=[\w-]+/);
});

// ── bookmarked session that no longer exists ────────────────────────────────
//
// Attaching to a session tmux cannot find left its one-line complaint on an
// otherwise empty terminal, with the tmux sheet still live: a dead screen.
const GONE = `spa-gone-${process.pid}`;

test("a bookmarked session that is gone shows a full page back to the dashboard", async ({
  page,
}) => {
  await page.goto(`${APP}#/s/${GONE}`, { waitUntil: "networkidle" });

  const gone = page.locator("#sessionGone");
  await expect(gone).toBeVisible({ timeout: 10000 });
  await expect(gone).toContainText("This session no longer exists on");
  await expect(page.locator("#sessionGoneHome")).toHaveText(
    "Back to dashboard",
  );
  await expect(page.locator("#sessionGoneCreate")).toHaveText("New session");
  await expect(page.locator("#inputBar")).toHaveCount(0);
  await expect(page.locator("#cmdPickList")).toHaveCount(0);

  await page.locator("#sessionGoneHome").click();
  await expect(page).toHaveURL(/#\/$/);
  await expect(page.locator("#sessionList .session-item").first()).toBeVisible({
    timeout: 8000,
  });
});

test("New session on the gone-session page recreates it and attaches", async ({
  page,
}) => {
  try {
    await page.goto(`${APP}#/s/${GONE}`, { waitUntil: "networkidle" });
    await page.locator("#sessionGoneCreate").click();

    await expect(page.locator("#sessionGone")).toHaveCount(0);
    await page.waitForFunction(
      () => {
        const t = document.getElementById("terminal");
        return t && t.childElementCount > 0;
      },
      { timeout: 15000 },
    );
    expect(String(tmux("list-sessions -F '#{session_name}'"))).toContain(GONE);
  } finally {
    try {
      tmux(`kill-session -t ${GONE}`);
    } catch (_) {}
  }
});

// ── node-drop on re-entry (issue #210) ──────────────────────────────────────
//
// A session's node rides only in the hash URL (`#/s/<node>/<name>`), so a
// re-entry by bare session name — a push-notification deep-link, the legacy
// `/s/<name>` server redirect, a hand-typed/bookmarked link — must not
// silently attach to the LOCAL host when the session actually lives on a
// node. That's fixed at the URL-production layer, server-side, where the
// knowledge actually lives: `push.rs::session_url` documents why its
// session is always hub-local (the alert-bell hook only ever runs there),
// and the `/s/{name}` route (`terminal_page` in src/main.rs) resolves an
// ambiguous/hand-typed name against the real session inventory before
// redirecting into the SPA. See:
//   - src/main.rs `resolve_session_location_*` unit tests (pure decision
//     logic: unique local, unique node, ambiguous, no match)
//   - test/fleet/hub-proxy.spec.cjs (real ssh + real second tmux server —
//     the only harness that can prove a notification-shaped URL actually
//     lands on the right tmux, not just the right *route*)
// A client-side "remember what node I last used" cache can't deliver this
// guarantee (a notification opened on a second device, or a fresh browser
// with no local storage, would still attach locally), so there is
// deliberately no client-side mechanism here — the SPA renders whatever
// (node, name) pair the URL already names.

// ── terminal island: fills the viewport on mount (no too-short PTY) ─────────
//
// Regression guard for the "terminal mounts too short" bug: the SPA wraps the
// engine in `.term-body-spa` under `#app`, and if that wrapper doesn't extend
// the old `body.term-body` full-height flex column all the way down, `#terminal`
// (flex:1; min-height:0) collapses to ~0 on mount. The backend sizes the PTY
// from the host clientHeight, so it ends up with ~13 rows: terminal + tmux
// status bar occupy only the top third and the bottom is dead black. Assert the
// host fills the viewport AND the PTY row count matches the available height, so
// a too-short initial terminal FAILS here.
test("terminal island fills the viewport on mount (correct PTY rows)", async ({
  page,
}) => {
  await page.goto(`${APP}#/s/${encodeURIComponent(SEED)}`, {
    waitUntil: "networkidle",
  });

  // Engine attached into the host.
  await page.waitForFunction(
    () => {
      const t = document.getElementById("terminal");
      return t && t.childElementCount > 0;
    },
    { timeout: 15000 },
  );

  // Give the post-mount resize (double-rAF + ResizeObserver) a beat to settle
  // the row count against the painted layout.
  await page.waitForTimeout(500);

  const geo = await page.evaluate(() => {
    const t = document.getElementById("terminal");
    const bar = document.getElementById("inputBar");
    const r = t.getBoundingClientRect();
    // On mobile the input bar (mic/ribbon) is a flex sibling of #terminal
    // that only reveals on tap-to-focus engagement (#201) — it stays
    // hidden through this test, so barHeight is normally 0, but the check
    // below covers either state: whenever it IS shown it legitimately
    // claims its own height at the bottom of the viewport instead of the
    // terminal.
    const barHeight =
      bar && !bar.classList.contains("hidden")
        ? bar.getBoundingClientRect().height
        : 0;
    return {
      hostTop: r.top,
      hostBottom: r.bottom,
      hostHeight: r.height,
      viewportHeight: window.innerHeight,
      barHeight,
      rows: window.__mobuxView?.test?.rows?.() ?? null,
    };
  });

  // The terminal host fills essentially the whole viewport above the (now
  // eagerly visible) input bar: it starts at the top (no SPA chrome on this
  // route) and its bottom reaches the input bar's top within a few px. A
  // too-short host (status bar stranded mid-screen) leaves a large gap and
  // fails this.
  expect(geo.hostTop).toBeLessThan(8);
  expect(geo.hostHeight).toBeGreaterThan(geo.viewportHeight * 0.85);
  expect(
    Math.abs(geo.viewportHeight - geo.barHeight - geo.hostBottom),
  ).toBeLessThan(8);

  // And the PTY actually got enough rows for that height. Derive an expected
  // minimum from the host height; the ~13-row bug (top third only) fails this.
  const minRows = Math.floor((geo.hostHeight / geo.viewportHeight) * 30);
  expect(geo.rows).toBeGreaterThanOrEqual(Math.max(20, minRows));
});

// ── loading splash: reveal-on-data vs the no-output fallback ────────────────
//
// Regression guard: #loadquote was removed ONLY by the first `data` event on
// the terminal core, so a session that's already sitting quietly at its
// prompt (no output on attach) left the splash up forever. terminal.js now
// also arms a fallback timer on the core's `open` event that calls the same
// (idempotent) scheduleReveal(), so a silent session still reveals promptly.
//
// Both tests stub `window.WebSocket` before navigation so the terminal
// core's `open`/`data` timing is deterministic instead of depending on real
// tmux/PTY redraw behaviour. Only the terminal cores construct a WebSocket
// (panes/history go over fetch), so this is otherwise transparent to the
// rest of the boot sequence.

function loadquoteGone(page) {
  return page.evaluate(() => {
    const el = document.getElementById("loadquote");
    if (!el || !el.parentNode) return true;
    return getComputedStyle(el).opacity === "0";
  });
}

// The fake socket exposes `window.__fakeEmitData(str)` so the test decides
// exactly when the first PTY byte arrives — timer-based emission raced the
// page's own networkidle settling and flaked either way.
function installFakeSocket(page) {
  return page.addInitScript(() => {
    class FakeSocket extends EventTarget {
      constructor(url) {
        super();
        this.url = url;
        this.readyState = 0;
        this.binaryType = "blob";
        window.__fakeEmitData = (str) => this.onmessage?.({ data: str });
        setTimeout(() => {
          this.readyState = 1;
          this.onopen?.(new Event("open"));
        }, 10);
      }
      send() {}
      close() {
        this.readyState = 3;
        this.onclose?.(new Event("close"));
      }
    }
    FakeSocket.CONNECTING = 0;
    FakeSocket.OPEN = 1;
    FakeSocket.CLOSING = 2;
    FakeSocket.CLOSED = 3;
    window.WebSocket = FakeSocket;
  });
}

test("loading splash reveals on first data (unchanged data-triggered path)", async ({
  page,
}) => {
  await installFakeSocket(page);

  await page.goto(`${APP}#/s/${encodeURIComponent(SEED)}`, {
    waitUntil: "networkidle",
  });

  // No data has arrived yet (emission is test-controlled) and the no-output
  // fallback (armed at 1.5s after open) is still far away — the splash must
  // be up.
  await expect(page.locator("#loadquote")).toHaveCount(1);
  expect(await loadquoteGone(page)).toBe(false);

  // First byte arrives — the data path reveals within ~200ms (fade + removal
  // complete by ~500ms), well before the fallback could ever fire. Steady
  // 100ms probes: the default poll backoff (100/250/500/1000) skips clean
  // over the fade window.
  await page.evaluate(() => window.__fakeEmitData("$ "));
  await expect
    .poll(() => loadquoteGone(page), { timeout: 1500, intervals: [100] })
    .toBe(true);
});

test("loading splash still clears via the fallback timer when a session emits no output on attach", async ({
  page,
}) => {
  // No `data` ever arrives on this fake socket — the quiet-shell-at-prompt
  // scenario the fallback exists for.
  await installFakeSocket(page);

  await page.goto(`${APP}#/s/${encodeURIComponent(SEED)}`, {
    waitUntil: "networkidle",
  });

  await expect(page.locator("#loadquote")).toHaveCount(1);
  // Still up right after "open" — the fallback hasn't fired yet, so a
  // chatty session's data-path reveal isn't being pre-empted.
  expect(await loadquoteGone(page)).toBe(false);

  // Only the fallback timer (armed on "open") can clear the splash now.
  await expect.poll(() => loadquoteGone(page), { timeout: 4000 }).toBe(true);
});

// ── ribbon: hidden through splash + attach, reveals only on engagement (#201) ─
//
// Follow-up to #198/#199. #198 made the ribbon share the splash's own
// reveal trigger (`scheduleReveal()`), so in an attached session it popped
// up the moment the first PTY output arrived and then sat pinned at the
// bottom for the rest of the read — splash dismissal is not an input event.
// The ribbon must instead stay hidden from load through attach and only
// reveal on actual engagement (tap-to-focus — the same `onDoubleTap`
// handler that already existed before #198), then hide again on keyboard
// dismissal exactly as it already did (input-bar.js's visualViewport
// handler, unchanged by this fix).
function ribbonVisible(page) {
  return page.evaluate(() => {
    const bar = document.getElementById("inputBar");
    if (!bar) return false;
    const r = bar.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  });
}

// Simulates the double-tap gesture terminal.js's `onDoubleTap` handler
// responds to by revealing the input bar (`ensureInputBar().show()`).
// touch.js's gesture recognizer is wired on #touchOverlay and is
// renderer-agnostic — it sits above #terminal regardless of whether xterm
// or sterk is the active engine underneath, so this exercises the same
// "way in" on both renderer projects this spec runs under. Two real
// touchstart/touchend pairs fired back-to-back land well inside touch.js's
// TAP_MS/DTAP_MS windows, exactly like a physical double-tap.
function doubleTapOverlay(page, x = 100, y = 100) {
  return page.evaluate(
    ({ x, y }) => {
      const overlay = document.getElementById("touchOverlay");
      const mkTouch = () =>
        new Touch({ identifier: 0, target: overlay, clientX: x, clientY: y });
      const fire = (type, touches) =>
        overlay.dispatchEvent(
          new TouchEvent(type, { bubbles: true, cancelable: true, touches }),
        );
      fire("touchstart", [mkTouch()]);
      fire("touchend", []);
      fire("touchstart", [mkTouch()]);
      fire("touchend", []);
    },
    { x, y },
  );
}

// Simulates the on-screen keyboard opening then dismissing by stubbing
// `visualViewport.height` and dispatching the `resize` event input-bar.js's
// auto-hide listener reacts to (shrink is a no-op for visibility; growing
// back by more than 50px while the bar is shown is what triggers `hide()`).
// Playwright can't drive a real soft keyboard headlessly, so this drives
// the exact DOM event the production code listens for instead of a
// same-effect-different-cause substitute like a bare `blur()` (input-bar.js
// has no blur listener — only this visualViewport path calls `hide()`).
// Mirrors the established stubbing pattern in critical-path.spec.cjs /
// smoke.spec.cjs's own keyboard-visualViewport tests.
async function simulateKeyboardOpenThenDismiss(page) {
  await page.evaluate(() => {
    const vv = window.visualViewport;
    window.__origVVHeight = vv.height;
    Object.defineProperty(vv, "height", {
      configurable: true,
      get: () =>
        typeof window.__stubVVHeight === "number"
          ? window.__stubVVHeight
          : window.__origVVHeight,
    });
  });
  await page.evaluate(() => {
    window.__stubVVHeight = window.__origVVHeight - 300;
    window.visualViewport.dispatchEvent(new Event("resize"));
  });
  await page.evaluate(() => {
    window.__stubVVHeight = window.__origVVHeight;
    window.visualViewport.dispatchEvent(new Event("resize"));
  });
}

test("ribbon stays hidden through the loading splash and after attach", async ({
  page,
}) => {
  await installFakeSocket(page);

  // domcontentloaded returns as soon as the scaffold is parsed, giving a
  // stable read of the pre-reveal state (data emission is test-controlled,
  // so nothing can reveal the splash before this test says so).
  await page.goto(`${APP}#/s/${encodeURIComponent(SEED)}`, {
    waitUntil: "domcontentloaded",
  });

  // #inputBar is part of the static scaffold TerminalIsland renders before
  // terminal.js even loads, so its mere presence proves nothing. Wait
  // instead for the engine to actually attach (children under #terminal) —
  // terminal.js's boot is synchronous up to and including the mobile
  // eager-mount decision, so by the time the engine has attached, that
  // decision has already run. Asserting "not visible" here catches the
  // regression: on the broken (#198) code this observes the ribbon already
  // revealed, not just "not yet created".
  await page.waitForFunction(() => {
    const t = document.getElementById("terminal");
    return t && t.childElementCount > 0;
  });

  // Splash is still up at this point; ribbon (reload/bug-report included)
  // must not be showing.
  await expect(page.locator("#loadquote")).toHaveCount(1);
  expect(await loadquoteGone(page)).toBe(false);
  expect(await ribbonVisible(page)).toBe(false);

  // The splash's own reveal condition fires (first PTY data) — the ribbon
  // must NOT come with it (#201: splash dismissal is not an input event).
  await page.evaluate(() => window.__fakeEmitData("$ "));
  await expect.poll(() => loadquoteGone(page), { timeout: 1000 }).toBe(true);
  expect(await ribbonVisible(page)).toBe(false);
});

test("ribbon reveals on tap-to-focus engagement and hides again on keyboard dismissal (#201)", async ({
  page,
}) => {
  await page.goto(`${APP}#/s/${encodeURIComponent(SEED)}`, {
    waitUntil: "networkidle",
  });
  await page.waitForFunction(
    () => {
      const t = document.getElementById("terminal");
      return t && t.childElementCount > 0;
    },
    { timeout: 15000 },
  );
  // Real session output has almost certainly already dismissed the splash
  // by "networkidle"; make sure, so the assertion below is unambiguous
  // about engagement (not splash-dismissal) being the cause of reveal.
  await expect.poll(() => loadquoteGone(page), { timeout: 5000 }).toBe(true);
  expect(await ribbonVisible(page)).toBe(false);

  // Engage: double-tap the terminal, exactly like a phone user tapping to
  // type. This is the "way in" that must exist while the bar starts hidden.
  await doubleTapOverlay(page);
  await expect.poll(() => ribbonVisible(page), { timeout: 1000 }).toBe(true);

  // Dismiss: keyboard opens then closes — the bar must hide again, same as
  // it already did before #198/#201 (input-bar.js's visualViewport handler).
  await simulateKeyboardOpenThenDismiss(page);
  await expect.poll(() => ribbonVisible(page), { timeout: 1000 }).toBe(false);
});

// ── regression: mic button is wired and opens the overlay ──────────────────
//
// After the SPA migration, input-bar.js imported input-actions.js via the
// absolute path /static/input-actions.js (likewise for telemetry.js and
// mic-overlay.js). Under Vite's dev proxy and certain static-file scenarios
// the absolute path resolution breaks the ES module import chain, leaving
// createDictateAction undefined and the mic button unwired — clicking it did
// nothing and the overlay never appeared. Fix: use relative paths (./…) so
// the imports resolve correctly in every context.
test("mic button opens the dictation overlay", async ({ page }) => {
  const pageErrors = [];
  page.on("pageerror", (err) => pageErrors.push(err.message));

  await page.goto(`${APP}#/s/${encodeURIComponent(SEED)}`, {
    waitUntil: "networkidle",
  });

  // Wait for the engine to attach.
  await page.waitForFunction(
    () => {
      const t = document.getElementById("terminal");
      return t && t.childElementCount > 0;
    },
    { timeout: 15000 },
  );

  // Reveal the input bar exactly as a double-tap would.
  await page.evaluate(() => {
    const bar = document.getElementById("inputBar");
    if (bar) bar.classList.remove("hidden");
  });

  // Mic button must be visible (computed, not just present in DOM).
  const micBtn = page.locator("#micBtn");
  await expect(micBtn).toBeVisible({ timeout: 5000 });
  const bb = await micBtn.boundingBox();
  expect(bb).not.toBeNull();
  expect(bb.width).toBeGreaterThan(0);
  expect(bb.height).toBeGreaterThan(0);

  // Click the mic button — the overlay must appear regardless of whether
  // getUserMedia succeeds (headless has no mic, so it shows a fault overlay).
  await micBtn.click();
  await expect(page.locator("#mobux-mic-overlay")).toBeAttached({
    timeout: 5000,
  });

  // No JS module errors: a broken import chain leaves createDictateAction
  // undefined and throws a TypeError when the button is clicked.
  const moduleErrors = pageErrors.filter(
    (m) =>
      m.toLowerCase().includes("typeerror") ||
      m.toLowerCase().includes("is not a function") ||
      m.toLowerCase().includes("cannot read"),
  );
  expect(
    moduleErrors,
    `JS errors on mic click: ${moduleErrors.join("; ")}`,
  ).toHaveLength(0);
});

// ── regression: mic tap is observable even if the flow never starts ────────
//
// The dictation flow's first telemetry line used to fire deep inside
// startRecording(), so a tap that never reached the click handler (bad
// wiring, a dead listener) looked identical to a silent flow failure — no
// way to tell them apart from telemetry alone. mic.tap now logs at the very
// top of the click handler, before dictate.toggle() runs, closing that gap.
//
// Telemetry is a built-in, always-on channel (no MOBUX_DEV gate, no dev_mode
// mock needed here) — this smoke instance runs in normal mode and the POST
// still lands.
test("mic button click posts a mic.tap telemetry line", async ({ page }) => {
  const telemetryLines = [];
  await page.route(/\/api\/telemetry$/, async (route) => {
    telemetryLines.push(route.request().postData() || "");
    await route.fulfill({ status: 204, body: "" });
  });

  await page.goto(`${APP}#/s/${encodeURIComponent(SEED)}`, {
    waitUntil: "networkidle",
  });
  await page.waitForFunction(
    () => {
      const t = document.getElementById("terminal");
      return t && t.childElementCount > 0;
    },
    { timeout: 15000 },
  );
  await page.evaluate(() => {
    const bar = document.getElementById("inputBar");
    if (bar) bar.classList.remove("hidden");
  });

  await page.locator("#micBtn").click();

  await expect
    .poll(() => telemetryLines.some((line) => line.includes("mic.tap")), {
      timeout: 5000,
    })
    .toBe(true);
});

// ── regression: /api/telemetry must not 404 in normal (non-dev) mode ───────
//
// Telemetry used to be hard-gated behind MOBUX_DEV: the route 404'd unless
// dev mode was on. It's now an always-on diagnostic channel, so a POST must
// be accepted (204) against this smoke instance, which never sets MOBUX_DEV.
test("POST /api/telemetry is live without MOBUX_DEV", async ({ page }) => {
  const res = await page.request.post(`${BASE}/api/telemetry`, {
    data: "spa-spec-check",
    headers: { "content-type": "text/plain" },
  });
  expect(res.status()).toBe(204);
});

// ── telemetry overlay stays on-demand ───────────────────────────────────────
//
// Data collection (the POSTs above) is always on, but the on-screen overlay
// is still opt-in: only `?telemetry=1` (or the in-memory runtime toggle)
// renders it. A plain page load must not show it.
test("telemetry overlay only renders with ?telemetry=1", async ({ page }) => {
  await page.goto(`${APP}#/`, { waitUntil: "networkidle" });
  await expect(page.locator("#mobux-telemetry-overlay")).toHaveCount(0);

  await page.goto(`${APP}?telemetry=1#/`, { waitUntil: "networkidle" });
  await expect(page.locator("#mobux-telemetry-overlay")).toBeAttached({
    timeout: 5000,
  });
});

// ── mobile mic button: hidden on mount, reachable via tap-to-focus (#201) ───
//
// Regression guard for the "mobile microphone button completely gone" bug
// introduced in v0.6.0 (SPA cutover). Before that fix, #micBtn lived inside
// #inputBar which started with class `hidden` (display:none) and stayed that
// way forever — a zero bounding rect with no discoverable way to activate it.
//
// #198 fixed the "no way in" half by having the bar mount eagerly, but also
// made it auto-reveal on splash dismissal, which #201 reverts: the bar mounts
// eagerly (mic button exists and is wired) but starts hidden, same as splash
// dismissal, attach, and everything up to the first tap. What must still hold
// is the "discoverable way to activate it" half of the original fix — tap-to-
// focus (double-tap the terminal) is that way in. This test FAILS if the bar
// never reveals (the pre-#198 bug) or if it's already visible before any
// engagement (the #201 regression), and PASSES when it's hidden until the
// double-tap, then visible and wired.
test("mobile #micBtn stays hidden until tap-to-focus, then reveals and wires the dictation flow", async ({
  page,
}) => {
  await page.goto(`${APP}#/s/${encodeURIComponent(SEED)}`, {
    waitUntil: "networkidle",
  });

  // Wait for the terminal engine to boot — engine attaches child elements to
  // #terminal when it initialises the PTY backend.
  await page.waitForFunction(
    () => {
      const t = document.getElementById("terminal");
      return t && t.childElementCount > 0;
    },
    { timeout: 15000 },
  );
  // Allow the post-mount resize + input-bar wiring to settle.
  await page.waitForTimeout(300);

  // 1. #micBtn must exist in the DOM (rendered by TerminalIsland scaffold,
  //    wired by the eager mobile mount) ...
  await expect(page.locator("#micBtn")).toHaveCount(1);

  // 2. ... but stay computed-hidden (inside #inputBar's display:none) until
  //    engagement. getBoundingClientRect() returns all-zeros for hidden
  //    elements.
  const hiddenRect = await page.locator("#micBtn").evaluate((el) => {
    const r = el.getBoundingClientRect();
    return { width: r.width, height: r.height };
  });
  expect(hiddenRect.width, "#micBtn must start hidden (width 0)").toBe(0);
  expect(hiddenRect.height, "#micBtn must start hidden (height 0)").toBe(0);

  // 3. Tap-to-focus is the discoverable way in: double-tap the terminal.
  await doubleTapOverlay(page);
  await expect.poll(() => ribbonVisible(page), { timeout: 1000 }).toBe(true);

  const rect = await page.locator("#micBtn").evaluate((el) => {
    const r = el.getBoundingClientRect();
    return { width: r.width, height: r.height };
  });
  expect(rect.width, "#micBtn width must be > 0 (not hidden)").toBeGreaterThan(
    0,
  );
  expect(
    rect.height,
    "#micBtn height must be > 0 (not hidden)",
  ).toBeGreaterThan(0);

  // 4. #micBtn must be wired to the dictation flow: clicking it must launch the
  //    mic overlay. In the test environment getUserMedia may be blocked/denied,
  //    but createDictateAction still surfaces a fault state via the overlay.
  await page.locator("#micBtn").click();
  await expect(page.locator("#mobux-mic-overlay")).toBeVisible({
    timeout: 5000,
  });
});

// ── mic: fast-submit button + retry-preserves-audio regression ─────────────
//
// Live-tested feedback on the dictation flow:
//   1. Submitting always needed three taps (stop → preview → confirm). Fixed
//      by adding a primary one-tap Submit button in the RECORDING overlay
//      (stop + transcribe + submit, no preview) alongside the existing
//      Stop→preview path.
//   2. A transcription failure discarded the just-captured audio and forced
//      a full re-record via the FAULT screen's Retry button. Fixed: Retry on
//      a post-record fault now resends the same captured audio instead of
//      calling getUserMedia again.
//
// Headless Chromium has no real mic and this suite runs with workers: 1 (no
// per-file launchOptions override, see playwright.config.cjs), so these tests
// replace navigator.mediaDevices.getUserMedia with a real, spec-compliant
// MediaStream synthesized in-page (an AudioContext oscillator routed into a
// MediaStreamAudioDestinationNode) — genuine PCM flows through the exact same
// analyser/ScriptProcessor graph input-actions.js builds, no browser launch
// flags or OS permission prompts required. /transcribe + /api/stt/status are
// mocked to control outcomes deterministically.
test.describe("mic dictation: fast submit + retry preserves audio", () => {
  async function installFakeMic(page) {
    await page.addInitScript(() => {
      window.__gumCalls = 0;
      const fakeGetUserMedia = () => {
        window.__gumCalls++;
        const AC = window.AudioContext || window.webkitAudioContext;
        const ctx = new AC();
        const osc = ctx.createOscillator();
        osc.frequency.value = 220;
        const dest = ctx.createMediaStreamDestination();
        osc.connect(dest);
        osc.start();
        return Promise.resolve(dest.stream);
      };
      if (navigator.mediaDevices) {
        navigator.mediaDevices.getUserMedia = fakeGetUserMedia;
      } else {
        Object.defineProperty(navigator, "mediaDevices", {
          value: { getUserMedia: fakeGetUserMedia },
          configurable: true,
        });
      }
    });
  }

  async function openRecording(
    page,
    start = (p) => p.locator("#micBtn").click(),
    session = SEED,
  ) {
    // Backend probe (added alongside these fixes) must see a reachable
    // provider or it raises a pre-record FAULT instead of opening the mic —
    // that's its own behavior, tested separately; here we want RECORDING.
    await page.route(/\/api\/stt\/status$/, (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          kind: "local",
          state: "ready",
          reachable: true,
          installed: true,
        }),
      }),
    );
    await installFakeMic(page);
    await page.goto(`${APP}#/s/${encodeURIComponent(session)}`, {
      waitUntil: "networkidle",
    });
    await page.waitForFunction(
      () => {
        const t = document.getElementById("terminal");
        return (
          t &&
          t.childElementCount > 0 &&
          window.__mobuxView?.test?.wsReady?.() === true
        );
      },
      { timeout: 15000 },
    );
    // The PTY websocket opens ~50-80ms before tmux's own attach subprocess
    // registers the client (see waitForClientAttached in lib/tmux.cjs). The
    // fast-submit path sends the transcript straight through with no
    // preview step, so it can race that window and land on zero attached
    // clients — lost forever, since tmux only replays pane content on
    // attach, never events. Every test in this block that later sends into
    // the terminal must gate on the server-side attach, not just the socket.
    await waitForClientAttached(tmux, session);
    await page.evaluate(() => {
      const bar = document.getElementById("inputBar");
      if (bar) bar.classList.remove("hidden");
    });
    await start(page);
    await expect(page.locator("#mobux-mic-overlay.recording")).toBeVisible({
      timeout: 5000,
    });
  }

  function touchOverlay(page, points) {
    return page.evaluate(async (points) => {
      const overlay = document.getElementById("touchOverlay");
      for (const { type, x, y, wait } of points) {
        const touches =
          type === "touchend"
            ? []
            : [
                new Touch({
                  identifier: 0,
                  target: overlay,
                  clientX: x,
                  clientY: y,
                  pageX: x,
                  pageY: y,
                }),
              ];
        overlay.dispatchEvent(
          new TouchEvent(type, {
            bubbles: true,
            cancelable: true,
            touches,
            changedTouches: touches,
          }),
        );
        if (wait) await new Promise((r) => setTimeout(r, wait));
      }
    }, points);
  }

  test("the drawer's Start voice mode item starts dictation", async ({
    page,
  }) => {
    await openRecording(page, async (p) => {
      const { w, h } = await p.evaluate(() => ({
        w: window.innerWidth,
        h: window.innerHeight,
      }));
      const x = w / 2;
      await touchOverlay(p, [
        { type: "touchstart", x, y: h - 20 },
        { type: "touchmove", x, y: h - 60 },
        { type: "touchmove", x, y: h - 100 },
        { type: "touchend", x, y: h - 100 },
      ]);
      await expect(p.locator("#cmdPickList")).toHaveClass(/visible/);
      await p.locator("#cmdVoiceBtn").click();
    });
  });

  test("Ctrl+Shift+Space starts dictation and sends nothing to the PTY", async ({
    page,
  }) => {
    const sent = [];
    page.on("websocket", (ws) => {
      ws.on("framesent", (frame) => {
        const payload = String(frame.payload);
        if (!payload.startsWith("{")) sent.push(payload);
      });
    });
    await openRecording(page, async (p) => {
      await p.waitForTimeout(500);
      sent.splice(0);
      await p.evaluate(() =>
        document.querySelector("#terminal textarea")?.focus(),
      );
      await p.keyboard.press("Control+Shift+Space");
    });
    await page.keyboard.press("Control+Shift+Space");
    await page.waitForTimeout(300);
    expect(sent).toEqual([]);
    expect(await page.evaluate(() => window.__gumCalls)).toBe(1);
  });

  // Renderer-agnostic text search, same technique as critical-path.spec.cjs's
  // keyboard-up marker check: walk #terminal's text nodes for a substring.
  function waitForTerminalMarker(page, marker) {
    return page.waitForFunction(
      (m) => {
        const t = document.getElementById("terminal");
        if (!t) return false;
        const walker = document.createTreeWalker(t, NodeFilter.SHOW_TEXT);
        let node;
        while ((node = walker.nextNode())) {
          if (node.data && node.data.includes(m)) return true;
        }
        return false;
      },
      marker,
      { timeout: 10000 },
    );
  }

  test("RECORDING shows a primary Submit button, visually distinct from Stop/Cancel", async ({
    page,
  }) => {
    await openRecording(page);

    const submitBtn = page.locator("#mobux-mic-overlay .mo-btn-primary");
    await expect(submitBtn).toBeVisible();
    await expect(submitBtn).toHaveText("✓ Submit");
    const box = await submitBtn.boundingBox();
    expect(box.width).toBeGreaterThan(0);
    expect(box.height).toBeGreaterThan(0);

    const stopBtn = page.locator("#mobux-mic-overlay .mo-btn", {
      hasText: "Stop",
    });
    await expect(stopBtn).toBeVisible();

    // "Obvious primary affordance": computed styling must set it apart from
    // the plain secondary buttons, not just be a same-looking extra button.
    const [primaryBg, secondaryBg] = await Promise.all([
      submitBtn.evaluate((el) => getComputedStyle(el).backgroundColor),
      stopBtn.evaluate((el) => getComputedStyle(el).backgroundColor),
    ]);
    expect(
      primaryBg,
      "primary Submit must be visually distinct from the secondary row",
    ).not.toBe(secondaryBg);
  });

  test("fast-submit stops + transcribes + submits in one tap, skipping the preview", async ({
    page,
  }) => {
    let transcribeCalls = 0;
    await page.route(/\/transcribe$/, async (route) => {
      transcribeCalls++;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ text: "mobux fast submit marker" }),
      });
    });

    await page.addInitScript(() => {
      window.__wsFrames = [];
      const realSend = WebSocket.prototype.send;
      WebSocket.prototype.send = function (data) {
        if (typeof data === "string") {
          window.__wsFrames.push({ data, at: performance.now() });
        }
        return realSend.call(this, data);
      };
    });
    await openRecording(page);
    await page.locator("#mobux-mic-overlay .mo-btn-primary").click();

    // Overlay closes on its own once the submit resolves — REVIEW never
    // shows for the fast path.
    await expect(page.locator("#mobux-mic-overlay")).toHaveCount(0, {
      timeout: 10000,
    });
    expect(transcribeCalls).toBe(1);

    // The transcript was sent straight through (typed + Enter), not held
    // back for a confirm tap.
    await waitForTerminalMarker(page, "mobux fast submit marker");

    // TUIs read a fast burst as a paste and swallow a trailing Enter, so the
    // transcript and Enter must be separate frames with a gap between them.
    await page.waitForFunction(() =>
      window.__wsFrames.some((f) => f.data === "\r"),
    );
    const frames = await page.evaluate(() => window.__wsFrames);
    const textIdx = frames.findIndex(
      (f) => f.data === "mobux fast submit marker",
    );
    expect(textIdx, "transcript sent as its own frame").toBeGreaterThanOrEqual(
      0,
    );
    const enter = frames.slice(textIdx + 1).find((f) => f.data === "\r");
    expect(
      enter,
      "Enter sent as its own frame after the transcript",
    ).toBeTruthy();
    expect(enter.at - frames[textIdx].at).toBeGreaterThanOrEqual(30);
  });

  test("a transcription failure after Stop keeps the recording — Retry resends it instead of re-recording", async ({
    page,
  }) => {
    let transcribeCalls = 0;
    await page.route(/\/transcribe$/, async (route) => {
      transcribeCalls++;
      if (transcribeCalls === 1) {
        await route.fulfill({ status: 500, body: "boom" });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ text: "mobux retry marker" }),
      });
    });

    await openRecording(page);
    const gumAfterOpen = await page.evaluate(() => window.__gumCalls);
    expect(gumAfterOpen).toBe(1);

    // Stop → preview path (kept for editing) — the failure must hit here.
    await page
      .locator("#mobux-mic-overlay .mo-btn", { hasText: "Stop" })
      .click();

    await expect(page.locator("#mobux-mic-overlay.fault")).toBeVisible({
      timeout: 10000,
    });
    await expect(page.locator("#mobux-mic-overlay .mo-title")).toContainText(
      "Transcription failed",
    );

    // The bug: FAULT's Retry used to call getUserMedia again, discarding the
    // just-captured audio and forcing a full re-record.
    const gumAtFault = await page.evaluate(() => window.__gumCalls);
    expect(
      gumAtFault,
      "a transcription fault must not itself trigger a new recording",
    ).toBe(1);

    await page
      .locator("#mobux-mic-overlay .mo-btn", { hasText: "Retry" })
      .click();

    await expect(page.locator("#mobux-mic-overlay.review")).toBeVisible({
      timeout: 10000,
    });
    await expect(page.locator("#mobux-mic-overlay .mo-review-text")).toHaveText(
      "mobux retry marker",
    );

    expect(
      transcribeCalls,
      "Retry must resend the captured audio, not silently give up",
    ).toBe(2);
    const gumAfterRetry = await page.evaluate(() => window.__gumCalls);
    expect(
      gumAfterRetry,
      "Retry must reuse the captured audio — no second getUserMedia call",
    ).toBe(1);
  });

  // ── regression (#302): no speech backend must not strand the recording ──
  //
  // /transcribe answers 503 when the local STT backend is unreachable, and
  // the resulting `model` fault used to leave the user three bad options:
  // re-record, install a server, or throw the take away. The audio is real
  // either way, so the fault now offers to hand it over as a file — encoded
  // by the same encodeWav the transcribe path uses, POSTed to the EXISTING
  // /api/upload endpoint under the same multipart `file` field the 📎 attach
  // button uses, and the returned path typed into the terminal like any
  // other attachment.
  test("with no speech backend, the fault offers to submit the recording as an uploaded WAV", async ({
    page,
  }) => {
    const UPLOAD_PATH = "/tmp/mobux-uploads/dictation-audio.wav";

    await page.route(/\/transcribe$/, (route) =>
      route.fulfill({ status: 503, body: "speech backend unreachable" }),
    );

    let uploaded = null;
    await page.route(/\/api\/upload(\?|$)/, async (route) => {
      const req = route.request();
      const buf = req.postDataBuffer();
      uploaded = {
        method: req.method(),
        contentType: req.headers()["content-type"] || "",
        // latin1 keeps the raw PCM bytes byte-for-byte, so the multipart
        // headers and the WAV's own "RIFF"/"WAVE" magic stay searchable.
        body: buf ? buf.toString("latin1") : "",
      };
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          path: UPLOAD_PATH,
          size: 4242,
          name: "dictation-audio.wav",
        }),
      });
    });

    const sent = [];
    page.on("websocket", (ws) => {
      ws.on("framesent", (frame) => sent.push(String(frame.payload)));
    });

    await openRecording(page);
    await page
      .locator("#mobux-mic-overlay .mo-btn", { hasText: "Stop" })
      .click();

    await expect(page.locator("#mobux-mic-overlay.fault")).toBeVisible({
      timeout: 10000,
    });
    await expect(page.locator("#mobux-mic-overlay .mo-title")).toContainText(
      "Speech provider not available",
    );

    const audioBtn = page.locator("#mobux-mic-overlay .mo-submit-audio");
    await expect(audioBtn).toBeVisible();
    await expect(audioBtn).toContainText("Submit as audio file");

    await audioBtn.click();

    // Overlay closes and mic state resets — the recording has left the app.
    await expect(page.locator("#mobux-mic-overlay")).toHaveCount(0, {
      timeout: 10000,
    });

    expect(uploaded, "the recording must be POSTed to /api/upload").not.toBe(
      null,
    );
    expect(uploaded.method).toBe("POST");
    expect(uploaded.contentType).toContain("multipart/form-data");
    // The existing endpoint's existing field name — no new route, no new shape.
    expect(uploaded.body).toContain('name="file"');
    expect(uploaded.body).toMatch(/filename="dictation-\d+\.wav"/);
    // A real 16 kHz mono WAV, not an empty part.
    expect(uploaded.body).toContain("RIFF");
    expect(uploaded.body).toContain("WAVE");

    // The returned path goes to the terminal exactly like an attachment,
    // followed by the carriage return that submits it.
    await expect
      .poll(() => sent.indexOf(UPLOAD_PATH), { timeout: 10000 })
      .toBeGreaterThanOrEqual(0);
    expect(sent[sent.indexOf(UPLOAD_PATH) + 1]).toBe("\r");
  });

  // ── regression (#303): every post-capture fault must offer the fallback ──
  //
  // The 503 fix above only wired the fallback into the `model` fault. The
  // other faults raised by transcribePending after a real recording exists —
  // a dropped connection, a stalled backend, an unexpected HTTP status, an
  // encode error — used to strand the same recording. Each of those now
  // passes audioFallbackOpts() through to micFault too.
  test("a dropped connection to /transcribe still offers to submit the recording as an uploaded WAV", async ({
    page,
  }) => {
    const UPLOAD_PATH = "/tmp/mobux-uploads/dictation-network.wav";

    await page.route(/\/transcribe$/, (route) => route.abort());

    let uploaded = null;
    await page.route(/\/api\/upload(\?|$)/, async (route) => {
      uploaded = route.request().postDataBuffer();
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          path: UPLOAD_PATH,
          size: 4242,
          name: "dictation-network.wav",
        }),
      });
    });

    const sent = [];
    page.on("websocket", (ws) => {
      ws.on("framesent", (frame) => sent.push(String(frame.payload)));
    });

    await openRecording(page);
    await page
      .locator("#mobux-mic-overlay .mo-btn", { hasText: "Stop" })
      .click();

    await expect(page.locator("#mobux-mic-overlay.fault")).toBeVisible({
      timeout: 10000,
    });
    await expect(page.locator("#mobux-mic-overlay .mo-title")).toContainText(
      "Transcription failed",
    );

    const audioBtn = page.locator("#mobux-mic-overlay .mo-submit-audio");
    await expect(audioBtn).toBeVisible();
    await expect(audioBtn).toContainText("Submit as audio file");
    await audioBtn.click();

    await expect(page.locator("#mobux-mic-overlay")).toHaveCount(0, {
      timeout: 10000,
    });
    expect(uploaded, "the recording must be POSTed to /api/upload").not.toBe(
      null,
    );

    await expect
      .poll(() => sent.indexOf(UPLOAD_PATH), { timeout: 10000 })
      .toBeGreaterThanOrEqual(0);
    expect(sent[sent.indexOf(UPLOAD_PATH) + 1]).toBe("\r");
  });

  test("a /transcribe that never responds still offers to submit the recording as an uploaded WAV", async ({
    page,
  }) => {
    test.setTimeout(50000);
    const UPLOAD_PATH = "/tmp/mobux-uploads/dictation-timeout.wav";

    // Never call route.fulfill/continue — the request stays pending until
    // transcribePending's own TRANSCRIBE_TIMEOUT_MS abort fires.
    await page.route(/\/transcribe$/, () => {});

    let uploaded = null;
    await page.route(/\/api\/upload(\?|$)/, async (route) => {
      uploaded = route.request().postDataBuffer();
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          path: UPLOAD_PATH,
          size: 4242,
          name: "dictation-timeout.wav",
        }),
      });
    });

    const sent = [];
    page.on("websocket", (ws) => {
      ws.on("framesent", (frame) => sent.push(String(frame.payload)));
    });

    await openRecording(page);
    await page
      .locator("#mobux-mic-overlay .mo-btn", { hasText: "Stop" })
      .click();

    const overlay = page.locator("#mobux-mic-overlay.fault");
    await expect(overlay).toBeVisible({ timeout: 35000 });
    await expect(page.locator("#mobux-mic-overlay .mo-title")).toContainText(
      "Transcription backend did not respond",
    );

    const audioBtn = page.locator("#mobux-mic-overlay .mo-submit-audio");
    await expect(audioBtn).toBeVisible();
    await expect(audioBtn).toContainText("Submit as audio file");
    await audioBtn.click();

    await expect(page.locator("#mobux-mic-overlay")).toHaveCount(0, {
      timeout: 10000,
    });
    expect(uploaded, "the recording must be POSTed to /api/upload").not.toBe(
      null,
    );

    await expect
      .poll(() => sent.indexOf(UPLOAD_PATH), { timeout: 10000 })
      .toBeGreaterThanOrEqual(0);
    expect(sent[sent.indexOf(UPLOAD_PATH) + 1]).toBe("\r");
  });

  // ── regression (#373): long dictations keep their transcript ──
  const RECORDINGS = "mobux-dictation";
  const fault = (page) => page.locator("#mobux-mic-overlay.fault");

  function stopRecording(page) {
    return page
      .locator("#mobux-mic-overlay .mo-btn", { hasText: "Stop" })
      .click();
  }

  function expectWaiting(page, count) {
    return expect
      .poll(() =>
        page.evaluate(
          async (name) => (await (await caches.open(name)).keys()).length,
          RECORDINGS,
        ),
      )
      .toBe(count);
  }

  function failTranscribe(page) {
    return page.route(/\/transcribe$/, (route) =>
      route.fulfill({ status: 500, body: "boom" }),
    );
  }

  function recordFrames(page) {
    const sent = [];
    page.on("websocket", (ws) => {
      ws.on("framesent", (frame) => sent.push(String(frame.payload)));
    });
    return sent;
  }

  async function listen(handler) {
    const server = http.createServer(handler);
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    return { server, port: String(server.address().port) };
  }

  // The 30 s limit used to cover the whole upload, so a long clip on a mobile
  // uplink was aborted while its bytes were still moving. The clip here is
  // short and the uplink slowed to match: the upload as a whole outlasts the
  // limit, while each part of it lands well within.
  test("an upload that takes longer than the server timeout reaches the speech provider whole", async ({
    page,
  }) => {
    test.setTimeout(90000);
    let received = null;
    const { server, port } = await listen(async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      received = Buffer.concat(chunks);
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ text: "mobux slow upload marker" }));
    });
    const putStt = (data) =>
      page.request.put(`${BASE}/api/settings/stt`, {
        data,
        headers: AUTH ? { Authorization: AUTH } : {},
        timeout: 10000,
      });
    try {
      const saved = await putStt({
        kind: "network",
        host: "http://127.0.0.1",
        port,
        model: "stub",
      });
      expect(saved.ok()).toBe(true);
      await openRecording(page);
      await page.waitForTimeout(4500);

      const cdp = await page.context().newCDPSession(page);
      await cdp.send("Network.enable");
      await cdp.send("Network.emulateNetworkConditions", {
        offline: false,
        latency: 0,
        downloadThroughput: -1,
        uploadThroughput: 4000,
      });
      await stopRecording(page);
      const stoppedAt = Date.now();
      await expect(
        page.locator("#mobux-mic-overlay .mo-review-text"),
      ).toHaveText("mobux slow upload marker", { timeout: 75000 });
      expect(
        Date.now() - stoppedAt,
        "the upload must outlast the 30 s limit or this proves nothing",
      ).toBeGreaterThan(30000);

      const wav = received.subarray(received.indexOf("RIFF"));
      const wavBytes = 8 + wav.readUInt32LE(4);
      expect(wavBytes, "the clip must need several parts").toBeGreaterThan(
        2 * 64 * 1024,
      );
      expect(
        wav.subarray(wavBytes, wavBytes + 4).toString("latin1"),
        "the multipart boundary must follow the last byte of the WAV",
      ).toBe("\r\n--");
    } finally {
      // Must not replace the error that ended the test.
      await putStt({ kind: "local" }).catch(console.error);
      server.close();
    }
  });

  test("a /transcribe that sends headers and then hangs still faults within the timeout", async ({
    page,
  }) => {
    test.setTimeout(60000);
    const { server, port } = await listen((req, res) => {
      req.resume();
      res.writeHead(200, { "content-type": "application/json" });
      res.write('{"text":');
    });
    try {
      await page.route(/\/transcribe$/, (route) =>
        route.continue({ url: `http://127.0.0.1:${port}/transcribe` }),
      );
      await openRecording(page);
      await stopRecording(page);
      await expect(fault(page).locator(".mo-title")).toContainText(
        "Transcription backend did not respond",
        { timeout: 35000 },
      );
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });

  test("a recording survives a stray tap and a reload until its transcript is submitted", async ({
    page,
  }) => {
    let calls = 0;
    await page.route(/\/transcribe$/, (route) =>
      ++calls === 1
        ? route.fulfill({ status: 500, body: "boom" })
        : route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({ text: "mobux kept marker" }),
          }),
    );

    await openRecording(page);
    await stopRecording(page);
    await expect(fault(page)).toBeVisible({ timeout: 10000 });
    await fault(page).click({ position: { x: 5, y: 5 } });
    await expect(fault(page)).toBeVisible();

    await page.reload({ waitUntil: "networkidle" });
    await expect(fault(page).locator(".mo-title")).toContainText(
      "Your last recording has no transcript yet",
      { timeout: 15000 },
    );
    const review = page.locator("#mobux-mic-overlay.review");
    for (const screen of [fault(page), review]) {
      await screen.locator(".mo-btn", { hasText: "Retry" }).click();
      await expect(review.locator(".mo-review-text")).toHaveText(
        "mobux kept marker",
      );
      await expectWaiting(page, 1);
    }
    expect(calls, "Retry must transcribe the same recording again").toBe(3);
    expect(await page.evaluate(() => window.__gumCalls)).toBe(0);
    await waitForClientAttached(tmux, SEED);
    await review.locator(".mo-btn", { hasText: "Submit" }).click();
    await waitForTerminalMarker(page, "mobux kept marker");
    await expectWaiting(page, 0);
  });

  test("Open settings keeps the recording; Discard drops it", async ({
    page,
  }) => {
    await page.route(/\/transcribe$/, (route) =>
      route.fulfill({ status: 503, body: "speech backend unreachable" }),
    );
    await openRecording(page);
    await stopRecording(page);
    await fault(page).locator(".mo-action").click();
    await expect(page.locator("#stt-provider")).toBeVisible();
    await expect(page.locator("#mobux-mic-overlay")).toHaveCount(0);

    await page.goBack();
    await expect(fault(page)).toBeVisible({ timeout: 15000 });
    await fault(page).locator(".mo-btn", { hasText: "Discard" }).click();
    await expect(fault(page)).toHaveCount(0);
    await expectWaiting(page, 0);
  });

  test("a recording made in one terminal is not sent from another unless the user says so", async ({
    page,
  }) => {
    const other = `spa-other-${process.pid}`;
    tmux(`new-session -d -s ${other} ${SHELL_ENV} "bash --norc --noprofile"`);
    try {
      await failTranscribe(page);
      await openRecording(page);
      await stopRecording(page);
      await expect(fault(page)).toBeVisible({ timeout: 10000 });

      const elsewhere = page.locator("#mobux-mic-overlay.fault", {
        hasText: "Dictation not sent",
      });
      const go = (session) =>
        page.evaluate((s) => (location.hash = `#/s/${s}`), session);
      await go(other);
      await expect(elsewhere.locator(".mo-title")).toContainText(
        `made in ${SEED}`,
        { timeout: 15000 },
      );
      await expect(elsewhere.locator(".mo-submit-audio")).toHaveCount(0);
      await elsewhere.locator(".mo-btn", { hasText: "Not now" }).click();
      await expect(page.locator("#mobux-mic-overlay")).toHaveCount(0);
      await expectWaiting(page, 1);

      await page.reload({ waitUntil: "networkidle" });
      await elsewhere.locator(".mo-open-terminal").click();
      await expect(fault(page).locator(".mo-title")).toContainText(
        "Your last recording has no transcript yet",
        { timeout: 15000 },
      );
      expect(page.url()).toContain(`#/s/${SEED}`);

      await go(other);
      await elsewhere.locator(".mo-btn", { hasText: "Use it here" }).click();
      await expect(fault(page).locator(".mo-submit-audio")).toBeVisible();
    } finally {
      tmux(`kill-session -t ${other}`);
    }
  });

  test("a session recreated under the same name is not the terminal the recording was made in", async ({
    page,
  }) => {
    const UPLOAD_PATH = "/tmp/mobux-uploads/dictation-recreated.wav";
    const name = `spa-recreated-${process.pid}`;
    const create = () =>
      tmux(`new-session -d -s ${name} ${SHELL_ENV} "bash --norc --noprofile"`);
    await failTranscribe(page);
    await page.route(/\/api\/upload(\?|$)/, (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ path: UPLOAD_PATH }),
      }),
    );
    const sent = recordFrames(page);
    create();
    try {
      await openRecording(page, undefined, name);
      await stopRecording(page);
      await expect(fault(page)).toBeVisible({ timeout: 10000 });
      tmux(`kill-session -t ${name}`);
      create();

      const elsewhere = page.locator("#mobux-mic-overlay.fault", {
        hasText: `an earlier session named ${name}`,
      });
      // The first tap finds the session replaced and reconnects.
      await expect(async () => {
        await fault(page).locator(".mo-submit-audio").click({ timeout: 1000 });
        await expect(elsewhere).toBeVisible({ timeout: 1000 });
      }).toPass({ timeout: 15000 });
      expect(sent).not.toContain(UPLOAD_PATH);

      await page.reload({ waitUntil: "networkidle" });
      await expect(elsewhere).toBeVisible({ timeout: 15000 });
      await elsewhere.locator(".mo-btn", { hasText: "Use it here" }).click();
      await fault(page).locator(".mo-submit-audio").click();
      await expect
        .poll(() => String(tmux(`capture-pane -p -J -t ${name}`)))
        .toContain(UPLOAD_PATH);
      await expectWaiting(page, 0);
    } finally {
      tmux(`kill-session -t ${name}`);
    }
  });

  test("another tab leaves a recording alone until the tab that made it is gone", async ({
    page,
  }) => {
    await page.route(/\/transcribe$/, () => {});
    await openRecording(page);
    await stopRecording(page);
    await expectWaiting(page, 1);

    const second = await page.context().newPage();
    const url = `${APP}#/s/${encodeURIComponent(SEED)}`;
    const ready = () =>
      second.waitForFunction(() => window.__mobuxView?.test?.wsReady?.());
    await second.goto(url, { waitUntil: "networkidle" });
    await ready();
    await expect(second.locator("#mobux-mic-overlay")).toHaveCount(0);

    await page.close();
    await second.reload({ waitUntil: "networkidle" });
    await expect(fault(second)).toBeVisible({ timeout: 15000 });
  });

  test("Discard while the audio file uploads wins from the upload", async ({
    page,
  }) => {
    const UPLOAD_PATH = "/tmp/mobux-uploads/dictation-discarded.wav";
    await failTranscribe(page);
    let finishUpload;
    const uploading = new Promise((started) => {
      page.route(/\/api\/upload(\?|$)/, (route) => {
        finishUpload = () =>
          route
            .fulfill({
              status: 200,
              contentType: "application/json",
              body: JSON.stringify({ path: UPLOAD_PATH }),
            })
            .catch(() => {}); // already cancelled by the page
        started();
      });
    });
    const sent = recordFrames(page);
    await openRecording(page);
    await stopRecording(page);
    await fault(page).locator(".mo-submit-audio").click();
    await uploading;
    await fault(page).locator(".mo-btn", { hasText: "Discard" }).click();
    await expectWaiting(page, 0);

    await page.locator("#micBtn").click();
    const recording = page.locator("#mobux-mic-overlay.recording");
    await expect(recording).toBeVisible();
    await finishUpload();
    await page.waitForTimeout(500);
    await expect(recording).toBeVisible();
    expect(sent).not.toContain(UPLOAD_PATH);
  });

  test("a reconnecting terminal keeps the transcript and the uploaded file until they can be sent", async ({
    page,
  }) => {
    const UPLOAD_PATH = "/tmp/mobux-uploads/dictation-reconnect.wav";
    let answer = {
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ text: "mobux reconnect marker" }),
    };
    await page.route(/\/transcribe$/, (route) => route.fulfill(answer));
    let uploads = 0;
    await page.route(/\/api\/upload(\?|$)/, (route) => {
      uploads++;
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ path: UPLOAD_PATH }),
      });
    });
    await page.addInitScript(() => {
      const real = Object.getOwnPropertyDescriptor(
        WebSocket.prototype,
        "readyState",
      );
      Object.defineProperty(WebSocket.prototype, "readyState", {
        get() {
          return window.__reconnecting
            ? WebSocket.CONNECTING
            : real.get.call(this);
        },
      });
    });
    const reconnecting = (on) =>
      page.evaluate((v) => (window.__reconnecting = v), on);
    const sent = recordFrames(page);
    const overlay = page.locator("#mobux-mic-overlay");

    await openRecording(page);
    await reconnecting(true);
    await overlay.locator(".mo-btn-primary").click();
    await expect(overlay.locator(".mo-note")).toContainText("reconnecting", {
      timeout: 10000,
    });
    await expectWaiting(page, 1);
    await reconnecting(false);
    await overlay.locator(".mo-btn", { hasText: "Submit" }).click();
    await expect(overlay).toHaveCount(0);
    await expect.poll(() => sent).toContain("mobux reconnect marker");
    await expectWaiting(page, 0);

    answer = { status: 500, body: "boom" };
    await page.locator("#micBtn").click();
    await stopRecording(page);
    await expect(fault(page)).toBeVisible({ timeout: 10000 });
    await reconnecting(true);
    await fault(page).locator(".mo-submit-audio").click();
    await expect(fault(page).locator(".mo-detail").first()).toContainText(
      "reconnecting",
    );
    await expectWaiting(page, 1);
    await reconnecting(false);
    await fault(page).locator(".mo-submit-audio").click();
    await expect(overlay).toHaveCount(0);
    await expect.poll(() => sent).toContain(UPLOAD_PATH);
    expect(uploads, "the file must not be uploaded twice").toBe(1);
    await expectWaiting(page, 0);
  });

  test("a browser that cannot store the recording says so, offers a download and keeps it through settings", async ({
    page,
  }) => {
    await page.addInitScript(() => {
      CacheStorage.prototype.open = () =>
        Promise.reject(new DOMException("no storage", "SecurityError"));
    });
    await page.route(/\/transcribe$/, (route) =>
      route.fulfill({ status: 503, body: "speech backend unreachable" }),
    );
    await openRecording(page);
    await stopRecording(page);
    await expect(fault(page).locator(".mo-note")).toContainText(
      "lost if you close or reload mobux",
      { timeout: 10000 },
    );
    const download = page.waitForEvent("download");
    await fault(page).locator(".mo-save-audio").click();
    const saved = fs.readFileSync(await (await download).path());
    expect(saved.subarray(0, 4).toString()).toBe("RIFF");

    await fault(page)
      .locator(".mo-action", { hasText: "Open settings" })
      .click();
    await expect(page.locator("#stt-provider")).toBeVisible();
    await page.goBack();
    await expect(fault(page).locator(".mo-save-audio")).toBeVisible({
      timeout: 15000,
    });

    const asked = page.waitForEvent("dialog");
    await page.evaluate(() => setTimeout(() => location.reload()));
    const dialog = await asked;
    expect(dialog.type()).toBe("beforeunload");
    await dialog.dismiss();
    await expect(fault(page)).toBeVisible();
  });

  test("a speech model that becomes ready does not cancel an audio upload", async ({
    page,
  }) => {
    const UPLOAD_PATH = "/tmp/mobux-uploads/dictation-warmup.wav";
    let transcribes = 0;
    await page.route(/\/transcribe$/, (route) => {
      transcribes++;
      return route.fulfill({ status: 503, body: "model is loading" });
    });
    let finishUpload;
    await page.route(/\/api\/upload(\?|$)/, (route) => {
      finishUpload = () =>
        route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({ path: UPLOAD_PATH }),
        });
    });
    const sent = recordFrames(page);
    await openRecording(page);
    let state = "warming";
    await page.route(/\/api\/stt\/status$/, (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          kind: "local",
          state,
          reachable: state === "ready",
        }),
      }),
    );
    await stopRecording(page);
    await expect(
      fault(page).getByText("Downloading the speech model"),
    ).toBeVisible({ timeout: 10000 });
    await fault(page).locator(".mo-submit-audio").click();
    state = "ready";
    // The model is polled every 2 s.
    await page.waitForTimeout(4500);
    expect(transcribes).toBe(1);
    await finishUpload();
    await expect.poll(() => sent).toContain(UPLOAD_PATH);
    await expectWaiting(page, 0);
  });

  // ── regression: no fault is ever silent — every kind gets a report link ──
  //
  // The mic button used to fail silently on a denied Android permission: the
  // overlay rendered (or didn't, depending on state) but there was no way to
  // tell "the server is fine, the mic permission is the problem" and nothing
  // actionable to do about it. Every fault now carries a GitHub report link
  // prefilled with the fault kind, so a dead mic is never a dead end.
  test("a denied getUserMedia renders a loud, computed-visible fault with a GitHub report link", async ({
    page,
  }) => {
    await page.route(/\/api\/stt\/status$/, (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          kind: "local",
          state: "ready",
          reachable: true,
          installed: true,
        }),
      }),
    );
    await page.addInitScript(() => {
      const denyGetUserMedia = () =>
        Promise.reject(
          new DOMException("Permission denied", "NotAllowedError"),
        );
      if (navigator.mediaDevices) {
        navigator.mediaDevices.getUserMedia = denyGetUserMedia;
      } else {
        Object.defineProperty(navigator, "mediaDevices", {
          value: { getUserMedia: denyGetUserMedia },
          configurable: true,
        });
      }
    });

    await page.goto(`${APP}#/s/${encodeURIComponent(SEED)}`, {
      waitUntil: "networkidle",
    });
    await page.waitForFunction(
      () => {
        const t = document.getElementById("terminal");
        return t && t.childElementCount > 0;
      },
      { timeout: 15000 },
    );
    await page.evaluate(() => {
      const bar = document.getElementById("inputBar");
      if (bar) bar.classList.remove("hidden");
    });
    await page.locator("#micBtn").click();

    const overlay = page.locator("#mobux-mic-overlay.fault");
    await expect(overlay).toBeVisible({ timeout: 10000 });
    await expect(page.locator("#mobux-mic-overlay .mo-title")).toContainText(
      "Microphone permission is blocked",
    );

    // Computed visibility, not `.hidden` — a real box on screen, not display:none.
    const box = await overlay.boundingBox();
    expect(box.width).toBeGreaterThan(0);
    expect(box.height).toBeGreaterThan(0);
    const display = await overlay.evaluate(
      (el) => getComputedStyle(el).display,
    );
    expect(display).not.toBe("none");

    const reportLink = page.locator("#mobux-mic-overlay .mo-report-link");
    await expect(reportLink).toBeVisible();
    const href = await reportLink.getAttribute("href");
    const url = new URL(href);
    expect(url.origin + url.pathname).toBe(
      "https://github.com/mvhenten/mobux/issues/new",
    );
    expect(url.searchParams.get("title")).toContain("[dictation] denied");
    expect(url.searchParams.get("body")).toContain("Fault kind: denied");
  });

  // Regression: mic-overlay.js wired its OWN click listener on this anchor
  // in addition to the app-wide delegated capture listener
  // (external-link.js's installExternalLinkHandler) that already handles
  // every external anchor click. The capture listener runs first and calls
  // openExternal() before mic-overlay's own (target/bubble-phase) listener
  // even fires — a bubble-phase stopPropagation() there is too late to
  // retract that — so one click opened the report URL twice, in two tabs.
  // Same technique as the recursion regression (external-link.js): patch
  // the real synthetic-anchor .click() openExternal() makes and count it.
  test("the report link opens exactly once — no double-handling between the overlay and the delegated capture listener", async ({
    page,
  }) => {
    await page.route(/\/api\/stt\/status$/, (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          kind: "local",
          state: "ready",
          reachable: true,
          installed: true,
        }),
      }),
    );
    // The report link's real target is github.com — block that specific
    // navigation so a click doesn't make a real outbound request; the
    // click-count instrumentation below runs entirely before any network
    // activity, so this doesn't affect what's being measured.
    await page.route(/github\.com/, (route) => route.abort());
    await page.addInitScript(() => {
      const denyGetUserMedia = () =>
        Promise.reject(
          new DOMException("Permission denied", "NotAllowedError"),
        );
      if (navigator.mediaDevices) {
        navigator.mediaDevices.getUserMedia = denyGetUserMedia;
      } else {
        Object.defineProperty(navigator, "mediaDevices", {
          value: { getUserMedia: denyGetUserMedia },
          configurable: true,
        });
      }
    });

    await page.goto(`${APP}#/s/${encodeURIComponent(SEED)}`, {
      waitUntil: "networkidle",
    });
    await page.waitForFunction(
      () => {
        const t = document.getElementById("terminal");
        return t && t.childElementCount > 0;
      },
      { timeout: 15000 },
    );
    await page.evaluate(() => {
      const bar = document.getElementById("inputBar");
      if (bar) bar.classList.remove("hidden");
    });
    await page.locator("#micBtn").click();

    const overlay = page.locator("#mobux-mic-overlay.fault");
    await expect(overlay).toBeVisible({ timeout: 10000 });
    const reportLink = page.locator("#mobux-mic-overlay .mo-report-link");
    await expect(reportLink).toBeVisible();

    await page.evaluate(() => {
      window.__mobuxTestSyntheticClickCount = 0;
      const origClick = HTMLAnchorElement.prototype.click;
      HTMLAnchorElement.prototype.click = function (...args) {
        window.__mobuxTestSyntheticClickCount++;
        return origClick.apply(this, args);
      };
    });

    // A real (trusted) click on the report link — Playwright dispatches
    // this via the OS/CDP input path, not the JS .click() method, so it is
    // NOT itself counted; only openExternal's own synthetic anchor(s) are.
    await reportLink.click();
    await page.waitForTimeout(200);

    const clickCount = await page.evaluate(
      () => window.__mobuxTestSyntheticClickCount,
    );
    expect(clickCount).toBe(1);
  });

  // ── regression: a getUserMedia that never settles must still fault loud ──
  //
  // In a TWA/WebView missing the Android RECORD_AUDIO permission,
  // getUserMedia can hang forever — neither resolving nor rejecting — so the
  // try/catch in startRecording never fires and the mic tap looks dead: no
  // error, no overlay, nothing. getUserMediaWithTimeout races the call
  // against GETUSERMEDIA_TIMEOUT_MS so a hang surfaces the same loud,
  // reportable fault a normal rejection produces.
  test("a getUserMedia that never resolves still surfaces a loud, reportable fault", async ({
    page,
  }) => {
    test.setTimeout(45000);
    await page.route(/\/api\/stt\/status$/, (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          kind: "local",
          state: "ready",
          reachable: true,
          installed: true,
        }),
      }),
    );
    await page.addInitScript(() => {
      const hangingGetUserMedia = () => new Promise(() => {});
      if (navigator.mediaDevices) {
        navigator.mediaDevices.getUserMedia = hangingGetUserMedia;
      } else {
        Object.defineProperty(navigator, "mediaDevices", {
          value: { getUserMedia: hangingGetUserMedia },
          configurable: true,
        });
      }
    });

    await page.goto(`${APP}#/s/${encodeURIComponent(SEED)}`, {
      waitUntil: "networkidle",
    });
    await page.waitForFunction(
      () => {
        const t = document.getElementById("terminal");
        return t && t.childElementCount > 0;
      },
      { timeout: 15000 },
    );
    await page.evaluate(() => {
      const bar = document.getElementById("inputBar");
      if (bar) bar.classList.remove("hidden");
    });
    await page.locator("#micBtn").click();

    const overlay = page.locator("#mobux-mic-overlay.fault");
    await expect(overlay).toBeVisible({ timeout: 12000 });
    await expect(page.locator("#mobux-mic-overlay .mo-title")).toContainText(
      "Microphone access timed out",
    );

    // Computed visibility, not `.hidden` — a real box on screen, not display:none.
    const box = await overlay.boundingBox();
    expect(box.width).toBeGreaterThan(0);
    expect(box.height).toBeGreaterThan(0);
    const display = await overlay.evaluate(
      (el) => getComputedStyle(el).display,
    );
    expect(display).not.toBe("none");

    const reportLink = page.locator("#mobux-mic-overlay .mo-report-link");
    await expect(reportLink).toBeVisible();
    const href = await reportLink.getAttribute("href");
    const url = new URL(href);
    expect(url.origin + url.pathname).toBe(
      "https://github.com/mvhenten/mobux/issues/new",
    );
    expect(url.searchParams.get("title")).toContain("[dictation] timeout");
    expect(url.searchParams.get("body")).toContain("Fault kind: timeout");
  });

  test("a transcription failure also renders a GitHub report link", async ({
    page,
  }) => {
    await page.route(/\/transcribe$/, async (route) => {
      await route.fulfill({ status: 500, body: "boom" });
    });

    await openRecording(page);
    await page
      .locator("#mobux-mic-overlay .mo-btn", { hasText: "Stop" })
      .click();

    const overlay = page.locator("#mobux-mic-overlay.fault");
    await expect(overlay).toBeVisible({ timeout: 10000 });

    const reportLink = page.locator("#mobux-mic-overlay .mo-report-link");
    await expect(reportLink).toBeVisible();
    const href = await reportLink.getAttribute("href");
    const url = new URL(href);
    expect(url.origin + url.pathname).toBe(
      "https://github.com/mvhenten/mobux/issues/new",
    );
    expect(url.searchParams.get("title")).toContain("[dictation] http");
    expect(url.searchParams.get("body")).toContain("Fault kind: http");
  });

  // ── regression #302: the first-run model download is not a dead backend ──
  //
  // The local speech server pulls its whisper model on the first
  // transcription request, so a freshly installed and started server fails
  // the probe for minutes. The overlay read that as "local backend
  // unreachable" and offered the install button again — the one action that
  // was never the problem. A running container with a failing probe is
  // warm-up, and the overlay has to show it as progress and wait it out.
  async function openModelFault(page, status) {
    await page.route(/\/api\/stt\/status$/, (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(status),
      }),
    );
    await page.goto(`${APP}#/s/${encodeURIComponent(SEED)}`, {
      waitUntil: "networkidle",
    });
    await page.waitForFunction(
      () => {
        const t = document.getElementById("terminal");
        return t && t.childElementCount > 0;
      },
      { timeout: 15000 },
    );
    await page.evaluate(() => {
      const bar = document.getElementById("inputBar");
      if (bar) bar.classList.remove("hidden");
    });
    await page.locator("#micBtn").click();
    await expect(page.locator("#mobux-mic-overlay.fault")).toBeVisible({
      timeout: 10000,
    });
  }

  test("a warming local backend renders as model-download progress, not as an install prompt", async ({
    page,
  }) => {
    // The old 30 s ceiling is the thing under test, so this one has to
    // outlive it.
    test.setTimeout(75000);
    await openModelFault(page, {
      kind: "local",
      state: "warming",
      reachable: false,
      installed: true,
      message: "Downloading the speech model (model.safetensors) — 40%.",
      progress: {
        file: "model.safetensors",
        downloaded: 60000000,
        total: 150000000,
      },
    });

    const hint = page.locator("#mobux-mic-overlay .mo-install-hint");
    await expect(hint).toBeVisible();
    await expect(hint).toContainText("Downloading the speech model");
    await expect(hint).toContainText("40%");

    // The download button is the wrong answer here — the download is already
    // running. ("Record anyway", the fault escape hatch, shares their class
    // and is fine to keep.)
    expect(
      await page
        .locator("#mobux-mic-overlay .mo-install-btn", {
          hasText: /Download the speech model/,
        })
        .count(),
      "warm-up must not offer the download it is already doing",
    ).toBe(0);

    // And it must not give up on a 30 s clock: still counting well past it.
    await page.waitForTimeout(35000);
    await expect(hint).toContainText("Downloading the speech model");
  });

  test("a build without the in-process engine is told so, with the command that installs one", async ({
    page,
  }) => {
    await openModelFault(page, {
      kind: "local",
      state: "unsupported",
      reachable: false,
      installed: false,
      engine_available: false,
      message:
        "This build has no in-process speech engine. Reinstall with `cargo install mobux --locked --features local-stt`, or point the provider at an OpenAI-compatible endpoint.",
    });

    const actionArea = page.locator("#mobux-mic-overlay .mo-action-area");
    await expect(actionArea).toContainText("no in-process speech engine");
    await expect(actionArea).toContainText("--features local-stt");
    expect(
      await page
        .locator("#mobux-mic-overlay .mo-install-btn", {
          hasText: /Download the speech model/,
        })
        .count(),
      "a button that cannot work is worse than the sentence that explains why",
    ).toBe(0);
  });

  test("a model that has never been downloaded offers to fetch it", async ({
    page,
  }) => {
    await openModelFault(page, {
      kind: "local",
      state: "not_installed",
      reachable: false,
      installed: false,
      engine_available: true,
      message: "The speech model has not been downloaded yet.",
    });

    await expect(
      page.locator("#mobux-mic-overlay .mo-install-btn", {
        hasText: "Download the speech model",
      }),
    ).toBeVisible();
  });

  // ── regression: a /transcribe that never responds must still fault loud ──
  //
  // The real bug (#170): a broken STT backend can accept the connection and
  // never answer POST /v1/audio/transcriptions — /health looks fine, so the
  // pre-record probe waves it through, and the client used to just sit on
  // the "Transcribing…" spinner forever with no error. transcribePending now
  // races the request against TRANSCRIBE_TIMEOUT_MS via AbortController, so a
  // hang surfaces the same loud, reportable fault as any other failure.
  test("a /transcribe that never responds still surfaces a loud, reportable fault within the timeout", async ({
    page,
  }) => {
    test.setTimeout(50000);
    // Never call route.fulfill/continue — the request stays pending,
    // simulating a backend that accepted the audio but never answers.
    await page.route(/\/transcribe$/, () => {});

    await openRecording(page);
    await page
      .locator("#mobux-mic-overlay .mo-btn", { hasText: "Stop" })
      .click();

    await expect(page.locator("#mobux-mic-overlay.transcribing")).toBeVisible({
      timeout: 5000,
    });

    const overlay = page.locator("#mobux-mic-overlay.fault");
    await expect(overlay).toBeVisible({ timeout: 35000 });
    await expect(page.locator("#mobux-mic-overlay .mo-title")).toContainText(
      "Transcription backend did not respond",
    );

    // Computed visibility, not `.hidden` — a real box on screen, not display:none.
    const box = await overlay.boundingBox();
    expect(box.width).toBeGreaterThan(0);
    expect(box.height).toBeGreaterThan(0);
    const display = await overlay.evaluate(
      (el) => getComputedStyle(el).display,
    );
    expect(display).not.toBe("none");

    const reportLink = page.locator("#mobux-mic-overlay .mo-report-link");
    await expect(reportLink).toBeVisible();
    const href = await reportLink.getAttribute("href");
    const url = new URL(href);
    expect(url.origin + url.pathname).toBe(
      "https://github.com/mvhenten/mobux/issues/new",
    );
    expect(url.searchParams.get("title")).toContain(
      "[dictation] transcribe-timeout",
    );
    expect(url.searchParams.get("body")).toContain(
      "Fault kind: transcribe-timeout",
    );
  });
});

// ── settings: every card renders and hits its endpoint ──────────────────────

test("settings: every ported card renders and consumes its endpoint", async ({
  page,
}) => {
  const seen = new Set();
  page.on("request", (r) => {
    const u = new URL(r.url()).pathname;
    if (u.startsWith("/api/") || u.startsWith("/static/"))
      seen.add(`${r.method()} ${u}`);
  });

  await page.goto(`${APP}#/settings`, { waitUntil: "networkidle" });

  // Top level: notification switches, renderer + theme pickers, and a
  // chevron row per sub-page.
  await expect(page.locator("#renderer-picker")).toBeVisible();
  await expect(page.locator("#theme-picker")).toBeVisible();
  await expect(page.locator("section#install-app")).toBeVisible();
  await expect(page.locator('input[name="bell"]')).toHaveCount(1);
  await expect(page.locator('input[name="program_exit_nonzero"]')).toHaveCount(
    1,
  );

  // Theme picker populated from /static/themes.js.
  await page.waitForFunction(
    () => document.querySelectorAll("#theme-picker option").length > 0,
    { timeout: 6000 },
  );

  // Update row resolved a current version.
  await expect(
    page.locator('[data-row="update"] .settings-value'),
  ).not.toHaveText("…", { timeout: 8000 });

  // Each sub-page renders its section.
  await page.goto(`${APP}#/settings/update`, { waitUntil: "networkidle" });
  await expect(page.locator("#updateCurrent")).not.toHaveText("…", {
    timeout: 8000,
  });
  await page.goto(`${APP}#/settings/shell`, { waitUntil: "networkidle" });
  await expect(
    page.locator(
      '#shell-integration .shell-card[data-shell="bash"] [data-role="state"]',
    ),
  ).not.toHaveText("…", { timeout: 6000 });
  await page.goto(`${APP}#/settings/nodes`, { waitUntil: "networkidle" });
  await expect(page.locator("#nodes-settings")).toBeVisible();
  await page.goto(`${APP}#/settings/stt`, { waitUntil: "networkidle" });
  await expect(page.locator("#stt-provider")).toBeVisible();
  await page.goto(`${APP}#/settings/listen`, { waitUntil: "networkidle" });
  await expect(page.locator("#listen-settings")).toBeVisible();
  await expect(page.locator("#ttsKind")).toBeEnabled();
  await page.goto(`${APP}#/settings/about`, { waitUntil: "networkidle" });
  await expect(page.locator("#build-info h2")).toHaveText("Build");

  // The cards consumed their endpoints. The frontend bundle hash is read
  // straight off the loaded <script> tag (issue #192), not fetched — so
  // /static/build-info.json is no longer part of this contract.
  for (const want of [
    "GET /api/update/status",
    "GET /api/settings/notifications",
    "GET /api/shell-integration/status",
    "GET /api/settings/stt",
    "GET /api/settings/tts",
    "GET /api/settings/nodes",
    "GET /api/build-info",
  ]) {
    expect(seen.has(want), `expected ${want}`).toBeTruthy();
  }
});

// ── OSC 133: install path matches the displayed snippet, real tmux marker
// attribution is correct (issue: OSC 133 markers lost + misattributed under
// tmux) ───────────────────────────────────────────────────────────────────
//
// Two independent regressions, pinned separately, for both bash and zsh:
//
//   1. The bash/zsh snippets wrap OSC 133 in tmux's DCS passthrough
//      envelope. The D (command-finished) and A (prompt-start) markers ride
//      ONE envelope; every embedded ESC inside it must be doubled, not just
//      the first — an un-doubled ESC is silently eaten by tmux's passthrough
//      unescaper, and the A marker never reaches the client. ShellIntegration
//      .jsx renders the exact same bytes purely for display (transcribed
//      from the Rust constants via serde_json, never hand-typed);
//      `verifySnippetMatchesInstalled` proves the two never drift by
//      comparing the JSX text to what actually lands in the installed
//      rcfile.
//   2. The client used to attribute each OSC 133;A (prompt-start) marker to
//      the cursor row *at the moment the marker was parsed*. Under tmux that
//      races: tmux forwards pane output in bursts bracketed by its own
//      mode-reset/cursor-position boilerplate, and those bursts don't
//      necessarily preserve the order their content was originally written
//      to the pty — a burst can carry stale, already-on-screen content
//      ahead of the marker's own fresh prompt text, or the marker's own
//      text can arrive in a later, separate burst entirely (zsh's
//      structural case: PROMPT-embedded, but tmux can still forward it
//      ahead of the zle write that draws the text). web/static/terminal-
//      engine.js (_ingestPtyData / osc133-attribution.js) fixes this by
//      tracking the marker's row against whichever visible text actually
//      draws next, taking the LAST candidate within a chunk over the
//      first (so stale content loses to real text arriving later in the
//      same burst) and bounding the search by the next A marker (so a
//      burst holding several prompt cycles can't collapse onto one row).
//      This lives entirely client-side and is shell- and renderer-
//      agnostic — no shell- or renderer-specific branch exists in it.
//      term-tokenizer.js classifies prompts off A alone.
//      `verifyOscPromptClassification` drives a REAL shell in a REAL
//      external tmux session (not a synthetic OSC injection) through the
//      actual installed integration, across both bash and zsh and both the
//      xterm and sterk renderer projects, and asserts the reader never
//      turns unrelated content into a spurious prompt — see each test's own
//      comment for the measured single-attempt rate and retry budget.

const OSC_FENCE_OPEN = "# >>> mobux OSC 133 (managed) >>>";
const OSC_FENCE_CLOSE = "# <<< mobux OSC 133 (managed) <<<";

// Pull the snippet body back out of a rendered rcfile block: `render_block`
// wraps it as `FENCE_OPEN\n# version: N\n<snippet>\n FENCE_CLOSE\n`.
function extractInstalledSnippet(rcContent) {
  const openIdx = rcContent.indexOf(OSC_FENCE_OPEN);
  const closeIdx = rcContent.indexOf(OSC_FENCE_CLOSE);
  if (openIdx === -1 || closeIdx === -1) return null;
  const block = rcContent.slice(openIdx + OSC_FENCE_OPEN.length, closeIdx);
  const lines = block.split("\n");
  return lines.slice(2, -1).join("\n");
}

async function apiInstall(page, shell) {
  await page.evaluate(async (shell) => {
    const res = await fetch("/api/shell-integration/install", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ shell }),
    });
    if (!res.ok) throw new Error(`install failed: ${res.status}`);
  }, shell);
}

async function apiUninstall(page, shell) {
  await page.evaluate(async (shell) => {
    await fetch("/api/shell-integration/uninstall", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ shell }),
    });
  }, shell);
}

// Shared body for "settings: <shell> OSC 133 snippet shown in the UI
// matches what actually gets installed". Drives the real Install/Uninstall
// buttons (not the API directly) so the UI's own `states` signal updates
// the same way a real user's click would — a raw fetch bypasses the
// component's response handler and leaves the displayed state stale.
async function verifySnippetMatchesInstalled(page, shell, rcPath) {
  await page.goto(`${APP}#/settings/shell`, { waitUntil: "networkidle" });
  const card = page.locator(`.shell-card[data-shell="${shell}"]`);
  const stateEl = card.locator('[data-role="state"]');
  await stateEl.waitFor();

  // Two states share the "nothing to uninstall" starting point: "not
  // installed" (rc file exists, no fenced block) and "rc file not present"
  // (fresh sandbox HOME, e.g. a .zshrc no earlier test in this run has ever
  // touched — the shared SANDBOX_HOME only gets a .bashrc because an
  // earlier bash test's own uninstall leaves the file behind, empty, per
  // uninstall_with_home's write-not-delete). The card's Uninstall button
  // is `disabled` in both (ShellIntegration.jsx: `!(isInstalled ||
  // isOutdated)`), so drive off the button's actual enabled state rather
  // than a single expected label — clicking a disabled button times out
  // instead of no-opping.
  const uninstallBtn = card.locator("button", { hasText: /^Uninstall$/ });
  if (await uninstallBtn.isEnabled()) {
    await uninstallBtn.click();
    await expect(stateEl).toHaveText("not installed", { timeout: 6000 });
  }

  const displayedSnippet = await card
    .locator(".settings-snippet code")
    .textContent();

  await card.locator("button", { hasText: /^Install$/ }).click();
  await expect(stateEl).toHaveText(/installed v\d/, { timeout: 6000 });

  const installedSnippet = extractInstalledSnippet(
    fs.readFileSync(rcPath, "utf8"),
  );
  expect(
    installedSnippet,
    "no fenced block found in installed rcfile",
  ).not.toBeNull();
  expect(installedSnippet).toBe(displayedSnippet);

  // Every embedded OSC 133 start inside a tmux DCS envelope must be doubled
  // — directly regresses the un-doubled ESC that dropped the A marker.
  for (const envelope of installedSnippet.matchAll(/\\ePtmux;(.*?)\\e\\\\/g)) {
    const body = envelope[1];
    for (const m of body.matchAll(/]133;/g)) {
      const before = body.slice(Math.max(0, m.index - 4), m.index);
      expect(
        before,
        `un-doubled ESC before ]133; in ${JSON.stringify(body)}`,
      ).toBe("\\e\\e");
    }
  }

  await card.locator("button", { hasText: /^Uninstall$/ }).click();
  await expect(stateEl).toHaveText("not installed", { timeout: 6000 });
}

// Shared body for "OSC 133: real tmux classifies prompts off the A marker;
// motd-like content never becomes a spurious prompt", parameterized over
// shell so bash and zsh both exercise the actual installed integration
// through a real shell in a real external tmux session.
// One attempt: real shell, real external tmux session, 5 commands, then the
// reader's actual classification. Returns `{ ok, detail }` instead of
// asserting directly, so the caller can retry a shell whose underlying
// timing is known to race (see `verifyOscPromptClassification` below) without
// masking a structural regression — a reverted fix fails essentially every
// attempt, not just an occasional one.
async function attemptOscPromptClassification(
  page,
  { shell, rcPath, seedRc, promptPrefix, shellCommand },
) {
  const MARK_SESSION = `osc133-mark-${shell}-${process.pid}-${Date.now()}`;

  // A page.evaluate fetch needs a document origin to resolve a relative URL
  // — navigate before touching the API (a fresh `page` fixture starts on
  // about:blank).
  await page.goto(`${APP}#/settings`, { waitUntil: "networkidle" });
  await apiUninstall(page, shell);
  // A prompt that never ends in a prompt sigil ($/#/>/❯…) so the reader's
  // fallback heuristic (isPrompt) can never independently classify it as a
  // prompt — only a real OSC A marker can. Preexisting content (the fenced
  // install wraps around it) is what the installer normally preserves.
  fs.writeFileSync(rcPath, seedRc);
  await apiInstall(page, shell);

  try {
    tmux(`kill-session -t ${MARK_SESSION}`);
  } catch (_) {}
  // The real shell binary, not --norc/--norc-equivalent: must source the
  // real, fenced rcfile like an actual user shell. Created BEFORE the page
  // attaches, so the rcfile-built prompt is what draws every prompt line —
  // never set the prompt via send-keys after boot, which clobbers the
  // OSC-wrapped prompt the snippet built (a known trap: send-keys races the
  // shell's own rcfile sourcing).
  // Fixed cwd: the `ls` below runs in a dir with a known, tiny listing, so
  // its output can never grow past the screen and scroll the marked prompt
  // rows away. Inheriting the repo root made the result depend on how many
  // files happen to sit there — adding one file to the repo broke this test.
  fs.mkdirSync(OSC_CWD, { recursive: true });
  for (const name of ["alpha", "beta", "gamma"]) {
    fs.writeFileSync(`${OSC_CWD}/${name}`, "");
  }
  tmux(
    `new-session -d -s ${MARK_SESSION} -c ${OSC_CWD} ${SHELL_ENV} ${shellCommand}`,
  );

  try {
    await page.goto(`${APP}#/s/${MARK_SESSION}`, {
      waitUntil: "domcontentloaded",
    });
    await page.waitForFunction(
      () => window.__mobuxView && window.__mobuxView.test,
    );
    await waitForClientAttached(tmux, MARK_SESSION);

    // A throwaway warm-up command first: the session's very first prompt was
    // drawn before the browser attached, so — by design — it carries no
    // marker (only live PTY writes reach the OSC parser). Without this, the
    // "echo hello" command below would land on that unmarked prompt row
    // instead of a freshly A-marked one.
    tmux(`send-keys -t ${MARK_SESSION} 'true' Enter`);
    tmux(`send-keys -t ${MARK_SESSION} 'echo hello' Enter`);
    tmux(`send-keys -t ${MARK_SESSION} 'ls' Enter`);
    tmux(`send-keys -t ${MARK_SESSION} 'false' Enter`);
    tmux(`send-keys -t ${MARK_SESSION} 'echo exit-was-$?' Enter`);
    await page.waitForFunction(() => window.__mobuxView.test.oscDetected(), {
      timeout: 8000,
    });

    await page.evaluate(() => window.__mobuxView.swap("reader"));

    // Poll instead of a fixed sleep: each of the 5 commands above needs its
    // own D+A round trip (WS send -> real shell -> real tmux -> WS receive
    // -> buffer write -> OSC parse) before the reader has anything to show.
    // Wait for the LAST command's own output (not just a prompt count), so
    // a slow run can't read the buffer mid-sequence, before
    // `echo exit-was-$?` has actually executed.
    await expect
      .poll(
        async () => {
          await page.evaluate(() =>
            window.__mobuxView.test.readerForceRender(),
          );
          return page.$eval("#reader", (el) => el.textContent);
        },
        { timeout: 10000, message: "waiting for the exit-was-1 output line" },
      )
      .toContain("exit-was-1");

    const bodyText = await page.$eval("#reader", (el) => el.textContent);
    // A-marked rows that ran a command (C..D followed) render as the
    // command-line header of a `.rb-command` block (issue #219) rather than
    // a bare `.rb-prompt` — only a still-open, nothing-typed-yet prompt
    // stays `.rb-prompt`. Query both: either shape is "real typed text
    // landed on the row the A marker attributed", which is what this test
    // proves.
    const promptTexts = await page.$$eval(
      "#reader .rb-prompt, #reader .rb-command-line",
      (els) => els.map((e) => e.textContent.trim()),
    );
    const oscPrompts = promptTexts.filter((t) => t.startsWith(promptPrefix));
    const spurious = promptTexts.filter((t) => !t.startsWith(promptPrefix));
    const KNOWN_COMMANDS = ["echo hello", "ls", "false", "echo exit-was-$?"];
    const matchedCommands = KNOWN_COMMANDS.filter((cmd) =>
      oscPrompts.some((t) => t.includes(cmd)),
    );

    const failures = [];
    if (oscPrompts.length < 3) {
      failures.push(
        `expected >= 3 OSC-marked prompts, got ${JSON.stringify(promptTexts)}`,
      );
    }
    // At least 3 of the 4 real typed commands must show up on an OSC-tagged
    // prompt row — proving A-driven classification actually engages with
    // live command text (which defeats the sigil heuristic), while
    // tolerating a single row racing a real shell's own scheduling jitter.
    if (matchedCommands.length < 3) {
      failures.push(
        `expected >= 3 of ${JSON.stringify(KNOWN_COMMANDS)} on an OSC prompt row, matched ${JSON.stringify(matchedCommands)}; all prompt blocks: ${JSON.stringify(oscPrompts)}`,
      );
    }
    // The regression: under the old code a lone envelope (bash's B, or
    // zsh's pre-v4 precmd()-emitted D+A) landed on whatever row tmux's
    // cursor sync put the cursor at, turning unrelated content into a
    // spurious `.rb-prompt`/`.rb-command-line` block.
    if (spurious.length > 0) {
      failures.push(
        `content misclassified as a prompt (marker-row misattribution): ${JSON.stringify(spurious)}`,
      );
    }
    if (!bodyText.includes("hello")) failures.push("missing 'hello' output");
    if (!bodyText.includes("exit-was-1"))
      failures.push("missing 'exit-was-1' output");

    return { ok: failures.length === 0, detail: failures.join("; ") };
  } finally {
    try {
      tmux(`kill-session -t ${MARK_SESSION}`);
    } catch (_) {}
    await apiUninstall(page, shell);
  }
}

// `attempts` tolerates the small residual timing jitter measured below
// (each test's own comment has the number) without masking a structural
// regression: reverting the client-side attribution fix fails essentially
// every attempt, so a couple of retries only ever paper over rare, real
// jitter, never a broken mechanism.
async function verifyOscPromptClassification(page, opts, attempts = 1) {
  let last = { ok: false, detail: "no attempts run" };
  for (let i = 0; i < attempts; i++) {
    last = await attemptOscPromptClassification(page, opts);
    if (last.ok) return;
  }
  expect(
    last.ok,
    `all ${attempts} attempt(s) failed; last: ${last.detail}`,
  ).toBe(true);
}

test("settings: bash OSC 133 snippet shown in the UI matches what actually gets installed", async ({
  page,
}) => {
  await verifySnippetMatchesInstalled(page, "bash", `${SANDBOX_HOME}/.bashrc`);
});

// Measured single-attempt pass rate post-fix (client-side attribution,
// osc133-attribution.js): 25/25 on xterm on an idle host; 22-23/25 on
// sterk, dropping to ~80% on both projects under heavy concurrent host
// load (CPU contention widens the window tmux's own redraw scheduling can
// reorder within) — no misattribution observed in any measured failure,
// on either project or host state (the residual jitter occasionally
// misses classifying one of the four typed commands, never turns
// unrelated content into a spurious prompt). `attempts: 3` keeps the
// worst-case (all three consecutive failures under heavy load, ~20% each)
// under 1%, without masking a structural regression — reverting the fix
// fails essentially every attempt regardless of host load.
test("OSC 133: real tmux classifies prompts off the A marker; motd-like content never becomes a spurious prompt", async ({
  page,
}) => {
  await verifyOscPromptClassification(
    page,
    {
      shell: "bash",
      rcPath: `${SANDBOX_HOME}/.bashrc`,
      seedRc: "PS1='mobuxtest: '\n",
      promptPrefix: "mobuxtest:",
      shellCommand: "bash",
    },
    3,
  );
});

// ── OSC 133: zsh coverage — mirrors the bash tests above. zsh isn't
// preinstalled on the CI runner (see test/lib/zsh.cjs), so it's resolved
// once for this group instead of at file load, to avoid slowing down every
// other test in this file with an unconditional download. ─────────────────

test.describe("OSC 133: zsh", () => {
  let zshBin;

  test.beforeAll(() => {
    zshBin = resolveZshBin();
  });

  test("settings: zsh OSC 133 snippet shown in the UI matches what actually gets installed", async ({
    page,
  }) => {
    await verifySnippetMatchesInstalled(page, "zsh", `${SANDBOX_HOME}/.zshrc`);
  });

  // zsh embeds D+A in PROMPT (shell_integration.rs's v4 fix), riding the
  // same zle write as the prompt text — the same structural reason this is
  // sound for bash's PS1. Before the client-side attribution fix
  // (osc133-attribution.js), this still raced: tmux could forward that
  // write's marker ahead of the just-finished command's own trailing
  // output, measured at roughly 10-25% single-attempt failure under xterm
  // and 70-80% under sterk (a sterk-specific write/flush timing
  // characteristic — issue #225), which is why this test used to skip zsh
  // under the sterk project entirely. The client-side fix closes that gap
  // for both: measured single-attempt pass rate post-fix is 24/25 on both
  // projects on an idle host, with #225's own reproduction — `attempts: 3`
  // (matching the bash test above, same host-load-dependent jitter)
  // without masking a structural regression — reverting the fix fails
  // essentially every attempt regardless of host load.
  test("OSC 133: real tmux (zsh) classifies prompts off the A marker; motd-like content never becomes a spurious prompt", async ({
    page,
  }) => {
    await verifyOscPromptClassification(
      page,
      {
        shell: "zsh",
        rcPath: `${SANDBOX_HOME}/.zshrc`,
        seedRc: "PROMPT='mobuxtest: '\n",
        promptPrefix: "mobuxtest:",
        shellCommand: zshBin,
      },
      3,
    );
  });
});

// ── settings: STT provider switch shows per-provider fields + auto-saves ─────

test("settings: STT provider switch shows the right fields and auto-saves", async ({
  page,
}) => {
  await page.goto(`${APP}#/settings/stt`, { waitUntil: "networkidle" });
  await page.waitForSelector("#stt-provider");
  const kind = page.locator("#sttKind");

  // network: Host + Port + Model; no API key, nothing to download.
  await kind.selectOption("network");
  await expect(page.locator("#sttHost")).toBeVisible();
  await expect(page.locator("#sttPort")).toBeVisible();
  await expect(page.locator("#sttModelRow")).toBeVisible();
  await expect(page.locator("#sttApiKey")).toHaveCount(0);
  await expect(page.locator("#sttDownloadBtn")).toHaveCount(0);

  // openai: API key + Model; no Host/Port.
  await kind.selectOption("openai");
  await expect(page.locator("#sttApiKey")).toBeVisible();
  await expect(page.locator("#sttModelRow")).toBeVisible();
  await expect(page.locator("#sttHost")).toHaveCount(0);
  await expect(page.locator("#sttPort")).toHaveCount(0);

  // local: the engine runs in this process, so there is a checkpoint to pick
  // and a button that fetches it — and no endpoint to point anywhere.
  await kind.selectOption("local");
  await expect(page.locator("#sttModelRow")).toBeVisible();
  await expect(page.locator("#sttDownloadBtn")).toBeVisible();
  await expect(page.locator("#sttHost")).toHaveCount(0);
  await expect(page.locator("#sttPort")).toHaveCount(0);
  await expect(page.locator("#sttApiKey")).toHaveCount(0);

  // The catalog is the published one, default first, and the engine runs a
  // fixed set — so no free-text model id.
  const localModels = await page.locator("#sttModel option").allTextContents();
  expect(localModels).toEqual(["base.en", "tiny.en", "small.en"]);
  await expect(page.locator("#sttCustomModelRow")).toHaveCount(0);

  // Every save the card makes is debounced, and #sttStatus keeps the last
  // one's "Saved ✓" on screen — so waiting on that text passes instantly on a
  // stale line and reads the config before the write it is waiting for lands.
  // Poll the config itself, which is the thing being asserted anyway.
  const savedConfig = () =>
    page.evaluate(async () => (await fetch("/api/settings/stt")).json());

  // Picking a different checkpoint persists like any other field. Wait for
  // the active kind too: the card fires one save per change, so letting this
  // one land before switching kinds is what keeps the writes in the order the
  // assertions below read them in.
  await page.locator("#sttModel").selectOption("small.en");
  await expect
    .poll(
      async () => {
        const saved = await savedConfig();
        return `${saved.activeKind}:${saved.providers.local.model}`;
      },
      { timeout: 10000 },
    )
    .toBe("local:small.en");

  // auto-save: switch to network, change the port, NO Save tap.
  await kind.selectOption("network");
  const probe = String(5290 + Math.floor(Math.random() * 9));
  const portEl = page.locator("#sttPort");
  await portEl.fill(probe);
  await portEl.blur();

  // Persisted with no Save tap. Switching kind and editing a field each queue
  // their own debounced save, so settle on both facts rather than snapshotting
  // between the two writes.
  await expect
    .poll(
      async () => {
        const saved = await savedConfig();
        return `${saved.activeKind}:${saved.providers.network.port}`;
      },
      { timeout: 15000 },
    )
    .toBe(`network:${probe}`);
  await expect(page.locator("#sttStatus")).toContainText("Saved");
});

// ── build-info card ─────────────────────────────────────────────────────────
//
// Server build_hash and the frontend bundle hash describe two different
// builds (the terminal-renderer bundles vs. the SPA's own Vite output — see
// web/build.js), so they are shown as two independent facts, not compared
// for a "stale" match (issue #192).

test("settings: build-info card shows version, server hash, and frontend hash", async ({
  page,
}) => {
  await page.goto(`${APP}#/settings/about`, { waitUntil: "networkidle" });
  await expect(page.locator("#build-info h2")).toHaveText("Build");
  await expect(page.locator("#buildVersion")).not.toHaveText("…", {
    timeout: 6000,
  });
  await expect(page.locator("#buildServerHash")).not.toHaveText("…", {
    timeout: 6000,
  });

  // "unknown" means the binary lost its embedded build-info.json (#172) —
  // never acceptable on a fresh build.
  const srv = await page.locator("#buildServerHash").textContent();
  expect(srv.trim()).not.toBe("unknown");

  // The frontend hash is read off the loaded script tag's filename
  // (assets/index-<hash>.js), not fetched — a production build always has
  // one, so it must resolve to a real hash, never the dev-mode fallback.
  const fe = await page.locator("#buildFeHash").textContent();
  expect(fe.trim()).not.toBe("dev");
  expect(fe.trim()).toMatch(/^[\w-]+$/);
});

// ── manual hard reload (#189) ─────────────────────────────────────────────
//
// A single-action reload control always within reach: the app-shell header
// (Home + Settings) and, separately, the terminal ribbon. Both just call
// `location.reload()` — the only clean boot of the terminal engine (#188).

test("the home header and the software update page expose a reload", async ({
  page,
}) => {
  await page.goto(`${APP}#/`, { waitUntil: "networkidle" });
  const homeReload = page.locator(
    'button.header-icon-btn[aria-label="Reload"]',
  );
  await expect(homeReload).toBeVisible();

  await Promise.all([page.waitForEvent("load"), homeReload.click()]);
  await expect(page.locator(".app-wordmark")).toBeVisible();

  await page.goto(`${APP}#/settings`, { waitUntil: "networkidle" });
  await expect(
    page.locator('button.header-icon-btn[aria-label="Reload"]'),
  ).toHaveCount(0);
  await page.goto(`${APP}#/settings/update`, { waitUntil: "networkidle" });
  const settingsReload = page.locator("#reloadAppRow");
  await expect(settingsReload).toBeVisible();
  await Promise.all([page.waitForEvent("load"), settingsReload.click()]);
});

test("terminal ribbon exposes a reload button", async ({ page }) => {
  await page.goto(`${APP}#/s/${encodeURIComponent(SEED)}`, {
    waitUntil: "networkidle",
  });
  await expect(page.locator("#reloadBtn")).toHaveCount(1);
  // The ribbon only reveals on tap-to-focus engagement (#201), not on
  // mount — force it visible so #reloadBtn is actionable. This test is
  // about the button existing and working, not the reveal lifecycle.
  await page.evaluate(() => {
    const bar = document.getElementById("inputBar");
    if (bar) bar.classList.remove("hidden");
  });
  await Promise.all([
    page.waitForEvent("load"),
    page.locator("#reloadBtn").click(),
  ]);
});

// ── automatic reload after server update (#189) ───────────────────────────
//
// The SPA remembers the server's build_hash (`/api/build-info`) in an
// in-memory baseline (no client-side storage) and hard-reloads once it
// observes a change. `window.__mobuxCheckBuildHash` (set up by watchBuildHash
// in lib/reload.js) lets the test force a check without waiting out the real
// poll interval. The baseline is not observable directly, so the test asserts
// on the reload behaviour alone.

test("auto-reload: first visit records a baseline, a later change reloads once, then settles", async ({
  page,
}) => {
  let hash = "hash-a";
  await page.route("**/api/build-info", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ version: "0.0.0-test", build_hash: hash }),
    }),
  );

  await page.goto(`${APP}#/`, { waitUntil: "networkidle" });
  await page.waitForFunction(
    () => typeof window.__mobuxCheckBuildHash === "function",
  );

  // First visit is never "stale": the baseline is recorded, so a check
  // against the same hash does not reload.
  let reloaded = false;
  page.once("load", () => (reloaded = true));
  await page.evaluate(() => window.__mobuxCheckBuildHash());
  await page.waitForTimeout(200);
  expect(reloaded).toBe(false);

  // Server hash changes — the next check hard-reloads exactly once.
  hash = "hash-b";
  await Promise.all([
    page.waitForEvent("load"),
    page.evaluate(() => window.__mobuxCheckBuildHash()),
  ]);

  // The reloaded page keeps no baseline across the reload; it re-records the
  // now-current hash on boot and settles, so a further check does not loop.
  await page.waitForFunction(
    () => typeof window.__mobuxCheckBuildHash === "function",
  );
  let reloadedAgain = false;
  page.once("load", () => (reloadedAgain = true));
  await page.evaluate(() => window.__mobuxCheckBuildHash());
  await page.waitForTimeout(200);
  expect(reloadedAgain).toBe(false);
});

// ── terminal engine lifecycle (#188) ─────────────────────────────────────────
//
// The engine is a factory (`createTerminal({ node, session, host, renderer })`
// → `{ dispose() }`), so terminal routes are plain SPA navigations: mounting
// creates an engine, leaving disposes it, and a (node, session) change is
// dispose + create — never a document reload. These tests are the acceptance
// bar for that lifecycle; historically every same-document path into a second
// terminal either rendered nothing (stale module scope) or attached to the
// WRONG tmux (the #185/#188 "session not found" class, because the engine
// kept the first target it ever booted with).

// Wait until the engine on the current route is fully up: renderer DOM
// mounted, its PTY websocket open, AND tmux reporting the attach client —
// the socket opens ~50-80ms before the server's attach subprocess registers
// with tmux, and input sent into that window is lost (see
// waitForClientAttached in lib/tmux.cjs).
async function waitForEngine(page, session) {
  await page.waitForFunction(
    () => {
      const t = document.getElementById("terminal");
      return (
        t &&
        t.childElementCount > 0 &&
        window.__mobuxView?.test?.wsReady?.() === true
      );
    },
    { timeout: 15000 },
  );
  await waitForClientAttached(tmux, session);
}

// Exact-line occurrence count of `marker` in a tmux pane. The senders below
// split the marker in the typed command (`echo TG''T_1`) so the command echo
// can never match — only the command's OUTPUT contains the contiguous marker.
function paneMarkerCount(session, marker) {
  return tmux(`capture-pane -p -t ${session}`)
    .toString()
    .split("\n")
    .filter((l) => l.trim() === marker).length;
}

// mount → unmount → mount in ONE document, via the exact taps a user makes
// (session row → terminal → back → other session row). Asserts each mount
// attaches its own live websocket, the unmounted engine's socket is closed
// (disposed, not leaked), and input lands exactly once (no duplicated
// handlers surviving from the previous mount).
test("terminal engine survives mount → unmount → mount in one document", async ({
  page,
}) => {
  const pageErrors = [];
  page.on("pageerror", (err) => pageErrors.push(err.message));
  const sockets = [];
  page.on("websocket", (ws) => {
    if (ws.url().includes("/ws/")) sockets.push(ws);
  });

  // A second dedicated session so the test can open two distinct terminals.
  const SEED2 = `spa-seed2-${process.pid}`;
  try {
    tmux(`kill-session -t ${SEED2}`);
  } catch (_) {}
  tmux(`new-session -d -s ${SEED2} ${SHELL_ENV} "bash --norc --noprofile"`);

  try {
    // Home — both session rows must appear.
    await page.goto(`${APP}#/`, { waitUntil: "networkidle" });
    await expect(
      page.locator(
        `#sessionList .swipe-row[data-name="${SEED}"] .session-item`,
      ),
    ).toBeVisible({ timeout: 8000 });
    await expect(
      page.locator(
        `#sessionList .swipe-row[data-name="${SEED2}"] .session-item`,
      ),
    ).toBeVisible({ timeout: 8000 });

    // Open the first session — a plain SPA navigation, no document load.
    await page
      .locator(`#sessionList .swipe-row[data-name="${SEED}"] .session-item`)
      .click();
    await expect(page).toHaveURL(new RegExp(`#/s/${SEED}$`));
    await waitForEngine(page, SEED);
    expect(sockets.length).toBe(1);
    expect(sockets[0].url()).toContain(`/ws/${SEED}`);

    // Back to Home — the island unmounts, dispose() tears the engine down:
    // its websocket closes and the test surface goes away with it.
    await page.evaluate(() => {
      location.hash = "#/";
    });
    await expect(
      page.locator(
        `#sessionList .swipe-row[data-name="${SEED2}"] .session-item`,
      ),
    ).toBeVisible({ timeout: 8000 });
    await page.waitForFunction(() => window.__mobuxView === undefined, {
      timeout: 8000,
    });
    await expect
      .poll(() => sockets[0].isClosed(), { timeout: 8000 })
      .toBe(true);

    // Open the second session in the SAME document.
    await page
      .locator(`#sessionList .swipe-row[data-name="${SEED2}"] .session-item`)
      .click();
    await expect(page).toHaveURL(new RegExp(`#/s/${SEED2}$`));
    await waitForEngine(page, SEED2);
    expect(sockets.length).toBe(2);
    expect(sockets[1].url()).toContain(`/ws/${SEED2}`);

    // Input lands exactly once — a duplicated handler from the first mount
    // would run the command twice.
    const MARK = `LIFE_${process.pid}`;
    await page.evaluate(
      (m) => window.__mobuxView.send(`echo ${m.slice(0, 4)}''${m.slice(4)}\r`),
      MARK,
    );
    await expect
      .poll(() => paneMarkerCount(SEED2, MARK), { timeout: 8000 })
      .toBe(1);

    // Core symptom of the old self-booting module — must be absent.
    const doubleDecl = pageErrors.filter((m) =>
      m.includes("already been declared"),
    );
    expect(
      doubleDecl,
      `double-declaration errors: ${doubleDecl.join("; ")}`,
    ).toHaveLength(0);
  } finally {
    try {
      tmux(`kill-session -t ${SEED2}`);
    } catch (_) {}
  }
});

// Same-document navigation from one terminal route straight to another —
// hand-editing the address bar, or browser back/forward between two terminal
// routes. The engine must attach to the target in the NEW URL (the
// #185/#188 regression class: the stale engine kept serving the FIRST
// session/node, rendering another tmux's output — or its "session not
// found" — under the new route). No reload is allowed to paper over it.
test("navigating between two session routes re-attaches to the right target without a reload", async ({
  page,
}) => {
  const sockets = [];
  page.on("websocket", (ws) => {
    if (ws.url().includes("/ws/")) sockets.push(ws);
  });

  const SEED3 = `spa-seed3-${process.pid}`;
  try {
    tmux(`kill-session -t ${SEED3}`);
  } catch (_) {}
  tmux(`new-session -d -s ${SEED3} ${SHELL_ENV} "bash --norc --noprofile"`);

  try {
    await page.goto(`${APP}#/s/${encodeURIComponent(SEED)}`, {
      waitUntil: "networkidle",
    });
    await waitForEngine(page, SEED);
    expect(sockets.length).toBe(1);
    expect(sockets[0].url()).toContain(`/ws/${SEED}`);

    // Prove the next navigation stays in THIS document.
    await page.evaluate(() => {
      window.__sameDocProbe = true;
    });

    await page.evaluate((name) => {
      location.hash = `#/s/${encodeURIComponent(name)}`;
    }, SEED3);
    await waitForEngine(page, SEED3);

    // Same document (no reload) …
    expect(await page.evaluate(() => window.__sameDocProbe)).toBe(true);
    // … the old engine is gone (socket closed, not leaked) …
    await expect
      .poll(() => sockets[0].isClosed(), { timeout: 8000 })
      .toBe(true);
    // … and the new engine attached to the target in the URL.
    expect(sockets.length).toBe(2);
    expect(sockets[1].url()).toContain(`/ws/${SEED3}`);

    // Keystrokes land in SEED3's tmux — and never in SEED's.
    const MARK = `TGT_${process.pid}`;
    await page.evaluate(
      (m) => window.__mobuxView.send(`echo ${m.slice(0, 3)}''${m.slice(3)}\r`),
      MARK,
    );
    await expect
      .poll(() => paneMarkerCount(SEED3, MARK), { timeout: 8000 })
      .toBe(1);
    expect(paneMarkerCount(SEED, MARK)).toBe(0);
  } finally {
    try {
      tmux(`kill-session -t ${SEED3}`);
    } catch (_) {}
  }
});

// ── node picker + nodes settings (#176 phase 3) ─────────────────────────────
//
// The backend side (/api/nodes, GET/PUT /api/settings/nodes, ?node= on the
// sessions API and the PTY WebSocket) lands in the node-inventory PR; these
// tests mock those endpoints at the page level so the UI contract is pinned
// regardless of merge order — and keep passing against a real backend after.

const NODE_FIXTURE = {
  nodes: [
    { name: "devbox", target: "mvhenten@devbox", reachable: true },
    { name: "lab", target: "ubuntu@lab", reachable: false },
  ],
};

function mockNodes(page, fixture = NODE_FIXTURE) {
  return page.route(/\/api\/nodes$/, (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(fixture),
    }),
  );
}

test("home renders no node picker when zero nodes are configured", async ({
  page,
}) => {
  // Against the real backend first: pre-node-inventory it 404s /api/nodes,
  // which must mean "zero nodes", not an error — the UI is identical to today.
  await page.goto(`${APP}#/`, { waitUntil: "networkidle" });
  await expect(page.locator("#sessionList .session-item").first()).toBeVisible({
    timeout: 8000,
  });
  await expect(page.locator("#nodePicker")).toHaveCount(0);

  // An explicit empty inventory renders no picker either.
  await mockNodes(page, { nodes: [] });
  await page.reload({ waitUntil: "networkidle" });
  await expect(page.locator("#sessionList .session-item").first()).toBeVisible({
    timeout: 8000,
  });
  await expect(page.locator("#nodePicker")).toHaveCount(0);
});

test("node picker: renders nodes, marks unreachable, threads ?node, persists selection", async ({
  page,
}) => {
  await mockNodes(page);
  const sessionQueries = [];
  await page.route(/\/api\/sessions(\?[^/]*)?$/, async (route) => {
    if (route.request().method() !== "GET") return route.continue();
    const u = new URL(route.request().url());
    const node = u.searchParams.get("node");
    sessionQueries.push(node);
    if (node === "devbox") {
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify([
          { name: "remote-sess", windows: 1, attached: 0 },
        ]),
      });
    }
    if (node === "lab") {
      return route.fulfill({ status: 502, body: "ssh: connect refused" });
    }
    return route.continue();
  });

  await page.goto(`${APP}#/`, { waitUntil: "networkidle" });

  const picker = page.locator("#nodePicker");
  await expect(picker).toBeVisible();
  await expect(picker.locator(".node-chip")).toHaveCount(3); // local + 2 nodes
  await expect(picker.locator('.node-chip[data-node=""]')).toHaveClass(
    /active/,
  );

  // Unreachable node is clearly marked — computed-visible, not just a class.
  const dead = picker.locator('.node-chip[data-node="lab"] .node-dead');
  await expect(dead).toHaveText("unreachable");
  const deadBox = await dead.boundingBox();
  expect(deadBox.width).toBeGreaterThan(0);

  // Pick devbox → the session list refetches with ?node=devbox and shows the
  // remote list.
  await picker.locator('.node-chip[data-node="devbox"]').click();
  await expect(
    page.locator('#sessionList .swipe-row[data-name="remote-sess"]'),
  ).toBeVisible({ timeout: 8000 });
  expect(sessionQueries).toContain("devbox");

  // Server-held persistence: written to the preferences blob (the PUT is
  // async, so poll), survives a reload, shared across devices.
  await expect
    .poll(() => readSelectedNode(page), { timeout: 4000 })
    .toBe("devbox");
  await page.reload({ waitUntil: "networkidle" });
  await expect(
    page.locator('#nodePicker .node-chip[data-node="devbox"]'),
  ).toHaveClass(/active/);
  await expect(
    page.locator('#sessionList .swipe-row[data-name="remote-sess"]'),
  ).toBeVisible({ timeout: 8000 });

  // An unreachable node is still selectable — the failure is loud at connect,
  // never a silent no-op.
  await page.locator('#nodePicker .node-chip[data-node="lab"]').click();
  await expect(
    page.locator('#nodePicker .node-chip[data-node="lab"]'),
  ).toHaveClass(/active/);
  await expect(page.locator("#sessionList .hint")).toContainText(
    "Failed to load sessions",
    { timeout: 8000 },
  );

  // Back to local → the plain sessions API (no ?node) serves the seed again.
  await page.locator('#nodePicker .node-chip[data-node=""]').click();
  await expect(
    page.locator(`#sessionList .swipe-row[data-name="${SEED}"]`),
  ).toBeVisible({ timeout: 8000 });
  await expect.poll(() => readSelectedNode(page), { timeout: 4000 }).toBe("");
});

test("creating a session targets the selected node", async ({ page }) => {
  await mockNodes(page, {
    nodes: [{ name: "devbox", target: "mvhenten@devbox", reachable: true }],
  });
  await seedSelectedNode(page, "devbox");
  const posts = [];
  await page.route(/\/api\/sessions(\?[^/]*)?$/, async (route) => {
    const u = new URL(route.request().url());
    if (route.request().method() === "POST") {
      posts.push(u.searchParams.get("node"));
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        body: "{}",
      });
    }
    if (u.searchParams.get("node") === "devbox") {
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        body: "[]",
      });
    }
    return route.continue();
  });

  await page.goto(`${APP}#/`, { waitUntil: "networkidle" });
  await page.locator("#fabNew").click();
  await page.locator("#sessionName").fill("on-devbox");
  await page.locator("#newSessionForm .btn-create").click();

  await expect.poll(() => posts.length, { timeout: 8000 }).toBeGreaterThan(0);
  expect(posts[0]).toBe("devbox");
});

// Issue #185: the session URL carries the node segment, so the terminal is
// pinned to the node it was opened from — a later picker change or another
// device can never re-target it.
test("opening a session from a node navigates to #/s/<node>/<name>", async ({
  page,
}) => {
  await mockNodes(page, {
    nodes: [{ name: "devbox", target: "mvhenten@devbox", reachable: true }],
  });
  await seedSelectedNode(page, "devbox");
  await page.route(/\/api\/sessions(\?[^/]*)?$/, async (route) => {
    if (route.request().method() !== "GET") return route.continue();
    const u = new URL(route.request().url());
    if (u.searchParams.get("node") === "devbox") {
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify([
          { name: "remote-sess", windows: 1, attached: 0 },
        ]),
      });
    }
    return route.continue();
  });

  await page.goto(`${APP}#/`, { waitUntil: "networkidle" });
  await page
    .locator('#sessionList .swipe-row[data-name="remote-sess"] .session-item')
    .click();
  await expect(page).toHaveURL(/#\/s\/devbox\/remote-sess$/, {
    timeout: 8000,
  });
});

test("terminal PTY websocket and pane calls carry ?node= from the URL's node segment", async ({
  page,
}) => {
  // FakeSocket (same shape as the splash tests') so the assertion doesn't
  // depend on the backend accepting the ?node param: it records the URL and
  // fires `open`, which triggers the engine's refreshPanes fetch. The node
  // comes from the route alone — no selected-node preference is seeded.
  await page.addInitScript(() => {
    window.__wsUrls = [];
    class FakeSocket extends EventTarget {
      constructor(url) {
        super();
        window.__wsUrls.push(String(url));
        this.url = url;
        this.readyState = 0;
        this.binaryType = "blob";
        setTimeout(() => {
          this.readyState = 1;
          this.onopen?.(new Event("open"));
        }, 10);
      }
      send() {}
      close() {
        this.readyState = 3;
        this.onclose?.(new Event("close"));
      }
    }
    FakeSocket.CONNECTING = 0;
    FakeSocket.OPEN = 1;
    FakeSocket.CLOSING = 2;
    FakeSocket.CLOSED = 3;
    window.WebSocket = FakeSocket;
  });

  const paneCalls = [];
  page.on("request", (r) => {
    const u = new URL(r.url());
    if (u.pathname.endsWith("/panes")) paneCalls.push(u.search);
  });

  await page.goto(`${APP}#/s/devbox/${encodeURIComponent(SEED)}`, {
    waitUntil: "networkidle",
  });

  await page.waitForFunction(
    () => (window.__wsUrls || []).some((u) => u.includes("/ws/")),
    { timeout: 15000 },
  );
  const wsUrl = (await page.evaluate(() => window.__wsUrls)).find((u) =>
    u.includes("/ws/"),
  );
  expect(wsUrl).toContain(`/ws/${encodeURIComponent(SEED)}?node=devbox`);

  await expect
    .poll(() => paneCalls.length, { timeout: 15000 })
    .toBeGreaterThan(0);
  expect(paneCalls[0]).toContain("node=devbox");
});

// The target field is read-only (tapping it opens the host suggestion
// sheet — see below), so filling it in a test means: open the sheet, type
// into its own field, then confirm with Done.
async function fillNodeTarget(card, page, value) {
  await card.locator("#nodeTarget").click();
  const sheet = page.locator('[data-testid="host-picker-sheet"]');
  await expect(sheet).toBeVisible();
  await sheet.locator(".picker-input").fill(value);
  await sheet.locator(".picker-done").click();
  await expect(sheet).toHaveCount(0);
}

function mockHostSuggestions(page, fixture = { hosts: [] }) {
  return page.route(/\/api\/host-suggestions$/, (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(fixture),
    }),
  );
}

test("settings: nodes card lists, adds, and removes nodes via PUT /api/settings/nodes", async ({
  page,
}) => {
  let stored = { nodes: [{ name: "devbox", target: "mvhenten@devbox" }] };
  const puts = [];
  await page.route(/\/api\/settings\/nodes$/, async (route) => {
    if (route.request().method() === "PUT") {
      stored = JSON.parse(route.request().postData());
      puts.push(stored);
    }
    return route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(stored),
    });
  });
  await mockHostSuggestions(page);

  await page.goto(`${APP}#/settings/nodes`, { waitUntil: "networkidle" });
  const card = page.locator("#nodes-settings");
  await expect(card).toBeVisible();

  // The SSH-key stance is stated on the card — keys are the operator's job,
  // no key-management UI.
  await expect(card.locator(".settings-lede")).toContainText("SSH key");

  await expect(card.locator(".node-row")).toHaveCount(1);
  await expect(card.locator('.node-row[data-name="devbox"]')).toContainText(
    "mvhenten@devbox",
  );

  // ADD replaces the whole list with the new entry appended.
  await card.locator("#nodeName").fill("lab");
  await fillNodeTarget(card, page, "ubuntu@lab");
  await card.locator("#nodeAddBtn").click();
  await expect(card.locator(".node-row")).toHaveCount(2);
  expect(puts[0].nodes).toEqual([
    { name: "devbox", target: "mvhenten@devbox" },
    { name: "lab", target: "ubuntu@lab" },
  ]);

  // REMOVE needs a second tap on the same button: the first only arms it.
  const removeBtn = card.locator('.node-row[data-name="devbox"] .node-remove');
  await removeBtn.click();
  await expect(removeBtn).toHaveText("Remove?");
  await page.waitForTimeout(300);
  expect(puts.length).toBe(1);
  await expect(card.locator(".node-row")).toHaveCount(2);
  await removeBtn.click();
  await expect(card.locator(".node-row")).toHaveCount(1);
  expect(puts[1].nodes).toEqual([{ name: "lab", target: "ubuntu@lab" }]);
});

test("settings: a failed nodes save is loud and keeps the old list", async ({
  page,
}) => {
  await page.route(/\/api\/settings\/nodes$/, async (route) => {
    if (route.request().method() === "PUT") {
      return route.fulfill({ status: 500, body: "boom" });
    }
    return route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ nodes: [] }),
    });
  });
  await mockHostSuggestions(page);

  await page.goto(`${APP}#/settings/nodes`, { waitUntil: "networkidle" });
  const card = page.locator("#nodes-settings");
  await card.locator("#nodeName").fill("lab");
  await fillNodeTarget(card, page, "ubuntu@lab");
  await card.locator("#nodeAddBtn").click();

  const status = page.locator("#nodesStatus");
  await expect(status).toContainText("Save failed", { timeout: 5000 });
  // Computed-visible, and the phantom node was not added.
  const box = await status.boundingBox();
  expect(box.width).toBeGreaterThan(0);
  await expect(card.locator(".node-row")).toHaveCount(0);
});

// A failed GET must never collapse into an editable `[]` — that's
// indistinguishable from a real "zero nodes configured" response, and
// add/remove PUT the whole list back (a full-list replace). A stale empty
// list from a transient load failure, followed by one "Add", would silently
// wipe every previously-configured node on the server — this is the actual
// mechanism that emptied the live node table out from under a running
// remote session.
test("settings: a failed nodes load disables editing instead of offering an empty, saveable list", async ({
  page,
}) => {
  const puts = [];
  await page.route(/\/api\/settings\/nodes$/, async (route) => {
    if (route.request().method() === "PUT") {
      puts.push(JSON.parse(route.request().postData()));
      return route.fulfill({ status: 200, body: "" });
    }
    return route.fulfill({ status: 500, body: "boom" });
  });
  await mockHostSuggestions(page, {
    hosts: [{ name: "should-not-appear", source: "ssh" }],
  });

  await page.goto(`${APP}#/settings/nodes`, { waitUntil: "networkidle" });
  const card = page.locator("#nodes-settings");
  await expect(card).toBeVisible();

  // No real list was ever confirmed — no rows, no "zero nodes" hint either
  // (that hint means a confirmed empty list, not a failed one).
  await expect(card.locator(".node-row")).toHaveCount(0);
  await expect(card).toContainText("Could not load the node list");

  // The add form is present but wholly inert until a load succeeds — every
  // control disabled, so there is no way to compose and fire a save that
  // would PUT this failure-derived (non-)list back as the truth.
  await expect(card.locator("#nodeName")).toBeDisabled();
  await expect(card.locator("#nodeTarget")).toBeDisabled();
  await expect(card.locator("#nodeAddBtn")).toBeDisabled();

  // The picker must not open either — a disabled field can't stage a value
  // for a save that would PUT this failure-derived (non-)list back.
  await card.locator("#nodeTarget").click({ force: true });
  await expect(page.locator('[data-testid="host-picker-sheet"]')).toHaveCount(
    0,
  );

  // Give any (incorrect) save a moment to fire, then assert it never did.
  await page.waitForTimeout(300);
  expect(puts.length).toBe(0);

  // Recovering the GET and retrying loads the real list and re-enables editing.
  await page.unroute(/\/api\/settings\/nodes$/);
  await page.route(/\/api\/settings\/nodes$/, async (route) => {
    if (route.request().method() === "PUT") {
      puts.push(JSON.parse(route.request().postData()));
      return route.fulfill({ status: 200, body: "" });
    }
    return route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        nodes: [{ name: "sandbox", target: "mvhenten@sandbox" }],
      }),
    });
  });
  await card.locator("#nodesRetryBtn").click();
  await expect(card.locator(".node-row")).toHaveCount(1);
  await expect(card.locator("#nodeAddBtn")).toBeEnabled();
});

// ── host suggestion picker (#193) ────────────────────────────────────────
//
// GET /api/host-suggestions lands with the backend PR; these tests mock it
// at the page level so the picker's UI contract is pinned regardless of
// merge order, same convention as mockNodes above.

test("host suggestion sheet: renders detected hosts with source + online, tap fills the field and closes", async ({
  page,
}) => {
  await mockHostSuggestions(page, {
    hosts: [
      { name: "devbox", source: "ssh" },
      { name: "gpu-box", source: "tailscale", online: true },
      { name: "labbox.local", source: "mdns" },
    ],
  });
  await page.route(/\/api\/settings\/nodes$/, (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ nodes: [] }),
    }),
  );

  await page.goto(`${APP}#/settings/nodes`, { waitUntil: "networkidle" });
  const card = page.locator("#nodes-settings");
  await expect(card.locator("#nodeTarget")).toBeEnabled();
  await card.locator("#nodeTarget").click();

  const sheet = page.locator('[data-testid="host-picker-sheet"]');
  await expect(sheet).toBeVisible();
  await expect(sheet.locator(".picker-row")).toHaveCount(3);

  const tsRow = sheet.locator(".picker-row").nth(1);
  await expect(tsRow).toContainText("gpu-box");
  await expect(tsRow.locator(".picker-badge")).toContainText("tailscale");
  await expect(tsRow.locator(".picker-online-dot")).toHaveClass(/online/);

  // ssh/mdns rows carry no online info at all — no dot rendered.
  await expect(
    sheet.locator(".picker-row").first().locator(".picker-online-dot"),
  ).toHaveCount(0);

  await tsRow.click();
  await expect(sheet).toHaveCount(0);
  await expect(card.locator("#nodeTarget")).toHaveValue("gpu-box");
});

test("host suggestion sheet: no detections still allows manual typing", async ({
  page,
}) => {
  await mockHostSuggestions(page, { hosts: [] });
  await page.route(/\/api\/settings\/nodes$/, (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ nodes: [] }),
    }),
  );

  await page.goto(`${APP}#/settings/nodes`, { waitUntil: "networkidle" });
  const card = page.locator("#nodes-settings");
  await card.locator("#nodeTarget").click();

  const sheet = page.locator('[data-testid="host-picker-sheet"]');
  await expect(sheet).toBeVisible();
  await expect(sheet.locator(".picker-row")).toHaveCount(0);
  await expect(sheet.locator(".picker-hint")).toContainText(
    "No hosts detected",
  );

  await sheet.locator(".picker-input").fill("manual@host");
  await sheet.locator(".picker-done").click();
  await expect(sheet).toHaveCount(0);
  await expect(card.locator("#nodeTarget")).toHaveValue("manual@host");
});

// ── install page: QR codes + APK availability (#262) ────────────────────────
//
// The APK is gitignored and only exists after a build (needs the Android SDK),
// so the smoke instance never has it. That "missing" branch is the
// default/real case here, not a synthetic one; the "built" branch is proven
// by staging a stub file that GET /api/install/apk/status reports as
// available. The missing branch must offer a build the user can start from
// the page — never an instruction to open a terminal.

const APK_PATH = path.join(__dirname, "..", "web/static/install/mobux.apk");

test("install page renders the CA QR code with a real download filename", async ({
  page,
}) => {
  await page.goto(`${APP}#/install`, { waitUntil: "networkidle" });
  const qrs = page.locator(".install-qr");
  await expect(qrs.first().locator("svg")).toBeVisible();

  // Regression: a bare `download` attribute in JSX becomes the literal
  // string "true" under Preact (setAttribute("download", true)), which
  // Chrome then uses as the saved filename instead of the real one.
  const caLink = page.locator('a[href="/install/mobux-ca.crt"]');
  await expect(caLink).toBeVisible();
  await expect(caLink).toHaveAttribute("download", "mobux-ca.crt");
});

test("install page offers an in-app build instead of a dead download when the APK is missing", async ({
  page,
}) => {
  test.skip(fs.existsSync(APK_PATH), "a built APK is present on this server");

  await page.goto(`${APP}#/install`, { waitUntil: "networkidle" });
  await expect(page.locator('a[href="/install/mobux.apk"]')).toHaveCount(0);

  const missing = page.locator(".install-apk-missing");
  await expect(missing).toBeVisible();
  await expect(missing).toContainText("No package has been built");

  await expect(
    page.getByRole("button", { name: "Generate package" }),
  ).toBeEnabled();
  // The whole point of the button: no terminal instruction survives here.
  // The toolchain install is a phase of the build, never a step to perform.
  const card = page.locator(".install-card").nth(1);
  await expect(card).not.toContainText("make twa");
  await expect(card).not.toContainText("setup-twa");
});

test("install page renders a real APK download filename once the APK is built", async ({
  page,
}) => {
  const alreadyPresent = fs.existsSync(APK_PATH);
  if (!alreadyPresent) {
    fs.mkdirSync(path.dirname(APK_PATH), { recursive: true });
    fs.writeFileSync(APK_PATH, "stub apk for spa.spec.cjs");
  }

  try {
    await page.goto(`${APP}#/install`, { waitUntil: "networkidle" });
    const apkLink = page.locator('a[href="/install/mobux.apk"]');
    await expect(apkLink).toBeVisible();
    await expect(apkLink).toHaveAttribute("download", "mobux.apk");
    await expect(page.locator(".install-apk-missing")).toHaveCount(0);
    await expect(
      page.locator(".install-qr").nth(1).locator("svg"),
    ).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Rebuild package" }),
    ).toBeEnabled();
  } finally {
    if (!alreadyPresent) fs.rmSync(APK_PATH);
  }
});

// ── fail-hard error page + ribbon bug report (#190, #191) ───────────────────
//
// Every current call site already catches its own API errors and shows an
// inline status (Home's session hint, the settings cards' flash rows) — that
// is correct, expected-error handling, not the "swallowed error / dead
// widget" pattern #190 targets. The fail-hard page (lib/fatalError.js) is a
// safety net for whatever DOESN'T get caught: an uncaught `ApiError`-shaped
// rejection, exactly what a future forgotten `.catch()` would produce. These
// tests drive that mechanism directly, the same way a real omission would
// trigger it, rather than fighting the app's already-tested recoverable
// error paths.

test("an uncaught ApiError-shaped rejection fails hard with a full-screen error page and a prefilled GitHub link", async ({
  page,
}) => {
  await page.goto(`${APP}#/`, { waitUntil: "networkidle" });
  await expect(page.locator("#sessionList .session-item").first()).toBeVisible({
    timeout: 8000,
  });

  await page.evaluate(() => {
    const err = new Error("GET /api/whatever -> 500");
    err.name = "ApiError";
    err.method = "GET";
    err.url = "/api/whatever";
    err.status = 500;
    err.statusText = "Internal Server Error";
    err.body = "boom: something exploded server-side";
    Promise.reject(err);
  });

  const errorPage = page.locator(".fatal-error-page");
  await expect(errorPage).toBeVisible({ timeout: 5000 });
  await expect(errorPage.locator("h1")).toHaveText("Something broke");
  await expect(page.locator(".fatal-error-summary")).toContainText(
    "GET /api/whatever -> 500",
  );
  await expect(page.locator(".fatal-error-block").first()).toContainText(
    "boom: something exploded server-side",
  );

  // Full takeover — the app underneath is gone, not just covered.
  await expect(page.locator("#sessionList")).toHaveCount(0);

  const reportLink = page.locator(".fatal-error-report-btn");
  await expect(reportLink).toBeVisible();
  await expect
    .poll(() => reportLink.getAttribute("href"), { timeout: 5000 })
    .not.toBe("#");
  const href = await reportLink.getAttribute("href");
  const url = new URL(href);
  expect(url.origin + url.pathname).toBe(
    "https://github.com/mvhenten/mobux/issues/new",
  );
  expect(url.searchParams.get("title")).toContain("GET /api/whatever -> 500");
  const body = url.searchParams.get("body");
  expect(body).toContain("## Diagnostics");
  expect(body).toContain("boom: something exploded server-side");
});

test("ribbon bug-report button opens a prefilled GitHub issue with the diagnostics bundle", async ({
  page,
}) => {
  // Real popup path — no window.open stub. The tab must be opened
  // synchronously inside the click gesture (awaiting the diagnostics
  // fetches first would lose the user activation, and popup blockers —
  // Android Chrome, the primary target — silently kill the open), then be
  // steered to the issue URL once the bundle resolves. Stub the GitHub
  // response at the context level so the navigation never leaves the test
  // host.
  await page
    .context()
    .route("https://github.com/**", (route) =>
      route.fulfill({ status: 200, contentType: "text/html", body: "ok" }),
    );

  await page.goto(`${APP}#/s/${encodeURIComponent(SEED)}`, {
    waitUntil: "networkidle",
  });
  await page.waitForFunction(
    () => {
      const t = document.getElementById("terminal");
      return t && t.childElementCount > 0;
    },
    { timeout: 15000 },
  );
  await page.evaluate(() => {
    const bar = document.getElementById("inputBar");
    if (bar) bar.classList.remove("hidden");
  });

  // Sits right next to the settings gear in the ribbon.
  await expect(page.locator("#reportBugBtn")).toBeVisible();
  const [popup] = await Promise.all([
    page.waitForEvent("popup", { timeout: 5000 }),
    page.locator("#reportBugBtn").click(),
  ]);

  await popup.waitForURL(/github\.com\/mvhenten\/mobux\/issues\/new/, {
    timeout: 8000,
  });
  const url = new URL(popup.url());
  expect(url.origin + url.pathname).toBe(
    "https://github.com/mvhenten/mobux/issues/new",
  );
  expect(url.searchParams.get("title")).toBe("Bug report");
  const body = url.searchParams.get("body");
  expect(body).toContain("## Diagnostics");
  const diagMatch = body.match(/```json\n([\s\S]*?)\n```/);
  expect(diagMatch).toBeTruthy();
  const diagnostics = JSON.parse(diagMatch[1]);
  expect(diagnostics.userAgent).toBeTruthy();
  expect(diagnostics.route).toContain(SEED);
});

// ── behind a path-prefixing reverse proxy ───────────────────────────────────
//
// The live case is a CloudFront CDE proxy publishing mobux at
// /user/host/8080/ and stripping that prefix before the request arrives. The
// server therefore never learns the prefix, and any root-absolute `Location`
// it sends walks the browser out of the mount. Every redirect is relative
// instead, resolved by the browser against the URL it actually asked for.
//
// The stub below is that proxy, minus TLS: it serves exactly the prefix and
// 404s everything outside it, so a redirect that escapes the mount fails here
// rather than only in production. The SPA's asset URLs are relative too, so
// these cases go all the way to a booted app under the mount.

const https = require("https");

const PREFIX = "/user/host/8080";

async function startPrefixProxy() {
  const upstream = new URL(BASE);
  const client = upstream.protocol === "https:" ? https : http;
  const server = http.createServer((req, res) => {
    if (req.url !== PREFIX && !req.url.startsWith(`${PREFIX}/`)) {
      res.writeHead(404, { "content-type": "text/plain" });
      res.end(`outside the mount: ${req.url}`);
      return;
    }
    const forwarded = client.request(
      {
        protocol: upstream.protocol,
        hostname: upstream.hostname,
        port: upstream.port,
        method: req.method,
        path: req.url.slice(PREFIX.length) || "/",
        headers: { ...req.headers, host: upstream.host },
        rejectUnauthorized: false,
      },
      (upstreamRes) => {
        res.writeHead(upstreamRes.statusCode, upstreamRes.headers);
        upstreamRes.pipe(res);
      },
    );
    forwarded.on("error", (err) => {
      res.writeHead(502, { "content-type": "text/plain" });
      res.end(String(err));
    });
    req.pipe(forwarded);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    mount: `http://127.0.0.1:${port}${PREFIX}`,
    stop: () => new Promise((resolve) => server.close(resolve)),
  };
}

test.describe("behind a prefix-adding proxy", () => {
  let proxy;

  test.beforeAll(async () => {
    proxy = await startPrefixProxy();
  });

  test.afterAll(async () => {
    if (proxy) await proxy.stop();
  });

  test("the root lands on the app inside the mount", async ({ page }) => {
    const response = await page.goto(`${proxy.mount}/`, {
      waitUntil: "domcontentloaded",
    });
    expect(page.url()).toBe(`${proxy.mount}/app`);
    expect(response.status()).toBe(200);
    await expect(page.locator("#app")).toHaveCount(1);
  });

  test("the install link lands on the app's install route", async ({
    page,
  }) => {
    await page.goto(`${proxy.mount}/install`, {
      waitUntil: "domcontentloaded",
    });
    expect(page.url()).toBe(`${proxy.mount}/app#/install`);
  });

  // Two segments deep, so this is the redirect that needs a `../` — one too
  // few would land on `<mount>/s/app`, one too many outside the mount.
  test("a session link lands on the app's session route", async ({ page }) => {
    await page.goto(`${proxy.mount}/s/${encodeURIComponent(SEED)}`, {
      waitUntil: "domcontentloaded",
    });
    expect(page.url()).toBe(`${proxy.mount}/app#/s/${SEED}`);
  });

  // The fallback used to 307 to `/`, which under a prefix is the proxy root —
  // outside the mount, and a 404 from the stub above.
  test("an unknown path serves the app shell rather than redirecting", async ({
    page,
  }) => {
    const response = await page.goto(`${proxy.mount}/nothing-here`, {
      waitUntil: "domcontentloaded",
    });
    expect(response.status()).toBe(200);
    expect(page.url()).toBe(`${proxy.mount}/nothing-here`);
    await expect(page.locator("#app")).toHaveCount(1);
  });

  // /app/* used to serve the shell, whose relative asset URLs only resolve from
  // /app's own directory. Two segments deep, so the target needs one `../`.
  test("an /app deep link climbs back to the app inside the mount", async ({
    page,
  }) => {
    await page.goto(`${proxy.mount}/app/settings`, {
      waitUntil: "domcontentloaded",
    });
    expect(page.url()).toBe(`${proxy.mount}/app`);
    await expect(page.locator("#app")).toHaveCount(1);
  });

  // The acceptance test for the whole relative-paths overhaul: not "the
  // document came back" but "the app runs". Assets are fetched relative to
  // /app, so every one of them has to land inside the mount, and the prefix the
  // SPA derives for its own API calls has to be the mount it was served from.
  test("the app boots and renders Home under the mount", async ({ page }) => {
    const missed = [];
    page.on("response", (res) => {
      if (res.status() >= 400) missed.push(`${res.status()} ${res.url()}`);
    });

    await page.goto(`${proxy.mount}/app#/`, { waitUntil: "networkidle" });

    // Every asset URL in the document resolved inside the mount.
    const urls = await page.evaluate(() =>
      [
        ...document.querySelectorAll(
          'script[type="module"], link[rel="stylesheet"]',
        ),
      ].map((el) => el.src || el.href),
    );
    expect(urls.length).toBeGreaterThan(1);
    for (const url of urls) {
      expect(new URL(url).pathname.startsWith(`${PREFIX}/`)).toBeTruthy();
    }
    expect(missed).toEqual([]);

    // lib/base.js keys on the /static/spa/ marker in the entry script's URL.
    // The attribute is relative now; the DOM property reads back absolute, so
    // the marker still carries the mount in front of it.
    const prefix = await page.evaluate(() => {
      const script = document.querySelector(
        'script[type="module"][src*="/static/spa/"]',
      );
      const { pathname } = new URL(script.src);
      return pathname.slice(0, pathname.indexOf("/static/spa/"));
    });
    expect(prefix).toBe(PREFIX);

    // The stylesheet actually applied — a 200 that returned the SPA shell
    // instead of CSS would still count as loaded.
    const styled = await page.evaluate(
      () =>
        getComputedStyle(document.body).backgroundColor !== "rgba(0, 0, 0, 0)",
    );
    expect(styled).toBeTruthy();

    // Preact mounted and Home fetched its sessions through the derived prefix.
    await expect(page.locator(".app-wordmark")).toBeVisible();
    await expect(page.locator("#fabNew")).toBeVisible();
    await expect(
      page.locator("#sessionList .session-item").first(),
    ).toBeVisible({ timeout: 8000 });
    const names = await page
      .locator("#sessionList .session-name")
      .allTextContents();
    expect(names.some((n) => n.trim() === SEED)).toBeTruthy();
  });

  // Read-aloud used to call /api/tts/* root-absolute, so under a mount every
  // request left it and hit the proxy root: the settings card reported the
  // voice unreachable and the reader spoke nothing.
  test("read-aloud asks for the voice inside the mount", async ({ page }) => {
    const tts = [];
    page.on("request", (req) => {
      const { pathname } = new URL(req.url());
      if (pathname.includes("/api/tts/")) tts.push(pathname);
    });

    await page.goto(`${proxy.mount}/app#/settings`, {
      waitUntil: "networkidle",
    });
    await expect.poll(() => tts.length).toBeGreaterThan(0);

    const settingsCalls = tts.length;
    await page.evaluate(async (mount) => {
      const speech = await import(`${mount}/static/speech.js`);
      await speech.refreshEngineState();
    }, proxy.mount);

    expect(tts).toContain(`${PREFIX}/api/tts/status`);
    expect(tts.filter((p) => p === `${PREFIX}/api/tts/status`).length).toBe(
      tts.length,
    );
    expect(tts.length).toBeGreaterThan(settingsCalls);
  });
});
