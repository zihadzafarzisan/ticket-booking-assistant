import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { isIP } from "node:net";
import { dirname } from "node:path";
import type { BotTask, NotifierStatus, Snapshot } from "./contracts";
import {
  getDefaultSecretProtector,
  type SecretProtector,
} from "./credentials";

export type NotificationKind =
  | "seats_found"
  | "seats_reserved"
  | "queue_entered"
  | "attention_needed"
  | "test";

export interface NotificationPayload {
  kind: NotificationKind;
  title: string;
  message: string;
  movieName?: string;
  seats?: string[];
  showInfo?: string;
  url?: string;
  timestamp: string;
}

export interface NotificationResult {
  sent: boolean;
  channels: string[];
  errors: string[];
  payload: NotificationPayload;
}

export interface NotifierConfig {
  enabled: boolean;
  desktop: boolean;
  sound: boolean;
  webhookUrl: string;
  telegramBotToken: string;
  telegramChatId: string;
}

export interface NotifierInput {
  enabled?: unknown;
  desktop?: unknown;
  sound?: unknown;
  webhookUrl?: unknown;
  clearWebhook?: unknown;
  telegramBotToken?: unknown;
  telegramChatId?: unknown;
  clearTelegram?: unknown;
}

export type CommandRunner = (
  command: string,
  args: string[],
  stdin?: string,
) => Promise<void>;

export type FetchLike = (
  input: string,
  init?: RequestInit,
) => Promise<{ ok: boolean; status: number }>;

export interface BotNotifierOptions {
  platform?: NodeJS.Platform;
  disabledByEnv?: boolean;
  runCommand?: CommandRunner;
  fetchImpl?: FetchLike;
  onDispatch?: (result: NotificationResult) => void;
  now?: () => Date;
  protector?: SecretProtector | null;
}

const DEFAULT_CONFIG: NotifierConfig = {
  enabled: true,
  desktop: true,
  sound: true,
  webhookUrl: "",
  telegramBotToken: "",
  telegramChatId: "",
};

const BLOCKED_WEBHOOK_HOSTS = new Set([
  "localhost",
  "127.0.0.1",
  "::1",
  "0.0.0.0",
  "169.254.169.254",
  "metadata.google.internal",
  "metadata.goog",
]);

function isPrivateOrReservedIpv4(ip: string): boolean {
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64.0.0/10
  if (a === 169 && b === 254) return true; // Link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 192 && b === 0 && (parts[2] === 0 || parts[2] === 2)) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a >= 224) return true; // Multicast & reserved
  return false;
}

function isPrivateOrReservedIpv6(ip: string): boolean {
  const norm = ip.toLowerCase();
  if (norm === "::" || norm === "::1") return true;
  // Expand or detect all-zero / loopback forms like 0:0:0:0:0:0:0:1
  if (/^(0+:){6,7}0*1?$/.test(norm)) return true;
  // IPv4-mapped IPv6 addresses: ::ffff:a.b.c.d or ::ffff:XXXX:YYYY
  const mappedDotted = norm.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mappedDotted) return isPrivateOrReservedIpv4(mappedDotted[1]);
  const mappedHex = norm.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (mappedHex) {
    const hi = parseInt(mappedHex[1], 16);
    const lo = parseInt(mappedHex[2], 16);
    return isPrivateOrReservedIpv4(
      `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`,
    );
  }
  const firstGroup = norm.split(":")[0];
  if (firstGroup) {
    const val = parseInt(firstGroup, 16);
    if (!Number.isNaN(val)) {
      // fc00::/7 ULA, fe80::/10 link-local, fec0::/10 site-local, ff00::/8 multicast
      if ((val & 0xfe00) === 0xfc00) return true;
      if ((val & 0xffc0) === 0xfe80) return true;
      if ((val & 0xffc0) === 0xfec0) return true;
      if ((val & 0xff00) === 0xff00) return true;
    }
  }
  return false;
}

