// Mushtaq & Sons Spin & Win — standalone server.
// Plain Node.js (no framework, no external dependencies).
// Serves the prebuilt frontend from ./public and implements the
// POST ./actions API against a local SQLite database (node:sqlite).
//
// API envelope (what the prebuilt frontend expects):
//   request:  POST /actions  { "action": "<name>", "args": { ... } }
//   success:  HTTP 200  { "ok": true, "data": { ... } }
//   failure:  HTTP 400  { "error": "<plain English message>" }
// The client shows the error message text to the player, so every
// thrown message below is user-facing and must stay plain English.

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { initDb, sha256Hex, randomSalt } from "./db.js";
import { CATALOG } from "./catalog.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 3000);
const DB_PATH =
  process.env.DATABASE_PATH || path.join(__dirname, "data", "spin-and-win.db");
const PUBLIC_DIR = path.join(__dirname, "public");
const MIGRATIONS_DIR = path.join(__dirname, "migrations");

const ROUND_SIZE = 1000;
const BLOCK_SIZE = 100;
const SPIN_PRICE_RS = 100;
const MAX_BODY_BYTES = 64 * 1024;

const db = initDb(DB_PATH, MIGRATIONS_DIR);

const randInt = (min, max) => min + Math.floor(Math.random() * (max - min + 1));
const pick = (arr) => arr[randInt(0, arr.length - 1)];

function hashSecret(secret, salt) {
  return sha256Hex(`${salt}:${secret}`);
}

// Run fn inside one SQLite transaction (single connection, synchronous,
// so no other request can interleave while it runs).
function tx(fn) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const out = fn();
    db.exec("COMMIT");
    return out;
  } catch (e) {
    try {
      db.exec("ROLLBACK");
    } catch {
      /* already rolled back */
    }
    throw e;
  }
}

// --- Validation helpers (same limits as the reference implementation) ---
function checkStr(value, min, max, message) {
  const s = typeof value === "string" ? value.trim() : "";
  if (s.length < min || s.length > max) throw new Error(message);
  return s;
}
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// --- Controlled winner system state ---------------------------------------
function loadState() {
  const row = db.prepare("SELECT * FROM campaign_state WHERE id = 1").get();
  if (row) return row;
  const fresh = {
    id: 1,
    round_number: 1,
    spins_in_round: 0,
    product_win_spin: randInt(501, ROUND_SIZE),
    bonus_spin_in_block: randInt(1, BLOCK_SIZE),
    bonus_kind: pick(["diamond", "freespin"]),
    force_next: null,
    tid_verification: "manual",
  };
  try {
    db.prepare(
      "INSERT INTO campaign_state (id, round_number, spins_in_round, product_win_spin, bonus_spin_in_block, bonus_kind, force_next, tid_verification) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(
      fresh.id,
      fresh.round_number,
      fresh.spins_in_round,
      fresh.product_win_spin,
      fresh.bonus_spin_in_block,
      fresh.bonus_kind,
      fresh.force_next,
      fresh.tid_verification,
    );
    return fresh;
  } catch {
    // Two first-ever requests raced to create the state row — read it back.
    const again = db.prepare("SELECT * FROM campaign_state WHERE id = 1").get();
    if (again) return again;
    throw new Error("The game is starting up — please try again in a moment.");
  }
}

function decideSymbols(result) {
  if (result === "product_win") {
    const p = pick(CATALOG);
    // Guard only so a spin can never crash server-side even if catalog
    // data were ever broken — it degrades to a Diamond bonus.
    if (!p) {
      return { symbols: ["diamond", "diamond", "diamond"], prizeId: null, prizeName: null, freeSpins: 1 };
    }
    return { symbols: [p.id, p.id, p.id], prizeId: p.id, prizeName: p.name, freeSpins: 0 };
  }
  if (result === "bonus_diamond") {
    return { symbols: ["diamond", "diamond", "diamond"], prizeId: null, prizeName: null, freeSpins: 1 };
  }
  if (result === "bonus_freespin") {
    return { symbols: ["freespin", "freespin", "freespin"], prizeId: null, prizeName: null, freeSpins: 3 };
  }
  if (result === "near_miss") {
    const a = pick(CATALOG);
    let b = pick(CATALOG);
    while (b.id === a.id) b = pick(CATALOG);
    const pairPos = randInt(0, 2);
    const symbols = [a.id, a.id, a.id];
    symbols[pairPos] = b.id;
    return { symbols, prizeId: null, prizeName: null, freeSpins: 0 };
  }
  // miss: three different products
  const chosen = [];
  while (chosen.length < 3) {
    const p = pick(CATALOG);
    if (!chosen.includes(p.id)) chosen.push(p.id);
  }
  return { symbols: chosen, prizeId: null, prizeName: null, freeSpins: 0 };
}

