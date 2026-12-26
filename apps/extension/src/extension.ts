import * as vscode from "vscode";
import type { LineRange, RoomState, Warning } from "@proconnect/protocol";
import { ProConnectClient } from "./client.js";
import { buildFileClaims, mergeLineRanges, sanitizeActiveFile } from "./core/claims.js";
import {
  isIgnoredPath,
  sanitizeDisplayName,
  sanitizeIntent,
  toRepoRelativePath,
  validateServerUrl,
} from "./core/paths.js";
import { WarningNotificationThrottle, formatStatusBar } from "./core/warnings.js";
import {
  GitError,
  findGitIgnoredPaths,
  readGitSnapshot,
  type GitSnapshot,
} from "./git.js";

const PRESENCE_DEBOUNCE_MS = 500;
const STATE_KEY_ROOM_CODE = "proconnect.roomCode";
const STATE_KEY_INTENT = "proconnect.intent";
const CMD_SHOW_DETAILS = "proconnect.showDetails";

function countNewlines(text: string): number {
  let count = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) count++;
  }
  return count;
}

class ProConnectController implements vscode.Disposable {
  private readonly output: vscode.OutputChannel;
  private readonly statusBar: vscode.StatusBarItem;
  private readonly client: ProConnectClient;
  private readonly throttle = new WarningNotificationThrottle();
  private readonly disposables: vscode.Disposable[] = [];

  private repoRoot: string | null = null;
  private intent = "";
  private lastBranch: string | null = null;
  private lastHeadSha: string | null = null;

  /** Tracks unsaved editor line ranges per normalized repo-relative path (never code text). */
  private readonly dirtyRangesByPath = new Map<string, LineRange[]>();
  private debounceTimer: NodeJS.Timeout | null = null;
  private flushInFlight = false;
  private flushPending = false;
  private watchers: vscode.Disposable[] = [];
  private disposed = false;

  constructor(private readonly context: vscode.ExtensionContext) {
    this.output = vscode.window.createOutputChannel("ProConnect");
    this.statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
    this.statusBar.command = CMD_SHOW_DETAILS;
    this.statusBar.hide();

    this.intent = sanitizeIntent(
      this.context.workspaceState.get<string>(STATE_KEY_INTENT, ""),
    );

    this.client = new ProConnectClient({
      onRoomState: (state, memberId) => this.handleRoomState(state, memberId),
      onServerError: (message) => {
        vscode.window.showErrorMessage(`ProConnect: ${message}`);
      },
      onSlotGrantedFromQueue: (roomCode) => {
        vscode.window.showInformationMessage(
          `ProConnect: Commit slot granted in room ${roomCode}.`,
        );
      },
      onRejoined: () => {
        this.schedulePresenceFlush(true);
      },
      onLog: (msg) => this.log(msg),
    });

    this.registerCommands();
    this.registerEditorListeners();
  }

  private log(message: string): void {
    this.output.appendLine(`[${new Date().toISOString()}] ${message}`);
  }

  private getWorkspaceFolderPath(): string | null {
    const folders = vscode.workspace.workspaceFolders;
    if (!folders || folders.length === 0) return null;
    return folders[0]!.uri.fsPath;
  }

  private getConfiguredServerUrl(): { ok: true; url: string } | { ok: false; error: string } {
    const raw = vscode.workspace
      .getConfiguration("proconnect")
      .get<string>("serverUrl", "http://localhost:3001");
    return validateServerUrl(raw);
  }

  private async resolveDisplayName(
    snapshot: GitSnapshot,
    interactive: boolean,
  ): Promise<string | null> {
    const configured = sanitizeDisplayName(
      vscode.workspace.getConfiguration("proconnect").get<string>("displayName", ""),
    );
    if (configured) return configured;

    const fromGit = snapshot.userName ? sanitizeDisplayName(snapshot.userName) : "";
    if (fromGit) return fromGit;

    if (!interactive) return null;

    const entered = await vscode.window.showInputBox({
      title: "ProConnect Display Name",
      prompt: "Enter the name teammates will see (git user.name is not set).",
      ignoreFocusOut: true,
      validateInput: (val) =>
        sanitizeDisplayName(val).length === 0 ? "Display name cannot be empty." : null,
    });
    if (!entered) return null;
    return sanitizeDisplayName(entered);
  }

