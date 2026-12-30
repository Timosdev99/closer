const http = require("http"), fs = require("fs"), path = require("path");
const { WebSocketServer } = require("ws");

const read = file => fs.readFileSync(file);
const page = read(path.join(__dirname, "index.html")).toString();
const assets = {
  "/favicon.ico": ["image/x-icon", read(path.join(__dirname, "favicon.ico"))],
  "/favicon.svg": ["image/svg+xml", read(path.join(__dirname, "favicon.svg"))],
  "/apple-touch-icon.png": ["image/png", read(path.join(__dirname, "apple-touch-icon.png"))],
  "/og.png": ["image/png", read(path.join(__dirname, "og.png"))],
};
const server = http.createServer((req, res) => {
  const asset = assets[req.url.split("?")[0]];
  if (asset) { res.writeHead(200, { "content-type": asset[0] }); return res.end(asset[1]); }
  // link previews need full URLs; set SITE_URL in production
  const host = /^[\w.:-]+$/.test(req.headers.host || "") ? req.headers.host : "localhost";
  const proto = req.headers["x-forwarded-proto"] === "https" ? "https" : "http";
  const origin = process.env.SITE_URL || proto + "://" + host;
  res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  res.end(page.replaceAll("__ORIGIN__", origin));
});
const wss = new WebSocketServer({ server, maxPayload: 4096 });
const rooms = new Map();

const DECK = {
  ice: ["Say something flirty to me right now.", "What’s your weirdest food combination?", "Tell me one embarrassing moment.", "If you were a Nigerian dish, which would you be and why?", "Am I the hot one or the funny one?", "What fills your For You page?", "What do you do for fun?", "What’s your go-to party song?", "What’s the strangest thing you’ve ever searched online?", "If you could be someone else for a day, who would it be?", "What do people compliment you on most?", "Introvert, extrovert or a bit of both?", "What childhood memory do you hold on to?", "Use your best pick-up line on me.", "What’s an odd little feature you find attractive?"],
  real: ["Once a cheater, always a cheater?", "Have you ever cheated?", "Do you still talk to your ex?", "What’s your deal breaker?", "What are you still healing from?", "What do people misunderstand about you?", "Do you apologise first when you think you’re right?", "Who comes first, your friends or your partner?", "From 1 to 10, how ready are you for a relationship?", "What’s your red flag?", "And what’s your green flag?", "When you’re upset, do you talk, shout or go quiet?", "Marry for love or for money?", "What’s your take on 50-50?", "What are your non-negotiables?", "What would your ex say you need to work on?", "Why did your last relationship end?", "Have you ever ghosted someone? Why?", "What’s one thing you wish your family and friends didn’t say about you?"],
  romance: ["Do you believe in soulmates?", "Big gestures or small consistent ones?", "Define love in one word.", "What does a healthy relationship look like to you?", "Quiet night in or loud night out?", "Describe your type in three words.", "What’s your love language?", "How do you know when you really like someone?", "How do you feel about PDA?", "Is Netflix and chill okay for a first meet-up?", "If we went out for the first time, where would you take me?", "Describe the love scene where you live in three words.", "Clingy or lots of space?", "Calls or texts, and how often?", "Are you a giver or a receiver?"],
  spicy: ["Could you have a one-night stand?", "If I kissed you right now, what would you taste like?", "What turns you on?", "Foreplay or aftercare?", "Sex before marriage: what’s your view?", "Could you have sex after a first meet-up?", "What’s your favourite sex position?"],
};
const BODY_COUNT = "What’s your body count, and does your partner’s matter to you?";
const pick = (a, n) => [...a].sort(() => Math.random() - 0.5).slice(0, n);
const clean = (s, n) => String(s ?? "").trim().slice(0, n);

function deal(r) {
  const spicy = r.players.every(p => p.spicy);
  const deck = [...pick(DECK.ice, 3), ...pick(DECK.real, 3), ...pick(DECK.romance, 3), ...(spicy ? [...pick(DECK.spicy, 3), BODY_COUNT] : [])];
  const cards = deck.map((q, i) => ({ q, to: i % 2, from: null }));
  const own = [];
  for (let i = 0; i < 5; i++) for (const from of [0, 1]) {
    const q = r.players[from].qs[i];
    if (q) own.push({ q, from, to: 1 - from });
  }
  // spread personal questions after the icebreakers
  own.forEach((c, i) => cards.splice(Math.min(cards.length, 3 + i * 2), 0, c));
  return cards;
}

