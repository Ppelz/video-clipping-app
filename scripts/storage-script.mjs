// Runs a script from apps/web/scripts with the repository's root .env loaded.
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

const envFile = fileURLToPath(new URL("../.env", import.meta.url));
if (existsSync(envFile)) process.loadEnvFile(envFile);

const [name] = process.argv.splice(2, 1);
await import(new URL(`../apps/web/scripts/${name}.mjs`, import.meta.url).href);
