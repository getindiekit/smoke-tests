import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import process from "node:process";
import { test } from "node:test";

const WORKSPACE = "/home/rmdes/indiekit";

/** Import lib/target.mjs with TARGET_DIR set, and report what it says. */
const describeTarget = (dir) =>
  JSON.parse(
    execFileSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `const t = await import("${process.cwd()}/lib/target.mjs");
         const config = await t.targetConfig();
         console.log(JSON.stringify({
           store: await t.storeKind(),
           storeDir: await t.storeDirectory(),
           watched: await t.storeDirectories().catch((error) => error.message),
           build: t.hasScript("build"),
           serve: t.hasScript("serve"),
           plugins: config.plugins,
         }));`,
      ],
      {
        env: {
          ...process.env,
          TARGET_DIR: dir,
          PUBLICATION_URL: "http://localhost:8080",
        },
        encoding: "utf8",
      },
    ),
  );

test("a starter declares a file-system store and builds a site", () => {
  const eleventy = describeTarget(`${WORKSPACE}/indiekit-eleventy-starter`);
  assert.equal(eleventy.store, "file-system");
  assert.equal(eleventy.build, true);
  assert.equal(eleventy.serve, true);
});

test("example-config declares a GitHub store and builds no site", () => {
  const example = describeTarget(`${WORKSPACE}/example-config`);
  assert.equal(example.store, "github");
  assert.equal(example.build, false);
  assert.equal(example.serve, false);
});

test("every starter declares the same store and the same scripts", () => {
  for (const name of ["eleventy", "hugo", "jekyll"]) {
    const target = describeTarget(`${WORKSPACE}/indiekit-${name}-starter`);
    assert.equal(target.store, "file-system", name);
    assert.equal(target.build, true, name);
  }
});

test("a target without a package.json says which directory it looked in", () => {
  assert.throws(
    () => describeTarget("/home/rmdes/indiekit/indiekit-quickstart"),
    /Is TARGET_DIR right\?|No package.json/,
  );
});

test("the store directory is the one the target configures, resolved", () => {
  const eleventy = describeTarget(`${WORKSPACE}/indiekit-eleventy-starter`);
  // The starter declares `"@indiekit/store-file-system": { directory: "./content" }`.
  assert.equal(eleventy.storeDir, `${WORKSPACE}/indiekit-eleventy-starter/content`);
});

/* The jekyll starter's own hand-written guard watched exactly these six
 * folders. Deriving them from the config must reproduce that list — if it
 * does, the derivation is right for the hardest target. */
test("the watched directories derive the list the jekyll guard hardcoded", () => {
  const root = `${WORKSPACE}/indiekit-jekyll-starter`;
  const jekyll = describeTarget(root);

  assert.deepEqual(
    [...jekyll.watched].sort(),
    [
      "_articles",
      "_bookmarks",
      "_likes",
      "_notes",
      "_photos",
      "_replies",
    ].map((dir) => `${root}/${dir}`),
  );
});

/* hugo declares `directory: "./"`, so the store root IS the repository root.
 * The watched set must still be the content folders, or node_modules is in it. */
test("a store rooted at the repository root still watches only content folders", () => {
  const root = `${WORKSPACE}/indiekit-hugo-starter`;
  const hugo = describeTarget(root);

  assert.equal(hugo.storeDir, root);
  assert.ok(hugo.watched.length > 0);
  for (const dir of hugo.watched) {
    assert.ok(
      dir.startsWith(`${root}/content/`),
      `${dir} is not under content/, so the repository root is being watched`,
    );
  }
  assert.ok(!hugo.watched.includes(root));
});

test("a target that declares no post types of its own says so", () => {
  const example = describeTarget(`${WORKSPACE}/example-config`);
  // It inherits preset-jekyll's post types, and `post.path` is not in q=config,
  // so no file-system location is derivable. It uses store-github, so nothing
  // calls this in anger — but it must say so rather than watch nothing.
  assert.match(example.watched, /declares no publication\.postTypes/);
});
