import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import process from "node:process";
import { test } from "node:test";

import { CREDENTIALS, childEnv, waitForReady } from "../../lib/indiekit.mjs";

const WORKSPACE = "/home/rmdes/indiekit";

const handedOut = new Set();

/** A port the OS says is free right now, never one already handed out. */
const freePort = async () => {
  for (;;) {
    const port = await new Promise((resolve, reject) => {
      const probe = net.createServer();
      probe.once("error", reject);
      probe.listen(0, "127.0.0.1", () => {
        const { port } = probe.address();
        probe.close(() => resolve(port));
      });
    });
    if (!handedOut.has(port)) {
      handedOut.add(port);
      return port;
    }
  }
};

/**
 * Run `body` in a child process with a started Indiekit as `kit`, print its
 * JSON result, and always stop the server. The child turns SIGTERM (what the
 * timeout sends) into a normal exit so `startIndiekit`'s exit hook still kills
 * the server it spawned; a failing body therefore ends the run, never hangs it.
 */
const inChild = (dir, port, stubPort, body) =>
  JSON.parse(
    execFileSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `process.on("SIGTERM", () => process.exit(1));
         const { startIndiekit } = await import("${process.cwd()}/lib/indiekit.mjs");
         let kit;
         try {
           kit = await startIndiekit({
             port: ${port},
             stubPort: ${stubPort},
             me: "http://localhost:8080",
             secret: "unit-test-secret",
           });
           console.log(JSON.stringify(await (async () => { ${body} })()));
         } finally {
           await kit?.stop();
         }`,
      ],
      {
        env: {
          ...process.env,
          TARGET_DIR: dir,
          PUBLICATION_URL: "http://localhost:8080",
          SECRET: "unit-test-secret",
          // Fixed, so assertions on them hold whatever the ambient values are.
          MASTODON_URL: "https://mastodon.invalid",
          MASTODON_USER: "smoke-test-user",
        },
        encoding: "utf8",
        timeout: 90_000,
      },
    ),
  );

const postTypes = `
  const config = await kit.query("config");
  const syndicate = await kit.query("syndicate-to");
  return {
    types: (config["post-types"] || []).map((t) => t.type),
    targets: (syndicate["syndicate-to"] || []).map((t) => t.uid),
  };`;

test("a file-system target starts and advertises its post types", async () => {
  const { types } = inChild(
    `${WORKSPACE}/indiekit-eleventy-starter`,
    await freePort(),
    await freePort(),
    postTypes,
  );
  assert.ok(types.includes("note"), `post types were: ${types.join(", ")}`);
  assert.ok(
    types.length >= 6,
    `expected at least 6 types, got ${types.length}`,
  );
});

test("a GitHub target starts against the stub and advertises its post types", async () => {
  const { types, targets } = inChild(
    `${WORKSPACE}/example-config`,
    await freePort(),
    await freePort(),
    postTypes,
  );
  assert.ok(types.includes("note"), `post types were: ${types.join(", ")}`);
  assert.deepEqual(targets, ["https://mastodon.invalid/@smoke-test-user"]);
});

test("a publish through the server lands in the store observer", async () => {
  const { paths, location } = inChild(
    `${WORKSPACE}/example-config`,
    await freePort(),
    await freePort(),
    `const response = await kit.micropub({ h: "entry", content: "smoke landed" });
     return {
       status: response.status,
       location: response.headers.get("location"),
       paths: kit.landed().map((f) => f.path),
     };`,
  );
  assert.ok(location, "no Location header");
  assert.ok(paths.length > 0, "nothing landed in the store observer");
});

test("it refuses to start when its port is taken", async () => {
  const taken = net.createServer();
  await new Promise((resolve) => taken.listen(0, "127.0.0.1", resolve));
  try {
    const { port } = taken.address();
    assert.throws(
      () =>
        inChild(
          `${WORKSPACE}/indiekit-eleventy-starter`,
          port,
          port + 1,
          "return {};",
        ),
      (error) => /Port \d+ is in use/.test(error.stderr),
    );
  } finally {
    taken.close();
  }
});

