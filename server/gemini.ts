import { ApiError, GoogleGenAI, type Part } from "@google/genai";
import { z } from "zod";
import type { Config } from "./config";

export class GeminiError extends Error {
  constructor(readonly retry: boolean, readonly retryAfterMs = 0) {
    super("Gemini request failed");
  }
}

export type GenerateJson = <Schema extends z.ZodType>(request: {
  instructions: string;
  parts: Part[];
  schema: Schema;
  maxOutputTokens: number;
  signal: AbortSignal;
}) => Promise<z.output<Schema>>;

function retryAfter(header: string | null) {
  if (!header) return 0;
  const delay = /^\d+$/u.test(header) ? Number(header) * 1_000 : Date.parse(header) - Date.now();
  return Number.isFinite(delay) && delay > 0 && delay < 8.64e15 - Date.now() ? delay : 0;
}

export function createGemini(config: Config): GenerateJson {
  const client = new GoogleGenAI({ apiKey: config.GEMINI_API_KEY, vertexai: false });

  return async ({ instructions, parts, schema, maxOutputTokens, signal }) => {
    signal.throwIfAborted();
    let retryAfterMs = 0;
    let text: string;
    try {
      const result = await client.models.generateContent({
        model: config.GEMINI_MODEL,
        contents: [{ role: "user", parts }],
        config: {
          systemInstruction: instructions,
          abortSignal: signal,
          maxOutputTokens,
          responseMimeType: "application/json",
          responseJsonSchema: z.toJSONSchema(schema),
          automaticFunctionCalling: { disable: true },
          httpOptions: {
            retryOptions: { attempts: 1 },
            fetch: async (input, init) => {
              const response = await fetch(input, { ...init, signal, redirect: "error" });
              retryAfterMs = retryAfter(response.headers.get("retry-after"));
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
