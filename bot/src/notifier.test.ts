import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { resolve, sep } from "node:path";
import {
  BotNotifier,
  validateWebhookUrl,
  type NotificationResult,
} from "./notifier";
import type { BotTask, Snapshot } from "./contracts";
import { BotRunner } from "./runner";
import { TaskStore } from "./store";
import { createBotServer } from "./server";
import { BrowserConnection } from "./browser-connection";
import { CredentialStore } from "./credentials";
import {
  DEFAULT_WEIGHTS,
  createSeatBlock,
  scoreResult,
} from "../../packages/core/src";

const tempDirs: string[] = [];

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    if (dir.startsWith(resolve(".bot-test-data") + sep)) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

function makeCandidate() {
  const seats = [5, 6].map((number) => ({
    id: `E${number}`,
    row: "E",
    number,
    label: `E${number}`,
    status: "available" as const,
  }));
  const showtime = {
    id: "show-1",
    movie: { id: "movie-1", title: "Dune: Part Two" },
    cinema: {
      id: "star-cineplex",
      name: "Star Cineplex Bashundhara",
      location: "Dhaka",
    },
    hall: {
      id: "h1",
      name: "Hall 1",
      screenType: "standard" as const,
      capacity: 40,
    },
    date: "2099-12-01",
    time: "19:30",
    screenType: "standard" as const,
    price: 600,
    currency: "BDT",
    availableSeats: 10,
    totalSeats: 40,
    bookingUrl: "https://kichole.com/shows/show-1/seats",
  };
  return {
    ...scoreResult(showtime, createSeatBlock("E", seats), DEFAULT_WEIGHTS),
    key: "show-1:block",
    seatLabels: ["E5", "E6"],
    simulated: false,
  };
}

function makeTask(overrides: Partial<BotTask> = {}): BotTask {
  return {
    id: "task-1",
    input: {
      movieName: "Dune: Part Two",
      targetDate: "2099-12-01",
      requiredSeats: 2,
      mode: "monitor",
      source: "live",
      intervalSeconds: 2,
      allowedRows: ["D", "E"],
      preferredTimes: ["evening"],
      locationIds: ["bashundhara"],
      preferredCategory: "any",
      rowPreference: "center",
      strategy: "best",
      keepTogether: true,
      autoReserve: true,
      targetSeats: ["E5", "E6"],
      exactSeatsOnly: true,
      refreshBrowserPage: true,
    },
    status: "monitoring",
    createdAt: "2099-12-01T10:00:00.000Z",
    updatedAt: "2099-12-01T10:00:00.000Z",
    checks: 1,
    results: [],
    logs: [],
    ...overrides,
  };
}

function makeSnapshot(tasks: BotTask[] = []): Snapshot {
  return {
    tasks,
    browser: { connected: true, pages: 1, headless: false, mode: "regular" },
    startedAt: "2099-12-01T10:00:00.000Z",
    version: "0.2.0",
    seq: 1,
  };
}

