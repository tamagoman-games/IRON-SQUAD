import html from "./index.html";
import img0 from "./soldier0.png";
import img1 from "./soldier1.png";
import img2 from "./soldier2.png";
import img3 from "./soldier3.png";
import img4 from "./soldier4.png";
import img5 from "./soldier5.png";
const IMAGES = [img0, img1, img2, img3, img4, img5];

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname === "/ws") {
      const code = (url.searchParams.get("room") || "").toUpperCase();
      if (!/^[A-Z0-9]{5}$/.test(code)) return new Response("bad room", { status: 400 });
      return env.ROOM.get(env.ROOM.idFromName(code)).fetch(req);
    }
    const n = url.pathname.match(/^\/soldier([0-5])\.png$/);
    if (n) return new Response(IMAGES[n[1]], { headers: { "content-type": "image/png" } });
    return new Response(html, { headers: { "content-type": "text/html;charset=utf-8" } });
  }
};

const MAXAP = 2;
const CLASSES = [
  { name: "ライフルマン", mark: "", cost: 90, range: 8, view: 9, mag: 5, dmg: 1 },
  { name: "衛生兵", mark: "＋", cost: 100, range: 5, view: 9, mag: 5, dmg: 1 },
  { name: "工兵", mark: "工", cost: 100, range: 4, view: 9, mag: 4, dmg: 1 },
  { name: "スナイパー", mark: "狙", cost: 130, range: 14, view: 12, mag: 2, dmg: 2 },
  { name: "サポート", mark: "支", cost: 120, range: 9, view: 9, mag: 8, dmg: 1 },
  { name: "軽装兵", mark: "軽", cost: 80, range: 6, view: 9, mag: 5, dmg: 1 }
];
// 予算は1ラウンド目300、以降150ずつ増え、直前に負けたチームは+50(上限900)
const budget = (g, team) => {
  const s = g.series;
  if (!s || s.no === 1) return 300;
  return Math.min(900, 300 + 150 * (s.no - 1) + (s.last >= 0 && s.last !== team ? 50 : 0));
};
// 予算内で自動編成(CPUと未編成の人用)
const auto = money => {
  const s = CLASSES.map(() => 0);
  for (const c of [0, 1, 2, 3, 4, 0, 0, 5]) if (CLASSES[c].cost <= money) { s[c]++; money -= CLASSES[c].cost; }
  return s;
};
const squadOf = (g, p) => valid(p.squad, budget(g, p.team)) ? p.squad : auto(budget(g, p.team));
const valid = (s, money) => {
  if (!Array.isArray(s) || s.length !== CLASSES.length || !s.every(n => Number.isInteger(n) && n >= 0)) return false;
  const count = s.reduce((a, n) => a + n, 0);
  return count >= 3 && count <= 8 && s.reduce((a, n, i) => a + n * CLASSES[i].cost, 0) <= money;
};

export class Room {
  constructor(ctx) { this.ctx = ctx; }