  private registerCommands(): void {
    this.disposables.push(
      vscode.commands.registerCommand("proconnect.createRoom", () => this.createRoom()),
      vscode.commands.registerCommand("proconnect.joinRoom", () => this.joinRoom()),
      vscode.commands.registerCommand("proconnect.leaveRoom", () => this.leaveRoom()),
      vscode.commands.registerCommand("proconnect.setIntent", () => this.setIntent()),
      vscode.commands.registerCommand("proconnect.requestCommitSlot", () =>
        this.requestCommitSlot(),
      ),
      vscode.commands.registerCommand("proconnect.releaseCommitSlot", () =>
        this.releaseCommitSlot(),
      ),
      vscode.commands.registerCommand(CMD_SHOW_DETAILS, () => this.showDetailsQuickPick()),
    );
  }

  private registerEditorListeners(): void {
    this.disposables.push(
      vscode.window.onDidChangeActiveTextEditor(() => {
        if (this.client.isInRoom) {
          this.schedulePresenceFlush(false);
        }
      }),
      vscode.workspace.onDidChangeTextDocument((event) => {
        this.handleDocumentChange(event);
      }),
      vscode.workspace.onDidSaveTextDocument((doc) => {
        this.clearDirtyIfClean(doc);
      }),
      vscode.workspace.onDidCloseTextDocument((doc) => {
        this.clearDirtyIfClean(doc);
      }),
    );
  }

  private startFileWatchers(repoRoot: string): void {
    this.stopFileWatchers();

    const filePattern = new vscode.RelativePattern(repoRoot, "**/*");
    const fileWatcher = vscode.workspace.createFileSystemWatcher(filePattern);
    const onFsEvent = (uri: vscode.Uri) => {
      if (!this.client.isInRoom || uri.scheme !== "file") return;
      const rel = toRepoRelativePath(uri.fsPath, repoRoot);
      if (!rel || isIgnoredPath(rel)) return;
      this.schedulePresenceFlush(false);
    };
    fileWatcher.onDidChange(onFsEvent);
    fileWatcher.onDidCreate(onFsEvent);
    fileWatcher.onDidDelete(onFsEvent);

    // Watch .git/HEAD and branch refs directly so branch switches and commits flush immediately.
    const headPattern = new vscode.RelativePattern(repoRoot, ".git/{HEAD,refs/heads/**}");
    const headWatcher = vscode.workspace.createFileSystemWatcher(headPattern);
    const onHeadChange = () => {
      if (!this.client.isInRoom) return;
      this.schedulePresenceFlush(true);
    };
    headWatcher.onDidChange(onHeadChange);
    headWatcher.onDidCreate(onHeadChange);
    headWatcher.onDidDelete(onHeadChange);

    this.watchers.push(fileWatcher, headWatcher);
  }

  private stopFileWatchers(): void {
    for (const watcher of this.watchers.splice(0)) {
      watcher.dispose();
    }
  }

  private seedOpenDirtyDocuments(repoRoot: string): void {
    for (const doc of vscode.workspace.textDocuments) {
      if (doc.uri.scheme !== "file" || !doc.isDirty) continue;
      const rel = toRepoRelativePath(doc.uri.fsPath, repoRoot);
      if (!rel || isIgnoredPath(rel)) continue;
      if (!this.dirtyRangesByPath.has(rel)) {
        this.dirtyRangesByPath.set(rel, []);
      }
    }
  }

