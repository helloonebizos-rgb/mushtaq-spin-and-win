ALTER TABLE campaign_state ADD COLUMN tid_verification TEXT NOT NULL DEFAULT 'manual';
--> statement-breakpoint
CREATE TABLE payment_attempts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  player_name TEXT NOT NULL,
  whatsapp TEXT NOT NULL,
  address TEXT NOT NULL,
  easypaisa_tid TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at INTEGER NOT NULL
);
