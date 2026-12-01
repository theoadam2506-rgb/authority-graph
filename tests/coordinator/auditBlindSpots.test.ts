/**
 * Blind spots of the audit found by the cold review of the third revision: each was replayed first as an audit that said "clean" while something was wrong. Plus the COMMIT-time lease check
 * (a decision takes effect at COMMIT, so a transaction held open past the lease cannot decide). Skipped without a database; mandatory in CI.
 */
import { randomBytes } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { CoordinatorError, auditCoordinatorSchema, grantCoordinatorRoles, installCoordinatorSchema } from "../../src/coordinator/index.js";
import { TEST_DATABASE_URL, actionOf, approvedRun, coordinatorHarness, databaseAvailable, identity, sleep, type CoordinatorHarness } from "./harness.js";

const available = await databaseAvailable();
const d = describe.skipIf(!available);

d("audit blind spots (cold review, third revision)", () => {
  const tag = randomBytes(3).toString("hex");
  let admin: Pool;
  let n = 0;
  const created: { schema: string; owner: string; roles: string[] }[] = [];
  beforeAll(() => { admin = new Pool({ connectionString: TEST_DATABASE_URL, max: 2 }); admin.on("error", () => undefined); });
  afterAll(async () => {
    for (const c of created) {
      await admin.query(`DROP SCHEMA IF EXISTS ${c.schema} CASCADE`).catch(() => undefined);
      for (const r of [...c.roles, c.owner]) { await admin.query(`DROP OWNED BY ${r} CASCADE`).catch(() => undefined); await admin.query(`DROP ROLE IF EXISTS ${r}`).catch(() => undefined); }
    }
    await admin.end();
  });

  async function fresh(beforeInstall?: (owner: string, roles: Record<string, string>) => Promise<void>): Promise<{ schema: string; owner: string; roles: Record<string, string> & { requester: string; reviewer: string; worker: string; dispatcher: string; operator: string; reader: string } }> {
    const i = ++n;
    const schema = `coord_bs${i}_${tag}`, owner = `cbo${i}_${tag}`;
    const roles = { requester: `cbq${i}_${tag}`, reviewer: `cbv${i}_${tag}`, worker: `cbw${i}_${tag}`, dispatcher: `cbd${i}_${tag}`, operator: `cbx${i}_${tag}`, reader: `cbr${i}_${tag}` };
    created.push({ schema, owner, roles: Object.values(roles) });
    await admin.query(`CREATE ROLE ${owner} NOLOGIN`);
    for (const r of Object.values(roles)) await admin.query(`CREATE ROLE ${r} LOGIN PASSWORD 'pw'`);
    if (beforeInstall) await beforeInstall(owner, roles);
    await installCoordinatorSchema(admin, { schema, owner });
    await grantCoordinatorRoles(admin, schema, owner, roles);
    return { schema, owner, roles };
  }
  const audit = (x: { schema: string; owner: string; roles: Record<string, string> }): Promise<string> =>
    auditCoordinatorSchema(admin, x.schema, x.owner, x.roles as never).then((v) => v.join("\n"));

  it("a clean install audits clean (control)", async () => {
    expect(await audit(await fresh())).toBe("");
  });

  it("DEFAULT PRIVILEGES of the owner (global residue of a former member) are refused: the reference would inherit them, the live schema too, and a plain comparison could not see them", async () => {
    const x = await fresh(async (owner, roles) => {
      await admin.query(`ALTER DEFAULT PRIVILEGES FOR ROLE ${owner} GRANT EXECUTE ON FUNCTIONS TO ${roles.reviewer}`);
      await admin.query(`ALTER DEFAULT PRIVILEGES FOR ROLE ${owner} GRANT INSERT, UPDATE, DELETE, TRUNCATE, TRIGGER ON TABLES TO ${roles.reviewer}`);
    });
    expect(await audit(x)).toMatch(/the owner role has default privileges/);
  });

  it("sequence parameters, column collation and statistics targets, UNLOGGED persistence and every other kind of schema object are described: each tamper is reported", async () => {
    const tampers: [string, string, RegExp][] = [
      ["a decisions sequence that counts DOWN (a revocation could never be the latest row)", "ALTER SEQUENCE %S.decisions_seq_seq INCREMENT BY -1 MINVALUE 1 MAXVALUE 9000000 RESTART WITH 9000000", /sequence/],
      ["a sequence that cycles", "ALTER SEQUENCE %S.outbox_seq_seq MAXVALUE 5 CYCLE", /sequence/],
      ["a column collation", "ALTER TABLE %S.runs ALTER COLUMN requested_by TYPE text COLLATE \"C\"", /collation=/],
      ["a column statistics target", "ALTER TABLE %S.runs ALTER COLUMN state SET STATISTICS 5", /stattarget=/],
      ["UNLOGGED history (emptied by a crash)", "ALTER TABLE %S.outbox_history SET UNLOGGED", /persistence=u/],
      ["a collation planted in the schema", "CREATE COLLATION %S.planted (provider = libc, locale = 'C')", /other-object|collation planted/],
      ["a text search configuration planted in the schema", "CREATE TEXT SEARCH CONFIGURATION %S.planted (COPY = pg_catalog.simple)", /ts-config planted/],
      ["an operator planted in the schema", "CREATE OPERATOR %S.=== (LEFTARG = int4, RIGHTARG = int4, FUNCTION = pg_catalog.int4eq)", /operator ===/],
    ];
    for (const [name, sql, expected] of tampers) {
      const x = await fresh();
      expect(await audit(x), `${name}: clean before`).toBe("");
      await admin.query(`SET ROLE ${x.owner}`);
      try { await admin.query(sql.replaceAll("%S", x.schema)); } finally { await admin.query("RESET ROLE"); }
      expect(await audit(x), name).toMatch(expected);
    }
  });
});

d("a decision takes effect at COMMIT", () => {
  let h: CoordinatorHarness;
  beforeAll(async () => { h = await coordinatorHarness("lc"); });
  afterAll(async () => { await h?.close(); });

  it("a transaction that holds complete_decision open past the lease is refused AT COMMIT (it holds the run lock, so nobody could take over meanwhile); the run stays APPROVED and a new claimer succeeds", async () => {
    const run = "lease-commit";
    await approvedRun(h, run);
    const w = identity(run, "w");
    const c = await h.store.claimRun({ ...w, leaseMs: 300 });
    const client = await h.pools.worker.connect();
    try {
      await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
      await client.query(`SELECT * FROM ${h.schema}.complete_decision($1, $2, $3, $4, $5, '{}'::jsonb)`, [run, w.workerId, c.fencingEpoch, w.claimToken, actionOf(run)]);
      await sleep(700);
      const res = await client.query("COMMIT").then(() => "committed", (e: Error) => e.message);
      expect(res).toMatch(/lease of run .* expired before its decision was committed/);
    } finally { await client.query("ROLLBACK").catch(() => undefined); client.release(); }
    expect((await h.store.getRun(run))?.state).toBe("APPROVED");
    const heir = identity(run, "heir");
    expect((await h.store.claimRun({ ...heir, leaseMs: 60_000 })).fencingEpoch).toBe(c.fencingEpoch + 1);
  });

  it("a decision committed within its lease is unaffected", async () => {
    const run = "lease-commit-ok";
    await approvedRun(h, run);
    const w = identity(run, "w");
    const c = await h.store.claimRun({ ...w, leaseMs: 60_000 });
    expect((await h.store.completeDecision({ ...w, fencingEpoch: c.fencingEpoch })).outbox.eventId).toContain(run);
    expect(CoordinatorError).toBeDefined();
  });
});
