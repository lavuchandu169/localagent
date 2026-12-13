import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { redactSecrets } from "./protected.js";
import { killProcessTree } from "./tools/runCommand.js";

/**
 * Commands that keep running while the agent does other work: a dev server, a file watcher, a long
 * test run. `run_command` waits for a command to end (10 minutes at most), so it cannot do this.
 * One manager belongs to one session. It starts a command, keeps the tail of its output, lets the
 * agent read what is new, and stops it. The permission rules for the command are the same as for
 * run_command: this only changes how long the command is allowed to live.
 */

const MAX_RUNNING = 3;
const HOLD_BACK_CHARS = 512;
const BUFFER_CHARS = 200_000;
const DEFAULT_SHOWN_CHARS = 8000;
const MAX_LIFETIME_MS = 60 * 60 * 1000;
const MAX_WAIT_MS = 10_000;
const KILL_GRACE_MS = 2000;

export type BackgroundStatus = "running" | "exited" | "stopped" | "timed_out";

interface Entry {
  id: string;
  command: string;
  proc: ChildProcess;
  status: BackgroundStatus;
  exitCode: number | null;
  /** The newest output, at most BUFFER_CHARS characters. */
  buffer: string;
  /** Characters ever written, so a read can tell what is new and what was dropped. */
  total: number;
  /** Where the next read starts, in the same counting as `total`. */
  readFrom: number;
  startedAt: number;
  lifetimeTimer: NodeJS.Timeout;
  waiters: Array<() => void>;
}

export interface BackgroundOutput {
  id: string;
  command: string;
  status: BackgroundStatus;
  exitCode: number | null;
  /** What was written since the last read (the newest part, if it is long). */
  output: string;
  /** Characters of new output that are not shown, because they were cut or dropped. */
  notShown: number;
  runningForMs: number;
}

const live = new Set<BackgroundCommands>();
let exitHookInstalled = false;

/** The app must never leave a dev server running after it quits. */
function installExitHook(): void {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.once("exit", () => {
    for (const manager of live) manager.killAllNow();
  });
}

export class BackgroundCommands {
  private entries = new Map<string, Entry>();
  private nextId = 1;

  constructor() {
    live.add(this);
    installExitHook();
  }

