import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { resolve, sep } from "node:path";
import { TerminalMonitor, watchBotTerminal } from "./terminal-monitor";
import { validateTask, type BotTask, type Snapshot } from "./contracts";
import { BotRunner } from "./runner";
import { TaskStore } from "./store";
import { createBotServer } from "./server";
import {
  DEFAULT_WEIGHTS,
  createSeatBlock,
  scoreResult,
} from "../../packages/core/src";

function makeSnapshot(tasks: BotTask[] = [], connected = false): Snapshot {
  return {
    tasks,
    browser: { connected, pages: connected ? 1 : 0, headless: false, mode: "regular" },
    startedAt: "2099-12-01T10:00:00.000Z",
    version: "0.2.0",
    seq: 1,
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
    status: "queued",
    createdAt: "2099-12-01T10:00:00.000Z",
    updatedAt: "2099-12-01T10:00:00.000Z",
    checks: 0,
    pageRefreshCount: 0,
    pageRefreshState: "idle",
    results: [],
    logs: [],
    ...overrides,
  };
}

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
    cinema: { id: "star-cineplex", name: "Star Cineplex Bashundhara", location: "Dhaka" },
    hall: { id: "h1", name: "Hall 1", screenType: "standard" as const, capacity: 40 },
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

const tempDirs: string[] = [];

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    if (dir.startsWith(resolve(".bot-test-data") + sep)) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe("TerminalMonitor and 2s default interval", () => {
  it("defaults intervalSeconds to 2 when omitted and still permits 1s", () => {
    const defaulted = validateTask({
      movieName: "Dune",
      targetDate: "2099-12-01",
      requiredSeats: 2,
      mode: "monitor",
    });
    expect(defaulted.intervalSeconds).toBe(2);

    const fast = validateTask({
      movieName: "Dune",
      targetDate: "2099-12-01",
      requiredSeats: 2,
      mode: "monitor",
      intervalSeconds: 1,
    });
    expect(fast.intervalSeconds).toBe(1);
  });

  it("prints armed mission, every 2s check once, drop detection, selection, and payment handoff", () => {
    const lines: string[] = [];
    const monitor = new TerminalMonitor({
      write: (line) => lines.push(line),
      color: false,
      bell: false,
      now: () => new Date("2099-12-01T10:00:00.000Z"),
    });

    monitor.handleSnapshot(makeSnapshot([]));
    expect(lines.some((l) => l.includes("[READY]"))).toBe(true);

    // Armed from dashboard
    const armed = makeTask();
    monitor.handleSnapshot(makeSnapshot([armed]));
    expect(lines.some((l) => l.includes("[ARMED]") && l.includes("Dune: Part Two"))).toBe(true);
    expect(
      lines.some(
        (l) =>
          l.includes("Rows: D, E") &&
          l.includes("Seats: E5, E6 (exact only)") &&
          l.includes("Every 2s"),
      ),
    ).toBe(true);

    // Check #1 starts (scanning) -> does not print completion yet
    const countBeforeScan = lines.length;
    monitor.handleSnapshot(
      makeSnapshot([makeTask({ status: "scanning", checks: 1 })]),
    );
    expect(lines.length).toBe(countBeforeScan);

    // Check #1 finishes (not dropped yet) -> printed once even if emitted twice
    const check1Done = makeTask({
      status: "monitoring",
      checks: 1,
      lastCheckLatencyMs: 145,
      pageRefreshCount: 1,
      waitReason: {
        title: "Tickets not open yet",
        message: "Online tickets have not opened yet.",
      },
    });
    monitor.handleSnapshot(makeSnapshot([check1Done]));
    monitor.handleSnapshot(makeSnapshot([check1Done]));
    const check1Lines = lines.filter((l) => l.includes("[CHECK #1]"));
    expect(check1Lines).toHaveLength(1);
    expect(check1Lines[0]).toContain("NOT DROPPED");
    expect(check1Lines[0]).toContain("145ms");
    expect(check1Lines[0]).toContain("next in 2s");

    // Check #2 detects ticket drop -> prints DROPPED!
    const cand = makeCandidate();
    monitor.handleSnapshot(
      makeSnapshot([
        makeTask({
          status: "awaiting_user",
          checks: 2,
          lastCheckLatencyMs: 92,
          dropDetectedAt: "2099-12-01T10:00:04.000Z",
          results: [cand],
        }),
      ]),
    );
    expect(
      lines.some(
        (l) =>
          l.includes("[DROPPED!]") &&
          l.includes("TICKETS RELEASED on check #2") &&
          l.includes("E5, E6"),
      ),
    ).toBe(true);

    // Selecting seats in browser
    monitor.handleSnapshot(
      makeSnapshot([
        makeTask({
          status: "selecting",
          checks: 2,
          dropDetectedAt: "2099-12-01T10:00:04.000Z",
          results: [cand],
        }),
      ]),
    );
    expect(lines.some((l) => l.includes("[SELECTING]") && l.includes("E5, E6"))).toBe(true);

    // Payment handoff ready
    monitor.handleSnapshot(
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
                url: "https://kichole.com/checkout/abc",
                selectedSeats: ["E5", "E6"],
              },
            },
          ],
        }),
      ]),
    );
    expect(
      lines.some(
        (l) =>
          l.includes("[RESERVED!]") &&
          l.includes("E5, E6") &&
          l.includes("complete payment"),
      ),
    ).toBe(true);
    expect(lines.some((l) => l.includes("https://kichole.com/checkout/abc"))).toBe(true);
  });

  it("streams live check updates over SSE via watchBotTerminal", async () => {
    await mkdir(resolve(".bot-test-data"), { recursive: true });
    const dir = await mkdtemp(resolve(".bot-test-data", "terminal-sse-"));
    tempDirs.push(dir);

    let checks = 0;
    const search = vi.fn(async () => {
      checks++;
      if (checks === 1) return [];
      return [makeCandidate()];
    });
    const browser = {
      status: () => ({ connected: true, pages: 1, headless: true }),
      openSession: vi.fn(async () => {}),
      reserve: vi.fn(async () => ({
        status: "awaiting_payment" as const,
        message: "Verified seats E5, E6",
        url: "https://kichole.com/checkout/live",
        selectedSeats: ["E5", "E6"],
      })),
      cancel: vi.fn(async () => {}),
      focus: vi.fn(async () => {}),
      close: vi.fn(async () => {}),
    };
    const runner = new BotRunner(
      new TaskStore(resolve(dir, "tasks.json")),
      {
        search,
        explainEmptyResult: async () => ({
          title: "Waiting for drop",
          message: "Tickets have not opened yet.",
        }),
      },
      browser,
    );
    await runner.init();
    const { server, closeEvents } = createBotServer(runner);
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", () => done()));
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;

    const lines: string[] = [];
    const abort = new AbortController();
    const watchPromise = watchBotTerminal(`http://127.0.0.1:${port}`, {
      write: (line) => lines.push(line),
      color: false,
      bell: false,
      signal: abort.signal,
    });

    try {
      await vi.waitFor(
        () => expect(lines.some((l) => l.includes("[READY]"))).toBe(true),
        { timeout: 3000 },
      );

      await runner.create({
        movieName: "Dune: Part Two",
        targetDate: "2099-12-01",
        requiredSeats: 2,
        mode: "monitor",
        source: "live",
        intervalSeconds: 1,
        allowedRows: ["E"],
        targetSeats: ["E5", "E6"],
        exactSeatsOnly: true,
        autoReserve: true,
        refreshBrowserPage: false,
      });

      await vi.waitFor(
        () => expect(lines.some((l) => l.includes("[RESERVED!]"))).toBe(true),
        { timeout: 5000 },
      );

      expect(lines.some((l) => l.includes("[ARMED]"))).toBe(true);
      expect(lines.some((l) => l.includes("[CHECK #1]") && l.includes("NOT DROPPED"))).toBe(true);
      expect(lines.some((l) => l.includes("[DROPPED!]"))).toBe(true);
      expect(lines.some((l) => l.includes("[RESERVED!]") && l.includes("E5, E6"))).toBe(true);
    } finally {
      abort.abort();
      await watchPromise.catch(() => {});
      closeEvents();
      await new Promise<void>((done) => server.close(() => done()));
      await runner.shutdown();
    }
  });

  it("prints Showtime, Hall, and deduplicated [IN QUEUE] status updates in TerminalMonitor", () => {
    const lines: string[] = [];
    const monitor = new TerminalMonitor({
      write: (line) => lines.push(line),
      color: false,
      bell: false,
      now: () => new Date("2099-12-18T10:00:00.000Z"),
    });

    monitor.handleSnapshot(makeSnapshot([]));

    const task = makeTask({
      input: {
        ...makeTask().input,
        movieName: "Avengers: Doomsday",
        preferredShowtime: "19:30",
        preferredHall: "Hall 5 (VIP)",
      },
    });
    monitor.handleSnapshot(makeSnapshot([task]));
    expect(
      lines.some(
        (l) => l.includes("Showtime: 19:30") && l.includes("Hall: Hall 5 (VIP)"),
      ),
    ).toBe(true);

    // Entering queue prints [IN QUEUE] once; identical snapshot does not duplicate
    const queued1 = {
      ...task,
      status: "monitoring" as const,
      checks: 1,
      pageRefreshState: "in_queue" as const,
      queueStatus: "Queue position: #42 · Up to about 3 minutes",
    };
    monitor.handleSnapshot(makeSnapshot([queued1]));
    monitor.handleSnapshot(makeSnapshot([queued1]));
    const queueLines1 = lines.filter((l) => l.includes("[IN QUEUE]"));
    expect(queueLines1).toHaveLength(1);
    expect(queueLines1[0]).toContain("#42");
    expect(queueLines1[0]).toContain("(no refresh)");

    // Updated position prints updated [IN QUEUE] line
    monitor.handleSnapshot(
      makeSnapshot([
        {
          ...queued1,
          checks: 2,
          queueStatus: "Queue position: #5 · Up to about 1 minute",
        },
      ]),
    );
    expect(lines.filter((l) => l.includes("[IN QUEUE]"))).toHaveLength(2);
    expect(lines.at(-1)).toContain("#5");
  });
});
