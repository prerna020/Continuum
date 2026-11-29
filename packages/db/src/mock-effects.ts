import type { EffectReceipt, EffectRequest } from "@continuum/contracts";
import { sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { RunError } from "./errors.ts";
import { transact } from "./scheduler-tx.ts";
import type { Database } from "./scheduler-tx.ts";

type MockRow = {
  request_hash: string;
  policy: string;
  generation: number;
  sealed: boolean;
  dispatch_count: number;
  receipt: EffectReceipt | null;
};

export function mockEffect(
  db: Database,
  request: EffectRequest,
  action: "dispatch" | "reconcile",
) {
  return transact(db, async (tx) => {
    const { key, requestHash, policy, generation, fault } = request;
    // This ledger is committed by the separate HTTP service, independently of the scheduler.
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtextextended(${"continuum-mock:" + key}, 0))`,
    );
    await tx.execute(sql`
      INSERT INTO continuum_mock.effects (key, request_hash, policy, generation)
      VALUES (${key}, ${requestHash}, ${policy}, 1) ON CONFLICT (key) DO NOTHING
    `);
    const row = (
      await tx.execute<MockRow>(
        sql`SELECT * FROM continuum_mock.effects WHERE key = ${key}`,
      )
    ).rows[0];
    if (!row || row.request_hash !== requestHash || row.policy !== policy) {
      throw new RunError(
        409,
        "REQUEST_CONFLICT",
        "Mock effect request does not match its ledger.",
      );
    }
    const conflict = () =>
      new RunError(
        409,
        "GENERATION_CONFLICT",
        "This mock effect generation cannot be dispatched.",
      );
    if (action === "reconcile") {
      if (generation !== row.generation) throw conflict();
      await tx.execute(
        sql`UPDATE continuum_mock.effects SET sealed = true WHERE key = ${key}`,
      );
      return { drop: false, receipt: row.receipt };
    }
    const reopening =
      generation === row.generation + 1 &&
      row.sealed &&
      !row.receipt &&
      policy === "unsafe";
    if (!reopening && (generation !== row.generation || row.sealed))
      throw conflict();
    const initial = generation === 1 && row.dispatch_count === 0;
    const drop =
      initial &&
      (fault === "drop_before_apply" || fault === "drop_after_apply");
    const apply =
      !(initial && fault === "drop_before_apply") &&
      !(policy === "idempotent" && row.receipt);
    const receipt = apply ? { id: randomUUID(), key, generation } : row.receipt;
    await tx.execute(sql`
      UPDATE continuum_mock.effects SET generation = ${generation}, sealed = false,
        dispatch_count = dispatch_count + 1, application_count = application_count + ${apply ? 1 : 0},
        receipt = ${receipt ? JSON.stringify(receipt) : null}::jsonb
      WHERE key = ${key}
    `);
    return { drop, receipt };
  });
}
