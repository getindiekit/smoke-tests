import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";

/** The repository under test. Defaults to the working directory so the suite
 * can be run by hand inside a checkout. */
export const TARGET = path.resolve(process.env.TARGET_DIR || ".");

const manifest = () => {
  const file = path.join(TARGET, "package.json");
  if (!fs.existsSync(file)) {
    throw new Error(`No package.json in ${TARGET}. Is TARGET_DIR right?`);
  }

  return JSON.parse(fs.readFileSync(file, "utf8"));
};

/** The target's package name (`jekyll-starter`), which is how it is listed in
 * a run summary; `TARGET_DIR` is just `target` in CI. */
export const targetName = () => manifest().name || path.basename(TARGET);

/** Whether the target defines this npm script. A target without `build` has no
 * site to generate, which is how example-config differs from the starters —
 * not a special case, just one fewer script. */
export const hasScript = (name) => Boolean(manifest().scripts?.[name]);

/** Run one of the target's own npm scripts to completion, in the target. */
export const runScript = (name) =>
  // stderr is piped, not ignored: execFileSync puts it in the error message,
  // so a failed build says why instead of only that it failed.
  execFileSync("npm", ["run", name], {
    cwd: TARGET,
    stdio: ["ignore", "ignore", "pipe"],
  });

/** Start one of the target's own npm scripts and leave it running. Used for
 * `serve`, which never exits. Detached so the whole process group can be
 * killed: killing only `npm` leaves the server it started listening. */
export const spawnScript = (name) => {
  const child = spawn("npm", ["run", name], {
    cwd: TARGET,
    stdio: "ignore",
    detached: true,
  });
  // Without a listener a failed spawn is an uncaught exception that skips
  // every cleanup path; report it and let the assertions fail instead.
  child.on("error", (error) =>
    console.error(`could not start \`npm run ${name}\`: ${error.message}`),
  );
  return child;
};

/**
 * Stop a process group started by `spawnScript` and wait until it is gone, so
 * the next run can bind the same port. Asks politely, then forces after
 * `timeoutMs`, so a wedged child cannot hang teardown. ESRCH means the group
 * is already gone, which is the goal, not an error.
 * @param {number} pid - Group leader
 * @param {number} [timeoutMs] - Wait this long before SIGKILL
 */
export const stopGroup = async (pid, timeoutMs = 5000) => {
  const gone = () => {
    try {
      process.kill(-pid, 0);
      return false;
    } catch (error) {
      if (error.code === "ESRCH") return true;
      throw error;
    }
  };

  const signal = (name) => {
    try {
      process.kill(-pid, name);
    } catch (error) {
      if (error.code !== "ESRCH") throw error;
    }
  };

  signal("SIGTERM");
  for (let waited = 0; waited < timeoutMs; waited += 50) {
    if (gone()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }

  signal("SIGKILL");
  for (let waited = 0; waited < 1000 && !gone(); waited += 50) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
};

/** Load the target's .env, if it keeps one. */
export const loadTargetEnv = () => {
  const file = path.join(TARGET, ".env");
  if (fs.existsSync(file)) process.loadEnvFile(file);
};

/** The target's own Indiekit configuration. Importing it runs it, including
 * any loadEnvFile() it does — the same thing `indiekit serve` does. */
export const targetConfig = async () => {
  const file = path.join(TARGET, "indiekit.config.js");
  if (!fs.existsSync(file)) {
    throw new Error(`No indiekit.config.js in ${TARGET}. Is TARGET_DIR right?`);
  }

  const { default: config } = await import(file);
  return config;
};

/** Which content store the target configures, as the segment after `/store-`.
 * This is the one fact that decides how "did the post land?" is answered. */
export const storeKind = async () => {
  const config = await targetConfig();
  const plugin = (config.plugins || []).find(
    (name) => typeof name === "string" && name.includes("/store-"),
  );

  if (!plugin) {
    throw new Error(`${TARGET} configures no @indiekit/store-* plug-in`);
  }

  return plugin.split("/store-")[1] || plugin;
};

/** Where a file-system store writes. The target declares it as
 * `"@indiekit/store-file-system": { directory: … }`, relative to the target;
 * upstream's default is `process.cwd()`, and the suite runs Indiekit with its
 * working directory in the target, so `.` is the matching fallback. Hardcoding
 * `content` here would be exactly the per-target knowledge this module exists
 * to avoid. */
export const storeDirectory = async () => {
  const config = await targetConfig();
  const configured = config["@indiekit/store-file-system"]?.directory;

  return path.resolve(TARGET, configured || ".");
};

/** The leading folders of a post path that contain no `{placeholder}`. */
const staticPrefix = (postPath) => {
  const folders = path.dirname(postPath).split("/");
  const end = folders.findIndex((folder) => folder.includes("{"));
  return folders.slice(0, end === -1 ? folders.length : end).join("/");
};

/** The folder to watch for a post path, or null when it is the repository
 * root, which is never watched (it holds node_modules). One rule, used both to
 * build the watched set and to decide whether a post type can be observed. */
const watchDirectory = (root, postPath) => {
  const dir = path.resolve(root, staticPrefix(postPath));
  return dir === TARGET ? null : dir;
};

/** Whether the file-system observer can see files written to this post path. */
export const isObservable = async (postPath) =>
  watchDirectory(await storeDirectory(), postPath) !== null;

/** The directories a file-system store actually writes posts into.
 *
 * `storeDirectory()` alone is not enough to watch: two of the three starters
 * declare `directory: "./"`, so the store root IS the repository root, and
 * watching it means walking ~13,600 files — 95% of them `node_modules` — to
 * find a post. A watchdog that installs fresh dependencies on every run must
 * never let `node_modules` answer "did a post land?".
 *
 * So narrow the root by what the target itself declares each post type writes:
 * `publication.postTypes[*].post.path`, whose directory part is the collection
 * folder. Measured against the three starters this yields exactly the six
 * folders each one's own hand-written guard watched:
 *   eleventy  store `content` + `articles/{slug}.md`         -> content/articles …
 *   hugo      store `.`       + `content/articles/{slug}.md` -> content/articles …
 *   jekyll    store `.`       + `_articles/{slug}.md`        -> _articles …
 * The jekyll starter hardcoded that list by hand; this derives it.
 *
 * `post.path` is NOT available from `q=config` — the running instance sends
 * only type, name, h, properties and required-properties — so it has to come
 * from the config file. A target that declares no post types of its own and
 * inherits them from its preset (example-config) therefore yields nothing
 * here; that is fine, because such a target is not using a file-system store,
 * and this throws rather than silently watching nothing. */
export const storeDirectories = async () => {
  const config = await targetConfig();
  const root = await storeDirectory();
  const paths = Object.values(config.publication?.postTypes || {})
    .map((postType) => postType?.post?.path)
    .filter((p) => typeof p === "string");

  if (paths.length === 0) {
    throw new Error(
      `${TARGET} declares no publication.postTypes with a post.path, so there is no file-system location to watch`,
    );
  }

  // Only the static prefix of a path is a real folder: `articles/{yyyy}/{slug}.md`
  // is `articles` (the walk recurses into the dated folders), and `{slug}.md`
  // has none. Anything resolving to the target root is dropped, because
  // watching it brings back the node_modules walk this function exists to avoid.
  const directories = new Set(
    paths.map((p) => watchDirectory(root, p)).filter(Boolean),
  );

  if (directories.size === 0) {
    throw new Error(
      `${TARGET} post types all write to its root, so there is no safe file-system location to watch`,
    );
  }

  return [...directories];
};
