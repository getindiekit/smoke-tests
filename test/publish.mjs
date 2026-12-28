import fs from "node:fs/promises";
import path from "node:path";
import process from "node:process";

import { poll, reporter } from "../lib/assert.mjs";
import { portIsFree, startIndiekit } from "../lib/indiekit.mjs";
import {
  hasScript,
  loadTargetEnv,
  runScript,
  spawnScript,
  stopGroup,
  storeDirectory,
  storeKind,
  targetName,
  targetConfig,
} from "../lib/target.mjs";

loadTargetEnv();

const SITE = process.env.PUBLICATION_URL || "http://localhost:8080";
const SECRET = process.env.SECRET;
const PORT = Number(process.env.SMOKE_PORT || 3010);
const STUB_PORT = Number(process.env.GITHUB_API_PORT || 3011);
const MARKER = `SMOKE_${Math.random().toString(36).slice(2, 10)}`;

if (!SECRET) {
  console.error("SECRET is not set.");
  process.exit(1);
}

const { check, step, skip, done } = reporter({
  summary: { target: targetName(), script: "smoke" },
});

const builds = hasScript("build");

// The site port is checked like the others: if something already serves it,
// `serve` fails silently and the page assertions would hit a foreign server.
if (hasScript("serve")) {
  let url;
  try {
    url = new URL(SITE);
  } catch {
    console.error(`PUBLICATION_URL is not a valid URL: ${SITE}`);
    process.exit(1);
  }

  const sitePort = Number(url.port) || (url.protocol === "https:" ? 443 : 80);
  if (!(await portIsFree(sitePort))) {
    console.error(
      `Port ${sitePort} is in use, and this suite needs it for the target's site server (${SITE}). Stop what is listening, or change PUBLICATION_URL.`,
    );
    process.exit(1);
  }
}

let kit;
let siteServer;
let stored;
let interrupted = false;

const stopEverything = async () => {
  // The group kill must never stop kit.stop() from running. ESRCH means the
  // server is already gone, which is fine and stays silent; anything else is
  // a kill that genuinely failed, and is reported.
  try {
    if (siteServer?.pid) await stopGroup(siteServer.pid);
  } catch (error) {
    if (error.code !== "ESRCH") {
      console.error(`could not stop the site server: ${error.message}`);
    }
  }

  await kit?.stop();
};

// Whatever this run published must not outlive it: a skipped, failed or
// interrupted run would otherwise leave a post in the contributor's working
// tree. Only files carrying this run's marker are touched.
const removeOwnPost = async () => {
  try {
    if ((await storeKind()) !== "file-system") return;
    const root = await storeDirectory();
    for (const file of stored || []) {
      if (file.content.includes(MARKER)) {
        await fs.rm(path.join(root, file.path), { force: true });
      }
    }
  } catch (error) {
    console.error(`could not remove this run's post: ${error.message}`);
  }
};

/** All of teardown, each part running whether or not the one before threw. */
let tornDown;
const teardown = () => (tornDown ??= runTeardown());
const runTeardown = async () => {
  try {
    await stopEverything();
  } catch (error) {
    console.error(`could not stop everything: ${error.message}`);
  }

  await removeOwnPost();
};

// Ctrl-C and SIGTERM bypass `finally` and, without a handler, the `exit` hook
// too; the detached site server would be orphaned. Installed before Indiekit
// starts so the startup window is covered, 128 + signal number. An
// interrupted run stops its remaining steps and never reports a verdict.
for (const [signal, code] of [
  ["SIGINT", 130],
  ["SIGTERM", 143],
]) {
  process.on(signal, () => {
    interrupted = true;
    teardown().finally(() => process.exit(code));
  });
}

/** `step`, except that once interrupted it does nothing and reports nothing. */
const guarded = (name, fn) =>
  interrupted
    ? undefined
    : step(name, async () => {
        try {
          await fn();
        } catch (error) {
          if (!interrupted) throw error;
        }
      });

kit = await startIndiekit({
  port: PORT,
  stubPort: STUB_PORT,
  me: SITE,
  secret: SECRET,
});

/** A target that defines `build` generates a site; one that does not has
 * nothing to generate, and the assertions about a built page are skipped. */
const build = () => builds && runScript("build");

let created;
let location;
let postPath;

