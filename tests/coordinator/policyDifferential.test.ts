/**
 * DIFFERENTIAL TEST: the SQL function `record_decision` (the authority) against the pure reference model `evaluateDecision` (policy.ts), over seeded random walks of the whole API
 * (create, request approval, approve / refuse / revoke by random reviewers incl. the requester, abort, claim, complete). After EVERY step the database and the model must agree on:
 * applied / disposition / lateRefusal / next state, the version, the approvers, and the presence of a decision event. Skipped without a database; mandatory in CI.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { LIMITS, evaluateDecision, type DecisionKind, type RunState } from "../../src/coordinator/index.js";
import { REQUESTER, coordinatorHarness, databaseAvailable, identity, type CoordinatorHarness, type TestStore } from "./harness.js";

const available = await databaseAvailable();
const d = describe.skipIf(!available);

/** mulberry32: small seeded PRNG so a failure is reproducible from its seed. */
function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

interface Model { lateRefusals: number; lateRevocations: number; state: RunState; version: number; required?: 1 | 2; active: string[]; claim?: (ReturnType<typeof identity> & { epoch: number }) | undefined; decisions: number; events: number }

d("SQL policy == reference model", () => {
  let h: CoordinatorHarness;
  beforeAll(async () => { h = await coordinatorHarness("diff"); });
  afterAll(async () => { await h?.close(); });

  it("750 random steps over 30 seeded runs: every decision, state, version, approver set and event agrees", async () => {
    const REVIEWERS = ["alice", "bob", "carol", "dave", REQUESTER];
    let steps = 0;
    const seen = new Set<string>();
    for (let seed = 1; seed <= 30; seed++) {
      const rnd = prng(seed * 7919);
      const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)]!;
      const run = `diff-${seed}`;
      const m: Model = { lateRefusals: 0, lateRevocations: 0, state: "PENDING", version: 0, active: [], decisions: 0, events: 0 };
      await h.store.createRun({ runId: run, requestedBy: REQUESTER });
      for (let step = 0; step < 25; step++) {
        const ctx = `seed ${seed} step ${step} (${m.state} v${m.version} approvers=[${m.active}])`;
        const roll = m.state === "PENDING" && step > 0 && rnd() < 0.7 ? 0 : rnd();
        if (roll < 0.1) {
          const sens = pick(["ORDINARY", "SENSITIVE"] as const);
          const required = (sens === "SENSITIVE" ? 2 : pick([1, 2])) as 1 | 2;
          const res = await h.store.requestApproval({ runId: run, actor: REQUESTER, sensitivity: sens, requiredApprovals: required }).then((r) => r, (e: { code: string }) => e.code);
          if (m.state === "PENDING") { expect(typeof res, ctx).toBe("object"); m.state = "AWAITING_APPROVAL"; m.version++; m.required = required; }
          else if (typeof res === "object") expect(res.replay, ctx).toBe(true); // a retry of the same policy
          else expect(res, ctx).toBe("ILLEGAL_TRANSITION");
        } else if (roll < 0.12) {
          const res = await h.store.abortRun({ runId: run, actor: REQUESTER }).then((r) => r, (e: { code: string }) => e.code);
          if (m.state === "REJECTED" || m.state === "DECIDED") expect(res, ctx).toBe("ILLEGAL_TRANSITION");
          else { expect(typeof res, ctx).toBe("object"); if (m.state !== "ABORTED") { m.state = "ABORTED"; m.version++; } }
        } else if (roll < 0.2 && m.state === "APPROVED") {
          const w = identity(run, `w${step}`);
          const c = await h.store.claimRun({ ...w, leaseMs: 60_000 }).then((r) => r, () => undefined);
          if (c !== undefined) { m.claim = { ...w, epoch: c.fencingEpoch }; }
        } else if (roll < 0.26 && m.claim !== undefined) {
          const res = await h.store.completeDecision({ runId: run, workerId: m.claim.workerId, claimToken: m.claim.claimToken, fencingEpoch: m.claim.epoch, result: { step } }).then((r) => r, (e: { code: string }) => e.code);
          if (m.state === "APPROVED") { expect(typeof res, ctx).toBe("object"); m.state = "DECIDED"; m.version++; m.events++; }
          else expect(typeof res === "string" || (res as { replay: boolean }).replay, ctx).toBeTruthy();
        } else {
          const kind = pick<DecisionKind>(["APPROVE", "APPROVE", "APPROVE", "APPROVE", "APPROVE", "APPROVE", "APPROVE", "APPROVE", "REVOKE", "REVOKE", "REVOKE", "REJECT"]);
          const reviewerId = pick(REVIEWERS);
          const decisionId = `s${step}`;
          const wasActive = m.active.includes(reviewerId);
          const expected = evaluateDecision({ state: m.state, kind, requiredApprovals: m.required, activeApprovals: m.active.length, reviewerHasActiveApproval: m.active.includes(reviewerId), reviewerIsRequester: reviewerId === REQUESTER });
          const got = await h.store.recordDecision({ runId: run, decisionId, kind, reviewerId });
          expect(got.applied, ctx).toBe(expected.applied);
          expect(got.disposition, ctx).toBe(expected.disposition);
          expect(got.lateRefusal, ctx).toBe(expected.lateRefusal);
          expect(got.run.state, ctx).toBe(expected.nextState);
          m.decisions++;
          seen.add(`${m.state}/${kind}/${expected.disposition}`);
          if (expected.applied) {
            m.version++;
            if (kind === "APPROVE") m.active = [...m.active, reviewerId].sort();
            if (kind === "REVOKE") m.active = m.active.filter((x) => x !== reviewerId);
            if (expected.nextState === "REJECTED") m.events++;
          } else if (kind === "REJECT" && m.state === "DECIDED") { m.events++; m.version++; m.lateRefusals++; } // the late-refusal event, and the latch (one version bump)
          else if (kind === "REVOKE" && m.state === "DECIDED" && wasActive) { m.events++; m.version++; m.lateRevocations++; } // the late-revocation event, and the latch
          m.state = expected.nextState;
          expect(got.outboxEventId !== undefined, ctx).toBe((expected.applied && expected.nextState === "REJECTED") || (kind === "REJECT" && !expected.applied && expected.disposition === "NOT_APPLIED:RUN_ALREADY_DECIDED") || (kind === "REVOKE" && m.state === "DECIDED" && wasActive));
        }
        steps++;
        const real = await h.store.getRun(run);
        expect(real?.state, ctx).toBe(m.state);
        expect(real?.version, ctx).toBe(m.version);
        expect([real?.lateRefusalCount, real?.lateRevocationCount], ctx).toEqual([m.lateRefusals, m.lateRevocations]);
        expect((await h.store.listDecisions(run)).length, ctx).toBe(m.decisions);
        expect((await h.store.listOutbox(run)).length, ctx).toBe(m.events);
        const approvers = (await h.owner.query(`SELECT array_agg(a ORDER BY a) AS ids FROM ${h.schema}.active_approver_ids($1) a`, [run])).rows[0].ids ?? [];
        expect(approvers, ctx).toEqual([...m.active].sort());
        if (m.state === "REJECTED" || m.state === "DECIDED" || m.state === "ABORTED") m.claim = m.state === "DECIDED" ? m.claim : undefined;
      }
    }
    expect(steps).toBe(750);
    expect(seen.size, `the walks must cover many (state, kind, disposition) combinations, saw ${[...seen].join(' ')}`).toBeGreaterThanOrEqual(14);
    for (const need of ["APPLIED", "NOT_APPLIED:ALREADY_APPROVED", "NOT_APPLIED:REQUESTER_CANNOT_APPROVE", "NOT_APPLIED:NO_ACTIVE_APPROVAL", "NOT_APPLIED:RUN_ALREADY_REJECTED", "NOT_APPLIED:APPROVAL_NOT_REQUESTED"]) expect([...seen].some((x) => x.endsWith(need)), need).toBe(true);
    void LIMITS;
  }, 300_000);

  it("the approver bound (32) agrees with the model at the limit", async () => {
    const store: TestStore = h.store;
    const run = "diff-limit";
    await store.createRun({ runId: run, requestedBy: REQUESTER });
    await store.requestApproval({ runId: run, actor: REQUESTER, sensitivity: "ORDINARY", requiredApprovals: 2 });
    let active = 0;
    for (let i = 0; i < LIMITS.maxActiveApprovals + 3; i++) {
      const reviewerId = `rev${i}`;
      const exp = evaluateDecision({ state: active + 1 >= 2 ? "APPROVED" : "AWAITING_APPROVAL", kind: "APPROVE", requiredApprovals: 2, activeApprovals: active, reviewerHasActiveApproval: false, reviewerIsRequester: false });
      const got = await store.recordDecision({ runId: run, decisionId: `d${i}`, kind: "APPROVE", reviewerId });
      expect(got.disposition, `approver ${i}`).toBe(exp.disposition);
      if (exp.applied) active++;
    }
    expect(active).toBe(LIMITS.maxActiveApprovals);
  });
});
