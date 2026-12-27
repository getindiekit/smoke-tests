import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import net from "node:net";
import process from "node:process";
import { test } from "node:test";

const WORKSPACE = "/home/rmdes/indiekit";

/** A port the OS says is free right now. */
const freePort = () =>
  new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });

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
          // What example-config reads from its environment. The Mastodon URL
          // is never contacted: nothing here asks to syndicate.
          GITHUB_USER: "smoke",
          GITHUB_REPO: "smoke",
          GITHUB_BRANCH: "main",
          MASTODON_URL: "http://127.0.0.1:9",
          MASTODON_USER: "smoke",
        },
        encoding: "utf8",
        timeout: 90_000,
      },
    ),
  );

const postTypes = `
  const config = await kit.query("config");
  return { types: (config["post-types"] || []).map((t) => t.type) };`;

test("a file-system target starts and advertises its post types", async () => {
  const { types } = inChild(
    `${WORKSPACE}/indiekit-eleventy-starter`,
    await freePort(),
    await freePort(),
    postTypes,
  );
  assert.ok(types.includes("note"), `post types were: ${types.join(", ")}`);
  assert.ok(types.length >= 6, `expected at least 6 types, got ${types.length}`);
});

test("a GitHub target starts against the stub and advertises its post types", async () => {
  const { types } = inChild(
    `${WORKSPACE}/example-config`,
    await freePort(),
    await freePort(),
    postTypes,
  );
  assert.ok(types.includes("note"), `post types were: ${types.join(", ")}`);
});

test("a publish through the server lands in the store observer", async () => {
  const { paths, location } = inChild(
    `${WORKSPACE}/example-config`,
    await freePort(),
    await freePort(),
    `const response = await kit.micropub({ h: "entry", content: "smoke landed" });
     await new Promise((r) => setTimeout(r, 2000));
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
