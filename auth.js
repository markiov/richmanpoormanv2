// auth.js
const express = require("express");
const bcrypt = require("bcrypt");
const { run, get, all } = require("./database");

const router = express.Router();

// Validators
function isValidEmail(email) {
  return typeof email === "string" && email.includes("@") && email.length <= 254;
}
function isValidPassword(pw) {
  return typeof pw === "string" && pw.length >= 6 && pw.length <= 200;
}
function isValidNickname(n) {
  return typeof n === "string" && /^[a-zA-Z0-9_]{3,16}$/.test(n);
}

// Allowed skins
const ALLOWED_SKINS = ["classic","gold","neon","shadow","ice","forest","pink","royal",
  "lava","ocean","emerald","sunset","steel",
  "cyber",
  "chrono"]; // keep in sync with server.js

// Allowed table themes (cosmetic). Stored as table_id.
const ALLOWED_TABLES = ["arcane","inferno","frost","jade","cyber","chrono"]; // keep in sync with client assets

// Register
router.post("/register", async (req, res) => {
  try {
    const email = (req.body.email || "").trim().toLowerCase();
    const password = req.body.password || "";
    const nickname = (req.body.nickname || "").trim();

    if (!isValidEmail(email)) return res.status(400).json({ ok: false, error: "Invalid email" });
    if (!isValidNickname(nickname)) {
      return res.status(400).json({ ok: false, error: "Nickname 3-16 chars, letters/numbers/_ only" });
    }
    if (!isValidPassword(password)) return res.status(400).json({ ok: false, error: "Password must be 6+ chars" });

    const existingEmail = await get("SELECT id FROM users WHERE email = ?", [email]);
    if (existingEmail) return res.status(409).json({ ok: false, error: "Email already in use" });

    const existingNick = await get("SELECT id FROM users WHERE nickname = ?", [nickname]);
    if (existingNick) return res.status(409).json({ ok: false, error: "Nickname already in use" });

    const password_hash = await bcrypt.hash(password, 12);

    const result = await run(
      "INSERT INTO users (email, nickname, password_hash, skin, is_admin, table_theme) VALUES (?, ?, ?, ?, ?, ?)",
      [email, nickname, password_hash, "classic", 0, "arcane"]
    );

    // Ensure stats row exists for this user
    await run("INSERT OR IGNORE INTO user_stats (user_id) VALUES (?)", [result.lastID]);

    // Grant default owned skin
    const skin = "classic";
    await run("INSERT OR IGNORE INTO user_skins (user_id, skin) VALUES (?, ?)", [result.lastID, skin]);
    await run("UPDATE users SET skin = ? WHERE id = ?", [skin, result.lastID]);

    // Grant default table
    await run("INSERT OR IGNORE INTO user_tables (user_id, table_id) VALUES (?, ?)", [result.lastID, "arcane"]);

    // Log in right away
    req.session.user = { id: result.lastID, email, nickname, skin, table_theme: "arcane", is_admin: 0 };
    res.json({ ok: true });
  } catch (e) {
    console.error("REGISTER ERROR:", e);
    if (String((e && e.message) || "").includes("UNIQUE")) {
      return res.status(409).json({ ok: false, error: "Email or nickname already in use" });
    }
    res.status(500).json({ ok: false, error: "Server error" });
  }
});

// Login
router.post("/login", async (req, res) => {
  try {
    const email = (req.body.email || "").trim().toLowerCase();
    const password = req.body.password || "";

    if (!isValidEmail(email)) return res.status(400).json({ ok: false, error: "Invalid email" });

    const user = await get(
      "SELECT id, email, nickname, skin, table_theme, is_admin, password_hash FROM users WHERE email = ?",
      [email]
    );
    if (!user) return res.status(401).json({ ok: false, error: "Wrong email or password" });

    const ok = await bcrypt.compare(password, user.password_hash);
    if (!ok) return res.status(401).json({ ok: false, error: "Wrong email or password" });

    // Ensure rows exist
    await run("INSERT OR IGNORE INTO user_stats (user_id) VALUES (?)", [user.id]);
    await run("INSERT OR IGNORE INTO user_skins (user_id, skin) VALUES (?, ?)", [user.id, "classic"]);
    await run("INSERT OR IGNORE INTO user_tables (user_id, table_id) VALUES (?, ?)", [user.id, "arcane"]);

    req.session.user = {
      id: user.id,
      email: user.email,
      nickname: user.nickname,
      skin: user.skin || "classic",
      table_theme: user.table_theme || "arcane",
      is_admin: user.is_admin ? 1 : 0
    };

    res.json({ ok: true });
  } catch (e) {
    console.error("LOGIN ERROR:", e);
    res.status(500).json({ ok: false, error: "Server error" });
  }
});

