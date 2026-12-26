import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { io, type Socket } from "socket.io-client";
import {
  EVENTS,
  LIMITS,
  type ErrorAck,
  type RoomObserveAck,
  type RoomState,
} from "@proconnect/protocol";
import {
  formatCommitSlot,
  formatRangeList,
  formatWarning,
  isRoomGoneError,
  normalizeRoomCodeInput,
  resolveDefaultServerUrl,
  sortMembersOnlineFirst,
  sortWarningsBySeverity,
  validateDashboardServerUrl,
} from "./helpers";

const STORAGE_ROOM_KEY = "proconnect.dashboard.lastRoomCode";
const STORAGE_SERVER_KEY = "proconnect.dashboard.serverUrl";

type ConnectionStatus = "idle" | "connecting" | "live" | "reconnecting";

function isErrorAck(value: unknown): value is ErrorAck {
  return (
    typeof value === "object" &&
    value !== null &&
    "error" in value &&
    typeof (value as { error: unknown }).error === "string"
  );
}

function readStored(key: string): string {
  try {
    return window.localStorage.getItem(key) ?? "";
  } catch {
    return "";
  }
}

function writeStored(key: string, value: string | null): void {
  try {
    if (value === null || value === "") {
      window.localStorage.removeItem(key);
    } else {
      window.localStorage.setItem(key, value);
    }
  } catch {
    // Ignore storage errors in restricted browsing modes.
  }
}

