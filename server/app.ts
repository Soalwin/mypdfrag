import express, { type ErrorRequestHandler } from "express";
import { rateLimit } from "express-rate-limit";
import { fromNodeHeaders, toNodeHandler } from "better-auth/node";
import { and, asc, desc, eq, gt, inArray } from "drizzle-orm";
import { z } from "zod";
import { createAuth } from "./auth";
import type { Config } from "./config";
import type { Database } from "./db";
import { citations, chunks, documents, documentVersions, jobs, messages, userState } from "./db/schema";
import { mountUpload } from "./ingestion/upload";
import { mountChat, type ChatDependencies } from "./chat/route";
import { readyOwned, sourceFields, sourceLink } from "./chat/retrieval";
import { mountDeletion } from "./documents/lifecycle";

const historyQuery = z.object({
  after: z.coerce.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).default(0),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  latest: z.enum(["true", "false"]).default("false"),
}).refine(({ latest, after }) => latest === "false" || after === 0);
const safeMethods = new Set(["GET", "HEAD", "OPTIONS"]);

export function createApp(db: Database, config: Config, chat?: ChatDependencies,
  cancelIngestion?: (versionIds: string[]) => void) {
  const app = express();
  const auth = createAuth(db, config);
  app.disable("x-powered-by");
  app.use("/api", (req, res, next) => {
    res.set("Cache-Control", "private, no-store");
    res.set("X-Content-Type-Options", "nosniff");
    if (!safeMethods.has(req.method) && req.get("origin") !== config.BETTER_AUTH_URL) {
      res.status(403).json({ code: "ORIGIN_NOT_ALLOWED" });
      return;
    }
    next();
  });

  const authLimit = rateLimit({
    windowMs: 60_000,
    limit: 15,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    message: { code: "RATE_LIMITED" },
    skip: (req) => !["/api/auth/sign-in/email", "/api/auth/sign-up/email"].includes(req.path),
  });
  app.all("/api/auth/{*path}", authLimit, toNodeHandler(auth));
  app.get("/api/health", (_req, res) => { res.json({ status: "ready" }); });

  const protectedApi = express.Router();
  protectedApi.use(async (req, res, next) => {
    const session = await auth.api.getSession({ headers: fromNodeHeaders(req.headers) });
    if (!session) {
      res.status(401).json({ code: "UNAUTHENTICATED" });
      return;
    }
    res.locals.userId = session.user.id;
    res.locals.sessionId = session.session.id;
    next();
  });

  protectedApi.get("/documents", async (_req, res) => {
    const userId: string = res.locals.userId;
    const result = await db.transaction(async (tx) => {
      const [state] = await tx.select().from(userState).where(eq(userState.userId, userId));
      const owned = await tx.select({
        id: documents.id,
        name: documents.name,
        currentVersionId: documents.currentVersionId,
        version: {
          id: documentVersions.id,
          number: documentVersions.versionNumber,
          status: documentVersions.status,
          pageCount: documentVersions.pageCount,
          error: documentVersions.error,
          machineTranscribed: documentVersions.machineTranscribed,
        },
        processedPages: jobs.processedPages,
      }).from(documents)
        .leftJoin(documentVersions, eq(documentVersions.documentId, documents.id))
        .leftJoin(jobs, eq(jobs.versionId, documentVersions.id))
        .where(eq(documents.userId, userId))
        .orderBy(asc(documents.createdAt), asc(documents.id), asc(documentVersions.versionNumber));

      const grouped = new Map<string, {
        id: string;
        name: string;
        currentVersionId: string | null;
        versions: Array<NonNullable<(typeof owned)[number]["version"]> & { processedPages: number }>;
      }>();
      for (const { id, name, currentVersionId, version, processedPages } of owned) {
        const entry = grouped.get(id) ?? { id, name, currentVersionId, versions: [] };
        if (version) entry.versions.push({
          ...version, processedPages: processedPages ?? (version.status === "ready" ? version.pageCount : 0),
        });
        grouped.set(id, entry);
      }
      return { revision: state?.corpusRevision ?? 0, documents: [...grouped.values()] };
    });
    res.json(result);
  });

  mountUpload(protectedApi, db);
  mountDeletion(protectedApi, db, cancelIngestion);
  if (chat) mountChat(protectedApi, db, chat);

  protectedApi.get("/documents/:id/versions/:versionId/file", async (req, res) => {
    const [version] = await db.select({ file: documentVersions.file }).from(documentVersions)
      .innerJoin(documents, eq(documentVersions.documentId, documents.id))
      .where(and(
        eq(documents.id, req.params.id),
        eq(documents.userId, res.locals.userId),
        eq(documents.currentVersionId, documentVersions.id),
        eq(documentVersions.id, req.params.versionId),
        eq(documentVersions.status, "ready"),
      ));
    if (!version) {
      res.status(404).json({ code: "NOT_FOUND" });
      return;
    }
    res.set({
      "Content-Type": "application/pdf",
      "Content-Disposition": 'inline; filename="document.pdf"',
      "Content-Security-Policy": "default-src 'none'; frame-ancestors 'self'",
      "Cross-Origin-Resource-Policy": "same-origin",
    });
    const file = Buffer.from(version.file);
    res.set("Content-Length", String(file.length));
    res.end(file);
  });

  protectedApi.get("/messages", async (req, res) => {
    const parsed = historyQuery.safeParse(req.query);
    if (!parsed.success) {
      res.status(422).json({ code: "INVALID_PAGINATION" });
      return;
    }
    const { after, limit, latest } = parsed.data;
    const userId: string = res.locals.userId;
    const result = await db.transaction(async (tx) => {
      const [state] = await tx.select().from(userState).where(eq(userState.userId, userId));
      const revision = state?.corpusRevision ?? 0;
      const rows = await tx.select().from(messages).where(and(
        eq(messages.userId, userId), eq(messages.corpusRevision, revision), gt(messages.sequence, after),
      )).orderBy(latest === "true" ? desc(messages.sequence) : asc(messages.sequence)).limit(limit + 1);
      const page = rows.slice(0, limit);
      if (latest === "true") page.reverse();
      const sources = page.length === 0 ? [] : await tx.select({
        ...sourceFields, messageId: citations.messageId, quote: citations.quote, claimIndex: citations.claimIndex,
      }).from(citations)
        .innerJoin(chunks, eq(citations.chunkId, chunks.id))
        .innerJoin(documentVersions, eq(chunks.versionId, documentVersions.id))
        .innerJoin(documents, eq(documentVersions.documentId, documents.id))
        .where(and(
          inArray(citations.messageId, page.map(({ id }) => id)),
          readyOwned(userId),
        )).orderBy(asc(citations.claimIndex), asc(citations.id));
      return {
        revision,
        nextAfter: latest === "false" && rows.length > limit ? page.at(-1)?.sequence : null,
        messages: page.map(({ id, role, content, claims, sequence, createdAt }) => ({
          id, role, content, claims, sequence, createdAt,
          sources: sources.filter((source) => source.messageId === id)
            .map(({ messageId: _messageId, ...source }) => sourceLink(source)),
        })),
      };
    });
    res.json(result);
  });
  protectedApi.use((_req, res) => { res.status(404).json({ code: "NOT_FOUND" }); });
  app.use("/api", protectedApi);
  const handleError: ErrorRequestHandler = (error: unknown, req, res, _next) => {
    if (res.headersSent) {
      res.destroy();
      return;
    }
    const status = typeof error === "object" && error && "status" in error ? error.status : undefined;
    if (status === 413 || status === 400 || status === 415) {
      res.status(status === 413 ? 413 : 422)
        .json({ code: req.method === "DELETE" ? "INVALID_REQUEST" : "INVALID_QUESTION" });
    } else {
      res.status(500).json({ code: "INTERNAL_ERROR" });
    }
  };
  app.use(handleError);
  return app;
}
