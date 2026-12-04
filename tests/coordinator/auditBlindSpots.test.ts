/**
 * Blind spots of the audit found by the cold review of the third revision: each was replayed first as an audit that said "clean" while something was wrong. Plus the COMMIT-time lease check
 * (a decision takes effect at COMMIT, so a transaction held open past the lease cannot decide). Skipped without a database; mandatory in CI.
 */
import { randomBytes } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { CoordinatorError, CoordinatorInstallError, classify, auditCoordinatorSchema, grantCoordinatorRoles, installCoordinatorSchema, referenceFingerprint } from "../../src/coordinator/index.js";
import { TEST_DATABASE_URL, actionOf, approvedRun, coordinatorHarness, databaseAvailable, identity, sleep, type CoordinatorHarness } from "./harness.js";

vi.setConfig({ testTimeout: 120_000 }); // each test installs several schemas and derives a reference for each audit: slow on a loaded CI machine
const available = await databaseAvailable();
const d = describe.skipIf(!available);

d("audit blind spots (cold review, third revision)", () => {
  const tag = randomBytes(3).toString("hex");
  let admin: Pool;
  const dbName = new URL(TEST_DATABASE_URL).pathname.slice(1);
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

  async function fresh(beforeInstall?: (owner: string, roles: Record<string, string>) => Promise<void>, pool: Pool = admin): Promise<{ schema: string; owner: string; roles: Record<string, string> & { requester: string; reviewer: string; worker: string; dispatcher: string; operator: string; reader: string } }> {
    const i = ++n;
    const schema = `coord_bs${i}_${tag}`, owner = `cbo${i}_${tag}`;
    const roles = { requester: `cbq${i}_${tag}`, reviewer: `cbv${i}_${tag}`, worker: `cbw${i}_${tag}`, dispatcher: `cbd${i}_${tag}`, operator: `cbx${i}_${tag}`, reader: `cbr${i}_${tag}` };
    created.push({ schema, owner, roles: Object.values(roles) });
    await admin.query(`CREATE ROLE ${owner} NOLOGIN`);
    for (const r of Object.values(roles)) await admin.query(`CREATE ROLE ${r} LOGIN PASSWORD 'pw'`);
    if (beforeInstall) await beforeInstall(owner, roles);
    await installCoordinatorSchema(pool, { schema, owner });
    await grantCoordinatorRoles(pool, schema, owner, roles);
    return { schema, owner, roles };
  }
  const audit = (x: { schema: string; owner: string; roles: Record<string, string> }, pool: Pool = admin): Promise<string> =>
    auditCoordinatorSchema(pool, x.schema, x.owner, x.roles as never).then((v) => v.join("\n"));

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

  it("D1: an audit or an install of an EXISTING schema never skips the privileges: without the roles it refuses to answer; with them, a schema that PUBLIC can write is reported", async () => {
    const x = await fresh();
    await expect(installCoordinatorSchema(admin, { schema: x.schema, owner: x.owner })).rejects.toThrow(/pass `roles`/);
    await expect(auditCoordinatorSchema(admin, x.schema, x.owner, undefined as never)).rejects.toThrow(/needs the six application roles/);
    await expect(referenceFingerprint(admin, x.owner, undefined as never)).rejects.toThrow(/needs the six application roles/);
    expect(await installCoordinatorSchema(admin, { schema: x.schema, owner: x.owner, roles: x.roles })).toEqual({ created: false });
    await admin.query(`GRANT INSERT, UPDATE ON ALL TABLES IN SCHEMA ${x.schema} TO PUBLIC; GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA ${x.schema} TO PUBLIC; GRANT USAGE ON SCHEMA ${x.schema} TO PUBLIC`);
    expect(await audit(x)).toMatch(/unexpected or different in the live catalog/);
    await expect(installCoordinatorSchema(admin, { schema: x.schema, owner: x.owner, roles: x.roles })).rejects.toThrow(CoordinatorInstallError);
  });

  it("D3: an index that is not valid or not ready (a failed CREATE INDEX CONCURRENTLY leaves one: no longer maintained, no longer unique) is reported", async () => {
    const x = await fresh();
    expect(await audit(x)).toBe("");
    await admin.query(`UPDATE pg_index SET indisvalid = false WHERE indexrelid = '${x.schema}.outbox_one_decision_event'::regclass`);
    expect(await audit(x)).toMatch(/valid=false/);
    await admin.query(`UPDATE pg_index SET indisvalid = true, indisready = false WHERE indexrelid = '${x.schema}.outbox_one_decision_event'::regclass`);
    expect(await audit(x)).toMatch(/ready=false/);
  });

  it("database-wide settings that void the guarantees are reported (in a SCRATCH database: they affect every session of a database, so they must not touch the one the other suites use)", async () => {
    const scratch = `bs_${tag}`;
    await admin.query(`CREATE DATABASE ${scratch}`);
    const u = new URL(TEST_DATABASE_URL); u.pathname = `/${scratch}`;
    const sp = new Pool({ connectionString: u.toString(), max: 2 }); sp.on("error", () => undefined);
    try {
      const x = await fresh(undefined, sp);
      expect(await audit(x, sp)).toBe("");
      for (const [name, set, expected] of [["session_replication_role", "session_replication_role = replica", /session_replication_role/], ["synchronous_commit", "synchronous_commit = off", /synchronous_commit/]] as const) {
        await admin.query(`ALTER DATABASE ${scratch} SET ${set}`);
        expect(await audit(x, sp), name).toMatch(new RegExp(`database-wide or cluster-wide setting.*${expected.source}`));
        await admin.query(`ALTER DATABASE ${scratch} RESET ${name}`);
      }
      for (const v of ["'ON'", "'On'", "'REMOTE_APPLY'", "true", "'Yes'", "1"]) {
        await admin.query(`ALTER DATABASE ${scratch} SET synchronous_commit = ${v}`);
        expect(await audit(x, sp), `synchronous_commit = ${v} is as strong as on: not a violation, whatever its case`).toBe("");
        await admin.query(`ALTER DATABASE ${scratch} RESET synchronous_commit`);
      }
      for (const v of ["'OFF'", "'Local'", "'REMOTE_WRITE'", "false"]) {
        await admin.query(`ALTER DATABASE ${scratch} SET synchronous_commit = ${v}`);
        expect(await audit(x, sp), `synchronous_commit = ${v} is weaker than on`).toMatch(/synchronous_commit/);
        await admin.query(`ALTER DATABASE ${scratch} RESET synchronous_commit`);
      }
      await admin.query(`ALTER DATABASE ${scratch} SET synchronous_commit = remote_apply`);
      expect(await audit(x, sp), "a STRONGER durability setting is not a violation").toBe("");
      await admin.query(`ALTER DATABASE ${scratch} RESET synchronous_commit`);
      expect(await audit(x, sp)).toBe("");
    } finally { await sp.end().catch(() => undefined); await admin.query(`DROP DATABASE IF EXISTS ${scratch} WITH (FORCE)`).catch(() => undefined); }
  });

  it("deployment configuration that voids the guarantees is reported: the owner's CREATE rights and objects outside the schema, database-wide settings, parameter grants", async () => {
    const cases: [string, (x: Awaited<ReturnType<typeof fresh>>) => Promise<void>, (x: Awaited<ReturnType<typeof fresh>>) => Promise<void>, RegExp][] = [
      ["owner may CREATE in the database", (x) => admin.query(`GRANT CREATE ON DATABASE ${dbName} TO ${x.owner}`).then(() => undefined), (x) => admin.query(`REVOKE CREATE ON DATABASE ${dbName} FROM ${x.owner}`).then(() => undefined), /owner role can CREATE in the database/],
      ["owner may CREATE in another schema", (x) => admin.query(`CREATE SCHEMA ${x.schema}_x; GRANT CREATE ON SCHEMA ${x.schema}_x TO ${x.owner}`).then(() => undefined), (x) => admin.query(`DROP SCHEMA IF EXISTS ${x.schema}_x CASCADE`).then(() => undefined), /owner role can CREATE in schema/],
      ["owner owns a table elsewhere (without any CREATE right)", (x) => admin.query(`CREATE SCHEMA ${x.schema}_x; CREATE TABLE ${x.schema}_x.t (a int); ALTER TABLE ${x.schema}_x.t OWNER TO ${x.owner}`).then(() => undefined), (x) => admin.query(`DROP SCHEMA IF EXISTS ${x.schema}_x CASCADE`).then(() => undefined), /owns relation/],
      ["owner owns a function elsewhere (without any CREATE right)", (x) => admin.query(`CREATE SCHEMA ${x.schema}_x; CREATE FUNCTION ${x.schema}_x.f() RETURNS int LANGUAGE sql AS 'SELECT 1'; ALTER FUNCTION ${x.schema}_x.f() OWNER TO ${x.owner}`).then(() => undefined), (x) => admin.query(`DROP SCHEMA IF EXISTS ${x.schema}_x CASCADE`).then(() => undefined), /owns function/],
      ["parameter grant on session_replication_role", (x) => admin.query(`GRANT SET ON PARAMETER session_replication_role TO ${x.roles.worker}`).then(() => undefined), (x) => admin.query(`REVOKE SET ON PARAMETER session_replication_role FROM ${x.roles.worker}`).then(() => undefined), /may SET session_replication_role/],
    ];
    for (const [name, apply, undo, expected] of cases) {
      const x = await fresh();
      expect(await audit(x), `${name}: clean before`).toBe("");
      await apply(x);
      try { expect(await audit(x), name).toMatch(expected); } finally { await undo(x); }
      expect(await audit(x), `${name}: clean after`).toBe("");
    }
  });

});

