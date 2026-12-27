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
 * @param {string[]} dirs - The directories posts are written into
 * @returns {Function} Returns the files that have appeared since
 */
export const captureFileSystemStore = (dirs) => {
  const list = () => dirs.flatMap((dir) => listMdFiles(dir));
  const before = new Set(list());

  return () =>
    list()
      .filter((file) => !before.has(file))
      .map((file) => ({ path: file, content: fs.readFileSync(file, "utf8") }));
};
