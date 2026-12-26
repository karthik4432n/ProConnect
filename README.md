# ProConnect

**Two devs, one file, zero peace of mind.** ProConnect taps you on the shoulder before Git drops the merge bomb.

`License: MIT` · `60 passing tests` · [Live Dashboard](https://proconnect-kr9a.onrender.com) · [GitHub](https://github.com/karthik4432n/ProConnect)

![ProConnect live team dashboard showing a red OVERLAP warning, active members, and commit slot status](docs/screenshots/dashboard.png)

## The problem

You and your teammate edit the same repo. Your AI agent rewrites five more files while you grab coffee.  
Nobody knows who touched what until `git push` turns into a boss fight.  
Merge conflicts are where hackathon nights go to die.

## What ProConnect does

1. **Conflict radar warnings (red / yellow)** — compares every online pair of teammates in real time. Overlapping or near-overlapping lines (gap of 3 lines or fewer) light up **red**; same file farther apart, untracked files, stale commits, and branch mismatches show **yellow**.
2. **Commit slot queue** — one person commits at a time per room. First request gets the green light; everyone else joins a FIFO queue that auto-advances when the holder releases, disconnects, or 5 minutes pass. (Coordination only — ProConnect never runs `git commit` or `git push`.)
3. **Live team dashboard** — a calm, dark charcoal-gray read-only board where anyone with the room code can watch members, warnings, and the commit queue without joining as a member or triggering noise.
4. **AI-agent disk-edit detection** — watches workspace files on disk (debounced at 500 ms), so edits from agents or scripts outside your editor still show up as one clean presence update instead of twenty.
5. **Metadata-only privacy** — sends paths, line ranges, branch, commit SHA, hashed repo origin, display name, and short intent. Never your code.

![VS Code status bar showing a red ProConnect overlap warning and notification](docs/screenshots/red-warning.png)
*One red warning in the status bar before the conflict ever hits Git — throttled to once per file and teammate per minute.*

![VS Code notification showing the commit slot is busy and queued at position 1](docs/screenshots/commit-slot.png)
*When someone else holds the commit slot, ProConnect queues you cleanly and tells you the moment it is your turn.*

## Try it in 2 minutes

1. **Open the live dashboard** at [https://proconnect-kr9a.onrender.com](https://proconnect-kr9a.onrender.com) (first load may take a few seconds if Render's free tier is waking up).
2. **Clone and package the VS Code extension**:

   ```bash
   git clone https://github.com/karthik4432n/ProConnect.git
   cd ProConnect
   npm install
   npm run build
   npm run package:extension
   ```

3. **Install the `.vsix`** in VS Code (or Cursor / Antigravity / any VS Code-family editor):

   ```bash
   code --install-extension apps/extension/proconnect-0.1.0.vsix
   ```

4. **Point it at the live server** in Settings:
   - `proconnect.serverUrl` → `https://proconnect-kr9a.onrender.com`
   - `proconnect.displayName` → leave blank to use `git config user.name`, or pick your own name.
5. **Create a room**: Command Palette → `ProConnect: Create Room`. The 8-character code is copied to your clipboard.
6. **Share the code**: your teammate runs `ProConnect: Join Room` with the same code (and anyone can watch it read-only on the dashboard).

## 🔒 Privacy, seriously

- **No code content ever leaves your machine.** Not one line, not one diff snippet, not one character.
- Only metadata is sent: repo-relative POSIX file paths, line ranges, branch, HEAD SHA, a 16-char SHA-256 `repoHash`, display name, and short intent.
- Strict Zod 4 schemas reject unknown keys and any payload containing code-content fields (`content`, `code`, `diff`, `patch`, `source`, `text`, `lines`, etc.).
- Origin remote URLs are hashed locally (with credentials stripped) and never transmitted.
- `.env*` files, `.git/`, `.vscode/`, `node_modules/`, `dist/`, `coverage/`, and git-ignored paths are never claimed — even if Git tracks them.
- Zero telemetry, zero analytics, zero external fonts or CDNs.

## How it works

```text
VS Code Extension (eyes)  ──metadata only──▶  Socket.IO Server (brain)  ──▶  IDE Warnings
  git status + diff -U0                         validates with Zod 4          status bar + popups
  unsaved editor ranges                         computes pair conflicts       commit slot FIFO
  debounced disk watcher                        serves read-only observer ─▶  Team Dashboard
```

Monorepo layout:

- `packages/protocol` — shared TypeScript types, strict Zod 4 schemas, and pure conflict rules.
- `apps/server` — Express + Socket.IO server with in-memory `RoomStore`, rate limiting, empty-room TTL eviction, and static hosting for the built dashboard.
- `apps/extension` — standalone bundled VS Code extension (`esbuild` → `dist/extension.js`, packaged via `vsce`).
- `apps/dashboard` — React + Vite read-only team dashboard using `room:observe`.

## Run locally

```bash
npm install
npm run build
npm run start:server   # serves API + built dashboard on http://localhost:3001
npm test               # runs all 60 unit and integration tests
```

Optional environment variables (see [.env.example](.env.example); never commit `.env`):

- `PORT` — HTTP/Socket.IO port (default `3001`)
- `CORS_ORIGIN` — allowed origin or comma-separated origins (default `*`)
- `ROOM_TTL_MINUTES` — minutes of inactivity before an empty room is evicted (default `120`)

For live dashboard hacking with hot reload, run `npm run dev:server` in one terminal and `npm run dev:dashboard` (`http://localhost:5173`) in another.

## Honest limits

- **In-memory rooms**: restarting the server clears active rooms (designed behind a `RoomStore` interface so Postgres can drop in later).
- **Render free tier sleeps**: the live server spins down when idle, so the first request after a quiet period can take a moment to wake up.
- **No accounts/auth yet**: the 8-character room code (plus matching `repoHash` for members) is the key; anyone with the code can watch the dashboard or rejoin with an existing display name.
- **VS Code-family editors only**: works in VS Code and compatible forks today; no JetBrains or Neovim plugin yet.

## Roadmap *(not built yet)*

- Publish the extension to Open VSX and the VS Code Marketplace.
- Real auth tokens for rooms and member identity (no display-name takeover).
- Function-level conflict warnings powered by Tree-sitter.
- Persistent rooms backed by Postgres.

<details>
<summary><strong>Reference: Socket events, commands, and manual checklist</strong></summary>

### Client → Server Events

| Event | Payload | Ack |
| --- | --- | --- |
| `room:create` | `{ displayName, repoHash, branch, headSha }` | `{ roomCode, memberId, state }` |
| `room:join` | `{ roomCode, displayName, repoHash, branch, headSha }` | `{ memberId, state }` |
| `room:observe` | `{ roomCode }` (read-only observer) | `{ state }` |
| `presence:update` | `{ activeFile, intent, files, branch, headSha }` | — |
| `commit:request` | *(empty)* | `{ granted, position }` |
| `commit:release` | *(empty)* | — |
| `heartbeat` | *(empty)* | — |

### Server → Client Events

| Event | Payload |
| --- | --- |
| `room:state` | Full `RoomState` (`roomCode`, `repoHash`, `members`, `warnings`, `commitSlot`) |
| `error:message` | Plain human-readable error string |

### Extension Commands (`ProConnect` category)

- `Create Room` — creates a room, copies the 8-char code to clipboard.
- `Join Room` — prompts for room code and joins.
- `Leave Room` — disconnects, clears saved session, hides status bar item.
- `Set Intent` — sets or clears a short description of what you are working on.
- `Request Commit Slot` / `Release Commit Slot` — coordinates commits via the room's FIFO queue.

### Manual Two-Window Test Checklist

1. Start the server (`npm run build && npm run start:server`); `GET /health` returns `{"ok":true}`.
2. Open two Extension Development Host windows (`F5` in `apps/extension`) on the same repo with different `proconnect.displayName` values.
3. Run `ProConnect: Create Room` in Window 1 → green status bar `(1)` and code copied.
4. Run `ProConnect: Join Room` in Window 2 → both status bars show `(2)`.
5. Edit overlapping lines in the same file → both status bars turn red with `Overlap: <file>` and one throttled notification fires.
6. Run `ProConnect: Request Commit Slot` in Window 1, then Window 2 → Window 1 granted, Window 2 queued at position 1 with `slot: <name>` in status bar.
7. Run `ProConnect: Release Commit Slot` in Window 1 → Window 2 gets granted automatically.
8. Run `ProConnect: Leave Room` in both windows → status bars hide and restart does not auto-rejoin.

</details>

## License

MIT — see [LICENSE](LICENSE).
