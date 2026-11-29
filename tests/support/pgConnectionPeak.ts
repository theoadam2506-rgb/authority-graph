/**
 * Vitest globalSetup: measures the PEAK number of connections to the test database while the test files run (they run in parallel against one server, default
 * max_connections = 100), writes it to a report, and — when PG_PEAK_LIMIT is set — FAILS the run if the peak is above the limit.
 *
 *   PG_PEAK_LIMIT   the highest peak accepted (CI: 80). Unset: the sampler does not run (no cost for a local run).
 *   PG_PEAK_REPORT  where the JSON report is written (default: ./pg-connection-peak.json).
 *
 * The peak is SAMPLED (every 25 ms, one dedicated connection that is itself subtracted): a spike shorter than the interval can be missed, so the number is a lower bound and the limit
 * keeps a margin below max_connections. It decides nothing about concurrency: a test keeps all its callers, only the connection count is observed. No retry, nothing is masked.
 */
import { Client } from "pg";

const INTERVAL_MS = 25;

export default async function setup(): Promise<(() => Promise<void>) | undefined> {
  const limitText = process.env.PG_PEAK_LIMIT;
  if (limitText === undefined || limitText === "") return undefined;
  const limit = Number(limitText);
  if (!Number.isInteger(limit) || limit < 1) throw new Error(`PG_PEAK_LIMIT must be a positive integer (got ${JSON.stringify(limitText)})`);
  const url = process.env.TEST_DATABASE_URL ?? "postgresql://postgres:postgres@127.0.0.1:5432/authority_graph_test";
  const probe = new Client({ connectionString: url, connectionTimeoutMillis: 2000 });
  try {
    await probe.connect();
  } catch {
    // No database: the PostgreSQL tests are skipped (and the CI report guard fails the job for that reason); nothing to measure.
    await probe.end().catch(() => undefined);
    return undefined;
  }
  probe.on("error", () => undefined);
  let peak = 0;
  let samples = 0;
  let busy = false;
  const timer = setInterval(() => {
    if (busy) return;
    busy = true;
    probe.query<{ n: number }>("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database()").then(
      (r) => { samples += 1; peak = Math.max(peak, (r.rows[0]?.n ?? 1) - 1); busy = false; },
      () => { busy = false; },
    );
  }, INTERVAL_MS);
  return async () => {
    clearInterval(timer);
    await probe.end().catch(() => undefined);
    const report = { peak_connections: peak, limit, samples, interval_ms: INTERVAL_MS, ok: peak <= limit };
    const { writeFileSync } = await import("node:fs");
    writeFileSync(process.env.PG_PEAK_REPORT ?? "pg-connection-peak.json", `${JSON.stringify(report)}\n`);
    // eslint-disable-next-line no-console
    console.info(`[pg-connection-peak] peak=${peak} limit=${limit} samples=${samples}`);
    if (peak > limit) throw new Error(`The test run reached ${peak} simultaneous connections to the test database (limit ${limit}, server max_connections is typically 100): shrink a test's pools or close them sooner. See docs/v1/PG_UNSTABLE_TESTS.md.`);
  };
}
