DROP TABLE entries;
--> statement-breakpoint
CREATE TABLE campaign_state (
  id INTEGER PRIMARY KEY,
  round_number INTEGER NOT NULL DEFAULT 1,
  spins_in_round INTEGER NOT NULL DEFAULT 0,
  product_win_spin INTEGER NOT NULL,
  bonus_spin_in_block INTEGER NOT NULL,
  bonus_kind TEXT NOT NULL DEFAULT 'diamond',
  force_next TEXT
);
--> statement-breakpoint
CREATE TABLE spins (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  round_number INTEGER NOT NULL,
  spin_number INTEGER NOT NULL,
  player_name TEXT NOT NULL,
  whatsapp TEXT NOT NULL,
  address TEXT NOT NULL,
  easypaisa_tid TEXT,
  is_free_spin INTEGER NOT NULL DEFAULT 0,
  result TEXT NOT NULL,
  symbols TEXT NOT NULL,
  prize_product_id TEXT,
  prize_product_name TEXT,
  free_spins_awarded INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE free_spin_credits (
  whatsapp TEXT PRIMARY KEY,
  player_name TEXT NOT NULL DEFAULT '',
  balance INTEGER NOT NULL DEFAULT 0
);