d("the lease at COMMIT is a best-effort check, and the temp-object shadowing is closed", () => {
  let h: CoordinatorHarness;
  beforeAll(async () => { h = await coordinatorHarness("lc"); });
  afterAll(async () => { await h?.close(); });

  it("a COOPERATIVE worker that holds complete_decision open past the lease is refused at COMMIT, typed CLAIM_EXPIRED (it holds the run lock, so nobody could take over meanwhile); the run stays APPROVED and a new claimer succeeds", async () => {
    const run = "lease-commit";
    await approvedRun(h, run);
    const w = identity(run, "w");
    const c = await h.store.claimRun({ ...w, leaseMs: 300 });
    const client = await h.pools.worker.connect();
    try {
      await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
      await client.query(`SELECT * FROM ${h.schema}.complete_decision($1, $2, $3, $4, $5, '{}'::jsonb)`, [run, w.workerId, c.fencingEpoch, w.claimToken, actionOf(run)]);
      await sleep(700);
      const res = await client.query("COMMIT").then(() => "committed", (e: Error) => e);
      expect((res as Error).message).toMatch(/claim expired or was released before the decision was committed/);
      expect((classify(res, true) as CoordinatorError).code, "typed as CLAIM_EXPIRED, a definite answer").toBe("CLAIM_EXPIRED");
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

  it("KNOWN LIMIT (contract, not a guarantee): a HOSTILE worker skips the COMMIT-time lease check with SET CONSTRAINTS ... IMMEDIATE (no privilege needed) and decides after its lease expired; nobody else could act meanwhile because it holds the run lock", async () => {
    const run = "lease-bypass";
    await approvedRun(h, run);
    const w = identity(run, "w");
    const c = await h.store.claimRun({ ...w, leaseMs: 300 });
    const client = await h.pools.worker.connect();
    try {
      await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
      await client.query(`SET CONSTRAINTS ${h.schema}.runs_outbox_pairing IMMEDIATE`);
      await client.query(`SELECT * FROM ${h.schema}.complete_decision($1, $2, $3, $4, $5, '{}'::jsonb)`, [run, w.workerId, c.fencingEpoch, w.claimToken, actionOf(run)]);
      await sleep(700);
      await client.query("COMMIT");
    } finally { await client.query("ROLLBACK").catch(() => undefined); client.release(); }
    expect((await h.store.getRun(run))?.state, "documented: the decision was committed although its lease had expired").toBe("DECIDED");
  });

  it("D2: a temporary table named like a type (record, text, int4, ...) cannot weaken any dispatcher or operator function: a contested decision is STILL refused an attempt, and the operator closure still works", async () => {
    const run = "shadow";
    await approvedRun(h, run);
    const w = identity(run, "w");
    const c = await h.store.claimRun({ ...w, leaseMs: 60_000 });
    const ev = (await h.store.completeDecision({ ...w, fencingEpoch: c.fencingEpoch })).outbox.eventId;
    await h.store.recordDecision({ runId: run, decisionId: "late", kind: "REJECT", reviewerId: "carol" }); // contested: latch raised
    const dsp = await h.pools.dispatcher.connect();
    try {
      for (const name of ["record", "text", "int4", "int8", "bool", "jsonb"]) {
        await dsp.query(`CREATE TEMP TABLE "${name}" (run_id text, kind text, status text, attempts int, late_refusal_count bigint, late_revocation_count bigint, a int)`);
        const res = await dsp.query(`SELECT ${h.schema}.outbox_record_attempt($1)`, [ev]).then(() => "ATTEMPTED", (e: Error & { detail?: string }) => e.detail ?? e.message);
        await dsp.query(`DROP TABLE pg_temp."${name}"`);
        expect(res, `temp table named ${name}`).toBe("BLOCKED_BY_LATE_SIGNAL");
      }
    } finally { dsp.release(); }
    expect((await h.store.getOutbox(run))?.attempts).toBe(0);
    // the operator function, on an event that WAS attempted and is uncertain (a late-refusal event is not contested)
    const lateEv = (await h.store.getRun(run))?.lateRefusalCount === 1 ? `coordinator:v1:${run}:RUN_LATE_REFUSAL:late` : "";
    await h.store.recordOutboxAttempt(lateEv);
    await h.store.markOutboxUncertain(lateEv, { reason: "no answer from the provider" });
    const op = await h.pools.operator.connect();
    try {
      await op.query('CREATE TEMP TABLE "text" (a int)');
      await op.query('CREATE TEMP TABLE "record" (a int)');
      await op.query(`SELECT ${h.schema}.outbox_resolve_uncertain($1, 'NOT_DELIVERED', 'operator1', 'checked the provider ledger: nothing')`, [lateEv]);
    } finally { op.release(); }
    expect((await h.store.listOutboxByStatus("RESOLVED_NOT_DELIVERED", 1000)).map((e) => e.eventId)).toContain(lateEv);
  });

  it("D2 (static): no variable declaration or cast in any function body (plpgsql or SQL) names a built-in type without the pg_catalog qualification; the scanner itself is checked on forms a naive one misses", async () => {
    const types = "text|record|int2|int4|int8|bool|jsonb|json|timestamptz|timestamp|date|interval|bytea|numeric|uuid|varchar|bigint|integer|boolean|smallint|oid|name|regclass|regtype|float8";
    const scan = (src: string): string[] => {
      const code = src.replace(/--[^\n]*/g, "").replace(/'(?:[^']|'')*'/g, "''").toLowerCase();
      return [
        ...[...code.matchAll(new RegExp(`^\\s*[a-z_][a-z0-9_]*\\s+(?:constant\\s+)?(?:${types})\\s*(?:\\[\\s*\\])?\\s*(?:not\\s+null\\s*)?(?:default\\b|:=|;)`, "gm"))].map((m) => m[0].trim()),
        ...[...code.matchAll(new RegExp(`::\\s*(?:${types})\\b`, "g"))].map((m) => m[0]),
        ...[...code.matchAll(new RegExp(`cast\\s*\\([^)]*\\bas\\s+(?:${types})\\b`, "g"))].map((m) => m[0]),
      ];
    };
    for (const naive of ["x text[];", "x TEXT;", "x text NOT NULL := 1;", "x CONSTANT text := 1;", "x text DEFAULT 1;", "x interval;", "x json;", "y := z:: text;", "y := CAST(z AS text);", "y := z::INT4;"]) expect(scan(naive), `the scanner must see: ${naive}`).not.toEqual([]);
    for (const fine of ["x pg_catalog.text;", "y := z::pg_catalog.text;", "r ${S}.runs%ROWTYPE;", "y := CAST(z AS pg_catalog.text);"]) expect(scan(fine), `the scanner must accept: ${fine}`).toEqual([]);
    const rows = (await h.owner.query(`SELECT p.proname, p.prosrc FROM pg_proc p WHERE p.pronamespace = $1::regnamespace AND p.prolang IN (SELECT oid FROM pg_language WHERE lanname IN ('plpgsql', 'sql'))`, [h.schema])).rows as { proname: string; prosrc: string }[];
    expect(rows.length).toBeGreaterThan(20);
    for (const { proname, prosrc } of rows) expect(scan(prosrc), `function ${proname}`).toEqual([]);
  });
});
