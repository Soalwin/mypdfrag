import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import type { Config } from "./config";
import type { Database } from "./db";
import * as schema from "./db/auth-schema";
import { userState } from "./db/schema";

export function createAuth(db: Database, config: Config) {
  return betterAuth({
    database: drizzleAdapter(db, { provider: "pg", schema }),
    baseURL: config.BETTER_AUTH_URL,
    secret: config.BETTER_AUTH_SECRET,
    trustedOrigins: [config.BETTER_AUTH_URL],
    emailAndPassword: { enabled: true },
    advanced: {
      useSecureCookies: config.BETTER_AUTH_URL.startsWith("https://"),
      defaultCookieAttributes: { httpOnly: true, sameSite: "lax" },
    },
    logger: { disabled: true },
    databaseHooks: {
      user: {
        create: {
          after: async ({ id }) => {
            await db.insert(userState).values({ userId: id }).onConflictDoNothing();
          },
        },
      },
    },
  });
}
