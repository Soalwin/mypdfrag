import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { and, eq } from "drizzle-orm";
import { PDFDocument } from "pdf-lib";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createApp } from "../app";
import type { Config } from "../config";
import { openDatabase } from "../db";
import { chunks, documents, documentVersions, jobs, user } from "../db/schema";
import { chunkPage } from "./chunks";
import { IngestionError } from "./errors";
import { extractComplexPage, matchesLocalPage, type Block } from "./extraction";
import { checkpointPage, claimJob, leaseMs, startIngestion } from "./jobs";

const origin = "http://localhost:3000";
const config: Config = {
  BETTER_AUTH_SECRET: randomBytes(32).toString("hex"), BETTER_AUTH_URL: origin,
  EXPRESS_PORT: 4000, DATA_DIR: "./data", GEMINI_API_KEY: "fixture-only",
  GEMINI_MODEL: "gemini-3.5-flash-lite",
};
const vector = [1, ...Array<number>(383).fill(0)];
const count = (text: string) => text.trim().split(/\s+/u).length + 2;
const loadEmbedder = async () => ({ count, embed: async (texts: string[]) => texts.map(() => vector) });
const table: Block = {
  kind: "table", text: "", title: "Harbor supplies (kg)", headers: ["Item", "January", "February"],
  rows: [["Nylon line", "42.5", "57.2"]], notes: ["Weights exclude packaging."],
};
let database: Awaited<ReturnType<typeof openDatabase>>;
let directory: string;
let app: ReturnType<typeof createApp>;

async function account(name: string) {
  const agent = request.agent(app);
  await agent.post("/api/auth/sign-up/email").set("Origin", origin).send({
    name, email: `${name}@example.test`, password: "local-fixture-passphrase",
  }).expect(200);
  return agent;
}

async function makePdf(pages: number, tablePage?: number) {
  const pdf = await PDFDocument.create();
  for (let page = 1; page <= pages; page++) {
    const sheet = pdf.addPage([600, 800]);
    if (page === tablePage) {
      sheet.drawText(table.title, { x: 48, y: 720, size: 12 });
      // The header and data row have different text widths but share column starts.
      const columnStarts = [48, 107, 156];
      table.headers.forEach((text, col) => sheet.drawText(text, { x: columnStarts[col], y: 680, size: 12 }));
      table.rows[0].forEach((text, col) => sheet.drawText(text, { x: columnStarts[col], y: 650, size: 12 }));
      sheet.drawText(table.notes[0], { x: 48, y: 610, size: 12 });
    } else if (page !== 2) {
      sheet.drawText(`Harbor maintenance checklist, section ${page}.`, { x: 48, y: 720, size: 12 });
    }
  }
  return Buffer.from(await pdf.save());
}

function upload(agent: ReturnType<typeof request.agent>, file: Buffer, name: string, acknowledge = "true") {
  return agent.post("/api/documents").set("Origin", origin).field("acknowledge", acknowledge)
    .attach("file", file, { filename: name, contentType: "application/pdf" });
}

async function jobFor(versionId: string) {
  const [job] = await database.db.select().from(jobs).where(eq(jobs.versionId, versionId));
  return job;
}

async function until<T>(read: () => Promise<T>, accept: (result: T) => boolean) {
  const until = Date.now() + 15_000;
  let result = await read();
  while (!accept(result) && Date.now() < until) {
    await sleep(100);
    result = await read();
  }
  expect(accept(result)).toBe(true);
  return result;
}

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "document-chat-ingestion-"));
  database = await openDatabase(directory);
  app = createApp(database.db, config);
}, 30_000);

afterAll(async () => {
  await database?.close();
  if (directory) await rm(directory, { recursive: true, force: true });
});

