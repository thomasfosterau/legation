#!/usr/bin/env node
/**
 * Enforces the per-rule lint warning budgets in lint-baseline.json (#993).
 *
 * Runs `vp lint --format json`, counts warnings per rule, and fails when any
 * rule's count exceeds its baseline entry. A rule under its baseline prints a
 * reminder to lower the entry, so fixes ratchet the budget down.
 *
 * Rules at `error` never appear here: a single site fails `vp check` itself.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const baseline = JSON.parse(
  readFileSync(new URL("../lint-baseline.json", import.meta.url), "utf8")
);

let output;
try {
  output = execFileSync("vp", ["lint", "--format", "json"], {
    cwd: root,
    encoding: "utf8",
    stdio: ["pipe", "pipe", "pipe"],
    maxBuffer: 64 * 1024 * 1024,
  });
} catch (error) {
  // vp lint exits non-zero when there are errors; the JSON is still on stdout.
  if (error.stdout) {
    output = error.stdout;
  } else {
    console.error("lint-baseline-check: vp lint failed to run:", error.message);
    process.exit(2);
  }
}

let report;
try {
  report = JSON.parse(output);
} catch {
  console.error("lint-baseline-check: could not parse vp lint JSON output");
  process.exit(2);
}

const counts = {};
for (const diagnostic of report.diagnostics ?? []) {
  if (diagnostic.severity !== "warning") continue;
  const rule = diagnostic.code.replace("(", "/").replace(")", "");
  counts[rule] = (counts[rule] ?? 0) + 1;
}

let failed = false;

for (const [rule, baselineCount] of Object.entries(baseline)) {
  const count = counts[rule] ?? 0;
  if (count > baselineCount) {
    console.error(
      `lint-baseline-check: ${rule} has ${count} warnings, baseline allows ${baselineCount}. ` +
        `Fix the new sites or, if they are intentional, raise the baseline entry.`
    );
    failed = true;
  } else if (count < baselineCount) {
    console.log(
      `lint-baseline-check: ${rule} is at ${count}, baseline ${baselineCount} — lower the entry.`
    );
  }
  delete counts[rule];
}

for (const [rule, count] of Object.entries(counts)) {
  console.error(
    `lint-baseline-check: ${rule} has ${count} warnings but no baseline entry. ` +
      `Add one to lint-baseline.json, or fix the sites and promote the rule to error.`
  );
  failed = true;
}

if (failed) process.exit(1);
console.log("lint-baseline-check: all per-rule warning counts within baseline.");