  async fetch(req) {
    if (req.headers.get("Upgrade") !== "websocket") return new Response("ws only", { status: 426 });
    const q = new URL(req.url).searchParams;
    const pid = q.get("pid"), name = (q.get("name") || "隊長").slice(0, 12);
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server);
    let g = await this.ctx.storage.get("g");
    let err = "";
    if (!pid) err = "接続できません";
    else if (!g && q.get("create") !== "1") err = "ルームが見つかりません";
    else {
      g = g || { players: [], host: pid, started: false };
      if (!g.players.some(p => p.pid === pid)) {
        if (g.started || g.series) err = "このルームは対戦中です";
        else if (g.players.length >= 8) err = "満員です";
        else g.players.push({ pid, name, team: g.players.length % 2, done: false });
      }
    }
    if (err) {
      server.send(JSON.stringify({ err }));
      server.close(1000, "rejected");
    } else {
      server.serializeAttachment({ pid });
      await this.save(g);
    }
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws, raw) {
    let m;
    try { m = JSON.parse(raw); } catch { return; }
    const g = await this.ctx.storage.get("g");
    const me = ws.deserializeAttachment()?.pid;
    const p = g?.players.find(x => x.pid === me);
    if (!p || !m) return;
    if (!g.started) {
      if (!g.series && m.t === "team" && [0, 1, 2, 3].includes(m.team)) p.team = m.team;
      if (m.t === "squad" && valid(m.squad, budget(g, p.team))) p.squad = m.squad;
      if (!g.series && m.t === "cpu" && me === g.host && [0, 1, 2, 3].includes(m.level)) g.cpu = m.level;
      if (!g.series && m.t === "rule" && me === g.host) {
        if (["hold", "defend", "supply", "hostage"].includes(m.mission)) g.mission = m.mission;
        if ([15, 20, 30].includes(m.limit)) g.limit = m.limit;
      }
      const used = new Set(g.players.map(x => x.team)).size;
      if (m.t === "start" && me === g.host && ((g.mission || "hold") === "hold" ? (g.cpu ? used < 4 : used > 1) : used === (g.cpu ? 1 : 2))) start(g, ["urban", "field", "indoor"].includes(m.map) ? m.map : "urban");
    } else if (m.t === "pin" && m.kind in { 集: 1, 移: 1, 警: 1, 攻: 1 } && m.to >= 0 && m.to < g.size * g.size) {
      const key = g.players.indexOf(p) + m.kind, old = g.pins[key];
      if (old && old.to === m.to) delete g.pins[key]; else g.pins[key] = { to: m.to | 0, kind: m.kind, team: p.team };
    } else if (m.t === "surrender" && g.winner === undefined) {
      const i = g.players.indexOf(p);
      g.units.forEach(u => { if (u.owner === i) { u.inj = 4; u.gone = true; u.watch = false; } });
      if (g.item && g.units[g.item.by]?.gone) g.item.by = null;
      checkWin(g); this.advance(g);
      if (g.winner === undefined && !alive(g, g.teams[g.turn])) { nextTurn(g); this.cpuTurns(g); }
    } else if (m.t === "lobby" && me === g.host && g.winner !== undefined) {
      g.started = false; delete g.winner; delete g.scored;
      if (g.series.over) delete g.series; else g.series.no++; g.players = g.players.filter(x => !x.cpu); g.players.forEach(x => x.done = false);
    } else if (p.team === g.teams[g.turn]) {
      const u = g.units[m.id];
      if (!p.done && u && u.owner === g.players.indexOf(p) && u.inj < 4 && g.winner === undefined) act(g, u, m);
      if (m.t === "end") { p.done = true; this.advance(g); }
    }
    await this.save(g);
  }

  async webSocketClose(ws) {
    try { ws.close(); } catch {}
    const g = await this.ctx.storage.get("g");
    if (!g) return;
    if (g.started) this.advance(g, ws);
    await this.save(g, ws);
  }

  online(skip) {
    return new Set(this.ctx.getWebSockets().filter(w => w !== skip && w.readyState === 1)
      .map(w => w.deserializeAttachment()?.pid));
  }

  // 接続中のチーム全員が終了したら次のチームへ
  advance(g, skip) {
    const on = this.online(skip);
    const t = g.teams[g.turn];
    const team = g.players.filter((p, i) => p.team === t && on.has(p.pid) && g.units.some(u => u.owner === i && u.inj < 4));
    if (g.winner === undefined && team.length && team.every(p => p.done)) {
      nextTurn(g);
      this.cpuTurns(g);
    }
  }

  cpuTurns(g) {
    while (g.winner === undefined && g.teams[g.turn] === g.cpuTeam) { runCpu(g); if (g.winner === undefined) nextTurn(g); }
  }

  async save(g, skip) {
    const s = g.series;
    if (g.started && g.winner !== undefined && !g.scored) {
      g.scored = true; s.last = g.winner;
      if (g.winner >= 0) s.wins[g.winner] = (s.wins[g.winner] || 0) + 1;
      s.over = s.no >= 5 || Object.values(s.wins).some(n => n >= 3);
    }
    const moves = g.moves || [];
    delete g.moves;
    await this.ctx.storage.put("g", g);
    const on = this.online(skip);
    for (const ws of this.ctx.getWebSockets()) {
      const pid = ws.deserializeAttachment()?.pid;
      const you = g.players.findIndex(p => p.pid === pid);
      if (ws === skip || you < 0) continue;
      const { host, players, seen, logs, units, pins, ...rest } = g;
      rest.classes = CLASSES; rest.budget = budget(g, players[you].team); rest.squad = squadOf(g, players[you]);
      const team = players[you].team;
      if (g.started) {
        const vis = units.map(u => u.team === team || g.winner !== undefined || sees(g, team, u));
        rest.units = units.map((u, i) => !vis[i] ? null : u.team === team ? u : { ...u, ap: "", ammo: "" });
        rest.ghosts = Object.entries(seen[team] || {}).filter(([i, s]) => !vis[i] && g.round - s.round <= 2).map(([, s]) => s);
        rest.moves = moves.filter(m => m.now.includes(team)).map(({ now, was, ...m }) => ({ ...m, was: was.includes(team) }));
        rest.pins = Object.values(pins || {}).filter(x => x.team === team);
        if (rest.item && rest.item.by !== null && !vis[rest.item.by]) rest.item = null;
        rest.log = (logs[team] || []).slice(-2);
      }
      try {
        ws.send(JSON.stringify({ ...rest, you, isHost: pid === host,
          players: players.map(p => ({ name: p.name, team: p.team, done: p.done, on: on.has(p.pid) })) }));
      } catch {}
    }
  }
}

