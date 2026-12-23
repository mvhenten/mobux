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
// GitHub's runners set XDG_CONFIG_HOME, and so may a developer's own shell;
// fish would follow it out of the sandbox.
const SHELL_ENV =
  `-e HISTFILE=/dev/null -e HOME=${SANDBOX_HOME} ` +
  `-e XDG_CONFIG_HOME=${SANDBOX_HOME}/.config ` +
  `-e XDG_DATA_HOME=${SANDBOX_HOME}/.local/share`;
const PROMPT = "mobuxtest: ";
// Has a block of its own only when a resize made the shell redraw the first
// prompt, so the tests leave it out.
const WARM_UP = "true";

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
// a command into the pane, and `state()`: the reader's command blocks, and
// the D and A markers the engine put on the open prompt's row. `rcAfter` goes
// into the rc file below the snippet.
async function withShellSession(
  page,
  { shell, rcPath, seedRc, rcAfter = "", shellCommand },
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
  fs.appendFileSync(rcPath, rcAfter);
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
    const state = () =>
      page.evaluate((warmUp) => {
        const { test } = window.__mobuxView;
        test.readerForceRender();
        const commands = Array.from(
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
        const prompt = test
          .documentSnapshot()
          .lines.findLast((l) => l.text.trim());
        const join = (prompt.osc || "")
          .split("|")
          .filter((m) => /^[AD]/.test(m))
          .join("|");
        return {
          commands: commands.filter((c) => c.command !== warmUp),
          join,
        };
      }, PROMPT + WARM_UP);

    // The first prompt drew before the browser attached, so its marker is
    // lost; this gets the shell to one that has it.
    run(WARM_UP);
    await promptDrawn(2);
    await expect.poll(async () => (await state()).join).toBe("D;0|A");
    await body({ run, state });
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
      // The user's own hook prints ahead of one of the commands.
      seedRc: `function fish_prompt; echo -n "${PROMPT}"; end
function fish_greeting; end
function announce --on-event fish_preexec
    test "$argv" = "echo hello"; and echo starting
end
`,
      shellCommand: resolveFishCommand(),
    },
    async ({ run, state }) => {
      const commands = [];
      for (const [command, output, code] of [
        ["echo hello", ["starting", "hello"], 0],
        ["false", [], 1],
        ["seq 3", ["1", "2", "3"], 0],
      ]) {
        run(command);
        const status = code === 0 ? "✓" : `✗ ${code}`;
        commands.push({ command: PROMPT + command, output, status });
        await expect
          .poll(state, { timeout: 8000 })
          .toEqual({ commands, join: `D;${code}|A` });
      }
    },
  );
});

// tmux forwards bash's markers ahead of text it read along with them, which
// leaves many a command ungrouped. `\e[X` in front of the snippet's markers
// makes tmux draw that text first, so this run has no race to lose.
test("reader: real tmux+bash shows a failed command's exit status", async ({
  page,
}) => {
  await withShellSession(
    page,
    {
      shell: "bash",
      rcPath: `${SANDBOX_HOME}/.bashrc`,
      seedRc: `PS1='${PROMPT}'\n`,
      rcAfter: `PS0='\\e[X'"$PS0"\nPS1='\\[\\e[X\\]'"$PS1"\n`,
      shellCommand: "bash",
    },
    async ({ run, state }) => {
      run("false");
      await expect.poll(state, { timeout: 8000 }).toEqual({
        commands: [{ command: `${PROMPT}false`, output: [], status: "✗ 1" }],
        join: "D;1|A",
      });
    },
  );
});

// tmux's bytes for a prompt, cut in two at every place a network message
// could end: the markers, the charset reset, then the cursor going home and
// back to the prompt's row.
test("engine: a prompt's D and A stay on its row wherever its message is split", async ({
  page,
}) => {
  const session = `grouping-split-${process.pid}-${Date.now()}`;
  tmux(`new-session -d -s ${session} ${SHELL_ENV} "bash --norc --noprofile"`);
  try {
    await page.goto(`${APP}#/s/${session}`, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => window.__mobuxView?.test?.wsReady());
    const wrong = await page.evaluate(async () => {
      const { test } = window.__mobuxView;
      const bytes = "\x1b]133;D;1\x07\x1b]133;A\x1b\\\x1b(B\x1b[m\x1b[1;1H";
      await test.inject("\x1b[2J");
      const cuts = Array.from({ length: bytes.length - 1 }, (_, i) => i + 1);
      for (const cut of cuts) {
        const row = `\x1b[${cut + 1};1H`;
        await test.writeData(row + bytes.slice(0, cut));
        await test.writeData(bytes.slice(cut));
        await test.writeData(`${row}prompt ${cut}:`);
      }
      const { lines } = test.documentSnapshot();
      const osc = (cut) => lines.find((l) => l.text === `prompt ${cut}:`)?.osc;
      return cuts.filter((cut) => osc(cut) !== "D;1|A");
    });
    expect(wrong).toEqual([]);
  } finally {
    tmux(`kill-session -t ${session}`);
  }
});