describe("PDF ingestion", () => {
  it("validates upload inputs and processes a 100-page PDF with a deep table and a blank page", async () => {
    const owner = await account("harbor");
    const foreign = await account("other");
    const file = await makePdf(100, 92);
    await upload(request.agent(app), file, "test.pdf").expect(401);
    await upload(owner, file, "Harbor.pdf", "false").expect(422, { code: "ACKNOWLEDGEMENT_REQUIRED" });
    await upload(owner, Buffer.from("%PDF-bad"), "broken.pdf").expect(422, { code: "INVALID_PDF" });
    await upload(owner, await makePdf(301), "over-pages.pdf").expect(422, { code: "PDF_PAGE_LIMIT" });
    await upload(owner, Buffer.alloc(25 * 1024 * 1024 + 1), "oversized.pdf").expect(413, { code: "PDF_TOO_LARGE" });

    const { body: accepted } = await upload(owner, file, "Harbor.pdf").expect(202);
    await upload(owner, file, "Harbor.pdf").expect(409, { code: "REPLACEMENT_REQUIRED", documentId: accepted.documentId });
    await upload(owner, file, "Second.pdf").expect(429, { code: "INGESTION_ACTIVE" });
    const url = `/api/documents/${accepted.documentId}/versions/${accepted.versionId}/file`;
    await owner.get(url).expect(404);
    await foreign.get(url).expect(404);
    await foreign.get("/api/documents").expect(200, { revision: 0, documents: [] });

    const transcribe = vi.fn(async () => [table]);
    const stop = startIngestion(database.db, { loadEmbedder, transcribe });
    try {
      await until(() => jobFor(accepted.versionId), (job) => job.status === "done");
      const { body } = await owner.get("/api/documents").expect(200);
      expect(body.revision).toBe(1);
      expect(body.documents[0].versions[0]).toMatchObject({ status: "ready", processedPages: 100 });
      expect(transcribe).toHaveBeenCalledTimes(1);
      const indexed = await database.db.select().from(chunks).where(eq(chunks.versionId, accepted.versionId));
      expect(indexed).toHaveLength(99);
      expect(indexed.some((chunk) => chunk.page === 2)).toBe(false);
      expect(indexed.find((chunk) => chunk.page === 92)).toMatchObject({
        extractionMethod: "gemini-layout",
        content: expect.stringContaining("January | February\nNylon line | 42.5 | 57.2"),
      });
      await owner.get(url).expect(200).expect("Content-Type", "application/pdf");
      await foreign.get(url).expect(404);
    } finally {
      await stop();
    }
  }, 45_000);

  it("resumes an expired lease from the committed page and rejects the stale worker", async () => {
    const owner = await account("recovery");
    const { body } = await upload(owner, await makePdf(3), "Resume.pdf").expect(202);
    const claim = await claimJob(database.db);
    expect(claim?.job.versionId).toBe(body.versionId);
    if (!claim) throw new Error("Missing test lease");
    const indexed = [{ content: "Saved before interruption", tokenCount: 5, embedding: vector, extractionMethod: "local" }];
    expect(await checkpointPage(database.db, claim, 1, indexed, null, false)).toBe(true);
    await database.db.update(jobs).set({ leaseExpiresAt: new Date(Date.now() - leaseMs) })
      .where(eq(jobs.id, claim.job.id));
    await database.close();
    database = await openDatabase(directory);
    app = createApp(database.db, config);
    expect(await checkpointPage(database.db, claim, 2, indexed, null, false)).toBe(false);

    const stop = startIngestion(database.db, { loadEmbedder, transcribe: vi.fn() });
    try {
      const job = await until(() => jobFor(body.versionId), (row) => row.status === "done");
      expect(job.attempts).toBe(2);
      const indexed = await database.db.select().from(chunks).where(eq(chunks.versionId, body.versionId));
      expect(indexed.map(({ page }) => page).sort()).toEqual([1, 3]);
      expect(indexed.find(({ page }) => page === 1)?.content).toBe("Saved before interruption");
    } finally {
      await stop();
    }
  }, 25_000);

  it("marks an image-only page as machine-transcribed", async () => {
    const owner = await account("scanned");
    const pdf = await PDFDocument.create();
    const bitmap = await pdf.embedPng(Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j6RsAAAAASUVORK5CYII=",
      "base64",
    ));
    pdf.addPage().drawImage(bitmap, { width: 300, height: 300 });
    const { body } = await upload(owner, Buffer.from(await pdf.save()), "Scanned.pdf").expect(202);
    const transcribe = vi.fn(async (): Promise<Block[]> => [{
      kind: "prose", text: "Transcribed fixture 9126", title: "", headers: [], rows: [], notes: [],
    }]);
    const stop = startIngestion(database.db, { loadEmbedder, transcribe });
    try {
      await until(() => jobFor(body.versionId), (job) => job.status === "done");
      expect(transcribe).toHaveBeenCalledTimes(1);
      const { body: library } = await owner.get("/api/documents").expect(200);
      expect(library.documents[0].versions[0]).toMatchObject({ status: "ready", machineTranscribed: true });
      const [chunk] = await database.db.select().from(chunks).where(eq(chunks.versionId, body.versionId));
      expect(chunk).toMatchObject({ page: 1, extractionMethod: "gemini-scanned" });
    } finally {
      await stop();
    }
  }, 25_000);

  it("indexes aligned tables and surrounding prose from the PDF text layer", async () => {
    const owner = await account("aligned-table");
    const pdf = await PDFDocument.create();
    const page = pdf.addPage([600, 800]);
    page.drawText("Supply handbook 2025", { x: 48, y: 745, size: 12 });
    page.drawText("The warehouse opened in 2016.", { x: 48, y: 720, size: 12 });
    page.drawLine({ start: { x: 42, y: 705 }, end: { x: 210, y: 705 }, thickness: 1 });
    const rows = [table.headers, table.rows[0], ["Chain", "18.4", "22.1"], ["Hooks", "12.1", "16.5"]];
    const columnStarts = [48, 115, 170];
    rows.forEach((row, index) => row.forEach((text, column) => {
      page.drawText(text, { x: columnStarts[column], y: 696 - index * 18, size: 12 });
    }));
    page.drawText(table.notes[0], { x: 48, y: 615, size: 12 });
    const { body } = await upload(owner, Buffer.from(await pdf.save()), "Supply handbook.pdf").expect(202);
    const transcribe = vi.fn();
    const stop = startIngestion(database.db, { loadEmbedder, transcribe });
    try {
      const job = await until(() => jobFor(body.versionId), ({ status }) => status === "done" || status === "failed");
      expect(job).toMatchObject({ status: "done", lastError: null });
      expect(transcribe).not.toHaveBeenCalled();
      const indexed = await database.db.select().from(chunks).where(eq(chunks.versionId, body.versionId));
      expect(indexed.map(({ content }) => content)).toEqual(expect.arrayContaining([
        "Supply handbook 2025\nThe warehouse opened in 2016.",
        "Item | January | February\nNylon line | 42.5 | 57.2\nChain | 18.4 | 22.1\nHooks | 12.1 | 16.5",
        table.notes[0],
      ]));
      expect(indexed.every(({ extractionMethod }) => extractionMethod === "local")).toBe(true);
    } finally {
      await stop();
    }
  }, 25_000);

  it("counts failed and processing versions against document and storage quotas", async () => {
    const owner = await account("quota");
    const file = await makePdf(1);
    const { db } = database;
    const [identity] = await db.select({ id: user.id }).from(user).where(eq(user.email, "quota@example.test"));
    const fullSize = 25 * 1024 * 1024;
    const existing = Array.from({ length: 10 }, (_, index) => ({
      id: `quota-doc-${index}`, name: `Quota ${index}.pdf`, userId: identity.id,
    }));
    await db.insert(documents).values(existing);
    await db.insert(documentVersions).values(existing.map(({ id }, index): typeof documentVersions.$inferInsert => ({
      id: `quota-version-${index}`, documentId: id, versionNumber: 1,
      status: index === 0 ? "processing" : "failed", file, pageCount: 1,
      fileSize: fullSize, checksum: "test-only",
    })));
    await upload(owner, file, "One more.pdf").expect(422, { code: "STORAGE_LIMIT" });
  }, 15_000);

  it("backs off on transient failures and exhausts the retry budget without activation", async () => {
    const owner = await account("retry");
    const { body } = await upload(owner, await makePdf(1, 1), "Retry.pdf").expect(202);
    const transcribe = vi.fn(async () => { throw new IngestionError("GEMINI_UNAVAILABLE", true, 60_000); });
    const stop = startIngestion(database.db, { loadEmbedder, transcribe });
    try {
      for (const attempts of [1, 2]) {
        const waiting = await until(() => jobFor(body.versionId), (job) => job.status === "queued" && job.attempts === attempts);
        expect(waiting.nextRunAt.getTime()).toBeGreaterThan(Date.now() + 50_000);
        await database.db.update(jobs).set({ nextRunAt: new Date(0) }).where(eq(jobs.id, waiting.id));
      }
      const failure = await until(() => jobFor(body.versionId), (job) => job.status === "failed");
      expect(failure.attempts).toBe(3);
      expect(transcribe).toHaveBeenCalledTimes(3);
      const [failed] = await database.db.select().from(documentVersions).where(and(
        eq(documentVersions.id, body.versionId), eq(documentVersions.status, "failed"),
      ));
      expect(failed?.error).toBe("GEMINI_UNAVAILABLE");
      await owner.get(`/api/documents/${body.documentId}/versions/${body.versionId}/file`).expect(404);
    } finally {
      await stop();
    }
  }, 25_000);

  it("rejects a shifted numeric column and retries a mismatch once", async () => {
    const local = { text: "Nylon line 42.5 57.2", rows: table.rows, mode: "complex" as const };
    const shifted = { ...table, rows: [["Nylon line", "57.2", "42.5"]] };
    expect(matchesLocalPage(local, [shifted])).toBe(false);
    const ask = vi.fn().mockResolvedValueOnce([shifted]).mockResolvedValueOnce([table]);
    await expect(extractComplexPage(local, Buffer.alloc(1), ask, new AbortController().signal)).resolves.toEqual([table]);
    expect(ask).toHaveBeenCalledTimes(2);
  });

  it("checks printed anchors on mixed scanned pages while allowing numbers found in the image", () => {
    const local = { text: "Page 3", rows: [["Page 3"]], mode: "scanned" as const };
    const block: Block = { kind: "prose", text: "Gauge reads 48.3 kPa.\nPage 3", title: "", headers: [], rows: [], notes: [] };
    expect(matchesLocalPage(local, [block])).toBe(true);
    expect(matchesLocalPage(local, [{ ...block, text: block.text.replace("Page 3", "Page 4") }])).toBe(false);
  });

  it("accepts prose that puts a heading and its date range on the same line", () => {
    const rows = [["Project lead", "May 2022 - Present"], ["Research intern", "July 2020 - April 2022"]];
    const text = rows.map((row) => row.join(" ")).join("\n");
    const local = { text, rows, mode: "complex" as const };
    const block: Block = { kind: "prose", text, title: "", headers: [], rows: [], notes: [] };

    expect(matchesLocalPage(local, [block])).toBe(true);
    expect(matchesLocalPage(local, [{ ...block, text: text.replace("July 2020", "July 2021") }])).toBe(false);
    expect(matchesLocalPage(local, [{ ...block, text: text.replace("Research intern", "Research assistant") }])).toBe(false);
  });

  it("repeats table context across continued pages and splits oversized rows", () => {
    const first = chunkPage([table], count, null);
    const long = Array.from({ length: 1000 }, () => "sample").join(" ");
    const second = chunkPage([{ ...table, title: "", headers: [], notes: [], rows: [["Nylon line", long, "still here"]] }],
      count, first.continuation);
    expect(second.chunks.length).toBeGreaterThan(2);
    expect(second.chunks.every(({ content, tokenCount }) =>
      content.includes("Harbor supplies (kg)") && content.includes("Nylon line") &&
      content.includes("Weights exclude packaging.") && tokenCount <= 512)).toBe(true);
    expect(second.chunks.some(({ content }) => content.includes("still here"))).toBe(true);
  });
});