function start(g, map) {
  g.teams = [...new Set(g.players.map(p => p.team))].sort();
  g.series ||= { no: 1, wins: {}, last: -1, over: false };
  // ラウンドごとに手番順と攻守を入れ替える
  g.teams.push(...g.teams.splice(0, (g.series.no - 1) % g.teams.length));
  g.cpuTeam = null;
  if (g.cpu) {
    // CPUは人間と同じ人数分の部隊で、最後に行動する
    g.cpuTeam = [0, 1, 2, 3].find(t => !g.teams.includes(t));
    g.teams.push(g.cpuTeam);
    const n = g.players.length;
    for (let i = 0; i < n; i++) g.players.push({ cpu: true, name: "CPU" + (i + 1), team: g.cpuTeam, done: false });
  }
  const S = g.size = g.teams.length > 2 ? 48 : 40;
  g.seen = {}; g.logs = {}; delete g.winner;
  const corners = [[1, 1], [S - 7, S - 7], [S - 7, 1], [1, S - 7]];
  if (Math.random() < 0.5) corners.splice(0, 2, corners[1], corners[0]);
  const spawns = corners.slice(0, g.teams.length);
  g.mission ||= "hold"; g.limit ||= 20; g.pins = {}; g.score = {};
  // 防衛は先攻が守る側。回収と救出は先攻が攻める側
  g.defender = g.mission === "defend" ? g.teams[0] : g.mission === "hold" ? null : g.teams[1];
  const center = t => { const [x, y] = spawns[g.teams.indexOf(t)]; return { x: x + 3, y: y + 3 }; };
  const mid = { x: S >> 1, y: S >> 1 };
  g.zone = g.mission === "hold" ? mid : g.mission === "defend" ? center(g.defender) : null;
  g.home = g.item = null;
  if (g.mission === "supply" || g.mission === "hostage") { g.home = center(g.teams[0]); g.item = { ...center(g.defender), by: null }; }
  // 移動できて、開始地点の遮蔽物の数が偏らないマップが出るまで作り直す
  for (let i = 0; i < 60; i++) {
    makeMap(g, map, spawns);
    if (fair(g, spawns)) break;
  }
  if (g.mission === "hold") {
    const open = i => Math.abs(i % S - mid.x) > 2 || Math.abs((i / S | 0) - mid.y) > 2;
    g.walls = g.walls.filter(open); g.lows = g.lows.filter(open);
  }
  const used = {};
  g.units = [];
  g.players.forEach((p, owner) => {
    const [cx, cy] = corners[g.teams.indexOf(p.team)];
    squadOf(g, p).flatMap((n, c) => Array(n).fill(c)).forEach(c => {
      const n = used[p.team] = (used[p.team] ?? -1) + 1;
      // 下側の開始地点は内側へ向かって並べる
      const x = cx + n % 6, row = n / 6 | 0, y = cy > S / 2 ? cy + 5 - row : cy + row;
      // 先攻の初回はAP4
      g.units.push({ owner, team: p.team, x, y, c, inj: 0, ammo: CLASSES[c].mag, medic: c === 1, eng: c === 2, ap: p.team === g.teams[0] ? 1 : MAXAP });
    });
  });
  const taken = new Set(g.units.map(u => u.y * S + u.x));
  g.walls = g.walls.filter(i => !taken.has(i)); g.lows = g.lows.filter(i => !taken.has(i));
  g.turn = 0; g.round = 1; g.started = true;
}

