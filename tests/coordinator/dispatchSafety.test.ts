/**
 * What happens between a DECISION and an EXTERNAL EFFECT, and what hostile role holders can and cannot claim.
 *
 * Three families:
 *  (a) a refusal or an approver's revocation that arrives between the decision and the effect: the latch on the run, the dispatcher's gate, the refused attempt, and the honest limit
 *      (an effect already engaged cannot be called back, and a signal after the dispatcher's last check cannot stop it);
 *  (b) the saturation of the refusal budget: a refusal never fails, never disappears, never lets the decision go on as if nothing had happened — transactionally;
 *  (c) hostile holders of the SQL roles: impersonation of reviewers, and the fact that nothing here ever claims to know who a human is.
 * Skipped without a database; mandatory in CI.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CoordinatorError, LIMITS } from "../../src/coordinator/index.js";
import { REQUESTER, approvedRun, awaitingRun, coordinatorHarness, databaseAvailable, identity, type CoordinatorHarness, type TestStore } from "./harness.js";

const available = await databaseAvailable();
const d = describe.skipIf(!available);

async function code(p: Promise<unknown>): Promise<string> {
  try { await p; } catch (e) { return e instanceof CoordinatorError ? e.code : `OTHER:${(e as Error).message}`; }
  return "NO_ERROR";
}

d("between the decision and the effect", () => {
  let h: CoordinatorHarness;
  beforeAll(async () => { h = await coordinatorHarness("dsafe"); });
  afterAll(async () => { await h?.close(); });
  let n = 0;
  const decided = async (sens: "ORDINARY" | "SENSITIVE" = "ORDINARY"): Promise<{ r: string; event: string; epoch: number }> => {
    const r = `s${++n}`;
    await approvedRun(h, r, sens);
    const w = identity(r, "w");
    const c = await h.store.claimRun({ ...w, leaseMs: 60_000 });
    const done = await h.store.completeDecision({ ...w, fencingEpoch: c.fencingEpoch });
    return { r, event: done.outbox.eventId, epoch: c.fencingEpoch };
  };

  /** The protocol a dispatcher MUST follow (and that this module can only help with): gate, then attempt, then effect, then mark. Returns what happened. */
  async function dispatch(store: TestStore, runId: string, effect: () => void, between?: () => Promise<void>): Promise<string> {
    const gate = await store.dispatchGate(runId);
    if (gate.blocked) return `BLOCKED:${gate.reason}`;
    const ev = (await store.getOutbox(runId))!.eventId;
    await between?.(); // a signal may arrive here: after the gate, before the attempt
    const attempt = await store.recordOutboxAttempt(ev).then(() => "ok", (e: CoordinatorError) => e.code);
    if (attempt !== "ok") return `BLOCKED:${attempt}`;
    effect();
    await store.markOutboxDispatched(ev);
    return "SENT";
  }

  it("the happy path: no signal, the dispatcher acts once", async () => {
    const { r } = await decided();
    let effects = 0;
    expect(await dispatch(h.store, r, () => effects++)).toBe("SENT");
    expect(effects).toBe(1);
    expect((await h.store.dispatchGate(r))).toMatchObject({ blocked: false, reason: "OK" });
  });

  it("a REFUSAL between the decision and the gate blocks the dispatch: the gate says so, no attempt can be recorded, the effect never runs", async () => {
    const { r, event } = await decided();
    await h.store.recordDecision({ runId: r, decisionId: "late", kind: "REJECT", reviewerId: "carol", reason: "wait" });
    let effects = 0;
    expect(await dispatch(h.store, r, () => effects++)).toBe("BLOCKED:LATE_REFUSAL");
    expect(await code(h.store.recordOutboxAttempt(event))).toBe("BLOCKED_BY_LATE_SIGNAL"); // even a dispatcher that skips the gate is stopped at the attempt
    expect(effects).toBe(0);
    expect(await h.store.getOutbox(r)).toMatchObject({ status: "PENDING", attempts: 0 });
    expect(await h.store.getRun(r)).toMatchObject({ state: "DECIDED", lateRefusalCount: 1, lateRevocationCount: 0 }); // the decision itself is untouched: the signal is a latch, not an undo
  });

  it("a REVOCATION by an approver blocks the dispatch too; a revocation by a stranger does not", async () => {
    const stranger = await decided();
    await h.store.recordDecision({ runId: stranger.r, decisionId: "x", kind: "REVOKE", reviewerId: "mallory" });
    expect((await h.store.dispatchGate(stranger.r)).blocked).toBe(false);
    const { r, event } = await decided("SENSITIVE");
    await h.store.recordDecision({ runId: r, decisionId: "rv", kind: "REVOKE", reviewerId: "bob", reason: "no longer" });
    expect(await h.store.dispatchGate(r)).toMatchObject({ blocked: true, reason: "LATE_REVOCATION" });
    expect(await code(h.store.recordOutboxAttempt(event))).toBe("BLOCKED_BY_LATE_SIGNAL");
    expect((await h.store.getRun(r))?.lateRevocationCount).toBe(1);
  });

  it("a signal that arrives AFTER the gate but BEFORE the attempt is caught by the attempt (atomic with the signal)", async () => {
    const { r } = await decided();
    let effects = 0;
    const res = await dispatch(h.store, r, () => effects++, async () => { await h.store.recordDecision({ runId: r, decisionId: "late", kind: "REJECT", reviewerId: "carol" }); });
    expect(res).toBe("BLOCKED:BLOCKED_BY_LATE_SIGNAL");
    expect(effects).toBe(0);
  });

  it("KNOWN LIMIT — a signal that arrives after the attempt (and after the dispatcher's last check) CANNOT stop the effect, and nothing here can call back an effect that already ran: it is recorded durably, flagged cancelsEffect=false, and the latch is raised for whoever reconciles", async () => {
    const { r } = await decided();
    let effects = 0;
    const res = await dispatch(h.store, r, () => { effects++; }, undefined);
    expect(res).toBe("SENT");
    const late = await h.store.recordDecision({ runId: r, decisionId: "too-late", kind: "REJECT", reviewerId: "carol", reason: "I wanted to stop it" });
    expect(effects).toBe(1); // the effect ran once and stays run
    expect(late).toMatchObject({ applied: false, lateRefusal: true, disposition: "NOT_APPLIED:RUN_ALREADY_DECIDED" });
    expect((await h.store.listOutbox(r)).find((e) => e.kind === "RUN_LATE_REFUSAL")?.payload).toMatchObject({ cancelsEffect: false, runOutcome: "APPROVED" });
    expect((await h.store.getOutbox(r))?.status).toBe("DISPATCHED"); // the delivered event is not rewritten
    expect(await h.store.dispatchGate(r)).toMatchObject({ blocked: true, reason: "LATE_REFUSAL" }); // a reconciler sees the contest
  });

  it("the dispatcher can always RECORD that it delivered (mark dispatched is never refused by a signal): a delivered effect is a fact, hiding it would invite a second delivery", async () => {
    const { r, event } = await decided();
    await h.store.recordOutboxAttempt(event);
    await h.store.recordDecision({ runId: r, decisionId: "late", kind: "REJECT", reviewerId: "carol" });
    expect((await h.store.markOutboxDispatched(event)).replay).toBe(false);
    expect(await code(h.store.recordOutboxAttempt(event))).toBe("NO_ERROR"); // once dispatched, the event is final: bookkeeping stays idempotent
  });

  it("a run that is not DECIDED/APPROVED, or does not exist, is blocked: an unknown or contested run authorizes nothing", async () => {
    expect(await h.store.dispatchGate("nope")).toMatchObject({ blocked: true, reason: "NO_SUCH_RUN" });
    const rej = `s${++n}`;
    await awaitingRun(h, rej);
    await h.store.recordDecision({ runId: rej, decisionId: "no", kind: "REJECT", reviewerId: "carol" });
    expect(await h.store.dispatchGate(rej)).toMatchObject({ blocked: true, reason: "NOT_DECIDED_APPROVED" });
    const open = `s${++n}`;
    await approvedRun(h, open);
    expect(await h.store.dispatchGate(open)).toMatchObject({ blocked: true, reason: "NOT_DECIDED_APPROVED" });
    const rejectedEvent = (await h.store.getOutbox(rej))!.eventId;
    expect(await code(h.store.recordOutboxAttempt(rejectedEvent))).toBe("NO_ERROR"); // bookkeeping of a REJECTED event is harmless; the gate is what authorizes
  });

  // ------------------------------------------------------------------------------------------------------------------------------------------------------
  it("SATURATION: after 100 refusal rows, the 101st (and every later one) is NOT an error and NOT lost: no row, an explicit NOT_RECORDED answer, the latch raised, the dispatch blocked", async () => {
    const { r, event } = await decided();
    const dispositions: string[] = [];
    for (let i = 0; i < LIMITS.maxRefusals + 5; i++) dispositions.push((await h.store.recordDecision({ runId: r, decisionId: `f${i}`, kind: "REJECT", reviewerId: "carol" })).disposition);
    expect(dispositions.filter((x) => x === "NOT_APPLIED:RUN_ALREADY_DECIDED")).toHaveLength(LIMITS.maxRefusals);
    expect(dispositions.filter((x) => x === "NOT_RECORDED:REFUSAL_BUDGET_EXHAUSTED")).toHaveLength(5);
    expect((await h.store.listDecisions(r)).filter((x) => x.kind === "REJECT")).toHaveLength(LIMITS.maxRefusals);
    expect(await h.store.getRun(r)).toMatchObject({ state: "DECIDED", lateRefusalCount: LIMITS.maxRefusals + 5 }); // every refusal counted, rows or not
    expect(await h.store.dispatchGate(r)).toMatchObject({ blocked: true, reason: "LATE_REFUSAL" });
    expect(await code(h.store.recordOutboxAttempt(event))).toBe("BLOCKED_BY_LATE_SIGNAL");
    const over = await h.store.recordDecision({ runId: r, decisionId: "over", kind: "REJECT", reviewerId: "dave" });
    expect(over).toMatchObject({ applied: false, lateRefusal: true, outboxEventId: undefined });
  }, 120_000);

  it("SATURATION is concurrent-safe: 150 simultaneous refusals on a decided run leave 100 rows, a counter of exactly 150, no error, one blocked gate", async () => {
    const { r } = await decided();
    const stores = Array.from({ length: 3 }, () => h.newStore());
    const res = await Promise.all(Array.from({ length: 150 }, (_, i) => stores[i % 3]!.recordDecision({ runId: r, decisionId: `c${i}`, kind: "REJECT", reviewerId: "carol" }).then((x) => x.disposition, (e: CoordinatorError) => `ERR:${e.code}`)));
    expect(res.filter((x) => x.startsWith("ERR"))).toEqual([]);
    expect((await h.store.listDecisions(r)).filter((x) => x.kind === "REJECT")).toHaveLength(LIMITS.maxRefusals);
    expect((await h.store.getRun(r))?.lateRefusalCount).toBe(150);
    expect((await h.store.dispatchGate(r)).blocked).toBe(true);
  }, 180_000);

  it("SATURATION of the approval/revocation budget: a late revocation by an approver still raises the latch (no row), while a stranger's spam is refused explicitly", async () => {
    const { r } = await decided();
    for (let i = 0; i < LIMITS.maxDecisions; i++) { // fill the budget with revocations that are neither signals nor applied (an unknown reviewer: NO_ACTIVE... on a DECIDED run: RUN_ALREADY_DECIDED)
      await h.owner.query(`INSERT INTO ${h.schema}.decisions (run_id, decision_id, kind, reviewer_id, identity_assurance, applied, disposition, state_before, state_after) VALUES ($1, $2, 'APPROVE', 'spam', 'HOST_ASSERTED', false, 'NOT_APPLIED:RUN_ALREADY_DECIDED', 'DECIDED', 'DECIDED')`, [r, `fill${i}`]);
    }
    expect(await code(h.store.recordDecision({ runId: r, decisionId: "stranger", kind: "APPROVE", reviewerId: "mallory" }))).toBe("DECISION_LIMIT"); // explicit, nothing recorded
    expect((await h.store.getRun(r))?.lateRevocationCount).toBe(0);
    const rev = await h.store.recordDecision({ runId: r, decisionId: "rv", kind: "REVOKE", reviewerId: "alice" });
    expect(rev).toMatchObject({ applied: false, disposition: "NOT_RECORDED:REVOCATION_BUDGET_EXHAUSTED", outboxEventId: undefined });
    expect(await h.store.dispatchGate(r)).toMatchObject({ blocked: true, reason: "LATE_REVOCATION" });
  }, 120_000);

  it("the latch is TRANSACTIONAL with the signal: if the counter update fails, the refusal row and its event are rolled back with it, and the caller is told (nothing half-done)", async () => {
    const { r } = await decided();
    await h.owner.query(`CREATE FUNCTION ${h.schema}.boom3() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN RAISE EXCEPTION 'injected failure' USING ERRCODE = 'P0001'; END $f$`);
    await h.owner.query(`CREATE TRIGGER zz_boom3 BEFORE UPDATE ON ${h.schema}.runs FOR EACH ROW WHEN (NEW.late_refusal_count > OLD.late_refusal_count) EXECUTE FUNCTION ${h.schema}.boom3()`);
    try {
      expect(await code(h.store.recordDecision({ runId: r, decisionId: "late", kind: "REJECT", reviewerId: "carol" }))).toBe("STORAGE_REJECTED");
    } finally { await h.owner.query(`DROP TRIGGER zz_boom3 ON ${h.schema}.runs`); await h.owner.query(`DROP FUNCTION ${h.schema}.boom3()`); }
    expect((await h.store.listDecisions(r)).filter((x) => x.kind === "REJECT")).toHaveLength(0);
    expect(await h.store.listOutbox(r)).toHaveLength(1);
    expect((await h.store.getRun(r))?.lateRefusalCount).toBe(0);
    expect((await h.store.recordDecision({ runId: r, decisionId: "late", kind: "REJECT", reviewerId: "carol" })).lateRefusal).toBe(true); // and the retry works
    expect((await h.store.getRun(r))?.lateRefusalCount).toBe(1);
  });

  it("the latch cannot be forged or reset: the application roles have no write privilege, and even the administrator's raw SQL can only raise it by one at a time on a DECIDED run", async () => {
    const { r } = await decided();
    await h.store.recordDecision({ runId: r, decisionId: "late", kind: "REJECT", reviewerId: "carol" });
    for (const [family, pool] of Object.entries(h.pools)) {
      const res = await pool.query(`UPDATE ${h.schema}.runs SET late_refusal_count = 0 WHERE run_id = $1`, [r]).then(() => "ok", (e: Error) => e.message);
      expect(res, family).toMatch(/permission denied/);
    }
    const admin = async (sql: string): Promise<string> => h.owner.query(sql, [r]).then(() => "ok", (e: Error) => e.message);
    expect(await admin(`UPDATE ${h.schema}.runs SET late_refusal_count = 0, version = version + 1 WHERE run_id = $1`)).toMatch(/only accepts a late-signal counter increment/); // reset
    expect(await admin(`UPDATE ${h.schema}.runs SET version = version + 1 WHERE run_id = $1`)).toMatch(/only accepts a late-signal counter increment/); // a decided run cannot be touched at all without raising the latch
    expect(await admin(`UPDATE ${h.schema}.runs SET late_refusal_count = late_refusal_count + 5, version = version + 1 WHERE run_id = $1`)).toMatch(/only accepts a late-signal counter increment/); // jump
    expect(await admin(`UPDATE ${h.schema}.runs SET late_refusal_count = late_refusal_count + 1, late_revocation_count = late_revocation_count + 1, version = version + 1 WHERE run_id = $1`)).toMatch(/only accepts/); // two at once
    expect(await admin(`UPDATE ${h.schema}.runs SET late_refusal_count = late_refusal_count + 1, outcome = NULL, version = version + 1 WHERE run_id = $1`)).toMatch(/violates check|only accepts/); // other columns
    const open = `s${++n}`;
    await awaitingRun(h, open);
    expect(await h.owner.query(`UPDATE ${h.schema}.runs SET late_refusal_count = 1, version = version + 1 WHERE run_id = $1`, [open]).then(() => "ok", (e: Error) => e.message)).toMatch(/violates check constraint/); // only a DECIDED run can carry a signal
  });

  // ------------------------------------------------------------------------------------------------------------------------------------------------------
  describe("hostile holders of the SQL roles", () => {
    it("KNOWN LIMIT — impersonation of approvers: a holder of the reviewer role asserts as many distinct reviewer ids as the quorum needs; the log and every event say HOST_ASSERTED, and nothing claims otherwise", async () => {
      const r = `s${++n}`;
      await awaitingRun(h, r, "SENSITIVE");
      for (const who of ["alice", "bob"]) await h.store.recordDecision({ runId: r, decisionId: `imp-${who}`, kind: "APPROVE", reviewerId: who }); // one pool, one credential, two "people"
      expect((await h.store.getRun(r))?.state).toBe("APPROVED");
      const w = identity(r, "w");
      const c = await h.store.claimRun({ ...w, leaseMs: 60_000 });
      const done = await h.store.completeDecision({ ...w, fencingEpoch: c.fencingEpoch });
      expect(done.outbox.payload).toMatchObject({ approvers: ["alice", "bob"], approversAssurance: "HOST_ASSERTED" });
      expect((await h.store.listDecisions(r)).every((x) => x.identityAssurance === "HOST_ASSERTED")).toBe(true);
      const text = JSON.stringify([done.outbox.payload, await h.store.listDecisions(r), await h.store.getRun(r)]);
      expect(text).not.toMatch(/authenticat(ed|ion)|verified|oidc|signature|signed/i); // no field, value or label implies that a person was identified
    });

    it("KNOWN LIMIT — impersonation of the requester's separation: a holder of BOTH roles can approve their own request by asserting another reviewer id (separation of duties between ASSERTED ids, not between people)", async () => {
      const r = `s${++n}`;
      await awaitingRun(h, r);
      expect((await h.store.recordDecision({ runId: r, decisionId: "self", kind: "APPROVE", reviewerId: REQUESTER })).disposition).toBe("NOT_APPLIED:REQUESTER_CANNOT_APPROVE"); // the honest path is refused…
      expect((await h.store.recordDecision({ runId: r, decisionId: "mask", kind: "APPROVE", reviewerId: "somebody-else" })).run.state).toBe("APPROVED"); // …the masked one is not
    });

    it("a forged REFUSAL is honored (safe direction): any reviewer-role holder can stop a run by asserting a reviewer id — a forged refusal blocks, it never authorizes", async () => {
      const r = `s${++n}`;
      await awaitingRun(h, r);
      expect(await h.store.recordDecision({ runId: r, decisionId: "forged", kind: "REJECT", reviewerId: "cfo" })).toMatchObject({ applied: true, run: { state: "REJECTED" } });
      expect((await h.store.dispatchGate(r)).blocked).toBe(true);
    });

    it("a forged refusal by 'alice' does not edit the history of what 'alice' really did: decisions are append-only, ids cannot be reused for another decision, and each decision keeps its own asserted reviewer", async () => {
      const r = `s${++n}`;
      await awaitingRun(h, r, "SENSITIVE");
      await h.store.recordDecision({ runId: r, decisionId: "real", kind: "APPROVE", reviewerId: "alice" });
      expect(await code(h.store.recordDecision({ runId: r, decisionId: "real", kind: "APPROVE", reviewerId: "bob" }))).toBe("DECISION_ID_REUSED");
      expect(await code(h.store.recordDecision({ runId: r, decisionId: "real", kind: "REJECT", reviewerId: "alice" }))).toBe("DECISION_ID_REUSED");
      expect((await h.store.listDecisions(r))[0]).toMatchObject({ decisionId: "real", kind: "APPROVE", reviewerId: "alice", applied: true });
    });

    it("a hostile worker cannot impersonate another worker: the worker id alone is nothing, the token is the holder, and a decided run's replay is refused to anyone else", async () => {
      const r = `s${++n}`;
      await approvedRun(h, r);
      const real = identity(r, "payments-worker");
      const c = await h.store.claimRun({ ...real, leaseMs: 60_000 });
      const imposter = identity(r, "payments-worker");
      for (const op of [() => h.store.renewClaim({ ...imposter, fencingEpoch: c.fencingEpoch, leaseMs: 1000 }), () => h.store.releaseClaim({ ...imposter, fencingEpoch: c.fencingEpoch }), () => h.store.completeDecision({ ...imposter, fencingEpoch: c.fencingEpoch })]) expect(await code(op())).toBe("STALE_FENCING");
      expect(await code(h.store.claimRun({ ...imposter, leaseMs: 1000 }))).toBe("CLAIM_HELD");
    });

    it("no approval is ever attributed to a role: the SQL role of the caller is not recorded as an identity, and no function takes the session user as the reviewer", async () => {
      const r = `s${++n}`;
      await awaitingRun(h, r);
      await h.store.recordDecision({ runId: r, decisionId: "d", kind: "APPROVE", reviewerId: "alice" });
      const row = (await h.owner.query(`SELECT * FROM ${h.schema}.decisions WHERE run_id = $1`, [r])).rows[0];
      expect(JSON.stringify(row)).not.toContain(h.roles.reviewer); // the session role never reaches the log: it proves nothing about a person
    });

    it("the documentation claims no identity guarantee: it says host-asserted, not authenticated, not production-ready, and lists the limits — and the module exports nothing that suggests authentication", () => {
      const doc = readFileSync(fileURLToPath(new URL("../../docs/v1/COORDINATOR_STORAGE.md", import.meta.url)), "utf8");
      expect(doc).toMatch(/host assertions/i);
      expect(doc).toMatch(/NOT an approval system/i);
      expect(doc).toMatch(/KNOWN LIMIT/);
      expect(doc).toMatch(/blocking limits? for real effects/i);
      expect(doc).not.toMatch(/approvers? (are|is) authenticated|authenticated approvers?\b(?! is not| are not)/i);
      const src = readFileSync(fileURLToPath(new URL("../../src/coordinator/store.ts", import.meta.url)), "utf8") + readFileSync(fileURLToPath(new URL("../../src/coordinator/index.ts", import.meta.url)), "utf8");
      expect(src).not.toMatch(/\b(authenticate|verifyIdentity|isAuthenticated|verifiedReviewer)\b/);
    });
  });
});