  private handleDocumentChange(event: vscode.TextDocumentChangeEvent): void {
    if (!this.repoRoot) return;
    const doc = event.document;
    if (doc.uri.scheme !== "file") return;

    const rel = toRepoRelativePath(doc.uri.fsPath, this.repoRoot);
    if (!rel || isIgnoredPath(rel)) return;

    if (!doc.isDirty) {
      if (this.dirtyRangesByPath.delete(rel) && this.client.isInRoom) {
        this.schedulePresenceFlush(false);
      }
      return;
    }

    const existing = this.dirtyRangesByPath.get(rel) ?? [];
    for (const change of event.contentChanges) {
      // Only line numbers are recorded; change.text is never stored or transmitted.
      const startLine = change.range.start.line + 1;
      const replacedEnd = change.range.end.line + 1;
      const insertedEnd = startLine + countNewlines(change.text);
      existing.push({
        startLine,
        endLine: Math.max(startLine, replacedEnd, insertedEnd),
      });
    }
    this.dirtyRangesByPath.set(rel, mergeLineRanges(existing));

    if (this.client.isInRoom) {
      this.schedulePresenceFlush(false);
    }
  }

  private clearDirtyIfClean(doc: vscode.TextDocument): void {
    if (!this.repoRoot || doc.uri.scheme !== "file" || doc.isDirty) return;
    const rel = toRepoRelativePath(doc.uri.fsPath, this.repoRoot);
    if (!rel) return;
    if (this.dirtyRangesByPath.delete(rel) && this.client.isInRoom) {
      this.schedulePresenceFlush(false);
    }
  }

