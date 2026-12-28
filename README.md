# smoke-tests

[![watchdog](https://github.com/getindiekit/smoke-tests/actions/workflows/watchdog.yml/badge.svg)](https://github.com/getindiekit/smoke-tests/actions/workflows/watchdog.yml)

CI for Indiekit’s published examples: [example-config] and the [Eleventy], [Hugo] and
[Jekyll] starters. It is not a template; don’t clone it to start a site.

Each week, and on every push here, the workflow checks out one of those repositories,
installs it and publishes through it. On a scheduled or dispatched run the target’s
`package-lock.json` is deleted before `npm install`, so its `^1.0.0-beta` ranges are
resolved fresh from the registry; the run then prints `npm ls --depth=0`, which is the list
of versions it proved. (With a lockfile present, `npm install` keeps the pinned versions.)
A push or pull request keeps the lockfile and uses `npm ci`, so a change here is tested
against versions that do not move.

## What it checks

| Target           | Preset   | Store         | Site build | Syndicator | `smoke`       | `post-types` |
| ---------------- | -------- | ------------- | ---------- | ---------- | ------------- | ------------ |
| eleventy-starter | Eleventy | file system   | yes        | none       | 10/10, 1 skip | 13/13        |
| hugo-starter     | Hugo     | file system   | yes        | none       | 10/10, 1 skip | 13/13        |
| jekyll-starter   | Jekyll   | file system   | yes        | none       | 10/10, 1 skip | 13/13        |
| example-config   | Jekyll   | GitHub (stub) | no         | Mastodon   | 7/7, 4 skips  | 6/6, 7 skips |

The last two columns are from a CI run against `@indiekit/indiekit@1.0.0-beta.32` (run
52194939721), not a local one. The three starters have the same shape and differ only in
their generator, which is what the suite relies on.

Each Actions run lists the resolved `@indiekit/*` versions and a pass, fail and skip count
per entry point in its job summary.

`npm run smoke` publishes a note and checks it reached the store and, where there is a
site build, the built page and the index that links it. It checks that `q=config` and
`q=syndicate-to` answer, and that deleting removes the post.

`npm run post-types` publishes one post of each type `q=config` advertises that has a
recipe (article, note, bookmark, like, reply, photo), plus an uploaded image, and checks
each landed and, where there is a site build, was built.

The target is read, not configured: its `indiekit.config.js` says which content store it
uses (a GitHub store is redirected to an in-memory stub, so no repository is written to),
and its `package.json` says whether it has `build` and `serve` scripts.

A skip is one of two kinds, and only the first is benign:

- The target does not have what the check needs: no syndicator, no `build` script, so no
  site to fetch.
- This repository has a gap: a post type Indiekit advertises that `post-types` has no
  recipe for, or one whose `post.path` is in the store root, which the file-system
  observer cannot watch. These can hide an upstream change, so read the skip reasons.

Deleting needs a database, so without `MONGO_URL` that check is skipped; the workflow
always sets it.

## Running it against one repository

Needs Node 24 or later and a MongoDB on `localhost:27017`. `TARGET_DIR` is a checkout of
the target repository, with its dependencies installed (`npm install` in it). Nothing else
needs to be running: the suite starts and stops the Indiekit it tests, and refuses to run
if its ports are taken.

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

## Unit tests

`npm test` runs this repository’s own unit tests. `test/unit/target.mjs` and
`test/unit/indiekit.mjs` need checkouts of the targets beside this repository, in
directories named after the repositories (`eleventy-starter`, `hugo-starter`,
`jekyll-starter`, `example-config`; an `indiekit-` prefix is accepted too). Set
`SMOKE_WORKSPACE` to look somewhere else. `indiekit.mjs` also needs `example-config` with
its dependencies installed. A missing checkout fails with a message that says so.

The workflow runs only `npm run test:portable` (`test/unit/assert.mjs` and
`test/unit/store.mjs`), once, in its own job.

Not covered by any test yet: that `stop()` is safe to call twice, which is what keeps a
double teardown harmless.

[example-config]: https://github.com/getindiekit/example-config
[Eleventy]: https://github.com/getindiekit/eleventy-starter
[Hugo]: https://github.com/getindiekit/hugo-starter
[Jekyll]: https://github.com/getindiekit/jekyll-starter