// --- Owner admin PIN gate ---------------------------------------------------
function requireAdmin(pin) {
  const auth = db.prepare("SELECT * FROM admin_auth WHERE id = 1").get();
  if (!auth) {
    throw new Error("Admin PIN is not set yet — set the PIN with the owner setup code first.");
  }
  const now = Date.now();
  if (auth.locked_until && auth.locked_until > now) {
    const mins = Math.ceil((auth.locked_until - now) / 60000);
    throw new Error(`Too many wrong attempts — admin is locked for ${mins} minutes.`);
  }
  if (hashSecret(pin, auth.salt) !== auth.pin_hash) {
    const attempts = auth.failed_attempts + 1;
    const lock = attempts >= 5;
    db.prepare("UPDATE admin_auth SET failed_attempts = ?, locked_until = ? WHERE id = 1").run(
      lock ? 0 : attempts,
      lock ? now + 10 * 60 * 1000 : null,
    );
    throw new Error(
      lock
        ? "5 wrong attempts — admin is locked for 10 minutes."
        : "Wrong admin PIN — access denied.",
    );
  }
  if (auth.failed_attempts !== 0 || auth.locked_until) {
    db.prepare("UPDATE admin_auth SET failed_attempts = 0, locked_until = NULL WHERE id = 1").run();
  }
}

// --- Row mappers (DB snake_case -> API shape; created_at ms -> ISO) --------
function toPaymentAttemptRow(r) {
  return {
    id: r.id,
    player_name: r.player_name,
    whatsapp: r.whatsapp,
    email: r.email,
    address: r.address,
    easypaisa_tid: r.easypaisa_tid,
    status: r.status,
    created_at: new Date(r.created_at).toISOString(),
  };
}

function toSpinRow(r) {
  return {
    id: r.id,
    round_number: r.round_number,
    spin_number: r.spin_number,
    player_name: r.player_name,
    whatsapp: r.whatsapp,
    email: r.email,
    address: r.address,
    easypaisa_tid: r.easypaisa_tid,
    is_free_spin: r.is_free_spin === 1,
    result: r.result,
    symbols: JSON.parse(r.symbols),
    prize_product_name: r.prize_product_name,
    free_spins_awarded: r.free_spins_awarded,
    created_at: new Date(r.created_at).toISOString(),
  };
}

// --- Public (player) actions ------------------------------------------------

function getState() {
  loadState();
  const rows = db
    .prepare(
      "SELECT * FROM spins WHERE result IN ('product_win','bonus_diamond','bonus_freespin') ORDER BY id DESC LIMIT 8",
    )
    .all();
  return {
    recent_winners: rows.map((r) => ({
      player_name: r.player_name,
      prize:
        r.result === "product_win"
          ? (r.prize_product_name ?? "Product")
          : r.result === "bonus_diamond"
            ? "3 Diamond — 1 Free Spin"
            : "3 Free Spins",
      kind: r.result,
      created_at: new Date(r.created_at).toISOString(),
    })),
  };
}

function checkFreeSpins(args) {
  const whatsapp = checkStr(args.whatsapp, 7, 20, "Please enter a valid WhatsApp number.");
  const row = db
    .prepare("SELECT balance FROM free_spin_credits WHERE whatsapp = ?")
    .get(whatsapp);
  return { balance: row ? row.balance : 0 };
}

