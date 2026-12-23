// osc133-attribution.js against the parser of the engine's own buffer.
//
// Run with: make test-node

import { test } from "node:test";
import assert from "node:assert/strict";
import { buildSync } from "esbuild";
import { fileURLToPath } from "node:url";
import headless from "@xterm/headless";

const entry = fileURLToPath(
  new URL("../web/static/osc133-attribution.js", import.meta.url),
);
const { outputFiles } = buildSync({
  entryPoints: [entry],
  bundle: true,
  format: "esm",
  write: false,
});
const { splitPartialEscape } = await import(
  `data:text/javascript;base64,${Buffer.from(outputFiles[0].text).toString("base64")}`
);

async function drawn(text) {
  const term = new headless.Terminal({ allowProposedApi: true });
  await new Promise((resolve) => term.write(text, resolve));
  const { active } = term.buffer;
  return Array.from({ length: term.rows }, (_, y) =>
    active.getLine(y).translateToString(true),
  ).join("");
}

// CAN, SUB and the C1 controls cancel an OSC; what follows is output.
test("text the buffer draws after an unfinished OSC is not held back", async () => {
  const held = [];
  let cancelled = 0;
  for (let code = 0; code < 0xa0; code++) {
    const text = `\x1b]0;title${String.fromCharCode(code)}shown`;
    if (!(await drawn(text))) continue;
    cancelled++;
    if (splitPartialEscape(text).partial) held.push(code.toString(16));
  }
  assert.ok(cancelled > 0);
  assert.deepEqual(held, []);
});
