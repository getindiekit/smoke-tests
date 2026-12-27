import assert from "node:assert/strict";
import { test } from "node:test";

import { reporter } from "../../lib/assert.mjs";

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