function checkPaymentStatus(args) {
  const whatsapp = checkStr(args.whatsapp, 10, 20, "Please enter a valid WhatsApp number.");
  const rawTid = typeof args.easypaisa_tid === "string" ? args.easypaisa_tid.trim() : "";
  if (rawTid.length > 40) throw new Error("Invalid Transaction ID.");
  const tid = rawTid.replace(/[\s-]/g, "");
  if (!/^\d{11}$/.test(tid)) return { status: "none" };
  const attempt = db
    .prepare("SELECT * FROM payment_attempts WHERE easypaisa_tid = ?")
    .get(tid);
  // A TID's status is only revealed to the WhatsApp number that submitted it.
  if (attempt && attempt.whatsapp === whatsapp) {
    if (attempt.status === "pending" || attempt.status === "verified") {
      const used = db
        .prepare("SELECT id FROM spins WHERE easypaisa_tid = ? LIMIT 1")
        .get(tid);
      if (used) return { status: "used" };
    }
    return { status: attempt.status };
  }
  if (!attempt) {
    // No verification row (e.g. auto mode): a played spin means it was used.
    const used = db
      .prepare("SELECT id FROM spins WHERE easypaisa_tid = ? LIMIT 1")
      .get(tid);
    if (used) return { status: "used" };
  }
  return { status: "none" };
}

function spin(args) {
  const playerName = checkStr(
    args.player_name,
    2,
    60,
    "Please enter your full name (2–60 characters).",
  );
  const whatsapp = checkStr(args.whatsapp, 10, 20, "Please enter a valid WhatsApp number.");
  const email = typeof args.email === "string" ? args.email.trim() : "";
  if (!EMAIL_RE.test(email) || email.length > 120) {
    throw new Error("Please enter a valid email address.");
  }
  const address = checkStr(
    args.address,
    8,
    300,
    "Please enter your full address (at least 8 characters).",
  );
  const useFreeSpin = args.use_free_spin === undefined ? false : args.use_free_spin;
  if (typeof useFreeSpin !== "boolean") {
    throw new Error("Invalid request — please try again.");
  }
  let tidRaw = "";
  if (args.easypaisa_tid !== undefined && args.easypaisa_tid !== null) {
    if (typeof args.easypaisa_tid !== "string") throw new Error("Invalid Transaction ID.");
    tidRaw = args.easypaisa_tid.trim();
    if (tidRaw.length > 40) throw new Error("Invalid Transaction ID.");
  }
  return tx(() => spinInTx({ playerName, whatsapp, email, address, tidRaw, useFreeSpin }));
}

