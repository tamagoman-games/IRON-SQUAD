import html from "./index.html";

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname === "/ws") {
      const code = (url.searchParams.get("room") || "").toUpperCase();
      if (!/^[A-Z0-9]{5}$/.test(code)) return new Response("bad room", { status: 400 });
      return env.ROOM.get(env.ROOM.idFromName(code)).fetch(req);
    }
    return new Response(html, { headers: { "content-type": "text/html;charset=utf-8" } });
  }
};

const MAXAP = 6;
const BUDGET = 700;
const CLASSES = [
  { name: "ライフルマン", mark: "", cost: 90, range: 8, view: 9, mag: 5, dmg: 1 },
  { name: "衛生兵", mark: "＋", cost: 100, range: 5, view: 9, mag: 5, dmg: 1 },
  { name: "工兵", mark: "工", cost: 100, range: 4, view: 9, mag: 4, dmg: 1 },
  { name: "スナイパー", mark: "狙", cost: 130, range: 14, view: 12, mag: 2, dmg: 2 },
  { name: "サポート", mark: "支", cost: 120, range: 9, view: 9, mag: 8, dmg: 1 },
  { name: "軽装兵", mark: "軽", cost: 80, range: 6, view: 9, mag: 5, dmg: 1 }
];
const DEFAULT = [2, 1, 1, 1, 0, 0];
const valid = s => {
  if (!Array.isArray(s) || s.length !== CLASSES.length || !s.every(n => Number.isInteger(n) && n >= 0)) return false;
  const count = s.reduce((a, n) => a + n, 0);
  return count >= 5 && count <= 8 && s.reduce((a, n, i) => a + n * CLASSES[i].cost, 0) <= BUDGET;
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
        if (g.started) err = "このルームは対戦中です";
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
      if (m.t === "team" && [0, 1, 2, 3].includes(m.team)) p.team = m.team;
      if (m.t === "squad" && valid(m.squad)) p.squad = m.squad;
      if (m.t === "start" && me === g.host && new Set(g.players.map(x => x.team)).size > 1) start(g, ["urban", "field", "indoor"].includes(m.map) ? m.map : "urban");
    } else if (m.t === "lobby" && me === g.host && g.winner !== undefined) {
      g.started = false; delete g.winner; g.players.forEach(x => x.done = false);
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
    if (g.winner === undefined && team.length && team.every(p => p.done)) nextTurn(g);
  }

  async save(g, skip) {
    await this.ctx.storage.put("g", g);
    const on = this.online(skip);
    for (const ws of this.ctx.getWebSockets()) {
      const pid = ws.deserializeAttachment()?.pid;
      const you = g.players.findIndex(p => p.pid === pid);
      if (ws === skip || you < 0) continue;
      const { host, players, seen, logs, units, ...rest } = g;
      rest.classes = CLASSES; rest.budget = BUDGET; rest.squad = players[you].squad || DEFAULT;
      const team = players[you].team;
      if (g.started) {
        const vis = units.map(u => u.team === team || g.winner !== undefined || sees(g, team, u));
        rest.units = units.map((u, i) => !vis[i] ? null : u.team === team ? u : { ...u, ap: "", ammo: "" });
        rest.ghosts = Object.entries(seen[team] || {}).filter(([i, s]) => !vis[i] && g.round - s.round <= 2).map(([, s]) => s);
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
  const S = g.size = g.teams.length > 2 ? 48 : 40;
  g.seen = {}; g.logs = {}; delete g.winner;
  const corners = [[1, 1], [S - 7, S - 7], [S - 7, 1], [1, S - 7]];
  if (Math.random() < 0.5) corners.splice(0, 2, corners[1], corners[0]);
  const spawns = corners.slice(0, g.teams.length);
  // 移動できて、開始地点の遮蔽物の数が偏らないマップが出るまで作り直す
  for (let i = 0; i < 60; i++) {
    makeMap(g, map, spawns);
    if (fair(g, spawns)) break;
  }
  const used = {};
  g.units = [];
  g.players.forEach((p, owner) => {
    const [cx, cy] = corners[g.teams.indexOf(p.team)];
    (p.squad || DEFAULT).flatMap((n, c) => Array(n).fill(c)).forEach(c => {
      const n = used[p.team] = (used[p.team] ?? -1) + 1;
      // 下側の開始地点は内側へ向かって並べる
      const x = cx + n % 6, row = n / 6 | 0, y = cy > S / 2 ? cy + 5 - row : cy + row;
      // 先攻の初回はAP4
      g.units.push({ owner, team: p.team, x, y, c, inj: 0, ammo: CLASSES[c].mag, medic: c === 1, eng: c === 2, ap: p.team === g.teams[0] ? 4 : MAXAP });
    });
  });
  const taken = new Set(g.units.map(u => u.y * S + u.x));
  g.walls = g.walls.filter(i => !taken.has(i)); g.lows = g.lows.filter(i => !taken.has(i));
  g.turn = 0; g.round = 1; g.started = true;
}

const AP = [6, 5, 4, 3, 0];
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
    if (u.team !== team && sees(g, team, u)) (g.seen[team] ||= {})[i] = { x: u.x, y: u.y, round: g.round };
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
  if (m.t === "reload" && u.ap >= 2 && u.ammo < CLASSES[u.c].mag) { u.ap -= 2; u.ammo = CLASSES[u.c].mag; }
  if (m.t === "watch" && u.ap >= 3 && u.ammo && !u.shot) { u.ap = 0; u.watch = u.c === 4 ? 2 : 1; }
  if (m.t !== "tap") return;
  const S = g.size, x = m.to % S, y = Math.floor(m.to / S);
  const t = g.units.find(v => v.x === x && v.y === y && (v.team === u.team || sees(g, u.team, v)));
  if (t && t.team !== u.team) {
    if (t.inj < 4 && u.ap >= 3 && u.ammo && !u.shot && dist(u, t) <= CLASSES[u.c].range && los(g, u, t)) { u.ap -= 3; u.shot = true; shoot(g, u, t); }
  } else if (t) {
    const cost = t.inj === 4 ? 4 : 3;
    if (u.medic && t !== u && t.inj && u.ap >= cost && Math.abs(u.x - x) + Math.abs(u.y - y) === 1) {
      u.ap -= cost; t.inj = t.inj === 4 ? 3 : t.inj - 1;
    }
  } else if (g.walls.includes(m.to) || g.lows.includes(m.to)) {
    if (u.eng && u.ap >= 3 && Math.abs(u.x - x) + Math.abs(u.y - y) === 1) {
      u.ap -= 3; g.walls = g.walls.filter(i => i !== m.to); g.lows = g.lows.filter(i => i !== m.to);
    }
  } else walk(g, u, m.to);
  remember(g);
  checkWin(g);
}

// 1マスずつ移動し、警戒射撃を受ける
function walk(g, u, to) {
  const S = g.size, step = u.inj === 3 ? 2 : 1;
  const known = g.units.filter(v => v.team === u.team || sees(g, u.team, v));
  const blocked = new Set([...g.walls, ...g.lows, ...known.map(v => v.y * S + v.x)]);
  const from = u.y * S + u.x, prev = { [from]: null }, d = { [from]: 0 }, q = [from];
  for (const c of q) for (const n of [c - S, c + S, c % S ? c - 1 : -1, c % S < S - 1 ? c + 1 : -1]) {
    if (n < 0 || n >= S * S || n in d || blocked.has(n) || (d[c] + 1) * step > u.ap) continue;
    d[n] = d[c] + 1; prev[n] = c; q.push(n);
  }
  if (!d[to]) return;
  const path = [];
  for (let c = to; c !== from; c = prev[c]) path.unshift(c);
  for (const c of path) {
    if (u.inj === 4 || g.units.some(v => v.y * S + v.x === c)) break;
    u.x = c % S; u.y = Math.floor(c / S); u.ap = Math.max(0, u.ap - step);
    for (const e of g.units) {
      if (u.inj < 4 && e.team !== u.team && e.watch && e.inj < 4 && e.ammo && dist(e, u) <= CLASSES[e.c].range && los(g, e, u)) {
        e.watch--; shoot(g, e, u);
      }
    }
    remember(g);
  }
}

const alive = (g, team) => g.units.some(u => u.team === team && u.inj < 4);
function checkWin(g) {
  const left = g.teams.filter(t => alive(g, t));
  if (left.length < 2) g.winner = left[0];
}
function nextTurn(g) {
  do {
    g.turn = (g.turn + 1) % g.teams.length;
    if (g.turn === 0) g.round++;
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
    for (let i = 0; i < S * S / 35; i++) {
      let x = rnd(S), y = rnd(S);
      for (let k = rnd(5); k >= 0; k--) { put(W, x, y); Math.random() < 0.5 ? x++ : y++; }
    }
    scatter(L, 0.06);
  } else if (map === "urban") {
    for (let by = 1; by + 8 <= S; by += 10) for (let bx = 1; bx + 8 <= S; bx += 10) {
      const bw = 6 + rnd(3), bh = 6 + rnd(3), mid = bx + (bw >> 1);
      if (inSpawn(bx, by, bw, bh)) continue;
      const doors = [[bx + 1 + rnd(2), by], [bx + bw - 2, by + bh - 1], [bx, by + 2 + rnd(bh - 4)], [bx + bw - 1, by + 2 + rnd(bh - 4)]];
      const inner = by + 1 + rnd(bh - 2);
      for (let y = by; y < by + bh; y++) for (let x = bx; x < bx + bw; x++) {
        const edge = x === bx || y === by || x === bx + bw - 1 || y === by + bh - 1;
        if ((edge && !doors.some(d => d[0] === x && d[1] === y)) || (!edge && x === mid && y !== inner)) put(W, x, y);
      }
      g.roofs.push([bx, by, bw, bh]);
    }
    scatter(L, 0.04);
  } else {
    scatter(L, 0.05);
    for (let line = 8; line < S - 1; line += 8) for (let s = 0; s < S; s += 8) {
      const d1 = s + 1 + rnd(5), d2 = s + 1 + rnd(5);
      for (let i = s; i < Math.min(S, s + 8); i++) {
        if (i !== d1 && i !== d1 + 1) { L.delete(i * S + line); put(W, line, i); }
        else { L.delete(i * S + line - 1); L.delete(i * S + line); L.delete(i * S + line + 1); }
        if (i !== d2 && i !== d2 + 1) { L.delete(line * S + i); put(W, i, line); }
        else { L.delete((line - 1) * S + i); L.delete(line * S + i); L.delete((line + 1) * S + i); }
      }
    }
  }
  g.walls = [...W]; g.lows = [...L].filter(i => !W.has(i));
}

function fair(g, spawns) {
  const S = g.size, all = [...g.walls, ...g.lows];
  const cover = spawns.map(([x, y]) => all.filter(i => Math.hypot(i % S - x - 3, (i / S | 0) - y - 3) <= 11).length);
  if (Math.max(...cover) - Math.min(...cover) > 20) return false;
  const seen = new Set(all), q = [(spawns[0][1] + 2) * S + spawns[0][0] + 2];
  seen.add(q[0]);
  for (const c of q) for (const n of [c - S, c + S, c % S ? c - 1 : -1, c % S < S - 1 ? c + 1 : -1]) {
    if (n >= 0 && n < S * S && !seen.has(n)) { seen.add(n); q.push(n); }
  }
  return spawns.every(([x, y]) => q.includes((y + 2) * S + x + 2));
}
