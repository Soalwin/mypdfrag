# Document Chat

Document Chat is a local, single-instance prototype. Upload PDFs to a private library, ask questions across the ready documents, and open citations at the original physical PDF page.

## Run locally

Use Node.js 22.14.0. Run `npm ci`, then copy `.env.example` to `.env` if you are setting up the workspace for the first time. Set `BETTER_AUTH_SECRET` to a random secret(atleast 32 characters long or longer) and put your Google AI Studio key in `GEMINI_API_KEY` in the ignored `.env`. The tested model is `gemini-3.5-flash-lite`.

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
- A bounded worker thread validates PDFs and extracts ordinary text and regularly aligned tables from the PDF text layer with unpdf. Scanned pages and other complex layouts go to Gemini as single-page PDFs for transcription into prose and table blocks. Local text is used to check numeric values and recognizable row and column labels. The UI labels files with machine-transcribed pages.
- Chunks repeat table context where identifiable and use the pinned `Xenova/bge-small-en-v1.5` tokenizer. Stored embeddings use quantized CPU inference, CLS pooling, and L2 normalization at 384 dimensions. Changing the model, its revision, or its representation requires reindexing affected documents before using them for retrieval.

Use non-confidential demo files. Gemini receives complete single pages when the local extractor flags them as complex or scanned. Layout detection and transcription are heuristic, and scanned pages may lack local text for comparison. Review the original PDF when verifying an extracted value.

## Ask a question

- After a PDF is ready, ask a question in the workspace. Select a numbered citation to see the extracted quote and open its source page. The workspace shows the latest 50 messages in the current corpus revision.
- Search combines cosine similarity, PostgreSQL full-text search, and bounded literal matching for identifiers and numeric values. Each search branch filters by owner, current version, and ready status before ranking. Follow-up rewrites use recent history from the current revision as context and search alongside the original question.
- Gemini receives the question and selected excerpts. The server checks that quotes occur in those excerpts, checks numeric values and common units, then asks Gemini to verify each claim against only its cited quotes. The server refuses when evidence is insufficient and reports service failures separately. The Gemini project quota covers ingestion and chat. A supported standalone answer takes two calls, and a follow-up can take three when it needs rewriting.
- The server checks the session, corpus revision, and source versions again before committing an exchange. A change during verification can return `DOCUMENTS_CHANGED`. Retrieval and verification can still miss evidence or conflicts, and the app does not promise complete counts or whole-corpus summaries.

## Replace or delete a PDF

- Use **Replace** beside a document, or choose the replacement prompted by a duplicate filename upload. The library keeps its original document name. A failed replacement leaves the current PDF and chat available. A successful replacement makes the new PDF active, removes old versions, and clears all chat history for the account.
- Use **Delete** and confirm to remove a PDF, all versions, and all chat history for the account. Deletion cancels in-progress indexing where possible. It removes records from active application storage. Database pages, backups, prior downloads, and provider retention are outside that deletion.
- Workspace tabs exchange corpus revisions and refresh on focus and during polling. Answers that finish against an older revision are discarded. A response or PDF page already delivered to another tab cannot be recalled before that tab learns about the change.

## Decisions and trade-offs

- We extract text locally when we can and use Gemini for scans and complex layouts. This keeps routine uploads simpler, while harder pages can take longer and depend on an external service.
- We ask for page-level evidence before showing an answer. That makes answers easier to check, but it can also mean waiting longer or getting no answer when the app misses a relevant passage.
- We chose a single local instance to keep setup simple. One ingestion job runs at a time, so a large PDF can make later uploads wait.

## What we left out and why

- We left password reset, email verification, and multi-instance hosting out of the prototype to focus on the core workflow of uploading a PDF, asking a question, and checking the source.
- We left out whole-library summaries and exhaustive counts because the app retrieves selected passages. Those features would need a way to check that every relevant page was considered.

## Biggest product risks

- **Trust in answers.** A tricky layout can lead to a misread value, and search can miss a page that would change the answer. A citation makes the answer easier to check, but readers can still put too much trust in it.
- **Privacy.** The library is private to the signed-in user, but Gemini receives full pages for some uploads and selected excerpts during chat. Users could assume that running locally means every page stays on their machine.
- **Availability.** Transcription and chat share the Gemini project's quota. A provider outage or rate limit can delay uploads and interrupt answers.


