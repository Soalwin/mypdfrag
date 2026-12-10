import { and, eq, sql } from "drizzle-orm";
import express, { type Router } from "express";
import { z } from "zod";
import type { Database } from "../db";
import { documents, documentVersions, messages, userState } from "../db/schema";

type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];
const deletion = z.strictObject({ confirmDeletion: z.literal(true) });

export function lockCorpus(tx: Transaction, userId: string) {
  return tx.select().from(userState).where(eq(userState.userId, userId)).for("update");
}

export async function advanceCorpus(tx: Transaction, userId: string, clearHistory: boolean) {
  if (clearHistory) await tx.delete(messages).where(eq(messages.userId, userId));
  const [state] = await tx.update(userState).set({ corpusRevision: sql`${userState.corpusRevision} + 1` })
    .where(eq(userState.userId, userId)).returning({ revision: userState.corpusRevision });
  return state.revision;
}

export function mountDeletion(router: Router, db: Database, cancelIngestion?: (versionIds: string[]) => void) {
  router.delete("/documents/:id", express.json({ limit: "2kb", inflate: false }), async (req, res) => {
    const userId: string = res.locals.userId;
    const scope = and(eq(documents.id, req.params.id), eq(documents.userId, userId));
    const result = await db.transaction(async (tx) => {
      const [state] = await lockCorpus(tx, userId);
      const [owned] = await tx.select({ id: documents.id }).from(documents).where(scope);
      if (!state || !owned) return { status: 404, code: "NOT_FOUND" } as const;
      if (!deletion.safeParse(req.body).success) return { status: 422, code: "DELETION_CONFIRMATION_REQUIRED" } as const;
      const versions = await tx.select({ id: documentVersions.id }).from(documentVersions)
        .where(eq(documentVersions.documentId, owned.id));

      const revision = await advanceCorpus(tx, userId, true);
      await tx.update(documents).set({ currentVersionId: null }).where(scope);
      await tx.delete(documents).where(scope);
      return { documentId: owned.id, revision, versionIds: versions.map(({ id }) => id) };
    });
    if (result.status !== undefined) {
      res.status(result.status).json({ code: result.code });
      return;
    }
    cancelIngestion?.(result.versionIds);
    res.json({ documentId: result.documentId, revision: result.revision });
  });
}
