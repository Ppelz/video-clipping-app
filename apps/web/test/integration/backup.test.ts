/** Backup and restore scripts against the real database. */
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

const root = path.resolve(__dirname, "../../../..");
const dir = mkdtempSync(path.join(tmpdir(), "backup-test-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const run = (script: string, args: string[], env: Record<string, string>) =>
  spawnSync("bash", [path.join(root, "infrastructure/backup", script), ...args], {
    env: { PATH: process.env.PATH!, ...env } as unknown as NodeJS.ProcessEnv,
    encoding: "utf8",
  });

const database = process.env.DATABASE_URL!;
const admin = `${database.replace(/\/[^/?]+(\?.*)?$/, "/postgres")}`;

describe("pg-backup.sh", () => {
  it("writes a checksummed dump and prunes old ones", () => {
    const old = path.join(dir, "clipping-20200101T000000Z.dump");
    writeFileSync(old, "old");
    writeFileSync(`${old}.sha256`, "old");
    const longAgo = new Date(Date.now() - 40 * 86_400_000);
    utimesSync(old, longAgo, longAgo);
    utimesSync(`${old}.sha256`, longAgo, longAgo);

    const result = run("pg-backup.sh", [], { DATABASE_URL: database, BACKUP_DIR: dir });
    expect(result.status, result.stderr).toBe(0);
    const files = readdirSync(dir);
    expect(files.filter((f) => f.endsWith(".dump"))).toHaveLength(1);
    expect(files.some((f) => f.endsWith(".sha256"))).toBe(true);
    expect(existsSync(old)).toBe(false);
    expect(files.some((f) => f.endsWith(".partial"))).toBe(false);
  });

  it("fails without leaving a partial file when the database is unreachable", () => {
    const other = mkdtempSync(path.join(tmpdir(), "backup-fail-"));
    const result = run("pg-backup.sh", [], {
      DATABASE_URL: "postgresql://nobody:x@127.0.0.1:1/none",
      BACKUP_DIR: other,
    });
    expect(result.status).not.toBe(0);
    expect(readdirSync(other)).toEqual([]);
    rmSync(other, { recursive: true });
  });

  it("refuses to run without its settings", () => {
    expect(run("pg-backup.sh", [], { BACKUP_DIR: dir }).status).toBe(2);
    expect(run("pg-backup.sh", [], { DATABASE_URL: database }).status).toBe(2);
    expect(run("pg-backup.sh", [], { DATABASE_URL: database, BACKUP_DIR: dir, BACKUP_RETENTION_DAYS: "0" }).status).toBe(2);
  });
});

describe("pg-restore-test.sh", () => {
  const latest = () => path.join(dir, readdirSync(dir).filter((f) => f.endsWith(".dump")).sort().at(-1)!);

  it("restores the newest backup into a throwaway database and drops it", () => {
    const result = run("pg-restore-test.sh", [latest()], { ADMIN_DATABASE_URL: admin });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toMatch(/Checksum OK[\s\S]*Restore OK: \d+ tables, \d+ migrations/);
    const left = spawnSync("psql", [admin, "-Atc", "SELECT datname FROM pg_database WHERE datname LIKE 'clipping_restore_test_%'"], { encoding: "utf8" });
    expect(left.stdout.trim()).toBe("");
  });

  it("rejects a dump whose checksum no longer matches", () => {
    const copy = path.join(dir, "clipping-20990101T000000Z.dump");
    writeFileSync(copy, "corrupted");
    writeFileSync(`${copy}.sha256`, `${"0".repeat(64)}  ${path.basename(copy)}\n`);
    const result = run("pg-restore-test.sh", [copy], { ADMIN_DATABASE_URL: admin });
    expect(result.status).not.toBe(0);
    expect(result.stdout).not.toContain("Restore OK");
  });
});
