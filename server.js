// Laser VR — servidor de partidas (sin dependencias, solo Node).
// Sirve index.html y conecta a los jugadores con Server-Sent Events.
const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 3000;
const COLORS = ['rojo', 'azul', 'verde', 'amarillo'];
const MAX_HP = 200;       // vida de cada jugador
const VEST = 200;         // protección del chaleco antibalas (viene en los airdrops)
const DAMAGE = 25;        // 8 disparos para eliminar
const RESPAWN_MS = 5000;  // tiempo fuera de juego
const GOAL = 10;          // puntos para ganar
const MAX_PLAYERS = 6;
const MEDKITS = 3;        // botiquines por vida
const HEAL_MS = 5000;     // lo que tarda un botiquín en curar
const DROP_EVERY = [40000, 80000]; // cada cuánto cae un airdrop (al azar entre estos valores)
const DROP_LIFE = 35000;  // cuánto dura en el piso antes de desaparecer

const rooms = new Map();

function getRoom(code) {
  if (!rooms.has(code)) rooms.set(code, { players: new Map(), clients: new Set(), winner: null, drop: null, nextDrop: Date.now() + 20000 });
  return rooms.get(code);
}

function publicState(r) {
  return {
    goal: GOAL, maxHp: MAX_HP, vest: VEST, drop: r.drop,
    winner: r.winner,
    players: [...r.players.values()].map(p => ({
      id: p.id, name: p.name, color: p.color, hp: p.hp, score: p.score,
      alive: p.alive, online: p.online, shirt: p.shirt || null,
      medkits: p.medkits, healing: !!p.healTimer, armor: p.armor || 0,
    })),
  };
}

function broadcast(r, event) {
  const msg = `data: ${JSON.stringify({ ...publicState(r), event: event || null })}\n\n`;
  for (const c of r.clients) c.res.write(msg);
}

function clean(s, max) {
  return String(s || '').replace(/[^\p{L}\p{N} _-]/gu, '').trim().slice(0, max);
}

function readBody(req) {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', (c) => { data += c; if (data.length > 5000) req.destroy(); });
    req.on('end', () => { try { resolve(JSON.parse(data || '{}')); } catch { resolve({}); } });
  });
}

