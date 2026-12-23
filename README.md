# SABLE

Private correspondence. A self-hosted chat app with its own visual identity — charcoal surfaces, bone text, amber accent, sage presence. No external UI framework, no build step.

## Run

    npm install
    npm start

Open http://localhost:3000.

## Stack

- **Server:** Node 20+, Express, Socket.IO, better-sqlite3, bcryptjs, jsonwebtoken
- **Client:** vanilla JS, one CSS file, no build
- **Storage:** SQLite file `sable.db` next to the server

## Features

- 1:1 real-time messaging over WebSockets
- Online presence, typing indicators, read receipts
- Conversation list with unread counts and search
- New-chat picker across all registered users
- JWT session cookie (30 days, httpOnly)
- Per-account generated avatar hues
- Sign out clears the cookie

## Environment

| Var | Default | Notes |
|---|---|---|
| PORT | 3000 | HTTP listen port |
| JWT_SECRET | random | Set this in production — sessions die on restart without it |

## Notes

- `better-sqlite3` compiles a native addon on install; needs `python3`, `make`, `g++`. Most panels have them.
- Messages are capped at 4,000 chars.
- One conversation is always exactly two users — no group chat.
- Socket auth uses the same `sable_token` cookie; no extra token plumbing.