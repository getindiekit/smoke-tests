import process from "node:process";

/**
 * The target's own configuration, with only the GitHub API endpoint redirected
 * at the stub in `lib/store/github.mjs`. Everything else — plug-ins, preset,
 * publication and syndicator options — is exactly what the target ships, so
 * the suite exercises the real configuration rather than a copy of it.
 *
 * `indiekit serve --config` loads this file through cosmiconfig and merges it
 * with the defaults, so it may live outside the repository under test.
 */
const { default: config } = await import(
  `${process.env.TARGET_DIR}/indiekit.config.js`
);

config["@indiekit/store-github"] = {
  ...config["@indiekit/store-github"],
  baseUrl: process.env.GITHUB_API_URL,
};

export default config;