const AP = [2, 2, 2, 1, 0];
// 1回の移動で進めるマス数
const moveRange = (g, u) => {
  const r = [5, 4, 3, 2, 0][u.inj] + (u.c === 5 ? 1 : 0);
  return g.mission === "hostage" && g.item.by === g.units.indexOf(u) ? Math.ceil(r / 2) : r;
};
const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);

// 壁が間になければ見通せる
function los(g, a, b) {
  if (a.y * g.size + a.x > b.y * g.size + b.x) [a, b] = [b, a];
  const n = Math.max(Math.abs(b.x - a.x), Math.abs(b.y - a.y));
  for (let i = 1; i < n; i++) {
    const x = Math.round(a.x + (b.x - a.x) * i / n), y = Math.round(a.y + (b.y - a.y) * i / n);
    if (wallSet(g).has(y * g.size + x)) return false;
  }
  return true;
}
const sees = (g, team, t) => g.units.some(u => u.team === team && u.inj < 4 && dist(u, t) <= CLASSES[u.c].view && los(g, u, t));
const log = (g, team, s) => (g.logs[team] ||= []).push(s);
const label = (g, u) => g.players[u.owner].name + "の" + CLASSES[u.c].name;

function remember(g) {
  for (const team of g.teams) g.units.forEach((u, i) => {
    if (u.team !== team && sees(g, team, u)) (g.seen[team] ||= {})[i] = { x: u.x, y: u.y, round: g.round, down: u.inj === 4 };
  });
}

function shoot(g, a, t) {
  a.ammo--;
  const dx = Math.sign(a.x - t.x), dy = Math.sign(a.y - t.y), S = g.size;
  const cover = (dx && g.lows.includes(t.y * S + t.x + dx)) || (dy && g.lows.includes((t.y + dy) * S + t.x));
  let r = "遮蔽で防いだ";
  if (cover && !t.blocked) t.blocked = true;
  else {
    const dmg = a.eng && dist(a, t) <= 2 ? 2 : CLASSES[a.c].dmg;
    t.inj = Math.min(4, t.inj + dmg); t.ap = Math.min(t.ap, AP[t.inj]);
    r = ["", "軽傷", "中傷", "重傷", "行動不能"][t.inj];
    if (t.inj === 4) t.watch = false;
  }
  log(g, a.team, "射撃命中: " + r);
  log(g, t.team, label(g, t) + "が撃たれた: " + r);
}

function act(g, u, m) {
  if (m.t === "reload" && u.ap >= 1 && u.ammo < CLASSES[u.c].mag) { u.ap -= 1; u.ammo = CLASSES[u.c].mag; }
  if (m.t === "watch" && u.ap >= 1 && u.ammo) { u.ap = 0; u.watch = u.c === 4 ? 2 : 1; }
  if (m.t !== "tap") return;
  const S = g.size, x = m.to % S, y = Math.floor(m.to / S);
  const t = g.units.find(v => v.x === x && v.y === y && (v.team === u.team || sees(g, u.team, v)));
  if (t && t.team !== u.team) {
    if (t.inj < 4 && u.ap >= 1 && u.ammo && dist(u, t) <= CLASSES[u.c].range && los(g, u, t)) { u.ap -= 1; shoot(g, u, t); }
  } else if (t) {
    const cost = 1;
    if (u.medic && !t.gone && t !== u && t.inj && u.ap >= cost && Math.abs(u.x - x) + Math.abs(u.y - y) === 1) {
      u.ap -= cost; t.inj = t.inj === 4 ? 3 : t.inj - 1;
    }
  } else if (g.walls.includes(m.to) || g.lows.includes(m.to)) {
    if (u.eng && u.ap >= 1 && Math.abs(u.x - x) + Math.abs(u.y - y) === 1) {
      u.ap -= 1; g.walls = g.walls.filter(i => i !== m.to); g.lows = g.lows.filter(i => i !== m.to);
    }
  } else walk(g, u, m.to);
  remember(g);
  checkWin(g);
}

