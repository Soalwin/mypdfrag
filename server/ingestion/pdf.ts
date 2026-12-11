import { once } from "node:events";
import { Worker } from "node:worker_threads";
import { IngestionError } from "./errors";
import type { Block } from "./extraction";

export type PdfCommand = { kind: "validate" } | { kind: "extract" | "split"; page: number };
export type LocalPage = {
  text: string;
  rows: string[][];
  mode: "blank" | "local" | "scanned" | "complex";
  blocks?: Block[];
};

export async function openPdf(bytes: Uint8Array, signal?: AbortSignal, startupCode = "INVALID_PDF") {
  signal?.throwIfAborted();
  const worker = new Worker(new URL("./pdf-worker.ts", import.meta.url), {
    workerData: bytes,
    execArgv: ["--experimental-strip-types", "--disable-warning=ExperimentalWarning"],
    resourceLimits: { maxOldGenerationSizeMb: 256, maxYoungGenerationSizeMb: 32, stackSizeMb: 4 },
    stdout: true,
    stderr: true,
  });
  worker.stdout.resume();
  worker.stderr.resume();
  let closed = false;
  const stop = () => { void worker.terminate(); };
  signal?.addEventListener("abort", stop, { once: true });
  // Worker failures are converted to public codes by receive(), and never logged.
  worker.on("error", () => {});
  worker.on("exit", () => { closed = true; });

  async function receive<Result>(code: string, timeout: number, command?: PdfCommand): Promise<Result> {
    signal?.throwIfAborted();
    if (closed) throw new IngestionError(code);
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(), timeout);
    const done = new AbortController();
    const wait = AbortSignal.any([deadline.signal, done.signal, ...(signal ? [signal] : [])]);
    try {
      const message = once(worker, "message", { signal: wait });
      const exit = once(worker, "exit", { signal: wait }).then(() => { throw new IngestionError(code); });
      if (command) worker.postMessage(command);
      const [reply] = await Promise.race([message, exit]) as [{ result?: Result; error?: string }];
      if (reply.error) throw new IngestionError(reply.error);
      return reply.result as Result;
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof IngestionError) throw error;
      throw new IngestionError(deadline.signal.aborted ? "PDF_PARSE_TIMEOUT" : code);
    } finally {
      clearTimeout(timer);
      done.abort();
    }
  }

  async function close() {
    signal?.removeEventListener("abort", stop);
    await worker.terminate();
  }

  try {
    const pageCount = await receive<number>(startupCode, 15_000);
    return {
      pageCount,
      validate: () => receive<number>("INVALID_PDF", 15_000, { kind: "validate" }),
      extract: (page: number) => receive<LocalPage>("PDF_PAGE_UNREADABLE", 15_000, { kind: "extract", page }),
      split: (page: number) => receive<Uint8Array>("PDF_PAGE_UNREADABLE", 15_000, { kind: "split", page }),
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}