const CHAT_MS = Number(process.env.CHAT_MS) || 60000;

function nextCard(r) {
  clearTimeout(r.timer);
  r.i++;
  r.answer = null;
}

function startChat(r) {
  r.chat = [];
  r.skip = [false, false];
  r.endsAt = Date.now() + CHAT_MS;
  const tick = () => {
    // wait for a player who is reconnecting instead of skipping past them
    if (r.players.some(p => p.ws.readyState !== 1)) return (r.timer = setTimeout(tick, 3000));
    nextCard(r);
    broadcast(r);
  };
  r.timer = setTimeout(tick, CHAT_MS);
}

function broadcast(r) {
  r.players.forEach((p, me) => {
    if (p.ws.readyState !== 1) return;
    const c = r.cards?.[r.i];
    p.ws.send(JSON.stringify({
      code: r.code, me, token: p.token, online: r.players.map(x => x.ws.readyState === 1), names: r.players.map(x => x.name), ready: r.players.map(x => !!x.qs),
      started: !!r.cards, i: r.i, total: r.cards?.length, card: c && { ...c, answer: r.answer },
      chat: r.answer === null ? [] : r.chat, skip: r.answer === null ? [] : r.skip,
      left: r.answer === null ? 0 : Math.max(0, r.endsAt - Date.now()),
      done: !!r.cards && !c,
    }));
  });
}

wss.on("connection", ws => {
  let room, me;
  ws.alive = true;
  ws.on("pong", () => (ws.alive = true));
  ws.on("message", raw => {
    let m;
    try { m = JSON.parse(raw); } catch { return; }
    if (!m) return;
    if (m.type === "rejoin" && !room) {
      const r = rooms.get(clean(m.code, 6));
      const seat = r ? r.players.findIndex(p => p.token === m.token) : -1;
      if (seat < 0) return ws.send(JSON.stringify({ error: "That game has ended." }));
      const old = r.players[seat].ws;
      r.players[seat].ws = ws;
      if (old !== ws) old.close(4000);
      room = r; me = seat;
      clearTimeout(r.expiry);
    } else if (m.type === "join" && !room) {
      let code = clean(m.code, 6).toUpperCase();
      let r = rooms.get(code);
      if (code && (!r || r.players.length > 1)) return ws.send(JSON.stringify({ error: "That room is full or doesn’t exist." }));
      if (!r) {
        code = require("crypto").randomBytes(3).toString("hex").toUpperCase();
        r = { code, players: [], i: 0, answer: null };
        rooms.set(code, r);
      }
      clearTimeout(r.expiry);
      me = r.players.push({ ws, token: require("crypto").randomBytes(16).toString("hex"), name: clean(m.name, 20) || "Mystery", spicy: m.spicy === true, qs: null }) - 1;
      room = r;
    } else if (!room) return;
    else if (m.type === "questions" && !room.cards && Array.isArray(m.qs)) {
      room.players[me].qs = m.qs.slice(0, 5).map(q => clean(q, 140)).filter(Boolean);
      if (room.players.length === 2 && room.players.every(p => p.qs)) room.cards = deal(room);
    } else {
      const c = room.cards?.[room.i];
      if (!c || m.i !== room.i) return;
      if (m.type === "answer" && c.to === me && room.answer === null) {
        room.answer = clean(m.text, 300) || "(passed)";
        startChat(room);
      } else if (room.answer === null) return;
      else if (m.type === "chat") {
        const text = clean(m.text, 300);
        if (text && room.chat.length < 60) room.chat.push({ from: me, text });
      } else if (m.type === "next") {
        room.skip[me] = true;
        if (room.skip.every(Boolean)) nextCard(room);
      }
    }
    broadcast(room);
  });
  ws.on("close", () => {
    if (!room) return;
    broadcast(room);
    // keep an empty room for 30 minutes so players can come back
    if (room.players.every(p => p.ws.readyState !== 1)) {
      clearTimeout(room.expiry);
      const code = room.code;
      room.expiry = setTimeout(() => rooms.delete(code), 30 * 60 * 1000);
    }
  });
});

// drop sockets that silently died 
setInterval(() => wss.clients.forEach(ws => {
  if (!ws.alive) return ws.terminate();
  ws.alive = false;
  ws.ping();
}), 15000);

server.listen(process.env.PORT || 3000, () => console.log("Closer is running on http://localhost:" + (process.env.PORT || 3000)));