function spinInTx({ playerName, whatsapp, email, address, tidRaw, useFreeSpin }) {
  const state = loadState();
  const creditRow = db
    .prepare("SELECT * FROM free_spin_credits WHERE whatsapp = ?")
    .get(whatsapp);
  let tid = null;
  let verifiedAttemptId = null;

  if (useFreeSpin) {
    if (!creditRow || creditRow.balance < 1) {
      throw new Error(
        "This number has no free spin available. Please send Rs 100 on Easypaisa first, then play.",
      );
    }
  } else {
    tid = tidRaw.replace(/[\s-]/g, "");
    if (!/^\d{11}$/.test(tid)) {
      throw new Error(
        "Invalid Easypaisa Transaction ID — enter the 11-digit Transaction ID from the payment SMS. A wrong or incomplete TID will not play a spin.",
      );
    }
    // One TID = one spin, ever.
    const used = db.prepare("SELECT id FROM spins WHERE easypaisa_tid = ? LIMIT 1").get(tid);
    if (used) {
      throw new Error(
        "This Transaction ID has already been used — each TID gives only ONE spin. Please make a new payment and enter its new TID.",
      );
    }
    if (state.tid_verification === "manual") {
      const attempt = db
        .prepare("SELECT * FROM payment_attempts WHERE easypaisa_tid = ?")
        .get(tid);
      if (attempt && attempt.whatsapp !== whatsapp) {
        throw new Error(
          "This Transaction ID was submitted with a different WhatsApp number. Please enter the same WhatsApp number you used when you submitted the payment, or make a new payment and use its new TID.",
        );
      }
      if (!attempt) {
        // First sight of this TID: record it for the owner, then wait.
        // A normal waiting state, NOT an error.
        db.prepare(
          "INSERT INTO payment_attempts (player_name, whatsapp, email, address, easypaisa_tid, status, created_at) VALUES (?, ?, ?, ?, ?, 'pending', ?)",
        ).run(playerName, whatsapp, email, address, tid, Date.now());
        return {
          result: "payment_pending",
          symbols: [],
          prize_product_name: null,
          free_spins_awarded: 0,
          free_spin_balance: creditRow ? creditRow.balance : 0,
          spin_number: 0,
          round_number: state.round_number,
          spins_left_in_round: ROUND_SIZE - state.spins_in_round,
        };
      }
      if (attempt.status === "used") {
        throw new Error(
          "This Transaction ID has already been used — each TID gives only ONE spin. Please make a new payment and enter its new TID.",
        );
      }
      if (attempt.status === "rejected") {
        throw new Error(
          "Your payment could not be verified — we did not receive an Rs 100 payment for this TID. Please check your payment and enter the correct TID, or make a new payment and use its new TID.",
        );
      }
      if (attempt.status === "pending") {
        return {
          result: "payment_pending",
          symbols: [],
          prize_product_name: null,
          free_spins_awarded: 0,
          free_spin_balance: creditRow ? creditRow.balance : 0,
          spin_number: 0,
          round_number: state.round_number,
          spins_left_in_round: ROUND_SIZE - state.spins_in_round,
        };
      }
      verifiedAttemptId = attempt.id;
    }
  }

  const spinNumber = state.spins_in_round + 1;
  const offsetInBlock = ((spinNumber - 1) % BLOCK_SIZE) + 1;

  // Decide the outcome (controlled winner system).
  let result;
  if (state.force_next === "product") result = "product_win";
  else if (state.force_next === "bonus_diamond") result = "bonus_diamond";
  else if (state.force_next === "bonus_freespin") result = "bonus_freespin";
  else if (spinNumber === state.product_win_spin) result = "product_win";
  else if (offsetInBlock === state.bonus_spin_in_block) {
    result = state.bonus_kind === "diamond" ? "bonus_diamond" : "bonus_freespin";
  } else {
    result = Math.random() < 0.45 ? "near_miss" : "miss";
  }

  const decided = decideSymbols(result);

  const roundEnded = result === "product_win" || spinNumber >= ROUND_SIZE;
  const blockEnded = offsetInBlock === BLOCK_SIZE || roundEnded;
  const nextState = {
    round_number: roundEnded ? state.round_number + 1 : state.round_number,
    spins_in_round: roundEnded ? 0 : spinNumber,
    product_win_spin: roundEnded ? randInt(501, ROUND_SIZE) : state.product_win_spin,
    bonus_spin_in_block: blockEnded ? randInt(1, BLOCK_SIZE) : state.bonus_spin_in_block,
    bonus_kind: blockEnded ? pick(["diamond", "freespin"]) : state.bonus_kind,
    force_next: null,
  };

  const prevBalance = creditRow ? creditRow.balance : 0;
  const newBalance = prevBalance - (useFreeSpin ? 1 : 0) + decided.freeSpins;

  db.prepare(
    "INSERT INTO spins (round_number, spin_number, player_name, whatsapp, email, address, easypaisa_tid, is_free_spin, result, symbols, prize_product_id, prize_product_name, free_spins_awarded, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(
    state.round_number,
    spinNumber,
    playerName,
    whatsapp,
    email,
    address,
    useFreeSpin ? null : tid,
    useFreeSpin ? 1 : 0,
    result,
    JSON.stringify(decided.symbols),
    decided.prizeId,
    decided.prizeName,
    decided.freeSpins,
    Date.now(),
  );
  db.prepare(
    "UPDATE campaign_state SET round_number = ?, spins_in_round = ?, product_win_spin = ?, bonus_spin_in_block = ?, bonus_kind = ?, force_next = ? WHERE id = 1",
  ).run(
    nextState.round_number,
    nextState.spins_in_round,
    nextState.product_win_spin,
    nextState.bonus_spin_in_block,
    nextState.bonus_kind,
    nextState.force_next,
  );
  if (useFreeSpin || decided.freeSpins > 0) {
    db.prepare(
      "INSERT INTO free_spin_credits (whatsapp, player_name, balance) VALUES (?, ?, ?) ON CONFLICT(whatsapp) DO UPDATE SET balance = excluded.balance, player_name = excluded.player_name",
    ).run(whatsapp, playerName, newBalance);
  }
  if (verifiedAttemptId !== null) {
    db.prepare("UPDATE payment_attempts SET status = 'used' WHERE id = ?").run(
      verifiedAttemptId,
    );
  }

  return {
    result,
    symbols: decided.symbols,
    prize_product_name: decided.prizeName,
    free_spins_awarded: decided.freeSpins,
    free_spin_balance: newBalance,
    spin_number: spinNumber,
    round_number: state.round_number,
    spins_left_in_round: roundEnded ? ROUND_SIZE : ROUND_SIZE - spinNumber,
  };
}

