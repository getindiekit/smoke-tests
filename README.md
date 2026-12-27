# smoke-tests

CI for Indiekit’s published examples: [example-config] and the [Eleventy], [Hugo] and
[Jekyll] starters. It is not a template; don’t clone it to start a site.

Each week, and on every push here, the workflow checks out one of those repositories,
installs it and publishes through it. On a scheduled or dispatched run the install is
`npm install`, which resolves the target’s own `^1.0.0-beta` ranges from the registry, so
a bad release of a published package fails here. A push or pull request uses `npm ci`
against the target’s lockfile instead.

## What it checks

- `npm run smoke` publishes a note, checks it reached the content store and, if the target
  builds a site, the built page, then deletes it.
- `npm run post-types` publishes one post of each type the running Indiekit advertises
  (`q=config`).

The target is read, not configured: its `indiekit.config.js` says which content store it
uses (a GitHub store is redirected to an in-memory stub, so no repository is written to),
and its `package.json` says whether it has `build` and `serve` scripts.

A skip means the target does not declare what the check needs: no syndicator, no site
build. Deleting needs a database, so without `MONGO_URL` that check is skipped; the
workflow always sets it.

Tallies from local runs:

| Target           | `npm run smoke` | `npm run post-types` |
| ---------------- | --------------- | -------------------- |
| eleventy-starter | 10/10, 1 skip   | 13/13, 0 skips       |
| example-config   | 7/7, 4 skips    | 6/6, 7 skips         |

The Hugo and Jekyll starters run in the workflow; no tally is recorded here.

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
