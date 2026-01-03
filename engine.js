// Rich Man Poor Man engine (server-authoritative)
// Rules: rank order 3>2>A>K..>5>4; sets of same rank; follow must match count and be higher.
// Trick resets when all non-out players except lastPlayedBy have passed.
// Deal ends when all hands empty. Seats reorder in B pattern (Rich, Poor, 2ndPoor, ... , 2ndRich).
// Trade only top2 and bottom2. After trade, Poor starts next deal. First deal: random starter.

const RANKS = ["4","5","6","7","8","9","10","J","Q","K","A","2","3"]; // ascending
const RANK_VALUE = Object.fromEntries(RANKS.map((r,i)=>[r,i])); // 0..12

function rankHigher(a,b){ return RANK_VALUE[a] > RANK_VALUE[b]; }

function createDeck(numDecks){
  const suits = ["S","H","D","C"];
  const deck = [];
  for (let d=0; d<numDecks; d++){
    for (const s of suits){
      for (const r of RANKS){
        deck.push({ r, s, d, id: `${d}-${r}-${s}` });
      }
    }
  }
  for (let i = deck.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [deck[i], deck[j]] = [deck[j], deck[i]];
  }
  return deck;
}

function sortHand(hand){
  hand.sort((a,b)=>{
    const va = RANK_VALUE[a.r], vb = RANK_VALUE[b.r];
    if (va !== vb) return va - vb;
    return (a.s < b.s ? -1 : a.s > b.s ? 1 : 0);
  });
}

function makeInitialState(seats, {starterMode, starterSeatIndex=null}){
  const playerCount = seats.length;
  const numDecks = playerCount > 6 ? 2 : 1;

  const deck = createDeck(numDecks);

  const players = seats.map((seat, i) => ({
    seatIndex: i,
    name: seat.kind === "HUMAN" ? seat.name : `Bot ${i+1}`,
    kind: seat.kind,
    socketId: seat.socketId,
    hand: [],
    outRank: null,
    passed: false,
    glowCardIds: []
  }));

  let p = 0;
  while (deck.length){
    players[p].hand.push(deck.pop());
    p = (p + 1) % playerCount;
  }
  for (const pl of players) sortHand(pl.hand);

  let starter = 0;
  if (starterMode === "random"){
    starter = Math.floor(Math.random() * playerCount);
  } else if (starterMode === "poor"){
    starter = 1;
  } else if (starterMode === "fixed" && Number.isFinite(starterSeatIndex)){
    starter = starterSeatIndex;
  }

  return {
    phase: "PLAY",
    numDecks,
    players,
    turnIndex: starter,
    trick: {
      active: false,
      rank: null,
      count: 0,
      lastPlayedBy: null,
      passedSet: {},
      pile: []
    },
    finishOrder: [],
    message: ""
  };
}

function nextActiveSeat(state, fromIndex){
  const n = state.players.length;
  for (let step=1; step<=n; step++){
    // Clockwise progression for this project is DECREASING index.
    // This matches the visual seating order: POOR -> 2POOR -> middles -> 2RICH -> RICH (clockwise).
    const i = (fromIndex - step + n) % n;
    if (state.players[i].hand.length > 0) return i;
  }
  return fromIndex;
}

function resetTrick(state, starterIndex){
  for (const p of state.players){
    p.passed = false;
  }
  state.trick.active = false;
  state.trick.rank = null;
  state.trick.count = 0;
  state.trick.lastPlayedBy = null;
  state.trick.passedSet = {};
  state.trick.pile = [];
  // glow lasts only 1 trick
  for (const p of state.players){
    p.glowCardIds = [];
  }
  state.turnIndex = starterIndex;
}

function maybeAssignOut(state, seatIndex){
  const pl = state.players[seatIndex];
  if (pl.outRank === null && pl.hand.length === 0){
    pl.outRank = state.finishOrder.length + 1;
    state.finishOrder.push(seatIndex);
  }
}

function canPlaySet(state, seatIndex, rank, count){
  const pl = state.players[seatIndex];
  if (pl.hand.length === 0) return false;
  if (pl.passed) return false;

  const have = pl.hand.filter(c=>c.r===rank).length;
  if (have < count) return false;

  if (!state.trick.active){
    const maxOfKind = 4 * state.numDecks;
    if (count < 1 || count > maxOfKind) return false;
    return true;
  }

  if (count !== state.trick.count) return false;
  return rankHigher(rank, state.trick.rank);
}

function applyPlay(state, seatIndex, rank, count){
  const pl = state.players[seatIndex];

  if (!canPlaySet(state, seatIndex, rank, count)) {
    return { ok:false, reason:"illegal" };
  }

  let removed = 0;
  const newHand = [];
  for (const c of pl.hand){
    if (c.r === rank && removed < count){
      removed += 1;
    } else {
      newHand.push(c);
    }
  }
  pl.hand = newHand;
  sortHand(pl.hand);

  state.trick.active = true;
  state.trick.rank = rank;
  state.trick.count = count;
  state.trick.lastPlayedBy = seatIndex;

  // record play in current trick pile
  if (!state.trick.pile) state.trick.pile = [];
  state.trick.pile.push({ by: seatIndex, name: pl.name, rank, count });

  state.message = `${pl.name} speelt ${count}x ${rank}`;

  maybeAssignOut(state, seatIndex);

  // advance turn: skip out and (if trick active) skip passed players
  const n = state.players.length;
  let next = seatIndex;
  for (let step=1; step<=n; step++){
    // Clockwise = decreasing index
    const i = (seatIndex - step + n) % n;
    if (state.players[i].hand.length === 0) continue;
    if (state.trick.active && state.players[i].passed) continue;
    next = i; break;
  }
  state.turnIndex = next;

  // If a 3 (highest) is played, nobody can beat it -> end trick immediately
  if (rank === "3"){
    let starter = seatIndex;
    if (state.players[starter].hand.length === 0){
      starter = nextActiveSeat(state, starter);
    }
    resetTrick(state, starter);
    state.message = `3 gespeeld. Slag klaar. Startspeler: ${state.players[state.turnIndex].name}`;
  }

  return { ok:true };
}

