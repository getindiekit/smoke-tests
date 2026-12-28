import { spawn } from "node:child_process";
import net from "node:net";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import jwt from "jsonwebtoken";

import { captureFileSystemStore } from "./store/file-system.mjs";
import { captureGithubStore, startGithubStub } from "./store/github.mjs";
import {
  TARGET,
  storeDirectories,
  storeDirectory,
  storeKind,
} from "./target.mjs";

const GITHUB_OVERRIDE = fileURLToPath(
  new URL("../overrides/github.config.mjs", import.meta.url),
);

/**
 * Refuse to run if a port is taken. Otherwise the server this suite starts
 * would fail to bind, the readiness poll would succeed against whatever is
 * already listening, and the publish would land in a server it does not own.
 * Probes without a host, as Indiekit binds, so a listener on IPv6 loopback
 * counts too.
 * @param {number} port - Port to test
 * @returns {Promise<boolean>} Port is free
 */
export const portIsFree = (port) =>
  new Promise((resolve) => {
    const probe = net.createServer();
    probe.once("error", () => resolve(false));
    probe.once("listening", () => probe.close(() => resolve(true)));
    probe.listen(port);
  });

/** Placeholders for what example-config reads, so `q=config` does not 500 on
 * `new URL(undefined)`. `.invalid` is reserved (RFC 2606) and can never resolve. */
const ENV_DEFAULTS = {
  MASTODON_URL: "https://mastodon.invalid",
  MASTODON_USER: "smoke-test-user",
  GITHUB_USER: "smoke-test-user",
  GITHUB_REPO: "smoke-test-repo",
  GITHUB_BRANCH: "main",
  // store-github (beta.32 on) throws unless it has a token. Nothing real is
  // needed: `baseUrl` is redirected at the in-memory stub, so the value never
  // reaches api.github.com.
  GITHUB_TOKEN: "smoke-test-stub-token",
};

/**
 * Syndicator credentials, blanked in the child whatever the ambient
 * environment holds. Mirrors the `get environment()` declarations of the
 * upstream syndicator plug-ins; when a target gains another syndicator, read
 * its `environment` getter and add the names here.
 *
 * `store-github` also declares one, `GITHUB_TOKEN`, and is deliberately not
 * here: a syndicator token reaches a real account, but the store's `baseUrl`
 * is redirected at the stub, so even a real token cannot reach api.github.com,
 * and the store refuses to run without a non-empty one (see ENV_DEFAULTS).
 */
export const CREDENTIALS = [
  "MASTODON_ACCESS_TOKEN",
  "BLUESKY_PASSWORD",
  "INTERNET_ARCHIVE_ACCESS_KEY",
  "INTERNET_ARCHIVE_SECRET_KEY",
];

/**
 * The environment the server under test runs in.
 * @param {object} ambient - The environment the suite itself runs in
 * @param {object} options - Options
 * @param {string} options.secret - The SECRET the server verifies
 * @param {string} [options.githubApiUrl] - The stub's URL, for a GitHub target
 * @returns {object} Environment for the child process
 */
export const childEnv = (ambient, { secret, githubApiUrl }) => ({
  ...ambient,
  // DEFAULTS: what the environment already names wins, because a real run may
  // need a specific value. An empty string counts as absent.
  ...Object.fromEntries(
    Object.entries(ENV_DEFAULTS).map(([name, value]) => [
      name,
      ambient[name] || value,
    ]),
  ),
  TARGET_DIR: TARGET,
  GITHUB_API_URL: githubApiUrl,
  PASSWORD_SECRET: "smoke-test-never-compared",
  SECRET: secret,
  // NOT defaults, deliberately the opposite of the block above: blanked
  // unconditionally, so an ambient real credential can never reach the child
  // and a syndication cannot succeed whatever shell the suite runs from. Do
  // not "tidy" this into the defaults; test/unit/indiekit.mjs pins the
  // asymmetry.
  ...Object.fromEntries(CREDENTIALS.map((name) => [name, ""])),
});

/**
 * Wait until Indiekit itself is answering, not merely until something is.
 * The GitHub stub, or anything else already on the port, answers too; Indiekit
 * alone serves its web app manifest, so require a 200 for that.
 * @param {string} baseUrl - Where Indiekit should be listening
 * @param {object} options - Options
 * @param {Function} options.isAlive - `true` while the server runs, otherwise
 *   the reason it does not (a string, used as the error message)
 * @param {Function} [options.output] - Server output, appended to errors
 * @param {number} [options.timeoutMs] - Give up after this long
 * @returns {Promise<void>} Resolves once Indiekit answers
 */
export const waitForReady = async (
  baseUrl,
  { isAlive, output = () => "", timeoutMs = 60_000 },
) => {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const alive = isAlive();
    if (alive !== true) throw new Error(`${alive}:\n${output()}`);
    if (Date.now() > deadline) {
      throw new Error(`Indiekit never answered on ${baseUrl}:\n${output()}`);
    }

    try {
      const response = await fetch(`${baseUrl}/app.webmanifest`, {
        signal: AbortSignal.timeout(2000),
      });
      await response.body?.cancel();
      if (response.ok) return;
    } catch {
      // not up yet
    }

    await new Promise((resolve) => setTimeout(resolve, 250));
  }
};

