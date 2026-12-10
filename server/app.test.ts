import { randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "./app";
import { openDatabase } from "./db";
import { chunks, citations, documents, documentVersions, messages, user, userState } from "./db/schema";

const origin = "http://localhost:3000";
const testPassword = "local-fixture-passphrase";
const file = Buffer.from("%PDF-1.4\nTest fixture\n%%EOF\n");
let database: Awaited<ReturnType<typeof openDatabase>>;
let app: ReturnType<typeof createApp>;
let alice: ReturnType<typeof request.agent>;
let bob: ReturnType<typeof request.agent>;

async function signup(agent: ReturnType<typeof request.agent>, name: string) {
  return agent.post("/api/auth/sign-up/email").set("Origin", origin)
    .send({ name, email: `${name}@example.test`, password: testPassword }).expect(200);
}

beforeAll(async () => {
  database = await openDatabase();
  const { db } = database;
  app = createApp(db, {
    BETTER_AUTH_SECRET: randomBytes(32).toString("hex"),
    BETTER_AUTH_URL: origin,
    EXPRESS_PORT: 4000,
    DATA_DIR: "./data",
    GEMINI_API_KEY: "fixture-only",
    GEMINI_MODEL: "gemini-3.8-flash",
    GEMINI_RPM: 6,
    GEMINI_TPM: 60_000,
    GEMINI_TIMEOUT_MS: 30_000,
  });
  alice = request.agent(app);
  bob = request.agent(app);
  await signup(alice, "alice");
  await signup(bob, "bob");

  const [owner] = await db.select({ id: user.id }).from(user).where(eq(user.email, "alice@example.test"));
  await db.insert(documents).values({ id: "alice-doc", name: "Notes.pdf", userId: owner.id });
  await db.insert(documentVersions).values(["active", "pending"].map((id, index): typeof documentVersions.$inferInsert => ({
    id, documentId: "alice-doc", versionNumber: index + 1,
    status: index === 0 ? "ready" : "processing", file, pageCount: 2,
    fileSize: file.length, checksum: "test-only",
  })));
  await db.update(documents).set({ currentVersionId: "active" }).where(eq(documents.id, "alice-doc"));
  await db.update(userState).set({ corpusRevision: 1 }).where(eq(userState.userId, owner.id));
  await db.insert(chunks).values({
    id: "active-chunk", versionId: "active", page: 2, chunkIndex: 0,
    content: "The shipment has arrived.", embedding: [1, ...Array<number>(383).fill(0)],
    extractionMethod: "local", tokenCount: 6,
  });
  await db.insert(messages).values([
    { id: "stale", userId: owner.id, role: "assistant", content: "Old message", corpusRevision: 0 },
    { id: "answer", userId: owner.id, role: "assistant", content: "The shipment has arrived.", corpusRevision: 1 },
  ]);
  await db.insert(citations).values({ id: "source", messageId: "answer", chunkId: "active-chunk", quote: "The shipment has arrived." });
}, 30_000);

afterAll(async () => { await database?.close(); });

describe("sessions and ownership", () => {
  it("sets a private session cookie and supports signing out and back in", async () => {
    const agent = request.agent(app);
    const response = await signup(agent, "tester");
    const cookies = String(response.headers["set-cookie"]);
    expect(cookies).toMatch(/HttpOnly/i);
    expect(cookies).toMatch(/SameSite=Lax/i);
    await agent.get("/api/documents").expect(200).expect({ revision: 0, documents: [] });
    await agent.post("/api/auth/sign-out").set("Origin", origin).expect(200);
    await agent.get("/api/documents").expect(401);
    await agent.post("/api/auth/sign-in/email").set("Origin", origin)
      .send({ email: "tester@example.test", password: testPassword }).expect(200);
    await agent.get("/api/messages").expect(200);
  });

  it("requires sessions and rejects cross-origin and missing-origin mutations", async () => {
    await request(app).get("/api/documents").expect(401);
    await request(app).get("/api/messages").expect(401);
    await request(app).get("/api/documents/alice-doc/versions/active/file").expect(401);
    await alice.post("/api/auth/sign-out").set("Origin", "http://other.example").expect(403);
    await alice.post("/api/auth/sign-out").expect(403);
    await alice.get("/api/documents").expect(200);
  });

  it("ignores forged ownership and scopes libraries and saved answers to the session", async () => {
    const { body: library } = await alice.get("/api/documents").expect(200);
    expect(library.documents[0].id).toBe("alice-doc");
    expect(library.revision).toBe(1);
    const { body: history } = await alice.get("/api/messages?limit=1").expect(200);
    expect(history.messages.map(({ id }: { id: string }) => id)).toEqual(["answer"]);
    expect(history.messages[0].sources[0].url).toBe("/api/documents/alice-doc/versions/active/file#page=2");
    const [owner] = await database.db.select({ id: user.id }).from(user).where(eq(user.email, "alice@example.test"));
    await bob.get(`/api/documents?userId=${owner.id}`).set("X-User-Id", owner.id)
      .expect(200).expect({ revision: 0, documents: [] });
    await bob.get(`/api/messages?userId=${owner.id}`).expect(200)
      .expect({ revision: 0, nextAfter: null, messages: [] });
  });

  it("only serves an owned current ready PDF with private response headers", async () => {
    const active = "/api/documents/alice-doc/versions/active/file";
    await bob.get(active).expect(404);
    await alice.get("/api/documents/alice-doc/versions/pending/file").expect(404);
    const response = await alice.get(active).buffer(true)
      .parse((stream, done) => {
        const parts: Buffer[] = [];
        stream.on("data", (part: Buffer) => parts.push(part));
        stream.on("end", () => done(null, Buffer.concat(parts)));
        stream.on("error", done);
      })
      .expect(200).expect("Content-Type", "application/pdf")
      .expect("Cache-Control", "private, no-store").expect("X-Content-Type-Options", "nosniff");
    expect(response.body).toEqual(file);
  });

  it("requires a current version to belong to its document", async () => {
    const { db } = database;
    const [owner] = await db.select({ id: user.id }).from(user).where(eq(user.email, "bob@example.test"));
    await expect(db.insert(documents).values({
      id: "foreign-version", name: "Wrong.pdf", userId: owner.id, currentVersionId: "active",
    })).rejects.toThrow();
  });
});
