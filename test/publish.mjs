import path from "node:path";
import process from "node:process";

import { poll, reporter } from "../lib/assert.mjs";
import { startIndiekit } from "../lib/indiekit.mjs";
import {
  hasScript,
  loadTargetEnv,
  runScript,
  spawnScript,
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

const { check, step, skip, done } = reporter();

const builds = hasScript("build");
const kit = await startIndiekit({
  port: PORT,
  stubPort: STUB_PORT,
  me: SITE,
  secret: SECRET,
});

/** A target that defines `build` generates a site; one that does not has
 * nothing to generate, and the assertions about a built page are skipped. */
const build = () => builds && runScript("build");

let siteServer;

const stopEverything = async () => {
  if (siteServer) process.kill(-siteServer.pid);
  await kit.stop();
};

let created;
let location;
let stored;
let postPath;

// Everything opened above is released in the finally, so a thrown error
// anywhere below fails the run instead of leaking the server.
try {
  if (hasScript("serve")) siteServer = spawnScript("serve");

  await step("publish returns 202", async () => {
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

  await step("response carries a Location header", async () => {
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
  await step("the post landed in the store", async () => {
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

  await step("the stored file carries this run's marker", async () => {
    if (!stored?.length) throw new Error("nothing landed to read");
    check(
      "the stored file carries this run's marker",
      stored.some((file) => file.content.includes(MARKER)),
      MARKER,
    );
  });

  await step("the stored file is in the preset's collection", async () => {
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
    await step("reported URL resolves to 200", async () => {
      build();
      if (!location) throw new Error("no Location header to poll");
      const page = await poll(location, 200);
      check("reported URL resolves to 200", page.status === 200, location);
    });

    await step("page body contains the marker", async () => {
      if (!location) throw new Error("no Location header to fetch");
      const html = await (await fetch(location, { redirect: "follow" })).text();
      check("page body contains the marker", html.includes(MARKER), MARKER);
    });

    await step("index links the post", async () => {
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

  await step("q=config advertises post types", async () => {
    const config = await kit.query("config");
    const types = (config["post-types"] || []).map((type) => type.type);
    check(
      "q=config advertises post types",
      types.includes("note"),
      types.join(", "),
    );
  });

  await step("q=syndicate-to advertises the syndicators", async () => {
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

  await step("deleting removes it from the store", async () => {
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
  await stopEverything();
}

done();
