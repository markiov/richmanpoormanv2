// database.js
const path = require("path");
const fs = require("fs");
const sqlite3 = require("sqlite3").verbose();
const bcrypt = require("bcrypt");

// NOTE: SQLite is perfect for local dev.
// On Render, filesystem may be ephemeral depending on plan.
// We'll move to Postgres later for persistent stats/skins online.
const DB_DIR = process.env.DB_DIR || path.join(__dirname, "data");
try { fs.mkdirSync(DB_DIR, { recursive: true }); } catch(e) {}
const DB_PATH = process.env.DB_PATH || path.join(DB_DIR, "database.db");

const db = new sqlite3.Database(DB_PATH);

db.serialize(() => {
  // Users
  db.run(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      email TEXT NOT NULL UNIQUE,
      nickname TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      skin TEXT NOT NULL DEFAULT 'classic',
      table_theme TEXT NOT NULL DEFAULT 'arcane',
      is_admin INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);

  // Migration for older DBs (ignore errors)
  db.run(`ALTER TABLE users ADD COLUMN skin TEXT NOT NULL DEFAULT 'classic'`, () => {});
  db.run(`ALTER TABLE users ADD COLUMN is_admin INTEGER NOT NULL DEFAULT 0`, () => {});
  // Table theme (cosmetic). Stored on user for "active" selection.
  db.run(`ALTER TABLE users ADD COLUMN table_theme TEXT NOT NULL DEFAULT 'arcane'`, () => {});

    // Migration for stats (ignore errors)
  db.run(`ALTER TABLE user_stats ADD COLUMN win_streak INTEGER NOT NULL DEFAULT 0`, () => {});
  db.run(`ALTER TABLE user_stats ADD COLUMN best_win_streak INTEGER NOT NULL DEFAULT 0`, () => {});
  db.run(`ALTER TABLE user_stats ADD COLUMN playtime_seconds INTEGER NOT NULL DEFAULT 0`, () => {});

// Stats
  db.run(`
    CREATE TABLE IF NOT EXISTS user_stats (
      user_id INTEGER PRIMARY KEY,
      games_played INTEGER NOT NULL DEFAULT 0,
      wins INTEGER NOT NULL DEFAULT 0,
      losses INTEGER NOT NULL DEFAULT 0,
      afk_kicks INTEGER NOT NULL DEFAULT 0,
      win_streak INTEGER NOT NULL DEFAULT 0,
      best_win_streak INTEGER NOT NULL DEFAULT 0,
      playtime_seconds INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    )
  `);

  // Owned skins (locked skins system)
  db.run(`
    CREATE TABLE IF NOT EXISTS user_skins (
      user_id INTEGER NOT NULL,
      skin TEXT NOT NULL,
      PRIMARY KEY (user_id, skin),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    )
  `);

  // Owned tables (cosmetic themes)
  db.run(`
    CREATE TABLE IF NOT EXISTS user_tables (
      user_id INTEGER NOT NULL,
      table_id TEXT NOT NULL,
      unlocked_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (user_id, table_id),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    )
  `);
});

function run(sql, params = []) {
  return new Promise((resolve, reject) => {
    db.run(sql, params, function (err) {
      if (err) return reject(err);
      resolve({ changes: this.changes, lastID: this.lastID });
    });
  });
}

function get(sql, params = []) {
  return new Promise((resolve, reject) => {
    db.get(sql, params, (err, row) => {
      if (err) return reject(err);
      resolve(row);
    });
  });
}

function all(sql, params = []) {
  return new Promise((resolve, reject) => {
    db.all(sql, params, (err, rows) => {
      if (err) return reject(err);
      resolve(rows);
    });
  });
}

// Seed default dev admin user (ONLY when DB is empty)
async function seedIfEmpty(){
  try{
    const row = await get("SELECT COUNT(*) as c FROM users");
    if (!row || row.c > 0) return;

    const email = "markiov@local.dev";
    const nickname = "MarkioV";
    const password = "Dreamers12!@";
    const hash = await bcrypt.hash(password, 12);

    const ins = await run(
      "INSERT INTO users (email, nickname, password_hash, skin, is_admin, table_theme) VALUES (?, ?, ?, ?, ?, ?)",
      [email, nickname, hash, "classic", 1, "arcane"]
    );
    const userId = ins.lastID;

    await run("INSERT OR IGNORE INTO user_stats (user_id) VALUES (?)", [userId]);
    await run("INSERT OR IGNORE INTO user_skins (user_id, skin) VALUES (?, ?)", [userId, "classic"]);
    await run("INSERT OR IGNORE INTO user_tables (user_id, table_id) VALUES (?, ?)", [userId, "arcane"]);
  }catch(e){
    // don't crash app if seed fails
    console.error("DB SEED ERROR:", e);
  }
}

seedIfEmpty();

module.exports = { db, run, get, all, DB_PATH };
