// Reader command grouping (issue #219): OSC 133 C (command start) and D
// (command end + exit code) markers group each command with its output into
// one reader block, with a muted pass/fail chip for the exit status. Without
// C/D markers the reader falls back to today's heuristic blocks unchanged.
//
// The synthetic tests drive reader.js's real render pipeline (createReader +
// term-tokenizer's tokenize) with a document snapshot instead of a live
// tmux/PTY session — same approach as reader-font.spec.cjs (issue #218) — so
// they stay decoupled from the terminal engine and OSC 133 attribution. The
// real-shell tests at the end cover the join those snapshots take as given:
// the engine producing `D;<code>|A` from a live tmux byte stream (issue #228).

const fs = require("fs");
const path = require("path");
const { test, expect } = require("./fixtures.cjs");
const {
  createTmuxRunner,
  SMOKE_TMUX_SOCKET,
  waitForClientAttached,
} = require("./lib/tmux.cjs");
const { resolveFishCommand } = require("./lib/fish.cjs");

const tmux = createTmuxRunner(SMOKE_TMUX_SOCKET);
const SANDBOX_HOME = process.env.MOBUX_TEST_HOME || "/tmp/mobux-smoke/home";
const SHELL_ENV = `-e HISTFILE=/dev/null -e HOME=${SANDBOX_HOME}`;
const PROMPT = "mobuxtest: ";

const BASE = process.env.MOBUX_URL || "https://localhost:5151";
const APP = `${BASE}/app`;
const USER = process.env.MOBUX_USER || "";
const PASS = process.env.MOBUX_PASS || "";
const AUTH =
  USER && PASS
    ? "Basic " + Buffer.from(`${USER}:${PASS}`).toString("base64")
    : null;

test.use({
  ...(AUTH ? { extraHTTPHeaders: { Authorization: AUTH } } : {}),
});

// One realistic OSC 133 session: a command with two lines of output that
// exits 0, immediately followed by a command with NO output that exits 1
// (its C and D land on the very same row — the zero-output degenerate case),
// immediately followed by the still-open trailing prompt awaiting input.
function oscSnapshotLines() {
  const line = (text, osc) => ({
    runs: [{ text, attrs: {} }],
    text,
    osc: osc || null,
  });

  return [
    line("user@host:~$ ls -la", "A"),
    line("file1.txt", "C"),
    line("file2.txt"),
    line("user@host:~$ false", "D;0|A"),
    line("user@host:~$ ", "C|D;1|A"),
  ];
}

// A session with no OSC 133 markers anywhere, as if the shell integration
// were never installed: two idle prompts (the sigil-ending lines today's
// heuristic classifier recognizes — see term-tokenizer.js's isPrompt)
// bracketing a run of plain output.
function heuristicSnapshotLines() {
  const line = (text) => ({ runs: [{ text, attrs: {} }], text, osc: null });
  return [
    line("~/project$"),
    line("file1.txt"),
    line("file2.txt"),
    line("~/project$"),
  ];
}

async function renderSnapshot(page, snapshotLines) {
  return page.evaluate(async (lines) => {
    const { createReader } = await import("/static/reader.js");

    const host = document.createElement("div");
    host.id = "readerGroupingTest";
    document.body.appendChild(host);

    const doc = {
      snapshot: () => ({ lines, status: null }),
      subscribe: () => ({ dispose: () => {} }),
      onOscDetected: () => ({ dispose: () => {} }),
      onPanes: () => ({ dispose: () => {} }),
      alternateOn: false,
      oscDetected: lines.some((l) => l.osc),
    };

    const reader = createReader({ host, document: doc });
    reader.mount();
    reader.forceRender();

    const commandBlocks = Array.from(host.querySelectorAll(".rb-command"));
    const out = {
      commandCount: commandBlocks.length,
      promptCount: host.querySelectorAll(".rb-prompt").length,
      textCount: host.querySelectorAll(".rb-text").length,
      commands: commandBlocks.map((el) => ({
        commandLine: el.querySelector(".rb-command-line")?.textContent || "",
        outputLines: Array.from(
          el.querySelectorAll(".rb-command-output .rb-line"),
        ).map((l) => l.textContent),
        hasOutputEl: !!el.querySelector(".rb-command-output"),
        statusText: el.querySelector(".rb-command-status")?.textContent,
        statusOk: !!el.querySelector(".rb-status-ok"),
        statusFail: !!el.querySelector(".rb-status-fail"),
        // Computed visibility, not a raw hidden attribute — the chip must
        // actually render on-screen, not just exist in the DOM.
        statusVisible: (() => {
          const chip = el.querySelector(".rb-command-status");
          if (!chip) return false;
          const style = getComputedStyle(chip);
          return style.display !== "none" && style.visibility !== "hidden";
        })(),
      })),
    };

    reader.dispose();
    host.remove();
    return out;
  }, snapshotLines);
}

test("reader: OSC 133 C/D group each command with its output into one block", async ({
  page,
}) => {
  await page.goto(`${APP}#/`, { waitUntil: "networkidle" });

  const result = await renderSnapshot(page, oscSnapshotLines());

  // Two commands ran; neither leaks out as a bare .rb-prompt (only the
  // still-open trailing prompt does) and no output escapes into .rb-text.
  expect(result.commandCount).toBe(2);
  expect(result.promptCount).toBe(1);
  expect(result.textCount).toBe(0);

  const [ls, falseCmd] = result.commands;

  expect(ls.commandLine).toContain("ls -la");
  expect(ls.outputLines).toEqual(["file1.txt", "file2.txt"]);
  expect(ls.hasOutputEl).toBe(true);

  expect(falseCmd.commandLine).toContain("false");
  // Zero-output command: no output element at all, just the command line
  // and its exit status.
  expect(falseCmd.hasOutputEl).toBe(false);
  expect(falseCmd.outputLines).toEqual([]);
});

