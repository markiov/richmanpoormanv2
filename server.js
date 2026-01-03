const express = require("express");
const http = require("http");
const path = require("path");
const { Server } = require("socket.io");
const session = require("express-session");
const authRouter = require("./auth");
const { run, get, all } = require("./database");
const Engine = require("./engine");

const app = express();
app.set("trust proxy", 1);
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: "*", methods: ["GET","POST"] } });

// One active socket per account
const activeUserSockets = new Map(); // userId -> socketId

app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// Sessions (for login). For production we can swap the store (e.g. Redis) later.
const sessionMiddleware = session({
  name: "rmpm.sid",
  secret: process.env.SESSION_SECRET || "dev_secret_change_me",
  resave: false,
  saveUninitialized: false,
  cookie: {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production"
  }
});

app.use(sessionMiddleware);


// Serve static files (HTML/CSS/JS/assets) from /public
app.use(express.static(path.join(__dirname, "public")));

// Gate: only login/register pages + assets are public.
// Everything else requires an active session.
app.use((req, res, next) => {
  const p = req.path || "/";
  const isAuthApi = p.startsWith("/auth");
  const isPublicHtml = (p === "/login.html" || p === "/register.html" || p === "/");
  const isAsset = /\.(css|js|png|jpg|jpeg|gif|svg|ico|map|webp)$/i.test(p) || p.startsWith("/assets/");
  if (isAuthApi || isPublicHtml || isAsset) return next();
  if (req.session && req.session.user) return next();
  return res.redirect("/login.html");
});



function requireLogin(req, res, next){
  if (req.session && req.session.user) return next();
  return res.status(401).json({ ok:false, error:"unauthorized" });
}

// Auth routes
app.use("/auth", authRouter);

// Admin guard
function requireAdmin(req, res, next){
  if (req.session && req.session.user && req.session.user.is_admin) return next();
  return res.status(403).json({ ok:false, error:"forbidden" });
}

app.get("/auth/stats", requireLogin, async (req, res) => {
  try{
    const userId = req.session.user.id;
    await ensureStatsRow(userId);
    const row = await get("SELECT games_played, wins, losses, afk_kicks FROM user_stats WHERE user_id = ?", [userId]);
    res.json({ ok:true, stats: row || { games_played:0, wins:0, losses:0, afk_kicks:0 } });
  }catch(e){
    console.error("STATS GET ERROR:", e);
    res.status(500).json({ ok:false, error:"Server error" });
  }
});

app.get("/auth/leaderboard", requireLogin, async (req, res) => {
  try{
    const lb = await computeLeaderboard();
    res.json({ ok:true, leaderboard: lb });
  }catch(e){
    console.error("LEADERBOARD GET ERROR:", e);
    res.status(500).json({ ok:false, error:"Server error" });
  }
});


// Gate everything except auth pages
app.use((req, res, next) => {
  const open = req.path === "/login.html" || req.path === "/register.html" || req.path === "/style.css" || req.path.startsWith("/auth");
  if (open) return next();
  if (req.session && req.session.user) return next();
  return res.redirect("/login.html");
});


// Main entry: if logged in -> menu, else -> login
app.get("/", (req, res) => {
  if (req.session && req.session.user){
    return res.sendFile(path.join(__dirname, "public", "menu.html"));
  }
  return res.redirect("/login.html");
});


// Admin APIs
app.get("/admin/api/users", requireLogin, requireAdmin, async (req, res) => {
  try{
    const users = await all("SELECT id, email, nickname, skin, table_theme, is_admin FROM users ORDER BY nickname COLLATE NOCASE");
    const rows = await all("SELECT user_id, skin FROM user_skins");
    const byUser = {};
    for (const r of rows){
      (byUser[r.user_id] ||= []).push(r.skin);
    }
    const trows = await all("SELECT user_id, table_id FROM user_tables");
    const tablesByUser = {};
    for (const r of trows){
      (tablesByUser[r.user_id] ||= []).push(r.table_id);
    }
    const out = users.map(u => ({...u, ownedSkins: (byUser[u.id]||[]), ownedTables: (tablesByUser[u.id]||[]) }));
    res.json({ ok:true, users: out });
  }catch(e){
    console.error("ADMIN USERS ERROR:", e);
    res.status(500).json({ ok:false, error:"Server error" });
  }
});

app.post("/admin/api/grant-table", requireLogin, requireAdmin, async (req, res) => {
  try{
    const target = String(req.body.target || "").trim();
    const table_id = String(req.body.table_id || "").trim();
    if (!target) return res.status(400).json({ ok:false, error:"Missing target" });
    if (!table_id) return res.status(400).json({ ok:false, error:"Missing table" });

    const user = await get("SELECT id FROM users WHERE email = ? OR nickname = ?", [target.toLowerCase(), target]);
    if (!user) return res.status(404).json({ ok:false, error:"User not found" });

    await run("INSERT OR IGNORE INTO user_tables (user_id, table_id) VALUES (?, ?)", [user.id, table_id]);
    res.json({ ok:true });
  }catch(e){
    console.error("ADMIN GRANT TABLE ERROR:", e);
    res.status(500).json({ ok:false, error:"Server error" });
  }
});

app.post("/admin/api/revoke-table", requireLogin, requireAdmin, async (req, res) => {
  try{
    const target = String(req.body.target || "").trim();
    const table_id = String(req.body.table_id || "").trim();
    if (!target) return res.status(400).json({ ok:false, error:"Missing target" });
    if (!table_id) return res.status(400).json({ ok:false, error:"Missing table" });

    const user = await get("SELECT id FROM users WHERE email = ? OR nickname = ?", [target.toLowerCase(), target]);
    if (!user) return res.status(404).json({ ok:false, error:"User not found" });

    await run("DELETE FROM user_tables WHERE user_id = ? AND table_id = ?", [user.id, table_id]);
    // If you remove the active table, fallback to arcane.
    const cur = await get("SELECT table_theme FROM users WHERE id = ?", [user.id]);
    if (cur && cur.table_theme === table_id){
      await run("UPDATE users SET table_theme = 'arcane' WHERE id = ?", [user.id]);
    }
    res.json({ ok:true });
  }catch(e){
    console.error("ADMIN REVOKE TABLE ERROR:", e);
    res.status(500).json({ ok:false, error:"Server error" });
  }
});