// 1マスずつ移動し、警戒射撃を受ける
function walk(g, u, to) {
  const S = g.size, idx = g.units.indexOf(u), range = moveRange(g, u);
  if (u.ap < 1) return;
  const known = g.units.filter(v => v.team === u.team || sees(g, u.team, v));
  const blocked = new Set([...g.walls, ...g.lows, ...known.map(v => v.y * S + v.x)]);
  const from = u.y * S + u.x, prev = { [from]: null }, d = { [from]: 0 }, q = [from];
  for (const c of q) for (const n of [c - S, c + S, c % S ? c - 1 : -1, c % S < S - 1 ? c + 1 : -1]) {
    if (n < 0 || n >= S * S || n in d || blocked.has(n) || d[c] >= range) continue;
    d[n] = d[c] + 1; prev[n] = c; q.push(n);
  }
  if (!d[to]) return;
  u.ap -= 1;
  const path = [];
  for (let c = to; c !== from; c = prev[c]) path.unshift(c);
  for (const c of path) {
    if (g.winner !== undefined || u.inj === 4 || g.units.some(v => v.y * S + v.x === c)) break;
    const viewers = () => g.teams.filter(t => t === u.team || sees(g, t, u));
    const was = viewers(), px = u.x, py = u.y;
    u.x = c % S; u.y = Math.floor(c / S);
    (g.moves ||= []).push({ i: idx, px, py, x: u.x, y: u.y, team: u.team, c: u.c, was, now: viewers() });
    for (const e of g.units) {
      if (u.inj < 4 && e.team !== u.team && e.watch && e.inj < 4 && e.ammo && dist(e, u) <= CLASSES[e.c].range && los(g, e, u)) {
        e.watch--; shoot(g, e, u);
      }
    }
    remember(g);
    const it = g.item;
    if (it && u.inj < 4 && u.team !== g.defender) {
      if (it.by === null && near(u, it, 1)) { it.by = idx; }
      if (it.by === idx) { it.x = u.x; it.y = u.y; if (near(u, g.home, 2)) g.winner = u.team; }
    }
  }
}

const alive = (g, team) => g.units.some(u => u.team === team && u.inj < 4);
const near = (a, b, r) => Math.abs(a.x - b.x) <= r && Math.abs(a.y - b.y) <= r;
function checkWin(g) {
  if (g.item && g.item.by !== null && g.units[g.item.by].inj === 4) g.item.by = null;
  const left = g.teams.filter(t => alive(g, t));
  if (g.winner === undefined && left.length < 2) g.winner = left[0] ?? -1;
}
// ラウンドの終わりに占領の得点と時間切れを判定
function endRound(g) {
  if (g.zone) {
    const inside = [...new Set(g.units.filter(u => u.inj < 4 && near(u, g.zone, 2)).map(u => u.team))];
    if (inside.length === 1 && inside[0] !== g.defender) {
      const t = inside[0];
      g.score[t] = (g.score[t] || 0) + 1;
      if (g.mission === "defend" && g.score[t] >= 2) g.winner = t;
    }
  }
  if (g.winner !== undefined || g.round <= g.limit) return;
  if (g.mission !== "hold") { g.winner = g.defender; return; }
  const rank = g.teams.map(t => [(g.score[t] || 0) * 100 + g.units.filter(u => u.team === t && u.inj < 4).length, t]).sort((a, b) => b[0] - a[0]);
  g.winner = rank[0][0] === rank[1][0] ? -1 : rank[0][1];
}
function nextTurn(g) {
  do {
    g.turn = (g.turn + 1) % g.teams.length;
    if (g.turn === 0) { g.round++; endRound(g); }
  } while (!alive(g, g.teams[g.turn]));
  g.players.forEach(p => p.done = false);
  for (const u of g.units) {
    u.blocked = false;
    if (u.team === g.teams[g.turn]) { u.ap = AP[u.inj]; u.shot = u.watch = false; }
  }
  remember(g);
}

