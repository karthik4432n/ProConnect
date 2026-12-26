# ProConnect

Server, VS Code extension, and read-only team dashboard working. Manual two-window test passed locally and on Render.

ProConnect is a conflict radar for coding teams. When teammates and their AI agents edit the same repository, ProConnect warns them before they collide at commit time. It is not an editor, does not replace GitHub, and never syncs code, commits, pushes, or merges. Git stays the source of truth.

Monorepo packages: `packages/protocol` (shared Zod schemas & conflict rules), `apps/server` (Socket.IO realtime server + static dashboard hosting), `apps/extension` (VS Code extension), and `apps/dashboard` (read-only React + Vite team dashboard).

## Privacy Rule

**No code content is ever sent or stored.** Payloads are metadata only (display name, repo hash, branch, commit SHA, file paths, line ranges, untracked/unsaved flags, and short intent). Any payload containing code-content fields (such as `content`, `code`, `diff`, `patch`, `source`, `text`, or `lines`) or unknown extra fields is rejected with an `error:message`.

## Install

```bash
npm install
```

## Configuration

Copy `.env.example` to `.env` if you want to customize environment variables (never commit `.env`):

- `PORT` — HTTP/Socket.IO port (default `3001`)
- `CORS_ORIGIN` — allowed origin or comma-separated origins (default `*`)
- `ROOM_TTL_MINUTES` — minutes of inactivity before an empty room is evicted (default `120`)

## Run

Build and start the server:

```bash
npm run build
npm run start:server
```

Development mode (with reload):

```bash
npm run dev:server
```

Health check:

```bash
GET /health -> { "ok": true }
```

## Tests

Run all unit and integration tests:

```bash
npm test
```

Typecheck all workspaces:

```bash
npm run typecheck
```

## Socket Events

### Client to Server

| Event | Payload | Ack |
| --- | --- | --- |
| `room:create` | `{ displayName, repoHash, branch, headSha }` | `{ roomCode, memberId, state }` |
| `room:join` | `{ roomCode, displayName, repoHash, branch, headSha }` | `{ memberId, state }` |
| `room:observe` | `{ roomCode }` (read-only observer) | `{ state }` |
| `presence:update` | `{ activeFile, intent, files, branch, headSha }` | — |
| `commit:request` | *(empty)* | `{ granted, position }` |
| `commit:release` | *(empty)* | — |
| `heartbeat` | *(empty)* | — |

### Server to Client

| Event | Payload |
| --- | --- |
| `room:state` | Full `RoomState` (`roomCode`, `repoHash`, `members`, `warnings`, `commitSlot`) |
| `error:message` | Plain human-readable error string |

## VS Code Extension (`apps/extension`)

The extension senses Git status/diff metadata, unsaved editor edits, and external disk edits (from AI agents or scripts) and streams metadata-only presence to the ProConnect server.

### Build & Package

```bash
npm run build
npm run package:extension
```

This bundles `apps/extension` (including `@proconnect/protocol` and `socket.io-client`) into a single standalone `apps/extension/dist/extension.js` and produces `apps/extension/proconnect-0.1.0.vsix` with no `node_modules`.

### Run in Extension Development Host (F5)

1. Open the `ProConnect` folder in VS Code.
2. Add a launch config if you do not have one yet (`.vscode/launch.json`) with `"type": "extensionHost"` and `"args": ["--extensionDevelopmentPath=${workspaceFolder}/apps/extension"]`, or open `apps/extension` directly in VS Code.
3. Run `npm run build` first, then press `F5` to launch the Extension Development Host.

### Settings

- `proconnect.serverUrl` (default: `http://localhost:3001`) — ProConnect server URL.
- `proconnect.displayName` (default: `""`) — name shown to teammates; leave empty to use `git user.name`.

### Commands (Command Palette → `ProConnect`)

- **Create Room** — creates a room, copies the 8-character code to clipboard, shows notification.
- **Join Room** — prompts for a room code and joins.
- **Leave Room** — disconnects cleanly, clears saved room/intent, hides the status bar item.
- **Set Intent** — sets or clears a short note describing what you are working on.
- **Request Commit Slot** — requests or queues for the room's single commit slot.
- **Release Commit Slot** — releases the slot (or leaves the queue).

