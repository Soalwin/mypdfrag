ALTER TABLE "citations" ADD COLUMN "claim_index" integer;--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "claims" text[];