export function validateWebhookUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("Enter a valid HTTPS webhook URL.");
  }
  if (parsed.protocol !== "https:") {
    throw new Error("Webhook URL must use https://.");
  }
  if (parsed.username || parsed.password) {
    throw new Error("Webhook URL cannot contain embedded credentials.");
  }
  const rawHost = parsed.hostname.toLowerCase();
  const host =
    rawHost.startsWith("[") && rawHost.endsWith("]")
      ? rawHost.slice(1, -1)
      : rawHost;
  const ipVersion = isIP(host);
  if (
    BLOCKED_WEBHOOK_HOSTS.has(host) ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    (ipVersion === 4 && isPrivateOrReservedIpv4(host)) ||
    (ipVersion === 6 && isPrivateOrReservedIpv6(host))
  ) {
    throw new Error("Webhook URL must point to a public HTTPS endpoint.");
  }
  return parsed.href;
}

function redactTelegramSecrets(message: string): string {
  return message.replace(/bot[^/\s?#]+/gi, "bot[REDACTED]");
}

function defaultRunCommand(
  command: string,
  args: string[],
  stdin?: string,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      windowsHide: true,
      stdio: ["pipe", "ignore", "pipe"],
    });
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`${command} notification timed out.`));
    }, 8_000);
    child.stderr?.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.once("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else
        reject(
          new Error(
            stderr.trim() || `${command} exited with code ${code ?? "unknown"}.`,
          ),
        );
    });
    child.stdin?.on("error", () => {});
    child.stdin?.end(stdin ?? "");
  });
}

const WINDOWS_TOAST_SCRIPT = `
$ErrorActionPreference = 'Stop'
$raw = [Console]::In.ReadToEnd()
$payload = $raw | ConvertFrom-Json
$title = [string]$payload.title
$body = [string]$payload.message
try {
  [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null
  [Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null
  $esc = { param($s) [System.Security.SecurityElement]::Escape($s) }
  $xml = "<toast><visual><binding template='ToastGeneric'><text>$(& $esc $title)</text><text>$(& $esc $body)</text></binding></visual></toast>"
  $doc = New-Object Windows.Data.Xml.Dom.XmlDocument
  $doc.LoadXml($xml)
  $toast = New-Object Windows.UI.Notifications.ToastNotification $doc
  $appId = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe'
  [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($appId).Show($toast)
} catch {
  Add-Type -AssemblyName System.Windows.Forms
  Add-Type -AssemblyName System.Drawing
  $n = New-Object System.Windows.Forms.NotifyIcon
  $n.Icon = [System.Drawing.SystemIcons]::Information
  $n.BalloonTipTitle = $title.Substring(0, [Math]::Min(63, $title.Length))
  $n.BalloonTipText = $body.Substring(0, [Math]::Min(255, $body.Length))
  $n.Visible = $true
  $n.ShowBalloonTip(7000)
  Start-Sleep -Milliseconds 1200
  $n.Dispose()
}
`.trim();

const WINDOWS_SOUND_SCRIPT = `
$raw = [Console]::In.ReadToEnd()
$payload = $raw | ConvertFrom-Json
$kind = [string]$payload.kind
try {
  if ($kind -eq 'attention_needed') {
    [console]::beep(740, 180)
    [console]::beep(622, 240)
  } elseif ($kind -eq 'seats_reserved') {
    [console]::beep(880, 140)
    [console]::beep(1175, 160)
    [console]::beep(1568, 280)
  } else {
    [console]::beep(880, 140)
    [console]::beep(1319, 220)
  }
} catch {
  [System.Media.SystemSounds]::Exclamation.Play()
}
`.trim();

interface TrackedNotifyState {
  seatsFoundKey?: string;
  lastSeatsFoundAt?: number;
  reservedKey?: string;
  attentionKey?: string;
  queueKey?: string;
}

function summarizeTaskSeats(task: BotTask): string[] {
  const handoffSeats = task.results.find((r) => r.handoff?.selectedSeats?.length)
    ?.handoff?.selectedSeats;
  if (handoffSeats?.length) return handoffSeats;
  const candidateSeats = task.results[0]?.seatLabels;
  if (candidateSeats?.length) return candidateSeats;
  if (task.input.targetSeats?.length) return task.input.targetSeats;
  return [];
}

