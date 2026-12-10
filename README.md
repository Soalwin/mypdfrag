# Document Chat

This first milestone implements email/password accounts, a private workspace, and the database and API foundation for the local Chat With Your Documents prototype. It can list saved documents and current chat history and serve current PDFs with ownership checks. PDF uploads, document replacement and deletion, and answer generation are pending.

## Run locally

Use Node.js 22.14.0. Run `npm ci`, then copy `.env.example` to `.env`. Generate a random secret and put it in `BETTER_AUTH_SECRET` in that local file.

```sh
node --input-type=module -e "import { randomBytes } from 'node:crypto'; console.log(randomBytes(32).toString('hex'))"
npm run dev
```

After configuring the secret, `npm run dev` starts both services. Open <http://localhost:3000> and create an account. Use the exact origin configured in `BETTER_AUTH_URL`.

Run `npm run check` for strict TypeScript checks and `npm test` for integration tests against an in-memory PGlite database. Run `npm run build` and `npm start` to exercise the production Next.js build locally.

## Architecture

- Next.js on port 3000 serves the interface and proxies same-origin API calls to Express. The proxy forwards browser cookies and relays every upstream `Set-Cookie` header.
- Express binds to loopback on port 4000 by default. It owns session checks and the single persistent PGlite database. It loads pgvector and applies the versioned Drizzle migrations before listening. Keep a single process per data directory.
- Document reads join through the signed-in owner and require a current, ready version to serve a PDF. Chat history is scoped to the owner and current corpus revision. The database enforces that a document's current version belongs to it.
- Account endpoints use secure cookies when the configured origin uses HTTPS. Mutations require the configured origin. The local demo applies a shared loopback rate limit to account attempts.

## Remaining work

The next milestone adds validated PDF ingestion, resumable jobs and local embeddings. Retrieval, citation verification, lifecycle concurrency, and the demo evaluation follow. Before implementing Gemini calls, verify a configurable model with the actual project key for PDF input and structured output, then set request limits from the project's quotas. The credential and model fields are reserved in `.env.example`.

Use only non-confidential PDFs for the demo once ingestion is available. Complex pages and selected evidence will be sent to Google. Password reset and email verification are currently unavailable. The local prototype is designed for single-instance use.
