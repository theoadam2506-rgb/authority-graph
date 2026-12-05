/**
 * Deterministic identifiers of the dispatcher, with domain separation.
 *
 *   actionId        = "disp1-"      + hex(sha256("authority-dispatcher:v1:action\0" + runId + "\0" + actionDigest + "\0" + generation))
 *   idempotencyKey  = "disp1-idem-" + hex(sha256("authority-dispatcher:v1:idem\0"   + eventId))
 *
 * - The two domains are different tags AND different prefixes, so an action id can never equal an idempotency key (or the hash of another domain) for any inputs.
 * - Fields are separated by NUL, which none of them can contain (each is validated against a pattern without it), so the encoding is injective: two different tuples never serialize to the same bytes.
 * - The idempotency key depends on the EVENT ID ONLY: it is identical across generations, so a re-authorization under a new generation can never make a target that deduplicates perform a second effect.
 * - The same formulas are recomputed in SQL (ddl.ts) and a test pins TypeScript and SQL to the same output; the database never accepts an id from a caller.
 */
import { sha256Hex } from "./canonicalJson.js";

export const ACTION_DOMAIN = "authority-dispatcher:v1:action";
export const IDEMPOTENCY_DOMAIN = "authority-dispatcher:v1:idem";
export const ACTION_ID_PREFIX = "disp1-";
export const IDEMPOTENCY_PREFIX = "disp1-idem-";

/** Run ids: the coordinator's NAME pattern (ASCII, no ":" and no NUL). */
export const RUN_ID_RE = "^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$";
export const RUN_ID_PATTERN = new RegExp(RUN_ID_RE);
export const DIGEST_PATTERN = /^[0-9a-f]{64}$/;
export const DECISION_KIND = "RUN_APPROVED_DECIDED";
export const EVENT_ID_RE = `^coordinator:v1:([A-Za-z0-9][A-Za-z0-9._-]{0,127}):${DECISION_KIND}$`;
export const EVENT_ID_PATTERN = new RegExp(EVENT_ID_RE);
export const MAX_GENERATION = 2_147_483_647;

export class IdentifierError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "IdentifierError";
  }
}

export function assertRunId(runId: string): string {
  if (typeof runId !== "string" || !RUN_ID_PATTERN.test(runId)) throw new IdentifierError("invalid run id");
  return runId;
}
export function assertDigest(digest: string): string {
  if (typeof digest !== "string" || !DIGEST_PATTERN.test(digest)) throw new IdentifierError("invalid action digest (lowercase sha-256 hex expected)");
  return digest;
}
export function assertGeneration(generation: number): number {
  if (!Number.isSafeInteger(generation) || generation < 1 || generation > MAX_GENERATION) throw new IdentifierError("invalid generation (1 to 2147483647)");
  return generation;
}
export function assertEventId(eventId: string): string {
  if (typeof eventId !== "string" || !EVENT_ID_PATTERN.test(eventId)) throw new IdentifierError("invalid event id (a coordinator RUN_APPROVED_DECIDED event id is expected)");
  return eventId;
}

/** The coordinator event id of the decision of a run. */
export function decisionEventId(runId: string): string {
  return `coordinator:v1:${assertRunId(runId)}:${DECISION_KIND}`;
}
/** The run id inside a decision event id. */
export function runIdOfEvent(eventId: string): string {
  const m = EVENT_ID_PATTERN.exec(assertEventId(eventId));
  return m![1]!;
}

export function deriveActionId(input: { readonly runId: string; readonly actionDigest: string; readonly generation: number }): string {
  const text = `${ACTION_DOMAIN}\0${assertRunId(input.runId)}\0${assertDigest(input.actionDigest)}\0${assertGeneration(input.generation)}`;
  return `${ACTION_ID_PREFIX}${sha256Hex(text)}`;
}

export function deriveIdempotencyKey(eventId: string): string {
  return `${IDEMPOTENCY_PREFIX}${sha256Hex(`${IDEMPOTENCY_DOMAIN}\0${assertEventId(eventId)}`)}`;
}
