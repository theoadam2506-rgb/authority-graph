/**
 * (1) Every coordinator transaction is explicitly READ COMMITTED, even on a pool whose sessions default to REPEATABLE READ (the same rule as the event stores:
 *     docs/v1/PG_TRANSACTION_ISOLATION.md). Under REPEATABLE READ the row-lock + conditional-update protocol would raise serialization failures instead of waiting.
 * (2) Module boundary: src/coordinator imports nothing from the SDK, the engine or the domain; nothing outside src/coordinator imports it; the public SDK entry point
 *     does not mention it. The engine and the SDK are untouched by this module.
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Pool } from "pg";
import { Pool as PgPool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BEGIN_READ_COMMITTED } from "../../src/storage/postgresEventStore.js";
import { TEST_POOL_MAX, trackPool } from "../storage/pgTestSchema.js";
import { REQUESTER, TestStore, coordinatorHarness, databaseAvailable, identity, type CoordinatorHarness } from "./harness.js";

const available = await databaseAvailable();

describe.skipIf(!available)("explicit READ COMMITTED", () => {
  let h: CoordinatorHarness;
  beforeAll(async () => { h = await coordinatorHarness("iso"); });
  afterAll(async () => { await h?.close(); });

  it("every transaction the coordinator opens is READ COMMITTED, whatever the session default, and concurrent decisions do not hit serialization failures", async () => {
    const rrPool = (role: string): Pool => trackPool(new PgPool({ connectionString: h.urlFor(role), max: TEST_POOL_MAX, options: "-c default_transaction_isolation=repeatable\\ read" }));
    const raw = { requester: rrPool(h.roles.requester), reviewer: rrPool(h.roles.reviewer), worker: rrPool(h.roles.worker), dispatcher: rrPool(h.roles.dispatcher), operator: rrPool(h.roles.operator), reader: rrPool(h.roles.reader) };
    try {
      const probe = await raw.reviewer.connect(); await probe.query("BEGIN"); expect((await probe.query("SHOW transaction_isolation")).rows[0].transaction_isolation).toBe("repeatable read"); await probe.query("ROLLBACK"); probe.release();
      const begins: string[] = [];
      const recording = (pool: Pool): Pool => new Proxy(pool, { get(t, p, r) { if (p === "connect") return async () => { const c = await t.connect(); return new Proxy(c, { get(ct, cp, cr) { if (cp === "query") return (...a: any[]) => { const text = String(typeof a[0] === "string" ? a[0] : a[0]?.text); if (/^\s*BEGIN/.test(text)) begins.push(text.trim()); return (ct.query as any)(...a); }; const v = Reflect.get(ct, cp, cr); return typeof v === "function" ? v.bind(ct) : v; } }); }; const v = Reflect.get(t, p, r); return typeof v === "function" ? v.bind(t) : v; } }) as Pool;
      const store = new TestStore({ requester: recording(raw.requester), reviewer: recording(raw.reviewer), worker: recording(raw.worker), dispatcher: recording(raw.dispatcher), operator: recording(raw.operator), reader: raw.reader }, { schema: h.schema });
      const r = "iso-1";
      await store.createRun({ runId: r, requestedBy: REQUESTER });
      await store.requestApproval({ runId: r, actor: REQUESTER, sensitivity: "ORDINARY", requiredApprovals: 2 });
      const results = await Promise.allSettled(Array.from({ length: 12 }, (_, i) => store.recordDecision({ runId: r, decisionId: `d${i}`, kind: "APPROVE", reviewerId: `rev${i}` })));
      expect(results.filter((x) => x.status === "rejected")).toEqual([]);
      const w = identity(r, "w");
      const c = await store.claimRun({ ...w, leaseMs: 60_000 });
      await store.completeDecision({ ...w, fencingEpoch: c.fencingEpoch });
      const ev = (await store.getOutbox(r))!.eventId;
      await store.recordOutboxAttempt(ev);
      await store.markOutboxDispatched(ev);
      expect(begins.length).toBeGreaterThan(15);
      expect(new Set(begins)).toEqual(new Set([BEGIN_READ_COMMITTED]));
    } finally { for (const p of Object.values(raw)) await p.end(); }
  });
});

describe("module boundary", () => {
  const ROOT = fileURLToPath(new URL("../../", import.meta.url));
  const walk = (dir: string): string[] => readdirSync(dir).flatMap((f) => { const p = path.join(dir, f); return statSync(p).isDirectory() ? walk(p) : p.endsWith(".ts") ? [p] : []; });
  const imports = (file: string): string[] => [...readFileSync(file, "utf8").matchAll(/(?:from|import)\s*\(?\s*["']([^"']+)["']/g)].map((m) => m[1]!);

  it("src/coordinator imports only itself, pg, node:*, and the three transaction helpers of the PostgreSQL event store", () => {
    for (const file of walk(path.join(ROOT, "src/coordinator"))) {
      for (const spec of imports(file)) {
        if (spec.startsWith("./") || spec === "pg" || spec.startsWith("node:")) continue;
        expect(spec, `${path.relative(ROOT, file)}`).toBe("../storage/postgresEventStore.js");
      }
    }
  });
  it("nothing outside src/coordinator (and its tests) imports the module: the engine, the storage layer, the SDK and the public entry points are unchanged", () => {
    for (const file of walk(path.join(ROOT, "src"))) {
      if (file.includes(`${path.sep}coordinator${path.sep}`)) continue;
      // the dispatcher (src/dispatcher) names the coordinator's event ids and documents the relation, but never IMPORTS it: that is asserted by tests/dispatcher/install.test.ts (module boundary)
      if (file.includes(`${path.sep}dispatcher${path.sep}`)) { expect(readFileSync(file, "utf8"), path.relative(ROOT, file)).not.toMatch(/from\s+"[^"]*coordinator/); continue; }
      expect(readFileSync(file, "utf8"), path.relative(ROOT, file)).not.toMatch(/coordinator/i);
    }
    const pkg = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8")) as { exports?: Record<string, unknown>; files?: string[] };
    expect(JSON.stringify(pkg.exports ?? {})).not.toMatch(/coordinator/);
  });
});
