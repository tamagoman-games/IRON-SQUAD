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
    } else if (p.team === g.teams[g.turn]) {
      if (m.t === "move" && !p.done) {
        const u = g.units[m.id];
        if (!u || u.owner !== g.players.indexOf(p)) return;
        const d = distances(g, u)[m.to];
        if (d === undefined || d < 1 || d > u.ap) return;
        u.x = m.to % g.size; u.y = Math.floor(m.to / g.size); u.ap -= d;
      }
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
    const team = g.players.filter(p => p.team === g.teams[g.turn] && on.has(p.pid));
    if (!team.length || !team.every(p => p.done)) return;
    g.turn = (g.turn + 1) % g.teams.length;
    if (g.turn === 0) g.round++;
    g.players.forEach(p => p.done = false);
    g.units.forEach(u => { if (u.team === g.teams[g.turn]) u.ap = MAXAP; });
  }

  async save(g, skip) {
    await this.ctx.storage.put("g", g);
    const on = this.online(skip);
    for (const ws of this.ctx.getWebSockets()) {
      const pid = ws.deserializeAttachment()?.pid;
      const you = g.players.findIndex(p => p.pid === pid);
      if (ws === skip || you < 0) continue;
      const { host, players, ...rest } = g;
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
  g.walls = [];
  for (let i = 0; i < S * S; i++) if (Math.random() < 0.12) g.walls.push(i);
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
      // 先攻チームの初回はAPを減らす
      g.units.push({ owner, team: p.team, x, y, ap: p.team === g.teams[0] ? 4 : MAXAP });
    }
  });
  g.turn = 0; g.round = 1; g.started = true;
}

// 4方向の経路探索。戻り値は {マス番号: 距離}
function distances(g, u) {
  const S = g.size, from = u.y * S + u.x;
  const blocked = new Set([...g.walls, ...g.units.map(v => v.y * S + v.x)]);
  const d = { [from]: 0 }, queue = [from];
  for (const c of queue) {
    if (d[c] >= u.ap) continue;
    for (const n of [c - S, c + S, c % S ? c - 1 : -1, c % S < S - 1 ? c + 1 : -1]) {
      if (n < 0 || n >= S * S || n in d || blocked.has(n)) continue;
      d[n] = d[c] + 1; queue.push(n);
    }
  }
  return d;
}