app.post("/admin/api/grant-skin", requireLogin, requireAdmin, async (req, res) => {
  try{
    const target = String(req.body.target || "").trim();
    const skin = String(req.body.skin || "").trim();
    if (!target) return res.status(400).json({ ok:false, error:"Missing target" });
    if (!skin) return res.status(400).json({ ok:false, error:"Missing skin" });

    const user = await get("SELECT id FROM users WHERE email = ? OR nickname = ?", [target.toLowerCase(), target]);
    if (!user) return res.status(404).json({ ok:false, error:"User not found" });

    await run("INSERT OR IGNORE INTO user_skins (user_id, skin) VALUES (?, ?)", [user.id, skin]);
    res.json({ ok:true });
  }catch(e){
    console.error("ADMIN GRANT ERROR:", e);
    res.status(500).json({ ok:false, error:"Server error" });
  }
});

app.post("/admin/api/revoke-skin", requireLogin, requireAdmin, async (req, res) => {
  try{
    const target = String(req.body.target || "").trim();
    const skin = String(req.body.skin || "").trim();
    if (!target) return res.status(400).json({ ok:false, error:"Missing target" });
    if (!skin) return res.status(400).json({ ok:false, error:"Missing skin" });

    const user = await get("SELECT id FROM users WHERE email = ? OR nickname = ?", [target.toLowerCase(), target]);
    if (!user) return res.status(404).json({ ok:false, error:"User not found" });

    await run("DELETE FROM user_skins WHERE user_id = ? AND skin = ?", [user.id, skin]);
    res.json({ ok:true });
  }catch(e){
    console.error("ADMIN REVOKE ERROR:", e);
    res.status(500).json({ ok:false, error:"Server error" });
  }
});

// Convenience routes
app.get("/menu", (req, res) => {
  if (req.session && req.session.user){
    return res.sendFile(path.join(__dirname, "public", "menu.html"));
  }
  return res.redirect("/login.html");
});

app.get("/stats", (req, res) => {
  if (req.session && req.session.user){
    return res.sendFile(path.join(__dirname, "public", "stats.html"));
  }
  return res.redirect("/login.html");
});

app.get("/skins", (req, res) => {
  if (req.session && req.session.user){
    return res.sendFile(path.join(__dirname, "public", "skins.html"));
  }
  return res.redirect("/login.html");
});

app.get("/tables", (req, res) => {
  if (req.session && req.session.user) {
    return res.sendFile(path.join(__dirname, "public", "tables.html"));
  }
  return res.redirect("/login.html");
});


app.get("/admin", (req, res) => {
  if (req.session && req.session.user){
    return res.sendFile(path.join(__dirname, "public", "admin.html"));
  }
  return res.redirect("/login.html");
});

app.get("/play", (req, res) => {
  if (req.session && req.session.user){
    return res.sendFile(path.join(__dirname, "public", "index.html"));
  }
  return res.redirect("/login.html");
});

// static middleware moved earlier for Render


// Share session with Socket.io so only logged-in users can connect.
io.use((socket, next) => {
  sessionMiddleware(socket.request, {}, next);
});

io.use((socket, next) => {
  const user = socket.request.session?.user;
  if (!user) return next(new Error("unauthorized"));
  socket.data.user = user;
  // Default player name from account nickname
  socket.data.playerName = (user.nickname || (user.email || "Speler").split("@")[0]).slice(0, 18);
  return next();
});

const MIN_SEATS = 4;
const MAX_SEATS = 10;


// Skins
const ALLOWED_SKINS = ["classic","gold","neon","shadow","ice","forest","pink","royal",
  "lava","ocean","emerald","sunset","steel",
  "cyber",
  "chrono"];
let room = {
  // For humans we also store userId (from login) so we can track stats/skins.
  seats: Array.from({length: MIN_SEATS}, ()=>({ kind:"BOT", name:"BOT", socketId:null, userId:null, skin:"classic" })),
  queue: [],
  state: null,
  dealNumber: 0,
  ranking: null,
  trade: { pending: {} },
  // AFK tracking per socket across a deal (keeps 20s->10s escalation)
  afkStrikes: {} // { [socketId]: number }
};

// --- Stats helpers (Step 3)
async function ensureStatsRow(userId){
  if (!userId) return;
  await run("INSERT OR IGNORE INTO user_stats (user_id) VALUES (?)", [userId]);
}

// IMPORTANT: keep function names unique (Socket.io helpers are used in multiple places)
async function emitUserStatsToSocketId(socketId, userId){
  if (!socketId || !userId) return;
  try{
    await ensureStatsRow(userId);
    const st = await get(
      "SELECT games_played, wins, losses, afk_kicks, win_streak, best_win_streak FROM user_stats WHERE user_id = ?",
      [userId]
    );
    const sock = io.sockets.sockets.get(socketId);
    if (sock) sock.emit("userStats", st || { games_played:0, wins:0, losses:0, afk_kicks:0, win_streak:0, best_win_streak:0 });
  }catch(e){
    console.error("emitUserStatsToSocketId:", e);
  }
}

async function addStat(userId, field, amount){
  if (!userId) return;
  await ensureStatsRow(userId);
  const safeField = (field === "wins" || field === "losses" || field === "games_played" || field === "afk_kicks" || field === "win_streak" || field === "best_win_streak") ? field : null;
  if (!safeField) return;
  await run(
    `UPDATE user_stats SET ${safeField} = ${safeField} + ?, updated_at = datetime('now') WHERE user_id = ?`,
    [amount, userId]
  );
}

