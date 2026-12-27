# smoke-tests

Checks that Indiekit’s published examples still work: [example-config], and the
[Eleventy], [Hugo] and [Jekyll] starters.

**This repository is not a template and is not meant to be cloned or copied from.** It
is CI for the repositories that _are_ templates, so they can stay bare without carrying
their own copy of a test. Each of them is checked out, installed and published through on
a schedule, so a bad release of a published package shows up here rather than the next
time somebody clones a starter.

On a scheduled or manually dispatched run, each target’s dependencies come from
`npm install`, which resolves that repository’s own `^1.0.0-beta` ranges from the
registry, so what is under test is the published packages a user would get. A push or pull
request to this repository uses `npm ci` instead, so a change here is tested against
something that does not move.

## What it checks

Two entry points, each run against every target:

- `npm run smoke` publishes a post, checks it reached the content store and, where the
  target builds a site, the built page, then deletes it.
- `npm run post-types` publishes one post of every type the running Indiekit advertises.

Some checks are skipped when the target does not declare what they need: no syndicator
configured, no note post type path, no `build` script. A skip is reported, not hidden.
Deleting needs a database, so without `MONGO_URL` the delete check is skipped, which is
why the workflow always sets it.

Results of the runs made while building this suite (not a coverage claim):

| Target           | `npm run smoke` | `npm run post-types` |
| ---------------- | --------------- | -------------------- |
| eleventy-starter | 10/10, 1 skip   | 13/13, 0 skips       |
| example-config   | 7/7, 4 skips    | 6/6, 7 skips         |

Each skip traces to something the target itself does not declare, not to a failure. The
Hugo and Jekyll starters are run by the workflow; no tally is stated for them here.

## How it knows what to test

Nothing about a target is configured here. The suite reads the target’s own
`indiekit.config.js` to learn which content store it uses — a file system, or GitHub, which
is redirected at an in-memory stub so no repository is written to — and its `package.json`
to learn whether it generates a site. It asks the running Indiekit, through `q=config`,
which post types to publish.

## Running it against one repository

Needs Node 24 or later and a MongoDB on `localhost:27017`. Install the target’s
dependencies first (`npm install` in it); nothing needs to be running, because the suite
starts and stops the Indiekit it tests and refuses to run if its ports are taken.

```sh
npm install

export TARGET_DIR=../eleventy-starter
export SECRET=local-secret
export PUBLICATION_URL=http://localhost:8080
export MONGO_URL=mongodb://localhost:27017/smoke

npm run smoke
npm run post-types
```

`PUBLICATION_URL` has no default in `example-config`; the starters default to
`http://localhost:8080`. `example-config` also reads placeholder values for its GitHub and
Mastodon settings, which the GitHub store stub never uses:

```sh
export GITHUB_USER=example-user GITHUB_REPO=example-repo GITHUB_BRANCH=main \
  GITHUB_TOKEN=stub-token-not-real MASTODON_URL=https://mastodon.example \
  MASTODON_USER=@example MASTODON_ACCESS_TOKEN=stub-token-not-real
```

If the target generates a site, its own `build` and `serve` scripts are used as they are,
so Hugo and Jekyll need `hugo` and Ruby installed locally.

`npm test` runs this repository’s own unit tests, which is a different thing.

[example-config]: https://github.com/getindiekit/example-config
[Eleventy]: https://github.com/getindiekit/eleventy-starter
[Hugo]: https://github.com/getindiekit/hugo-starter
[Jekyll]: https://github.com/getindiekit/jekyll-starter
