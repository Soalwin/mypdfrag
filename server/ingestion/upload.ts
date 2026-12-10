import { createHash, randomUUID } from "node:crypto";
import { and, count, eq, sql } from "drizzle-orm";
import type { Request, Response, Router } from "express";
import multer from "multer";
import type { Database } from "../db";
import { documents, documentVersions, jobs } from "../db/schema";
import { lockCorpus } from "../documents/lifecycle";
import { embeddingVersion } from "./embeddings";
import { IngestionError } from "./errors";
import { openPdf } from "./pdf";

const maxUploadBytes = 25 * 1024 * 1024;
const maxStorageBytes = 250 * 1024 * 1024;
const maxDocuments = 10;
const readPdf = multer({
  storage: multer.memoryStorage(),
  preservePath: true,
  limits: { fileSize: maxUploadBytes + 1, fields: 2, fieldSize: 16, files: 1, parts: 4 },
}).single("file");

function readMultipart(req: Request, res: Response) {
  return new Promise<void>((resolve, reject) => {
    readPdf(req, res, (error: unknown) => {
      if (error) reject(error);
      else resolve();
    });
  });
}

function filename(value: string) {
  let name = value;
  if (!/[^\u0000-\u00ff]/u.test(name)) {
    try {
      name = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(name, "latin1"));
    } catch {}
  }
  return name.normalize("NFC").trim();
}