test("it refuses to start when Indiekit and the stub share a port", () => {
  assert.throws(
    () => inChild(`${WORKSPACE}/example-config`, 3399, 3399, "return {};"),
    (error) => /both given port 3399/.test(error.stderr),
  );
});

test("no ambient syndicator credential reaches the child, a URL does", () => {
  const ambient = Object.fromEntries(
    CREDENTIALS.map((name) => [name, "real-looking-value"]),
  );
  const env = childEnv(
    { ...ambient, MASTODON_URL: "https://real.example" },
    { secret: "s" },
  );
  for (const name of CREDENTIALS) assert.equal(env[name], "", name);
  assert.equal(env.MASTODON_URL, "https://real.example");
});

test("defaults fill what is absent or empty", () => {
  const env = childEnv({ MASTODON_URL: "" }, { secret: "s" });
  assert.equal(env.MASTODON_URL, "https://mastodon.invalid");
  assert.equal(env.GITHUB_BRANCH, "main");
});

/** Run `fn` against a local server on a free port, always closing it. */
const withServer = async (handler, fn) => {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    return await fn(`http://127.0.0.1:${server.address().port}`);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
};

const alive = () => true;

test("something that answers but is not Indiekit is not ready", async () => {
  await withServer(
    (_request, response) => response.writeHead(404).end(),
    (url) =>
      assert.rejects(
        waitForReady(url, { isAlive: alive, timeoutMs: 600 }),
        /never answered/,
      ),
  );
});

test("a server serving the manifest is ready", async () => {
  await withServer(
    (request, response) =>
      response.writeHead(request.url === "/app.webmanifest" ? 200 : 404).end(),
    (url) => waitForReady(url, { isAlive: alive, timeoutMs: 5000 }),
  );
});

test("a dead server fails at once rather than at the timeout", async () => {
  const started = Date.now();
  await assert.rejects(
    waitForReady("http://127.0.0.1:9", {
      isAlive: () => "Indiekit exited (1)",
      timeoutMs: 30_000,
    }),
    /Indiekit exited \(1\)/,
  );
  assert.ok(Date.now() - started < 2000);
});

test("every credential an installed syndicator or store declares is blanked", () => {
  const scope = `${WORKSPACE}/example-config/node_modules/@indiekit`;
  const declared = readdirSync(scope)
    .filter(
      (name) => name.startsWith("syndicator-") || name.startsWith("store-"),
    )
    .flatMap((name) => {
      const source = readFileSync(`${scope}/${name}/index.js`, "utf8");
      const body = source.match(
        /get environment\(\)\s*{\s*return\s*\[([^\]]*)\]/,
      );
      return body ? [...body[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]) : [];
    });
  assert.ok(declared.length > 0, "found no declared credentials to compare");
  for (const name of declared) assert.ok(CREDENTIALS.includes(name), name);
});

// An independent statement of what must be blanked, so a name going missing
// from CREDENTIALS fails here instead of shrinking the tests that iterate it.
// The four come from the `get environment()` declarations of syndicator-mastodon,
// syndicator-bluesky and syndicator-internet-archive in getindiekit/indiekit.
// Only the Mastodon one is pinned by the derived test above, because it is the
// only syndicator installed under any of the four targets. Containment, not
// equality: adding a credential must not fail this.
test("the known syndicator credentials are all on the blanked list", () => {
  for (const name of [
    "MASTODON_ACCESS_TOKEN",
    "BLUESKY_PASSWORD",
    "INTERNET_ARCHIVE_ACCESS_KEY",
    "INTERNET_ARCHIVE_SECRET_KEY",
    "GITHUB_TOKEN",
  ]) {
    assert.ok(CREDENTIALS.includes(name), `${name} is not blanked`);
  }
});
