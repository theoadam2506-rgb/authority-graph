#!/usr/bin/env node
/**
 * Guard for the PostgreSQL CI job: reads a Vitest JSON report and fails
 * unless every PostgreSQL test actually ran and passed.
 *
 * Why this exists: the PostgreSQL test files use `describe.skipIf(...)` when
 * no database is reachable. In that case Vitest exits with code 0 and reports
 * `"success": true` with every test pending, so a job that only checks the
 * exit code would be green without running a single PostgreSQL test.
 *
 * Usage: node scripts/check-postgres-report.mjs <vitest-json-report>
 *        node scripts/check-postgres-report.mjs --list-required
 *
 * Plain Node, no dependency. The report shape it reads is the one produced by
 * Vitest's built-in `json` reporter (checked against Vitest 2.1.9).
 */
import { readFileSync } from "node:fs";

/**
 * Floor on the number of passed PostgreSQL tests: the count of the thirty-two
 * required suites below (3 + 15 + 14 + 21 + 2 + 28 + 1 + 8 + 9 + 13 + 2 + 8 + 3 + 14 + 13 = 154, plus the seventeen coordinator suites: 30 + 16 + 10 + 13 + 17 + 7 + 3 + 18 + 58 + 2 + 9 + 19 + 7 + 9 + 6 + 20 + 12 = 256, plus the six dispatcher D1 suites: 8 + 28 + 5 + 10 + 35 + 17 + 15 = 118: 154 + 256 + 118 = 528). Raised from 30
 * when the five redemption and proof suites were added to the job: the guard
 * used to require only the first three files, so dropping any of the later five
 * from the CI command went unnoticed. New tests may raise the real count;
 * `numPassedTests === numTotalTests` covers them. Never lower this floor
 * silently.
 */
const MIN_PASSED_TESTS = 528;

/**
 * The test files the PostgreSQL job must run, relative to the repository root.
 * This list must equal the files named by the "Run the PostgreSQL tests" step of
 * `.github/workflows/ci.yml`; a test (tests/scripts/check-postgres-report.test.ts)
 * fails when they differ, and `--list-required` prints it for that purpose.
 */
const REQUIRED_TEST_FILES = [
  "tests/storage/postgresEventStore.test.ts",
  "tests/storage/postgresCapabilityIssuanceTransaction.test.ts",
  "tests/storage/postgresAppendOnlyBoundary.test.ts",
  "tests/storage/postgresCapabilityRedemptionTransaction.test.ts",
  "tests/storage/postgresRedemptionProcesses.test.ts",
  "tests/storage/postgresRedemptionReview.test.ts",
  "tests/storage/postgresJournalHash.test.ts",
  "tests/redemption/redemptionContract.postgres.test.ts",
  "tests/sdk/authority.postgres.test.ts",
  "tests/storage/postgresTicketPerAction.test.ts",
  "tests/engine/o1Backends.test.ts",
  "tests/sdk/o2Backends.test.ts",
  "tests/engine/b1Backends.test.ts",
  "tests/storage/postgresIsolation.test.ts",
  "tests/sdk/d1SingleSnapshot.test.ts",
  "tests/coordinator/transitions.test.ts",
  "tests/coordinator/schemaGuards.test.ts",
  "tests/coordinator/outbox.test.ts",
  "tests/coordinator/fencing.test.ts",
  "tests/coordinator/commitLoss.test.ts",
  "tests/coordinator/processes.test.ts",
  "tests/coordinator/isolation.test.ts",
  "tests/coordinator/exploits.test.ts",
  "tests/coordinator/install.test.ts",
  "tests/coordinator/isolationFencing.test.ts",
  "tests/coordinator/deliveryStates.test.ts",
  "tests/coordinator/deadlines.test.ts",
  "tests/coordinator/killers.test.ts",
  "tests/coordinator/auditBlindSpots.test.ts",
  "tests/dispatcher/ids.test.ts",
  "tests/dispatcher/sqlContract.test.ts",
  "tests/dispatcher/transitions.test.ts",
  "tests/dispatcher/hostileRoles.test.ts",
  "tests/dispatcher/install.test.ts",
  "tests/dispatcher/killers.test.ts",
  "tests/dispatcher/attempts.test.ts",
  "tests/coordinator/policyDifferential.test.ts",
  "tests/coordinator/policy.test.ts",
  "tests/coordinator/dispatchSafety.test.ts",
];

const COUNT_FIELDS = ["numTotalTests", "numPassedTests", "numFailedTests", "numPendingTests", "numTodoTests"];

function toPosix(p) {
  return p.replaceAll("\\", "/");
}

/**
 * Pure check of an already-parsed report. Returns the list of violations
 * (empty when the report is acceptable).
 */