async function awardStatsForDeal(ranking, seatsSnapshot){
  try{
    if (!ranking || !Array.isArray(ranking.order)) return;
    const winnerIndex = ranking.order[0];
    for (let i=0;i<seatsSnapshot.length;i++){
      const s = seatsSnapshot[i];
      if (!s || s.kind !== "HUMAN" || !s.userId) continue;
      await addStat(s.userId, "games_played", 1);
if (i === winnerIndex){
  await addStat(s.userId, "wins", 1);
  // win streak +1
  const row = await get("SELECT win_streak FROM user_stats WHERE user_id = ?", [s.userId]);
  const next = (row?.win_streak || 0) + 1;
  await setWinStreak(s.userId, next);
  // Challenge unlocks
  // 5 winstreak => Cyber Queen
  if (next >= 5){
    const hasCyber = await get("SELECT 1 as ok FROM user_skins WHERE user_id = ? AND skin = ? LIMIT 1", [s.userId, "cyber"]);
    if (!hasCyber){
      await run("INSERT OR IGNORE INTO user_skins (user_id, skin) VALUES (?, ?)", [s.userId, "cyber"]);
      // If user is still on classic, auto-equip the reward
      await run("UPDATE users SET skin = CASE WHEN skin = 'classic' THEN 'cyber' ELSE skin END WHERE id = ?", [s.userId]);
      for (let si=0; si<room.seats.length; si++){
        if (room.seats[si] && room.seats[si].kind==="HUMAN" && room.seats[si].userId === s.userId){
          if ((room.seats[si].skin||"classic") === "classic") room.seats[si].skin = "cyber";
        }
      }
      const sid = getSocketIdBySeatIndex(i);
      if (sid){
        const sock = io.sockets.sockets.get(sid);
        if (sock) sock.emit("challenge_unlocked", { skin:"cyber", title:"Cyber Queen unlocked! (5 winstreak)" });
      }
    }
  }

  // 15 winstreak => Chrono Sigil
  if (next >= 15){
    const hasChrono = await get("SELECT 1 as ok FROM user_skins WHERE user_id = ? AND skin = ? LIMIT 1", [s.userId, "chrono"]);
    if (!hasChrono){
      await run("INSERT OR IGNORE INTO user_skins (user_id, skin) VALUES (?, ?)", [s.userId, "chrono"]);
      await run("UPDATE users SET skin = CASE WHEN skin IN ('classic','cyber') THEN 'chrono' ELSE skin END WHERE id = ?", [s.userId]);
      for (let si=0; si<room.seats.length; si++){
        if (room.seats[si] && room.seats[si].kind==="HUMAN" && room.seats[si].userId === s.userId){
          const cur = room.seats[si].skin||"classic";
          if (cur === "classic" || cur === "cyber") room.seats[si].skin = "chrono";
        }
      }
      const sid = getSocketIdBySeatIndex(i);
      if (sid){
        const sock = io.sockets.sockets.get(sid);
        if (sock) sock.emit("challenge_unlocked", { skin:"chrono", title:"Chrono Sigil unlocked! (15 winstreak)" });
      }
    }
  }

}else{
  await addStat(s.userId, "losses", 1);
  await resetWinStreak(s.userId);
}
      // push fresh stats to the user immediately
      const sid = getSocketIdBySeatIndex(i);
      if (sid) await emitUserStatsToSocketId(sid, s.userId);
    }
  }catch(e){
    console.error("STATS AWARD ERROR:", e);
  }
}


const MIN_RATIO_GAMES = 5;


async function setWinStreak(userId, newStreak){
  await ensureStatsRow(userId);
  await run(`UPDATE user_stats SET win_streak = ?, best_win_streak = CASE WHEN ? > best_win_streak THEN ? ELSE best_win_streak END, updated_at = datetime('now') WHERE user_id = ?`,
    [newStreak, newStreak, newStreak, userId]
  );
}

async function resetWinStreak(userId){
  await ensureStatsRow(userId);
  await run(`UPDATE user_stats SET win_streak = 0, updated_at = datetime('now') WHERE user_id = ?`, [userId]);
}

function tierBadge(prefix, value, thresholds, labels){
  // returns {id, label, title, tier}
  let tier = -1;
  for (let i=0;i<thresholds.length;i++){
    if (value >= thresholds[i]) tier = i;
  }
  if (tier === -1) return null;
  return {
    id: `${prefix}_${thresholds[tier]}`,
    label: labels ? labels[tier] : `${thresholds[tier]}`,
    title: `${value} / ${thresholds[tier]} bereikt`,
    tier
  };
}

function computeBadgesForUser(stats, topFlags){
  // stats: {wins, games_played, win_streak, best_win_streak}
  const badges = [];
  const streakThresholds = [10,25,50,100,250,500,1000];
  const winThresholds = [100,250,500,1000,2500,5000,10000];
  const gameThresholds = [100,250,500,1000,2500,5000,10000,25000,50000,100000];

  const streak = stats?.win_streak || 0;
  const wins = stats?.wins || 0;
  const games = stats?.games_played || 0;

  const b1 = tierBadge("streak", streak, streakThresholds);
  if (b1) badges.push({ ...b1, title: `Win-streak badge: ${streak} keer achter elkaar gewonnen (tier ${streakThresholds[b1.tier]})` });

  const b2 = tierBadge("wins", wins, winThresholds);
  if (b2) badges.push({ ...b2, title: `Win badge: ${wins} wins totaal (tier ${winThresholds[b2.tier]})` });

  const b3 = tierBadge("games", games, gameThresholds);
  if (b3) badges.push({ ...b3, title: `Games badge: ${games} potjes gespeeld (tier ${gameThresholds[b3.tier]})` });

  if (topFlags?.topWins) badges.push({ id:"top_wins", label:"🏆", title:"Top score: meeste wins", tier: 0 });
  if (topFlags?.topGames) badges.push({ id:"top_games", label:"📈", title:"Top score: meeste potjes gespeeld", tier: 0 });
  if (topFlags?.topRatio) badges.push({ id:"top_ratio", label:"⭐", title:"Top score: beste win ratio", tier: 0 });

  return badges;
}

