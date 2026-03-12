# 🦆 Duck Pond Snack Board

A real-time snack request voting board for your office, powered by **Cloudflare Workers + Durable Objects**.

## Architecture

```
Browser ──── WebSocket ────┐
Browser ──── REST API ─────┤──► Cloudflare Worker ──► Durable Object (SnackBoard)
Browser ──── Static HTML ──┘                              │
                                                          ├── Persistent storage (KV-like)
                                                          └── WebSocket hub (real-time push)
```

- **Cloudflare Worker** — serves the HTML frontend and routes API + WebSocket requests
- **Durable Object (`SnackBoard`)** — single instance that owns all state and manages WebSocket sessions
- **WebSocket** — all connected browsers receive live updates instantly when anyone votes or adds a snack
- **Thursday reset** — happens server-side when any client connects or makes a request after the reset time

## Real-time events pushed to all clients

| Event | Trigger |
|---|---|
| `state` | On WebSocket connect — sends full board state |
| `requests` | New request added or vote cast |
| `reset` | Thursday reset fires |
| `quackCount` | Someone clicks the quack counter |

## Quickstart

### Prerequisites

- [Node.js](https://nodejs.org) 18+
- [Wrangler CLI](https://developers.cloudflare.com/workers/wrangler/install-and-update/)
- A free [Cloudflare account](https://dash.cloudflare.com/sign-up)

### 1. Install dependencies

```bash
npm install
```

### 2. Log in to Cloudflare

```bash
npx wrangler login
```

### 3. Run locally

```bash
npm run dev
```

Open http://localhost:8787 — open it in two browser windows to see real-time sync!

### 4. Deploy to production

```bash
npm run deploy
```

Wrangler will output your production URL (e.g. `https://duck-pond-snack-board.your-subdomain.workers.dev`).

## API Reference

All endpoints are under `/api/`.

| Method | Path | Description |
|---|---|---|
| `GET` | `/api/state` | Full state snapshot (requests + history) |
| `POST` | `/api/requests` | Add new snack request |
| `POST` | `/api/requests/:id/vote` | Upvote a request |
| `DELETE` | `/api/requests/:id` | Remove a request |
| `GET` | `/api/quacks` | Get global quack counter |
| `POST` | `/api/quacks` | Increment quack counter |
| `WS` | `/ws` | WebSocket connection for real-time updates |

### POST /api/requests body

```json
{
  "name": "Goldfish crackers",
  "note": "We need them",
  "author": "Alice Duck"
}
```

## Features

- ✅ Real-time sync across all open browser tabs/windows
- ✅ Vote once per snack per browser (tracked via localStorage)
- ✅ Weekly Thursday reset with Hall of Quack winner archiving
- ✅ Quack counter synced globally across all users
- ✅ Animated Duck Pond background
- ✅ Synthesised quack sound (no file dependencies)
- ✅ Top 3 ranked with badges
- ✅ Auto-reconnecting WebSocket
- ✅ Optimistic UI updates (instant feedback, server confirms)
