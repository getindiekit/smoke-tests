import fs from "node:fs";
import path from "node:path";
import process from "node:process";

/** Where the target repositories are checked out: `SMOKE_WORKSPACE`, or the
 * directory that contains this repository. */
const workspace =
  process.env.SMOKE_WORKSPACE || path.resolve(import.meta.dirname, "../../..");

/**
 * A sibling checkout of one of the target repositories, by repository name
 * (`eleventy-starter`). `indiekit-<name>` is accepted too, since that is what
 * some people call the directory.
 * @param {string} name - Repository name
 * @returns {string} Path to the checkout
 */
export const checkout = (name) => {
  for (const directory of [name, `indiekit-${name}`]) {
    const candidate = path.join(workspace, directory);
    if (fs.existsSync(candidate)) return candidate;
  }

  throw new Error(
    `No checkout of ${name} in ${workspace}. Clone it there, or set SMOKE_WORKSPACE to the directory that holds the target checkouts.`,
  );
};
