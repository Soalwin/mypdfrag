import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { and, asc, eq, gt, lte, ne, or, sql } from "drizzle-orm";
import type { Database } from "../db";
import { chunks, documents, documentVersions, jobs } from "../db/schema";
import { advanceCorpus, lockCorpus } from "../documents/lifecycle";
import { chunkPage, type TableContext } from "./chunks";
import { embeddingVersion, type Embedder } from "./embeddings";
import { IngestionError } from "./errors";
import { extractComplexPage, type Transcribe } from "./extraction";
import { openPdf } from "./pdf";

export const leaseMs = 90_000;
const maxAttempts = 3;
const pollMs = 750;

const ownsJob = (id: string, token: string, now: Date) => and(
  eq(jobs.id, id), eq(jobs.leaseToken, token), eq(jobs.status, "running"), gt(jobs.leaseExpiresAt, now),
);

export async function claimJob(db: Database, now = new Date()) {
  return db.transaction(async (tx) => {
    const [candidate] = await tx.select({
      job: jobs, documentId: documents.id, userId: documents.userId,
      pageCount: documentVersions.pageCount, embeddingVersion: documentVersions.embeddingVersion,
    }).from(jobs)
      .innerJoin(documentVersions, eq(jobs.versionId, documentVersions.id))
      .innerJoin(documents, eq(documentVersions.documentId, documents.id))
      .where(and(eq(documentVersions.status, "processing"), or(
        and(eq(jobs.status, "queued"), lte(jobs.nextRunAt, now)),
        and(eq(jobs.status, "running"), lte(jobs.leaseExpiresAt, now)),
      ))).orderBy(asc(jobs.nextRunAt), asc(jobs.createdAt)).limit(1).for("update", { of: jobs });
    if (!candidate) return null;

    if (candidate.job.attempts >= maxAttempts) {
      await tx.update(jobs).set({
        status: "failed", leaseToken: null, leaseExpiresAt: null, lastError: "INGESTION_RETRY_EXHAUSTED", updatedAt: now,
      }).where(eq(jobs.id, candidate.job.id));
      await tx.update(documentVersions).set({ status: "failed", error: "INGESTION_RETRY_EXHAUSTED" })
        .where(eq(documentVersions.id, candidate.job.versionId));
      return null;
    }
    const token = randomUUID();
    const [job] = await tx.update(jobs).set({
      status: "running", leaseToken: token, leaseExpiresAt: new Date(now.getTime() + leaseMs),
      attempts: candidate.job.attempts + 1, updatedAt: now,
    }).where(eq(jobs.id, candidate.job.id)).returning();
    return { ...candidate, job, token };
  });
}

type Claim = NonNullable<Awaited<ReturnType<typeof claimJob>>>;
type PageChunk = Pick<typeof chunks.$inferInsert, "content" | "tokenCount" | "embedding" | "extractionMethod">;

export async function checkpointPage(
  db: Database, claim: Claim, page: number, indexed: PageChunk[], continuation: TableContext | null,
  machineTranscribed: boolean,
) {
  return db.transaction(async (tx) => {
    const finalPage = page === claim.pageCount;
    if (finalPage) {
      const [state] = await lockCorpus(tx, claim.userId);
      if (!state) return false;
    }
    const now = new Date();
    const [live] = await tx.select({
      progress: jobs.processedPages, versionNumber: documentVersions.versionNumber,
    }).from(jobs)
      .innerJoin(documentVersions, eq(jobs.versionId, documentVersions.id))
      .where(and(ownsJob(claim.job.id, claim.token, now), eq(documentVersions.status, "processing")))
      .for("update", { of: jobs });
    if (!live || live.progress + 1 !== page || page > claim.pageCount) return false;

    if (indexed.length) await tx.insert(chunks).values(indexed.map((chunk, chunkIndex) => ({
      ...chunk, page, chunkIndex, id: randomUUID(), versionId: claim.job.versionId,
    }))).onConflictDoUpdate({
      target: [chunks.versionId, chunks.page, chunks.chunkIndex],
      set: {
        content: sql`excluded.content`, embedding: sql`excluded.embedding`,
        tokenCount: sql`excluded.token_count`, extractionMethod: sql`excluded.extraction_method`,
      },
    });
    await tx.update(jobs).set({
      processedPages: page, tableContext: finalPage ? null : continuation, updatedAt: now,
      ...(finalPage ? { status: "done", leaseToken: null, leaseExpiresAt: null, lastError: null } as const : {}),
    }).where(eq(jobs.id, claim.job.id));
    if (machineTranscribed || finalPage) {
      await tx.update(documentVersions).set({
        ...(machineTranscribed ? { machineTranscribed: true } : {}),
        ...(finalPage ? { status: "ready", error: null } as const : {}),
      }).where(eq(documentVersions.id, claim.job.versionId));
    }
    if (finalPage) {
      const replacement = live.versionNumber > 1;
      await advanceCorpus(tx, claim.userId, replacement);
      await tx.update(documents).set({ currentVersionId: claim.job.versionId, updatedAt: now })
        .where(and(eq(documents.id, claim.documentId), eq(documents.userId, claim.userId)));
      if (replacement) {
        await tx.delete(documentVersions).where(and(eq(documentVersions.documentId, claim.documentId),
          ne(documentVersions.id, claim.job.versionId)));
      }
    }
    return true;
  });
}

