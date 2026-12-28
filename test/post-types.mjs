import fs from "node:fs/promises";
import path from "node:path";
import process from "node:process";

import { reporter } from "../lib/assert.mjs";
import { portIsFree, startIndiekit } from "../lib/indiekit.mjs";
import {
  hasScript,
  isObservable,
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
const PORT = Number(process.env.SMOKE_PORT || 3020);
const STUB_PORT = Number(process.env.GITHUB_API_PORT || 3021);
const RUN_ID = Date.now();

if (!SECRET) {
  console.error("SECRET is not set.");
  process.exit(1);
}

const { check, step, skip, done } = reporter({
  summary: { target: targetName(), script: "post-types" },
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

const GIF = Buffer.from(
  "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7",
  "base64",
);

let kit;
let siteServer;
let mediaUrl;
let gifsBefore; // gifs already in the tree: only one that appears after the upload is ours
let interrupted = false;
let fatal;

const stopEverything = async () => {
  // The group kill must never stop kit.stop() from running. ESRCH means the
  // server is already gone and stays silent; anything else is reported.
  try {
    if (siteServer?.pid) await stopGroup(siteServer.pid);
  } catch (error) {
    if (error.code !== "ESRCH") {
      console.error(`could not stop the site server: ${error.message}`);
    }
  }

  await kit?.stop();
};

/** Every `.gif` under `dir`, skipping dependency and git folders. */
const listGifs = async (dir) => {
  const out = [];
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === ".git") continue;
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await listGifs(file)));
    else if (entry.name.endsWith(".gif")) out.push(file);
  }

  return out;
};

// Everything this run published must not outlive it. A file-system store
// writes into the contributor's working tree; a GitHub store writes into the
// stub, which dies with the run, so nothing on disk is touched for it.
// Posts are those the observer saw appear; the media file is found by the
// unique name the server gave it, since the observer watches only `.md`.
const removeOwnFiles = async () => {
  try {
    if ((await storeKind()) !== "file-system") return;
    const root = await storeDirectory();
    for (const file of kit?.landed() || []) {
      await fs.rm(path.join(root, file.path), { force: true });
    }

    if (mediaUrl && gifsBefore) {
      const before = new Set(gifsBefore);
      const name = path.basename(new URL(mediaUrl, SITE).pathname);
      for (const file of await listGifs(root)) {
        // New since the upload and carrying the server's name. Not compared by
        // bytes: Indiekit re-encodes uploaded images, so they differ from ours.
        if (!before.has(file) && path.basename(file) === name) {
          await fs.rm(file, { force: true });
        }
      }
    }
  } catch (error) {
    console.error(`could not remove this run's files: ${error.message}`);
  }
};

/** All of teardown, each part running whether or not the one before threw. */
let tornDown;
const teardown = () => (tornDown ??= runTeardown());
const runTeardown = async () => {
  // Read what landed before the server goes: a stopped stub holds nothing.
  await removeOwnFiles();
  try {
    await stopEverything();
  } catch (error) {
    console.error(`could not stop everything: ${error.message}`);
  }
};

// Ctrl-C and SIGTERM bypass `finally`; the detached site server would be
// orphaned. Installed before Indiekit starts so the startup window is covered.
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

/**
 * The minimal properties each post type needs, and what its page must and must
 * not contain. A type `q=config` advertises that is absent here is reported,
 * not silently passed over.
 *
 * Every type but `article` gets a run-unique slug for free: with no `name`,
 * @indiekit/endpoint-micropub slugs from the publish timestamp. The article
 * has a `name`, so it slugs from that — and a constant name means a constant
 * path, which store-file-system's createFile() silently no-ops on, returning
 * 202 with a Location and writing nothing.
 */
const recipes = (photo) => ({
  article: {
    properties: { name: `An Article ${RUN_ID}`, content: "MARKER_article" },
    wants: ["MARKER_article"],
  },
  note: { properties: { content: "MARKER_note" }, wants: ["MARKER_note"] },
  bookmark: {
    properties: {
      "bookmark-of": "https://example.com/x",
      content: "MARKER_bookmark",
    },
    wants: ["MARKER_bookmark"],
  },
  like: {
    properties: { "like-of": "https://example.com/y" },
    wants: ["https://example.com/y"],
  },
  reply: {
    properties: {
      "in-reply-to": "https://example.com/z",
      content: "MARKER_reply",
    },
    wants: ["MARKER_reply"],
  },
  photo: {
    properties: { photo, content: "MARKER_photo" },
    wants: ["MARKER_photo", new URL(photo, SITE).pathname],
    // `[object Object]` is what a template that stringifies the photo object emits.
    banned: ["[object Object]"],
  },
});

