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
const portIsFree = (port) =>
  new Promise((resolve) => {
    const probe = net.createServer();
    probe.once("error", () => resolve(false));
    probe.once("listening", () => probe.close(() => resolve(true)));
    probe.listen(port);
  });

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

  // A GitHub target needs its store pointed at the stub before the server
  // starts, so the stub comes up first and its URL goes into the environment
  // the config override reads.
  const stub = kind === "github" ? await startGithubStub(stubPort) : undefined;

  const configPath =
    kind === "github" ? GITHUB_OVERRIDE : path.join(TARGET, "indiekit.config.js");

  const server = spawn(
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
      env: {
        // Placeholders for what example-config reads, so `q=config` does not
        // 500 on `new URL(undefined)`. DEFAULTS: anything already in the
        // environment wins, because a real run may need a specific value.
        // `.invalid` is reserved (RFC 2606) and can never resolve.
        MASTODON_URL: "https://mastodon.invalid",
        MASTODON_USER: "smoke-test-user",
        GITHUB_USER: "smoke-test-user",
        GITHUB_REPO: "smoke-test-repo",
        GITHUB_BRANCH: "main",
        ...process.env,
        TARGET_DIR: TARGET,
        GITHUB_API_URL: stub?.baseUrl,
        PASSWORD_SECRET: "smoke-test-never-compared",
        SECRET: secret,
        // NOT a default, deliberately the opposite of the block above: blanked
        // unconditionally, so an ambient real token can never reach the child
        // and a syndication cannot succeed whatever shell the suite runs from.
        // Do not "tidy" this into the defaults.
        MASTODON_ACCESS_TOKEN: "",
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );

  let output = "";
  for (const stream of [server.stdout, server.stderr]) {
    stream.on("data", (chunk) => (output += chunk));
  }

  // A missing binary is an event, not an exception: without a listener it
  // would crash the run instead of being reported with the server's output.
  let spawnError;
  server.on("error", (error) => (spawnError = error));

  const exited = new Promise((resolve) => server.once("close", resolve));

  // If the runner is killed, the server must not outlive it.
  const killOnExit = () => server.kill("SIGKILL");
  process.once("exit", killOnExit);

  let stopped;
  const stop = () => {
    stopped ??= (async () => {
      process.off("exit", killOnExit);
      if (server.exitCode === null && server.signalCode === null) {
        server.kill();
        const timer = setTimeout(() => server.kill("SIGKILL"), 5000);
        // `close` never fires for a process that failed to spawn.
        if (!spawnError) await exited;
        clearTimeout(timer);
      }

      await stub?.close();
    })();
    return stopped;
  };

  try {
    // Observe the store only once the server is up, so nothing the server
    // wrote while starting counts as this run's post.
    const deadline = Date.now() + 60_000;
    let ready = false;
    while (!ready) {
      if (spawnError) throw new Error(`Could not start Indiekit: ${spawnError.message}`);
      if (server.exitCode !== null) {
        throw new Error(`Indiekit exited (${server.exitCode}):\n${output}`);
      }
      if (Date.now() > deadline) {
        throw new Error(`Indiekit never answered on ${baseUrl}:\n${output}`);
      }

      try {
        await fetch(`${baseUrl}/`, { signal: AbortSignal.timeout(2000) });
        ready = true;
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
    }

    const landed = stub
      ? captureGithubStore(stub)
      : captureFileSystemStore(await storeDirectories(), await storeDirectory());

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

    return { baseUrl, micropub, query, upload, landed, stop, serverOutput: () => output };
  } catch (error) {
    await stop();
    throw error;
  }
};