async function finishFailure(db: Database, claim: Claim, error: IngestionError, stopping: boolean) {
  await db.transaction(async (tx) => {
    const now = new Date();
    const queued = stopping || (error.retry && claim.job.attempts < maxAttempts);
    const backoff = 2_000 * 2 ** (claim.job.attempts - 1) + Math.random() * 1_000;
    const [updated] = await tx.update(jobs).set({
      status: queued ? "queued" : "failed", lastError: stopping ? null : error.code,
      leaseToken: null, leaseExpiresAt: null, updatedAt: now,
      ...(queued ? { nextRunAt: new Date(now.getTime() + (stopping ? 0 : Math.max(backoff, error.retryAfterMs))) } : {}),
      ...(stopping ? { attempts: claim.job.attempts - 1 } : {}),
    }).where(ownsJob(claim.job.id, claim.token, now)).returning({ versionId: jobs.versionId });
    if (updated && !queued) {
      await tx.update(documentVersions).set({ status: "failed", error: error.code })
        .where(and(eq(documentVersions.id, updated.versionId), eq(documentVersions.status, "processing")));
    }
  });
}

type Dependencies = {
  loadEmbedder: () => Promise<Embedder>;
  transcribe: Transcribe;
  activeJobs?: Map<string, AbortController>;
};

async function processJob(db: Database, claim: Claim, dependencies: Dependencies, stop: AbortSignal) {
  const lost = new AbortController();
  dependencies.activeJobs?.set(claim.job.versionId, lost);
  const signal = AbortSignal.any([stop, lost.signal]);
  const heartbeat = setInterval(() => {
    const now = new Date();
    void db.update(jobs).set({ leaseExpiresAt: new Date(now.getTime() + leaseMs), updatedAt: now })
      .where(ownsJob(claim.job.id, claim.token, now)).returning({ id: jobs.id })
      .then((updated) => { if (!updated.length) lost.abort(); }, () => lost.abort());
  }, leaseMs / 3);

  try {
    if (claim.embeddingVersion !== embeddingVersion) throw new IngestionError("REINDEX_REQUIRED");
    const [version] = await db.select({ file: documentVersions.file }).from(documentVersions)
      .where(and(eq(documentVersions.id, claim.job.versionId), eq(documentVersions.status, "processing")));
    if (!version) return;
    const pdf = await openPdf(version.file, signal);
    try {
      if (pdf.pageCount !== claim.pageCount) throw new IngestionError("PDF_PAGE_UNREADABLE");
      let continuation = claim.job.tableContext;
      for (let page = claim.job.processedPages + 1; page <= claim.pageCount; page++) {
        signal.throwIfAborted();
        const local = await pdf.extract(page);
        const method = local.mode === "scanned" ? "gemini-scanned" : local.mode === "complex" ? "gemini-layout" : "local";
        const blocks = local.mode === "blank" ? [] : local.mode === "local"
          ? local.blocks ?? [{ kind: "prose" as const, text: local.text, title: "", headers: [], rows: [], notes: [] }]
          : await extractComplexPage(local, await pdf.split(page), dependencies.transcribe, signal);
        const indexed: PageChunk[] = [];
        if (blocks.length) {
          const embedder = await dependencies.loadEmbedder();
          signal.throwIfAborted();
          const result = chunkPage(blocks, embedder.count, continuation);
          for (let offset = 0; offset < result.chunks.length; offset += 8) {
            const batch = result.chunks.slice(offset, offset + 8);
            const vectors = await embedder.embed(batch.map(({ content }) => content));
            signal.throwIfAborted();
            indexed.push(...batch.map((chunk, index) => ({ ...chunk, embedding: vectors[index], extractionMethod: method })));
          }
          continuation = result.continuation;
        } else {
          continuation = null;
        }
        signal.throwIfAborted();
        if (!await checkpointPage(db, claim, page, indexed, continuation, method !== "local")) return;
      }
    } finally {
      await pdf.close();
    }
  } catch (error) {
    if (lost.signal.aborted && !stop.aborted) return;
    await finishFailure(db, claim, error instanceof IngestionError ? error : new IngestionError("INGESTION_FAILED"), stop.aborted);
  } finally {
    clearInterval(heartbeat);
    dependencies.activeJobs?.delete(claim.job.versionId);
  }
}

export function startIngestion(db: Database, dependencies: Dependencies) {
  const controller = new AbortController();
  const { signal } = controller;
  const done = (async () => {
    while (!signal.aborted) {
      try {
        const claim = await claimJob(db);
        if (claim) {
          await processJob(db, claim, dependencies, signal);
          continue;
        }
      } catch {
        if (!signal.aborted) console.error("Ingestion polling failed. The worker will retry.");
      }
      await sleep(pollMs, undefined, { signal }).catch(() => undefined);
    }
  })();
  return async () => {
    controller.abort();
    await done;
  };
}