async function computeLeaderboard(){
  // Returns: { mostWins:[], mostGames:[], bestRatio:[], empty:boolean }
  const rowsWins = await all(`
    SELECT u.nickname as nickname, s.wins as wins, s.games_played as games_played
    FROM user_stats s JOIN users u ON u.id = s.user_id
    WHERE s.games_played > 0
    ORDER BY s.wins DESC, s.games_played DESC, u.nickname ASC
    LIMIT 5
  `);

  const rowsGames = await all(`
    SELECT u.nickname as nickname, s.games_played as games_played, s.wins as wins
    FROM user_stats s JOIN users u ON u.id = s.user_id
    WHERE s.games_played > 0
    ORDER BY s.games_played DESC, s.wins DESC, u.nickname ASC
    LIMIT 5
  `);

  const rowsRatio = await all(`
    SELECT u.nickname as nickname, s.wins as wins, s.games_played as games_played
    FROM user_stats s JOIN users u ON u.id = s.user_id
    WHERE s.games_played >= ?
    ORDER BY (CAST(s.wins AS REAL) / NULLIF(s.games_played,0)) DESC, s.games_played DESC, u.nickname ASC
    LIMIT 5
  `, [MIN_RATIO_GAMES]);

  const hasAny = (rowsWins.length || rowsGames.length || rowsRatio.length);

  return {
    empty: !hasAny,
    minRatioGames: MIN_RATIO_GAMES,
    mostWins: rowsWins.map(r=>({ nickname:r.nickname, wins:r.wins, games_played:r.games_played })),
    mostGames: rowsGames.map(r=>({ nickname:r.nickname, games_played:r.games_played, wins:r.wins })),
    bestRatio: rowsRatio.map(r=>({
      nickname:r.nickname,
      ratio: r.games_played ? (r.wins / r.games_played) : 0,
      wins:r.wins,
      games_played:r.games_played
    }))
  };
}

async function emitUserStatsToSocket(socket){
  try{
    const userId = socket?.data?.user?.id;
    if (!userId) return;
    await ensureStatsRow(userId);
    const row = await get(
      "SELECT games_played, wins, losses, afk_kicks, win_streak, best_win_streak FROM user_stats WHERE user_id = ?",
      [userId]
    );
    socket.emit("userStats", row || { games_played:0, wins:0, losses:0, afk_kicks:0, win_streak:0, best_win_streak:0 });
  }catch(e){
    console.error("emitUserStatsToSocket ERROR:", e);
  }
}

async function broadcastAllUserStats(){
  const sockets = Array.from(io.sockets.sockets.values());
  await Promise.all(sockets.map(s=>emitUserStatsToSocket(s)));
}

let leaderboardCache = null;
async function broadcastLeaderboard(){
  try{
    leaderboardCache = await computeLeaderboard();
    io.emit("leaderboard", leaderboardCache);
  }catch(e){
    console.error("broadcastLeaderboard ERROR:", e);
  }
}

// Server-side turn timer (authoritative). Only active when >1 human is seated.
let turnTimer = {
  seatIndex: null,
  startedAt: 0,
  totalMs: 0,
  lastSecondSent: null
};

function getTurnSocketId(seatIndex){
  const seat = room.seats[seatIndex];
  if (!seat || seat.kind !== "HUMAN") return null;
  return seat.socketId || null;
}

// Used by stats / challenge rewards to notify the human in a specific seat.
function getSocketIdBySeatIndex(seatIndex){
  const seat = room.seats[seatIndex];
  if (!seat || seat.kind !== "HUMAN") return null;
  return seat.socketId || null;
}

function humansSeated(){
  return room.seats.filter(s => s.kind === "HUMAN" && s.socketId).length;
}

// Enforce the turn-timer when there are 2+ humans seated, OR when there is
// exactly 1 human seated but someone is waiting in the queue during an active deal.
// This prevents a single AFK player from stalling the game for queued joiners.
function shouldEnforceTurnTimer(){
  const h = humansSeated();
  return (h > 1) || (h === 1 && room.queue.length > 0);
}

function turnBudgetMsForSeat(seatIndex){
  const sid = getTurnSocketId(seatIndex);
  if (!sid) return 0;
  const strikes = room.afkStrikes[sid] || 0;
  return strikes === 0 ? 20000 : 10000;
}

function resetTurnTimer(){
  turnTimer.seatIndex = null;
  turnTimer.startedAt = 0;
  turnTimer.totalMs = 0;
  turnTimer.lastSecondSent = null;
}

function ensureTurnTimerSync(){
  if (!room.state) return resetTurnTimer();
  const st = room.state;
  if (st.phase !== "PLAY") return resetTurnTimer();
  if (!shouldEnforceTurnTimer()) return resetTurnTimer();

  const ti = st.turnIndex;
  if (isBotSeat(ti)) return resetTurnTimer();

  if (turnTimer.seatIndex !== ti){
    turnTimer.seatIndex = ti;
    turnTimer.startedAt = Date.now();
    turnTimer.totalMs = turnBudgetMsForSeat(ti);
    turnTimer.lastSecondSent = null;
  }
}

function autoPlayForSeat(seatIndex){
  if (!room.state) return;
  const st = room.state;
  if (st.phase !== "PLAY") return;
  if (st.turnIndex !== seatIndex) return;

  const pl = st.players[seatIndex];
  if (!pl || pl.hand.length === 0){
    // move turn clockwise (matches UI): decreasing index
    st.turnIndex = (seatIndex - 1 + st.players.length) % st.players.length;
    return;
  }

  const requiredCount = st.trick.active ? st.trick.count : 1;
  const topRank = st.trick.active ? st.trick.rank : null;

  const counts = {};
  for (const c of pl.hand){
    counts[c.r] = (counts[c.r]||0) + 1;
  }
  const ranksAsc = Object.keys(counts).sort((a,b)=>Engine.RANK_VALUE[a]-Engine.RANK_VALUE[b]);

  let did = false;
  if (!st.trick.active){
    // opening: shed cards, largest group, lower rank on ties
    let bestRank = null;
    let bestCount = 0;
    for (const r of ranksAsc){
      const c = counts[r];
      if (c > bestCount){
        bestCount = c;
        bestRank = r;
      }
    }
    if (bestRank){
      const res = Engine.applyPlay(st, seatIndex, bestRank, Math.max(1, bestCount));
      did = !!res.ok;
    }
  } else {
    let choiceRank = null;
    for (const r of ranksAsc){
      if (counts[r] >= requiredCount && Engine.rankHigher(r, topRank)){
        choiceRank = r; break;
      }
    }
    if (choiceRank){
      const res = Engine.applyPlay(st, seatIndex, choiceRank, requiredCount);
      did = !!res.ok;
    }
  }

  if (!did){
    Engine.applyPass(st, seatIndex);
  }
}