// Logout
router.post("/logout", (req, res) => {
  req.session.destroy(() => res.json({ ok: true }));
});

// Me (include owned skins so UI can show locked skins)

router.get("/me", async (req, res) => {
  try {
    const u = req.session.user || null;
    if (!u) return res.json({ ok: true, user: null });

    // refresh admin flag from DB (authoritative)
    const rowAdmin = await get("SELECT is_admin FROM users WHERE id = ?", [u.id]);
    u.is_admin = rowAdmin && rowAdmin.is_admin ? 1 : 0;
    req.session.user = u;

    const ownedRows = await all("SELECT skin FROM user_skins WHERE user_id = ?", [u.id]);
    const ownedSkins = ownedRows.map(r => r.skin);

    const ownedTableRows = await all("SELECT table_id FROM user_tables WHERE user_id = ?", [u.id]);
    const ownedTables = ownedTableRows.map(r => r.table_id);

    // refresh active table_theme from DB (authoritative)
    const rowTheme = await get("SELECT table_theme FROM users WHERE id = ?", [u.id]);
    u.table_theme = (rowTheme && rowTheme.table_theme) ? rowTheme.table_theme : (u.table_theme || "arcane");
    req.session.user = u;

    res.json({ ok: true, user: { ...u, ownedSkins, ownedTables } });
  } catch (e) {
    console.error("ME ERROR:", e);
    res.json({ ok: true, user: req.session.user || null });
  }
});


router.get("/skins", (req, res) => {
  res.json({ ok: true, skins: ALLOWED_SKINS });
});

router.get("/tables", (req, res) => {
  res.json({ ok: true, tables: ALLOWED_TABLES });
});

router.post("/skin", async (req, res) => {
  try{
    const u = req.session.user;
    if (!u) return res.status(401).json({ ok:false, error:"Not logged in" });

    const skin = String(req.body.skin || "").trim();
    if (!ALLOWED_SKINS.includes(skin)){
      return res.status(400).json({ ok:false, error:"Invalid skin" });
    }

    // Must own the skin (locked skins)
    const owned = await get("SELECT 1 as ok FROM user_skins WHERE user_id = ? AND skin = ?", [u.id, skin]);
    if (!owned){
      return res.status(403).json({ ok:false, error:"Je hebt deze skin nog niet." });
    }

    await run("UPDATE users SET skin = ? WHERE id = ?", [skin, u.id]);
    req.session.user.skin = skin;

    res.json({ ok:true, skin });
  }catch(e){
    console.error("SET SKIN ERROR:", e);
    res.status(500).json({ ok:false, error:"Server error" });
  }
});

router.post("/table", async (req, res) => {
  try{
    const u = req.session.user;
    if (!u) return res.status(401).json({ ok:false, error:"Not logged in" });

    const table_id = String((req.body.table_id || req.body.table) || "").trim();
    if (!ALLOWED_TABLES.includes(table_id)){
      return res.status(400).json({ ok:false, error:"Invalid table" });
    }

    const owned = await get("SELECT 1 as ok FROM user_tables WHERE user_id = ? AND table_id = ?", [u.id, table_id]);
    if (!owned){
      return res.status(403).json({ ok:false, error:"Je hebt deze tafel nog niet." });
    }

    await run("UPDATE users SET table_theme = ? WHERE id = ?", [table_id, u.id]);
    req.session.user.table_theme = table_id;
    res.json({ ok:true, table_id });
  }catch(e){
    console.error("SET TABLE ERROR:", e);
    res.status(500).json({ ok:false, error:"Server error" });
  }
});


// Stats for current user
router.get("/stats", async (req, res) => {
  try {
    const u = req.session.user;
    if (!u) return res.status(401).json({ ok: false, error: "Not logged in" });

    await run("INSERT OR IGNORE INTO user_stats (user_id) VALUES (?)", [u.id]);
    const row = await get(
      "SELECT games_played, wins, losses, afk_kicks, updated_at FROM user_stats WHERE user_id = ?",
      [u.id]
    );
    res.json({ ok: true, stats: row || { games_played: 0, wins: 0, losses: 0, afk_kicks: 0 } });
  } catch (e) {
    console.error("STATS ERROR:", e);
    res.status(500).json({ ok: false, error: "Server error" });
  }
});

module.exports = router;
