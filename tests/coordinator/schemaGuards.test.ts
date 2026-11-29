/**
 * The database refuses, on its own, what the store must never do — tested with RAW SQL as the real worker role (and the real reader role), so that the guarantees
 * do not depend on the TypeScript store being correct. Skipped without a database; mandatory in CI.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { coordinatorHarness, databaseAvailable, type CoordinatorHarness } from "./harness.js";

const available = await databaseAvailable();
const d = describe.skipIf(!available);

d("database-level guards (raw SQL as the worker role)", () => {
  let h: CoordinatorHarness;
  beforeAll(async () => { h = await coordinatorHarness("guards"); });
  afterAll(async () => { await h?.close(); });
  const S = (): string => h.schema;
  const refused = async (sql: string, params: unknown[] = [], pool = (): typeof h.worker => h.worker): Promise<string> => {
    try { await pool().query(sql, params); } catch (e) { return (e as Error).message; }
    throw new Error(`expected the database to refuse: ${sql}`);
  };
  let n = 0;
  const run = async (state?: "AWAITING" | "APPROVED"): Promise<string> => {
    const id = `g${++n}`;
    await h.store.createRun(id);
    if (state !== undefined) await h.store.requestApproval({ runId: id, sensitivity: "ORDINARY" });
    if (state === "APPROVED") await h.store.recordDecision({ runId: id, decisionId: "x", kind: "APPROVE", reviewerId: "alice" });
    return id;
  };

  it("a run starts PENDING at version 0", async () => {
    expect(await refused(`INSERT INTO ${S()}.runs (run_id, state) VALUES ('bad', 'APPROVED')`)).toMatch(/starts PENDING|violates check/);
  });

  it("an illegal transition is refused by the database (PENDING -> APPROVED, PENDING -> DECIDED, terminal -> anything)", async () => {
    const id = await run();
    expect(await refused(`UPDATE ${S()}.runs SET state = 'APPROVED', version = version + 1 WHERE run_id = $1`, [id])).toMatch(/illegal transition PENDING -> APPROVED/);
    const rejected = await run("AWAITING");
    await h.store.recordDecision({ runId: rejected, decisionId: "r", kind: "REJECT", reviewerId: "carol" });
    expect(await refused(`UPDATE ${S()}.runs SET state = 'AWAITING_APPROVAL', outcome = NULL, version = version + 1 WHERE run_id = $1`, [rejected])).toMatch(/illegal transition REJECTED/);
  });

  it("the version must advance by exactly one (no lost update, no skipped version)", async () => {
    const id = await run();
    expect(await refused(`UPDATE ${S()}.runs SET state = 'ABORTED' WHERE run_id = $1`, [id])).toMatch(/must advance by exactly one/);
    expect(await refused(`UPDATE ${S()}.runs SET state = 'ABORTED', version = version + 2 WHERE run_id = $1`, [id])).toMatch(/must advance by exactly one/);
  });

  it("the quorum is enforced: AWAITING -> APPROVED without enough distinct approvals, and a SENSITIVE run with a single approver, are refused", async () => {
    const id = await run("AWAITING");
    expect(await refused(`UPDATE ${S()}.runs SET state = 'APPROVED', version = version + 1 WHERE run_id = $1`, [id])).toMatch(/0 active approval/);
    expect(await refused(`UPDATE ${S()}.runs SET state = 'AWAITING_APPROVAL', required_approvals = 1, sensitivity = 'SENSITIVE', version = version + 1 WHERE run_id = $1`, [await run()])).toMatch(/violates check constraint/);
  });

  it("a REJECTED run needs a recorded, applied refusal: a silent rejection is refused", async () => {
    const id = await run("AWAITING");
    expect(await refused(`UPDATE ${S()}.runs SET state = 'REJECTED', outcome = 'REJECTED', version = version + 1 WHERE run_id = $1`, [id])).toMatch(/without a recorded, applied refusal/);
  });

  it("the approval policy is immutable once requested", async () => {
    const id = await run("AWAITING");
    expect(await refused(`UPDATE ${S()}.runs SET required_approvals = 2, version = version + 1 WHERE run_id = $1`, [id])).toMatch(/policy .* is immutable/);
  });

  it("DECIDED needs a LIVE claim of the stated fencing epoch: no claim, a wrong epoch, an expired lease and a released claim are all refused", async () => {
    const id = await run("APPROVED");
    const attempt = async (epoch: number): Promise<string> => {
      const c = await h.worker.connect();
      try {
        await c.query("BEGIN");
        await c.query(`INSERT INTO ${S()}.outbox (event_id, run_id, kind, payload) VALUES ($2, $1, 'RUN_APPROVED_DECIDED', '{}')`, [id, `e-${id}-${epoch}-${Math.random()}`]);
        await c.query(`UPDATE ${S()}.runs SET state = 'DECIDED', outcome = 'APPROVED', decided_fencing_epoch = ${epoch}, version = version + 1 WHERE run_id = $1`, [id]);
        await c.query("COMMIT");
        return "committed";
      } catch (e) {
        await c.query("ROLLBACK").catch(() => undefined);
        return (e as Error).message;
      } finally { c.release(); }
    };
    expect(await attempt(1)).toMatch(/live claim of fencing epoch 1/); // no claim at all
    const claim = await h.store.claimRun({ runId: id, workerId: "w1", leaseMs: 60_000 });
    expect(await attempt(claim.fencingEpoch + 1)).toMatch(/live claim of fencing epoch 2/); // wrong epoch
    await h.owner.query(`UPDATE ${S()}.claims SET lease_expires_at = clock_timestamp() - interval '1 second' WHERE run_id = $1`, [id]); // owner forces expiry
    expect(await attempt(1)).toMatch(/live claim of fencing epoch 1/); // expired
    const again = await h.store.claimRun({ runId: id, workerId: "w2", leaseMs: 60_000 });
    expect(again.fencingEpoch).toBe(2);
    await h.store.releaseClaim({ runId: id, workerId: "w2", fencingEpoch: 2 });
    expect(await attempt(2)).toMatch(/live claim of fencing epoch 2/); // released
  });

  it("a claim cannot be taken over while live, the epoch advances by exactly one, a released claim stays released, an expired claim cannot be renewed", async () => {
    const id = await run("APPROVED");
    await h.store.claimRun({ runId: id, workerId: "w1", leaseMs: 60_000 });
    expect(await refused(`UPDATE ${S()}.claims SET worker_id = 'thief', fencing_epoch = 2 WHERE run_id = $1`, [id])).toMatch(/live claim cannot be taken over/);
    expect(await refused(`UPDATE ${S()}.claims SET worker_id = 'thief' WHERE run_id = $1`, [id])).toMatch(/keeps its worker/);
    await h.owner.query(`UPDATE ${S()}.claims SET lease_expires_at = clock_timestamp() - interval '1 second' WHERE run_id = $1`, [id]);
    expect(await refused(`UPDATE ${S()}.claims SET fencing_epoch = 5, worker_id = 'x' WHERE run_id = $1`, [id])).toMatch(/exactly one/);
    expect(await refused(`UPDATE ${S()}.claims SET lease_expires_at = clock_timestamp() + interval '1 hour' WHERE run_id = $1`, [id])).toMatch(/cannot be renewed/);
    await h.owner.query(`UPDATE ${S()}.claims SET released = true WHERE run_id = $1`, [id]);
    expect(await refused(`UPDATE ${S()}.claims SET released = false WHERE run_id = $1`, [id])).toMatch(/stays released/);
  });

  it("decisions are append-only and a decision must name the run's real state", async () => {
    const id = await run("AWAITING");
    await h.store.recordDecision({ runId: id, decisionId: "ok", kind: "APPROVE", reviewerId: "alice" });
    expect(await refused(`UPDATE ${S()}.decisions SET kind = 'REJECT' WHERE run_id = $1`, [id])).toMatch(/permission denied/);
    expect(await refused(`DELETE FROM ${S()}.decisions WHERE run_id = $1`, [id])).toMatch(/permission denied/); // privilege: the worker never had it
    expect(await refused(`UPDATE ${S()}.decisions SET kind = 'REJECT' WHERE run_id = $1`, [id], () => h.owner)).toMatch(/UPDATE .* forbidden/); // trigger: not even the owner
    expect(await refused(`DELETE FROM ${S()}.decisions WHERE run_id = $1`, [id], () => h.owner)).toMatch(/DELETE .* forbidden/);
    expect(await refused(`INSERT INTO ${S()}.decisions (run_id, decision_id, kind, reviewer_id, identity_assurance, applied, disposition, state_before, state_after) VALUES ($1, 'lie', 'APPROVE', 'mallory', 'HOST_ASSERTED', true, 'APPLIED', 'PENDING', 'APPROVED')`, [id])).toMatch(/recorded against state PENDING/);
  });

  it("identities are host assertions: the only assurance level the schema accepts says so", async () => {
    const id = await run("AWAITING");
    expect(await refused(`INSERT INTO ${S()}.decisions (run_id, decision_id, kind, reviewer_id, identity_assurance, applied, disposition, state_before, state_after) VALUES ($1, 'au', 'APPROVE', 'alice', 'AUTHENTICATED', true, 'APPLIED', 'AWAITING_APPROVAL', 'AWAITING_APPROVAL')`, [id])).toMatch(/violates check constraint/);
  });

  it("an outbox event is immutable and cannot be deleted; only its delivery status moves, forward", async () => {
    const id = await run("AWAITING");
    await h.store.recordDecision({ runId: id, decisionId: "r", kind: "REJECT", reviewerId: "carol", reason: "no" });
    expect(await refused(`UPDATE ${S()}.outbox SET payload = '{}'::jsonb WHERE run_id = $1`, [id])).toMatch(/permission denied/); // column privilege
    expect(await refused(`UPDATE ${S()}.outbox SET payload = '{}'::jsonb WHERE run_id = $1`, [id], () => h.owner)).toMatch(/immutable/); // trigger, even for the owner
    expect(await refused(`DELETE FROM ${S()}.outbox WHERE run_id = $1`, [id])).toMatch(/permission denied/);
    expect(await refused(`DELETE FROM ${S()}.outbox WHERE run_id = $1`, [id], () => h.owner)).toMatch(/DELETE .* forbidden/);
    await h.worker.query(`UPDATE ${S()}.outbox SET status = 'DISPATCHED', dispatched_at = now() WHERE run_id = $1`, [id]);
    expect(await refused(`UPDATE ${S()}.outbox SET status = 'PENDING', dispatched_at = NULL WHERE run_id = $1`, [id])).toMatch(/violates check|stays dispatched/);
  });

  it("run and outbox are paired AT COMMIT: a decided/rejected run without its event, and an event for a run that is not decided, both fail the transaction", async () => {
    const id = await run("AWAITING");
    const c = await h.worker.connect();
    try {
      await c.query("BEGIN");
      await c.query(`INSERT INTO ${S()}.decisions (run_id, decision_id, kind, reviewer_id, identity_assurance, applied, disposition, state_before, state_after) VALUES ($1, 'r', 'REJECT', 'carol', 'HOST_ASSERTED', true, 'APPLIED', 'AWAITING_APPROVAL', 'REJECTED')`, [id]);
      await c.query(`UPDATE ${S()}.runs SET state = 'REJECTED', outcome = 'REJECTED', version = version + 1 WHERE run_id = $1`, [id]);
      await expect(c.query("COMMIT")).rejects.toThrow(/without its matching outbox event/);
    } finally { await c.query("ROLLBACK").catch(() => undefined); c.release(); }
    expect((await h.store.getRun(id))?.state).toBe("AWAITING_APPROVAL");
    const other = await run("AWAITING");
    const c2 = await h.worker.connect();
    try {
      await c2.query("BEGIN");
      await c2.query(`INSERT INTO ${S()}.outbox (event_id, run_id, kind, payload) VALUES ('orphan', $1, 'RUN_REJECTED', '{}')`, [other]);
      await expect(c2.query("COMMIT")).rejects.toThrow(/outbox event for run/);
    } finally { await c2.query("ROLLBACK").catch(() => undefined); c2.release(); }
    expect(await h.store.getOutbox(other)).toBeUndefined();
  });

  it("TRUNCATE is refused on every table, even for the owner", async () => {
    for (const t of ["runs", "decisions", "claims", "outbox"]) expect(await refused(`TRUNCATE ${S()}.${t} CASCADE`, [], () => h.owner)).toMatch(/TRUNCATE .* forbidden/);
  });

  it("privileges are real: the worker cannot DELETE, TRUNCATE, create objects, or touch the Authority journal; the reader cannot write at all", async () => {
    await h.owner.query(`CREATE TABLE IF NOT EXISTS ${S()}.authority_events_stand_in (x int)`); // a table of the owner in the same schema: the worker was never granted it
    expect(await refused(`SELECT * FROM ${S()}.authority_events_stand_in`)).toMatch(/permission denied/);
    expect(await refused(`DELETE FROM ${S()}.runs`)).toMatch(/permission denied/);
    expect(await refused(`TRUNCATE ${S()}.runs`)).toMatch(/permission denied/);
    expect(await refused(`CREATE TABLE ${S()}.evil (x int)`)).toMatch(/permission denied/);
    expect(await refused(`DROP TABLE ${S()}.runs`)).toMatch(/must be owner/);
    expect(await refused(`ALTER TABLE ${S()}.runs DISABLE TRIGGER ALL`)).toMatch(/must be owner/);
    expect(await refused(`UPDATE ${S()}.decisions SET reason = 'x'`)).toMatch(/permission denied/);
    expect(await refused(`INSERT INTO ${S()}.runs (run_id, state) VALUES ('r-reader', 'PENDING')`, [], () => h.reader)).toMatch(/permission denied/);
    expect(await refused(`UPDATE ${S()}.runs SET version = version + 1`, [], () => h.reader)).toMatch(/permission denied/);
    expect((await h.reader.query(`SELECT count(*)::int AS n FROM ${S()}.runs`)).rows[0].n).toBeGreaterThan(0); // the reader can read
    // the real Authority journal (public.authority_events if it exists in this database, or any other schema's) is outside the grants of both roles
    const journal = await h.owner.query(`SELECT table_schema FROM information_schema.tables WHERE table_name = 'authority_events' LIMIT 1`);
    if (journal.rows[0] !== undefined) expect(await refused(`SELECT 1 FROM ${journal.rows[0].table_schema}.authority_events`)).toMatch(/permission denied/);
  });

  it("the schema name is validated (nothing is ever interpolated unchecked)", async () => {
    const { CoordinatorStore } = await import("../../src/coordinator/index.js");
    expect(() => new CoordinatorStore(h.worker, { schema: "x; DROP SCHEMA public" })).toThrow(/invalid schema name/);
  });
});