function summarizeShowInfo(task: BotTask): string | undefined {
  const show = task.results[0]?.showtime;
  if (!show) return undefined;
  return `${show.cinema.name} · ${show.date} ${show.time}`;
}

export class BotNotifier {
  private config: NotifierConfig = { ...DEFAULT_CONFIG };
  private readonly platform: NodeJS.Platform;
  private readonly disabledByEnv: boolean;
  private readonly runCommand: CommandRunner;
  private readonly fetchImpl: FetchLike;
  private readonly onDispatch?: (result: NotificationResult) => void;
  private readonly now: () => Date;
  private readonly protector?: SecretProtector;
  private persistQueue: Promise<void> = Promise.resolve();
  private initialized = false;
  private tracked = new Map<string, TrackedNotifyState>();
  private lastSentAt?: string;
  private lastEvent?: string;
  private lastChannels?: string[];
  private lastError?: string;

  constructor(
    private filename?: string,
    options: BotNotifierOptions = {},
  ) {
    this.platform = options.platform ?? process.platform;
    this.disabledByEnv =
      options.disabledByEnv ?? process.env.BOT_NO_NOTIFY === "1";
    this.runCommand = options.runCommand ?? defaultRunCommand;
    this.fetchImpl = options.fetchImpl ?? ((url, init) => fetch(url, init));
    this.onDispatch = options.onDispatch;
    this.now = options.now ?? (() => new Date());
    this.protector =
      options.protector === null
        ? undefined
        : (options.protector ?? getDefaultSecretProtector());

    // Optional environment defaults before loading saved file
    if (process.env.BOT_WEBHOOK_URL) {
      try {
        this.config.webhookUrl = validateWebhookUrl(process.env.BOT_WEBHOOK_URL);
      } catch {
        // Ignore invalid env webhook
      }
    }
    if (process.env.BOT_TELEGRAM_BOT_TOKEN && process.env.BOT_TELEGRAM_CHAT_ID) {
      this.config.telegramBotToken = process.env.BOT_TELEGRAM_BOT_TOKEN.trim();
      this.config.telegramChatId = process.env.BOT_TELEGRAM_CHAT_ID.trim();
    }
  }

