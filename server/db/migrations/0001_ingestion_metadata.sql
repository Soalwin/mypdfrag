ALTER TABLE "document_versions" ADD COLUMN "embedding_version" text;--> statement-breakpoint
ALTER TABLE "document_versions" ADD COLUMN "machine_transcribed" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "table_context" jsonb;