describe("BotNotifier", () => {
  it("validates webhook URLs strictly (HTTPS public endpoints only)", () => {
    expect(validateWebhookUrl("https://discord.com/api/webhooks/123/abc")).toBe(
      "https://discord.com/api/webhooks/123/abc",
    );
    expect(() => validateWebhookUrl("http://example.com/hook")).toThrow(
      /https:\/\//i,
    );
    expect(() => validateWebhookUrl("https://127.0.0.1/hook")).toThrow(
      /public HTTPS/i,
    );
    expect(() => validateWebhookUrl("https://192.168.1.5/hook")).toThrow(
      /public HTTPS/i,
    );
    expect(() =>
      validateWebhookUrl("https://user:pass@example.com/hook"),
    ).toThrow(/credentials/i);
  });

  it("notifies on seats found, seats reserved, and deduplicates until reset", async () => {
    const dispatches: NotificationResult[] = [];
    const commands: Array<{ command: string; stdin?: string }> = [];
    const fetchCalls: Array<{ url: string; body: Record<string, unknown> }> = [];

    const notifier = new BotNotifier(undefined, {
      platform: "win32",
      disabledByEnv: false,
      runCommand: async (command, _args, stdin) => {
        commands.push({ command, stdin });
      },
      fetchImpl: async (url, init) => {
        fetchCalls.push({
          url,
          body: JSON.parse(String(init?.body || "{}")),
        });
        return { ok: true, status: 200 };
      },
      onDispatch: (result) => dispatches.push(result),
    });

    await notifier.configure({
      enabled: true,
      desktop: true,
      sound: true,
      webhookUrl: "https://discord.com/api/webhooks/111/secret-token",
      telegramBotToken: "123456789:ABCDEFGHIJKLMNOPQRSTUVWX",
      telegramChatId: "987654321",
    });

    // Initial baseline
    notifier.handleSnapshot(makeSnapshot([makeTask()]));
    expect(dispatches).toHaveLength(0);

    // Drop detected / seats found!
    const cand = makeCandidate();
    const foundSnap = makeSnapshot([
      makeTask({
        status: "selecting",
        checks: 2,
        dropDetectedAt: "2099-12-01T10:00:04.000Z",
        results: [cand],
      }),
    ]);
    notifier.handleSnapshot(foundSnap);
    // Duplicate snapshot must not re-fire
    notifier.handleSnapshot(foundSnap);

    await vi.waitFor(() => expect(dispatches).toHaveLength(1));
    expect(dispatches[0].payload.kind).toBe("seats_found");
    expect(dispatches[0].payload.title).toContain("Seats Found");
    expect(dispatches[0].payload.message).toContain("E5, E6");
    expect(dispatches[0].channels).toEqual(
      expect.arrayContaining(["desktop", "sound", "webhook", "telegram"]),
    );

    // Verify Windows PowerShell receives JSON via stdin (never interpolated)
    expect(commands.some((c) => c.command === "powershell.exe" && c.stdin?.includes("Dune: Part Two"))).toBe(true);
    // Verify Discord webhook format
    const discordCall = fetchCalls.find((c) => c.url.includes("discord.com"));
    expect(discordCall?.body.content).toContain("Seats Found: Dune: Part Two");
    // Verify Telegram call
    const tgCall = fetchCalls.find((c) => c.url.includes("api.telegram.org"));
    expect(tgCall?.body.chat_id).toBe("987654321");
    expect(String(tgCall?.body.text)).toContain("E5, E6");

    // Seats reserved -> awaiting_payment fires seats_reserved alert
    notifier.handleSnapshot(
      makeSnapshot([
        makeTask({
          status: "awaiting_payment",
          checks: 2,
          dropDetectedAt: "2099-12-01T10:00:04.000Z",
          results: [
            {
              ...cand,
              handoff: {
                status: "awaiting_payment",
                message: "Seats E5, E6 locked.",
                url: "https://kichole.com/checkout/123",
                selectedSeats: ["E5", "E6"],
              },
            },
          ],
        }),
      ]),
    );
    await vi.waitFor(() => expect(dispatches).toHaveLength(2));
    expect(dispatches[1].payload.kind).toBe("seats_reserved");
    expect(dispatches[1].payload.message).toContain("E5, E6");

    // Stopping & resuming resets deduplication
    notifier.handleSnapshot(makeSnapshot([makeTask({ status: "stopped" })]));
    notifier.handleSnapshot(
      makeSnapshot([
        makeTask({
          status: "selecting",
          checks: 3,
          dropDetectedAt: "2099-12-01T10:05:00.000Z",
          results: [cand],
        }),
      ]),
    );
    await vi.waitFor(() => expect(dispatches).toHaveLength(3));
    expect(dispatches[2].payload.kind).toBe("seats_found");
  });

  it("persists settings, masks secrets, and exposes /api/settings/notifier endpoints", async () => {
    await mkdir(resolve(".bot-test-data"), { recursive: true });
    const dir = await mkdtemp(resolve(".bot-test-data", "notifier-api-"));
    tempDirs.push(dir);

    const file = resolve(dir, "notifier.json");
    const runCommand = vi.fn(async () => {});
    const fetchImpl = vi.fn(async () => ({ ok: true, status: 200 }));
    const notifier = new BotNotifier(file, {
      platform: "win32",
      disabledByEnv: false,
      runCommand,
      fetchImpl,
    });
    await notifier.init();

    const browserConnection = new BrowserConnection(dir);
    const credentials = new CredentialStore(resolve(dir, "credentials.json"), undefined);
    const runner = new BotRunner(
      new TaskStore(resolve(dir, "tasks.json")),
      { search: async () => [] },
      {
        status: () => ({ connected: false, pages: 0, headless: true }),
        openSession: async () => {},
        reserve: async () => ({
          status: "awaiting_user",
          message: "manual",
          url: "https://kichole.com",
          selectedSeats: [],
        }),
        cancel: async () => {},
        focus: async () => {},
        close: async () => {},
      },
    );
    await runner.init();
    const { server, closeEvents } = createBotServer(runner, {
      browserConnection,
      credentials,
      notifier,
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", () => done()));
    const addr = server.address();
    const baseUrl = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;

    try {
      // Save webhook + disable sound via HTTP API
      const saveRes = await fetch(`${baseUrl}/api/settings/notifier`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Ticket-Bot": "dashboard",
        },
        body: JSON.stringify({
          desktop: true,
          sound: false,
          webhookUrl: "https://ntfy.sh/my-secret-topic",
        }),
      });
      expect(saveRes.status).toBe(200);
      const saved = await saveRes.json();
      expect(saved.desktop).toBe(true);
      expect(saved.sound).toBe(false);
      expect(saved.webhookConfigured).toBe(true);
      expect(saved.webhookHost).toBe("ntfy.sh");
      // Raw secret topic URL must not be echoed in status
      expect(JSON.stringify(saved)).not.toContain("my-secret-topic");

      // Send test alert via HTTP API
      const testRes = await fetch(`${baseUrl}/api/settings/notifier/test`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Ticket-Bot": "dashboard",
        },
        body: "{}",
      });
      expect(testRes.status).toBe(200);
      const testBody = await testRes.json();
      expect(testBody.sent).toBe(true);
      expect(testBody.channels).toEqual(
        expect.arrayContaining(["desktop", "webhook"]),
      );
      expect(testBody.channels).not.toContain("sound");

      // Reload from disk and verify persistence
      const reloaded = new BotNotifier(file, {
        platform: "win32",
        disabledByEnv: false,
        runCommand,
        fetchImpl,
      });
      await reloaded.init();
      expect(reloaded.status().webhookConfigured).toBe(true);
      expect(reloaded.status().webhookHost).toBe("ntfy.sh");
      expect(reloaded.status().sound).toBe(false);
    } finally {
      closeEvents();
      await new Promise<void>((done) => server.close(() => done()));
      await runner.shutdown();
    }
  });
});