  private schedulePresenceFlush(immediate: boolean): void {
    if (this.disposed || !this.client.isInRoom) return;

    if (this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }

    if (immediate) {
      void this.flushPresence();
      return;
    }

    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      void this.flushPresence();
    }, PRESENCE_DEBOUNCE_MS);
  }

  private async flushPresence(): Promise<void> {
    if (this.disposed || !this.client.isInRoom || !this.repoRoot) return;

    if (this.flushInFlight) {
      this.flushPending = true;
      return;
    }

    this.flushInFlight = true;
    try {
      const snapshot = await readGitSnapshot(this.repoRoot);
      this.repoRoot = snapshot.repoRoot;
      this.client.updateSessionGit(snapshot.branch, snapshot.headSha, snapshot.repoHash);

      const branchOrHeadChanged =
        (this.lastBranch !== null && this.lastBranch !== snapshot.branch) ||
        (this.lastHeadSha !== null && this.lastHeadSha !== snapshot.headSha);
      this.lastBranch = snapshot.branch;
      this.lastHeadSha = snapshot.headSha;

      const activeDoc = vscode.window.activeTextEditor?.document;
      const rawActive =
        activeDoc && activeDoc.uri.scheme === "file"
          ? toRepoRelativePath(activeDoc.uri.fsPath, snapshot.repoRoot)
          : null;

      const candidatePaths = new Set<string>([
        ...snapshot.changedPaths,
        ...snapshot.untrackedPaths,
        ...snapshot.diffRangesByPath.keys(),
        ...this.dirtyRangesByPath.keys(),
      ]);
      if (rawActive) candidatePaths.add(rawActive);

      const gitIgnored = await findGitIgnoredPaths(
        snapshot.repoRoot,
        Array.from(candidatePaths),
      );

      const activeFile = sanitizeActiveFile(rawActive, gitIgnored);
      const files = buildFileClaims({
        activeFile,
        changedPaths: snapshot.changedPaths,
        untrackedPaths: snapshot.untrackedPaths,
        diffRangesByPath: snapshot.diffRangesByPath,
        dirtyFiles: this.dirtyRangesByPath,
        gitIgnoredPaths: gitIgnored,
      });

      this.client.sendPresence({
        activeFile,
        intent: this.intent,
        files,
        branch: snapshot.branch,
        headSha: snapshot.headSha,
      });

      if (branchOrHeadChanged) {
        this.log(`Branch/HEAD changed -> ${snapshot.branch} @ ${snapshot.headSha}`);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.log(`Presence refresh failed: ${msg}`);
    } finally {
      this.flushInFlight = false;
      if (this.flushPending && !this.disposed && this.client.isInRoom) {
        this.flushPending = false;
        void this.flushPresence();
      }
    }
  }

  private handleRoomState(state: RoomState, memberId: string): void {
    const view = formatStatusBar(state, memberId);
    this.statusBar.text = view.text;
    this.statusBar.tooltip = view.tooltip;
    if (view.severity === "red") {
      this.statusBar.backgroundColor = new vscode.ThemeColor(
        "statusBarItem.errorBackground",
      );
    } else if (view.severity === "yellow") {
      this.statusBar.backgroundColor = new vscode.ThemeColor(
        "statusBarItem.warningBackground",
      );
    } else {
      this.statusBar.backgroundColor = undefined;
    }
    this.statusBar.show();

    // Popup notifications are strictly limited to red warnings involving this user,
    // throttled to once per file+teammate per 60s.
    const redAlerts = this.throttle.collectToNotify(state.warnings, memberId);
    for (const warning of redAlerts) {
      vscode.window.showWarningMessage(`ProConnect: ${warning.message}`);
    }
  }

  private async prepareConnection(): Promise<{
    serverUrl: string;
    snapshot: GitSnapshot;
  } | null> {
    const folderPath = this.getWorkspaceFolderPath();
    if (!folderPath) {
      vscode.window.showErrorMessage("ProConnect: Open a folder or workspace first.");
      return null;
    }

    const urlResult = this.getConfiguredServerUrl();
    if (!urlResult.ok) {
      vscode.window.showErrorMessage(`ProConnect: ${urlResult.error}`);
      return null;
    }

    let snapshot: GitSnapshot;
    try {
      snapshot = await readGitSnapshot(folderPath);
    } catch (err) {
      const msg = err instanceof GitError ? err.message : String(err);
      vscode.window.showErrorMessage(`ProConnect: ${msg}`);
      return null;
    }

    return { serverUrl: urlResult.url, snapshot };
  }

  private async persistSession(roomCode: string): Promise<void> {
    await this.context.workspaceState.update(STATE_KEY_ROOM_CODE, roomCode);
    await this.context.workspaceState.update(STATE_KEY_INTENT, this.intent);
  }

  private async clearPersistedSession(): Promise<void> {
    await this.context.workspaceState.update(STATE_KEY_ROOM_CODE, undefined);
    await this.context.workspaceState.update(STATE_KEY_INTENT, undefined);
  }

  private async createRoom(): Promise<void> {
    const prepared = await this.prepareConnection();
    if (!prepared) return;

    const displayName = await this.resolveDisplayName(prepared.snapshot, true);
    if (!displayName) return;

    try {
      const ack = await this.client.createRoom(prepared.serverUrl, {
        displayName,
        repoHash: prepared.snapshot.repoHash,
        branch: prepared.snapshot.branch,
        headSha: prepared.snapshot.headSha,
      });

      this.repoRoot = prepared.snapshot.repoRoot;
      this.lastBranch = prepared.snapshot.branch;
      this.lastHeadSha = prepared.snapshot.headSha;
      this.throttle.reset();
      this.seedOpenDirtyDocuments(prepared.snapshot.repoRoot);
      this.startFileWatchers(prepared.snapshot.repoRoot);
      await this.persistSession(ack.roomCode);

      await vscode.env.clipboard.writeText(ack.roomCode);
      vscode.window.showInformationMessage(
        `ProConnect: Created room ${ack.roomCode} (copied to clipboard).`,
      );
      this.schedulePresenceFlush(true);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      vscode.window.showErrorMessage(`ProConnect: ${msg}`);
    }
  }

  private async joinRoom(presetCode?: string, silent = false): Promise<void> {
    let roomCode = presetCode?.trim().toUpperCase();
    if (!roomCode) {
      if (silent) return;
      const input = await vscode.window.showInputBox({
        title: "Join ProConnect Room",
        prompt: "Enter the 8-character room code.",
        ignoreFocusOut: true,
        validateInput: (val) =>
          val.trim().length !== 8 ? "Room code must be 8 characters." : null,
      });
      if (!input) return;
      roomCode = input.trim().toUpperCase();
    }

    const folderPath = this.getWorkspaceFolderPath();
    if (!folderPath) {
      if (!silent) {
        vscode.window.showErrorMessage("ProConnect: Open a folder or workspace first.");
      }
      return;
    }

    const urlResult = this.getConfiguredServerUrl();
    if (!urlResult.ok) {
      if (!silent) {
        vscode.window.showErrorMessage(`ProConnect: ${urlResult.error}`);
      } else {
        this.log(`Quiet rejoin skipped: ${urlResult.error}`);
      }
      return;
    }

    let snapshot: GitSnapshot;
    try {
      snapshot = await readGitSnapshot(folderPath);
    } catch (err) {
      const msg = err instanceof GitError ? err.message : String(err);
      if (!silent) {
        vscode.window.showErrorMessage(`ProConnect: ${msg}`);
      } else {
        this.log(`Quiet rejoin skipped: ${msg}`);
      }
      return;
    }

    const displayName = await this.resolveDisplayName(snapshot, !silent);
    if (!displayName) {
      if (silent) {
        this.log("Quiet rejoin skipped: no displayName configured or git user.name set.");
      }
      return;
    }

    try {
      const ack = await this.client.joinRoom(urlResult.url, roomCode, {
        displayName,
        repoHash: snapshot.repoHash,
        branch: snapshot.branch,
        headSha: snapshot.headSha,
      });

      this.repoRoot = snapshot.repoRoot;
      this.lastBranch = snapshot.branch;
      this.lastHeadSha = snapshot.headSha;
      this.throttle.reset();
      this.seedOpenDirtyDocuments(snapshot.repoRoot);
      this.startFileWatchers(snapshot.repoRoot);
      await this.persistSession(roomCode);

      if (!silent) {
        const onlineCount = ack.state.members.filter((m) => m.online).length;
        vscode.window.showInformationMessage(
          `ProConnect: Joined room ${roomCode} (${onlineCount} online).`,
        );
      } else {
        this.log(`Quietly rejoined room ${roomCode}.`);
      }
      this.schedulePresenceFlush(true);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!silent) {
        vscode.window.showErrorMessage(`ProConnect: ${msg}`);
      } else {
        this.log(`Quiet rejoin failed: ${msg}`);
      }
    }
  }

  async restoreSessionIfPresent(): Promise<void> {
    const savedCode = this.context.workspaceState.get<string>(STATE_KEY_ROOM_CODE);
    if (!savedCode) return;
    await this.joinRoom(savedCode, true);
  }

  private async leaveRoom(): Promise<void> {
    if (this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    this.flushPending = false;
    this.stopFileWatchers();
    this.dirtyRangesByPath.clear();
    this.throttle.reset();
    this.client.disconnect();
    this.statusBar.hide();
    this.repoRoot = null;
    this.lastBranch = null;
    this.lastHeadSha = null;
    this.intent = "";
    await this.clearPersistedSession();
    vscode.window.showInformationMessage("ProConnect: Left room.");
  }

  private async setIntent(): Promise<void> {
    const input = await vscode.window.showInputBox({
      title: "ProConnect Intent",
      prompt: "Short description of what you are working on (leave empty to clear).",
      value: this.intent,
      ignoreFocusOut: true,
    });
    if (input === undefined) return;

    this.intent = sanitizeIntent(input);
    if (this.client.isInRoom) {
      await this.context.workspaceState.update(STATE_KEY_INTENT, this.intent);
      this.schedulePresenceFlush(true);
    }
    vscode.window.showInformationMessage(
      this.intent
        ? `ProConnect: Intent set to "${this.intent}".`
        : "ProConnect: Intent cleared.",
    );
  }

  private async requestCommitSlot(): Promise<void> {
    try {
      const ack = await this.client.requestCommitSlot();
      if (ack.granted) {
        vscode.window.showInformationMessage(
          "ProConnect: Commit slot granted. You may commit now.",
        );
      } else {
        vscode.window.showInformationMessage(
          `ProConnect: Commit slot busy — queued at position ${ack.position}.`,
        );
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      vscode.window.showErrorMessage(`ProConnect: ${msg}`);
    }
  }

  private releaseCommitSlot(): void {
    try {
      this.client.releaseCommitSlot();
      vscode.window.showInformationMessage("ProConnect: Commit slot released.");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      vscode.window.showErrorMessage(`ProConnect: ${msg}`);
    }
  }

  private async showDetailsQuickPick(): Promise<void> {
    const state = this.client.currentState;
    const myId = this.client.currentMemberId;
    if (!state || !myId) return;

    type ActionItem = vscode.QuickPickItem & { action?: () => Promise<void> | void };
    const items: ActionItem[] = [];

    const holderId = state.commitSlot.holderMemberId;
    const holderName = holderId
      ? state.members.find((m) => m.memberId === holderId)?.displayName ?? "Unknown"
      : "None";

    items.push({ label: "Commit Slot", kind: vscode.QuickPickItemKind.Separator });
    items.push({
      label: `$(git-commit) Holder: ${holderId === myId ? "You" : holderName}`,
      description:
        state.commitSlot.queue.length > 0
          ? `${state.commitSlot.queue.length} waiting in queue`
          : "Queue empty",
    });

    items.push({ label: `Members (${state.roomCode})`, kind: vscode.QuickPickItemKind.Separator });
    for (const member of state.members) {
      const isMe = member.memberId === myId;
      const icon = member.online ? "$(circle-filled)" : "$(circle-outline)";
      const nameLabel = isMe ? `${member.displayName} (you)` : member.displayName;
      const details: string[] = [];
      if (member.activeFile) details.push(member.activeFile);
      if (member.intent) details.push(`"${member.intent}"`);
      items.push({
        label: `${icon} ${nameLabel}`,
        description: `${member.branch} @ ${member.headSha.slice(0, 7)}`,
        detail: details.length > 0 ? details.join(" · ") : member.online ? "Idle" : "Offline",
      });
    }

    items.push({
      label: `Warnings (${state.warnings.length})`,
      kind: vscode.QuickPickItemKind.Separator,
    });
    if (state.warnings.length === 0) {
      items.push({ label: "$(check) All clear — no active conflicts" });
    } else {
      for (const warning of state.warnings) {
        items.push({
          label: `${warningIcon(warning)} ${warning.message}`,
          description: warning.memberIds.includes(myId) ? "involves you" : "teammates",
        });
      }
    }

    items.push({ label: "Actions", kind: vscode.QuickPickItemKind.Separator });
    if (holderId === myId) {
      items.push({
        label: "$(debug-stop) Release Commit Slot",
        action: () => this.releaseCommitSlot(),
      });
    } else {
      items.push({
        label: "$(git-commit) Request Commit Slot",
        action: () => this.requestCommitSlot(),
      });
    }
    items.push(
      {
        label: "$(edit) Set Intent",
        action: () => this.setIntent(),
      },
      {
        label: "$(copy) Copy Room Code",
        action: async () => {
          await vscode.env.clipboard.writeText(state.roomCode);
          vscode.window.showInformationMessage(
            `ProConnect: Copied room code ${state.roomCode}.`,
          );
        },
      },
      {
        label: "$(sign-out) Leave Room",
        action: () => this.leaveRoom(),
      },
    );

    const picked = await vscode.window.showQuickPick(items, {
      title: `ProConnect — Room ${state.roomCode}`,
      matchOnDescription: true,
      matchOnDetail: true,
    });
    if (picked?.action) {
      await picked.action();
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;

    if (this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    this.flushPending = false;
    this.stopFileWatchers();
    this.client.disconnect();
    this.dirtyRangesByPath.clear();
    this.throttle.reset();
    this.statusBar.dispose();
    this.output.dispose();
    for (const d of this.disposables.splice(0)) {
      d.dispose();
    }
  }
}

function warningIcon(warning: Warning): string {
  if (warning.level === "red") return "$(flame)";
  if (warning.level === "yellow") return "$(warning)";
  return "$(info)";
}

let activeController: ProConnectController | null = null;

export function activate(context: vscode.ExtensionContext): void {
  const controller = new ProConnectController(context);
  activeController = controller;
  context.subscriptions.push(controller);
  void controller.restoreSessionIfPresent();
}

export function deactivate(): void {
  if (activeController) {
    activeController.dispose();
    activeController = null;
  }
}
