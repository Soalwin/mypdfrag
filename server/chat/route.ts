import { randomUUID } from "node:crypto";
import { and, desc, eq, gt, inArray } from "drizzle-orm";
import express, { type Router } from "express";
import { z } from "zod";
import type { Database } from "../db";
import { chunks, citations, documents, documentVersions, messages, session, userState } from "../db/schema";
import { GeminiError, type GenerateJson } from "../gemini";
import { lockCorpus } from "../documents/lifecycle";
import { queryPrefix, type Embedder } from "../ingestion/embeddings";
import { answerQuestion, refusal, rewriteQuestion } from "./answer";
import { readyOwned, retrieve, sourceFields, sourceLink } from "./retrieval";

export type ChatDependencies = { generate: GenerateJson; loadEmbedder: () => Promise<Embedder> };
const input = z.strictObject({ question: z.string().trim().min(1).max(2000).refine((value) => !value.includes("\0")) });
const maxConcurrent = 4;

async function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  let onAbort: () => void = () => {};
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason);
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([work, aborted]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

export function mountChat(router: Router, db: Database, dependencies: ChatDependencies) {
  const active = new Set<string>();
  const json = express.json({ limit: "12kb", inflate: false });
  router.post("/messages", json, async (req, res) => {
    const parsed = input.safeParse(req.body);
    if (!parsed.success) {
      res.status(422).json({ code: "INVALID_QUESTION" });
      return;
    }
    const userId: string = res.locals.userId;
    const sessionId: string = res.locals.sessionId;
    if (active.has(userId) || active.size >= maxConcurrent) {
      res.set("Retry-After", "3").status(429).json({ code: "CHAT_BUSY" });
      return;
    }

    active.add(userId);
    const disconnected = new AbortController();
    const disconnect = () => disconnected.abort();
    res.once("close", disconnect);
    const deadline = AbortSignal.any([AbortSignal.timeout(55_000), disconnected.signal]);
    const question = parsed.data.question;
    try {
      const snapshot = await db.transaction(async (tx) => {
        const [state] = await tx.select().from(userState).where(eq(userState.userId, userId)).for("share");
        if (!state) return null;
        const [ready] = await tx.select({ chunkId: chunks.id }).from(chunks)
          .innerJoin(documentVersions, eq(chunks.versionId, documentVersions.id))
          .innerJoin(documents, eq(documentVersions.documentId, documents.id)).where(readyOwned(userId)).limit(1);
        const history = ready ? (await tx.select({ role: messages.role, content: messages.content }).from(messages)
          .where(and(eq(messages.userId, userId), eq(messages.corpusRevision, state.corpusRevision)))
          .orderBy(desc(messages.sequence)).limit(6)).reverse().map((turn) => ({ ...turn, content: turn.content.slice(0, 700) })) : [];
        return { revision: state.corpusRevision, history, ready: !!ready };
      });
      if (!snapshot) {
        res.status(401).json({ code: "UNAUTHENTICATED" });
        return;
      }

      const queries: Array<{ text: string; vector: number[] | null }> = [{ text: question, vector: null }];
      if (snapshot.ready) {
        const rewrite = await rewriteQuestion(dependencies.generate, question, snapshot.history, deadline);
        if (rewrite !== question) queries.push({ text: rewrite, vector: null });
        const embedder = await untilAborted(dependencies.loadEmbedder(), deadline);
        const encodable = queries.filter(({ text }) => embedder.count(queryPrefix + text) <= 512);
        if (encodable.length) {
          const vectors = await untilAborted(embedder.embed(encodable.map(({ text }) => queryPrefix + text)), deadline);
          encodable.forEach((query, index) => { query.vector = vectors[index]; });
        }
      }
      deadline.throwIfAborted();
      const evidence = snapshot.ready ? await retrieve(db, userId, snapshot.revision, queries) : [];
      if (!evidence) {
        res.status(409).json({ code: "DOCUMENTS_CHANGED" });
        return;
      }

      const standaloneQuestion = queries.at(-1)?.text ?? question;
      const verified = await answerQuestion(dependencies.generate, standaloneQuestion, evidence, deadline, question);
      deadline.throwIfAborted();
      const text = verified.map(({ text }) => text);
      const result = await db.transaction(async (tx) => {
        deadline.throwIfAborted();
        const [state] = await lockCorpus(tx, userId);
        const [authenticated] = await tx.select({ id: session.id }).from(session).where(and(
          eq(session.id, sessionId), eq(session.userId, userId), gt(session.expiresAt, new Date()),
        )).for("share");
        if (!authenticated) return { code: "UNAUTHENTICATED", status: 401 } as const;
        if (state?.corpusRevision !== snapshot.revision) return { code: "DOCUMENTS_CHANGED", status: 409 } as const;
        const current = evidence.length ? await tx.select(sourceFields).from(chunks)
          .innerJoin(documentVersions, eq(chunks.versionId, documentVersions.id))
          .innerJoin(documents, eq(documentVersions.documentId, documents.id))
          .where(and(readyOwned(userId), inArray(chunks.id, evidence.map(({ chunkId }) => chunkId)))) : [];
        const byId = new Map(current.map((source) => [source.chunkId, source]));
        if (evidence.some((row) => byId.get(row.chunkId)?.versionId !== row.versionId)) {
          return { code: "DOCUMENTS_CHANGED", status: 409 } as const;
        }
        const questionId = randomUUID();
        const answerId = randomUUID();
        const [user, assistant] = await tx.insert(messages).values([
          { id: questionId, userId, role: "user", content: question, corpusRevision: snapshot.revision },
          { id: answerId, userId, role: "assistant", content: text.length ? text.join("\n") : refusal,
            claims: text, corpusRevision: snapshot.revision },
        ]).returning({
          id: messages.id, role: messages.role, content: messages.content, claims: messages.claims,
          sequence: messages.sequence, createdAt: messages.createdAt,
        });
        const records = verified.flatMap((claim, claimIndex) => claim.sources.map(({ evidence: row, quote }) => ({
          id: randomUUID(), messageId: answerId, chunkId: row.chunkId, quote, claimIndex,
        }))).sort((first, second) => first.claimIndex - second.claimIndex || first.id.localeCompare(second.id));
        if (records.length) await tx.insert(citations).values(records);
        deadline.throwIfAborted();
        return {
          revision: snapshot.revision,
          messages: [{ ...user, sources: [] }, {
            ...assistant, sources: records.map(({ chunkId, quote, claimIndex }) =>
              sourceLink({ ...byId.get(chunkId)!, quote, claimIndex })),
          }],
        };
      });
      if (result.status !== undefined) res.status(result.status).json({ code: result.code });
      else res.json(result);
    } catch (error) {
      if (disconnected.signal.aborted) return;
      if (error instanceof GeminiError && error.retryAfterMs) {
        res.set("Retry-After", String(Math.ceil(error.retryAfterMs / 1000)));
      }
      res.status(503).json({ code: "ANSWER_UNAVAILABLE" });
    } finally {
      res.off("close", disconnect);
      active.delete(userId);
    }
  });
}