function kickSeatToBot(seatIndex, reason="AFK"){
  const seat = room.seats[seatIndex];
  if (!seat || seat.kind !== "HUMAN") return;

  // Count AFK takeover on the account
  if (seat.userId){
    addStat(seat.userId, "afk_kicks", 1).catch(()=>{});
  }
  const sid = seat.socketId;
  if (sid){
    const sock = io.sockets.sockets.get(sid);
    if (sock) sock.emit("kicked", { reason });
    delete room.afkStrikes[sid];
    room.queue = room.queue.filter(id => id !== sid);
  }
  room.seats[seatIndex] = { kind:"BOT", name:"BOT", socketId:null, userId:null };
}

// Poll the timer.
setInterval(()=>{
  if (!room.state) return;
  ensureTurnTimerSync();
  if (!turnTimer.startedAt || turnTimer.totalMs <= 0) return;

  const elapsed = Date.now() - turnTimer.startedAt;

  // Send a visible countdown warning in the last 5 seconds to the active human.
  // We emit at most once per second.
  const seatIndexNow = turnTimer.seatIndex;
  const sidNow = getTurnSocketId(seatIndexNow);
  if (sidNow && room.state?.phase === "PLAY" && room.state.turnIndex === seatIndexNow){
    const remainingMs = Math.max(0, turnTimer.totalMs - elapsed);
    const remainingSec = Math.ceil(remainingMs / 1000);
    if (remainingSec <= 5){
      if (turnTimer.lastSecondSent !== remainingSec){
        turnTimer.lastSecondSent = remainingSec;
        const strikes = room.afkStrikes[sidNow] || 0;
        const sock = io.sockets.sockets.get(sidNow);
        if (sock) sock.emit("turn_timer", { secondsLeft: remainingSec, totalSeconds: Math.ceil(turnTimer.totalMs/1000), strikes });
      }
    } else {
      // reset when we're not in the warning window
      turnTimer.lastSecondSent = null;
    }
  }
  if (elapsed < turnTimer.totalMs) return;

  const st = room.state;
  const seatIndex = turnTimer.seatIndex;
  if (st.phase !== "PLAY") return resetTurnTimer();
  if (st.turnIndex !== seatIndex) return resetTurnTimer();
  if (isBotSeat(seatIndex)) return resetTurnTimer();
  if (!shouldEnforceTurnTimer()) return resetTurnTimer();

  const sid = getTurnSocketId(seatIndex);
  if (!sid) return resetTurnTimer();

  // Timeout hit: autoplay, escalate strikes
  room.afkStrikes[sid] = (room.afkStrikes[sid] || 0) + 1;

  autoPlayForSeat(seatIndex);

  // After the second timeout, we kick and convert to BOT (AI takeover)
  if (room.afkStrikes[sid] >= 2){
    kickSeatToBot(seatIndex, "AFK (2x timeout) — bot neemt over");
  }

  if (Engine.dealEnded(st)){
    if (Engine.finalizeDeal) Engine.finalizeDeal(st);
    resetTurnTimer();
    endDealToTradeOrNext();
    return;
  }

  resetTurnTimer();
  broadcastLobby();
  broadcastState();
}, 250);

function broadcastLobby(){
  broadcastLobbyAsync().catch(e=>console.error("broadcastLobbyAsync:", e));
}

async function broadcastLobbyAsync(){
  // compute top holders (by nickname) from current leaderboard
  const lb = await computeLeaderboard();
  const topWins = lb.mostWins && lb.mostWins[0] ? lb.mostWins[0].nickname : null;
  const topGames = lb.mostGames && lb.mostGames[0] ? lb.mostGames[0].nickname : null;
  const topRatio = lb.bestRatio && lb.bestRatio[0] ? lb.bestRatio[0].nickname : null;

  const seatsOut = [];
  for (const s of room.seats){
    if (s.kind === "HUMAN" && s.userId){
      await ensureStatsRow(s.userId);
      const st = await get("SELECT games_played, wins, losses, afk_kicks, win_streak, best_win_streak FROM user_stats WHERE user_id = ?", [s.userId]);
      const topFlags = {
        topWins: (s.name === topWins),
        topGames: (s.name === topGames),
        topRatio: (s.name === topRatio),
      };
      const badges = computeBadgesForUser(st || {}, topFlags);
          s.badges = badges;
      seatsOut.push({ kind:s.kind, name:s.name, socketId:s.socketId, skin: s.skin || "classic", userId:s.userId, badges });
    }else{
      seatsOut.push({ kind:s.kind, name:s.name, socketId:s.socketId, skin: s.skin || "classic", userId: s.userId || null, badges: [] });
    }
  }

  io.emit("lobby_state", {
    seats: seatsOut,
    queue: room.queue.slice(),
    dealActive: !!room.state
  });

  // also push leaderboard so clients update top scores
  io.emit("leaderboard", lb);
}

function isSpectatorSocket(socketId){
  if (room.queue.includes(socketId)) return true;
  return getSeatIndexBySocket(socketId) === -1;
}

function buildViewStateForSocket(socketId){
  if (!room.state) return null;
  const st = room.state;
  const spectator = isSpectatorSocket(socketId);
  const mySeat = getSeatIndexBySocket(socketId);

  const view = JSON.parse(JSON.stringify(st));

  for (let i=0;i<view.players.length;i++){
    view.players[i].handCount = st.players[i].hand.length;
    const n = view.players.length;
    view.players[i].role = "";
    // cosmetics
    const seat = room.seats[i];
    view.players[i].skin = (seat && seat.skin) ? seat.skin : "classic";
    view.players[i].badges = (seat && seat.badges) ? seat.badges : [];

    if (i === 0) view.players[i].role = "RICH";
    if (i === 1 && n >= 4) view.players[i].role = "2RICH";
    if (i === n-2 && n >= 4) view.players[i].role = "2POOR";
    if (i === n-1) view.players[i].role = "POOR";
  }

  if (!spectator){
    for (let i=0;i<view.players.length;i++){
      if (i !== mySeat){
        view.players[i].hand = [];
      }
    }
  }
  return view;
}

