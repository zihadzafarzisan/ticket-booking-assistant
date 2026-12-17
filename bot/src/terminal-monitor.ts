import type { BotTask, Snapshot } from "./contracts";
import type { NotificationResult } from "./notifier";

export interface TerminalMonitorOptions {
  write?: (line: string) => void;
  color?: boolean;
  bell?: boolean;
  now?: () => Date;
  dashboardUrl?: string;
}

interface TrackedTask {
  status: BotTask["status"];
  pageRefreshState?: BotTask["pageRefreshState"];
  queueStatus?: string;
  checks: number;
  reportedCheck: number;
  dropDetectedAt?: string;
  handoffSignature?: string;
  pageRefreshCount: number;
  movieName: string;
}

const ANSI = {
  reset: "\u001b[0m",
  bold: "\u001b[1m",
  dim: "\u001b[2m",
  red: "\u001b[31m",
  green: "\u001b[32m",
  yellow: "\u001b[33m",
  blue: "\u001b[34m",
  magenta: "\u001b[35m",
  cyan: "\u001b[36m",
  gray: "\u001b[90m",
  brightGreen: "\u001b[92m",
  brightYellow: "\u001b[93m",
  brightCyan: "\u001b[96m",
} as const;

function formatClock(date: Date): string {
  return date.toLocaleTimeString("en-GB", {
    hour12: false,
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

function summarizeSelection(task: BotTask): string {
  const parts: string[] = [];
  parts.push(`Date: ${task.input.targetDate}`);
  if (task.input.locationIds.length) {
    parts.push(`Branch: ${task.input.locationIds.join(", ")}`);
  } else {
    parts.push("Branch: Any");
  }
  if (task.input.preferredShowtime) {
    parts.push(`Showtime: ${task.input.preferredShowtime}`);
  }
  if (task.input.preferredHall) {
    parts.push(`Hall: ${task.input.preferredHall}`);
  }
  if (task.input.allowedRows.length) {
    parts.push(`Rows: ${task.input.allowedRows.join(", ")}`);
  } else {
    parts.push("Rows: Any");
  }
  if (task.input.targetSeats?.length) {
    parts.push(
      `Seats: ${task.input.targetSeats.join(", ")}${task.input.exactSeatsOnly ? " (exact only)" : ""}`,
    );
  } else {
    parts.push(`Seats: ${task.input.requiredSeats} (auto)`);
  }
  if (task.input.mode === "monitor") {
    parts.push(`Every ${task.input.intervalSeconds}s`);
    if (task.input.source !== "demo") {
      parts.push(
        `Live page: ${task.input.refreshBrowserPage !== false ? "ON" : "OFF"}`,
      );
    }
  } else {
    parts.push("Instant");
  }
  return parts.join(" | ");
}

function summarizeTargetSeats(task: BotTask): string {
  if (task.input.targetSeats?.length) {
    return task.input.targetSeats.join(", ");
  }
  const candidateLabels = task.results[0]?.seatLabels;
  if (candidateLabels?.length) {
    return candidateLabels.join(", ");
  }
  const rowText = task.input.allowedRows.length
    ? ` in rows ${task.input.allowedRows.join(", ")}`
    : "";
  return `${task.input.requiredSeats} seat${task.input.requiredSeats === 1 ? "" : "s"}${rowText}`;
}

function latestHandoff(task: BotTask) {
  for (const result of task.results) {
    if (result.handoff) {
      return { result, handoff: result.handoff };
    }
  }
  return undefined;
}

function compactText(text: string, maxLen = 140): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 1)}…`;
}

export class TerminalMonitor {
  private readonly write: (line: string) => void;
  private readonly color: boolean;
  private readonly bell: boolean;
  private readonly now: () => Date;
  private readonly dashboardUrl?: string;
  private initialized = false;
  private tracked = new Map<string, TrackedTask>();
  private lastBrowserConnected?: boolean;

  constructor(options: TerminalMonitorOptions = {}) {
    this.write = options.write || ((line) => process.stdout.write(`${line}\n`));
    const isTty = Boolean(process.stdout?.isTTY);
    this.color =
      options.color ?? (isTty && process.env.NO_COLOR === undefined);
    this.bell = options.bell ?? isTty;
    this.now = options.now || (() => new Date());
    this.dashboardUrl = options.dashboardUrl;
  }

  private paint(text: string, ...codes: string[]): string {
    if (!this.color || !codes.length) return text;
    return `${codes.join("")}${text}${ANSI.reset}`;
  }

  private line(
    tag: string,
    tagColor: string,
    body: string,
    options: { boldTag?: boolean; ring?: boolean } = {},
  ) {
    const stamp = this.paint(`[${formatClock(this.now())}]`, ANSI.gray);
    const padded = `[${tag}]`.padEnd(12, " ");
    const styledTag = this.paint(
      padded,
      ...(options.boldTag ? [ANSI.bold, tagColor] : [tagColor]),
    );
    const bellPrefix = options.ring && this.bell ? "\u0007" : "";
    this.write(`${bellPrefix}${stamp} ${styledTag} ${body}`);
  }

  private indent(text: string, colorCode: string = ANSI.dim) {
    this.write(`                       ${this.paint(text, colorCode)}`);
  }

  printBanner(mode: "server" | "watch" = "server") {
    const bar = this.paint(
      "============================================================",
      ANSI.cyan,
    );
    this.write("");
    this.write(bar);
    this.write(
      this.paint(
        mode === "watch"
          ? "  CINEBOT · Live Terminal Drop Monitor (Attached)"
          : "  CINEBOT · Star Cineplex Drop Sniper & Terminal Monitor",
        ANSI.bold,
        ANSI.brightCyan,
      ),
    );
    if (this.dashboardUrl) {
      this.write(
        `  Dashboard : ${this.paint(this.dashboardUrl, ANSI.brightGreen)}`,
      );
    }
    this.write(
      `  Workflow  : ${this.paint("Pick movie, rows & seats in dashboard -> live checks print here", ANSI.dim)}`,
    );
    this.write(
      `  Control   : ${this.paint("Press Ctrl+C to stop", ANSI.dim)}`,
    );
    this.write(bar);
    this.write("");
  }

  printNotification(result: NotificationResult) {
    if (result.channels.length > 0) {
      this.line(
        "NOTIFY",
        ANSI.brightGreen,
        `${this.paint(result.payload.title, ANSI.bold)} — sent via ${result.channels.join(", ")}`,
        { boldTag: true },
      );
    }
    if (result.errors.length > 0) {
      this.line(
        "NOTIFY ERR",
        ANSI.yellow,
        compactText(result.errors.join(" | "), 140),
      );
    }
  }

  handleSnapshot(snapshot: Snapshot) {
    if (!this.initialized) {
      this.initialized = true;
      this.lastBrowserConnected = snapshot.browser.connected;
      const active = snapshot.tasks.filter((t) =>
        [
          "queued",
          "scheduled",
          "scanning",
          "monitoring",
          "selecting",
          "awaiting_payment",
        ].includes(t.status),
      );
      if (active.length === 0) {
        this.line(
          "READY",
          ANSI.cyan,
          "No active missions yet. Select a movie, rows, and seats in the dashboard to start.",
        );
      } else {
        this.line(
          "ACTIVE",
          ANSI.cyan,
          `Watching ${active.length} active mission${active.length === 1 ? "" : "s"}:`,
          { boldTag: true },
        );
        for (const task of active) {
          this.indent(
            `${task.input.movieName} [${task.status.toUpperCase()}] — ${summarizeSelection(task)}`,
            ANSI.brightCyan,
          );
        }
      }
      for (const task of snapshot.tasks) {
        const handoff = latestHandoff(task)?.handoff;
        this.tracked.set(task.id, {
          status: task.status,
          pageRefreshState: task.pageRefreshState,
          queueStatus: task.queueStatus,
          checks: task.checks,
          reportedCheck: task.status === "scanning" ? Math.max(0, task.checks - 1) : task.checks,
          dropDetectedAt: task.dropDetectedAt,
          handoffSignature: handoff
            ? `${handoff.status}:${handoff.selectedSeats.join(",")}:${handoff.message}`
            : undefined,
          pageRefreshCount: task.pageRefreshCount ?? 0,
          movieName: task.input.movieName,
        });
      }
      return;
    }

    if (this.lastBrowserConnected !== snapshot.browser.connected) {
      this.lastBrowserConnected = snapshot.browser.connected;
      if (snapshot.browser.connected) {
        this.line(
          "BROWSER",
          ANSI.green,
          `Connected (${snapshot.browser.mode === "regular" ? "regular Chrome" : "managed browser"} · ${snapshot.browser.pages} tab${snapshot.browser.pages === 1 ? "" : "s"})`,
        );
      } else {
        this.line("BROWSER", ANSI.yellow, "Browser disconnected.");
      }
    }

    const currentIds = new Set<string>();
    for (const task of snapshot.tasks) {
      currentIds.add(task.id);
      const prev = this.tracked.get(task.id);
      if (!prev) {
        this.onTaskCreated(task);
      } else {
        this.onTaskUpdated(prev, task);
      }
    }

    for (const [id, prev] of this.tracked.entries()) {
      if (!currentIds.has(id)) {
        this.line("REMOVED", ANSI.gray, `${prev.movieName} · Mission removed.`);
        this.tracked.delete(id);
      }
    }
  }

  private onTaskCreated(task: BotTask) {
    const tag = task.input.mode === "monitor" ? "ARMED" : "STARTED";
    this.line(
      tag,
      ANSI.brightCyan,
      `${this.paint(task.input.movieName, ANSI.bold)} (${task.input.source === "demo" ? "demo" : task.input.source === "sandbox" ? "sandbox" : "live"})`,
      { boldTag: true },
    );
    this.indent(summarizeSelection(task), ANSI.cyan);
    const handoff = latestHandoff(task)?.handoff;
    const state: TrackedTask = {
      status: task.status,
      pageRefreshState: task.pageRefreshState,
      queueStatus: task.queueStatus,
      checks: task.checks,
      reportedCheck:
        task.status === "scanning" ? Math.max(0, task.checks - 1) : task.checks,
      dropDetectedAt: task.dropDetectedAt,
      handoffSignature: handoff
        ? `${handoff.status}:${handoff.selectedSeats.join(",")}:${handoff.message}`
        : undefined,
      pageRefreshCount: task.pageRefreshCount ?? 0,
      movieName: task.input.movieName,
    };
    this.tracked.set(task.id, state);
    if (task.checks > 0 && task.status !== "scanning") {
      this.reportCompletedCheck(state, task);
    }
  }

  private onTaskUpdated(prev: TrackedTask, task: BotTask) {
    const movie = this.paint(task.input.movieName, ANSI.bold);
    const hadNewDrop =
      Boolean(task.dropDetectedAt) &&
      task.dropDetectedAt !== prev.dropDetectedAt;

    if (hadNewDrop) {
      prev.dropDetectedAt = task.dropDetectedAt;
      const show = task.results[0]?.showtime;
      const showInfo = show
        ? ` (${show.cinema.name} · ${show.time})`
        : "";
      const latency =
        task.lastCheckLatencyMs !== undefined
          ? ` in ${task.lastCheckLatencyMs}ms`
          : "";
      this.line(
        "DROPPED!",
        ANSI.brightGreen,
        `${movie} · TICKETS RELEASED on check #${task.checks}${latency}!${showInfo} Acquiring ${summarizeTargetSeats(task)}...`,
        { boldTag: true, ring: true },
      );
      prev.reportedCheck = Math.max(prev.reportedCheck, task.checks);
    }

    if (
      task.status === "queued" &&
      prev.status !== "queued" &&
      prev.status !== "scanning"
    ) {
      this.line("RESUMED", ANSI.cyan, `${movie} · ${summarizeSelection(task)}`);
    }

    if (
      task.pageRefreshState === "in_queue" &&
      (prev.pageRefreshState !== "in_queue" ||
        task.queueStatus !== prev.queueStatus)
    ) {
      const statusDetail = task.queueStatus
        ? compactText(task.queueStatus, 110)
        : "Holding spot without refreshing — seats lock automatically when admitted";
      this.line(
        "IN QUEUE",
        ANSI.brightYellow,
        `${movie} · ${statusDetail} ${this.paint("(no refresh)", ANSI.dim)}`,
        { boldTag: true, ring: prev.pageRefreshState !== "in_queue" },
      );
    }

    if (
      task.checks > prev.reportedCheck &&
      task.status !== "scanning" &&
      task.pageRefreshState !== "in_queue"
    ) {
      this.reportCompletedCheck(prev, task);
      prev.reportedCheck = task.checks;
    } else if (task.pageRefreshState === "in_queue") {
      prev.reportedCheck = Math.max(prev.reportedCheck, task.checks);
    }

    if (task.status === "selecting" && prev.status !== "selecting") {
      const show = task.results[0]?.showtime;
      const where = show ? `${show.cinema.name} (${show.time})` : "Cineplex";
      this.line(
        "SELECTING",
        ANSI.magenta,
        `${movie} · Opening ${where} and locking ${summarizeTargetSeats(task)}...`,
        { boldTag: true },
      );
    }

    const foundHandoff = latestHandoff(task);
    const handoffSig = foundHandoff
      ? `${foundHandoff.handoff.status}:${foundHandoff.handoff.selectedSeats.join(",")}:${foundHandoff.handoff.message}`
      : undefined;

    if (
      task.status === "awaiting_payment" &&
      (prev.status !== "awaiting_payment" || handoffSig !== prev.handoffSignature)
    ) {
      const seats =
        foundHandoff?.handoff.selectedSeats.join(", ") ||
        summarizeTargetSeats(task);
      this.line(
        "RESERVED!",
        ANSI.brightGreen,
        `${movie} · Seats ${this.paint(seats, ANSI.bold, ANSI.brightGreen)} LOCKED — complete payment in browser!`,
        { boldTag: true, ring: true },
      );
      if (foundHandoff?.handoff.url) {
        this.indent(`Checkout: ${foundHandoff.handoff.url}`, ANSI.green);
      }
    } else if (
      task.status === "awaiting_user" &&
      foundHandoff &&
      handoffSig !== prev.handoffSignature
    ) {
      this.line(
        "ACTION",
        ANSI.brightYellow,
        `${movie} · ${compactText(foundHandoff.handoff.message)}`,
        { boldTag: true, ring: true },
      );
      if (foundHandoff.handoff.url) {
        this.indent(`Page: ${foundHandoff.handoff.url}`, ANSI.yellow);
      }
    } else if (
      prev.status === "selecting" &&
      task.status === "monitoring" &&
      task.waitReason?.message
    ) {
      this.line(
        "RETRY",
        ANSI.yellow,
        `${movie} · ${compactText(task.waitReason.message)} (next check in ${task.input.intervalSeconds}s)`,
      );
    }

    if (task.status === "stopped" && prev.status !== "stopped") {
      this.line(
        "STOPPED",
        ANSI.gray,
        `${movie} · Stopped after ${task.checks} check${task.checks === 1 ? "" : "s"}.`,
      );
    }

    if (task.status === "completed" && prev.status !== "completed") {
      this.line("DONE", ANSI.green, `${movie} · Marked complete.`, {
        boldTag: true,
      });
    }

    if (task.status === "error" && prev.status !== "error" && task.error) {
      this.line("ERROR", ANSI.red, `${movie} · ${compactText(task.error)}`, {
        boldTag: true,
      });
    }

    prev.status = task.status;
    prev.pageRefreshState = task.pageRefreshState;
    prev.queueStatus = task.queueStatus;
    prev.checks = task.checks;
    prev.handoffSignature = handoffSig;
    prev.pageRefreshCount = task.pageRefreshCount ?? 0;
    prev.movieName = task.input.movieName;
  }

  private reportCompletedCheck(prev: TrackedTask, task: BotTask) {
    const movie = this.paint(task.input.movieName, ANSI.bold);
    const latency =
      task.lastCheckLatencyMs !== undefined ? `${task.lastCheckLatencyMs}ms` : "";
    const pageInfo =
      (task.pageRefreshCount ?? 0) > 0
        ? ` · page #${task.pageRefreshCount}`
        : "";
    const timing = [latency, pageInfo ? pageInfo.slice(3) : ""]
      .filter(Boolean)
      .join(" · ");
    const nextHint =
      task.status === "monitoring"
        ? `next in ${task.input.intervalSeconds}s`
        : "";
    const meta = [timing, nextHint].filter(Boolean).join(" · ");
    const metaSuffix = meta ? ` ${this.paint(`(${meta})`, ANSI.dim)}` : "";

    if (task.status === "monitoring") {
      if (task.error) {
        this.line(
          `CHECK #${task.checks}`,
          ANSI.yellow,
          `${movie} · ${this.paint("RETRYING", ANSI.yellow)} — ${compactText(task.error)}${metaSuffix}`,
        );
        return;
      }
      const reason =
        task.waitReason?.title ||
        task.waitReason?.message ||
        "Tickets not dropped yet";
      const seatsNote = task.input.targetSeats?.length
        ? ` [${task.input.targetSeats.join(", ")}]`
        : task.input.allowedRows.length
          ? ` [rows ${task.input.allowedRows.join(",")}]`
          : "";
      this.line(
        `CHECK #${task.checks}`,
        ANSI.cyan,
        `${movie}${this.paint(seatsNote, ANSI.dim)} · ${this.paint("NOT DROPPED", ANSI.yellow)} — ${compactText(reason, 90)}${metaSuffix}`,
      );
      return;
    }

    if (task.status === "awaiting_user" && task.results.length === 0) {
      const reason =
        task.waitReason?.message ||
        task.waitReason?.title ||
        "No matching seats found";
      this.line(
        `CHECK #${task.checks}`,
        ANSI.yellow,
        `${movie} · NO MATCH — ${compactText(reason, 110)}${metaSuffix}`,
      );
      return;
    }

    if (task.status === "awaiting_user" && task.results.length > 0 && !prev.dropDetectedAt) {
      const show = task.results[0]?.showtime;
      const where = show ? ` (${show.cinema.name} · ${show.time})` : "";
      this.line(
        `CHECK #${task.checks}`,
        ANSI.brightGreen,
        `${movie} · FOUND ${task.results.length} OPTION${task.results.length === 1 ? "" : "S"}${where}${metaSuffix}`,
      );
    }
  }
}