// --- Owner (admin) actions --------------------------------------------------

function adminStatus() {
  const row = db.prepare("SELECT id FROM admin_auth LIMIT 1").get();
  return { pin_set: !!row };
}

function adminSetupPin(args) {
  const setupCode = checkStr(args.setup_code, 8, 40, "Please enter the setup code.");
  const pin = checkStr(args.pin, 6, 12, "Your PIN must be 6–12 characters.");
  return tx(() => {
    const existing = db.prepare("SELECT id FROM admin_auth LIMIT 1").get();
    if (existing) throw new Error("Admin PIN is already set.");
    const setup = db.prepare("SELECT * FROM admin_setup WHERE id = 1").get();
    if (!setup) throw new Error("Setup code is not available — please contact the owner.");
    if (hashSecret(setupCode.toUpperCase(), setup.salt) !== setup.code_hash) {
      throw new Error("Wrong setup code — the PIN cannot be set.");
    }
    const salt = randomSalt();
    db.prepare(
      "INSERT INTO admin_auth (id, pin_hash, salt, failed_attempts, locked_until) VALUES (1, ?, ?, 0, NULL)",
    ).run(hashSecret(pin, salt), salt);
    db.prepare("DELETE FROM admin_setup").run();
    return { ok: true };
  });
}

function adminData(args) {
  const pin = checkStr(args.pin, 1, 12, "Please enter the admin PIN.");
  const limit = args.limit === undefined ? 100 : args.limit;
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
    throw new Error("Invalid limit — must be between 1 and 200.");
  }
  requireAdmin(pin);
  const state = loadState();
  const rows = db.prepare("SELECT * FROM spins ORDER BY id DESC LIMIT ?").all(limit);
  const totals = db
    .prepare(
      "SELECT count(*) AS total, COALESCE(sum(case when is_free_spin = 0 then 1 else 0 end), 0) AS paid FROM spins",
    )
    .get();
  const creditTotals = db
    .prepare("SELECT COALESCE(sum(balance), 0) AS s FROM free_spin_credits")
    .get();
  const pendingRows = db
    .prepare("SELECT * FROM payment_attempts WHERE status = 'pending' ORDER BY id DESC LIMIT 50")
    .all();
  const blockStart = Math.floor(state.spins_in_round / BLOCK_SIZE) * BLOCK_SIZE;
  const mapped = rows.map(toSpinRow);
  const total = totals.total ?? 0;
  const paid = totals.paid ?? 0;
  return {
    round_number: state.round_number,
    spins_in_round: state.spins_in_round,
    round_size: ROUND_SIZE,
    total_spins: total,
    paid_spins: paid,
    collected_rs: paid * SPIN_PRICE_RS,
    product_win_spin: state.product_win_spin,
    next_bonus_spin: blockStart + state.bonus_spin_in_block,
    next_bonus_kind: state.bonus_kind,
    force_next: state.force_next,
    outstanding_free_spins: creditTotals.s ?? 0,
    tid_verification: state.tid_verification,
    pending_payments: pendingRows.map(toPaymentAttemptRow),
    entries: mapped,
    winners: mapped.filter((r) => r.result !== "miss" && r.result !== "near_miss"),
  };
}

