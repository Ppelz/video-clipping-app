// Creates .env from .env.example with random local secrets. Never overwrites.
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = new URL("../", import.meta.url);
const target = fileURLToPath(new URL(".env", root));

if (existsSync(target)) {
  console.log(".env already exists; leaving it unchanged.");
} else {
  const postgres = randomBytes(24).toString("hex");
  const redis = randomBytes(24).toString("hex");
  const content = readFileSync(new URL(".env.example", root), "utf8")
    .replace("POSTGRES_PASSWORD=__GENERATE__", `POSTGRES_PASSWORD=${postgres}`)
    .replace("REDIS_PASSWORD=__GENERATE__", `REDIS_PASSWORD=${redis}`)
    .replace("__GENERATE_POSTGRES__", postgres)
    .replace("__GENERATE_REDIS__", redis)
    // The formats Garage requires for imported keys.
    .replace("__GENERATE_S3_KEY__", `GK${randomBytes(12).toString("hex")}`)
    .replace("__GENERATE_S3_SECRET__", randomBytes(32).toString("hex"))
    .replace("__GENERATE_GARAGE__", randomBytes(32).toString("hex"));
  writeFileSync(target, content, { mode: 0o600 });
  console.log("Created .env with random local secrets.");
}