  async init() {
    if (!this.filename) return;
    let raw: string;
    try {
      raw = await readFile(this.filename, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    const parsed = JSON.parse(raw) as Partial<NotifierConfig> & {
      version?: number;
      protectedSecrets?: string;
    };
    if (parsed && typeof parsed === "object") {
      if (typeof parsed.enabled === "boolean") this.config.enabled = parsed.enabled;
      if (typeof parsed.desktop === "boolean") this.config.desktop = parsed.desktop;
      if (typeof parsed.sound === "boolean") this.config.sound = parsed.sound;
      if (typeof parsed.telegramChatId === "string") {
        this.config.telegramChatId = parsed.telegramChatId.trim();
      }
      if (typeof parsed.protectedSecrets === "string" && parsed.protectedSecrets) {
        if (!this.protector) {
          throw new Error(
            "Saved notifier secrets require Windows credential protection.",
          );
        }
        const unlocked = JSON.parse(
          await this.protector.unprotect(parsed.protectedSecrets),
        ) as { webhookUrl?: string; telegramBotToken?: string };
        if (typeof unlocked.webhookUrl === "string" && unlocked.webhookUrl.trim()) {
          this.config.webhookUrl = validateWebhookUrl(unlocked.webhookUrl);
        }
        if (typeof unlocked.telegramBotToken === "string") {
          this.config.telegramBotToken = unlocked.telegramBotToken.trim();
        }
      } else {
        // Seamless backward-compatible load of legacy plaintext notifier.json
        if (typeof parsed.webhookUrl === "string" && parsed.webhookUrl.trim()) {
          this.config.webhookUrl = validateWebhookUrl(parsed.webhookUrl);
        }
        if (typeof parsed.telegramBotToken === "string") {
          this.config.telegramBotToken = parsed.telegramBotToken.trim();
        }
      }
    }
  }

  status(): NotifierStatus {
    let webhookHost = "";
    if (this.config.webhookUrl) {
      try {
        webhookHost = new URL(this.config.webhookUrl).host;
      } catch {
        webhookHost = "";
      }
    }
    return {
      enabled: this.config.enabled,
      desktop: this.config.desktop,
      sound: this.config.sound,
      webhookConfigured: Boolean(this.config.webhookUrl),
      webhookHost,
      telegramConfigured: Boolean(
        this.config.telegramBotToken && this.config.telegramChatId,
      ),
      telegramChatId: this.config.telegramChatId,
      ...(this.lastSentAt ? { lastSentAt: this.lastSentAt } : {}),
      ...(this.lastEvent ? { lastEvent: this.lastEvent } : {}),
      ...(this.lastChannels ? { lastChannels: [...this.lastChannels] } : {}),
      ...(this.lastError ? { lastError: this.lastError } : {}),
    };
  }

  async configure(input: NotifierInput): Promise<NotifierStatus> {
    if (!input || typeof input !== "object") {
      throw new Error("Notifier settings are required.");
    }
    const next: NotifierConfig = { ...this.config };
    if (input.enabled !== undefined) {
      if (typeof input.enabled !== "boolean")
        throw new Error("Invalid enabled setting.");
      next.enabled = input.enabled;
    }
    if (input.desktop !== undefined) {
      if (typeof input.desktop !== "boolean")
        throw new Error("Invalid desktop notification setting.");
      next.desktop = input.desktop;
    }
    if (input.sound !== undefined) {
      if (typeof input.sound !== "boolean")
        throw new Error("Invalid sound alert setting.");
      next.sound = input.sound;
    }
    if (input.clearWebhook === true) {
      next.webhookUrl = "";
    } else if (typeof input.webhookUrl === "string") {
      const trimmed = input.webhookUrl.trim();
      if (trimmed) next.webhookUrl = validateWebhookUrl(trimmed);
    }
    if (input.clearTelegram === true) {
      next.telegramBotToken = "";
      next.telegramChatId = "";
    } else {
      if (typeof input.telegramBotToken === "string" && input.telegramBotToken.trim()) {
        const token = input.telegramBotToken.trim();
        if (!/^\d{5,20}:[A-Za-z0-9_-]{20,100}$/.test(token)) {
          throw new Error("Invalid Telegram bot token format.");
        }
        next.telegramBotToken = token;
      }
      if (typeof input.telegramChatId === "string" && input.telegramChatId.trim()) {
        const chatId = input.telegramChatId.trim();
        if (!/^-?\d{3,25}$/.test(chatId)) {
          throw new Error("Telegram chat ID must be a numeric ID.");
        }
        next.telegramChatId = chatId;
      }
      if (
        (next.telegramBotToken && !next.telegramChatId) ||
        (!next.telegramBotToken && next.telegramChatId)
      ) {
        throw new Error("Enter both a Telegram bot token and chat ID.");
      }
    }

    this.config = next;
    await this.persist();
    return this.status();
  }

  private persist(): Promise<void> {
    if (!this.filename) return Promise.resolve();
    const filename = this.filename;
    const snapshot = { ...this.config };
    const run = this.persistQueue
      .catch(() => {})
      .then(async () => {
        const record: Record<string, unknown> = {
          version: 1,
          enabled: snapshot.enabled,
          desktop: snapshot.desktop,
          sound: snapshot.sound,
          telegramChatId: snapshot.telegramChatId,
        };
        if (this.protector) {
          if (snapshot.webhookUrl || snapshot.telegramBotToken) {
            record.protectedSecrets = await this.protector.protect(
              JSON.stringify({
                webhookUrl: snapshot.webhookUrl,
                telegramBotToken: snapshot.telegramBotToken,
              }),
            );
          }
        } else {
          record.webhookUrl = snapshot.webhookUrl;
          record.telegramBotToken = snapshot.telegramBotToken;
        }
        await mkdir(dirname(filename), { recursive: true });
        const temp = `${filename}.${process.pid}.${randomUUID()}.tmp`;
        try {
          const fh = await open(temp, "w", 0o600);
          try {
            await fh.writeFile(JSON.stringify(record, null, 2), "utf8");
            await fh.sync();
          } finally {
            await fh.close();
          }
          for (let attempt = 0; attempt < 4; attempt++) {
            try {
              await rename(temp, filename);
              return;
            } catch (error) {
              const code = (error as NodeJS.ErrnoException).code;
              if (
                attempt === 3 ||
                (code !== "EPERM" && code !== "EBUSY" && code !== "EACCES")
              )
                throw error;
              await new Promise((done) => setTimeout(done, 40 * (attempt + 1)));
            }
          }
        } catch (error) {
          await rm(temp, { force: true }).catch(() => {});
          throw error;
        }
      });
    this.persistQueue = run.catch(() => {});
    return run;
  }

  handleSnapshot(snapshot: Snapshot) {
    if (!this.initialized) {
      this.initialized = true;
      for (const task of snapshot.tasks) {
        this.tracked.set(task.id, this.captureBaseline(task));
      }
      return;
    }

    const activeIds = new Set<string>();
    for (const task of snapshot.tasks) {
      activeIds.add(task.id);
      const prev = this.tracked.get(task.id) || {};
      this.tracked.set(task.id, prev);

      // Reset deduplication when task is queued/stopped so a resumed run notifies again.
      if (task.status === "queued" || task.status === "stopped") {
        prev.seatsFoundKey = undefined;
        prev.lastSeatsFoundAt = undefined;
        prev.reservedKey = undefined;
        prev.attentionKey = undefined;
        prev.queueKey = undefined;
        continue;
      }

      const seats = summarizeTaskSeats(task);
      const showInfo = summarizeShowInfo(task);
      const seatLabelText = seats.length
        ? seats.join(", ")
        : `${task.input.requiredSeats} seat${task.input.requiredSeats === 1 ? "" : "s"}`;

      // 1. Seats found / ticket drop detected!
      const hasFoundSeats =
        Boolean(task.dropDetectedAt) ||
        (task.results.length > 0 &&
          !["stopped", "completed", "error"].includes(task.status));
      if (hasFoundSeats) {
        const showKey = task.results[0]?.showtime.id || task.results[0]?.key || "found";
        const foundKey = `${showKey}:${task.dropDetectedAt || "found"}`;
        const nowMs = this.now().getTime();
        const withinRetryCooldown =
          prev.seatsFoundKey?.startsWith(`${showKey}:`) &&
          prev.lastSeatsFoundAt !== undefined &&
          nowMs - prev.lastSeatsFoundAt < 60_000;
        if (prev.seatsFoundKey !== foundKey && !withinRetryCooldown) {
          prev.seatsFoundKey = foundKey;
          prev.lastSeatsFoundAt = nowMs;
          const where = showInfo ? ` (${showInfo})` : "";
          void this.notify({
            kind: "seats_found",
            title: `Seats Found: ${task.input.movieName}`,
            message: `${seatLabelText} available${where}! ${
              task.input.autoReserve && task.input.source !== "demo"
                ? "Bot is locking your seats now."
                : "Open dashboard to reserve."
            }`,
            movieName: task.input.movieName,
            seats,
            showInfo,
            url: task.results[0]?.showtime.bookingUrl,
            timestamp: this.now().toISOString(),
          }).catch(() => {});
        }
      }

      // 2. Seats locked and ready for payment!
      if (task.status === "awaiting_payment") {
        const handoff = task.results.find(
          (r) => r.handoff?.status === "awaiting_payment",
        )?.handoff;
        const reservedKey = `${handoff?.selectedSeats.join(",") || seatLabelText}:${handoff?.url || ""}`;
        if (prev.reservedKey !== reservedKey) {
          prev.reservedKey = reservedKey;
          const lockedSeats = handoff?.selectedSeats.length
            ? handoff.selectedSeats
            : seats;
          void this.notify({
            kind: "seats_reserved",
            title: `Seats Locked! Complete Payment`,
            message: `${task.input.movieName}: ${lockedSeats.join(", ") || seatLabelText} reserved. Complete checkout in your browser now!`,
            movieName: task.input.movieName,
            seats: lockedSeats,
            showInfo,
            url: handoff?.url,
            timestamp: this.now().toISOString(),
          }).catch(() => {});
        }
      }

      // 3. Virtual queue entered (no-refresh holding mode)
      if (task.pageRefreshState === "in_queue") {
        const queueKey = `${task.lastPageUrl || task.id}:in_queue`;
        if (prev.queueKey !== queueKey) {
          prev.queueKey = queueKey;
          const where = showInfo ? ` (${showInfo})` : "";
          void this.notify({
            kind: "queue_entered",
            title: `In Cineplex Queue: ${task.input.movieName}`,
            message: `${task.queueStatus || "Holding your place in the virtual queue without refreshing."}${where} Seats will lock automatically when admitted.`,
            movieName: task.input.movieName,
            seats,
            showInfo,
            url: task.lastPageUrl || task.results[0]?.showtime.bookingUrl,
            timestamp: this.now().toISOString(),
          }).catch(() => {});
        }
      } else {
        prev.queueKey = undefined;
      }

      // 4. Manual handoff needed (login / CAPTCHA / checkout blocked)
      if (task.status === "awaiting_user") {
        const handoff = task.results.find((r) => r.handoff)?.handoff;
        if (handoff) {
          const attentionKey = `${handoff.reason || ""}:${handoff.message}`;
          if (prev.attentionKey !== attentionKey) {
            prev.attentionKey = attentionKey;
            void this.notify({
              kind: "attention_needed",
              title: `Action Needed: ${task.input.movieName}`,
              message: handoff.message,
              movieName: task.input.movieName,
              seats: handoff.selectedSeats,
              showInfo,
              url: handoff.url,
              timestamp: this.now().toISOString(),
            }).catch(() => {});
          }
        }
      }
    }

    for (const id of this.tracked.keys()) {
      if (!activeIds.has(id)) this.tracked.delete(id);
    }
  }

  private captureBaseline(task: BotTask): TrackedNotifyState {
    const state: TrackedNotifyState = {};
    if (task.dropDetectedAt || task.results.length > 0) {
      const showKey = task.results[0]?.showtime.id || task.results[0]?.key || "found";
      state.seatsFoundKey = `${showKey}:${task.dropDetectedAt || "found"}`;
      state.lastSeatsFoundAt = this.now().getTime();
    }
    if (task.status === "awaiting_payment") {
      const handoff = task.results.find(
        (r) => r.handoff?.status === "awaiting_payment",
      )?.handoff;
      state.reservedKey = `${handoff?.selectedSeats.join(",") || summarizeTaskSeats(task).join(",")}:${handoff?.url || ""}`;
    }
    if (task.pageRefreshState === "in_queue") {
      state.queueKey = `${task.lastPageUrl || task.id}:in_queue`;
    }
    if (task.status === "awaiting_user") {
      const handoff = task.results.find((r) => r.handoff)?.handoff;
      if (handoff) {
        state.attentionKey = `${handoff.reason || ""}:${handoff.message}`;
      }
    }
    return state;
  }

  async sendTest(): Promise<NotificationResult> {
    return this.notify(
      {
        kind: "test",
        title: "Cinebot Notifier Test",
        message:
          "Alerts are working! You will be notified instantly when your selected seats are found.",
        movieName: "Test Alert",
        seats: ["E5", "E6"],
        timestamp: this.now().toISOString(),
      },
      { force: true },
    );
  }

  async notify(
    payload: NotificationPayload,
    options: { force?: boolean } = {},
  ): Promise<NotificationResult> {
    if ((!this.config.enabled && !options.force) || this.disabledByEnv) {
      return { sent: false, channels: [], errors: [], payload };
    }

    const channels: string[] = [];
    const errors: string[] = [];
    const tasks: Promise<void>[] = [];

    if (this.config.desktop) {
      tasks.push(
        this.sendDesktop(payload)
          .then(() => {
            channels.push("desktop");
          })
          .catch((error) => {
            errors.push(`desktop: ${(error as Error).message}`);
          }),
      );
    }

    if (this.config.sound) {
      tasks.push(
        this.sendSound(payload)
          .then(() => {
            channels.push("sound");
          })
          .catch((error) => {
            errors.push(`sound: ${(error as Error).message}`);
          }),
      );
    }

    if (this.config.webhookUrl) {
      tasks.push(
        this.sendWebhook(this.config.webhookUrl, payload)
          .then(() => {
            channels.push("webhook");
          })
          .catch((error) => {
            errors.push(`webhook: ${(error as Error).message}`);
          }),
      );
    }

    if (this.config.telegramBotToken && this.config.telegramChatId) {
      tasks.push(
        this.sendTelegram(
          this.config.telegramBotToken,
          this.config.telegramChatId,
          payload,
        )
          .then(() => {
            channels.push("telegram");
          })
          .catch((error) => {
            errors.push(
              `telegram: ${redactTelegramSecrets((error as Error).message)}`,
            );
          }),
      );
    }

    await Promise.all(tasks);

    this.lastSentAt = payload.timestamp;
    this.lastEvent = payload.title;
    this.lastChannels = channels;
    this.lastError = errors.length ? errors.join("; ") : undefined;

    const result: NotificationResult = {
      sent: channels.length > 0,
      channels,
      errors,
      payload,
    };
    try {
      this.onDispatch?.(result);
    } catch {
      /* ignore dispatch observer errors */
    }
    return result;
  }

  private async sendDesktop(payload: NotificationPayload) {
    if (this.platform === "win32") {
      await this.runCommand(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-Command", WINDOWS_TOAST_SCRIPT],
        JSON.stringify({ title: payload.title, message: payload.message }),
      );
      return;
    }
    if (this.platform === "darwin") {
      const esc = (s: string) => s.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
      await this.runCommand("osascript", [
        "-e",
        `display notification "${esc(payload.message)}" with title "${esc(payload.title)}"`,
      ]);
      return;
    }
    await this.runCommand("notify-send", ["--", payload.title, payload.message]);
  }

  private async sendSound(payload: NotificationPayload) {
    if (this.platform === "win32") {
      await this.runCommand(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-Command", WINDOWS_SOUND_SCRIPT],
        JSON.stringify({ kind: payload.kind }),
      );
      return;
    }
    if (this.platform === "darwin") {
      await this.runCommand("afplay", ["/System/Library/Sounds/Glass.aiff"]);
      return;
    }
    if (process.stdout?.isTTY) {
      process.stdout.write("\u0007");
    }
  }

  private async sendWebhook(url: string, payload: NotificationPayload) {
    const host = new URL(url).hostname.toLowerCase();
    const text = `**${payload.title}**\n${payload.message}${payload.url ? `\n${payload.url}` : ""}`;
    let body: Record<string, unknown>;
    if (host.includes("discord.com") || host.includes("discordapp.com")) {
      body = { content: text };
    } else if (host.includes("hooks.slack.com")) {
      body = { text: `*${payload.title}*\n${payload.message}` };
    } else {
      body = {
        event: payload.kind,
        title: payload.title,
        message: payload.message,
        movieName: payload.movieName,
        seats: payload.seats,
        showInfo: payload.showInfo,
        url: payload.url,
        timestamp: payload.timestamp,
      };
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8_000);
    try {
      const response = await this.fetchImpl(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        redirect: "error",
        signal: controller.signal,
      });
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }
    } finally {
      clearTimeout(timer);
    }
  }

  private async sendTelegram(
    token: string,
    chatId: string,
    payload: NotificationPayload,
  ) {
    const text = `${payload.title}\n${payload.message}${payload.url ? `\n${payload.url}` : ""}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8_000);
    try {
      const response = await this.fetchImpl(
        `https://api.telegram.org/bot${encodeURIComponent(token)}/sendMessage`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            chat_id: chatId,
            text,
            disable_web_page_preview: true,
          }),
          signal: controller.signal,
        },
      );
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }
    } finally {
      clearTimeout(timer);
    }
  }
}
