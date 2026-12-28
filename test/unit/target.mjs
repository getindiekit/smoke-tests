import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import process from "node:process";
import { test } from "node:test";
import { checkout } from "../support/checkout.mjs";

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
           observes: Object.fromEntries(await Promise.all(
             Object.entries(config.publication?.postTypes || {}).map(
               async ([name, type]) => [name, await t.isObservable(type.post.path)],
             ),
           )),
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
  const eleventy = describeTarget(checkout("eleventy-starter"));
  assert.equal(eleventy.store, "file-system");
  assert.equal(eleventy.build, true);
  assert.equal(eleventy.serve, true);
});

test("example-config declares a GitHub store and builds no site", () => {
  const example = describeTarget(checkout("example-config"));
  assert.equal(example.store, "github");
  assert.equal(example.build, false);
  assert.equal(example.serve, false);
});

test("every starter declares the same store and the same scripts", () => {
  for (const name of ["eleventy", "hugo", "jekyll"]) {
    const target = describeTarget(checkout(`${name}-starter`));
    assert.equal(target.store, "file-system", name);
    assert.equal(target.build, true, name);
  }
});

test("a target without a package.json says which directory it looked in", () => {
  // A config but no manifest: `describeTarget` reads the config first, so a
  // bare directory would fail on the missing config instead.
  const dir = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "smoke-target-")),
  );
  try {
    fs.writeFileSync(
      path.join(dir, "indiekit.config.js"),
      `export default ${JSON.stringify({
        plugins: ["@indiekit/store-file-system"],
        "@indiekit/store-file-system": { directory: "./" },
      })};`,
    );
    assert.throws(
      () => describeTarget(dir),
      // The child's stderr is the error message, so match the whole sentence.
      new RegExp(
        `Error: No package\\.json in ${dir.replaceAll("/", "\\/")}\\. Is TARGET_DIR right\\?`,
      ),
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the store directory is the one the target configures, resolved", () => {
  const eleventy = describeTarget(checkout("eleventy-starter"));
  // The starter declares `"@indiekit/store-file-system": { directory: "./content" }`.
  assert.equal(eleventy.storeDir, `${checkout("eleventy-starter")}/content`);
});

/* The jekyll starter's own hand-written guard watched exactly these six
 * folders. Deriving them from the config must reproduce that list — if it
 * does, the derivation is right for the hardest target. */
test("the watched directories derive the list the jekyll guard hardcoded", () => {
  const root = checkout("jekyll-starter");
  const jekyll = describeTarget(root);

  assert.deepEqual(
    [...jekyll.watched].sort(),
    ["_articles", "_bookmarks", "_likes", "_notes", "_photos", "_replies"].map(
      (dir) => `${root}/${dir}`,
    ),
  );
});

/* hugo declares `directory: "./"`, so the store root IS the repository root.
 * The watched set must still be the content folders, or node_modules is in it. */
test("a store rooted at the repository root still watches only content folders", () => {
  const root = checkout("hugo-starter");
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
  const example = describeTarget(checkout("example-config"));
  // It inherits preset-jekyll's post types, and `post.path` is not in q=config,
  // so no file-system location is derivable. It uses store-github, so nothing
  // calls this in anger — but it must say so rather than watch nothing.
  assert.match(example.watched, /declares no publication\.postTypes/);
});

test("the eleventy starter watches collection folders under its content store", () => {
  const root = checkout("eleventy-starter");
  const { watched } = describeTarget(root);

  assert.deepEqual(
    [...watched].sort(),
    ["articles", "bookmarks", "likes", "notes", "photos", "replies"].map(
      (dir) => `${root}/content/${dir}`,
    ),
  );
});

/** Describe a throwaway target whose post types and store directory we choose. */
const describeStub = ({ directory, paths }) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "smoke-target-"));
  try {
    fs.writeFileSync(
      path.join(dir, "package.json"),
      JSON.stringify({ type: "module" }),
    );
    const postTypes = Object.fromEntries(
      paths.map((p, i) => [`type${i}`, { post: { path: p } }]),
    );
    fs.writeFileSync(
      path.join(dir, "indiekit.config.js"),
      `export default ${JSON.stringify({
        plugins: ["@indiekit/store-file-system"],
        "@indiekit/store-file-system": { directory },
        publication: { postTypes },
      })};`,
    );
    return { dir: fs.realpathSync(dir), ...describeTarget(dir) };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
};

test("a templated directory yields its static prefix, never a brace", () => {
  const { dir, watched } = describeStub({
    directory: "./",
    paths: ["articles/{yyyy}/{MM}/{dd}/{slug}.md", "_posts/{yyyy}-{slug}.md"],
  });

  assert.deepEqual([...watched].sort(), [`${dir}/_posts`, `${dir}/articles`]);
});

test("a root-level post type does not put the target root in the list", () => {
  const { dir, watched } = describeStub({
    directory: "./",
    paths: ["{slug}.md", "{slug}/index.md", "notes/{slug}.md"],
  });

  assert.deepEqual(watched, [`${dir}/notes`]);
});

test("post types that all write to the root say there is no safe location", () => {
  const { watched } = describeStub({
    directory: "./",
    paths: ["{slug}.md", "{slug}/index.md"],
  });

  assert.match(watched, /all write to its root/);
  assert.doesNotMatch(watched, /declares no publication\.postTypes/);
});

test("a root-level post path is observable when the store is a subfolder", () => {
  const { observes } = describeStub({
    directory: "content",
    paths: ["{slug}.md"],
  });
  assert.deepEqual(observes, { type0: true });
});

test("a root-level post path is not observable when the store is the repository root", () => {
  const { observes } = describeStub({
    directory: "./",
    paths: ["{slug}.md", "{slug}/index.md", "notes/{slug}.md"],
  });
  assert.deepEqual(observes, { type0: false, type1: false, type2: true });
});