function checkReport(report) {
  if (report === null || typeof report !== "object" || Array.isArray(report)) {
    return ["the report is not a JSON object: this is not a Vitest JSON report"];
  }

  const errors = [];
  const missingCounts = COUNT_FIELDS.filter((field) => !Number.isInteger(report[field]));
  if (missingCounts.length > 0) {
    errors.push(`the report is incomplete: missing or non-integer field(s) ${missingCounts.join(", ")}`);
  }
  if (!Array.isArray(report.testResults)) {
    errors.push("the report is incomplete: missing `testResults` array");
  }
  if (errors.length > 0) {
    return errors;
  }

  const { numTotalTests, numPassedTests, numFailedTests, numPendingTests, numTodoTests } = report;

  if (numFailedTests !== 0) {
    errors.push(`${numFailedTests} PostgreSQL test(s) failed (numFailedTests = ${numFailedTests}, expected 0)`);
  }
  if (numPendingTests !== 0) {
    errors.push(
      numPassedTests === 0
        ? `PostgreSQL tests were skipped: the database was not reachable from the job (numPendingTests = ${numPendingTests}, numPassedTests = 0). Check the postgres service, its health check and TEST_DATABASE_URL.`
        : `${numPendingTests} PostgreSQL test(s) were skipped or pending (numPendingTests = ${numPendingTests}, expected 0)`,
    );
  }
  if (numTodoTests !== 0) {
    errors.push(`${numTodoTests} PostgreSQL test(s) are marked todo (numTodoTests = ${numTodoTests}, expected 0)`);
  }
  if (numPassedTests < MIN_PASSED_TESTS) {
    errors.push(`only ${numPassedTests} PostgreSQL test(s) passed, expected at least ${MIN_PASSED_TESTS}`);
  }
  if (numPassedTests !== numTotalTests) {
    errors.push(`not every collected test passed: numPassedTests = ${numPassedTests}, numTotalTests = ${numTotalTests}`);
  }

  for (const required of REQUIRED_TEST_FILES) {
    const fileResult = report.testResults.find(
      (r) => r !== null && typeof r === "object" && typeof r.name === "string" && (toPosix(r.name) === required || toPosix(r.name).endsWith(`/${required}`)),
    );
    if (fileResult === undefined) {
      errors.push(`${required} does not appear in testResults: the file was not run`);
      continue;
    }
    if (fileResult.status === "failed") {
      const message = typeof fileResult.message === "string" && fileResult.message !== "" ? `: ${fileResult.message}` : "";
      errors.push(`${required} failed as a file${message}`);
    }
    // A file-level "passed" status is not enough: Vitest reports it for a
    // fully skipped file too. Require at least one assertion that passed.
    const assertions = Array.isArray(fileResult.assertionResults) ? fileResult.assertionResults : [];
    const passed = assertions.filter((a) => a !== null && typeof a === "object" && a.status === "passed").length;
    if (passed === 0) {
      const statuses = [...new Set(assertions.map((a) => a?.status))].join(", ") || "no assertions";
      errors.push(`${required} has no passed test (assertion statuses: ${statuses})`);
    }
  }

  return errors;
}

/** Reads, parses and checks a report file. Returns the list of violations. */
function checkReportFile(reportPath) {
  let raw;
  try {
    raw = readFileSync(reportPath, "utf8");
  } catch (err) {
    const reason = err !== null && typeof err === "object" && "code" in err && err.code === "ENOENT" ? "file not found" : String(err);
    return [`the report ${reportPath} is missing (${reason}): Vitest did not write it, or the test step did not run`];
  }
  let report;
  try {
    report = JSON.parse(raw);
  } catch (err) {
    return [`the report ${reportPath} is not valid JSON (${err instanceof Error ? err.message : String(err)})`];
  }
  return checkReport(report);
}

function main(argv) {
  if (argv.length === 1 && argv[0] === "--list-required") {
    process.stdout.write(`${REQUIRED_TEST_FILES.join("\n")}\n`);
    return 0;
  }
  const reportPath = argv[0];
  if (reportPath === undefined || argv.length !== 1) {
    process.stderr.write("usage: node scripts/check-postgres-report.mjs <vitest-json-report> | --list-required\n");
    return 2;
  }
  const errors = checkReportFile(reportPath);
  if (errors.length > 0) {
    process.stderr.write(`PostgreSQL report check FAILED (${reportPath}):\n`);
    for (const error of errors) {
      process.stderr.write(`  - ${error}\n`);
    }
    return 1;
  }
  const report = JSON.parse(readFileSync(reportPath, "utf8"));
  process.stdout.write(
    `PostgreSQL report check passed: ${report.numPassedTests}/${report.numTotalTests} tests passed, 0 failed, 0 skipped, 0 todo, in ${REQUIRED_TEST_FILES.length} required files.\n`,
  );
  return 0;
}

process.exitCode = main(process.argv.slice(2));
