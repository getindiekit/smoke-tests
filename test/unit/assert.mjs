import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";
import { test } from "node:test";

import { poll, reporter } from "../../lib/assert.mjs";

test("check records a pass and a failure", () => {
  const r = reporter({ log: () => {} });
  r.check("one", true);
  r.check("two", false, "because");
  assert.equal(r.counts().passed, 1);
  assert.equal(r.counts().failed, 1);
  assert.equal(r.counts().skipped, 0);
});

test("step turns a thrown error into a failure for that name", async () => {
  const lines = [];
  const r = reporter({ log: (line) => lines.push(line) });
  await r.step("risky", () => {
    throw new Error("boom");
  });
  assert.equal(r.counts().failed, 1);
  assert.match(lines.join("\n"), /FAIL risky — boom/);
});

test("step that throws does not abort the process", async () => {
  const r = reporter({ log: () => {} });
  await r.step("risky", () => {
    throw new Error("boom");
  });
  r.check("after", true);
  assert.equal(r.counts().passed, 1);
});

test("skip is counted separately and never fails the run", () => {
  const lines = [];
  const r = reporter({ log: (line) => lines.push(line) });
  r.skip("photo", "no recipe for this type");
  assert.equal(r.counts().skipped, 1);
  assert.equal(r.counts().failed, 0);
  assert.match(lines.join("\n"), /skip photo — no recipe for this type/);
});

const serve = async (handler) => {
  const server = createServer(handler);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { server, url: `http://127.0.0.1:${server.address().port}/` };
};

test("poll returns the response once the wanted status appears", async () => {
  let requests = 0;
  const { server, url } = await serve((request, response) => {
    requests++;
    response.statusCode = requests === 1 ? 404 : 200;
    response.end();
  });
  try {
    const response = await poll(url, 200, 5000);
    assert.equal(response.status, 200);
    assert.ok(requests >= 2);
  } finally {
    server.close();
  }
});

test("poll throws on timeout, naming the last status seen", async () => {
  const { server, url } = await serve((request, response) => {
    response.statusCode = 404;
    response.end();
  });
  try {
    await assert.rejects(
      poll(url, 200, 300),
      /never returned 200 \(last was 404\)/,
    );
  } finally {
    server.close();
  }
});

const freePort = async () => {
  const { server } = await serve(() => {});
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
};

test("poll keeps retrying through connection errors until the deadline", async () => {
  const url = `http://127.0.0.1:${await freePort()}/`;
  const started = Date.now();
  await assert.rejects(poll(url, 200, 600), (error) => {
    assert.ok(error.message.includes(url));
    assert.match(error.message, /never returned 200 \(last was /);
    assert.match(error.message, /ECONNREFUSED|fetch failed/);
    return true;
  });
  assert.ok(Date.now() - started >= 500);
});

test("poll recovers when a listener appears after connections were refused", async () => {
  const port = await freePort();
  let server;
  const timer = setTimeout(() => {
    server = createServer((request, response) => response.end()).listen(
      port,
      "127.0.0.1",
    );
  }, 300);
  try {
    const response = await poll(`http://127.0.0.1:${port}/`, 200, 5000);
    assert.equal(response.status, 200);
  } finally {
    clearTimeout(timer);
    server?.close();
  }
});

test("done exits 1 when nothing was recorded", () => {
  const lines = [];
  let code;
  const r = reporter({ log: (l) => lines.push(l), exit: (c) => (code = c) });
  r.done();
  assert.equal(code, 1);
  assert.match(lines.join("\n"), /no assertions ran/);
});

test("done exits 0 when the run is entirely skips", () => {
  let code;
  const r = reporter({ log: () => {}, exit: (c) => (code = c) });
  r.skip("photo", "no recipe");
  r.done();
  assert.equal(code, 0);
});

const withSummaryEnv = (value, fn) => {
  const before = process.env.GITHUB_STEP_SUMMARY;
  if (value === undefined) delete process.env.GITHUB_STEP_SUMMARY;
  else process.env.GITHUB_STEP_SUMMARY = value;
  try {
    fn();
  } finally {
    if (before === undefined) delete process.env.GITHUB_STEP_SUMMARY;
    else process.env.GITHUB_STEP_SUMMARY = before;
  }
};

const summaryReporter = (exit = () => {}) =>
  reporter({
    log: () => {},
    exit,
    summary: { target: "demo-starter", script: "smoke" },
  });

test("done appends one summary row when GITHUB_STEP_SUMMARY is set", () => {
  const file = path.join(mkdtempSync(path.join(tmpdir(), "summary-")), "s.md");
  withSummaryEnv(file, () => {
    const r = summaryReporter();
    r.check("a", true);
    r.check("b", false);
    r.skip("c", "why");
    r.done();
  });
  assert.equal(
    readFileSync(file, "utf8"),
    "| demo-starter | smoke | FAIL | 1 | 1 | 1 |\n",
  );
});

test("done writes nothing when GITHUB_STEP_SUMMARY is unset, and exits as before", () => {
  const codes = [];
  withSummaryEnv(undefined, () => {
    const r = summaryReporter((code) => codes.push(code));
    r.check("a", true);
    r.done();
  });
  // An unguarded append to an undefined path would throw before exit.
  assert.deepEqual(codes, [0]);
});
