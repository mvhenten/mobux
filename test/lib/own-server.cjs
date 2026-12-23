// The specs install into, rewrite and kill things on the server they talk to, so
// it first has to prove that this run started it. test/run.sh lets each server
// in only under the run's own random name; no other server accepts that name
// and also refuses a wrong password. Nothing here changes the server.
//
// Playwright calls this before the first test (globalSetup), mcp.test.mjs before
// its own, and run.sh and the fleet hub while they wait for their server.

async function assertOwnServer({ url, user, pass, mcpUrl }) {
  const get = (path, password) =>
    fetch(url + path, {
      redirect: "manual",
      headers: {
        Authorization:
          "Basic " + Buffer.from(`${user}:${password}`).toString("base64"),
      },
    });
  const refuse = (why) => {
    throw new Error(
      `${url} is not this test run's own server (${why}). Nothing was changed on it. ` +
        "Start the tests with make, for example: make test-smoke",
    );
  };

  if (!/^mobux-(test|smoke)-/.test(user || "")) refuse("no test run is active");
  let own, wrong;
  try {
    own = await get("/api/settings/mcp", pass);
    wrong = await get("/api/settings/mcp", `not-${pass}`);
  } catch (error) {
    refuse(error.cause?.message || error.message);
  }
  if (own.status !== 200) refuse(`it answers ${own.status} to this run's user`);
  if (wrong.status !== 401) refuse("it lets anyone in");

  // The MCP port has no login; the server that has one says whether it is its.
  const { listening_port } = await own.json();
  if (mcpUrl && listening_port !== Number(new URL(mcpUrl).port)) {
    refuse(`${mcpUrl} belongs to another process`);
  }
}

async function assertRunsServer() {
  const env = process.env;
  // The address playwright.config.cjs fills in when no server is wanted.
  if (env.MOBUX_URL.endsWith(".invalid")) return;
  await assertOwnServer({
    url: env.MOBUX_URL,
    user: env.MOBUX_USER,
    pass: env.MOBUX_PASS,
    mcpUrl: env.MOBUX_MCP_URL,
  });
}

module.exports = assertRunsServer;
module.exports.assertOwnServer = assertOwnServer;

if (require.main === module) {
  assertRunsServer().catch((error) => {
    console.error(error.message);
    process.exit(1);
  });
}
