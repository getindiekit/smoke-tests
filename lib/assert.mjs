import { appendFileSync } from "node:fs";
import process from "node:process";

/**
 * One reporting style for every check the suite makes. `log` is injectable so
 * the unit tests can read what was printed without capturing stdout.
 * @param {object} [options] - Options
 * @param {Function} [options.log] - Where a line goes
 * @param {Function} [options.exit] - How the run ends, injectable for tests
 * @param {object} [options.summary] - Who is reporting, as `{ target, script }`;
 *   without it nothing is written to the job summary
 *   The row goes to the file named by `GITHUB_STEP_SUMMARY`, read when the run
 *   ends; when that is not set nothing is written.
 * @returns {object} check, step, skip, counts and done
 */
export const reporter = ({
  log = console.log,
  exit = process.exit,
  summary,
} = {}) => {
  let passed = 0;
  let failed = 0;
  let skipped = 0;

  const check = (name, ok, detail = "") => {
    if (ok) passed++;
    else failed++;
    log(`${ok ? "ok  " : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
  };

  /** Run an assertion step; a thrown error (bad fetch, poll timeout, missing
   * upstream value) becomes a FAIL for `name` instead of crashing the run. */
  const step = async (name, fn) => {
    try {
      await fn();
    } catch (error) {
      check(name, false, error.message);
    }
  };

  /** A check that could not be made, with the reason. Counted and printed, but
   * never a failure: an advertised post type nobody has written a recipe for
   * must be visible without turning the watchdog red. */
  const skip = (name, why) => {
    skipped++;
    log(`skip ${name} — ${why}`);
  };

  const counts = () => ({ passed, failed, skipped });

  /** One row of the job summary's table. The header is written once by the
   * workflow, so the rows of both entry points line up in a single table.
   * Synchronous, because `done` exits straight afterwards. */
  const writeSummary = () => {
    const summaryFile = process.env.GITHUB_STEP_SUMMARY;
    if (!summary || !summaryFile) return;
    const verdict = failed === 0 ? "pass" : "FAIL";
    appendFileSync(
      summaryFile,
      `| ${summary.target} | ${summary.script} | ${verdict} | ${passed} | ${failed} | ${skipped} |\n`,
    );
  };

  const done = () => {
    // A run where nothing was recorded is a false green, not a pass. A run of
    // only skips is legitimate and stays green.
    if (passed + failed + skipped === 0) {
      log("\nno assertions ran");
      exit(1);
      return;
    }

    writeSummary();
    const total = passed + failed;
    const note = skipped ? `, ${skipped} skipped` : "";
    log(`\n${passed}/${total} assertions passed${note}`);
    exit(failed === 0 ? 0 : 1);
  };

  return { check, step, skip, counts, done };
};

/**
 * Poll a URL until it returns the wanted status, following redirects.
 * @param {string} url - URL to poll
 * @param {number} want - Status to wait for
 * @param {number} [timeoutMs] - Give up after this long
 * @returns {Promise<Response>} The response with the wanted status
 */
export const poll = async (url, want, timeoutMs = 20_000) => {
  const deadline = Date.now() + timeoutMs;
  let last = "0";
  while (Date.now() < deadline) {
    try {
      // Each request gets the time left, so a hung connection cannot outlast
      // the deadline.
      const response = await fetch(url, {
        redirect: "follow",
        signal: AbortSignal.timeout(Math.max(deadline - Date.now(), 1)),
      });
      if (response.status === want) return response;
      last = String(response.status);
    } catch (error) {
      // Refused or reset connections are what poll exists to wait through.
      last = error.cause?.code ?? error.message;
    }

    await new Promise((resolve) => setTimeout(resolve, 500));
  }

  throw new Error(`${url} never returned ${want} (last was ${last})`);
};