export function App() {
  const defaultServer = resolveDefaultServerUrl(
    window.location.origin,
    window.location.port,
  );

  const [serverUrl, setServerUrl] = useState<string>(
    () => readStored(STORAGE_SERVER_KEY) || defaultServer,
  );
  const [showSettings, setShowSettings] = useState(false);

  const [roomInput, setRoomInput] = useState("");
  const [lastRoomCode, setLastRoomCode] = useState<string>(() => readStored(STORAGE_ROOM_KEY));

  const [activeRoomCode, setActiveRoomCode] = useState<string | null>(null);
  const [roomState, setRoomState] = useState<RoomState | null>(null);
  const [connectionStatus, setConnectionStatus] = useState<ConnectionStatus>("idle");
  const [notice, setNotice] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const socketRef = useRef<Socket | null>(null);
  const activeRoomRef = useRef<string | null>(null);
  const intentionalCloseRef = useRef(false);

  const teardownSocket = useCallback(() => {
    intentionalCloseRef.current = true;
    const socket = socketRef.current;
    if (socket) {
      socket.removeAllListeners();
      socket.disconnect();
      socketRef.current = null;
    }
  }, []);

  const exitToEntry = useCallback(
    (message: string | null, forgetLastRoom = false) => {
      teardownSocket();
      activeRoomRef.current = null;
      setActiveRoomCode(null);
      setRoomState(null);
      setConnectionStatus("idle");
      setCopied(false);
      setNotice(message);
      if (forgetLastRoom) {
        writeStored(STORAGE_ROOM_KEY, null);
        setLastRoomCode("");
      }
    },
    [teardownSocket],
  );

  const emitObserve = useCallback(
    (socket: Socket, code: string) => {
      socket.emit(
        EVENTS.ROOM_OBSERVE,
        { roomCode: code },
        (ack: RoomObserveAck | ErrorAck) => {
          if (activeRoomRef.current !== code) return;
          if (isErrorAck(ack)) {
            if (isRoomGoneError(ack.error)) {
              exitToEntry(ack.error, true);
            } else {
              setNotice(ack.error);
              exitToEntry(ack.error, false);
            }
            return;
          }
          setRoomState(ack.state);
          setConnectionStatus("live");
          setNotice(null);
          writeStored(STORAGE_ROOM_KEY, code);
          setLastRoomCode(code);
        },
      );
    },
    [exitToEntry],
  );

  const watchRoom = useCallback(
    (rawCode: string) => {
      const code = normalizeRoomCodeInput(rawCode);
      if (code.length !== LIMITS.ROOM_CODE_LENGTH) {
        setNotice(`Enter an ${LIMITS.ROOM_CODE_LENGTH}-character room code.`);
        return;
      }

      const urlCheck = validateDashboardServerUrl(serverUrl);
      if (!urlCheck.ok) {
        setNotice(urlCheck.error);
        return;
      }

      writeStored(STORAGE_SERVER_KEY, urlCheck.url === defaultServer ? null : urlCheck.url);

      teardownSocket();
      intentionalCloseRef.current = false;
      activeRoomRef.current = code;
      setActiveRoomCode(code);
      setRoomState(null);
      setNotice(null);
      setCopied(false);
      setConnectionStatus("connecting");

      const socket = io(urlCheck.url, {
        reconnection: true,
        reconnectionDelay: 1_000,
        reconnectionDelayMax: 15_000,
        transports: ["websocket", "polling"],
        timeout: 8_000,
      });
      socketRef.current = socket;

      socket.on("connect", () => {
        if (intentionalCloseRef.current || activeRoomRef.current !== code) return;
        emitObserve(socket, code);
      });

      socket.on(EVENTS.ROOM_STATE, (state: RoomState) => {
        if (activeRoomRef.current !== code) return;
        setRoomState(state);
        setConnectionStatus("live");
      });

      socket.on(EVENTS.ERROR_MESSAGE, (msg: string) => {
        if (activeRoomRef.current !== code) return;
        if (isRoomGoneError(msg)) {
          exitToEntry(msg, true);
        } else {
          setNotice(msg);
        }
      });

      socket.on("disconnect", () => {
        if (intentionalCloseRef.current || activeRoomRef.current !== code) return;
        setConnectionStatus("reconnecting");
      });

      socket.on("connect_error", () => {
        if (intentionalCloseRef.current || activeRoomRef.current !== code) return;
        setConnectionStatus((prev) => (prev === "live" ? "reconnecting" : "reconnecting"));
        setNotice(`Cannot reach server at ${urlCheck.url}. Retrying...`);
      });
    },
    [defaultServer, emitObserve, exitToEntry, serverUrl, teardownSocket],
  );

  useEffect(() => {
    return () => {
      teardownSocket();
    };
  }, [teardownSocket]);

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    watchRoom(roomInput);
  };

  const handleCopyCode = async () => {
    if (!activeRoomCode) return;
    try {
      await navigator.clipboard.writeText(activeRoomCode);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1_500);
    } catch {
      setNotice("Could not copy room code to clipboard.");
    }
  };

  // --- First screen: calm, minimal entry ---
  if (!activeRoomCode) {
    return (
      <main className="entry-shell">
        <div className="entry-card">
          <h1 className="brand-title">ProConnect</h1>
          <p className="brand-subtitle">Read-only team conflict radar</p>

          <form className="entry-form" onSubmit={handleSubmit}>
            <input
              type="text"
              className="code-input"
              aria-label="Room code"
              placeholder="ROOM CODE"
              autoComplete="off"
              spellCheck={false}
              maxLength={LIMITS.ROOM_CODE_LENGTH}
              value={roomInput}
              onChange={(e) => {
                setRoomInput(normalizeRoomCodeInput(e.target.value));
                if (notice) setNotice(null);
              }}
            />
            <button type="submit" className="btn-primary">
              Watch Room
            </button>
          </form>

          {lastRoomCode && (
            <button
              type="button"
              className="rejoin-link"
              onClick={() => {
                setRoomInput(lastRoomCode);
                watchRoom(lastRoomCode);
              }}
            >
              Rejoin <span className="mono">{lastRoomCode}</span>
            </button>
          )}

          {notice && (
            <p className="entry-notice" role="alert">
              {notice}
            </p>
          )}

          <div className="settings-area">
            <button
              type="button"
              className="settings-toggle"
              onClick={() => setShowSettings((prev) => !prev)}
            >
              {showSettings ? "Hide server settings" : "Server settings"}
            </button>
            {showSettings && (
              <div className="settings-panel">
                <label className="settings-label" htmlFor="server-url-input">
                  Server URL
                </label>
                <input
                  id="server-url-input"
                  type="url"
                  className="settings-input mono"
                  value={serverUrl}
                  onChange={(e) => setServerUrl(e.target.value)}
                  placeholder={defaultServer}
                />
              </div>
            )}
          </div>
        </div>
      </main>
    );
  }

  // --- Room screen: traffic control board ---
  const members = roomState ? sortMembersOnlineFirst(roomState.members) : [];
  const onlineCount = members.filter((m) => m.online).length;
  const warnings = roomState ? sortWarningsBySeverity(roomState.warnings) : [];
  const slot = roomState
    ? formatCommitSlot(roomState.commitSlot, roomState.members)
    : null;

  const statusLabel =
    connectionStatus === "live"
      ? "Live"
      : connectionStatus === "reconnecting"
        ? "Reconnecting..."
        : "Connecting...";

  const statusDotClass =
    connectionStatus === "live"
      ? "status-dot status-dot--green"
      : "status-dot status-dot--yellow";

  return (
    <div className="board-shell">
      <header className="board-header">
        <div className="header-left">
          <span className="header-brand">ProConnect</span>
          <div className="room-code-pill">
            <span className="room-code mono">{activeRoomCode}</span>
            <button
              type="button"
              className="btn-ghost"
              onClick={handleCopyCode}
            >
              {copied ? "Copied" : "Copy"}
            </button>
          </div>
        </div>

        <div className="header-right">
          <span className="status-badge">
            <span className={statusDotClass} />
            <span>{statusLabel}</span>
          </span>
          <span className="member-count">
            {onlineCount} online
          </span>
          <button
            type="button"
            className="btn-secondary"
            onClick={() => exitToEntry(null, false)}
          >
            Leave
          </button>
        </div>
      </header>

      {(connectionStatus === "reconnecting" || notice) && (
        <div className="banner banner--yellow" role="status">
          {notice ?? "Reconnecting..."}
        </div>
      )}

      {!roomState ? (
        <div className="loading-panel">Connecting to room {activeRoomCode}...</div>
      ) : (
        <main className="board-grid">
          <section className="panel panel--warnings" aria-labelledby="warnings-heading">
            <div className="panel-header">
              <h2 id="warnings-heading" className="panel-title">
                Warnings
              </h2>
              <span className="panel-meta">{warnings.length}</span>
            </div>

            {warnings.length === 0 ? (
              <div className="all-clear">
                <span className="status-dot status-dot--green" />
                <span>All clear. No collisions.</span>
              </div>
            ) : (
              <ul className="warning-list">
                {warnings.map((warning, idx) => {
                  const formatted = formatWarning(warning, roomState.members);
                  return (
                    <li
                      key={`${warning.type}-${warning.path ?? "none"}-${warning.memberIds.join(",")}-${idx}`}
                      className={`warning-item warning-item--${formatted.level}`}
                    >
                      <span className={`tag tag--${formatted.level}`}>
                        {formatted.label}
                      </span>
                      <p className="warning-text">{formatted.headline}</p>
                    </li>
                  );
                })}
              </ul>
            )}
          </section>

          <section className="panel panel--slot" aria-labelledby="slot-heading">
            <div className="panel-header">
              <h2 id="slot-heading" className="panel-title">
                Commit Slot
              </h2>
            </div>

            {slot?.status === "free" ? (
              <div className="slot-free">
                <span className="status-dot status-dot--green" />
                <span>Slot is free</span>
              </div>
            ) : (
              <div className="slot-held">
                <div className="slot-holder-row">
                  <span className="status-dot status-dot--yellow" />
                  <span className="slot-holder-text">{slot?.headline}</span>
                </div>
                {slot && slot.queueNames.length > 0 && (
                  <div className="slot-queue">
                    <div className="slot-queue-label">Queue</div>
                    <ol className="queue-list">
                      {slot.queueNames.map((name, i) => (
                        <li key={`${name}-${i}`} className="queue-item">
                          <span className="queue-pos mono">{i + 1}.</span>
                          <span>{name}</span>
                        </li>
                      ))}
                    </ol>
                  </div>
                )}
              </div>
            )}
          </section>

          <section className="panel panel--members" aria-labelledby="members-heading">
            <div className="panel-header">
              <h2 id="members-heading" className="panel-title">
                Members
              </h2>
              <span className="panel-meta">
                {onlineCount} online · {members.length} total
              </span>
            </div>

            <div className="member-grid">
              {members.map((member) => (
                <article
                  key={member.memberId}
                  className={`member-card ${member.online ? "" : "member-card--offline"}`}
                >
                  <div className="member-top">
                    <div className="member-name-row">
                      <span
                        className={`status-dot ${
                          member.online ? "status-dot--green" : "status-dot--gray"
                        }`}
                      />
                      <span className="member-name">{member.displayName}</span>
                    </div>
                    <span className="member-branch mono">
                      {member.branch} · {member.headSha.slice(0, 7)}
                    </span>
                  </div>

                  <div className="member-details">
                    <div className="detail-row">
                      <span className="detail-label">Active</span>
                      <span className="detail-value mono">
                        {member.activeFile ?? "—"}
                      </span>
                    </div>
                    <div className="detail-row">
                      <span className="detail-label">Intent</span>
                      <span className="detail-value">
                        {member.intent || "—"}
                      </span>
                    </div>
                  </div>

                  {member.files.length > 0 && (
                    <ul className="file-list">
                      {member.files.map((file) => (
                        <li key={file.path} className="file-item">
                          <div className="file-path-row">
                            <span className="file-path mono">{file.path}</span>
                            <div className="file-flags">
                              {file.untracked && <span className="flag">untracked</span>}
                              {file.unsaved && <span className="flag">unsaved</span>}
                            </div>
                          </div>
                          <span className="file-ranges mono">
                            {formatRangeList(file.ranges)}
                          </span>
                        </li>
                      ))}
                    </ul>
                  )}
                </article>
              ))}
            </div>
          </section>
        </main>
      )}
    </div>
  );
}
