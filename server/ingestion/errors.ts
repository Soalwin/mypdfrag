export class IngestionError extends Error {
  constructor(readonly code: string, readonly retry = false, readonly retryAfterMs = 0) {
    super(code);
  }
}
