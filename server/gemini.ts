import { setTimeout as sleep } from "node:timers/promises";
import { ApiError, GoogleGenAI, type Part } from "@google/genai";
import { z } from "zod";
import type { Config } from "./config";

const windowMs = 60_000;

export class GeminiError extends Error {
  constructor(readonly retry: boolean, readonly retryAfterMs = 0) {
    super("Gemini request failed");
  }
}

export type GenerateJson = <Schema extends z.ZodType>(request: {
  lane: "chat" | "ingestion";
  instructions: string;
  parts: Part[];
  schema: Schema;
  maxOutputTokens: number;
  estimatedTokens: number;
  signal: AbortSignal;
}) => Promise<z.output<Schema>>;

function retryAfter(header: string | null) {
  if (!header) return 0;
  const delay = /^\d+$/u.test(header) ? Number(header) * 1_000 : Date.parse(header) - Date.now();
  return Number.isFinite(delay) && delay > 0 && delay < 8.64e15 - Date.now() ? delay : 0;
}

export function createGemini(config: Config): GenerateJson {
  const client = new GoogleGenAI({ apiKey: config.GEMINI_API_KEY, vertexai: false });
  const reservations: Array<{ at: number; tokens: number }> = [];
  const reservedRequests = Math.min(3, config.GEMINI_RPM - 1);
  const reservedTokens = Math.min(12_000, config.GEMINI_TPM - 8_000);
  let backoffUntil = 0;

  return async ({ lane, instructions, parts, schema, maxOutputTokens, estimatedTokens, signal }) => {
    const requests = config.GEMINI_RPM - (lane === "ingestion" ? reservedRequests : 0);
    const tokens = config.GEMINI_TPM - (lane === "ingestion" ? reservedTokens : 0);
    if (estimatedTokens > tokens) throw new GeminiError(false);
    while (true) {
      signal.throwIfAborted();
      const now = Date.now();
      while (reservations.length && reservations[0].at <= now - windowMs) reservations.shift();
      if (now >= backoffUntil && reservations.length < requests &&
        reservations.reduce((total, request) => total + request.tokens, estimatedTokens) <= tokens) {
        reservations.push({ at: now, tokens: estimatedTokens });
        break;
      }
      const next = Math.max(backoffUntil, (reservations[0]?.at ?? now - windowMs) + windowMs);
      const wait = Math.max(10, Math.min(60_000, next - now));
      if (lane === "chat" && wait > 2_000) throw new GeminiError(true, wait);
      await sleep(wait, undefined, { signal });
    }

    const deadline = AbortSignal.any([signal, AbortSignal.timeout(config.GEMINI_TIMEOUT_MS)]);
    let retryAfterMs = 0;
    let text: string;
    try {
      const result = await client.models.generateContent({
        model: config.GEMINI_MODEL,
        contents: [{ role: "user", parts }],
        config: {
          systemInstruction: instructions,
          abortSignal: deadline,
          maxOutputTokens,
          responseMimeType: "application/json",
          responseJsonSchema: z.toJSONSchema(schema),
          automaticFunctionCalling: { disable: true },
          httpOptions: {
            retryOptions: { attempts: 1 },
            fetch: async (input, init) => {
              const response = await fetch(input, { ...init, signal: deadline, redirect: "error" });
              retryAfterMs = retryAfter(response.headers.get("retry-after"));
              if (retryAfterMs && (response.status === 429 || response.status === 503)) {
                backoffUntil = Math.max(backoffUntil, Date.now() + retryAfterMs);
              }
              return response;
            },
          },
        },
      });
      text = result.text ?? "";
    } catch (error) {
      signal.throwIfAborted();
      const status = error instanceof ApiError ? error.status : 0;
      throw new GeminiError(status === 0 || status === 408 || status === 429 || status >= 500, retryAfterMs);
    }
    return schema.parse(JSON.parse(text.length <= 100_000 ? text : ""));
  };
}
