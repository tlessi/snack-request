// ─────────────────────────────────────────────────────────────────────────────
// Duck Pond Snack Board — Cloudflare Worker + Durable Object
// ─────────────────────────────────────────────────────────────────────────────

// ── Helpers ──────────────────────────────────────────────────────────────────

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'Access-Control-Allow-Origin': '*',
    },
  });
}

function err(msg, status = 400) {
  return json({ error: msg }, status);
}

function getNextThursday(from = new Date()) {
  const d = new Date(from);
  const daysUntil = (4 - d.getDay() + 7) % 7 || 7;
  d.setDate(d.getDate() + daysUntil);
  d.setHours(0, 0, 0, 0);
  return d;
}

function getLastThursday(from = new Date()) {
  const d = new Date(from);
  const daysSince = (d.getDay() - 4 + 7) % 7;
  d.setDate(d.getDate() - daysSince);
  d.setHours(0, 0, 0, 0);
  return d;
}

// ── Durable Object ────────────────────────────────────────────────────────────
// One instance per board (we use a single global "main" instance).
// Stores all state in Durable Object storage.
// Manages a set of WebSocket connections for real-time push.

export class SnackBoard {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    this.sessions = new Set(); // active WebSocket connections
  }

  // ── WebSocket broadcast ──
  broadcast(msg) {
    const text = JSON.stringify(msg);
    for (const ws of this.sessions) {
      try { ws.send(text); } catch (_) { this.sessions.delete(ws); }
    }
  }

  // ── State helpers ──
  async getData() {
    const [requests, history, lastReset] = await Promise.all([
      this.state.storage.get('requests'),
      this.state.storage.get('history'),
      this.state.storage.get('lastReset'),
    ]);
    return {
      requests: requests || [],
      history:  history  || [],
      lastReset: lastReset || 0,
    };
  }

  async putData(data) {
    await Promise.all([
      this.state.storage.put('requests', data.requests),
      this.state.storage.put('history',  data.history),
      this.state.storage.put('lastReset', data.lastReset),
    ]);
  }

  // ── Thursday reset logic (server-side) ──
  async maybeReset(data) {
    const lastThursday = getLastThursday().getTime();
    if (lastThursday > data.lastReset && data.requests.length > 0) {
      const sorted = [...data.requests].sort((a, b) => b.votes - a.votes);
      if (sorted[0]) {
        const winner = {
          name:  sorted[0].name,
          votes: sorted[0].votes,
          date:  new Date(lastThursday).toLocaleDateString('en-US', {
            month: 'short', day: 'numeric', year: 'numeric',
          }),
        };
        data.history.unshift(winner);
        if (data.history.length > 20) data.history = data.history.slice(0, 20);
      }
      data.requests  = [];
      data.lastReset = lastThursday;
      await this.putData(data);
      this.broadcast({ type: 'reset', history: data.history });
    }
    return data;
  }

  // ── Route handler ──
  async fetch(request) {
    const url = new URL(request.url);
    const path = url.pathname; // already stripped of /api prefix by worker

    // ── WebSocket upgrade ──
    if (request.headers.get('Upgrade') === 'websocket') {
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      server.accept();
      this.sessions.add(server);

      server.addEventListener('close', () => this.sessions.delete(server));
      server.addEventListener('error', () => this.sessions.delete(server));

      // Send current state immediately on connect
      const data = await this.maybeReset(await this.getData());
      server.send(JSON.stringify({ type: 'state', ...data }));

      return new Response(null, { status: 101, webSocket: client });
    }

    // ── CORS preflight ──
    if (request.method === 'OPTIONS') {
      return new Response(null, {
        headers: {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type',
        },
      });
    }

    // ── REST API ──
    const data = await this.maybeReset(await this.getData());

    // GET /state — full state snapshot
    if (request.method === 'GET' && path === '/state') {
      return json(data);
    }

    // POST /requests — add a new snack request
    if (request.method === 'POST' && path === '/requests') {
      const body = await request.json().catch(() => null);
      if (!body?.name?.trim()) return err('Snack name required');

      const name = body.name.trim().slice(0, 60);
      if (data.requests.find(r => r.name.toLowerCase() === name.toLowerCase())) {
        return err('That snack is already in the pond!');
      }

      const req = {
        id:        crypto.randomUUID(),
        name,
        note:      (body.note   || '').trim().slice(0, 200),
        author:    (body.author || 'Anonymous Duck').trim().slice(0, 40),
        votes:     1,
        createdAt: Date.now(),
      };

      data.requests.unshift(req);
      await this.putData(data);
      this.broadcast({ type: 'requests', requests: data.requests });
      return json(req, 201);
    }

    // POST /requests/:id/vote — upvote a request
    if (request.method === 'POST' && path.match(/^\/requests\/[^/]+\/vote$/)) {
      const id = path.split('/')[2];
      const req = data.requests.find(r => r.id === id);
      if (!req) return err('Request not found', 404);
      req.votes++;
      await this.putData(data);
      this.broadcast({ type: 'requests', requests: data.requests });
      return json(req);
    }

    // DELETE /requests/:id — remove a request (admin use)
    if (request.method === 'DELETE' && path.match(/^\/requests\/[^/]+$/)) {
      const id = path.split('/')[2];
      data.requests = data.requests.filter(r => r.id !== id);
      await this.putData(data);
      this.broadcast({ type: 'requests', requests: data.requests });
      return json({ ok: true });
    }

    // POST /quacks — increment global quack counter
    if (request.method === 'POST' && path === '/quacks') {
      let count = (await this.state.storage.get('quackCount')) || 0;
      count++;
      await this.state.storage.put('quackCount', count);
      this.broadcast({ type: 'quackCount', count });
      return json({ count });
    }

    // GET /quacks — get current quack counter
    if (request.method === 'GET' && path === '/quacks') {
      const count = (await this.state.storage.get('quackCount')) || 0;
      return json({ count });
    }

    return err('Not found', 404);
  }
}