test("reader: exit status renders as a muted pass/fail chip", async ({
  page,
}) => {
  await page.goto(`${APP}#/`, { waitUntil: "networkidle" });

  const result = await renderSnapshot(page, oscSnapshotLines());
  const [ls, falseCmd] = result.commands;

  expect(ls.statusOk).toBe(true);
  expect(ls.statusFail).toBe(false);
  expect(ls.statusVisible).toBe(true);
  expect(ls.statusText.trim()).toBe("✓");

  expect(falseCmd.statusFail).toBe(true);
  expect(falseCmd.statusOk).toBe(false);
  expect(falseCmd.statusVisible).toBe(true);
  expect(falseCmd.statusText.trim()).toBe("✗ 1");
});

test("reader: falls back to heuristic blocks when OSC 133 is not installed", async ({
  page,
}) => {
  await page.goto(`${APP}#/`, { waitUntil: "networkidle" });

  const result = await renderSnapshot(page, heuristicSnapshotLines());

  // No C/D markers at all — nothing groups, and the un-instrumented session
  // renders exactly like today: a heuristic prompt block per prompt-looking
  // line, plain text otherwise.
  expect(result.commandCount).toBe(0);
  expect(result.promptCount).toBe(2);
  expect(result.textCount).toBe(1);
});

// Runs `body` against the reader over a real shell with the snippet
// installed, in a real tmux session. `body` gets `run(command)`, which types
// a command into the pane, and `commands()`, the reader's command blocks.
async function withShellSession(
  page,
  { shell, rcPath, seedRc, shellCommand },
  body,
) {
  const session = `grouping-${shell}-${process.pid}-${Date.now()}`;
  const integration = async (action) => {
    const res = await page.request.post(
      `${BASE}/api/shell-integration/${action}`,
      { data: { shell } },
    );
    expect(res.ok()).toBeTruthy();
  };

  await integration("uninstall");
  fs.mkdirSync(path.dirname(rcPath), { recursive: true });
  fs.writeFileSync(rcPath, seedRc);
  await integration("install");
  tmux(`new-session -d -s ${session} ${SHELL_ENV} ${shellCommand}`);
  const promptDrawn = (n) =>
    expect
      .poll(
        () =>
          tmux(`capture-pane -p -t ${session}`).toString().split(PROMPT.trim())
            .length - 1,
      )
      .toBe(n);
  try {
    await promptDrawn(1);
    await page.goto(`${APP}#/s/${session}`, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => window.__mobuxView?.test);
    await waitForClientAttached(tmux, session);
    await page.evaluate(() => window.__mobuxView.swap("reader"));

    const run = (command) => tmux(`send-keys -t ${session} '${command}' Enter`);
    const commands = () =>
      page.evaluate(() => {
        window.__mobuxView.test.readerForceRender();
        return Array.from(
          document.querySelectorAll("#reader .rb-command"),
          (el) => ({
            // Without the speak button's glyph.
            command: el
              .querySelector(".rb-command-line")
              .textContent.replace("▶", "")
              .trim(),
            output: Array.from(
              el.querySelectorAll(".rb-command-output .rb-line"),
              (l) => l.textContent.trim(),
            ),
            status: el.querySelector(".rb-command-status")?.textContent.trim(),
          }),
        );
      });

    // The first prompt drew before the browser attached, so its marker is
    // lost; this gets the shell to one that has it.
    run("true");
    await promptDrawn(2);
    await body({ run, commands });
  } finally {
    tmux(`kill-session -t ${session}`);
    await integration("uninstall");
  }
}

test("reader: real tmux+fish renders one block per command with its output and exit status", async ({
  page,
}) => {
  await withShellSession(
    page,
    {
      shell: "fish",
      rcPath: `${SANDBOX_HOME}/.config/fish/config.fish`,
      seedRc: `function fish_prompt; echo -n "${PROMPT}"; end\nfunction fish_greeting; end\n`,
      shellCommand: resolveFishCommand(),
    },
    async ({ run, commands }) => {
      const expected = [];
      for (const [command, output, status] of [
        ["echo hello", ["hello"], "✓"],
        ["false", [], "✗ 1"],
        ["seq 3", ["1", "2", "3"], "✓"],
      ]) {
        run(command);
        expected.push({ command: PROMPT + command, output, status });
        await expect.poll(commands, { timeout: 8000 }).toEqual(expected);
      }
    },
  );
});

// tmux forwards bash's markers ahead of text it read along with them, which
// leaves many a command ungrouped or grouped with the next, so the command
// runs until one shows its chip. A broken join never shows one.
test("reader: real tmux+bash shows a failed command's exit status", async ({
  page,
}) => {
  await withShellSession(
    page,
    {
      shell: "bash",
      rcPath: `${SANDBOX_HOME}/.bashrc`,
      seedRc: `PS1='${PROMPT}'\n`,
      shellCommand: "bash",
    },
    async ({ run, commands }) => {
      await expect(async () => {
        run("false");
        await expect.poll(commands, { timeout: 300 }).toContainEqual(
          expect.objectContaining({
            command: `${PROMPT}false`,
            status: "✗ 1",
          }),
        );
      }).toPass({ timeout: 20000, intervals: [100] });
    },
  );
});