function adminControl(args) {
  const pin = checkStr(args.pin, 1, 12, "Please enter the admin PIN.");
  const control = args.control;
  const allowed = [
    "force_product",
    "force_bonus_diamond",
    "force_bonus_freespin",
    "clear_force",
    "reset_all",
    "tid_mode_manual",
    "tid_mode_auto",
  ];
  if (!allowed.includes(control)) throw new Error("Unknown control.");
  requireAdmin(pin);
  loadState();
  if (control === "reset_all") {
    tx(() => {
      db.prepare("DELETE FROM spins").run();
      db.prepare("DELETE FROM free_spin_credits").run();
      db.prepare("DELETE FROM payment_attempts").run();
      db.prepare(
        "UPDATE campaign_state SET round_number = 1, spins_in_round = 0, product_win_spin = ?, bonus_spin_in_block = ?, bonus_kind = ?, force_next = NULL WHERE id = 1",
      ).run(randInt(501, ROUND_SIZE), randInt(1, BLOCK_SIZE), pick(["diamond", "freespin"]));
    });
  } else if (control === "tid_mode_manual" || control === "tid_mode_auto") {
    db.prepare("UPDATE campaign_state SET tid_verification = ? WHERE id = 1").run(
      control === "tid_mode_manual" ? "manual" : "auto",
    );
  } else {
    const force =
      control === "force_product"
        ? "product"
        : control === "force_bonus_diamond"
          ? "bonus_diamond"
          : control === "force_bonus_freespin"
            ? "bonus_freespin"
            : null;
    db.prepare("UPDATE campaign_state SET force_next = ? WHERE id = 1").run(force);
  }
  return { ok: true };
}

function adminVerifyPayment(args) {
  const pin = checkStr(args.pin, 1, 12, "Please enter the admin PIN.");
  const attemptId = args.attempt_id;
  if (!Number.isInteger(attemptId) || attemptId < 1) {
    throw new Error("Invalid payment entry.");
  }
  requireAdmin(pin);
  const attempt = db
    .prepare("SELECT * FROM payment_attempts WHERE id = ?")
    .get(attemptId);
  if (!attempt) {
    throw new Error("This payment entry was not found — please refresh the list.");
  }
  if (attempt.status === "used") {
    throw new Error("This TID has already been used — a spin was already played with it.");
  }
  if (attempt.status === "pending") {
    db.prepare("UPDATE payment_attempts SET status = 'verified' WHERE id = ?").run(attempt.id);
  }
  return { ok: true };
}

function adminPendingPayments(args) {
  const pin = checkStr(args.pin, 1, 12, "Please enter the admin PIN.");
  requireAdmin(pin);
  const state = loadState();
  const pendingRows = db
    .prepare("SELECT * FROM payment_attempts WHERE status = 'pending' ORDER BY id DESC LIMIT 50")
    .all();
  return {
    pending: pendingRows.map(toPaymentAttemptRow),
    tid_verification: state.tid_verification,
  };
}

function adminRejectPayment(args) {
  const pin = checkStr(args.pin, 1, 12, "Please enter the admin PIN.");
  const attemptId = args.attempt_id;
  if (!Number.isInteger(attemptId) || attemptId < 1) {
    throw new Error("Invalid payment entry.");
  }
  requireAdmin(pin);
  const attempt = db
    .prepare("SELECT * FROM payment_attempts WHERE id = ?")
    .get(attemptId);
  if (!attempt) {
    throw new Error("This payment entry was not found — please refresh the list.");
  }
  if (attempt.status === "used") {
    throw new Error("This TID has already been used for a spin — it cannot be rejected.");
  }
  if (attempt.status === "verified") {
    throw new Error("This payment is already verified — it cannot be rejected.");
  }
  if (attempt.status === "pending") {
    db.prepare("UPDATE payment_attempts SET status = 'rejected' WHERE id = ?").run(attempt.id);
  }
  return { ok: true };
}