// ── Main Worker ───────────────────────────────────────────────────────────────

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    // Route /api/* and WebSocket /ws to the Durable Object
    if (url.pathname.startsWith('/api/') || url.pathname === '/ws') {
      const id = env.SNACK_BOARD.idFromName('main');
      const stub = env.SNACK_BOARD.get(id);

      // Rewrite URL to strip /api prefix before forwarding
      const newUrl = new URL(request.url);
      if (url.pathname.startsWith('/api/')) {
        newUrl.pathname = url.pathname.slice(4); // strip '/api'
      } else {
        newUrl.pathname = '/ws-upgrade'; // WebSocket path
      }

      // For WebSocket, forward Upgrade header intact
      return stub.fetch(new Request(newUrl.toString(), request));
    }

    // Serve the frontend HTML for all other routes
    return new Response(HTML, {
      headers: { 'Content-Type': 'text/html; charset=utf-8' },
    });
  },
};

// ── Frontend HTML ─────────────────────────────────────────────────────────────
// Inlined so the Worker serves everything as a single deployment.
// The JS is completely rewritten to use the API + WebSocket instead of localStorage.

const HTML = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>🦆 Duck Pond Snack Board</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Fredoka+One&family=Nunito:wght@400;600;700;800&display=swap" rel="stylesheet">
<style>
/* ── Reset & base ── */
*,*::before,*::after{box-sizing:border-box;margin:0;padding:0}
:root{
  --sky:#b8e4f9;--pond:#5ab4d6;--pond-deep:#3a8fad;--grass:#6dbf5b;
  --yellow:#f9c846;--orange:#f47c3c;--white:#fffdf7;--card:#fff;
  --text:#2d4a22;--text-light:#5a7a4a;--shadow:rgba(0,80,40,.13);
  --radius:18px;--font-display:'Fredoka One',cursive;--font-body:'Nunito',sans-serif;
}
html{font-family:var(--font-body);color:var(--text);min-height:100vh;overflow-x:hidden}
body{min-height:100vh;overflow-x:hidden;position:relative}

