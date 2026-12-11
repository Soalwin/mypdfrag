import { z } from "zod";

const configSchema = z.object({
  BETTER_AUTH_SECRET: z.string().min(32),
  BETTER_AUTH_URL: z.url({ protocol: /^https?$/ }).default("http://localhost:3000")
    .refine((value) => new URL(value).origin === value),
  EXPRESS_PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  DATA_DIR: z.string().min(1).default("./data"),
  GEMINI_API_KEY: z.string().trim().min(1),
  GEMINI_MODEL: z.string().regex(/^gemini-[a-z0-9.-]+$/),
});

export type Config = z.infer<typeof configSchema>;

export function readConfig(): Config {
  const parsed = configSchema.safeParse(process.env);
  if (!parsed.success) {
    const fields = parsed.error.issues.map((issue) => issue.path.join(".")).join(", ");
    throw new Error(`Missing or invalid configuration: ${fields}`);
  }
  return parsed.data;
}
