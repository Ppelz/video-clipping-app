// Checks a filled-in web env file against the same rules the app enforces at startup, plus the
// production checks, before anything is deployed.
//
//   pnpm env:check-production infrastructure/env/web.env
//
// Prints variable names and reasons only, never values. Exit code 1 when anything is wrong.
import { readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { pathToFileURL } from "node:url";

const file = process.argv[2];
if (!file) {
  console.error("Usage: pnpm env:check-production <path to web env file>");
  process.exit(2);
}
const values = parseEnv(readFileSync(file, "utf8"));
const root = new URL("../apps/web/src/server/", pathToFileURL(import.meta.filename));
const { parseEnv: parseWebEnv } = await import(new URL("env.ts", root));
const { productionIssues } = await import(new URL("production-checks.ts", root));

let failed = false;
const report = (level, message) => {
  if (level === "error") failed = true;
  console.log(`${level === "error" ? "ERROR  " : "warning"} ${message}`);
};

const placeholders = Object.entries(values)
  .filter(([, value]) => /__[A-Z_]+__/.test(value))
  .map(([name]) => name);
for (const name of placeholders) report("error", `${name} still has a placeholder value`);

let env;
try {
  env = parseWebEnv(values);
} catch (error) {
  for (const line of error.message.split("\n").slice(1)) report("error", line.trim().replace(/^- /, ""));
}
if (env) {
  if (env.APP_ENV !== "production") report("error", "APP_ENV must be production");
  for (const issue of productionIssues(env, values)) report(issue.level, issue.message);
}
console.log(failed ? "\nNot ready for production." : "\nNo blocking problems found (warnings are advice).");
process.exit(failed ? 1 : 0);
