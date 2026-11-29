// SQLite setup for the standalone Spin & Win server.
// Uses Node's built-in node:sqlite (Node >= 22.5) — no external packages.
// Applies the drizzle migrations in order, once each, tracked in _migrations.

import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

export function sha256Hex(input) {
  return crypto.createHash("sha256").update(input, "utf8").digest("hex");
}

export function randomSalt() {
  return crypto.randomBytes(16).toString("hex");
}

// A fresh one-time admin setup code (16 chars, unambiguous alphabet).
export function randomSetupCode() {
  const alphabet = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
  const bytes = crypto.randomBytes(16);
  return Array.from(bytes, (b) => alphabet[b % alphabet.length]).join("");
}

export function initDb(dbPath, migrationsDir) {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec(
    "CREATE TABLE IF NOT EXISTS _migrations (filename TEXT PRIMARY KEY, applied_at INTEGER NOT NULL)",
  );
  const files = fs
    .readdirSync(migrationsDir)
    .filter((f) => f.endsWith(".sql"))
    .sort();
  const applied = new Set(
    db.prepare("SELECT filename FROM _migrations").all().map((r) => r.filename),
  );
  for (const file of files) {
    if (applied.has(file)) continue;
    const sql = fs.readFileSync(path.join(migrationsDir, file), "utf8");
    const statements = sql
      .split("--> statement-breakpoint")
      .map((s) => s.trim())
      .filter(Boolean);
    db.exec("BEGIN IMMEDIATE");
    try {
      for (const st of statements) db.exec(st);
      db.prepare("INSERT INTO _migrations (filename, applied_at) VALUES (?, ?)").run(
        file,
        Date.now(),
      );
      db.exec("COMMIT");
    } catch (e) {
      try {
        db.exec("ROLLBACK");
      } catch {
        /* already rolled back */
      }
      throw new Error(`Migration ${file} failed: ${e.message}`);
    }
  }
  return db;
}