Clicking the status bar item opens a Quick Pick with commit slot holder, members (active file & intent), all room warnings, and quick actions.

### Extension Privacy Rule

- Only **paths (repo-relative, POSIX slashes), line ranges, branch, HEAD SHA, 16-hex `repoHash`, display name, and short intent** are sent.
- Remote URLs, absolute paths, and code contents are never transmitted.
- Files matching `.env*` (and `.git`, `node_modules`, `dist`, `coverage`, and git-ignored files) are never claimed, even if Git tracks them.
- No telemetry, analytics, or external calls other than `proconnect.serverUrl`.

### Manual Two-Window Test Checklist

1. **Start the server**: run `npm run build && npm run start:server`.
   - *Expected*: logs `ProConnect server listening on port 3001`; `GET http://localhost:3001/health` returns `{"ok":true}`.
2. **Open two VS Code Extension Development Host windows** on the same Git repository with different `proconnect.displayName` values (e.g. `Alice` and `Bob`).
   - *Expected*: both windows activate without errors; status bar item stays hidden until joining a room.
3. **Create a room in Window 1**: run `ProConnect: Create Room`.
   - *Expected*: notification shows an 8-character room code and copies it to clipboard; status bar turns green showing the code and `(1)`.
4. **Join the room in Window 2**: run `ProConnect: Join Room` and paste the code.
   - *Expected*: notification confirms joined with `2 online`; both status bars show `(2)`.
5. **Edit overlapping lines in the same file** in both windows (no need to save).
   - *Expected*: within ~500ms, both status bars turn red (`Overlap: <file>`) and each window shows one red warning notification (throttled to once per minute per file+teammate).
6. **Click the status bar item** in either window.
   - *Expected*: Quick Pick shows both members with active file/intent, the red warning, commit slot status, and actions.
7. **Request Commit Slot in Window 1, then Window 2**: run `ProConnect: Request Commit Slot` in both.
   - *Expected*: Window 1 gets "Commit slot granted"; Window 2 gets "queued at position 1"; Window 2's status bar shows `slot: Alice`.
8. **Release Commit Slot in Window 1**: run `ProConnect: Release Commit Slot`.
   - *Expected*: Window 1 shows "Commit slot released"; Window 2 automatically receives a notification "Commit slot granted in room ...".
9. **Leave Room**: run `ProConnect: Leave Room` in both windows.
   - *Expected*: status bar hides and reopening VS Code does not auto-rejoin.

## Team Dashboard (`apps/dashboard`)

A calm, read-only traffic control board for watching a ProConnect room without joining as a member.

- **Live URL**: https://proconnect-kr9a.onrender.com (the server serves `apps/dashboard/dist` at `/` and keeps `GET /health` returning `{ "ok": true }`).
- **What it shows**:
  - Warnings panel (red first, then yellow, naming the file and both people; calm green `"All clear. No collisions."` when empty).
  - Commit slot panel (holder + ordered queue, or `"Slot is free"`).
  - Members list (online first, branch + short commit SHA, active file, intent, changed files with line ranges; offline members greyed).
  - Live updates via Socket.IO with automatic reconnect and re-observe; remembers the last room code in `localStorage` for one-click rejoin.
- **Observer privacy**: The dashboard uses `room:observe`, sending **only `{ roomCode }`**. It never appears in `members`, creates no warnings, cannot hold the commit slot, uses no analytics or external CDNs/fonts, and receives metadata only.

### Local Dashboard Dev

```bash
# Terminal 1: start the server on http://localhost:3001
npm run dev:server

# Terminal 2: start the Vite dev server on http://localhost:5173
npm run dev:dashboard
```

When running on Vite's dev port (`5173`), the dashboard defaults to `http://localhost:3001` (editable via **Server settings** on the entry screen). When built and served by the ProConnect server (`npm run build && npm run start:server`), it connects to the same origin automatically.

