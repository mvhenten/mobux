import { u } from "./base.js";
import { TerminalEngine, WINDOW_SETTLE_MS } from "./terminal-engine.js";
import { createXtermRenderer } from "./renderer-xterm.js";
import { createSterkRenderer } from "./renderer-sterk.js";
import { createGestureRecognizer } from "./touch.js";
import { createNativeSelection } from "./native-select.js";
import { createLinkLayer } from "./link-layer.js";
import { createInputBar } from "./input-bar.js";
import { submitLine } from "./submit.js";
import { createTopBar } from "./top-bar.js";
import { openSettings } from "./settings-nav.js";
import { applyTheme, getStoredThemeId } from "./themes.js";
import {
  navigateToUrl,
  openExternal,
  isExternalUrl,
  installExternalLinkHandler,
} from "./external-link.js";

function parseKey(raw) {
  return raw
    .replace(/\\x([0-9a-fA-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/\\t/g, "\t")
    .replace(/\\n/g, "\n")
    .replace(/\\r/g, "\r");
}

// ── Loading screen quotes ───────────────────────────────────────────
const quotes = [
  ["Simplicity is prerequisite for reliability.", "Edsger W. Dijkstra"],
  [
    "If debugging is the process of removing bugs, then programming must be the process of putting them in.",
    "Edsger W. Dijkstra",
  ],
  [
    "The Analytical Engine weaves algebraical patterns just as the Jacquard loom weaves flowers and leaves.",
    "Ada Lovelace",
  ],
  [
    "We can only see a short distance ahead, but we can see plenty there that needs to be done.",
    "Alan Turing",
  ],
  ["Those who can imagine anything, can create the impossible.", "Alan Turing"],
  [
    "The most dangerous phrase in the language is: we’ve always done it this way.",
    "Grace Hopper",
  ],
  ["The best way to predict the future is to invent it.", "Alan Kay"],
  ["Premature optimization is the root of all evil.", "Donald Knuth"],
  ["Talk is cheap. Show me the code.", "Linus Torvalds"],
  [
    "Controlling complexity is the essence of computer programming.",
    "Brian Kernighan",
  ],
  [
    "Any sufficiently advanced technology is indistinguishable from magic.",
    "Arthur C. Clarke",
  ],
  ["Information is the resolution of uncertainty.", "Claude Shannon"],
  [
    "Looking back, we were the luckiest people in the world; there was no choice but to be pioneers.",
    "Margaret Hamilton",
  ],

  // Contemporary craft
  [
    "Any fool can write code that a computer can understand. Good programmers write code that humans can understand.",
    "Martin Fowler",
  ],
  ["Truth can only be found in one place: the code.", "Robert C. Martin"],
  [
    "I'm not a great programmer; I'm just a good programmer with great habits.",
    "Kent Beck",
  ],
  ["Duplication is far cheaper than the wrong abstraction.", "Sandi Metz"],
  ["It's harder to read code than to write it.", "Joel Spolsky"],
  ["I call it my billion-dollar mistake.", "Tony Hoare, on null"],
  [
    "Programmers know the value of everything and the cost of nothing.",
    "Rich Hickey",
  ],
  [
    "Fancy algorithms are slow when n is small, and n is usually small.",
    "Rob Pike",
  ],
  [
    "There are only two kinds of programming languages: the ones people complain about and the ones nobody uses.",
    "Bjarne Stroustrup",
  ],
  ["Ruby is designed to make programmers happy.", "Yukihiro Matsumoto"],
  [
    "The three chief virtues of a programmer are: laziness, impatience, and hubris.",
    "Larry Wall",
  ],
  [
    "If you're not failing every now and again, it's a sign you're not doing anything very innovative.",
    "John Carmack",
  ],
];

// Renderer construction options shared by both adapters. The typography
// matches the reader's (style.css `.rb-line`).
const RENDERER_OPTIONS = {
  fontFamily:
    "'SF Mono', 'Cascadia Code', 'Consolas', 'Liberation Mono', monospace",
  fontSize: 13,
  scrollback: 10000,
};

// ── Terminal engine factory ─────────────────────────────────────────
//
// createTerminal({ node, session, host, renderer }) →
//   { core, document, dispose(), openCommandMenu(), startDictation(),
//     refreshViewToggle(),
//     showInputBar(), twoPullMove(), twoPullEnd(), test }
//
//   session    tmux session name to attach to.
//   node       remote node name (#176) — every PTY/tmux call carries
//              ?node=<name> so the hub proxies it over SSH. "" ⇒ local.
//   host       element containing the terminal scaffold (#terminal,
//              #touchOverlay, #loadquote, #cmdPickList, #inputBar, …). The
//              engine binds all its DOM inside this subtree.
//   renderer   'xterm' (default) | 'sterk'; the matching vendor bundle must
//              already be loaded (window.Terminal / window.Sterk).
//   build      the SPA's own loaded-bundle hash — ridden through to the WS URL
//              (&build=<hash>) purely so a stale tab identifies itself in the
//              server attach log. Never affects routing.
//   viewToggle optional opaque hooks the owner supplies to wire the reader
//              toggle affordances (ribbon + desktop top bar): `{ toggle(),
//              isReader() }`. The engine renders and reflects the buttons but
//              has no knowledge of what a "reader" is — view state lives in the
//              owner (the SPA's TerminalIsland, issue #206 D3). Absent ⇒ no
//              reader toggle is shown and the engine runs standalone.
//   readToggle the same contract for read mode (#235): `{ toggle(), isRead()
//              }`. A second button rather than a third state on the reader
//              toggle, so read mode is one tap from either other view. The
//              engine knows no more about a "read mode" than it does about a
//              reader. Absent ⇒ no read-mode button is shown.
//
// The engine used to be a self-booting module: it read window.MOBUX_* at
// eval time, so a second (node, session) in the same document silently kept
// the FIRST target — the "session not found"/wrong-tmux bug class (#185,
// #188). Config now arrives as arguments and every side effect the engine
// attaches (WebSocket, renderer instance, window/document/visualViewport
// listeners, timers, observers) is registered for teardown, so dispose() +
// createTerminal() is a real remount.
export function createTerminal({
  node = "",
  session,
  host,
  renderer,
  build = "",
  viewToggle = null,
  readToggle = null,
} = {}) {
  const $ = (id) => host.querySelector(`#${id}`);

  const nodeQuery = () => (node ? `?node=${encodeURIComponent(node)}` : "");

  const termEl = $("terminal");
  const overlay = $("touchOverlay");
  const loadquote = $("loadquote");
  const paneIndicator = $("paneIndicator");
  const cmdPickList = $("cmdPickList");
  const cmdOverlayBg = $("cmdOverlayBg");
  const cmdCloseBtn = $("cmdCloseBtn");
  const cmdSettingsBtn = $("cmdSettingsBtn");

  // Every teardown is registered here; dispose() drains it. `on`/`later` are
  // the tracked variants of addEventListener/setTimeout.
  let disposed = false;
  const cleanups = [];
  const on = (target, type, fn, opts) => {
    target.addEventListener(type, fn, opts);
    cleanups.push(() => target.removeEventListener(type, fn, opts));
  };
  // It no-ops after dispose: a straggler event (an in-flight WS message, a
  // resolving fetch) must not create new timers — `cleanups` has already
  // been drained, so anything registered now would never be torn down.
  const later = (fn, ms) => {
    if (disposed) return;
    const t = setTimeout(() => {
      if (!disposed) fn();
    }, ms);
    cleanups.push(() => clearTimeout(t));
  };

  {
    const [text, author] = quotes[Math.floor(Math.random() * quotes.length)];
    const quoteEl = $("quote");
    const qauthorEl = $("qauthor");
    if (quoteEl) quoteEl.textContent = text;
    if (qauthorEl) qauthorEl.textContent = "— " + author;
  }

  // ── External links ──────────────────────────────────────────────────
  // navigateToUrl/openExternal live in external-link.js (shared with
  // mic-overlay.js's fault "Report issue" link) — see that file for the TWA
  // intent:// rationale. Expose for tests (mirrors `window.__mobuxView` etc.).
  window.__mobuxNavigateToUrl = navigateToUrl;
  window.__mobuxOpenExternal = openExternal;
  window.__mobuxIsExternalUrl = isExternalUrl;
  // Route any anchor to another origin (reader hints, future rendered
  // links) out of the app shell. Idempotent with the SPA's own install.
  installExternalLinkHandler();

  // ── Core ────────────────────────────────────────────────────────────
  // `coarse` pointer = touch primary (phones + tablets). Width fallback
  // catches devices that misreport pointer capability. Desktops with a
  // mouse stay `false` and skip the on-screen input bar.
  const isMobile =
    window.matchMedia("(pointer: coarse)").matches || window.innerWidth < 620;
  // The engine is renderer-agnostic; it drives whichever adapter the host
  // selected (the vendor bundle is already loaded). All renderer-specific
  // code lives inside the two adapter factories.
  // A renderer that fails to start leaves #terminal empty, so the host can
  // fall back to the other renderer in the same scaffold.
  let rendererImpl = null;
  let core;
  try {
    rendererImpl =
      renderer === "sterk"
        ? createSterkRenderer(termEl, RENDERER_OPTIONS)
        : createXtermRenderer(termEl, RENDERER_OPTIONS);
    core = new TerminalEngine({
      session,
      node,
      host: termEl,
      renderer: rendererImpl,
      build,
      scrollback: RENDERER_OPTIONS.scrollback,
    });
  } catch (err) {
    rendererImpl?.dispose();
    termEl.replaceChildren();
    throw err;
  }

  // Apply the stored theme to all three layers. The renderer applied its boot
  // palette at construction; this call pushes the --ansi-* vars onto #reader
  // for tokenized reader output and (re)applies the palette through the
  // renderer interface — no reach-through into renderer internals.
  applyTheme(getStoredThemeId(), { engine: core });

  // Live swap when the settings picker changes the theme in this document.
  // The picker dispatches `mobux:theme`; prefs.js dispatches `mobux:prefschange`
  // for every preference write, so honour a theme change from either.
  function onThemeChange() {
    applyTheme(getStoredThemeId(), { engine: core });
  }
  on(window, "mobux:theme", onThemeChange);
  on(window, "mobux:prefschange", (e) => {
    if (e.detail?.key === "theme") onThemeChange();
  });

  // ── Renderer events (R13 links) ──────────────────────────────────────
  // The renderer detects URL activations; the UI owns the response — a
  // clicked link leaves the app shell (system browser in the TWA). The
  // renderer also detects terminal bells (R14, `core.onBell`), but the UI
  // must not react to them here: a raw client-side BEL ignores notification
  // prefs entirely. The chime is driven only by the server's gated push path
  // (`prefs.bell` in src/main.rs → `chime.js`'s service-worker listener).
  const linkSub = core.onLink((uri) => openExternal(uri));
  cleanups.push(() => linkSub?.dispose?.());

  // Enable overlay for touch devices
  if ("ontouchstart" in window || navigator.maxTouchPoints > 0) {
    overlay.style.pointerEvents = "auto";
  }

  // ── Pane indicator ──────────────────────────────────────────────────
  function updatePaneUI() {
    const { panes, activeIndex } = core;
    if (panes.length <= 1) {
      paneIndicator.textContent = panes.length === 1 ? panes[0].title : "";
    } else {
      const current = panes[activeIndex];
      paneIndicator.textContent = `${current ? current.title : "?"} (${activeIndex + 1}/${panes.length})`;
    }
  }
  on(core, "panes", () => {
    if (disposed) return;
    updatePaneUI();
  });

  // ── Command pick list ───────────────────────────────────────────────
  function showCmdList() {
    cmdPickList.classList.add("visible");
    cmdOverlayBg.classList.add("visible");
    overlay.style.pointerEvents = "none";
    cmdCloseBtn.focus({ preventScroll: true });
  }

  function hideCmdList() {
    cmdPickList.classList.remove("visible");
    cmdOverlayBg.classList.remove("visible");
    restoreOverlay();
  }

  function restoreOverlay() {
    if (cmdPickList.classList.contains("visible")) return;
    if ("ontouchstart" in window || navigator.maxTouchPoints > 0) {
      overlay.style.pointerEvents = "auto";
    }
  }

  on(cmdPickList, "click", (e) => {
    const cmdItem = e.target.closest("[data-cmd]");
    if (cmdItem) {
      core.runTmuxCmd(cmdItem.dataset.cmd);
      hideCmdList();
      return;
    }
    const keyItem = e.target.closest("[data-key]");
    if (keyItem) core.send(parseKey(keyItem.dataset.key));
  });
  on(cmdCloseBtn, "click", hideCmdList);
  on(cmdSettingsBtn, "click", () => {
    hideCmdList();
    openSettings();
  });
  on(cmdOverlayBg, "click", hideCmdList);
  on(document, "keydown", (e) => {
    if (e.key !== "Escape" || !cmdPickList.classList.contains("visible"))
      return;
    e.preventDefault();
    hideCmdList();
  });

  // ── Touch gestures ──────────────────────────────────────────────────
  // While the pane is on its alternate screen the display holds no history
  // of it: a swipe scrolls the app instead, as wheel notches at the cell it
  // started on, each worth WHEEL_NOTCH_LINES of drag. The display then shows
  // the live screen, so it is pinned to the bottom.
  const WHEEL_NOTCH_LINES = 3;
  let wheelCell = { col: 0, row: 0 };
  let wheelPx = 0;
  let wheelPinned = false;
  let wheelCopyModeAsked = false;
  let wheelWasOn = false;

  function startScroll(x, y) {
    const cell = core.cellSize();
    const rect = termEl.getBoundingClientRect();
    const clamp = (n, min, max) => Math.max(min, Math.min(max, n));
    const rows = core.paneRows();
    wheelCell = {
      col: clamp(Math.floor((x - rect.left) / cell.width), 0, core.cols - 1),
      row: clamp(
        Math.floor((y - rect.top) / cell.height),
        rows.first,
        rows.last,
      ),
    };
    wheelPx = 0;
    wheelPinned = false;
    wheelCopyModeAsked = false;
  }

  on(core, "panes", () => {
    const wheelOn = core.wheelScrollsPane();
    if (wheelOn && !wheelWasOn) core.scrollToBottom();
    wheelWasOn = wheelOn;
  });

  function wheelByPixels(dy) {
    const notch = core.cellSize().height * WHEEL_NOTCH_LINES;
    wheelPx += dy;
    while (Math.abs(wheelPx) >= notch) {
      const up = wheelPx < 0;
      if (up && !wheelCopyModeAsked) {
        wheelCopyModeAsked = true;
        core.wheelCopyMode();
      }
      core.sendWheel(up, wheelCell.col, wheelCell.row);
      wheelPx += up ? notch : -notch;
    }
  }

  function scrollByPixels(dy) {
    if (termEl.classList.contains("hidden")) {
      gestures.stopMomentum();
      return;
    }
    if (core.wheelScrollsPane()) {
      if (!wheelPinned) core.scrollToBottom();
      wheelPinned = true;
      wheelByPixels(dy);
      return;
    }
    const lines = Math.round(dy / core.cellSize().height);
    if (lines !== 0) core.scrollLines(lines);
  }

  // Two-finger pull-to-reload feedback. Shared with the reader: the SPA hands
  // these to the reader's own recognizer, so the thresholds and the indicator
  // strings live in exactly one place.
  function twoPullMove(pull, vh) {
    if (pull > vh * 0.08) paneIndicator.textContent = "↻ Release to reload";
    else if (pull > vh * 0.03)
      paneIndicator.textContent = "↓ Pull to reload...";
  }
  function twoPullEnd(pull, vh) {
    if (pull > vh * 0.08) location.reload(true);
    else updatePaneUI();
  }

  const selection = createNativeSelection({
    core,
    root: overlay.parentNode,
    overlay,
    fontFamily: RENDERER_OPTIONS.fontFamily,
    releaseOverlay: restoreOverlay,
  });
  cleanups.push(() => selection.dispose());

  const links = createLinkLayer({ core, overlay });
  cleanups.push(() => links.dispose());

  const gestures = createGestureRecognizer(overlay, {
    onScroll: scrollByPixels,
    onScrollStart: startScroll,
    onReconnect: () => {
      core.reconnect();
      core.refreshPanes();
    },
    getFontSize: () => core.getFontSize(),

    onPinch(scale, startSize) {
      const newSize = Math.round(Math.max(8, Math.min(32, startSize * scale)));
      core.setFontSize(newSize);
    },

    onTwoPullMove: twoPullMove,
    onTwoPullEnd: twoPullEnd,

    onDoubleTap() {
      // This handler is wired on the touch overlay, so a double-tap here always
      // comes from a touch device — exactly the case that wants the on-screen
      // input bar. Lazily create it on first activation so a device that loaded
      // as non-mobile (or just rotated into touch mode) still gets the bar
      // instead of being stuck with no keyboard affordance.
      ensureInputBar().show();
    },

    holdsTap: links.holds,
    onSingleTap: links.open,

    onHSwipe: (dir) => core.switchWindow(dir),

    onSwipeUp: showCmdList,
  });

  // Chrome fires contextmenu for a touch long-press; select mode takes it
  // from there and the rest of that touch belongs to the browser.
  // A mouse right-click and a long-press on a link keep the browser's own
  // menu.
  on(overlay, "contextmenu", (e) => {
    if (e.pointerType && e.pointerType !== "touch") return;
    if (e.target.closest(".link-layer a")) return;
    if (termEl.classList.contains("hidden")) return;
    if (selection.enter(e.clientX, e.clientY)) gestures.release();
  });

  // ── Reveal on first output ──────────────────────────────────────────
  // Fire on the first `data` event, not on settle. The previous
  // implementation reset an 800 ms timer per event, which never
  // settled when the attached session pumped continuous output (e.g.
  // a TUI like Claude Code), leaving the loading splash up forever.
  //
  // The mobile input bar (ribbon) does NOT share this trigger (#201). #198
  // made splash dismissal reveal the ribbon too, but that left it popping up
  // the instant an attached session produced any output and then sitting
  // pinned at the bottom of an already-familiar session for the rest of the
  // read — the same "showed once, now permanently in the way" problem #198
  // was trying to avoid, just moved earlier. Splash dismissal is not an
  // input event; the ribbon stays hidden through it and only reveals on
  // actual engagement (tap-to-focus — see the `onDoubleTap` handlers below
  // and in the reader's gesture wiring), same as it already hides on
  // keyboard dismissal (input-bar.js's visualViewport handler).
  let revealScheduled = false;
  function scheduleReveal() {
    if (disposed || revealScheduled) return;
    if (!loadquote || !loadquote.parentNode) return;
    revealScheduled = true;
    later(() => {
      core.scrollToBottom();
      loadquote.style.opacity = "0";
      later(() => {
        if (loadquote.parentNode) loadquote.remove();
      }, 300);
    }, 200);
  }
  on(core, "data", scheduleReveal);

  // A quiet session (already sitting at its prompt) never fires `data`, so
  // the splash would otherwise stick forever. Back it up with a timeout that
  // starts once a connection actually opens — a chatty session still reveals
  // on its first `data` event well before this fires; this only catches the
  // silent case. `scheduleReveal` is idempotent, so racing with the data path
  // is harmless.
  const REVEAL_FALLBACK_MS = 1500;
  on(core, "open", () => {
    later(scheduleReveal, REVEAL_FALLBACK_MS);
  });

  // ── Mobile input bar ────────────────────────────────────────────────
  // `isMobile` is a one-shot guess at mount time. It can be wrong: a device
  // may mount as non-mobile and later become touch-primary (rotation, an
  // attached/detached input device, a misreported initial pointer query). So
  // we don't gate creation on it — we create the bar lazily on first use
  // (double-tap / activate), and also (re)evaluate when the pointer modality
  // changes. Either path funnels through `ensureInputBar()`, which is
  // idempotent.
  let inputBar = null;
  function ensureInputBar() {
    if (!inputBar) {
      inputBar = createInputBar(core, (d) => core.send(d), node);
    }
    return inputBar;
  }

  // If we already look like a touch device, mount eagerly so the mic button
  // (and the full control-key ribbon) exist and are wired from the start —
  // but stay hidden. The bar only reveals on engagement: the `onDoubleTap`
  // handlers below (xterm overlay; the reader via showInputBar) call
  // `ensureInputBar().show()`,
  // which is the only path that unhides it (#201). Mounting without revealing
  // keeps `ensureInputBar()` idempotent and the mic button wired the moment a
  // tap asks for it, without popping the bar — or the soft keyboard — on load.
  if (isMobile) {
    ensureInputBar();
  }

  // Re-evaluate when the primary pointer flips to coarse (e.g. a 2-in-1
  // switching to tablet mode). matchMedia change fires on modality changes;
  // once coarse, make sure the bar exists.
  try {
    const coarse = window.matchMedia("(pointer: coarse)");
    const onPointerChange = (e) => {
      if (e.matches) ensureInputBar();
    };
    if (coarse.addEventListener) {
      on(coarse, "change", onPointerChange);
    } else if (coarse.addListener) {
      coarse.addListener(onPointerChange);
      cleanups.push(() => coarse.removeListener(onPointerChange));
    }
  } catch (_) {
    /* matchMedia unsupported: lazy creation on tap still covers us */
  }

  // ── Reader toggle affordances ───────────────────────────────────────
  // View state (which view is showing, mount/unmount, per-window persistence)
  // lives in the owner (the SPA's TerminalIsland, issue #206 D3). The engine
  // only renders the toggle buttons and reflects their label; `viewToggle` is
  // opaque — the engine has no knowledge of a reader. Absent ⇒ no toggle.
  function refreshViewToggle() {
    const isReader = !!viewToggle?.isReader?.();
    const btn = $("viewToggleBtn");
    if (btn) {
      if (!viewToggle) {
        btn.hidden = true;
      } else {
        btn.hidden = false;
        btn.textContent = isReader ? "▣" : "📖";
        btn.title = isReader
          ? "Switch to terminal view"
          : "Switch to reader view";
      }
    }
    const readBtn = $("readModeBtn");
    if (readBtn) {
      if (!readToggle) {
        readBtn.hidden = true;
      } else {
        readBtn.hidden = false;
        const isRead = !!readToggle.isRead?.();
        readBtn.textContent = isRead ? "▣" : "💬";
        readBtn.title = isRead
          ? "Switch to terminal view"
          : "Switch to read mode";
      }
    }
    topBar?.sync?.();
  }

  // Ribbon view-toggle button (mobile input bar).
  const viewToggleBtn = $("viewToggleBtn");
  if (viewToggleBtn) {
    if (viewToggle) {
      on(viewToggleBtn, "mousedown", (e) => e.preventDefault());
      on(viewToggleBtn, "click", (e) => {
        e.preventDefault();
        viewToggle.toggle();
      });
    } else {
      viewToggleBtn.hidden = true;
    }
  }

  // Ribbon read-mode button (mobile input bar).
  const readModeBtn = $("readModeBtn");
  if (readModeBtn) {
    if (readToggle) {
      on(readModeBtn, "mousedown", (e) => e.preventDefault());
      on(readModeBtn, "click", (e) => {
        e.preventDefault();
        readToggle.toggle();
      });
    } else {
      readModeBtn.hidden = true;
    }
  }

  // ── Desktop top bar ─────────────────────────────────────────────────
  // On a non-touch browser xterm.js owns the keyboard, so attach / dictate /
  // reader-toggle have no shortcut. Mount a slim top bar with those three as
  // the desktop counterpart to the mobile input bar. Mirror the isMobile gate
  // so the two surfaces are mutually exclusive, and (re)evaluate cheaply when
  // the pointer modality flips to coarse (a 2-in-1 going tablet → drop it).
  let topBar = null;
  function ensureTopBar() {
    if (topBar || isMobile) return;
    topBar = createTopBar({
      send: (d) => core.send(d),
      engine: core,
      toggleReader: viewToggle ? () => viewToggle.toggle() : null,
      isReader: () => !!viewToggle?.isReader?.(),
      toggleRead: readToggle ? () => readToggle.toggle() : null,
      isRead: () => !!readToggle?.isRead?.(),
      node,
    });
  }
  if (!isMobile) ensureTopBar();
  try {
    const coarse = window.matchMedia("(pointer: coarse)");
    const onCoarse = (e) => {
      if (e.matches && topBar) {
        topBar.destroy();
        topBar = null;
      }
    };
    if (coarse.addEventListener) {
      on(coarse, "change", onCoarse);
    } else if (coarse.addListener) {
      coarse.addListener(onCoarse);
      cleanups.push(() => coarse.removeListener(onCoarse));
    }
  } catch (_) {
    /* matchMedia unsupported: static gate still covers us */
  }

  // ── Command menu control (exposed for the reader's gestures) ─────────
  // The reader runs in its own component; when its long-press / swipe-up
  // gesture wants the tmux menu, the owner routes it here through the handle
  // so there is one command-menu implementation, not a duplicate in the
  // reader.
  const openCommandMenu = showCmdList;

  function startDictation() {
    (topBar || ensureInputBar()).dictate.trigger();
  }

  on(
    window,
    "keydown",
    (e) => {
      if (!e.ctrlKey || !e.shiftKey || e.altKey || e.metaKey) return;
      if (e.code !== "Space") return;
      e.preventDefault();
      e.stopPropagation();
      startDictation();
    },
    true,
  );

  // Engine test surface. Renderer-agnostic probes the conformance suite drives
  // against BOTH adapters, plus the inject helpers the reader/view tests use.
  // The owner (SPA) assembles `window.__mobuxView` from this and the reader
  // handle; the engine no longer self-wires a global (issue #206 D3).
  const testApi = {
    // Test injections close the WS first so tmux can't race/clobber the
    // injected content (e.g. by re-asserting alt-screen mode). Mark the close
    // intentional so auto-reconnect doesn't reopen the WS.
    inject: (str) => {
      core.intentionalClose = true;
      try {
        core.ws?.close();
      } catch (_) {}
      return core.write("\x1b[?1049l" + str.replace(/\n/g, "\r\n"));
    },
    injectLines: (n, prefix = "inject") => {
      core.intentionalClose = true;
      try {
        core.ws?.close();
      } catch (_) {}
      let s = "\x1b[?1049l";
      for (let i = 0; i < n; i++) s += `${prefix} ${i}\r\n`;
      return core.write(s);
    },
    // Like injectLines but WITHOUT the \x1b[?1049l (alt-screen exit) prefix,
    // for tests that grow the same screen incrementally.
    injectLinesPlain: (n, prefix = "inject") => {
      try {
        core.ws?.close();
      } catch (_) {}
      let s = "";
      for (let i = 0; i < n; i++) s += `${prefix} ${i}\r\n`;
      return core.write(s);
    },
    bufferLength: () => core.viewport().length,
    isAlternate: () => core.isAlternateScreenActive(),
    paneAlternate: () => core.panes[core.activeIndex]?.alternateOn === true,
    wheelScrollsPane: () => core.wheelScrollsPane(),
    terminalRows: () => core.rows,
    cols: () => core.cols,
    rows: () => core.rows,
    viewportY: () => core.viewport().top,
    scrollToBottom: () => core.scrollToBottom(),
    wsReady: () => core.ws?.readyState === WebSocket.OPEN,
    // Simulate an *unexpected* server-side drop: close the socket WITHOUT
    // marking the close intentional, so the core's onclose backoff fires
    // exactly as it would for a real network/server blip.
    forceDrop: () => {
      core.intentionalClose = false;
      try {
        core.ws?.close();
      } catch (_) {}
    },
    oscDetected: () => !!core.oscDetected,
    switchWindow: (dir) => core.switchWindow(dir),

    // ── Renderer-interface conformance hooks ──────────────────────
    // Renderer-agnostic probes the conformance suite (test/conformance
    // .spec.cjs) drives against BOTH adapters through the engine. They go
    // through the engine's interface passthroughs — never a renderer global.
    writeData: (str) => core.write(str),
    awaitBufferChange: () =>
      new Promise((resolve) => {
        const sub = core.onBufferChanged(() => {
          sub.dispose();
          resolve();
        });
      }),
    // ── Selection / links / bell probes (R12–R14) ─────────────────
    nativeSelection: () => selection.state(),
    cellOrigin: () => core.cellOrigin(),
    getSelection: () => core.getSelection(),
    hasSelection: () => core.hasSelection(),
    clearSelection: () => core.clearSelection(),
    selectAll: () => core.selectAll(),
    awaitSelectionChange: () =>
      new Promise((resolve) => {
        const sub = core.onSelectionChange(() => {
          sub.dispose();
          resolve();
        });
      }),
    awaitLink: () =>
      new Promise((resolve) => {
        const sub = core.onLink((uri) => {
          sub.dispose();
          resolve(uri);
        });
      }),
    awaitBell: () =>
      new Promise((resolve) => {
        const sub = core.onBell(() => {
          sub.dispose();
          resolve();
        });
      }),
    measure: () => core.measure(),
    cellMetrics: () => core.cellSize(),
    scrollLines: (n) => core.scrollLines(n),
    getFontSize: () => core.getFontSize(),
    setFontSize: (px) => core.setFontSize(px),
    focus: () => core.focus(),
    setNativeInputEnabled: (enabled) => core.setNativeInputEnabled(enabled),
    lineText: (y) => core.rowText(y),
    documentSnapshot: () => core.document.snapshot(),
    oscMarkerCount: () => core.oscMarkers.size,
    fullRedrawCount: () => core.view.fullRedraws(),
    paintCount: () => core.view.paints(),
    setSyncHold: (ms) => core.view.setSyncHold(ms),
    resize: () => core.resize(),
    reloadHistory: () => core.reloadHistory(),
    suspended: () => suspended,
    panesPollActive: () => panesPoll !== null,
    historyRowCount: () => core.buffer.historyRowCount(),
    reconnect: () => core.reconnect(),
    reconnectPending: () => core._reconnectTimer !== null,
    onPtyData: (cb) => {
      core.addEventListener("data", cb);
      return () => core.removeEventListener("data", cb);
    },
  };

  refreshViewToggle();

  // ── Notification deep-link ─────────────────────────────────────────
  // A push notification's URL embeds ?w={window_index} for the tmux
  // window that fired the alert-bell hook. On boot we honor that, and
  // on a click into an already-open tab the SW posts `mobux-navigate`
  // so we can switch without a reload.
  function selectWindow(windowIndex) {
    if (windowIndex == null || windowIndex === "") return;
    fetch(
      u(
        `api/sessions/${encodeURIComponent(session)}/panes/${encodeURIComponent(windowIndex)}/select${nodeQuery()}`,
      ),
      { method: "POST" },
    )
      .then(() => {
        core.forgetPaneScreen(WINDOW_SETTLE_MS);
        core.clear();
        core.scrollToBottom();
        later(() => {
          core.refreshPanes();
          core.reloadHistory();
        }, WINDOW_SETTLE_MS);
      })
      .catch(() => {});
  }

  function windowFromUrl(href) {
    try {
      return new URL(href, location.origin).searchParams.get("w");
    } catch (_) {
      return null;
    }
  }

  if (navigator.serviceWorker) {
    on(navigator.serviceWorker, "message", (ev) => {
      if (ev.data?.type === "mobux-navigate") {
        selectWindow(windowFromUrl(ev.data.url));
      }
    });
  }

  // ── Boot ────────────────────────────────────────────────────────────
  // `booted` gates the page-level auto-reconnect listeners below: until
  // boot's own connect() has run there's nothing to reconnect, and firing
  // reconnect() while `core.ws` is still null would open a competing
  // socket that boot then immediately replaces.
  //
  // The `?w=` window, selected once the first socket is up — by boot, or by
  // the resume of a tab hidden while it booted.
  let pendingWindow = windowFromUrl(location.href);
  function selectPendingWindow() {
    if (pendingWindow == null) return;
    const w = pendingWindow;
    pendingWindow = null;
    // Brief wait so the WS attach completes before we ask tmux to switch
    // windows; refreshPanes after the switch then sees the new active window.
    later(() => selectWindow(w), 500);
  }

  let booted = false;
  let suspended = false;
  (async () => {
    await core.reloadHistory();
    if (disposed) return;
    booted = true;
    if (suspended) return;
    core.connect();
    selectPendingWindow();
  })();

  on(window, "resize", () => core.resize());
  later(() => core.resize(), 100);

  let panesPoll = null;
  const startPanesPoll = () => {
    if (panesPoll === null && !disposed) {
      panesPoll = setInterval(() => core.refreshPanes(), 5000);
    }
  };
  const stopPanesPoll = () => {
    clearInterval(panesPoll);
    panesPoll = null;
  };
  cleanups.push(stopPanesPoll);
  startPanesPoll();

  // ── Auto-reconnect ──────────────────────────────────────────────────
  // Renderer-agnostic. The tmux session persists server-side, so
  // re-establishing the WS resumes cleanly. `core.reconnect()` is
  // idempotent (no-ops if the socket is already OPEN), so wiring several
  // triggers is safe — whichever fires first reconnects, the rest no-op.
  //
  // The core's own `ws.onclose` handler does capped exponential backoff
  // for the "server bounced / network blip" case; these page-level
  // listeners are the "user came back to the app" fast paths that
  // reconnect immediately instead of waiting out the backoff window. The
  // existing touch-based reconnect (touch.js onTouchStart → onReconnect)
  // stays as a manual fallback.

  function autoReconnect() {
    if (!booted || disposed || suspended) return;
    core.reconnect();
  }

  // ── Page lifecycle ──────────────────────────────────────────────────
  // A hidden or frozen tab holds no socket and no polls. Coming back
  // reconnects in place, and the first message catches the history up as
  // after a network blip; the page never reloads.
  function suspend() {
    if (disposed || suspended) return;
    suspended = true;
    stopPanesPoll();
    core.suspend();
  }

  function resume() {
    if (disposed || document.visibilityState !== "visible") return;
    startPanesPoll();
    if (!suspended) {
      autoReconnect();
      return;
    }
    suspended = false;
    if (!booted) return;
    core.reconnect();
    selectPendingWindow();
  }

  on(document, "visibilitychange", () => {
    if (document.visibilityState === "visible") resume();
    else suspend();
  });
  on(document, "freeze", suspend);
  on(document, "resume", resume);
  // Network came back.
  on(window, "online", autoReconnect);
  // Android bfcache restore (app swapped back into the foreground).
  on(window, "pageshow", resume);
  // Navigating away, or into the bfcache: the socket's close is deliberate.
  on(window, "pagehide", suspend);

  // ── Soft keyboard (visualViewport) handler ──────────────────────────
  // Renderer-agnostic. On Android Chrome (the TWA target) the soft
  // keyboard does NOT shrink the layout viewport — `window.innerHeight`
  // and the `100vh`/`100dvh` units used by `.term-body` stay at full
  // screen — but `window.visualViewport.height` does shrink. Without
  // this handler the bottom rows of the terminal (typically the tmux
  // status line + active prompt) end up rendered behind the keyboard.
  //
  // We shrink the body to the visual viewport height so the flex
  // children (#terminal, #reader, #inputBar) reflow into the visible
  // area. Then we dispatch a `resize` so both backends recompute their
  // (cols, rows) from the new host clientHeight. input-bar.js still
  // owns its show/hide auto-restore on viewport grow-back — this handler
  // only handles the body height tracking, which must work whether the
  // input bar is mounted or not (the bug also reproduces when the
  // renderer's native textarea gets focus directly).
  if (window.visualViewport) {
    const vv = window.visualViewport;
    let lastH = vv.height;
    const trackKeyboard = () => {
      const shrunk = vv.height < window.innerHeight - 1;
      document.body.style.height = shrunk ? `${vv.height}px` : "";
      if (Math.abs(vv.height - lastH) > 0.5) {
        lastH = vv.height;
        // Synchronous resize so both backends recompute cols/rows from
        // the freshly-laid-out host height in the same task — no visible
        // jump on the next frame.
        window.dispatchEvent(new Event("resize"));
      }
    };
    on(vv, "resize", trackKeyboard);
    on(vv, "scroll", trackKeyboard);
  }

  // ── Tap-to-snap-to-bottom ───────────────────────────────────────────
  // Renderer-agnostic. When the user is parked mid-scrollback and TAPS
  // the terminal to type, the soft keyboard comes up but the viewport
  // stays parked in scrollback — so what they type lands somewhere they
  // can't see (issue #99). Snap to the live screen on a genuine tap so
  // keystrokes always land in view.
  //
  // We discriminate a TAP from a SWIPE using pointer events, NOT focus.
  // PR #100 hooked `focusin` and snapped on every touch — but focusin
  // fires on tap-to-scroll too, so swiping up to read scrollback
  // immediately snapped back to bottom and broke incremental scrolling.
  // That PR was reverted in #102. Here we only snap when the pointer
  // barely moved (< TAP_MOVE_PX) and was down only briefly
  // (< TAP_MAX_MS): a real tap, not a swipe or a long-press-drag.
  //
  // Both backends mount under `#terminal` (xterm: `.xterm-helper-textarea`,
  // sterk: `.ace_text-input`), so listening on the host element keeps
  // this renderer-agnostic. This coexists with the visualViewport
  // handler above (PR #98) — that one tracks keyboard height, this one
  // tracks the viewport scroll position. Both stay.
  {
    const TAP_MOVE_PX = 10; // max pointer travel for a tap (vs. swipe)
    const TAP_MAX_MS = 250; // max press duration for a tap (vs. drag)
    let downX = 0;
    let downY = 0;
    let downT = 0;
    let tracking = false;

    on(termEl, "pointerdown", (e) => {
      downX = e.clientX;
      downY = e.clientY;
      downT = e.timeStamp;
      tracking = true;
    });

    on(termEl, "pointerup", (e) => {
      if (!tracking) return;
      tracking = false;
      const moved = Math.hypot(e.clientX - downX, e.clientY - downY);
      const elapsed = e.timeStamp - downT;
      if (moved < TAP_MOVE_PX && elapsed < TAP_MAX_MS) {
        core.scrollToBottom();
      }
    });

    // A canceled pointer (e.g. the gesture recogniser claims it for a
    // scroll/pinch) is never a tap — drop tracking so the next pointerup
    // can't be misread.
    on(termEl, "pointercancel", () => {
      tracking = false;
    });
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    // No backoff reconnect out of the teardown's own ws.close().
    core.intentionalClose = true;
    gestures.destroy();
    if (topBar) {
      topBar.destroy();
      topBar = null;
    }
    if (inputBar) {
      inputBar.destroy();
      inputBar = null;
    }
    for (const fn of cleanups.splice(0)) {
      try {
        fn();
      } catch (_) {}
    }
    core.dispose();
    // The keyboard tracker may have pinned an inline body height.
    document.body.style.height = "";
  }

  return {
    core,
    document: core.document,
    dispose,
    openCommandMenu,
    closeCommandMenu: hideCmdList,
    startDictation,
    submit: (text) => submitLine((d) => core.send(d), text),
    refreshViewToggle,
    // Reveal the on-screen input bar (the reader's double-tap-to-type path
    // routes here so the keyboard has somewhere to land).
    showInputBar: () => ensureInputBar().show(),
    // Two-finger pull-to-reload handlers, shared with the reader's recognizer
    // so the thresholds, strings, and pane-indicator restore live once.
    twoPullMove,
    twoPullEnd,
    test: testApi,
  };
}
