import { createHash, randomUUID } from "node:crypto";
import { and, count, eq, sql } from "drizzle-orm";
import type { Request, Response, Router } from "express";
import multer from "multer";
import type { Database } from "../db";
import { documents, documentVersions, jobs, userState } from "../db/schema";
import { embeddingVersion } from "./embeddings";
import { IngestionError } from "./errors";
import { openPdf } from "./pdf";

const maxUploadBytes = 25 * 1024 * 1024;
const maxStorageBytes = 250 * 1024 * 1024;
const maxDocuments = 10;
const readPdf = multer({
  storage: multer.memoryStorage(),
  preservePath: true,
  limits: { fileSize: maxUploadBytes + 1, fields: 1, fieldSize: 16, files: 1, parts: 3 },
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
  const validating = new Set<string>();
  router.post("/documents", async (req, res) => {
    if (!req.is("multipart/form-data")) {
      res.status(422).json({ code: "MULTIPART_REQUIRED" });
      return;
    }
    const userId: string = res.locals.userId;
    if (validating.has(userId) || validating.size >= 2) {
      res.set("Retry-After", "5").status(429).json({ code: "UPLOAD_BUSY" });
      return;
    }
    validating.add(userId);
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
        const [state] = await tx.select().from(userState).where(eq(userState.userId, userId)).for("update");
        if (!state) return { code: "UNAUTHENTICATED", status: 401 } as const;
        const [existing] = await tx.select({ id: documents.id }).from(documents)
          .where(and(eq(documents.userId, userId), eq(documents.name, name)));
        if (existing) return { code: "REPLACEMENT_REQUIRED", status: 409 } as const;
        const [storage] = await tx.select({
          bytes: sql<number>`coalesce(sum(${documentVersions.fileSize}), 0)`.mapWith(Number),
          active: sql<boolean>`coalesce(bool_or(${documentVersions.status} = 'processing'), false)`,
        }).from(documentVersions).innerJoin(documents, eq(documents.id, documentVersions.documentId))
          .where(eq(documents.userId, userId));
        const [total] = await tx.select({ count: count() }).from(documents).where(eq(documents.userId, userId));
        if (total.count >= maxDocuments || storage.bytes + file.size > maxStorageBytes) {
          return { code: "STORAGE_LIMIT", status: 422 } as const;
        }
        if (storage.active) return { code: "INGESTION_ACTIVE", status: 429 } as const;

        const documentId = randomUUID();
        const versionId = randomUUID();
        await tx.insert(documents).values({ id: documentId, userId, name });
        await tx.insert(documentVersions).values({
          id: versionId, documentId, versionNumber: 1, status: "processing",
          file: file.buffer, pageCount, fileSize: file.size, checksum, embeddingVersion,
        });
        await tx.insert(jobs).values({ id: randomUUID(), versionId });
        return { documentId, versionId, status: 202 } as const;
      });
      if (result.status === 429) res.set("Retry-After", "5");
      if ("code" in result) res.status(result.status).json({ code: result.code });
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
  });
}
