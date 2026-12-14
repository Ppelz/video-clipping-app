import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { defineConfig } from "prisma/config";

const rootEnv = fileURLToPath(new URL("../../.env", import.meta.url));
// Variables already present in the environment take precedence over the file.
if (existsSync(rootEnv)) process.loadEnvFile(rootEnv);

export default defineConfig({
  schema: "prisma/schema.prisma",
  migrations: { path: "prisma/migrations" },
  // Left undefined for `prisma generate`, which needs no database. Migrations use
  // DIRECT_DATABASE_URL when it is set: they need a direct connection, not a transaction pooler.
  datasource: { url: process.env.DIRECT_DATABASE_URL || process.env.DATABASE_URL },
});
