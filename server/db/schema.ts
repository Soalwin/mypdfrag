import { sql } from "drizzle-orm";
import {
  bigint, boolean, check, customType, foreignKey, index, integer, jsonb, pgTable, text, timestamp,
  unique, uniqueIndex, vector, type PgTableExtraConfigValue,
} from "drizzle-orm/pg-core";
import { user } from "./auth-schema";
import type { TableContext } from "../ingestion/chunks";

export * from "./auth-schema";

const bytea = customType<{ data: Uint8Array }>({ dataType: () => "bytea" });
const tsvector = customType<{ data: string }>({ dataType: () => "tsvector" });
const createdAt = () => timestamp("created_at", { withTimezone: true }).notNull().defaultNow();
const updatedAt = () => timestamp("updated_at", { withTimezone: true }).notNull().defaultNow();

export const userState = pgTable("user_state", {
  userId: text("user_id").primaryKey().references(() => user.id, { onDelete: "cascade" }),
  corpusRevision: integer("corpus_revision").notNull().default(0),
});

export const documents = pgTable("documents", {
  id: text("id").primaryKey(),
  userId: text("user_id").notNull().references(() => user.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  currentVersionId: text("current_version_id"),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (table): PgTableExtraConfigValue[] => [
  unique("documents_user_name_key").on(table.userId, table.name),
  foreignKey({
    name: "documents_current_version_fk",
    columns: [table.id, table.currentVersionId],
    foreignColumns: [documentVersions.documentId, documentVersions.id],
  }),
]);

export const documentVersions = pgTable("document_versions", {
  id: text("id").primaryKey(),
  documentId: text("document_id").notNull().references(() => documents.id, { onDelete: "cascade" }),
  versionNumber: integer("version_number").notNull(),
  status: text("status", { enum: ["processing", "ready", "failed"] }).notNull(),
  error: text("error"),
  file: bytea("file").notNull(),
  pageCount: integer("page_count").notNull(),
  fileSize: integer("file_size").notNull(),
  checksum: text("checksum").notNull(),
  embeddingVersion: text("embedding_version"),
  machineTranscribed: boolean("machine_transcribed").notNull().default(false),
  createdAt: createdAt(),
}, (table) => [
  unique("versions_document_id_key").on(table.documentId, table.id),
  unique("versions_document_number_key").on(table.documentId, table.versionNumber),
  uniqueIndex("versions_one_processing").on(table.documentId).where(sql`${table.status} = 'processing'`),
  check("versions_status_check", sql`${table.status} in ('processing', 'ready', 'failed')`),
  check("versions_page_count_check", sql`${table.pageCount} between 1 and 300`),
  check("versions_file_size_check", sql`${table.fileSize} between 1 and 26214400`),
]);

export const chunks = pgTable("chunks", {
  id: text("id").primaryKey(),
  versionId: text("version_id").notNull().references(() => documentVersions.id, { onDelete: "cascade" }),
  page: integer("page").notNull(),
  chunkIndex: integer("chunk_index").notNull(),
  content: text("content").notNull(),
  embedding: vector("embedding", { dimensions: 384 }).notNull(),
  searchVector: tsvector("search_vector").generatedAlwaysAs(sql`to_tsvector('simple', "content")`),
  tokenCount: integer("token_count").notNull(),
  extractionMethod: text("extraction_method").notNull(),
}, (table) => [
  unique("chunks_version_page_index_key").on(table.versionId, table.page, table.chunkIndex),
  index("chunks_search_gin").using("gin", table.searchVector),
  check("chunks_page_check", sql`${table.page} > 0`),
  check("chunks_token_count_check", sql`${table.tokenCount} between 1 and 512`),
]);

export const messages = pgTable("messages", {
  id: text("id").primaryKey(),
  userId: text("user_id").notNull().references(() => user.id, { onDelete: "cascade" }),
  role: text("role", { enum: ["user", "assistant"] }).notNull(),
  content: text("content").notNull(),
  claims: text("claims").array(),
  corpusRevision: integer("corpus_revision").notNull(),
  createdAt: createdAt(),
  sequence: bigint("sequence", { mode: "number" }).notNull().generatedAlwaysAsIdentity(),
}, (table) => [
  index("messages_user_revision_sequence").on(table.userId, table.corpusRevision, table.sequence),
  check("messages_role_check", sql`${table.role} in ('user', 'assistant')`),
]);

export const citations = pgTable("citations", {
  id: text("id").primaryKey(),
  messageId: text("message_id").notNull().references(() => messages.id, { onDelete: "cascade" }),
  chunkId: text("chunk_id").notNull().references(() => chunks.id, { onDelete: "cascade" }),
  quote: text("quote").notNull(),
  claimIndex: integer("claim_index"),
}, (table) => [
  index("citations_message").on(table.messageId),
  index("citations_chunk").on(table.chunkId),
]);

export const jobs = pgTable("jobs", {
  id: text("id").primaryKey(),
  versionId: text("version_id").notNull().unique().references(() => documentVersions.id, { onDelete: "cascade" }),
  status: text("status", { enum: ["queued", "running", "done", "failed"] }).notNull().default("queued"),
  attempts: integer("attempts").notNull().default(0),
  nextRunAt: timestamp("next_run_at", { withTimezone: true }).notNull().defaultNow(),
  leaseExpiresAt: timestamp("lease_expires_at", { withTimezone: true }),
  leaseToken: text("lease_token"),
  processedPages: integer("processed_pages").notNull().default(0),
  tableContext: jsonb("table_context").$type<TableContext>(),
  lastError: text("last_error"),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (table) => [
  index("jobs_status_next_run").on(table.status, table.nextRunAt),
  index("jobs_status_lease_expiry").on(table.status, table.leaseExpiresAt),
  check("jobs_status_check", sql`${table.status} in ('queued', 'running', 'done', 'failed')`),
]);