/**
 * Start the Indiekit the target configures, with its content store observable.
 * @param {object} options - Options
 * @param {number} options.port - Port for Indiekit
 * @param {number} options.stubPort - Port for the GitHub stub, when one is used
 * @param {string} options.me - The publication URL to mint a token for
 * @param {string} options.secret - The SECRET the target's Indiekit verifies
 * @returns {Promise<object>} baseUrl, micropub, query, upload, landed and stop
 */
export const startIndiekit = async ({ port, stubPort, me, secret }) => {
  const kind = await storeKind();
  const baseUrl = `http://localhost:${port}`;

  if (kind === "github" && port === stubPort) {
    throw new Error(
      `Indiekit and the GitHub API stub were both given port ${port}. ` +
        `They need different ports.`,
    );
  }

  const wanted = [[port, "Indiekit"]];
  if (kind === "github") wanted.push([stubPort, "the GitHub API stub"]);

  for (const [wantedPort, what] of wanted) {
    if (!(await portIsFree(wantedPort))) {
      throw new Error(
        `Port ${wantedPort} is in use, and this suite needs it for ${what}. ` +
          `It starts its own server rather than publishing into one it did ` +
          `not start. Stop what is listening, or set SMOKE_PORT.`,
      );
    }
  }

  let stub;
  let server;
  let output = "";
  // A missing binary is an event, not an exception: without a listener it
  // would crash the run instead of being reported with the server's output.
  let spawnError;
  let exited;
  const killOnExit = () => server?.kill("SIGKILL");

  let stopped;
  const stop = () => {
    stopped ??= (async () => {
      process.off("exit", killOnExit);
      try {
        if (server && server.exitCode === null && server.signalCode === null) {
          server.kill();
          const timer = setTimeout(() => server.kill("SIGKILL"), 5000);
          // `close` never fires for a process that failed to spawn.
          if (!spawnError) await exited;
          clearTimeout(timer);
        }
      } finally {
        await stub?.close();
      }
    })();
    return stopped;
  };

  try {
    // A GitHub target needs its store pointed at the stub before the server
    // starts, so the stub comes up first and its URL goes into the environment
    // the config override reads.
    if (kind === "github") stub = await startGithubStub(stubPort);

    const configPath =
      kind === "github"
        ? GITHUB_OVERRIDE
        : path.join(TARGET, "indiekit.config.js");

    server = spawn(
      process.execPath,
      [
        "node_modules/.bin/indiekit",
        "serve",
        "--config",
        configPath,
        "--port",
        String(port),
      ],
      {
        cwd: TARGET,
        env: childEnv(process.env, { secret, githubApiUrl: stub?.baseUrl }),
        stdio: ["ignore", "pipe", "pipe"],
      },
    );

    for (const stream of [server.stdout, server.stderr]) {
      stream.on("data", (chunk) => (output += chunk));
    }

    server.on("error", (error) => (spawnError = error));
    exited = new Promise((resolve) => server.once("close", resolve));

    // If the runner is killed, the server must not outlive it.
    process.once("exit", killOnExit);

    // Observe the store only once the server is up, so nothing the server
    // wrote while starting counts as this run's post.
    await waitForReady(baseUrl, {
      isAlive: () => {
        if (spawnError)
          return `Could not start Indiekit: ${spawnError.message}`;
        if (server.exitCode !== null || server.signalCode !== null) {
          return `Indiekit exited (${server.exitCode ?? server.signalCode})`;
        }

        return true;
      },
      output: () => output,
    });

    const landed = stub
      ? captureGithubStore(stub)
      : captureFileSystemStore(
          await storeDirectories(),
          await storeDirectory(),
        );

    const token = jwt.sign({ me, scope: "create delete media" }, secret, {
      expiresIn: "10m",
    });

    const micropub = (body) =>
      fetch(`${baseUrl}/micropub`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams(body),
      });

    const query = async (q) => {
      const response = await fetch(`${baseUrl}/micropub?q=${q}`, {
        headers: { authorization: `Bearer ${token}` },
      });
      if (!response.ok) throw new Error(`q=${q} returned ${response.status}`);

      return response.json();
    };

    const upload = (buffer, filename, type) => {
      const form = new FormData();
      form.append("file", new Blob([buffer], { type }), filename);

      return fetch(`${baseUrl}/media`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        body: form,
      });
    };

    return {
      baseUrl,
      micropub,
      query,
      upload,
      landed,
      stop,
      serverOutput: () => output,
    };
  } catch (error) {
    // The first error is the cause; a failure to clean up must not replace it.
    await stop().catch(() => {});
    throw error;
  }
};
