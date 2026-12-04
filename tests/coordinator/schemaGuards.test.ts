/**
 * SECOND LAYER. The functions are the only way in for the application roles (exploits.test.ts proves it); the row triggers and CHECK constraints below re-check the structure against a mistake
 * on the OWNER side. They are exercised with raw SQL as the cluster superuser (triggers fire for a superuser unless session_replication_role = replica), so the guarantees do not depend on the
 * functions being right. Skipped without a database; mandatory in CI.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { REQUESTER, approvedRun, awaitingRun, coordinatorHarness, databaseAvailable, identity, type CoordinatorHarness } from "./harness.js";

const available = await databaseAvailable();
const d = describe.skipIf(!available);

d("structural guards (raw SQL as the administrator)", () => {
  let h: CoordinatorHarness;
  beforeAll(async () => { h = await coordinatorHarness("guards"); });
  afterAll(async () => { await h?.close(); });
  const S = (): string => h.schema;
  const refused = async (sql: string, params: unknown[] = []): Promise<string> => {
    try { await h.owner.query(sql, params); } catch (e) { return (e as Error).message; }
    throw new Error(`expected the database to refuse: ${sql}`);
  };
  /** Runs several statements in one transaction, then COMMIT; returns the message of the first failure ("committed" if none). */
  const tx = async (statements: [string, unknown[]?][]): Promise<string> => {
    const c = await h.owner.connect();
    try {
      await c.query("BEGIN");
      for (const [sql, params] of statements) await c.query(sql, params ?? []);
      await c.query("COMMIT");
      return "committed";
    } catch (e) { await c.query("ROLLBACK").catch(() => undefined); return (e as Error).message; } finally { c.release(); }
  };
  let n = 0;
  const run = async (state?: "AWAITING" | "APPROVED"): Promise<string> => {
    const id = `g${++n}`;
    if (state === undefined) await h.store.createRun({ runId: id, requestedBy: REQUESTER });
    else if (state === "AWAITING") await awaitingRun(h, id);
    else await approvedRun(h, id);
    return id;
  };

  it("a run starts PENDING at version 0, with a valid requester and id", async () => {
    expect(await refused(`INSERT INTO ${S()}.runs (run_id, requested_by, state) VALUES ('bad1', 'requester1', 'APPROVED')`)).toMatch(/starts PENDING/);
    expect(await refused(`INSERT INTO ${S()}.runs (run_id, requested_by, state) VALUES ('bad 2', 'requester1', 'PENDING')`)).toMatch(/violates check/);
    expect(await refused(`INSERT INTO ${S()}.runs (run_id, requested_by, state) VALUES ('bad3', 'Requester', 'PENDING')`)).toMatch(/violates check/);
  });

  it("an illegal transition is refused (PENDING -> APPROVED, PENDING -> DECIDED, terminal -> anything)", async () => {
    const id = await run();
    expect(await refused(`UPDATE ${S()}.runs SET state = 'APPROVED', version = version + 1 WHERE run_id = $1`, [id])).toMatch(/illegal transition PENDING -> APPROVED/);
    const rejected = await run("AWAITING");
    await h.store.recordDecision({ runId: rejected, decisionId: "r", kind: "REJECT", reviewerId: "carol" });
    expect(await refused(`UPDATE ${S()}.runs SET state = 'AWAITING_APPROVAL', outcome = NULL, version = version + 1 WHERE run_id = $1`, [rejected])).toMatch(/illegal transition REJECTED/);
  });

  it("the version must advance by exactly one (no lost update, no skipped version)", async () => {
    const id = await run();
    expect(await refused(`UPDATE ${S()}.runs SET state = 'ABORTED', aborted_by = 'x' WHERE run_id = $1`, [id])).toMatch(/must advance by exactly one/);
    expect(await refused(`UPDATE ${S()}.runs SET state = 'ABORTED', aborted_by = 'x', version = version + 2 WHERE run_id = $1`, [id])).toMatch(/must advance by exactly one/);
  });

  it("the quorum is enforced: AWAITING -> APPROVED without enough distinct approvals, and a SENSITIVE run with a single approver, are refused", async () => {
    const id = await run("AWAITING");
    expect(await refused(`UPDATE ${S()}.runs SET state = 'APPROVED', version = version + 1 WHERE run_id = $1`, [id])).toMatch(/0 active approval/);
    expect(await refused(`UPDATE ${S()}.runs SET state = 'AWAITING_APPROVAL', required_approvals = 1, sensitivity = 'SENSITIVE', action_digest = repeat('a', 64), version = version + 1 WHERE run_id = $1`, [await run()])).toMatch(/runs_check|violates check constraint/); // with every other column valid, ONLY the SENSITIVE => 2 rule can refuse this
    expect(await refused(`UPDATE ${S()}.runs SET state = 'AWAITING_APPROVAL', required_approvals = 1, sensitivity = 'ORDINARY', version = version + 1 WHERE run_id = $1`, [await run()])).toMatch(/violates check constraint/); // and without a digest nothing can be awaiting
  });

  it("a REJECTED run needs a recorded, applied refusal: a silent rejection is refused", async () => {
    const id = await run("AWAITING");
    expect(await refused(`UPDATE ${S()}.runs SET state = 'REJECTED', outcome = 'REJECTED', version = version + 1 WHERE run_id = $1`, [id])).toMatch(/without a recorded, applied refusal/);
  });

  it("the approval policy and the requester are immutable once set", async () => {
    const id = await run("AWAITING");
    expect(await refused(`UPDATE ${S()}.runs SET required_approvals = 2, version = version + 1 WHERE run_id = $1`, [id])).toMatch(/immutable/);
    expect(await refused(`UPDATE ${S()}.runs SET requested_by = 'someone', version = version + 1 WHERE run_id = $1`, [id])).toMatch(/immutable/);
  });

  it("DECIDED needs a LIVE claim of the stated fencing epoch: no claim, a wrong epoch, an expired lease and a released claim are all refused", async () => {
    const id = await run("APPROVED");
    const attempt = async (epoch: number): Promise<string> => tx([
      [`INSERT INTO ${S()}.outbox (event_id, run_id, kind, payload) VALUES ($2, $1, 'RUN_APPROVED_DECIDED', '{}')`, [id, `e-${id}-${epoch}-${Math.random()}`]],
      [`UPDATE ${S()}.runs SET state = 'DECIDED', outcome = 'APPROVED', decided_fencing_epoch = ${epoch}, version = version + 1 WHERE run_id = $1`, [id]],
    ]);
    expect(await attempt(1)).toMatch(/claim expired or was released/); // no claim at all
    {
      // the BEFORE-UPDATE guard refuses at the STATEMENT, not only the deferred trigger at COMMIT (two layers: this pins the first)
      const c = await h.owner.connect();
      try {
        await c.query("BEGIN");
        await c.query(`INSERT INTO ${S()}.outbox (event_id, run_id, kind, payload) VALUES ($2, $1, 'RUN_APPROVED_DECIDED', '{}')`, [id, `e-${id}-stmt`]);
        const r = await c.query(`UPDATE ${S()}.runs SET state = 'DECIDED', outcome = 'APPROVED', decided_fencing_epoch = 1, version = version + 1 WHERE run_id = $1`, [id]).then(() => "accepted until COMMIT", (e: Error) => e.message);
        expect(r).toMatch(/claim expired or was released/);
      } finally { await c.query("ROLLBACK").catch(() => undefined); c.release(); }
    }
    const w1 = identity(id, "w1");
    const claim = await h.store.claimRun({ ...w1, leaseMs: 60_000 });
    expect(await attempt(claim.fencingEpoch + 1)).toMatch(/claim expired or was released/); // wrong epoch
    await h.forceExpire(id);
    expect(await attempt(1)).toMatch(/claim expired or was released/); // expired
    const w2 = identity(id, "w2");
    const again = await h.store.claimRun({ ...w2, leaseMs: 60_000 });
    await h.store.releaseClaim({ ...w2, fencingEpoch: again.fencingEpoch });
    expect(await attempt(2)).toMatch(/claim expired or was released/); // released
  });

  it("a claim cannot be taken over while live, the epoch advances by exactly one, a released claim stays released, an expired claim cannot be renewed, a renewal never shortens", async () => {
    const id = await run("APPROVED");
    await h.store.claimRun({ ...identity(id, "w1"), leaseMs: 60_000 });
    expect(await refused(`UPDATE ${S()}.claims SET worker_id = 'thief', fencing_epoch = 2 WHERE run_id = $1`, [id])).toMatch(/live claim cannot be taken over/);
    expect(await refused(`UPDATE ${S()}.claims SET worker_id = 'thief' WHERE run_id = $1`, [id])).toMatch(/keeps its holder/);
    expect(await refused(`UPDATE ${S()}.claims SET claim_token_hash = repeat('a', 64) WHERE run_id = $1`, [id])).toMatch(/keeps its holder/);
    expect(await refused(`UPDATE ${S()}.claims SET lease_expires_at = clock_timestamp() + interval '1 second' WHERE run_id = $1`, [id])).toMatch(/never shortens/);
    await h.forceExpire(id);
    expect(await refused(`UPDATE ${S()}.claims SET fencing_epoch = 5, worker_id = 'x' WHERE run_id = $1`, [id])).toMatch(/exactly one/);
    expect(await refused(`UPDATE ${S()}.claims SET lease_expires_at = clock_timestamp() + interval '1 hour' WHERE run_id = $1`, [id])).toMatch(/cannot be renewed/);
    await h.owner.query(`UPDATE ${S()}.claims SET released = true WHERE run_id = $1`, [id]);
    expect(await refused(`UPDATE ${S()}.claims SET released = false WHERE run_id = $1`, [id])).toMatch(/stays released/);
  });

  it("decisions are append-only, must name the run's real state, cannot be applied to a terminal run, and take their time from the server", async () => {
    const id = await run("AWAITING");
    await h.store.recordDecision({ runId: id, decisionId: "ok", kind: "APPROVE", reviewerId: "alice" });
    expect(await refused(`UPDATE ${S()}.decisions SET kind = 'REJECT' WHERE run_id = $1`, [id])).toMatch(/UPDATE .* forbidden/);
    expect(await refused(`DELETE FROM ${S()}.decisions WHERE run_id = $1`, [id])).toMatch(/DELETE .* forbidden/);
    const ins = (id2: string, decision: string, before: string, after: string, applied: boolean): Promise<string> => tx([[`INSERT INTO ${S()}.decisions (run_id, decision_id, kind, reviewer_id, identity_assurance, applied, disposition, state_before, state_after) VALUES ($1, $2, 'APPROVE', 'mallory', 'HOST_ASSERTED', $5, $6, $3, $4)`, [id2, decision, before, after, applied, applied ? "APPLIED" : "NOT_APPLIED:X"]]]);
    expect(await ins(id, "lie", "PENDING", "APPROVED", true)).toMatch(/recorded against state PENDING/);
    expect(await ins(id, "lie2", "APPROVED", "REJECTED", false)).toMatch(/not applied cannot change the state/);
    const done = await run("AWAITING");
    await h.store.recordDecision({ runId: done, decisionId: "no", kind: "REJECT", reviewerId: "carol" });
    expect(await ins(done, "after", "REJECTED", "REJECTED", true)).toMatch(/nothing can be applied to a REJECTED run/);
    await h.owner.query(`INSERT INTO ${S()}.decisions (run_id, decision_id, kind, reviewer_id, identity_assurance, applied, disposition, state_before, state_after, recorded_at) VALUES ($1, 'old', 'APPROVE', 'mallory', 'HOST_ASSERTED', false, 'NOT_APPLIED:X', 'APPROVED', 'APPROVED', '1970-01-01')`, [id]);
    expect((await h.owner.query(`SELECT recorded_at > now() - interval '1 minute' AS fresh FROM ${S()}.decisions WHERE decision_id = 'old' AND run_id = $1`, [id])).rows[0].fresh).toBe(true); // the supplied timestamp was overwritten
  });

  it("an explicit seq is refused (GENERATED ALWAYS), so the order of decisions and of the outbox cannot be forged even by the owner side", async () => {
    const id = await run("AWAITING");
    expect(await refused(`INSERT INTO ${S()}.decisions (seq, run_id, decision_id, kind, reviewer_id, identity_assurance, applied, disposition, state_before, state_after) VALUES (4611686018427387904, $1, 'x', 'APPROVE', 'mallory', 'HOST_ASSERTED', false, 'NOT_APPLIED:X', 'AWAITING_APPROVAL', 'AWAITING_APPROVAL')`, [id])).toMatch(/cannot insert a non-DEFAULT value into column "seq"/);
    expect(await refused(`INSERT INTO ${S()}.outbox (seq, event_id, run_id, kind, payload) VALUES (-100, 'e', $1, 'RUN_REJECTED', '{}')`, [id])).toMatch(/cannot insert a non-DEFAULT value into column "seq"/);
  });

  it("identities are host assertions: the only assurance level the schema accepts says so", async () => {
    const id = await run("AWAITING");
    expect(await refused(`INSERT INTO ${S()}.decisions (run_id, decision_id, kind, reviewer_id, identity_assurance, applied, disposition, state_before, state_after) VALUES ($1, 'au', 'APPROVE', 'alice', 'AUTHENTICATED', true, 'APPLIED', 'AWAITING_APPROVAL', 'AWAITING_APPROVAL')`, [id])).toMatch(/violates check constraint/);
  });

  it("an outbox event is immutable and cannot be deleted; only its delivery status moves, forward, one attempt at a time and only after an attempt", async () => {
    const id = await run("AWAITING");
    await h.store.recordDecision({ runId: id, decisionId: "r", kind: "REJECT", reviewerId: "carol", reason: "no" });
    expect(await refused(`UPDATE ${S()}.outbox SET payload = '{}'::jsonb WHERE run_id = $1`, [id])).toMatch(/immutable/);
    expect(await refused(`UPDATE ${S()}.outbox SET event_id = 'other' WHERE run_id = $1`, [id])).toMatch(/immutable/);
    expect(await refused(`DELETE FROM ${S()}.outbox WHERE run_id = $1`, [id])).toMatch(/DELETE .* forbidden/);
    expect(await refused(`UPDATE ${S()}.outbox SET attempts = 999999 WHERE run_id = $1`, [id])).toMatch(/one at a time/);
    expect(await refused(`UPDATE ${S()}.outbox SET status = 'DISPATCHED', dispatched_at = now() WHERE run_id = $1`, [id])).toMatch(/after at least one attempt/);
    await h.owner.query(`UPDATE ${S()}.outbox SET attempts = 1 WHERE run_id = $1`, [id]);
    await h.owner.query(`UPDATE ${S()}.outbox SET status = 'DISPATCHED', dispatched_at = now() WHERE run_id = $1`, [id]);
    expect(await refused(`UPDATE ${S()}.outbox SET status = 'PENDING', dispatched_at = NULL WHERE run_id = $1`, [id])).toMatch(/illegal delivery transition/);
  });

  it("run and outbox are paired AT COMMIT: a decided/rejected run without its event, an event for a run that is not decided, and a late refusal for a run that is not DECIDED all fail the transaction", async () => {
    const id = await run("AWAITING");
    expect(await tx([
      [`INSERT INTO ${S()}.decisions (run_id, decision_id, kind, reviewer_id, identity_assurance, applied, disposition, state_before, state_after) VALUES ($1, 'r', 'REJECT', 'carol', 'HOST_ASSERTED', true, 'APPLIED', 'AWAITING_APPROVAL', 'REJECTED')`, [id]],
      [`UPDATE ${S()}.runs SET state = 'REJECTED', outcome = 'REJECTED', version = version + 1 WHERE run_id = $1`, [id]],
    ])).toMatch(/but its decision event is missing/);
    expect((await h.store.getRun(id))?.state).toBe("AWAITING_APPROVAL");
    const other = await run("AWAITING");
    expect(await tx([[`INSERT INTO ${S()}.outbox (event_id, run_id, kind, payload) VALUES ('orphan', $1, 'RUN_REJECTED', '{}')`, [other]]])).toMatch(/outbox event RUN_REJECTED for run/);
    expect(await tx([[`INSERT INTO ${S()}.outbox (event_id, run_id, kind, payload) VALUES ('late-orphan', $1, 'RUN_LATE_REFUSAL', '{}')`, [other]]])).toMatch(/outbox event RUN_LATE_REFUSAL for run/);
    expect(await h.store.listOutbox(other)).toHaveLength(0);
  });

  it("a run has at most one decision event; late refusals are separate events", async () => {
    const id = await run("AWAITING");
    await h.store.recordDecision({ runId: id, decisionId: "r", kind: "REJECT", reviewerId: "carol" });
    expect(await refused(`INSERT INTO ${S()}.outbox (event_id, run_id, kind, payload) VALUES ('second', $1, 'RUN_REJECTED', '{}')`, [id])).toMatch(/duplicate key/);
  });

  it("TRUNCATE is refused on every table, even for the administrator; config and schema_info are frozen", async () => {
    for (const t of ["runs", "decisions", "claims", "outbox", "outbox_history", "config", "schema_info"]) expect(await refused(`TRUNCATE ${S()}.${t} CASCADE`), `${t} itself (not only a table reached through CASCADE) refuses TRUNCATE`).toMatch(new RegExp(`TRUNCATE on \\S+\\.${t} is forbidden`));
    expect(await refused(`UPDATE ${S()}.config SET ordinary_min = 2`)).toMatch(/UPDATE .* forbidden/);
    expect(await refused(`UPDATE ${S()}.schema_info SET version = 99`)).toMatch(/UPDATE .* forbidden/);
  });

  it("identifiers in the schema and role names are validated before they are ever interpolated", async () => {
    const { CoordinatorStore } = await import("../../src/coordinator/index.js");
    expect(() => new CoordinatorStore(h.pools, { schema: "x; DROP SCHEMA public" })).toThrow(/invalid schema name/);
    expect(() => new CoordinatorStore(h.pools, { schema: "public" })).toThrow(/invalid schema name/);
  });
});