export async function watchBotTerminal(
  baseUrl: string,
  options: TerminalMonitorOptions & { signal?: AbortSignal } = {},
) {
  const monitor = new TerminalMonitor({
    ...options,
    dashboardUrl: options.dashboardUrl || baseUrl,
  });
  monitor.printBanner("watch");

  const controller = new AbortController();
  const signal = options.signal || controller.signal;
  if (!options.signal) {
    for (const sig of ["SIGINT", "SIGTERM"] as const) {
      process.once(sig, () => controller.abort());
    }
  }

  let everConnected = false;
  while (!signal.aborted) {
    try {
      const res = await fetch(`${baseUrl.replace(/\/+$/, "")}/api/events`, {
        headers: { Accept: "text/event-stream" },
        signal,
      });
      if (!res.ok || !res.body) {
        throw new Error(`HTTP ${res.status}`);
      }
      everConnected = true;
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let currentEvent = "message";

      while (!signal.aborted) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let splitIdx = buffer.search(/\r?\n\r?\n/);
        while (splitIdx !== -1) {
          const sepMatch = buffer.slice(splitIdx).match(/^\r?\n\r?\n/);
          const sepLen = sepMatch ? sepMatch[0].length : 2;
          const frame = buffer.slice(0, splitIdx);
          buffer = buffer.slice(splitIdx + sepLen);
          currentEvent = "message";
          const dataLines: string[] = [];
          for (const rawLine of frame.split(/\r?\n/)) {
            if (rawLine.startsWith("event:")) {
              currentEvent = rawLine.slice(6).trim();
            } else if (rawLine.startsWith("data:")) {
              dataLines.push(rawLine.slice(5).trim());
            }
          }
          if (currentEvent === "snapshot" && dataLines.length) {
            try {
              const snapshot = JSON.parse(dataLines.join("\n")) as Snapshot;
              monitor.handleSnapshot(snapshot);
            } catch {
              // Ignore malformed frames
            }
          }
          splitIdx = buffer.search(/\r?\n\r?\n/);
        }
      }
      if (!signal.aborted) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 2000);
          signal.addEventListener(
            "abort",
            () => {
              clearTimeout(timer);
              resolve();
            },
            { once: true },
          );
        });
      }
    } catch (error) {
      if (signal.aborted) break;
      const msg = error instanceof Error ? error.message : String(error);
      const write = options.write || ((l: string) => process.stdout.write(`${l}\n`));
      write(
        `[${formatClock(new Date())}] [WAITING]    ${everConnected ? "Reconnecting to Cinebot" : "Waiting for Cinebot"} at ${baseUrl} (${msg})...`,
      );
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 2000);
        signal.addEventListener(
          "abort",
          () => {
            clearTimeout(timer);
            resolve();
          },
          { once: true },
        );
      });
    }
  }
}
