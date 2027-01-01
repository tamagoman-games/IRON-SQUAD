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
      if (m.t === "start" && me === g.host && new Set(g.players.map(x => x.team)).size > 1) start(g);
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
      const team = players[you].team;
      if (g.started) {
        const vis = units.map(u => u.team === team || g.winner !== undefined || sees(g, team, u));
        rest.units = units.map((u, i) => !vis[i] ? null : u.team === team ? u : { ...u, ap: "" });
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

function start(g) {
  g.teams = [...new Set(g.players.map(p => p.team))].sort();
  const S = g.size = g.teams.length > 2 ? 48 : 40;
  g.walls = []; g.lows = []; g.seen = {}; g.logs = {}; delete g.winner;
  for (let i = 0; i < S * S; i++)  {
    const r = Math.random();
    if (r < 0.09) g.walls.push(i); else if (r < 0.15) g.lows.push(i);
  }
  const corners = [[1, 1], [S - 7, S - 7], [S - 7, 1], [1, S - 7]];
  if (Math.random() < 0.5) corners.splice(0, 2, corners[1], corners[0]);
  const used = {};
  g.units = [];
  g.players.forEach((p, owner) => {
    const [cx, cy] = corners[g.teams.indexOf(p.team)];
    for (let k = 0; k < 5; k++) {
      const n = used[p.team] = (used[p.team] ?? -1) + 1;
      const x = cx + n % 6, y = cy + Math.floor(n / 6);
      g.walls = g.walls.filter(w => w !== y * S + x);
      g.lows = g.lows.filter(w => w !== y * S + x);
      // 5人目はメディック。先攻の初回はAP4
      g.units.push({ owner, team: p.team, x, y, inj: 0, ammo: 5, medic: k === 4, ap: p.team === g.teams[0] ? 4 : MAXAP });
    }
  });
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
    if (g.walls.includes(y * g.size + x)) return false;
  }
  return true;
}
const sees = (g, team, t) => g.units.some(u => u.team === team && u.inj < 4 && dist(u, t) <= 9 && los(g, u, t));
const log = (g, team, s) => (g.logs[team] ||= []).push(s);
const label = (g, u) => g.players[u.owner].name + "の" + (u.medic ? "衛生兵" : "兵士");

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
    t.inj++; t.ap = Math.min(t.ap, AP[t.inj]);
    r = ["", "軽傷", "中傷", "重傷", "行動不能"][t.inj];
    if (t.inj === 4) t.watch = false;
  }
  log(g, a.team, "射撃命中: " + r);
  log(g, t.team, label(g, t) + "が撃たれた: " + r);
}

function act(g, u, m) {
  if (m.t === "reload" && u.ap >= 2 && u.ammo < 5) { u.ap -= 2; u.ammo = 5; }
  if (m.t === "watch" && u.ap >= 3 && u.ammo && !u.shot) { u.ap = 0; u.watch = true; }
  if (m.t !== "tap") return;
  const S = g.size, x = m.to % S, y = Math.floor(m.to / S);
  const t = g.units.find(v => v.x === x && v.y === y && (v.team === u.team || sees(g, u.team, v)));
  if (t && t.team !== u.team) {
    if (t.inj < 4 && u.ap >= 3 && u.ammo && !u.shot && dist(u, t) <= 8 && los(g, u, t)) { u.ap -= 3; u.shot = true; shoot(g, u, t); }
  } else if (t) {
    const cost = t.inj === 4 ? 4 : 3;
    if (u.medic && t !== u && t.inj && u.ap >= cost && Math.abs(u.x - x) + Math.abs(u.y - y) === 1) {
      u.ap -= cost; t.inj = t.inj === 4 ? 3 : t.inj - 1;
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
      if (u.inj < 4 && e.team !== u.team && e.watch && e.inj < 4 && e.ammo && dist(e, u) <= 8 && los(g, e, u)) {
        e.watch = false; shoot(g, e, u);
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
