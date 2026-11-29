CREATE TABLE admin_auth (
  id INTEGER PRIMARY KEY,
  pin_hash TEXT NOT NULL,
  salt TEXT NOT NULL
);
