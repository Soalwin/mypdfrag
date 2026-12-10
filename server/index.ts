import { existsSync } from "node:fs";
import { once } from "node:events";
import { createApp } from "./app";
import { readConfig } from "./config";
import { openDatabase } from "./db";
import { createGemini } from "./gemini";
import { createEmbedder } from "./ingestion/embeddings";
import { createTranscriber } from "./ingestion/extraction";
import { startIngestion } from "./ingestion/jobs";

async function main() {
  if (existsSync(".env")) process.loadEnvFile(".env");
  const config = readConfig();
  const { db, close } = await openDatabase(config.DATA_DIR);
  const generate = createGemini(config);
  const loadEmbedder = createEmbedder("./.model-cache");
  const activeJobs = new Map<string, AbortController>();
  const server = createApp(db, config, { generate, loadEmbedder }, (versions) => {
    for (const version of versions) activeJobs.get(version)?.abort();
  }).listen(config.EXPRESS_PORT, "127.0.0.1");
  server.requestTimeout = 55_000;
  try {
    await once(server, "listening");
  } catch (error) {
    await close();
    throw error;
  }
  console.info(`API ready on 127.0.0.1:${config.EXPRESS_PORT}`);
  const stopIngestion = startIngestion(db, {
    loadEmbedder,
    transcribe: createTranscriber(generate),
    activeJobs,
  });

  let stopping = false;
  async function shutdown() {
    if (stopping) return;
    stopping = true;
    await Promise.all([stopIngestion(), new Promise<void>((resolve) => server.close(() => resolve()))]);
    await close();
  }
  const stop = () => { void shutdown().catch(() => { process.exitCode = 1; }); };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
}

main().catch((error: unknown) => {
  const message = error instanceof Error && error.message.startsWith("Missing or invalid configuration:")
    ? error.message
    : "The API could not start. Check the data directory, migrations and listener port.";
  console.error(message);
  process.exitCode = 1;
});
