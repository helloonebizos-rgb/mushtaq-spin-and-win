CREATE TABLE admin_setup (
  id INTEGER PRIMARY KEY,
  code_hash TEXT NOT NULL,
  salt TEXT NOT NULL
);
--> statement-breakpoint
INSERT INTO admin_setup (id, code_hash, salt) VALUES (1, '41134f4aa18146ce82a9d97706c5dbd1e6e7429cad3c53a60b453c0ecfc5a3f6', '4a1d6cdd53f8251e18caa8f300d0307c');
--> statement-breakpoint
ALTER TABLE admin_auth ADD COLUMN failed_attempts INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE admin_auth ADD COLUMN locked_until INTEGER;