const cache = new WeakMap();
function wallSet(g) {
  if (!cache.has(g.walls)) cache.set(g.walls, new Set(g.walls));
  return cache.get(g.walls);
}
const rnd = n => Math.random() * n | 0;

function makeMap(g, map, spawns) {
  const S = g.size, W = new Set(), L = new Set();
  const inSpawn = (x, y, bw = 1, bh = 1) => spawns.some(([cx, cy]) => x < cx + 7 && x + bw > cx - 1 && y < cy + 7 && y + bh > cy - 1);
  const put = (set, x, y) => { if (x >= 0 && y >= 0 && x < S && y < S && !inSpawn(x, y)) set.add(y * S + x); };
  const scatter = (set, rate) => { for (let i = 0; i < S * S; i++) if (Math.random() < rate && !W.has(i)) put(set, i % S, i / S | 0); };
  g.roofs = []; g.map = map;
  if (map === "field") {
    for (let i = 0; i < S * S / 22; i++) {
      let x = rnd(S), y = rnd(S);
      const flat = Math.random() < 0.5;
      for (let k = 2 + rnd(5); k > 0; k--) { put(W, x, y); flat ? x++ : y++; }
    }
    scatter(L, 0.04);
  } else if (map === "urban") {
    for (let by = 1; by + 6 <= S; by += 7) for (let bx = 1; bx + 6 <= S; bx += 7) {
      const bw = 5 + rnd(2), bh = 5 + rnd(2), mid = bx + (bw >> 1);
      if (inSpawn(bx, by, bw, bh)) continue;
      const doors = [[bx + 1 + rnd(2), by], [bx + bw - 2, by + bh - 1], [bx, by + 2 + rnd(bh - 4)], [bx + bw - 1, by + 2 + rnd(bh - 4)]];
      const inner = by + 1 + rnd(bh - 2);
      for (let y = by; y < by + bh; y++) for (let x = bx; x < bx + bw; x++) {
        const edge = x === bx || y === by || x === bx + bw - 1 || y === by + bh - 1;
        if ((edge && !doors.some(d => d[0] === x && d[1] === y)) || (!edge && x === mid && y !== inner)) put(W, x, y);
      }
      g.roofs.push([bx, by, bw, bh]);
    }
    scatter(L, 0.03);
  } else {
    scatter(L, 0.03);
    for (let line = 5; line < S - 1; line += 5) for (let s = 0; s < S; s += 5) {
      const d1 = s + 1 + rnd(4), d2 = s + 1 + rnd(4);
      for (let i = s; i < Math.min(S, s + 5); i++) {
        if (i !== d1) { L.delete(i * S + line); put(W, line, i); }
        else { L.delete(i * S + line - 1); L.delete(i * S + line); L.delete(i * S + line + 1); }
        if (i !== d2) { L.delete(line * S + i); put(W, i, line); }
        else { L.delete((line - 1) * S + i); L.delete(line * S + i); L.delete((line + 1) * S + i); }
      }
    }
  }
  g.walls = [...W]; g.lows = [...L].filter(i => !W.has(i));
}

function fair(g, spawns) {
  const S = g.size, all = [...g.walls, ...g.lows];
  const cover = spawns.map(([x, y]) => all.filter(i => Math.hypot(i % S - x - 3, (i / S | 0) - y - 3) <= 11).length);
  if (Math.max(...cover) - Math.min(...cover) > 35) return false;
  const seen = new Set(all), q = [(spawns[0][1] + 2) * S + spawns[0][0] + 2];
  seen.add(q[0]);
  for (const c of q) for (const n of [c - S, c + S, c % S ? c - 1 : -1, c % S < S - 1 ? c + 1 : -1]) {
    if (n >= 0 && n < S * S && !seen.has(n)) { seen.add(n); q.push(n); }
  }
  return spawns.every(([x, y]) => q.includes((y + 2) * S + x + 2));
}