export function mountUpload(router: Router, db: Database) {
  const validating = new Map<string, string | null>();
  async function upload(req: Request, res: Response, replacementId?: string) {
    const userId: string = res.locals.userId;
    if (replacementId) {
      const [existing] = await db.select({ pending: documentVersions.id }).from(documents)
        .leftJoin(documentVersions, and(eq(documentVersions.documentId, documents.id),
          eq(documentVersions.status, "processing")))
        .where(and(eq(documents.id, replacementId), eq(documents.userId, userId)));
      if (!existing) {
        res.status(404).json({ code: "NOT_FOUND" });
        return;
      }
      if (existing.pending) {
        res.status(409).json({ code: "REPLACEMENT_PENDING" });
        return;
      }
    }
    if (!req.is("multipart/form-data")) {
      res.status(422).json({ code: "MULTIPART_REQUIRED" });
      return;
    }
    if (validating.has(userId) || validating.size >= 2) {
      if (replacementId && validating.get(userId) === replacementId) {
        res.status(409).json({ code: "REPLACEMENT_PENDING" });
      } else {
        res.set("Retry-After", "5").status(429).json({ code: "UPLOAD_BUSY" });
      }
      return;
    }
    validating.set(userId, replacementId ?? null);
    const controller = new AbortController();
    const disconnect = () => controller.abort();
    res.once("close", disconnect);
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(50_000)]);
    const terminateUpload = () => { if (!req.complete) req.destroy(); };
    signal.addEventListener("abort", terminateUpload, { once: true });
    try {
      await readMultipart(req, res);
      signal.throwIfAborted();
      const file = req.file;
      if (req.body?.acknowledge !== "true") {
        res.status(422).json({ code: "ACKNOWLEDGEMENT_REQUIRED" });
        return;
      }
      if (replacementId && req.body?.confirmReplacement !== "true") {
        res.status(422).json({ code: "REPLACEMENT_CONFIRMATION_REQUIRED" });
        return;
      }
      const name = file ? filename(file.originalname) : "";
      if (file && file.size > maxUploadBytes) throw new multer.MulterError("LIMIT_FILE_SIZE");
      if (!file || file.mimetype !== "application/pdf" || file.buffer.subarray(0, 5).toString("ascii") !== "%PDF-" ||
        !/\.pdf$/iu.test(name) || name.length > 180 || name.startsWith(".") || /[<>:"/\\|?*\p{C}]/u.test(name)) {
        res.status(422).json({ code: "INVALID_PDF" });
        return;
      }

      const pdf = await openPdf(file.buffer, signal);
      let pageCount: number;
      try {
        pageCount = await pdf.validate();
      } finally {
        await pdf.close();
      }
      const checksum = createHash("sha256").update(file.buffer).digest("hex");
      signal.throwIfAborted();
      const result = await db.transaction(async (tx) => {
        signal.throwIfAborted();
        const [state] = await lockCorpus(tx, userId);
        if (!state) return { code: "UNAUTHENTICATED", status: 401 } as const;
        const [existing] = await tx.select({ id: documents.id }).from(documents)
          .where(and(eq(documents.userId, userId), replacementId ? eq(documents.id, replacementId) : eq(documents.name, name)));
        if (replacementId && !existing) return { code: "NOT_FOUND", status: 404 } as const;
        if (!replacementId && existing) return { code: "REPLACEMENT_REQUIRED", status: 409, documentId: existing.id } as const;
        let versionNumber = 1;
        let reclaimedBytes = 0;
        if (existing) {
          const previous = await tx.select({
            versionNumber: documentVersions.versionNumber, status: documentVersions.status, bytes: documentVersions.fileSize,
          }).from(documentVersions).where(eq(documentVersions.documentId, existing.id));
          if (previous.some(({ status }) => status === "processing")) {
            return { code: "REPLACEMENT_PENDING", status: 409 } as const;
          }
          versionNumber += Math.max(0, ...previous.map((version) => version.versionNumber));
          reclaimedBytes = previous.filter(({ status }) => status === "failed").reduce((sum, version) => sum + version.bytes, 0);
        }
        const [storage] = await tx.select({
          bytes: sql<number>`coalesce(sum(${documentVersions.fileSize}), 0)`.mapWith(Number),
          active: sql<boolean>`coalesce(bool_or(${documentVersions.status} = 'processing'), false)`,
        }).from(documentVersions).innerJoin(documents, eq(documents.id, documentVersions.documentId))
          .where(eq(documents.userId, userId));
        const atDocumentLimit = !existing &&
          (await tx.select({ count: count() }).from(documents).where(eq(documents.userId, userId)))[0].count >= maxDocuments;
        if (atDocumentLimit || storage.bytes - reclaimedBytes + file.size > maxStorageBytes) {
          return { code: "STORAGE_LIMIT", status: 422 } as const;
        }
        if (storage.active) return { code: "INGESTION_ACTIVE", status: 429 } as const;

        const documentId = existing?.id ?? randomUUID();
        const versionId = randomUUID();
        if (existing && reclaimedBytes) {
          await tx.delete(documentVersions).where(and(eq(documentVersions.documentId, documentId),
            eq(documentVersions.status, "failed")));
        }
        if (!existing) await tx.insert(documents).values({ id: documentId, userId, name });
        await tx.insert(documentVersions).values({
          id: versionId, documentId, versionNumber, status: "processing",
          file: file.buffer, pageCount, fileSize: file.size, checksum, embeddingVersion,
        });
        await tx.insert(jobs).values({ id: randomUUID(), versionId });
        return { documentId, versionId, status: 202 } as const;
      });
      if (result.status === 429) res.set("Retry-After", "5");
      if ("code" in result) res.status(result.status).json({
        code: result.code, ...(result.code === "REPLACEMENT_REQUIRED" ? { documentId: result.documentId } : {}),
      });
      else res.status(202).json({ documentId: result.documentId, versionId: result.versionId, status: "processing" });
    } catch (error) {
      if (controller.signal.aborted) return;
      if (signal.aborted) {
        res.status(422).json({ code: "PDF_PARSE_TIMEOUT" });
      } else if (error instanceof multer.MulterError) {
        res.status(error.code === "LIMIT_FILE_SIZE" ? 413 : 422)
          .json({ code: error.code === "LIMIT_FILE_SIZE" ? "PDF_TOO_LARGE" : "INVALID_MULTIPART" });
      } else if (error instanceof IngestionError) {
        res.status(422).json({ code: error.code });
      } else if (!req.file) {
        res.status(422).json({ code: "INVALID_MULTIPART" });
      } else {
        throw error;
      }
    } finally {
      validating.delete(userId);
      res.off("close", disconnect);
      signal.removeEventListener("abort", terminateUpload);
    }
  }
  router.post("/documents", (req, res) => upload(req, res));
  router.post("/documents/:id/versions", (req, res) => upload(req, res, req.params.id));
}