function sendStateTo(socket){
  const view = buildViewStateForSocket(socket.id);
  if (view) socket.emit("state", view);
}


function normalizeTurnIndex(){
  const st = room.state;
  if (!st) return;
  if (st.phase !== "PLAY") return;
  const n = st.players.length;

  // If the current turn player has no cards, advance to the next player with cards.
  if (st.players[st.turnIndex] && st.players[st.turnIndex].hand.length === 0){
    // If the deal is effectively over, end it immediately.
    if (Engine.dealEnded(st)){
      if (Engine.finalizeDeal) Engine.finalizeDeal(st);
      resetTurnTimer();
      endDealToTradeOrNext();
      return;
    }

    let found = null;
    for (let step=1; step<=n; step++){
      const i = (st.turnIndex - step + n) % n; // clockwise = decreasing index
      if (st.players[i].hand.length === 0) continue;
      if (st.trick && st.trick.active && st.players[i].passed) continue;
      found = i;
      break;
    }
    if (found !== null){
      st.turnIndex = found;
      resetTurnTimer(); // new player -> fresh timer
    }
  }
}

function broadcastState(){
  if (!room.state) return;
  normalizeTurnIndex();
  ensureTurnTimerSync();
  for (const socket of io.sockets.sockets.values()){
    sendStateTo(socket);
  }
}

function humanCount(){
  return room.seats.filter(s => s.kind === "HUMAN").length;
}

function ensureMinSeats(){
  if (room.seats.length < MIN_SEATS){
    room.seats = room.seats.concat(Array.from({length: MIN_SEATS-room.seats.length}, ()=>({kind:"BOT", name:"BOT", socketId:null, userId:null})));
  }
}

function pruneBotsToRule(){
  const humans = humanCount();

  if (humans < 4){
    // We keep a 4-seat table until we have 4 humans.
    // Never remove humans; only remove bots if we have more than 4 seats.
    while (room.seats.length > 4){
      // remove a BOT seat preferably from the end
      let removed = false;
      for (let i = room.seats.length - 1; i >= 0; i--){
        if (room.seats[i].kind === "BOT"){
          room.seats.splice(i, 1);
          removed = true;
          break;
        }
      }
      if (!removed){
        // should not happen (cannot have >4 seats with <4 humans without bots),
        // but if it does, break to avoid removing humans.
        break;
      }
    }

    // If we have fewer than 4 seats, add bots
    while (room.seats.length < 4){
      room.seats.push({ kind:"BOT", name:"BOT", socketId:null, userId:null });
    }

    // Ensure any non-human is a BOT
    for (let i=0;i<room.seats.length;i++){
      if (room.seats[i].kind !== "HUMAN"){
        room.seats[i] = { kind:"BOT", name:"BOT", socketId:null, userId:null };
      }
    }
    return;
  }

  // humans >=4: remove bots so the table is humans-only (seats may be >4 up to MAX_SEATS)
  for (let i = room.seats.length-1; i>=0; i--){
    if (room.seats.length <= humans) break;
    if (room.seats[i].kind === "BOT"){
      room.seats.splice(i, 1);
    }
  }
}


function assignJoinerToSeat(socket, name){
  const socketId = socket.id;
  const userId = socket.data?.user?.id || null;
  let idx = room.seats.findIndex(s=>s.kind==="BOT");
  if (idx !== -1){
    room.seats[idx] = { kind:"HUMAN", name, socketId, userId, skin: (socket.data?.user?.skin || "classic") };
    return idx;
  }
  if (room.seats.length < MAX_SEATS){
    room.seats.push({ kind:"HUMAN", name, socketId, userId, skin: (socket.data?.user?.skin || "classic") });
    return room.seats.length-1;
  }
  return null;
}

function startDeal({starterMode}){
  pruneBotsToRule();
  ensureMinSeats();

  room.dealNumber += 1;
  room.ranking = null;
  room.trade = { pending: {} };

  room.state = Engine.makeInitialState(room.seats, { starterMode });
  broadcastLobby();
  broadcastState();
}

function getSeatIndexBySocket(socketId){
  return room.seats.findIndex(s=>s.kind==="HUMAN" && s.socketId===socketId);
}

function isBotSeat(i){
  return room.seats[i] && room.seats[i].kind === "BOT";
}

function botTakeTurn(){
  if (!room.state) return;
  if (room.state.phase !== "PLAY") {
    // Trade phase: bots that must give cards do it automatically.
    const st = room.state;
    for (const key of Object.keys(room.trade.pending || {})) {
      const seatIndex = Number(key);
      const need = room.trade.pending[key];
      if (!Number.isFinite(seatIndex) || !need) continue;
      if (!isBotSeat(seatIndex)) continue;

      // pick worst (lowest) cards to give
      const giver = st.players[seatIndex];
      const sorted = giver.hand.slice().sort((a,b)=>Engine.RANK_VALUE[a.r]-Engine.RANK_VALUE[b.r]);
      const ids = sorted.slice(0, need).map(c=>c.id);
      // simulate a fake socket object for handleTradeGive
      handleTradeGive({ id: "BOT:"+seatIndex, data: {} , }, ids);
      break;
    }
    return;
  }

  const st = room.state;
  const turn = st.turnIndex;
  if (!isBotSeat(turn)) return;

  const pl = st.players[turn];
  if (!pl || pl.hand.length === 0){
    // Clockwise (matches UI): decreasing index
    st.turnIndex = (turn - 1 + st.players.length) % st.players.length;
    broadcastState();
    return;
  }

  const requiredCount = st.trick.active ? st.trick.count : 1;
  const topRank = st.trick.active ? st.trick.rank : null;

  const counts = {};
  for (const c of pl.hand){
    counts[c.r] = (counts[c.r]||0) + 1;
  }
  const ranksAsc = Object.keys(counts).sort((a,b)=>Engine.RANK_VALUE[a]-Engine.RANK_VALUE[b]);

  let choiceRank = null;
  if (!st.trick.active){
    // tactical opening: play the largest group you have (shed cards), prefer lower rank on ties
    let bestRank = null;
    let bestCount = 0;
    for (const r of ranksAsc){
      const c = counts[r];
      if (c > bestCount){
        bestCount = c;
        bestRank = r;
      }
    }
    if (!bestRank) bestRank = ranksAsc[0] || null;
    if (bestRank){
      Engine.applyPlay(st, turn, bestRank, Math.max(1, bestCount));
    } else {
      Engine.applyPass(st, turn);
    }
  } else {
    for (const r of ranksAsc){
      if (counts[r] >= requiredCount && Engine.rankHigher(r, topRank)){
        choiceRank = r; break;
      }
    }
    if (choiceRank) Engine.applyPlay(st, turn, choiceRank, requiredCount);
    else Engine.applyPass(st, turn);
  }

  resetTurnTimer();

  if (Engine.dealEnded(st)){
    if (Engine.finalizeDeal) Engine.finalizeDeal(st);
    endDealToTradeOrNext();
    return;
  }

  broadcastState();
}