function applyPass(state, seatIndex){
  const pl = state.players[seatIndex];
  if (pl.hand.length === 0) return { ok:false, reason:"out" };
  if (pl.passed) return { ok:false, reason:"already_passed" };

  pl.passed = true;
  state.trick.passedSet[String(seatIndex)] = true;
  state.message = `${pl.name} past`;

  if (state.trick.active && state.trick.lastPlayedBy !== null){
    const last = state.trick.lastPlayedBy;
    let allPassed = true;
    for (const p of state.players){
      if (p.hand.length === 0) continue;
      if (p.seatIndex === last) continue;
      if (!p.passed) { allPassed = false; break; }
    }

    if (allPassed){
      let starter = last;
      if (state.players[starter].hand.length === 0){
        starter = nextActiveSeat(state, starter);
      }
      resetTrick(state, starter);
      state.message = `Slag klaar. Startspeler: ${state.players[state.turnIndex].name}`;
      return { ok:true, trickEnded:true };
    }
  }

  let next = seatIndex;
  for (let step=1; step<=state.players.length; step++){
    // Clockwise = decreasing index
    const i = (seatIndex - step + state.players.length) % state.players.length;
    if (state.players[i].hand.length === 0) continue;
    if (state.trick.active && state.players[i].passed) continue;
    next = i;
    break;
  }
  state.turnIndex = next;
  return { ok:true };
}

function dealEnded(state){
  const nonEmpty = state.players.filter(p=>p.hand.length>0).length;
  if (nonEmpty <= 1) return true;
  return state.players.every(p=>p.hand.length === 0);
}

function computeRanking(state){
  const seen = new Set(state.finishOrder);
  for (const p of state.players){
    if (!seen.has(p.seatIndex)){
      state.finishOrder.push(p.seatIndex);
      seen.add(p.seatIndex);
    }
  }
  const order = state.finishOrder.slice();
  const rich = order[0];
  const secondRich = order[1] ?? null;
  const secondPoor = order[order.length-2] ?? null;
  const poor = order[order.length-1];
  return { order, rich, secondRich, secondPoor, poor };
}

function reorderSeatsB(seats, ranking){
  const n = seats.length;
  const order = ranking.order;
  const richSeat = order[0];
  const poorSeat = order[n-1];

  const newIdxOldSeat = [];
  newIdxOldSeat.push(richSeat);
  newIdxOldSeat.push(poorSeat);
  for (let i=n-2; i>=2; i--){
    newIdxOldSeat.push(order[i]);
  }
  if (n >= 2) newIdxOldSeat.push(order[1]);

  const byOld = new Map(seats.map((s,i)=>[i,s]));
  return newIdxOldSeat.map(oldIdx => ({...(byOld.get(oldIdx) || {kind:"BOT", name:"BOT", socketId:null})}));
}

function transferBestCards(fromPlayer, toPlayer, count){
  // best = highest rank
  const sorted = fromPlayer.hand.slice().sort((a,b)=>RANK_VALUE[b.r]-RANK_VALUE[a.r]);
  const take = sorted.slice(0, count);
  const takeIds = new Set(take.map(c=>c.id));
  fromPlayer.hand = fromPlayer.hand.filter(c=>!takeIds.has(c.id));
  toPlayer.hand = toPlayer.hand.concat(take);
  sortHand(fromPlayer.hand);
  sortHand(toPlayer.hand);
  return { cards: take, ids: take.map(c=>c.id) };
}

function removeCardsByIds(player, ids){
  const set = new Set(ids);
  const removed = [];
  const keep = [];
  for (const c of player.hand){
    if (set.has(c.id)) removed.push(c);
    else keep.push(c);
  }
  player.hand = keep;
  sortHand(player.hand);
  return removed;
}

function addCards(player, cards){
  player.hand = player.hand.concat(cards);
  sortHand(player.hand);
}

function startTradePhase(state){
  for (const p of state.players) p.glowCardIds = [];
  state.phase = "TRADE_RICH";
  state.message = "Ruilfase: Richman en Second Richman kiezen kaarten om terug te geven.";
}

module.exports = {
  RANKS, RANK_VALUE, rankHigher,
  makeInitialState,
  canPlaySet,
  applyPlay,
  applyPass,
  dealEnded,
  computeRanking,
  reorderSeatsB,
  transferBestCards,
  removeCardsByIds,
  addCards,
  startTradePhase
};

function finalizeDeal(state){
  // Ensure finishOrder includes the remaining non-empty player as last (poor) when we end early.
  const remaining = state.players.filter(p=>p.hand.length>0).map(p=>p.seatIndex);
  if (remaining.length === 1){
    const idx = remaining[0];
    if (!state.finishOrder.includes(idx)){
      state.finishOrder.push(idx);
      const pl = state.players[idx];
      if (pl.outRank === null) pl.outRank = state.finishOrder.length;
    }
    // Mark everyone else if missing
    const seen = new Set(state.finishOrder);
    for (const p of state.players){
      if (!seen.has(p.seatIndex) && p.hand.length===0){
        state.finishOrder.push(p.seatIndex);
        if (p.outRank === null) p.outRank = state.finishOrder.length;
        seen.add(p.seatIndex);
      }
    }
  }
}
module.exports.finalizeDeal = finalizeDeal;
