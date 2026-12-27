import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

import { captureFileSystemStore } from "../../lib/store/file-system.mjs";
import {
  captureGithubStore,
  startGithubStub,
} from "../../lib/store/github.mjs";

const temporaryDirectory = fs.mkdtempSync(
  path.join(os.tmpdir(), "smoke-store-"),
);

const notes = path.join(temporaryDirectory, "notes");

/** Start a stub, run `body`, and close the stub even if `body` throws. */
const withStub = async (body) => {
  const stub = await startGithubStub(0);
  try {
    await body(stub);
  } finally {
    await stub.close();
  }
};

test("the file-system observer reports nothing before anything is written", () => {
  const landed = captureFileSystemStore(
    [temporaryDirectory],
    temporaryDirectory,
  );
  assert.deepEqual(landed(), []);
});

test("the file-system observer reports a new file with its content", () => {
  fs.mkdirSync(notes, { recursive: true });
  fs.writeFileSync(path.join(notes, "old.md"), "old");

  const landed = captureFileSystemStore([notes], temporaryDirectory);
  fs.writeFileSync(path.join(notes, "new.md"), "MARKER_x");

  const files = landed();
  assert.equal(files.length, 1);
  assert.equal(files[0].path, "notes/new.md");
  assert.equal(files[0].content, "MARKER_x");
});

test("the file-system observer ignores files that are not markdown", () => {
  const landed = captureFileSystemStore([notes], temporaryDirectory);
  fs.writeFileSync(path.join(notes, "image.jpg"), "x");
  assert.deepEqual(landed(), []);
});

test("the file-system observer on a directory that does not exist reports nothing", () => {
  const landed = captureFileSystemStore(
    [path.join(temporaryDirectory, "absent")],
    temporaryDirectory,
  );
  assert.deepEqual(landed(), []);
});

/* The reason the observer takes a list of collection directories rather than
 * the store root: hugo and jekyll declare `directory: "./"`, so a root-rooted
 * observer would have `node_modules` inside the watched set and a dependency
 * install would read as a published post. */
test("the file-system observer ignores a new file outside the watched directories", () => {
  const unwatched = path.join(temporaryDirectory, "node_modules", "pkg");
  fs.mkdirSync(unwatched, { recursive: true });

  const landed = captureFileSystemStore([notes], temporaryDirectory);
  fs.writeFileSync(path.join(unwatched, "README.md"), "not a post");

  assert.deepEqual(landed(), []);
});

test("the file-system observer watches every directory it is given", () => {
  const articles = path.join(temporaryDirectory, "articles");
  fs.mkdirSync(articles, { recursive: true });

  const landed = captureFileSystemStore([notes, articles], temporaryDirectory);
  fs.writeFileSync(path.join(articles, "second.md"), "MARKER_y");

  const files = landed();
  assert.equal(files.length, 1);
  assert.equal(files[0].path, "articles/second.md");
});

test("the file-system observer reports store-relative paths, like the GitHub observer", () => {
  const landed = captureFileSystemStore([notes], temporaryDirectory);
  fs.writeFileSync(path.join(notes, "rel.md"), "x");

  const [file] = landed();
  assert.ok(!file.path.startsWith(temporaryDirectory), file.path);
  assert.ok(!file.path.startsWith(path.sep), file.path);
  assert.ok(!path.isAbsolute(file.path), file.path);
});

test("the file-system observer reports a file once when watched directories overlap", () => {
  const nested = path.join(notes, "nested");
  fs.mkdirSync(nested, { recursive: true });

  const landed = captureFileSystemStore([notes, nested], temporaryDirectory);
  fs.writeFileSync(path.join(nested, "once.md"), "x");

  assert.deepEqual(
    landed().map((file) => file.path),
    ["notes/nested/once.md"],
  );
});

test("the GitHub observer reports a PUT as a landed file, decoded", () =>
  withStub(async (stub) => {
    const landed = captureGithubStore(stub);

    const response = await fetch(
      `${stub.baseUrl}/repos/someone/somewhere/contents/_notes/a.md`,
      {
        method: "PUT",
        body: JSON.stringify({
          content: Buffer.from("MARKER_y").toString("base64"),
          message: "a commit message",
          branch: "main",
        }),
      },
    );
    assert.equal(response.status, 201);

    const files = landed();
    assert.equal(files.length, 1);
    assert.equal(files[0].path, "_notes/a.md");
    assert.equal(files[0].content, "MARKER_y");
    assert.equal(stub.writes()[0].branch, "main");
  }));

test("the GitHub stub answers a miss with 404, so createFile does not skip the write", () =>
  withStub(async (stub) => {
    const response = await fetch(
      `${stub.baseUrl}/repos/someone/somewhere/contents/_notes/absent.md`,
    );
    assert.equal(response.status, 404);
  }));

after(() => fs.rmSync(temporaryDirectory, { recursive: true, force: true }));
