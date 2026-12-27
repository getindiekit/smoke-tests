import assert from "node:assert/strict";
import { createServer } from "node:http";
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