// Bots: slightly slower so humans can follow what's happening.
// 30% slower than before: 500ms -> 650ms
setInterval(()=>botTakeTurn(), 650);

function endDealToTradeOrNext(){
  const st = room.state;
  const ranking = Engine.computeRanking(st);
  room.ranking = ranking;

  // Update account stats for this deal BEFORE we reshuffle seats.
  // (winner = ranking.order[0])
  const seatsSnapshot = room.seats.map(s=>({ ...s }));
  awardStatsForDeal(ranking, seatsSnapshot).then(()=>{ broadcastAllUserStats(); broadcastLeaderboard(); }).catch(()=>{});

  // Rebuild seat order based on last deal ranking.
// Rule: keep top2 (Rich, 2ndRich) and bottom2 (2ndPoor, Poor) from ranking,
// and place any joiners as MIDDLE players (FIFO). Joiners never become top2/bottom2 immediately.
const byOldIndex = new Map(room.seats.map((s,i)=>[i,s]));
const order = room.ranking.order; // old seat indices in finish order
const nOld = order.length;

// pick indices for top2/bottom2 (fallbacks for small n)
const richOld = order[0];
const secondRichOld = order[1] ?? order[0];
const poorOld = order[nOld-1];
const secondPoorOld = order[nOld-2] ?? order[nOld-1];

// existing middles from last ranking (excluding top2/bottom2)
const middleOld = order.slice(2, Math.max(2, nOld-2));

// Build new seat list from existing players first
let newSeats = [];
newSeats.push(byOldIndex.get(richOld) || {kind:"BOT", name:"BOT", socketId:null, userId:null});
newSeats.push(byOldIndex.get(secondRichOld) || {kind:"BOT", name:"BOT", socketId:null, userId:null});

// existing middles
for (const idx of middleOld){
  if (idx === richOld || idx === secondRichOld || idx === secondPoorOld || idx === poorOld) continue;
  newSeats.push(byOldIndex.get(idx) || {kind:"BOT", name:"BOT", socketId:null, userId:null});
}

// add joiners as middle (FIFO), respecting MAX_SEATS
while (room.queue.length && newSeats.length < MAX_SEATS - 2){
  const sid = room.queue.shift();
  const sock = io.sockets.sockets.get(sid);
  if (!sock) continue;
  const name = String(sock.data?.user?.nickname || sock.data.playerName || "Speler").trim().slice(0,18);
  const userId = sock.data?.user?.id || null;
  newSeats.push({ kind:"HUMAN", name, socketId: sid, userId });
    room.afkStrikes[sid] = 0;
}

// bottom2
if (nOld >= 4){
  newSeats.push(byOldIndex.get(secondPoorOld) || {kind:"BOT", name:"BOT", socketId:null, userId:null});
  newSeats.push(byOldIndex.get(poorOld) || {kind:"BOT", name:"BOT", socketId:null, userId:null});
} else {
  newSeats.push({kind:"BOT", name:"BOT", socketId:null, userId:null});
  newSeats.push({kind:"BOT", name:"BOT", socketId:null, userId:null});
}

room.seats = newSeats;

pruneBotsToRule();
ensureMinSeats();

  if (room.seats.length > MAX_SEATS) room.seats = room.seats.slice(0, MAX_SEATS);
  ensureMinSeats();

  if (room.seats.length >= 4){
    startDeal({starterMode:"poor"});
    const st2 = room.state;
    Engine.startTradePhase(st2);

    const rich = 0;
    const secondRich = 1;
    const secondPoor = st2.players.length - 2;
    const poor = st2.players.length - 1;

    const richGot = Engine.transferBestCards(st2.players[poor], st2.players[rich], 2);
    const secondGot = Engine.transferBestCards(st2.players[secondPoor], st2.players[secondRich], 1);

    // record what poor/second poor had to give away (readable)
    st2.players[poor].lastGiven = richGot.cards.map(c=>({r:c.r,s:c.s}));
    st2.players[secondPoor].lastGiven = secondGot.cards.map(c=>({r:c.r,s:c.s}));

    st2.players[rich].glowCardIds = richGot.ids.slice();
    st2.players[secondRich].glowCardIds = secondGot.ids.slice();

    room.trade.pending = {};
    room.trade.pending[String(rich)] = 2;
    room.trade.pending[String(secondRich)] = 1;

    st2.phase = "TRADE_RICH";
    st2.message = "Ruil: Richman kies 2 kaarten om te geven. Second Richman kies 1 kaart om te geven.";
    st2.turnIndex = poor;

    broadcastLobby();
    broadcastState();
    return;
  }

  startDeal({starterMode:"poor"});
}