function json(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');

  if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
    // Se lee en cada pedido para que un cambio en index.html se vea sin reiniciar.
    fs.readFile(path.join(__dirname, 'index.html'), (err, html) => {
      if (err) { res.writeHead(500); return res.end('Falta index.html'); }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(html);
    });
    return;
  }

  if (req.method === 'GET' && url.pathname === '/salud') return json(res, 200, { ok: true });

  if (req.method === 'POST' && url.pathname === '/join') {
    const b = await readBody(req);
    const code = clean(b.room, 20).toLowerCase() || 'casa';
    const id = clean(b.id, 40);
    const name = clean(b.name, 16) || 'Jugador';
    const color = COLORS.includes(b.color) ? b.color : null;
    // Color de la remera (Lab) para el modo "detectar persona"
    const shirt = Array.isArray(b.shirt) && b.shirt.length === 3 && b.shirt.every(n => typeof n === 'number' && isFinite(n) && Math.abs(n) < 200)
      ? b.shirt.map(n => Math.round(n * 10) / 10) : null;
    if (!id || !color) return json(res, 400, { error: 'Faltan datos.' });
    const r = getRoom(code);
    const taken = [...r.players.values()].find(p => p.id !== id && p.color === color && p.online);
    if (taken) return json(res, 409, { error: `El color ${color} ya lo tiene ${taken.name}. Elegí otro.` });
    if (!r.players.has(id) && r.players.size >= MAX_PLAYERS) return json(res, 409, { error: 'La sala está llena.' });
    const prev = r.players.get(id);
    r.players.set(id, {
      id, name, color, shirt,
      hp: prev ? prev.hp : MAX_HP, score: prev ? prev.score : 0,
      alive: prev ? prev.alive : true, online: true, lastShot: 0, timer: prev ? prev.timer : null,
      medkits: prev ? prev.medkits : MEDKITS, healTimer: prev ? prev.healTimer : null, armor: prev ? prev.armor : 0,
    });
    broadcast(r, { type: 'join', name });
    return json(res, 200, { ok: true, room: code });
  }

  if (req.method === 'GET' && url.pathname === '/events') {
    const code = clean(url.searchParams.get('room'), 20).toLowerCase();
    const id = clean(url.searchParams.get('id'), 40);
    const r = rooms.get(code);
    if (!r || !r.players.has(id)) { res.writeHead(404); return res.end(); }
    res.writeHead(200, {
      'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive', 'X-Accel-Buffering': 'no',
    });
    res.write('retry: 2000\n\n');
    const client = { id, res };
    r.clients.add(client);
    const p = r.players.get(id);
    p.online = true;
    broadcast(r);
    const ping = setInterval(() => res.write(': ping\n\n'), 15000);
    req.on('close', () => {
      clearInterval(ping);
      r.clients.delete(client);
      const stillHere = [...r.clients].some(c => c.id === id);
      if (stillHere || !r.players.has(id)) return;
      r.players.get(id).online = false;
      broadcast(r);
      setTimeout(() => {
        const pl = r.players.get(id);
        if (pl && !pl.online) { r.players.delete(id); broadcast(r); }
        if (r.players.size === 0 && r.clients.size === 0) rooms.delete(code);
      }, 60000);
    });
    return;
  }

  if (req.method === 'POST' && url.pathname === '/hit') {
    const b = await readBody(req);
    const r = rooms.get(clean(b.room, 20).toLowerCase());
    if (!r) return json(res, 404, { error: 'No existe la sala.' });
    const shooter = r.players.get(clean(b.id, 40));
    if (!shooter || !shooter.alive || r.winner || shooter.healTimer) return json(res, 200, { ok: false });
    const now = Date.now();
    if (now - shooter.lastShot < 250) return json(res, 200, { ok: false });
    shooter.lastShot = now;
    const target = [...r.players.values()].find(p => p.color === b.color && p.id !== shooter.id && p.online);
    if (!target || !target.alive) return json(res, 200, { ok: false });
    // El chaleco absorbe el daño primero
    let dmg = DAMAGE;
    const absorbed = Math.min(target.armor || 0, dmg);
    target.armor = (target.armor || 0) - absorbed; dmg -= absorbed;
    target.hp = Math.max(0, target.hp - dmg);
    const interrupted = !!target.healTimer;
    if (target.healTimer) { clearTimeout(target.healTimer); target.healTimer = null; }
    if (target.hp === 0) {
      target.alive = false;
      shooter.score += 1;
      if (shooter.score >= GOAL) r.winner = shooter.name;
      clearTimeout(target.timer);
      target.timer = setTimeout(() => {
        target.hp = MAX_HP; target.alive = true; target.medkits = MEDKITS; target.armor = 0;
        broadcast(r, { type: 'respawn', to: target.id });
      }, RESPAWN_MS);
      broadcast(r, { type: 'kill', from: shooter.id, to: target.id, fromName: shooter.name, toName: target.name });
    } else {
      broadcast(r, { type: 'hit', from: shooter.id, to: target.id, fromName: shooter.name, toName: target.name, interrupted, armor: absorbed > 0 });
    }
    return json(res, 200, { ok: true, name: target.name });
  }

  if (req.method === 'POST' && url.pathname === '/heal') {
    const b = await readBody(req);
    const r = rooms.get(clean(b.room, 20).toLowerCase());
    if (!r) return json(res, 404, { error: 'No existe la sala.' });
    const p = r.players.get(clean(b.id, 40));
    if (!p || !p.alive || r.winner) return json(res, 200, { ok: false });
    if (p.healTimer) return json(res, 200, { ok: false, why: 'Ya te estás curando' });
    if (p.hp >= MAX_HP) return json(res, 200, { ok: false, why: 'Tenés la vida llena' });
    if (p.medkits <= 0) return json(res, 200, { ok: false, why: 'No te quedan botiquines' });
    p.medkits -= 1;
    p.healTimer = setTimeout(() => {
      p.healTimer = null;
      if (!p.alive) return;
      p.hp = MAX_HP;
      broadcast(r, { type: 'healed', to: p.id });
    }, HEAL_MS);
    broadcast(r, { type: 'heal', to: p.id, ms: HEAL_MS });
    return json(res, 200, { ok: true });
  }

  if (req.method === 'POST' && url.pathname === '/grab') {
    const b = await readBody(req);
    const r = rooms.get(clean(b.room, 20).toLowerCase());
    if (!r) return json(res, 404, { error: 'No existe la sala.' });
    const p = r.players.get(clean(b.id, 40));
    if (!p || !p.alive || !r.drop || r.drop.id !== b.drop) return json(res, 200, { ok: false });
    r.drop = null;
    r.nextDrop = Date.now() + rand(DROP_EVERY);
    p.armor = VEST;                                  // chaleco antibalas nuevo
    broadcast(r, { type: 'grab', to: p.id, name: p.name });
    return json(res, 200, { ok: true });
  }

  if (req.method === 'POST' && url.pathname === '/reset') {
    const b = await readBody(req);
    const r = rooms.get(clean(b.room, 20).toLowerCase());
    if (!r) return json(res, 404, { error: 'No existe la sala.' });
    r.winner = null;
    for (const p of r.players.values()) { clearTimeout(p.timer); clearTimeout(p.healTimer); p.healTimer = null; p.hp = MAX_HP; p.score = 0; p.alive = true; p.medkits = MEDKITS; p.armor = 0; }
    broadcast(r, { type: 'reset' });
    return json(res, 200, { ok: true });
  }

  res.writeHead(404); res.end('No encontrado');
});

// Airdrops: cae una caja en una dirección al azar (rumbo de brújula) cada tanto.
const rand = ([a, b]) => a + Math.random() * (b - a);
setInterval(() => {
  const now = Date.now();
  for (const r of rooms.values()) {
    const online = [...r.players.values()].filter(p => p.online).length;
    if (r.drop && now > r.drop.until) { r.drop = null; r.nextDrop = now + rand(DROP_EVERY); broadcast(r, { type: 'dropgone' }); }
    if (!r.drop && !r.winner && online >= 1 && now > r.nextDrop) {
      r.drop = { id: Math.random().toString(36).slice(2, 8), bearing: Math.round(Math.random() * 360), dist: Math.round((2 + Math.random() * 3) * 10) / 10, at: now, until: now + DROP_LIFE,
        sx: 0.15 + Math.random() * 0.7 };   // posición en pantalla para celulares sin brújula
      broadcast(r, { type: 'drop' });
    }
  }
}, 1000);

server.listen(PORT, () => console.log(`Laser VR escuchando en el puerto ${PORT}`));
