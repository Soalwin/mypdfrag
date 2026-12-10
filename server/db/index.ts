import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite/vector";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import * as schema from "./schema";

export async function openDatabase(directory?: string) {
  const client = new PGlite({ dataDir: directory, extensions: { vector } });
  try {
    await client.exec("CREATE EXTENSION IF NOT EXISTS vector");
    const db = drizzle(client, { schema });
    await migrate(db, { migrationsFolder: fileURLToPath(new URL("./migrations", import.meta.url)) });
    return { db, close: () => client.close() };
  } catch (error) {
    await client.close();
    throw error;
  }
}

export type Database = Awaited<ReturnType<typeof openDatabase>>["db"];