function handleTradeGive(socket, giveIds){
  if (!room.state || room.state.phase === "PLAY") return;
  const st = room.state;

  let seatIndex = -1;
  if (typeof socket.id === "string" && socket.id.startsWith("BOT:")){
    seatIndex = Number(socket.id.split(":")[1]);
  } else {
    seatIndex = getSeatIndexBySocket(socket.id);
  }
  if (seatIndex === -1) return;

  const need = room.trade.pending[String(seatIndex)];
  if (!need) return;
  if (!Array.isArray(giveIds) || giveIds.length !== need) return;

  const rich = 0;
  const secondRich = 1;
  const secondPoor = st.players.length - 2;
  const poor = st.players.length - 1;

  let to = null;
  if (seatIndex === rich) to = poor;
  if (seatIndex === secondRich) to = secondPoor;
  if (to === null) return;

  const removed = Engine.removeCardsByIds(st.players[seatIndex], giveIds);
  st.players[seatIndex].lastGiven = removed.map(c=>({r:c.r,s:c.s}));
  if (removed.length !== need) return;

  Engine.addCards(st.players[to], removed);
  st.players[to].glowCardIds = removed.map(c=>c.id);
  st.players[to].lastReceived = removed.map(c=>({r:c.r,s:c.s}));

  delete room.trade.pending[String(seatIndex)];

  if (Object.keys(room.trade.pending).length === 0){
    st.phase = "PLAY";
    st.trick.active = false;
    st.trick.rank = null;
    st.trick.count = 0;
    st.trick.lastPlayedBy = null;
    st.trick.passedSet = {};
    for (const p of st.players) p.passed = false;
    st.turnIndex = poor;
    st.message = "Deal start. Poorman begint.";
  } else {
    st.message = "Wachten op andere ruil...";
  }

  broadcastState();
}

io.on("connection", (socket) => {
  // Enforce: only 1 active connection per userId. If a new tab logs in, kick the old one.
  const uid = socket.data?.user?.id;
  if (uid){
    const prev = activeUserSockets.get(uid);
    if (prev && prev !== socket.id){
      const prevSocket = io.sockets.sockets.get(prev);
      if (prevSocket){
        try{ prevSocket.emit("force_logout", { reason: "Je account is ergens anders geopend." }); }catch(_e){}
        try{ prevSocket.disconnect(true); }catch(_e){}
      }
      // remove from seats/queue
      const prevSeat = getSeatIndexBySocket(prev);
      if (prevSeat !== -1){
        room.seats[prevSeat] = { kind: "BOT" };
      }
      room.queue = room.queue.filter(x=>x!==prev);
    }
    activeUserSockets.set(uid, socket.id);
  }

  broadcastLobby();
  if (room.state) sendStateTo(socket);

  socket.on("skin_update", async ({skin}) => {
  skin = String(skin||"").trim();
  if (!ALLOWED_SKINS.includes(skin)) return;
  const userId = socket.data?.user?.id;
  if (!userId) return;

  // Must own the skin
  const owned = await get("SELECT 1 as ok FROM user_skins WHERE user_id = ? AND skin = ? LIMIT 1", [userId, skin]);
  if (!owned) return;

  // Persist
  await run("UPDATE users SET skin = ? WHERE id = ?", [skin, userId]);

  // Update session + socket cache
  socket.request.session.user.skin = skin;
  socket.data.user.skin = skin;
  socket.data.user = socket.request.session.user;
  try{ socket.request.session.save(()=>{}); }catch(_e){}

  // Update seat snapshot
  const idx = getSeatIndexBySocket(socket.id);
  if (idx !== -1 && room.seats[idx] && room.seats[idx].kind==="HUMAN"){
    room.seats[idx].skin = skin;
  }
  broadcastLobby();
  if (room.state) broadcastState();
});

  socket.on("join", ({name}) => {
    // Name is always the account nickname (client can send name, but we ignore it)
    const accountNick = String(socket.data?.user?.nickname || "Speler").trim().slice(0,18);
    name = accountNick;
    socket.data.playerName = accountNick;

    if (getSeatIndexBySocket(socket.id) !== -1) return;

    if (room.state){
      if (!room.queue.includes(socket.id)) room.queue.push(socket.id);
      broadcastLobby();
      return;
    }

    assignJoinerToSeat(socket, name);
    room.afkStrikes[socket.id] = 0;
    pruneBotsToRule();
    ensureMinSeats();
    broadcastLobby();

    if (!room.state){
      startDeal({starterMode:"random"});
    }
  });

  socket.on("action_play", ({rank, count}) => {
    if (!room.state) return;
    const st = room.state;
    if (st.phase !== "PLAY") return;

    const seatIndex = getSeatIndexBySocket(socket.id);
    if (seatIndex === -1) return;
    if (st.turnIndex !== seatIndex) return;

    rank = String(rank);
    count = Number(count);
    if (!Number.isFinite(count) || count < 1) return;
    if (!Engine.RANK_VALUE.hasOwnProperty(rank)) return;

    const res = Engine.applyPlay(st, seatIndex, rank, count);
    if (!res.ok) return;

    resetTurnTimer();

    if (Engine.dealEnded(st)){
      if (Engine.finalizeDeal) Engine.finalizeDeal(st);
      endDealToTradeOrNext();
      return;
    }
    broadcastState();
  });

  socket.on("action_pass", () => {
    if (!room.state) return;
    const st = room.state;
    if (st.phase !== "PLAY") return;

    const seatIndex = getSeatIndexBySocket(socket.id);
    if (seatIndex === -1) return;
    if (st.turnIndex !== seatIndex) return;

    Engine.applyPass(st, seatIndex);

    resetTurnTimer();

    if (Engine.dealEnded(st)){
      if (Engine.finalizeDeal) Engine.finalizeDeal(st);
      endDealToTradeOrNext();
      return;
    }
    broadcastState();
  });

  socket.on("trade_give", ({cardIds}) => {
    handleTradeGive(socket, cardIds);
  });

  socket.on("disconnect", () => {
    const uid = socket.data?.user?.id;
    if (uid && activeUserSockets.get(uid) === socket.id) activeUserSockets.delete(uid);

    delete room.afkStrikes[socket.id];
    room.queue = room.queue.filter(id=>id!==socket.id);
    for (let i=0;i<room.seats.length;i++){
      if (room.seats[i].socketId === socket.id){
        room.seats[i] = {kind:"BOT", name:"BOT", socketId:null, userId:null};
      }
    }
    pruneBotsToRule();
    ensureMinSeats();
    broadcastLobby();

    if (humanCount() === 0){
      room.state = null;
      room.queue = [];
      room.dealNumber = 0;
      room.ranking = null;
      room.trade = { pending:{} };
      broadcastLobby();
    }
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log("Listening on", PORT));