const ACTIONS = {
  getState,
  checkFreeSpins,
  checkPaymentStatus,
  spin,
  adminStatus,
  adminSetupPin,
  adminData,
  adminControl,
  adminVerifyPayment,
  adminPendingPayments,
  adminRejectPayment,
};

// --- HTTP layer ---------------------------------------------------------------
const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".json": "application/json; charset=utf-8",
  ".ico": "image/x-icon",
};

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "x-content-type-options": "nosniff",
  });
  res.end(body);
}

function serveFile(res, filePath) {
  const ext = path.extname(filePath).toLowerCase();
  const type = MIME[ext] || "application/octet-stream";
  const isHashedAsset =
    filePath.startsWith(path.join(PUBLIC_DIR, "assets")) && /-[a-z0-9]{8}\.(js|css|jpg)$/.test(filePath);
  try {
    const data = fs.readFileSync(filePath);
    res.writeHead(200, {
      "content-type": type,
      "content-length": data.length,
      "cache-control": isHashedAsset
        ? "public, max-age=31536000, immutable"
        : "no-cache",
      "x-content-type-options": "nosniff",
    });
    res.end(data);
  } catch {
    sendJson(res, 404, { error: "Not found." });
  }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error("Request is too large."));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

async function handleActions(req, res) {
  let body;
  try {
    body = JSON.parse(await readBody(req));
  } catch {
    sendJson(res, 400, { error: "Invalid request — please try again." });
    return;
  }
  if (!body || typeof body !== "object" || typeof body.action !== "string") {
    sendJson(res, 400, { error: "Invalid request — please try again." });
    return;
  }
  const handler = ACTIONS[body.action];
  if (!handler) {
    sendJson(res, 400, { error: `Unknown action: ${body.action}` });
    return;
  }
  const args = body.args && typeof body.args === "object" ? body.args : {};
  try {
    const data = handler(args);
    sendJson(res, 200, { ok: true, data });
  } catch (e) {
    const message = e instanceof Error ? e.message : "Something went wrong. Please try again.";
    sendJson(res, 400, { error: message });
  }
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url || "/", "http://localhost");
  const pathname = decodeURIComponent(url.pathname);

  if (pathname === "/actions" || pathname === "/actions/") {
    if (req.method !== "POST") {
      sendJson(res, 405, { error: "Method not allowed." });
      return;
    }
    handleActions(req, res).catch(() => {
      if (!res.writableEnded) sendJson(res, 400, { error: "Something went wrong. Please try again." });
    });
    return;
  }

  if (req.method !== "GET" && req.method !== "HEAD") {
    sendJson(res, 405, { error: "Method not allowed." });
    return;
  }

  if (pathname === "/health") {
    sendJson(res, 200, { ok: true, time: new Date().toISOString() });
    return;
  }
  if (pathname === "/favicon.ico") {
    res.writeHead(204);
    res.end();
    return;
  }

  let rel = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
  const filePath = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!filePath.startsWith(PUBLIC_DIR)) {
    sendJson(res, 404, { error: "Not found." });
    return;
  }
  if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
    sendJson(res, 404, { error: "Not found." });
    return;
  }
  if (req.method === "HEAD") {
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, {
      "content-type": MIME[ext] || "application/octet-stream",
      "x-content-type-options": "nosniff",
    });
    res.end();
    return;
  }
  serveFile(res, filePath);
});

server.listen(PORT, "0.0.0.0", () => {
  const pinSet = !!db.prepare("SELECT id FROM admin_auth LIMIT 1").get();
  console.log(`Mushtaq & Sons Spin & Win listening on http://0.0.0.0:${PORT}`);
  console.log(`Database: ${DB_PATH}`);
  console.log(`Admin PIN set: ${pinSet ? "yes" : "no — use the one-time setup code on /admin.html first"}`);
});

function shutdown(signal) {
  console.log(`Received ${signal} — shutting down.`);
  server.close(() => {
    try {
      db.close();
    } catch {
      /* already closed */
    }
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 5000).unref();
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