try {
  if (hasScript("serve")) siteServer = spawnScript("serve");

  // Upload a 1×1 GIF first, so the photo post can reference an image that
  // really exists on this site. A photo post against an off-site URL proves
  // only that a string was copied into an attribute.

  if ((await storeKind()) === "file-system") {
    gifsBefore = await listGifs(await storeDirectory());
  }

  const uploaded = await kit.upload(GIF, "pixel.gif", "image/gif");
  mediaUrl = uploaded.headers.get("location");
  if (!mediaUrl) {
    throw new Error(
      `The media upload returned no Location header (status ${uploaded.status}). The photo post cannot reference an uploaded image.`,
    );
  }

  const RECIPES = recipes(mediaUrl);
  const config = await kit.query("config");
  const advertised = (config["post-types"] || []).map((type) => type.type);
  if (advertised.length === 0) {
    throw new Error(
      "q=config advertised no post types; there is nothing to test.",
    );
  }

  console.log(`q=config advertises: ${advertised.join(", ")}\n`);

  const kind = await storeKind();
  const declared = (await targetConfig()).publication?.postTypes || {};
  // The upload already landed (GitHub stub); it is not any post type's file.
  const seen = new Set(kit.landed().map((file) => file.path));
  const published = [];
  for (const type of advertised) {
    const recipe = RECIPES[type];
    if (!recipe) {
      skip(type, "no recipe for this post type; add one to RECIPES");
      continue;
    }

    // The file-system observer watches only the static folders of each
    // declared post.path. A type whose path starts with a placeholder or sits
    // in the store root (`{slug}.md`) writes where it cannot look, and what it
    // wrote could not be cleaned up either. Unobservable, not broken: skip,
    // without publishing. A GitHub store is observed whole, so this never applies.
    const declaredPath = declared[type]?.post?.path;
    if (
      kind === "file-system" &&
      declaredPath &&
      !(await isObservable(declaredPath))
    ) {
      skip(
        type,
        `its post.path (${declaredPath}) is in the store root, which the file-system observer cannot watch without walking node_modules, so a write could not be seen or cleaned up`,
      );
      continue;
    }

    const response = await kit.micropub({ h: "entry", ...recipe.properties });
    const location = response.headers.get("location");
    const fresh = kit.landed().filter((file) => !seen.has(file.path));
    for (const file of fresh) seen.add(file.path);

    // Every recipe writes into an observed collection, so each one must add a
    // file. If none did, the write went to an Indiekit this suite does not own.
    if (location && fresh.length === 0) {
      fatal = `Nothing new appeared in the content store after publishing a ${type}.
That is not the Indiekit this target configures, and this suite writes
posts. Stopping rather than touching an instance we do not own.`;
      break;
    }

    // Established for every target, whatever its store: the observers return
    // the same { path, content }, so this needs no branching.
    check(
      `${type} accepted and landed`,
      response.status === 202 &&
        Boolean(location) &&
        fresh.some((file) => file.content.includes(recipe.wants[0])),
      `${response.status} ${fresh.map((file) => file.path).join(", ") || "nothing landed"}`,
    );

    published.push([type, location, recipe]);
  }

  if (!fatal && published.length === 0) {
    fatal = `q=config advertised ${advertised.length} post types and not one was published.`;
  }

  if (!fatal) {
    // The uploaded image itself must be served: the photo post links to it.
    if (advertised.includes("photo")) {
      published.push(["media", mediaUrl, { wants: [], media: true }]);
    }

    if (builds) runScript("build");

    for (const [type, url, recipe] of published) {
      if (!builds) {
        skip(
          `${type} page`,
          "this target has no build script, so there is no page to fetch",
        );
        continue;
      }

      await guarded(`${type} page`, async () => {
        if (!url) throw new Error("publishing returned no Location header");
        const response = await fetch(url, { redirect: "follow" });
        if (response.status !== 200)
          throw new Error(`${response.status} ${url}`);

        // An HTML error page also returns 200, so status alone proves nothing.
        if (recipe.media) {
          const contentType = response.headers.get("content-type") || "";
          if (!contentType.startsWith("image/")) {
            throw new Error(
              `${url} served as ${contentType || "no content-type"}, not an image`,
            );
          }

          return check(`${type} page`, true, url);
        }

        const html = await response.text();
        const problems = [
          ...recipe.wants
            .filter((want) => !html.includes(want))
            .map((want) => `lacks ${want}`),
          ...(recipe.banned || [])
            .filter((banned) => html.includes(banned))
            .map((banned) => `contains ${banned}`),
        ];
        if (problems.length > 0)
          throw new Error(`${url} ${problems.join("; ")}`);

        check(`${type} page`, true, url);
      });
    }
  }
} finally {
  await teardown();
}

if (fatal) {
  console.error(fatal);
  process.exit(1);
}

if (!interrupted) done();
