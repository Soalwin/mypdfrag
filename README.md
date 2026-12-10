# Document Chat

Document Chat is a local, single-instance prototype. Upload PDFs to a private library, ask questions across the ready documents, and open citations at the original physical PDF page.

## Run locally

Use Node.js 22.14.0. Run `npm ci`, then copy `.env.example` to `.env` if you are setting up the workspace for the first time. Set `BETTER_AUTH_SECRET` to a random secret and put your Google AI Studio key in `GEMINI_API_KEY`. The tested model is `gemini-3.5-flash-lite`. Set `GEMINI_RPM` and `GEMINI_TPM` for your project and keep credentials in the ignored `.env`.

```sh
node --input-type=module -e "import { randomBytes } from 'node:crypto'; console.log(randomBytes(32).toString('hex'))"
npm run dev
```

Once configured, `npm run dev` starts both services. Open <http://localhost:3000> and create an account. Use the exact origin configured in `BETTER_AUTH_URL`. The first nonblank PDF may take longer to process while the local embedding model downloads to `.model-cache/`.

Run `npm run check` for strict TypeScript checks and `npm test` for integration tests against isolated PGlite databases. The recovery test closes and reopens a temporary on-disk database. Run `npm run build` and `npm start` to exercise the production Next.js build locally.

## Architecture

- Next.js on port 3000 serves the interface and proxies same-origin API calls to Express. The proxy forwards browser cookies and relays every upstream `Set-Cookie` header.
- Express binds to loopback on port 4000 by default. It owns session checks and the single persistent PGlite database. It loads pgvector and applies the versioned Drizzle migrations before listening. Keep a single process per data directory.
- Document reads join through the signed-in owner and require a current, ready version to serve a PDF. Chat history is scoped to the owner and current corpus revision. The database enforces that a document's current version belongs to it.
- Account endpoints use secure cookies when the configured origin uses HTTPS. Mutations require the configured origin. The local demo applies a shared loopback rate limit to account attempts.

## PDF ingestion

- Uploads require a non-confidential acknowledgement. The server validates the multipart payload, PDF signature, file size, page count, and parseability before creating a document, version, and job in one transaction. Limits are 25 MiB and 300 pages per PDF, 10 documents and 250 MiB per account, and one active ingestion per account.
- Express polls for due work and processes one job at a time. It checkpoints each page with its chunks and renews the lease while working. An expired lease can resume at the next uncommitted page. Transient provider errors retry at most three job attempts, with backoff and the longer provider delay when supplied. A failed version stays unavailable.
- A bounded worker thread runs PDF validation, page extraction, and single-page PDF extraction. Ordinary pages use unpdf. Pages flagged as scanned or complex go to Gemini, which returns structured prose and table blocks. Local text is used to check numeric values and recognizable row and column labels. The UI labels files with machine-transcribed pages.
- Chunks repeat table context where identifiable and use the pinned `Xenova/bge-small-en-v1.5` tokenizer. Stored embeddings use quantized CPU inference, CLS pooling, and L2 normalization at 384 dimensions. Changing the model, its revision, or its representation requires reindexing affected documents before using them for retrieval.

Use non-confidential demo files. Gemini receives complete single pages when the local extractor flags them as complex or scanned. Layout detection and transcription are heuristic, and scanned pages may lack local text for comparison. Review the original PDF when verifying an extracted value.

## Ask a question

- After a PDF is ready, ask a question in the workspace. Select a numbered citation to see the extracted quote and open its source page. The workspace shows the latest 50 messages in the current corpus revision.
- Search combines cosine similarity, PostgreSQL full-text search, and bounded literal matching for identifiers and numeric values. Each search branch filters by owner, current version, and ready status before ranking. Follow-up rewrites use recent history from the current revision as context and search alongside the original question.
- Gemini receives the question and selected excerpts. The server checks that quotes occur in those excerpts, checks numeric values and common units, then asks Gemini to verify each claim against only its cited quotes. The server refuses when evidence is insufficient and reports service failures separately. The project quota must allow two calls per supported standalone answer and up to three when a follow-up needs rewriting. Ingestion shares the same quota and leaves capacity for chat.
- The server checks the session, corpus revision, and source versions again before committing an exchange. A change during verification can return `DOCUMENTS_CHANGED`. Retrieval and verification can still miss evidence or conflicts, and the app does not promise complete counts or whole-corpus summaries.

## Replace or delete a PDF

- Use **Replace** beside a document, or choose the replacement prompted by a duplicate filename upload. The library keeps its original document name. A failed replacement leaves the current PDF and chat available. A successful replacement makes the new PDF active, removes old versions, and clears all chat history for the account.
- Use **Delete** and confirm to remove a PDF, all versions, and all chat history for the account. Deletion cancels in-progress indexing where possible. It removes records from active application storage. Database pages, backups, prior downloads, and provider retention are outside that deletion.
- Workspace tabs exchange corpus revisions and refresh on focus and during polling. Answers that finish against an older revision are discarded. A response or PDF page already delivered to another tab cannot be recalled before that tab learns about the change.

## Remaining work

The next milestone covers focused security and lifecycle evaluation, UI polish, and the final demo. Password reset and email verification are outside the current prototype.
