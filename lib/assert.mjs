import process from "node:process";

/**
 * One reporting style for every check the suite makes. `log` is injectable so
 * the unit tests can read what was printed without capturing stdout.
 * @param {object} [options] - Options
 * @param {Function} [options.log] - Where a line goes
 * @param {Function} [options.exit] - How the run ends, injectable for tests
 * @returns {object} check, step, skip, counts and done
 */
export const reporter = ({
  log = console.log,
  exit = process.exit,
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

  const done = () => {
    // A run where nothing was recorded is a false green, not a pass. A run of
    // only skips is legitimate and stays green.
    if (passed + failed + skipped === 0) {
      log("\nno assertions ran");
      exit(1);
      return;
    }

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