/* ── Animated background ── */
.bg-scene{position:fixed;inset:0;z-index:0;pointer-events:none;overflow:hidden}
.bg-sky{position:absolute;inset:0;background:linear-gradient(180deg,#a8d8f0 0%,#d4eef9 55%,#b5dba0 55%,#6dbf5b 100%)}
.cloud{position:absolute;background:#fff;border-radius:50px;opacity:.85;animation:drift linear infinite}
.cloud::before,.cloud::after{content:'';position:absolute;background:#fff;border-radius:50%}
.cloud-1{width:110px;height:36px;top:8%;animation-duration:38s;animation-delay:-12s;left:-120px}
.cloud-1::before{width:60px;height:52px;top:-28px;left:16px}
.cloud-1::after{width:44px;height:40px;top:-20px;left:52px}
.cloud-2{width:80px;height:28px;top:18%;animation-duration:52s;animation-delay:-30s;left:-90px}
.cloud-2::before{width:44px;height:40px;top:-22px;left:10px}
.cloud-2::after{width:34px;height:30px;top:-14px;left:40px}
.cloud-3{width:130px;height:42px;top:5%;animation-duration:44s;animation-delay:-5s;left:-140px}
.cloud-3::before{width:70px;height:60px;top:-34px;left:20px}
.cloud-3::after{width:50px;height:46px;top:-24px;left:66px}
@keyframes drift{from{transform:translateX(0)}to{transform:translateX(calc(100vw + 200px))}}
.bg-grass{position:absolute;bottom:0;left:0;right:0;height:38%;background:linear-gradient(180deg,#6dbf5b 0%,#4a9e3a 100%);border-radius:60% 60% 0 0 / 30px 30px 0 0}
.bg-pond{position:absolute;bottom:6%;left:50%;transform:translateX(-50%);width:min(520px,90vw);height:140px;background:radial-gradient(ellipse 100% 100% at 50% 60%,var(--pond-deep),var(--pond));border-radius:50%;overflow:hidden;box-shadow:0 4px 32px rgba(60,160,200,.3)}
.ripple{position:absolute;border:2px solid rgba(255,255,255,.3);border-radius:50%;animation:rippleOut 3s ease-out infinite}
.ripple-1{width:40px;height:20px;left:20%;top:55%;animation-delay:0s}
.ripple-2{width:60px;height:28px;left:55%;top:60%;animation-delay:1s}
.ripple-3{width:30px;height:15px;left:70%;top:40%;animation-delay:2s}
.ripple-4{width:50px;height:22px;left:35%;top:35%;animation-delay:.5s}
@keyframes rippleOut{0%{transform:scale(.2);opacity:.8}100%{transform:scale(2.5);opacity:0}}
.lily{position:absolute;font-size:20px;animation:bobLily 4s ease-in-out infinite}
.lily-1{left:12%;top:50%;animation-delay:0s}.lily-2{left:50%;top:65%;animation-delay:1.5s}.lily-3{left:75%;top:45%;animation-delay:.8s}
@keyframes bobLily{0%,100%{transform:translateY(0) rotate(-8deg)}50%{transform:translateY(-5px) rotate(8deg)}}
.lily::after{content:'🌿'}
.pond-duck{position:absolute;font-size:22px;animation:float 5s ease-in-out infinite}
.pond-duck-1{left:15%;top:40%;animation-delay:0s}.pond-duck-2{left:45%;top:55%;animation-delay:1.8s}.pond-duck-3{left:72%;top:38%;animation-delay:3.5s}
@keyframes float{0%,100%{transform:translateY(0) scaleX(1)}50%{transform:translateY(-8px) scaleX(-1)}}
.reed{position:absolute;bottom:0;width:8px;border-radius:4px 4px 0 0;background:linear-gradient(180deg,#8B6914,#5a4010);transform-origin:bottom center;animation:sway 3s ease-in-out infinite}
.reed::before{content:'🌾';position:absolute;top:-22px;left:-6px;font-size:18px}
.reed-1{height:60px;left:8%;animation-delay:0s}.reed-2{height:80px;left:14%;animation-delay:.4s}.reed-3{height:55px;right:8%;animation-delay:.7s}.reed-4{height:70px;right:14%;animation-delay:1.1s}.reed-5{height:65px;left:5%;animation-delay:1.6s}
@keyframes sway{0%,100%{transform:rotate(-6deg)}50%{transform:rotate(6deg)}}

/* ── Quack counter ── */
.quack-counter{position:fixed;top:16px;left:16px;z-index:100;display:flex;flex-direction:column;align-items:center;gap:4px;cursor:pointer;user-select:none;background:rgba(255,253,247,.92);border-radius:16px;padding:8px 10px;box-shadow:0 2px 12px var(--shadow);border:2px solid var(--yellow);backdrop-filter:blur(6px)}
.quack-duck-btn{background:none;border:none;font-size:28px;cursor:pointer;transition:transform .1s;line-height:1}
.quack-duck-btn.bonk{animation:bonk .22s ease-out}
@keyframes bonk{0%{transform:rotate(0)}30%{transform:rotate(-25deg) scale(1.2)}70%{transform:rotate(10deg)}100%{transform:rotate(0)}}
.quack-label{font-family:var(--font-body);font-size:9px;font-weight:700;color:var(--text-light);text-transform:uppercase;letter-spacing:.5px}
.quack-count-bubble{background:var(--yellow);color:var(--text);font-weight:800;font-size:13px;border-radius:12px;min-width:26px;padding:2px 6px;text-align:center;transition:transform .15s}
.quack-count-bubble.pop{animation:pop .22s ease-out}
@keyframes pop{0%{transform:scale(1)}50%{transform:scale(1.5)}100%{transform:scale(1)}}
.quack-float{position:fixed;pointer-events:none;z-index:200;font-family:var(--font-display);font-size:15px;color:var(--orange);text-shadow:0 1px 4px rgba(0,0,0,.2);animation:floatUp .95s ease-out forwards}
@keyframes floatUp{0%{opacity:1;transform:translateY(0)}100%{opacity:0;transform:translateY(-48px)}}

/* ── Online indicator ── */
.online-badge{position:fixed;top:16px;right:16px;z-index:100;display:flex;align-items:center;gap:6px;background:rgba(255,253,247,.92);border-radius:12px;padding:6px 10px;box-shadow:0 2px 12px var(--shadow);border:2px solid var(--grass);backdrop-filter:blur(6px);font-size:12px;font-weight:700;color:var(--text)}
.online-dot{width:8px;height:8px;background:#4caf50;border-radius:50%;animation:pulse 2s infinite}
.online-dot.offline{background:#f44336;animation:none}
@keyframes pulse{0%,100%{opacity:1}50%{opacity:.4}}

/* ── Layout ── */
.container{position:relative;z-index:10;max-width:680px;margin:0 auto;padding:24px 16px 60px}

/* ── Header ── */
header{text-align:center;padding:32px 0 24px;position:relative}
.duck-mascot{font-size:56px;display:block;margin-bottom:8px;filter:drop-shadow(0 4px 8px rgba(0,0,0,.2));animation:waddle 2.5s ease-in-out infinite}
@keyframes waddle{0%,100%{transform:rotate(-6deg)}50%{transform:rotate(6deg)}}
h1{font-family:var(--font-display);font-size:clamp(2rem,6vw,3rem);color:var(--text);line-height:1.1;text-shadow:0 2px 8px rgba(255,255,255,.6)}
h1 .quack{color:var(--orange)}
.header-sub{color:var(--text-light);font-size:1rem;margin-top:8px;font-weight:600}
.reset-badge{display:inline-flex;align-items:center;gap:6px;background:rgba(255,255,255,.7);border-radius:20px;padding:6px 14px;margin-top:12px;font-size:.85rem;font-weight:700;color:var(--text);backdrop-filter:blur(4px);box-shadow:0 2px 8px var(--shadow)}

/* ── Add button ── */
.add-btn{display:block;width:100%;max-width:340px;margin:0 auto 28px;padding:14px 28px;background:linear-gradient(135deg,var(--yellow),var(--orange));border:none;border-radius:50px;font-family:var(--font-display);font-size:1.1rem;color:#fff;cursor:pointer;box-shadow:0 4px 16px rgba(244,124,60,.35);transition:transform .15s,box-shadow .15s;text-shadow:0 1px 3px rgba(0,0,0,.2)}
.add-btn:hover{transform:translateY(-2px) scale(1.02);box-shadow:0 6px 24px rgba(244,124,60,.45)}
.add-btn:active{transform:scale(.97)}

/* ── Section labels ── */
.section-label{display:flex;align-items:center;justify-content:space-between;margin-bottom:12px}
.section-label h2{font-family:var(--font-display);font-size:1.3rem;color:var(--text)}
.count{background:var(--pond);color:#fff;border-radius:20px;padding:2px 10px;font-size:.8rem;font-weight:700}

/* ── Request cards ── */
.requests-list{display:flex;flex-direction:column;gap:12px;margin-bottom:32px}
.request-card{background:var(--card);border-radius:var(--radius);padding:14px 16px;display:flex;gap:14px;align-items:flex-start;box-shadow:0 3px 16px var(--shadow);border:2px solid transparent;transition:transform .15s,box-shadow .15s;position:relative}
.request-card:hover{transform:translateY(-2px);box-shadow:0 6px 24px var(--shadow)}
.request-card.rank-1{border-color:var(--yellow);background:linear-gradient(135deg,#fffae8,#fff)}
.request-card.rank-2{border-color:#c0c0c0;background:linear-gradient(135deg,#f5f5f5,#fff)}
.request-card.rank-3{border-color:#cd7f32;background:linear-gradient(135deg,#fdf3e8,#fff)}
.rank-badge{position:absolute;top:-10px;left:12px;background:var(--yellow);color:var(--text);font-weight:800;font-size:.72rem;padding:2px 10px;border-radius:12px;box-shadow:0 2px 6px rgba(0,0,0,.15)}
.rank-1 .rank-badge{background:var(--yellow)}.rank-2 .rank-badge{background:#c0c0c0}.rank-3 .rank-badge{background:#cd7f32;color:#fff}
.vote-btn{background:var(--white);border:2px solid var(--pond);border-radius:14px;padding:8px 12px;display:flex;flex-direction:column;align-items:center;gap:2px;cursor:pointer;transition:all .15s;min-width:52px;font-family:var(--font-body)}
.vote-btn:hover{background:var(--pond);transform:scale(1.05)}
.vote-btn.voted{background:var(--pond);border-color:var(--pond-deep)}
.vote-arrow{font-size:20px}
.vote-count{font-weight:800;font-size:.85rem;color:var(--text)}
.vote-btn.voted .vote-count{color:#fff}
.card-body{flex:1;min-width:0}
.card-name{font-family:var(--font-display);font-size:1.1rem;color:var(--text);margin-bottom:4px}
.card-note{font-size:.85rem;color:var(--text-light);margin-bottom:4px;line-height:1.4}
.card-author{font-size:.78rem;color:var(--text-light);font-weight:600}
.empty-state{text-align:center;padding:40px 20px;color:var(--text-light)}
.empty-state .emoji{font-size:48px;display:block;margin-bottom:12px}

/* ── Divider ── */
.divider{border:none;border-top:3px dashed rgba(90,180,214,.3);margin:8px 0 28px}

/* ── History ── */
.history-grid{display:flex;flex-direction:column;gap:10px}
.history-card{background:rgba(255,255,255,.8);backdrop-filter:blur(4px);border-radius:14px;padding:12px 16px;display:flex;align-items:center;gap:12px;box-shadow:0 2px 10px var(--shadow)}
.history-icon{font-size:24px}
.history-body{flex:1}
.history-name{font-weight:800;font-size:.95rem;color:var(--text)}
.history-meta{font-size:.78rem;color:var(--text-light)}
.history-votes{font-family:var(--font-display);font-size:.9rem;color:var(--pond-deep);white-space:nowrap}
.history-empty{text-align:center;color:var(--text-light);font-size:.9rem;padding:20px}

/* ── Modal ── */
.modal-overlay{position:fixed;inset:0;z-index:500;background:rgba(45,74,34,.45);backdrop-filter:blur(4px);display:flex;align-items:center;justify-content:center;opacity:0;pointer-events:none;transition:opacity .25s}
.modal-overlay.open{opacity:1;pointer-events:all}
.modal{background:var(--card);border-radius:24px;width:min(480px,94vw);max-height:90vh;overflow-y:auto;box-shadow:0 20px 60px rgba(0,0,0,.25);transform:scale(.92) translateY(20px);transition:transform .25s;border:3px solid var(--yellow)}
.modal-overlay.open .modal{transform:scale(1) translateY(0)}
.modal-top{display:flex;align-items:center;justify-content:space-between;padding:18px 20px 0}
.modal-title{font-family:var(--font-display);font-size:1.3rem;color:var(--text)}
.modal-duck{font-size:28px;animation:waddle 1.5s ease-in-out infinite}
.close-btn{background:none;border:2px solid var(--text-light);border-radius:50%;width:32px;height:32px;font-size:16px;cursor:pointer;color:var(--text-light);display:flex;align-items:center;justify-content:center;transition:all .15s}
.close-btn:hover{background:var(--text-light);color:#fff}
.modal-body{padding:16px 20px 22px}
.form-group{margin-bottom:16px}
.form-group label{display:block;font-weight:700;font-size:.9rem;margin-bottom:6px;color:var(--text)}
.form-group input,.form-group textarea{width:100%;border:2px solid #e0e8d8;border-radius:12px;padding:10px 14px;font-family:var(--font-body);font-size:.95rem;color:var(--text);background:var(--white);outline:none;transition:border-color .2s}
.form-group input:focus,.form-group textarea:focus{border-color:var(--pond)}
.form-group textarea{resize:vertical;min-height:70px}
.submit-btn{width:100%;padding:13px;background:linear-gradient(135deg,var(--yellow),var(--orange));border:none;border-radius:50px;font-family:var(--font-display);font-size:1.05rem;color:#fff;cursor:pointer;box-shadow:0 3px 12px rgba(244,124,60,.3);transition:transform .15s;text-shadow:0 1px 3px rgba(0,0,0,.2);margin-top:4px}
.submit-btn:hover{transform:scale(1.02)}
.submit-btn:disabled{opacity:.6;cursor:not-allowed;transform:none}

/* ── Toast ── */
.toast{position:fixed;bottom:24px;left:50%;transform:translateX(-50%) translateY(20px);background:var(--text);color:#fff;padding:10px 22px;border-radius:24px;font-weight:700;font-size:.9rem;opacity:0;transition:opacity .25s,transform .25s;pointer-events:none;z-index:999;white-space:nowrap}
.toast.show{opacity:1;transform:translateX(-50%) translateY(0)}
</style>
</head>
<body>

<!-- Quack Counter -->
<div class="quack-counter" onclick="quackCounter()">
  <button class="quack-duck-btn" id="quackDuckBtn" aria-label="Quack!">🦆</button>
  <div class="quack-label">Quack Counter</div>
  <div class="quack-count-bubble" id="quackCountBubble">0</div>
</div>

<!-- Online indicator -->
<div class="online-badge" id="onlineBadge">
  <div class="online-dot offline" id="onlineDot"></div>
  <span id="onlineText">Connecting…</span>
</div>

<!-- Animated background -->
<div class="bg-scene">
  <div class="bg-sky"></div>
  <div class="cloud cloud-1"></div>
  <div class="cloud cloud-2"></div>
  <div class="cloud cloud-3"></div>
  <div class="bg-grass"></div>
  <div class="bg-pond">
    <div class="ripple ripple-1"></div><div class="ripple ripple-2"></div>
    <div class="ripple ripple-3"></div><div class="ripple ripple-4"></div>
    <div class="lily lily-1"></div><div class="lily lily-2"></div><div class="lily lily-3"></div>
    <div class="pond-duck pond-duck-1">🦆</div>
    <div class="pond-duck pond-duck-2">🐥</div>
    <div class="pond-duck pond-duck-3">🦆</div>
  </div>
  <div class="reed reed-1"></div><div class="reed reed-2"></div>
  <div class="reed reed-3"></div><div class="reed reed-4"></div><div class="reed reed-5"></div>
</div>

<div class="container">
  <header>
    <span class="duck-mascot">🦆</span>
    <h1>Pond Snack<br><span class="quack">Board!</span></h1>
    <p class="header-sub">Vote for the snacks you want at the pond this week!</p>
    <div class="reset-badge">
      <span class="duck-icon">🌿</span>
      <span>Resets every <strong>Thursday</strong> · Next: <strong id="nextReset">–</strong></span>
    </div>
  </header>

  <button class="add-btn" onclick="quack(); openModal()">🦆 Request a Snack</button>

  <div class="section-label">
    <h2>🪺 This Week's Requests</h2>
    <span class="count" id="requestCount">0</span>
  </div>
  <div class="requests-list" id="requestsList"></div>

  <div class="divider"></div>

  <div class="section-label">
    <h2>🏆 Hall of Quack</h2>
    <span class="count" id="historyCount">0</span>
  </div>
  <div class="history-grid" id="historyGrid"></div>
</div>

<!-- Modal -->
<div class="modal-overlay" id="modalOverlay" onclick="handleOverlayClick(event)">
  <div class="modal">
    <div class="modal-top">
      <div class="modal-title">New Snack Request 🪴</div>
      <div style="display:flex;gap:8px;align-items:center">
        <span class="modal-duck">🦆</span>
        <button class="close-btn" onclick="quack(); closeModal()">✕</button>
      </div>
    </div>
    <div class="modal-body">
      <div class="form-group">
        <label>Snack Name *</label>
        <input type="text" id="snackName" placeholder="e.g. Goldfish crackers, Bread crumbs…" maxlength="60">
      </div>
      <div class="form-group">
        <label>Why We Need It</label>
        <textarea id="snackNote" placeholder="Quack quack, make your case…" maxlength="200"></textarea>
      </div>
      <div class="form-group">
        <label>Your Name</label>
        <input type="text" id="authorName" placeholder="Anonymous Duck" maxlength="40">
      </div>
      <button class="submit-btn" id="submitBtn" onclick="submitRequest()">🦆 Submit Request!</button>
    </div>
  </div>
</div>

<div class="toast" id="toast"></div>

<script>
// ── Audio (quack) ──────────────────────────────────────────────────────────
const AudioCtx = window.AudioContext || window.webkitAudioContext;
let audioCtx = null;

function quack() {
  try {
    if (!audioCtx) audioCtx = new AudioCtx();
    if (audioCtx.state === 'suspended') audioCtx.resume();
    // Synthesised quack — reliable cross-browser, no file dependency
    const osc = audioCtx.createOscillator();
    const gain = audioCtx.createGain();
    osc.connect(gain); gain.connect(audioCtx.destination);
    osc.type = 'sawtooth';
    osc.frequency.setValueAtTime(380, audioCtx.currentTime);
    osc.frequency.exponentialRampToValueAtTime(180, audioCtx.currentTime + 0.12);
    gain.gain.setValueAtTime(0.28, audioCtx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, audioCtx.currentTime + 0.18);
    osc.start(); osc.stop(audioCtx.currentTime + 0.18);
  } catch(_) {}
}

// ── State ─────────────────────────────────────────────────────────────────
let requests = [];
let history  = [];
let votedIds = new Set(JSON.parse(localStorage.getItem('duckVoted') || '[]'));
let quackCount = 0;

// ── WebSocket ──────────────────────────────────────────────────────────────
let ws = null;
let wsReconnectTimer = null;

function wsConnect() {
  clearTimeout(wsReconnectTimer);
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  ws = new WebSocket(\`\${proto}://\${location.host}/ws\`);

  ws.onopen = () => {
    setOnline(true);
  };

  ws.onmessage = (e) => {
    const msg = JSON.parse(e.data);
    if (msg.type === 'state') {
      requests = msg.requests;
      history  = msg.history;
      render();
    } else if (msg.type === 'requests') {
      requests = msg.requests;
      render();
    } else if (msg.type === 'history') {
      history = msg.history;
      render();
    } else if (msg.type === 'reset') {
      requests = [];
      history  = msg.history;
      votedIds = new Set();
      localStorage.removeItem('duckVoted');
      render();
      showToast('🌅 Thursday reset! New week, new snacks!');
    } else if (msg.type === 'quackCount') {
      quackCount = msg.count;
      document.getElementById('quackCountBubble').textContent = quackCount;
    }
  };

  ws.onclose = () => {
    setOnline(false);
    wsReconnectTimer = setTimeout(wsConnect, 3000);
  };

  ws.onerror = () => {
    ws.close();
  };
}

function setOnline(online) {
  const dot  = document.getElementById('onlineDot');
  const text = document.getElementById('onlineText');
  if (online) {
    dot.classList.remove('offline');
    text.textContent = 'Live';
  } else {
    dot.classList.add('offline');
    text.textContent = 'Reconnecting…';
  }
}

// ── API helpers ────────────────────────────────────────────────────────────
async function api(method, path, body) {
  const res = await fetch('/api' + path, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  return res.json();
}

// ── Date helpers ──────────────────────────────────────────────────────────
function getNextThursday(from = new Date()) {
  const d = new Date(from);
  const daysUntil = (4 - d.getDay() + 7) % 7 || 7;
  d.setDate(d.getDate() + daysUntil);
  d.setHours(0,0,0,0);
  return d;
}

function formatNextReset() {
  const next = getNextThursday();
  const days = Math.floor((next - new Date()) / 86400000);
  if (days === 0) return 'Today!';
  if (days === 1) return 'Tomorrow';
  return \`\${next.toLocaleDateString('en-US',{month:'short',day:'numeric'})} (\${days}d)\`;
}

// ── UI actions ────────────────────────────────────────────────────────────
function openModal() {
  document.getElementById('modalOverlay').classList.add('open');
  setTimeout(() => document.getElementById('snackName').focus(), 300);
}

function closeModal() {
  document.getElementById('modalOverlay').classList.remove('open');
  ['snackName','snackNote','authorName'].forEach(id => document.getElementById(id).value = '');
}

function handleOverlayClick(e) {
  if (e.target === document.getElementById('modalOverlay')) { quack(); closeModal(); }
}

async function submitRequest() {
  const name = document.getElementById('snackName').value.trim();
  if (!name) { showToast('🦆 Give your snack a name!'); return; }

  const btn = document.getElementById('submitBtn');
  btn.disabled = true;
  btn.textContent = '🦆 Sending…';

  const result = await api('POST', '/requests', {
    name,
    note:   document.getElementById('snackNote').value.trim(),
    author: document.getElementById('authorName').value.trim(),
  });

  btn.disabled = false;
  btn.textContent = '🦆 Submit Request!';

  if (result.error) {
    showToast('🦆 ' + result.error);
    return;
  }

  // Optimistically mark as voted (server gives 1 vote on creation)
  votedIds.add(result.id);
  localStorage.setItem('duckVoted', JSON.stringify([...votedIds]));
  closeModal();
  showToast('🦆 Quack! Request added!');
  // WS will push updated requests to all clients
}

async function vote(id) {
  quack();
  if (votedIds.has(id)) { showToast('🦆 Already quacked for this one!'); return; }
  votedIds.add(id);
  localStorage.setItem('duckVoted', JSON.stringify([...votedIds]));
  // Optimistic UI update
  const req = requests.find(r => r.id === id);
  if (req) { req.votes++; render(); }
  const result = await api('POST', \`/requests/\${id}/vote\`);
  if (result.error) {
    votedIds.delete(id);
    localStorage.setItem('duckVoted', JSON.stringify([...votedIds]));
    if (req) { req.votes--; render(); }
    showToast('🦆 ' + result.error);
  } else {
    showToast('🗳️ Vote counted! Quack!');
  }
}

function showToast(msg) {
  const t = document.getElementById('toast');
  t.textContent = msg; t.classList.add('show');
  setTimeout(() => t.classList.remove('show'), 2800);
}

const rankLabels = ['🥇 Top Duck','🥈 Runner Up','🥉 Contender'];
const trophies   = ['🏆','🥈','🥉','🦆','⭐','🌟','🪺','✨'];

function escHtml(s) {
  return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
}

function render() {
  const sorted = [...requests].sort((a,b) => b.votes - a.votes);
  document.getElementById('requestCount').textContent = sorted.length;

  const list = document.getElementById('requestsList');
  list.innerHTML = sorted.length === 0
    ? \`<div class="empty-state"><span class="emoji">🦆</span><p>The pond is <strong>empty</strong>.<br>Be the first duck to request a snack!</p></div>\`
    : sorted.map((r,i) => \`
      <div class="request-card \${i<3?'rank-'+(i+1):''}">
        \${i<3?\`<div class="rank-badge">\${rankLabels[i]}</div>\`:''}
        <button class="vote-btn \${votedIds.has(r.id)?'voted':''}" onclick="vote('\${r.id}')">
          <span class="vote-arrow">🦆</span>
          <span class="vote-count">\${r.votes}</span>
        </button>
        <div class="card-body">
          <div class="card-name">\${escHtml(r.name)}</div>
          \${r.note?\`<div class="card-note">\${escHtml(r.note)}</div>\`:''}
          <div class="card-author">By <strong>\${escHtml(r.author)}</strong></div>
        </div>
      </div>\`).join('');

  document.getElementById('historyCount').textContent = history.length;
  const grid = document.getElementById('historyGrid');
  grid.innerHTML = history.length === 0
    ? '<div class="history-empty">Past winners will waddle in here after each Thursday reset 🦆</div>'
    : history.map((h,i) => \`
      <div class="history-card">
        <div class="history-icon">\${trophies[i%trophies.length]}</div>
        <div class="history-body">
          <div class="history-name">\${escHtml(h.name)}</div>
          <div class="history-meta">Won on \${escHtml(h.date)}</div>
        </div>
        <div class="history-votes">\${h.votes} quacks</div>
      </div>\`).join('');

  document.getElementById('nextReset').textContent = formatNextReset();
}

// ── Quack counter ─────────────────────────────────────────────────────────
async function quackCounter() {
  quack();
  // Optimistic local update
  quackCount++;
  const bubble = document.getElementById('quackCountBubble');
  bubble.textContent = quackCount;
  bubble.classList.remove('pop'); void bubble.offsetWidth; bubble.classList.add('pop');

  const btn = document.getElementById('quackDuckBtn');
  btn.classList.remove('bonk'); void btn.offsetWidth; btn.classList.add('bonk');

  const words = ['Quack!','QUACK!','quack~','🦆💨','Quaaack!','Quack Quack!'];
  const word = quackCount % 10 === 0
    ? \`🎉 \${quackCount} Quacks!\`
    : words[Math.floor(Math.random() * words.length)];
  const el = document.createElement('div');
  el.className = 'quack-float'; el.textContent = word;
  el.style.left = '12px'; el.style.top = '10px';
  document.body.appendChild(el);
  setTimeout(() => el.remove(), 950);

  // Sync to server (non-blocking — WS will broadcast to others)
  api('POST', '/quacks');
}

// ── Boot ──────────────────────────────────────────────────────────────────
document.addEventListener('keydown', e => {
  if (e.key === 'Escape') { quack(); closeModal(); }
  if ((e.metaKey||e.ctrlKey) && e.key === 'k') { e.preventDefault(); quack(); openModal(); }
});

// Load initial quack count
api('GET', '/quacks').then(r => {
  if (r.count !== undefined) {
    quackCount = r.count;
    document.getElementById('quackCountBubble').textContent = quackCount;
  }
});

render(); // render empty state immediately
wsConnect(); // connect and get live state
</script>
</body>
</html>`;

