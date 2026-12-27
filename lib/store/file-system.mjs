import fs from "node:fs";
import path from "node:path";

/** Recursively list every .md file under `dir`. */
const listMdFiles = (dir) => {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listMdFiles(file));
    else if (entry.name.endsWith(".md")) out.push(file);
  }

  return out;
};

/**
 * Snapshot a file-system store now; the returned function reports every .md
 * file that has appeared since, with its content.
 *
 * This is the guard the starters carried: if nothing appears after publishing,
 * the write landed somewhere this suite does not own, and the caller stops.
 * Scheme-independent, because it never derives a file path from a URL.
 *
 * Takes the collection directories from `storeDirectories()`, not one store
 * root: a root of `./` (hugo, jekyll) would put `node_modules` inside the
 * watched set. A directory that does not exist yet is not an error — the
 * first post of its type creates it.
 *
 * `path` is relative to the store root, as the GitHub observer's is, which is
 * what makes the two substitutable. A post type whose `post.path` has no static
 * directory (the `page` type in the jekyll and hugo presets, `{slug}.md`) is
 * absent from `storeDirectories()`, so this observer cannot see files it
 * writes; do not assume the watched set covers every advertised post type.
 * It does not check the store kind; the caller gates on `storeKind()`.
 * @param {string[]} dirs - The directories posts are written into
 * @param {string} root - The store root (`storeDirectory()`), paths are relative to it
 * @returns {Function} Returns the files that have appeared since
 */
export const captureFileSystemStore = (dirs, root) => {
  // A Set, because nested watched directories (hugo: `content` and
  // `content/articles`) would otherwise list one file twice
  const list = () => new Set(dirs.flatMap((dir) => listMdFiles(dir)));
  const before = list();

  return () =>
    [...list()]
      .filter((file) => !before.has(file))
      .map((file) => ({
        path: path.relative(root, file),
        content: fs.readFileSync(file, "utf8"),
      }));
};