// Everything opened above is released in the finally, so a thrown error
// anywhere below fails the run instead of leaking the server.
try {
  if (hasScript("serve")) siteServer = spawnScript("serve");

  await guarded("publish returns 202", async () => {
    created = await kit.micropub({
      h: "entry",
      content: `${MARKER} smoke test`,
    });
    check(
      "publish returns 202",
      created.status === 202,
      `got ${created.status}`,
    );
  });

  await guarded("response carries a Location header", async () => {
    if (!created) throw new Error("no response from the publish request");
    location = created.headers.get("location");
    check(
      "response carries a Location header",
      Boolean(location),
      location || "none",
    );
  });

  // Everything below writes or deletes. If nothing landed, the write went to an
  // Indiekit this suite does not own, and it stops rather than touching it.
  await guarded("the post landed in the store", async () => {
    stored = kit.landed();
    if (stored.length === 0) {
      console.error(
        `Nothing appeared in the content store after publishing to ${kit.baseUrl}.\n` +
          `That is not the Indiekit this target configures, and this suite writes\n` +
          `and deletes posts. Stopping rather than touching an instance we do not own.`,
      );
      await stopEverything();
      process.exit(1);
    }

    check(
      "the post landed in the store",
      stored.length === 1,
      stored.map((file) => file.path).join(", "),
    );
  });

  await guarded("the stored file carries this run's marker", async () => {
    if (!stored?.length) throw new Error("nothing landed to read");
    check(
      "the stored file carries this run's marker",
      stored.some((file) => file.content.includes(MARKER)),
      MARKER,
    );
  });

  await guarded("the stored file is in the preset's collection", async () => {
    if (!stored?.length) throw new Error("nothing landed to read");
    const config = await targetConfig();
    const collection = config.publication?.postTypes?.note?.post?.path;
    if (!collection) {
      return skip(
        "the stored file is in the preset's collection",
        "this target declares no note path of its own; the preset's default applies",
      );
    }

    const folder = path.dirname(collection);
    check(
      "the stored file is in the preset's collection",
      stored.every((file) => file.path.includes(folder)),
      folder,
    );
  });

  if (builds) {
    await guarded("reported URL resolves to 200", async () => {
      build();
      if (!location) throw new Error("no Location header to poll");
      const page = await poll(location, 200);
      check("reported URL resolves to 200", page.status === 200, location);
    });

    await guarded("page body contains the marker", async () => {
      if (!location) throw new Error("no Location header to fetch");
      const html = await (await fetch(location, { redirect: "follow" })).text();
      check("page body contains the marker", html.includes(MARKER), MARKER);
    });

    await guarded("index links the post", async () => {
      if (!location) throw new Error("no Location header to check");
      postPath = new URL(location).pathname;
      const index = await (await fetch(`${SITE}/`)).text();
      check("index links the post", index.includes(postPath), postPath);
    });
  } else {
    skip(
      "reported URL resolves to 200",
      "this target has no build script, so it generates no site",
    );
    skip("page body contains the marker", "no site to fetch");
    skip("index links the post", "no site to fetch");
  }

  await guarded("q=config advertises post types", async () => {
    const config = await kit.query("config");
    const types = (config["post-types"] || []).map((type) => type.type);
    check(
      "q=config advertises post types",
      types.includes("note"),
      types.join(", "),
    );
  });

  await guarded("q=syndicate-to advertises the syndicators", async () => {
    const config = await targetConfig();
    const hasSyndicator = (config.plugins || []).some(
      (name) => typeof name === "string" && name.includes("/syndicator-"),
    );
    if (!hasSyndicator) {
      return skip(
        "q=syndicate-to advertises the syndicators",
        "this target configures no syndicator",
      );
    }

    const { "syndicate-to": targets = [] } = await kit.query("syndicate-to");
    check(
      "q=syndicate-to advertises the syndicators",
      targets.length > 0,
      targets.map((target) => target.uid).join(", "),
    );
  });

  await guarded("deleting removes it from the store", async () => {
    // Decided from the environment, not from the response: Indiekit without a
    // database crashes rather than reporting it, so a failed delete cannot
    // tell "no database" from "delete is broken". CI always sets MONGO_URL.
    if (!process.env.MONGO_URL) {
      return skip(
        "deleting removes it from the store",
        "MONGO_URL is not set, so there is no database to delete against; the post is removed by this suite instead",
      );
    }

    if (!location) throw new Error("no Location header to delete");
    const deleted = await kit.micropub({ action: "delete", url: location });
    // Report the delete response. Without this, "Indiekit refused the delete"
    // and "the generator left stale output" produce an identical failure.
    if (!deleted.ok) {
      throw new Error(
        `the delete request returned ${deleted.status}: ${(await deleted.text()).slice(0, 200)}`,
      );
    }

    if (builds) {
      build();
      await poll(location, 404);
    }

    check("deleting removes it from the store", true, postPath || location);
  });
} finally {
  await teardown();
}

if (!interrupted) done();