  /** Starts a command in the background. Returns its id at once. */
  start(command: string, cwd: string): { ok: true; id: string } | { ok: false; error: string } {
    const running = [...this.entries.values()].filter((e) => e.status === "running").length;
    if (running >= MAX_RUNNING) {
      return { ok: false, error: `${MAX_RUNNING} background commands are already running. Stop one with stop_command first (see them with command_output).` };
    }
    let proc: ChildProcess;
    try {
      proc = spawn(command, { cwd, shell: true, detached: process.platform !== "win32", stdio: ["ignore", "pipe", "pipe"] });
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
    const id = `bg${this.nextId++}`;
    const entry: Entry = {
      id,
      command,
      proc,
      status: "running",
      exitCode: null,
      buffer: "",
      total: 0,
      readFrom: 0,
      startedAt: Date.now(),
      lifetimeTimer: setTimeout(() => this.finish(entry, "timed_out"), MAX_LIFETIME_MS),
      waiters: [],
    };
    entry.lifetimeTimer.unref();
    const onData = (chunk: Buffer) => {
      const text = chunk.toString();
      entry.total += text.length;
      entry.buffer += text;
      if (entry.buffer.length > BUFFER_CHARS) entry.buffer = entry.buffer.slice(entry.buffer.length - BUFFER_CHARS);
      this.wake(entry);
    };
    proc.stdout?.on("data", onData);
    proc.stderr?.on("data", onData);
    proc.on("close", (code) => {
      if (entry.status === "running") {
        entry.status = "exited";
        entry.exitCode = code;
      }
      clearTimeout(entry.lifetimeTimer);
      this.wake(entry);
    });
    proc.on("error", (err) => {
      const text = `\n[could not run: ${err.message}]\n`;
      entry.total += text.length;
      entry.buffer += text;
      if (entry.status === "running") entry.status = "exited";
      clearTimeout(entry.lifetimeTimer);
      this.wake(entry);
    });
    this.entries.set(id, entry);
    return { ok: true, id };
  }

  /** The output written since the last read. With `waitMs`, waits a short time for new output or for the end. */
  async read(id: string, options: { waitMs?: number; maxChars?: number } = {}): Promise<BackgroundOutput | null> {
    const entry = this.entries.get(id);
    if (!entry) return null;
    const waitMs = Math.min(Math.max(Math.floor(options.waitMs ?? 0), 0), MAX_WAIT_MS);
    if (waitMs > 0 && entry.status === "running" && entry.total === entry.readFrom) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, waitMs);
        entry.waiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    const dropped = Math.max(0, entry.total - entry.buffer.length - entry.readFrom);
    let available = entry.buffer.slice(Math.max(0, entry.readFrom - (entry.total - entry.buffer.length)));
    // While the command runs, keep a short unfinished last line back until its end arrives,
    // so a secret split between two reads is never shown in pieces that redaction cannot match.
    let heldBack = 0;
    if (entry.status === "running") {
      const partial = available.length - (available.lastIndexOf("\n") + 1);
      if (partial > 0 && partial <= HOLD_BACK_CHARS) {
        heldBack = partial;
        available = available.slice(0, available.length - partial);
      }
    }
    const limit = Math.max(500, options.maxChars ?? DEFAULT_SHOWN_CHARS);
    // Redact the whole new text first, then cut it, so a cut never splits a secret before redaction.
    const redacted = redactSecrets(available);
    const shown = redacted.length > limit ? redacted.slice(redacted.length - limit) : redacted;
    entry.readFrom = entry.total - heldBack;
    return {
      id: entry.id,
      command: entry.command,
      status: entry.status,
      exitCode: entry.exitCode,
      output: shown,
      notShown: dropped + (redacted.length - shown.length),
      runningForMs: Date.now() - entry.startedAt,
    };
  }

  /** Stops a command and everything it started. Returns false for an unknown id. */
  stop(id: string): boolean {
    const entry = this.entries.get(id);
    if (!entry) return false;
    if (entry.status === "running") this.finish(entry, "stopped");
    return true;
  }

  list(): Array<{ id: string; command: string; status: BackgroundStatus }> {
    return [...this.entries.values()].map((e) => ({ id: e.id, command: e.command, status: e.status }));
  }

  /** Ends every running command, softly first. Called when the session is cancelled. */
  stopAll(): void {
    for (const entry of this.entries.values()) if (entry.status === "running") this.finish(entry, "stopped");
  }

  /** Ends every running command at once and waits for nothing. Only for the moment the app exits. */
  killAllNow(): void {
    for (const entry of this.entries.values()) {
      if (entry.status !== "running" || entry.proc.pid === undefined) continue;
      try {
        if (process.platform === "win32") spawnSync("taskkill", ["/pid", String(entry.proc.pid), "/t", "/f"]);
        else process.kill(-entry.proc.pid, "SIGKILL");
      } catch {
        // Already gone.
      }
    }
  }

  private finish(entry: Entry, status: "stopped" | "timed_out"): void {
    if (entry.status !== "running") return;
    entry.status = status;
    clearTimeout(entry.lifetimeTimer);
    killProcessTree(entry.proc);
    // A command that ignores the first signal gets a hard kill.
    const hard = setTimeout(() => killProcessTree(entry.proc, "SIGKILL"), KILL_GRACE_MS);
    hard.unref();
    entry.proc.once("close", () => clearTimeout(hard));
    this.wake(entry);
  }

  private wake(entry: Entry): void {
    const waiters = entry.waiters.splice(0);
    for (const wake of waiters) wake();
  }
}
