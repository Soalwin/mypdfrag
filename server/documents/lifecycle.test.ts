import { randomBytes } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { eq } from "drizzle-orm";
import { PDFDocument } from "pdf-lib";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../app";
import type { Config } from "../config";
import { openDatabase } from "../db";
import { chunks, citations, documents, documentVersions, jobs, messages, user } from "../db/schema";
import type { GenerateJson } from "../gemini";
import { IngestionError } from "../ingestion/errors";
import { checkpointPage, claimJob, startIngestion } from "../ingestion/jobs";

const origin = "http://localhost:3000";
const config: Config = {
  BETTER_AUTH_SECRET: randomBytes(32).toString("hex"), BETTER_AUTH_URL: origin,
  EXPRESS_PORT: 4000, DATA_DIR: "./data", GEMINI_API_KEY: "fixture-only",
  GEMINI_MODEL: "gemini-3.5-flash-lite", GEMINI_RPM: 6, GEMINI_TPM: 60_000, GEMINI_TIMEOUT_MS: 30_000,
};
const vector = [1, ...Array<number>(383).fill(0)];
const loadEmbedder = async () => ({ count: (text: string) => text.split(/\s+/u).length + 2,
  embed: async (texts: string[]) => texts.map(() => vector) });
const transcribe = async () => { throw new Error("Fixture has a local text layer"); };
type Agent = ReturnType<typeof request.agent>;
let database: Awaited<ReturnType<typeof openDatabase>>;
let app: ReturnType<typeof createApp>;
const activeJobs = new Map<string, AbortController>();
let review: (() => Promise<void>) | undefined;

const generate: GenerateJson = async ({ parts, schema }) => {
  const input = JSON.parse(parts[0].text ?? "{}");
  if (input.claims) {
    await review?.();
    return schema.parse({ checks: [{ claim: 0, supported: true }], answersQuestion: true });
  }
  const row = input.evidence?.find((evidence: { content: string }) => evidence.content.includes("Invoice total"));
  const quote = row?.content.match(/Invoice total is \$\d+\.\d+\./u)?.[0];
  return schema.parse(quote ? { status: "answered", claims: [{ text: quote, sources: [{ id: row.id, quote }] }] }
    : { status: "insufficient", claims: [] });
};

async function account(name: string) {
  const agent = request.agent(app);
  const email = `${name}@example.test`;
  await agent.post("/api/auth/sign-up/email").set("Origin", origin)
    .send({ email, name, password: "test-only-password-phrase" }).expect(200);
  const [owner] = await database.db.select({ id: user.id }).from(user).where(eq(user.email, email));
  return { agent, id: owner.id };
}

async function pdf(amount: string) {
  const doc = await PDFDocument.create();
  doc.addPage().drawText(`Invoice total is $${amount}.`, { x: 35, y: 600, size: 13 });
  return Buffer.from(await doc.save());
}

function upload(agent: Agent, file: Buffer, name: string, replacement?: string, confirm = true) {
  const target = replacement ? `/api/documents/${replacement}/versions` : "/api/documents";
  const req = agent.post(target).set("Origin", origin).field("acknowledge", "true");
  if (replacement && confirm) req.field("confirmReplacement", "true");
  return req.attach("file", file, { filename: name, contentType: "application/pdf" });
}

const ask = (agent: Agent) => agent.post("/api/messages").set("Origin", origin)
  .send({ question: "What is the invoice total amount?" });
const remove = (agent: Agent, id: string, confirm = true) =>
  agent.delete(`/api/documents/${id}`).set("Origin", origin).send({ confirmDeletion: confirm });
const fileUrl = ({ documentId, versionId }: { documentId: string; versionId: string }) =>
  `/api/documents/${documentId}/versions/${versionId}/file`;

async function waitForVersion(id: string, status: "ready" | "failed") {
  const deadline = Date.now() + 12_000;
  do {
    const [version] = await database.db.select({ status: documentVersions.status }).from(documentVersions)
      .where(eq(documentVersions.id, id));
    if (version?.status === status) return;
    await sleep(80);
  } while (Date.now() < deadline);
  throw new Error(`Fixture never became ${status}`);
}

async function processVersion(id: string, fail = false) {
  const stop = startIngestion(database.db, {
    transcribe, activeJobs, loadEmbedder: fail
      ? async () => { throw new IngestionError("EMBEDDING_INVALID"); }
      : loadEmbedder,
  });
  try {
    await waitForVersion(id, fail ? "failed" : "ready");
  } finally {
    await stop();
  }
}

