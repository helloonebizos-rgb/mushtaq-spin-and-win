// Generate (or replace) the one-time admin setup code for the Spin & Win game.
//
// Usage:
//   npm run generate-setup-code -- --db ./data/spin-and-win.db
//   node scripts/generate-setup-code.js --db /path/to/db.sqlite --code MYCODE123
//
// What it does: replaces the admin_setup row (id = 1) with a salted
// SHA-256 hash of the new code, exactly like migration 0004 does.
// The code is printed ONCE — give it to the owner privately.
// It is never written to any file by this script.
//
// When to use it: only if the owner has lost the original setup code.
// If the admin PIN is already set, a setup code does nothing (the PIN
// is the only way in), and this script refuses to run.

import path from "node:path";
import { fileURLToPath } from "node:url";
import { initDb, sha256Hex, randomSalt, randomSetupCode } from "../db.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(__dirname, "..");

function argValue(name) {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : null;
}

const dbPath =
  argValue("--db") ||
  process.env.DATABASE_PATH ||
  path.join(root, "data", "spin-and-win.db");
const code = (argValue("--code") || randomSetupCode()).toUpperCase();

if (code.length < 8 || code.length > 40) {
  console.error("Setup code must be 8–40 characters.");
  process.exit(1);
}

const db = initDb(dbPath, path.join(root, "migrations"));
const pinSet = db.prepare("SELECT id FROM admin_auth LIMIT 1").get();
if (pinSet) {
  console.error(
    "The admin PIN is already set. A setup code cannot change it — use the existing PIN.",
  );
  process.exit(1);
}

const salt = randomSalt();
db.prepare(
  "INSERT INTO admin_setup (id, code_hash, salt) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET code_hash = excluded.code_hash, salt = excluded.salt",
).run(sha256Hex(`${salt}:${code}`), salt);
db.close();

console.log("New one-time admin setup code (give it to the owner privately, once):");
console.log(code);
console.log("Database:", dbPath);