// CPUは自分の部隊が見た情報だけで動き、操作は人間と同じ act() を通す
function runCpu(g) {
  const S = g.size, team = g.cpuTeam, level = g.cpu;
  const adj = (a, b) => Math.abs(a.x - b.x) + Math.abs(a.y - b.y) === 1;
  const tap = (u, t) => act(g, u, { t: "tap", to: t.y * S + t.x });
  for (const u of g.units) {
    if (g.winner !== undefined) return;
    if (u.team !== team || u.inj === 4) continue;
    const c = CLASSES[u.c];
    const friends = g.units.filter(v => v.team === team && v !== u);
    if (u.medic) { const t = friends.find(v => v.inj && adj(u, v)); if (t) tap(u, t); }
    const visible = () => g.units.filter(e => e.team !== team && e.inj < 4 && sees(g, team, e));
    const shootNow = () => {
      const list = visible().filter(e => dist(u, e) <= c.range && los(g, u, e));
      if (level > 1) list.sort((a, b) => b.inj - a.inj || dist(u, a) - dist(u, b));
      if (list[0] && u.ammo) tap(u, list[0]);
    };
    if (!u.ammo) act(g, u, { t: "reload" });
    shootNow();
    if (level > 1) shootNow();
    if (!u.ap || u.inj === 4 || u.ap < AP[u.inj]) continue;
    let goals = visible();
    if (!goals.length) goals = Object.values(g.seen[team] || {}).filter(s => !s.down && g.round - s.round <= 3);
    if (level === 3 && u.medic) { const down = friends.filter(v => v.inj); if (down.length) goals = down; }
    const searching = !goals.length;
    const attackZone = g.zone && g.defender !== team;
    if (attackZone) goals = [g.zone];
    else if (searching && (g.item || g.zone)) goals = [g.item || g.zone];
    if (!goals.length) {
      const e = S - 4, spots = [[S >> 1, S >> 1], [3, 3], [e, e], [e, 3], [3, e]];
      const [x, y] = spots[((g.round / 14 | 0) + u.owner) % spots.length];
      goals = [{ x, y }];
    }
    const block = new Set([...g.walls, ...g.lows]);
    const d = {}, q = goals.map(t => t.y * S + t.x);
    q.forEach(i => d[i] = 0);
    for (const i of q) for (const n of [i - S, i + S, i % S ? i - 1 : -1, i % S < S - 1 ? i + 1 : -1]) {
      if (n >= 0 && n < S * S && !(n in d) && !block.has(n)) { d[n] = d[i] + 1; q.push(n); }
    }
    // 射撃分のAPを残して移動する
    const budget = level === 1 ? Math.min(3, moveRange(g, u)) : moveRange(g, u);
    const known = g.units.filter(v => v.team === team || sees(g, team, v));
    const taken = new Set([...block, ...known.map(v => v.y * S + v.x)]);
    const from = u.y * S + u.x, steps = { [from]: 0 }, open = [from];
    for (const i of open) for (const n of [i - S, i + S, i % S ? i - 1 : -1, i % S < S - 1 ? i + 1 : -1]) {
      if (n >= 0 && n < S * S && !(n in steps) && !taken.has(n) && steps[i] < budget) { steps[n] = steps[i] + 1; open.push(n); }
    }
    const covered = i => level === 3 && goals.some(t => {
      const x = i % S, y = i / S | 0, dx = Math.sign(t.x - x), dy = Math.sign(t.y - y);
      return (dx && g.lows.includes(i + dx)) || (dy && g.lows.includes(i + dy * S));
    });
    const score = i => (d[i] ?? 999) - (covered(i) ? 2.5 : 0);
    const best = open.reduce((a, b) => score(b) < score(a) ? b : a, from);
    if (best !== from) act(g, u, { t: "tap", to: best });
    if (u.inj === 4 || level === 1) continue;
    shootNow();
    if (u.ap) act(g, u, { t: "watch" });
  }
}