function gate() {
  let open: () => void = () => {};
  const promise = new Promise<void>((resolve) => { open = resolve; });
  return { promise, open };
}

beforeAll(async () => {
  database = await openDatabase();
  app = createApp(database.db, config, { generate, loadEmbedder }, (versions) => {
    versions.forEach((version) => activeJobs.get(version)?.abort());
  });
}, 30_000);
afterAll(async () => { await database?.close(); });

describe("document lifecycle", () => {
  it("preserves the current PDF and chat on failure and activates only the completed replacement", async () => {
    const owner = await account("replacement");
    const outsider = await account("outsider");
    const oldFile = await pdf("125.00");
    const newFile = await pdf("230.50");
    const { body: prior } = await upload(owner.agent, oldFile, "Invoice.pdf").expect(202);
    await processVersion(prior.versionId);
    const { body: oldAnswer } = await ask(owner.agent).expect(200);
    expect(oldAnswer.messages[1].content).toContain("$125.00");

    await upload(owner.agent, newFile, "Invoice.pdf").expect(409, {
      code: "REPLACEMENT_REQUIRED", documentId: prior.documentId,
    });
    await upload(owner.agent, newFile, "Invoice.pdf", prior.documentId, false)
      .expect(422, { code: "REPLACEMENT_CONFIRMATION_REQUIRED" });
    await upload(outsider.agent, newFile, "Invoice.pdf", prior.documentId).expect(404);
    await remove(outsider.agent, prior.documentId).expect(404);
    await remove(owner.agent, prior.documentId, false).expect(422, { code: "DELETION_CONFIRMATION_REQUIRED" });

    const concurrent = await Promise.all([
      upload(owner.agent, newFile, "Invoice.pdf", prior.documentId),
      upload(owner.agent, newFile, "Invoice.pdf", prior.documentId),
    ]);
    expect(concurrent.map(({ status }) => status).sort()).toEqual([202, 409]);
    expect(concurrent.find(({ status }) => status === 409)?.body.code).toBe("REPLACEMENT_PENDING");
    const pending = concurrent.find(({ status }) => status === 202)?.body;
    await owner.agent.get(fileUrl(prior)).expect(200);
    await owner.agent.get(fileUrl(pending)).expect(404);
    const { body: listing } = await owner.agent.get("/api/documents").expect(200);
    expect(listing.revision).toBe(oldAnswer.revision);
    expect(listing.documents[0].currentVersionId).toBe(prior.versionId);
    expect(listing.documents[0].versions[1].status).toBe("processing");

    await processVersion(pending.versionId, true);
    const { body: oldHistory } = await owner.agent.get("/api/messages").expect(200);
    expect(oldHistory).toMatchObject({ revision: oldAnswer.revision, messages: oldAnswer.messages });
    await owner.agent.get(fileUrl(prior)).expect(200);
    await owner.agent.get(fileUrl(pending)).expect(404);
    const { body: replacement } = await upload(owner.agent, newFile, "Invoice update.pdf", prior.documentId).expect(202);
    const entered = gate();
    const release = gate();
    review = async () => { entered.open(); await release.promise; };
    const inFlight = ask(owner.agent).then((result) => result);
    try {
      await Promise.race([entered.promise, inFlight.then(({ status }) => { throw new Error(`Chat ended early: ${status}`); })]);
      await processVersion(replacement.versionId);
    } finally {
      review = undefined;
      release.open();
    }
    const stale = await inFlight;
    expect(stale.status).toBe(409);
    expect(stale.body.code).toBe("DOCUMENTS_CHANGED");
    await owner.agent.get("/api/messages").expect(200, {
      revision: oldAnswer.revision + 1, nextAfter: null, messages: [],
    });
    await owner.agent.get(fileUrl(prior)).expect(404);
    await owner.agent.get(fileUrl(replacement)).expect(200);
    const versions = await database.db.select().from(documentVersions)
      .where(eq(documentVersions.documentId, prior.documentId));
    expect(versions).toHaveLength(1);
    const [current] = versions;
    expect(current.id).toBe(replacement.versionId);
    expect(Buffer.from(current.file)).toEqual(newFile);
    const { body: newAnswer } = await ask(owner.agent).expect(200);
    expect(newAnswer.messages[1].content).toContain("$230.50");
    expect(newAnswer.messages[1].content).not.toContain("$125.00");
    expect(newAnswer.messages[1].sources[0].url).toBe(fileUrl(replacement) + "#page=1");
    await remove(owner.agent, prior.documentId).expect(200, { documentId: prior.documentId, revision: oldAnswer.revision + 2 });
    await owner.agent.get(fileUrl(replacement)).expect(404);
    expect(await database.db.select().from(documents).where(eq(documents.id, prior.documentId))).toEqual([]);
    expect(await database.db.select().from(chunks).where(eq(chunks.versionId, replacement.versionId))).toEqual([]);
    expect(await database.db.select().from(jobs).where(eq(jobs.versionId, replacement.versionId))).toEqual([]);
    expect(await database.db.select().from(messages).where(eq(messages.userId, owner.id))).toEqual([]);
    expect(await database.db.select().from(citations)).toEqual([]);
  }, 40_000);

  it("aborts running ingestion after deletion and rejects a late checkpoint", async () => {
    const owner = await account("cancel");
    const { body: pending } = await upload(owner.agent, await pdf("10.00"), "Cancel.pdf").expect(202);
    const embedEntered = gate();
    const embedRelease = gate();
    const stop = startIngestion(database.db, {
      transcribe, activeJobs, loadEmbedder: async () => ({
        count: () => 10,
        embed: async () => { embedEntered.open(); await embedRelease.promise; return [vector]; },
      }),
    });
    try {
      await Promise.race([embedEntered.promise, sleep(8_000).then(() => { throw new Error("Expected pending embed"); })]);
      const controller = activeJobs.get(pending.versionId);
      expect(controller?.signal.aborted).toBe(false);
      await remove(owner.agent, pending.documentId).expect(200, { documentId: pending.documentId, revision: 1 });
      expect(controller?.signal.aborted).toBe(true);
    } finally {
      embedRelease.open();
      await stop();
    }
    expect(await database.db.select().from(documentVersions).where(eq(documentVersions.id, pending.versionId))).toEqual([]);
    expect(await database.db.select().from(jobs).where(eq(jobs.versionId, pending.versionId))).toEqual([]);
    const { body: next } = await upload(owner.agent, await pdf("16.00"), "Cancel.pdf").expect(202);
    const lease = await claimJob(database.db);
    if (!lease || lease.job.versionId !== next.versionId) throw new Error("Expected lease");
    await remove(owner.agent, next.documentId).expect(200);
    expect(await checkpointPage(database.db, lease, 1,
      [{ content: "late output", tokenCount: 4, embedding: vector, extractionMethod: "local" }], null, false)).toBe(false);
    expect(await database.db.select().from(chunks).where(eq(chunks.versionId, next.versionId))).toEqual([]);
  }, 25_000);

  it("deleting an unrelated document clears all of the owner's chat without affecting another owner", async () => {
    const owner = await account("deleting");
    const other = await account("preserving");
    const file = await pdf("99.00");
    const { body: ready } = await upload(owner.agent, file, "Ready.pdf").expect(202);
    await processVersion(ready.versionId);
    await ask(owner.agent).expect(200);
    const { body: foreign } = await upload(other.agent, file, "Foreign.pdf").expect(202);
    await processVersion(foreign.versionId);
    const { body: otherHistory } = await ask(other.agent).expect(200);
    const { body: unrelated } = await upload(owner.agent, file, "Unrelated.pdf").expect(202);
    const entered = gate();
    const release = gate();
    review = async () => { entered.open(); await release.promise; };
    const inFlight = ask(owner.agent).then((result) => result);
    try {
      await Promise.race([entered.promise, inFlight.then(({ status }) => { throw new Error(`Chat ended early: ${status}`); })]);
      await remove(owner.agent, unrelated.documentId).expect(200);
    } finally {
      review = undefined;
      release.open();
    }
    expect((await inFlight).status).toBe(409);
    const { body: preserved } = await other.agent.get("/api/messages").expect(200);
    expect(preserved).toMatchObject(otherHistory);
    expect(await database.db.select().from(messages).where(eq(messages.userId, owner.id))).toEqual([]);
    await owner.agent.get(fileUrl(ready)).expect(200);
    await other.agent.get(fileUrl(foreign)).expect(200);
  }, 30_000);
});
