import { sql } from "drizzle-orm";
import type { AgentState } from "@continuum/contracts";
import type { Database, Transaction } from "./scheduler-tx.ts";

export type WorkspaceArtifact = {
  digest: string;
  sizeBytes: number;
  imageDigest: string;
};
export type WorkspaceCheckpoint = WorkspaceArtifact & {
  checkpointId: string;
  runId: string;
  parentCheckpointId: string | null;
  stepIndex: number;
  eventSeq: number;
  state: {
    schemaVersion: 1;
    scriptVersion: 1;
    nextStepIndex: number;
    agent?: AgentState;
  };
  createdAt: string;
};

const columns = sql`c.id AS "checkpointId", c.run_id AS "runId", c.parent_checkpoint_id AS "parentCheckpointId",
  c.step_index AS "stepIndex", c.event_seq AS "eventSeq", c.state_json AS state, c.created_at AS "createdAt",
  c.artifact_digest AS digest, c.image_digest AS "imageDigest", a.size_bytes AS "sizeBytes"`;

export async function appendCheckpoint(
  tx: Transaction,
  runId: string,
  stepIndex: number,
  parentId: string | null,
  eventSeq: number,
  artifact: WorkspaceArtifact,
  agent?: AgentState,
) {
  await tx.execute(sql`
    INSERT INTO continuum.artifacts (digest, size_bytes)
    VALUES (${artifact.digest}, ${artifact.sizeBytes}) ON CONFLICT (digest) DO NOTHING
  `);
  const checkpoint = (
    await tx.execute<{ id: string }>(sql`
    INSERT INTO continuum.checkpoints
      (run_id, step_index, event_seq, parent_checkpoint_id, artifact_digest, state_json, image_digest)
    SELECT ${runId}::uuid, ${stepIndex}::int, ${eventSeq}::int, ${parentId}::uuid, a.digest,
           ${JSON.stringify({ schemaVersion: 1, scriptVersion: 1, nextStepIndex: stepIndex + 1, agent })}::jsonb,
           ${artifact.imageDigest}::text
    FROM continuum.artifacts a WHERE a.digest = ${artifact.digest} AND a.size_bytes = ${artifact.sizeBytes}
    RETURNING id
  `)
  ).rows[0];
  if (!checkpoint) throw new Error("Checkpoint artifact metadata conflict");
  await tx.execute(
    sql`UPDATE continuum.runs SET current_checkpoint_id = ${checkpoint.id} WHERE id = ${runId}`,
  );
  return checkpoint.id;
}

export async function getWorkspaceCheckpoint(
  db: Database | Transaction,
  runId: string,
  checkpointId: string,
) {
  return (
    await db.execute<WorkspaceCheckpoint>(sql`
    SELECT ${columns}
    FROM continuum.checkpoints c JOIN continuum.artifacts a ON a.digest = c.artifact_digest
    WHERE c.id = ${checkpointId} AND c.run_id = ${runId}
  `)
  ).rows[0];
}

export async function listWorkspaceCheckpoints(db: Database, runId: string) {
  return (
    await db.execute<WorkspaceCheckpoint>(sql`
    SELECT ${columns}
    FROM continuum.checkpoints c JOIN continuum.artifacts a ON a.digest = c.artifact_digest
    WHERE c.run_id = ${runId} ORDER BY c.step_index
  `)
  ).rows;
}
