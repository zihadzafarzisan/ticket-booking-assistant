import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { dirname, resolve, sep } from "node:path";
import { once } from "node:events";
import {
  BotRunner,
  type BrowserPort,
  type DiscoveryPort,
} from "./runner";
import { TaskStore } from "./store";
import { createBotServer } from "./server";
import {
  validateTask,
  type Candidate,
  type Handoff,
  type PageRefreshResult,
  type TaskInput,
} from "./contracts";
import {
  createSeatBlock,
  scoreResult,
  DEFAULT_WEIGHTS,
} from "../../packages/core/src";
import { allowedBookingUrl } from "./browser";
import { LiveInventoryService } from "./live-inventory";
import { inventoryFixture } from "./testing/live-fixture";

const input = (extra: Partial<TaskInput> = {}): TaskInput => ({
  movieName: "Test movie",
  targetDate: "2099-12-01",
  requiredSeats: 2,
  mode: "instant",
  source: "live",
  intervalSeconds: 5,
  allowedRows: ["B", "C"],
  preferredTimes: [],
  locationIds: [],
  preferredCategory: "any",
  rowPreference: "center",
  strategy: "best",
  keepTogether: true,
  autoReserve: true,
  ...extra,
});
function candidate(): Candidate {
  const seats = [1, 2].map((number) => ({
    id: `B${number}`,
    row: "B",
    number,
    label: `B${number}`,
    status: "available" as const,
  }));
  const showtime = {
    id: "show-1",
    movie: { id: "movie-1", title: "Test movie" },
    cinema: { id: "star-cineplex", name: "Star Cineplex", location: "Dhaka" },
    hall: {
      id: "h1",
      name: "Hall 1",
      screenType: "standard" as const,
      capacity: 10,
    },
    date: "2099-12-01",
    time: "18:00",
    screenType: "standard" as const,
    price: 500,
    currency: "BDT",
    availableSeats: 2,
    totalSeats: 10,
    bookingUrl: "https://kichole.com/shows/show-1/seats",
  };
  return {
    ...scoreResult(showtime, createSeatBlock("B", seats), DEFAULT_WEIGHTS),
    key: "show-1:block",
    seatLabels: ["B1", "B2"],
    simulated: false,
  };
}
const roots: string[] = [];
const runners: BotRunner[] = [];
async function setup(
  search = vi.fn(async (_input: TaskInput, _signal: AbortSignal) => [
    candidate(),
  ]),
  explainEmptyResult?: (
    input: TaskInput,
  ) => Promise<{ title: string; message: string } | undefined>,
) {
  const root = resolve(".bot-test-data");
  await mkdir(root, { recursive: true });
  const directory = await mkdtemp(resolve(root, "unit-"));
  roots.push(directory);
  const store = new TaskStore(resolve(directory, "tasks.json"));
  const browser = {
    status: () => ({ connected: false, pages: 0, headless: true }),
    openSession: vi.fn(async () => {}),
    reserve: vi.fn(async () => ({
      status: "awaiting_payment" as const,
      message: "Verified fixture checkout",
      url: "https://kichole.com/checkout",
      selectedSeats: ["B1", "B2"],
    })),
    cancel: vi.fn(async () => {}),
    focus: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
  };
  const runner = new BotRunner(store, { search, explainEmptyResult }, browser);
  runners.push(runner);
  await runner.init();
  return { runner, store, browser, search };
}
afterEach(async () => {
  for (const runner of runners.splice(0)) await runner.shutdown();
  for (const directory of roots.splice(0)) {
    if (!directory.startsWith(resolve(".bot-test-data") + sep))
      throw new Error("Unexpected cleanup path.");
    await rm(directory, { recursive: true, force: true });
  }
});

describe("task validation and browser boundaries", () => {
  it("requires a real date and an exact bounded count", () => {
    expect(() => validateTask(input({ targetDate: "2099-02-31" }))).toThrow(
      "valid show date",
    );
    expect(() => validateTask(input({ requiredSeats: 1.5 }))).toThrow(
      "between 1 and 50",
    );
    expect(() => validateTask(input({ intervalSeconds: 0 }))).toThrow(
      "Polling interval",
    );
    expect(() => validateTask(input({ targetDate: "2020-01-01" }))).toThrow(
      "past",
    );
  });
  it("requires timezone-aware schedules and typed booleans", () => {
    expect(() =>
      validateTask(input({ scheduledAt: "2099-12-01T18:00" })),
    ).toThrow("timezone");
    expect(() => validateTask({ ...input(), autoReserve: "false" })).toThrow(
      "autoReserve",
    );
    expect(
      validateTask(input({ scheduledAt: "2099-12-01T18:00:00+06:00" }))
        .scheduledAt,
    ).toContain("+06:00");
  });
  it("only opens supported HTTPS cinema hosts", () => {
    expect(allowedBookingUrl("https://kichole.com/shows/123/seats")).toContain(
      "kichole.com",
    );
    for (const url of [
      "http://kichole.com/",
      "https://kichole.com.evil.example/",
      "https://user:pass@kichole.com/",
      "file:///C:/Users",
    ])
      expect(() => allowedBookingUrl(url)).toThrow();
  });
});
describe("durable bot execution", () => {
  it("persists a specific unavailable-show reason without opening the browser", async () => {
    const reason = {
      title: "Waiting for show announcements",
      message:
        "Cineplex has not published shows for this movie. There is no seat page to open yet.",
    };
    const { runner, store, browser } = await setup(
      vi.fn(async () => []),
      async () => reason,
    );
    const task = await runner.create(input({ mode: "instant" }));
    await runner.check(task.id);
    expect(runner.get(task.id)).toMatchObject({
      status: "awaiting_user",
      waitReason: reason,
    });
    expect(runner.get(task.id).logs[0].message).toBe(reason.message);
    expect(browser.reserve).not.toHaveBeenCalled();
    expect((await store.load())[0].waitReason).toEqual(reason);
    await runner.update(task.id, input({ mode: "monitor" }));
    await runner.check(task.id);
    expect(runner.get(task.id)).toMatchObject({
      status: "monitoring",
      waitReason: reason,
    });
    expect(browser.reserve).not.toHaveBeenCalled();
  });
  it("updates an idle mission in place and retries with the corrected search", async () => {
    const { runner, store, browser, search } = await setup();
    const task = await runner.create(
      input({ autoReserve: false, targetShowId: "old-show" }),
    );
    await runner.check(task.id);
    const updated = await runner.update(
      task.id,
      input({ movieName: "Corrected movie", autoReserve: false }),
    );
    expect(updated.id).toBe(task.id);
    expect(updated.results).toEqual([]);
    expect(updated.input.targetShowId).toBeUndefined();
    await runner.check(task.id);
    expect(search).toHaveBeenCalledTimes(2);
    expect(runner.snapshot().tasks).toHaveLength(1);
    expect((await store.load())[0].input.movieName).toBe("Corrected movie");
    expect(browser.reserve).not.toHaveBeenCalled();
  });
  it("hands verified live results to the browser and persists the outcome", async () => {
    const { runner, store, browser } = await setup();
    const task = await runner.create(input());
    await runner.check(task.id);
    expect(browser.reserve).toHaveBeenCalledOnce();
    expect(runner.get(task.id).status).toBe("awaiting_payment");
    expect((await store.load())[0].results[0].handoff?.selectedSeats).toEqual([
      "B1",
      "B2",
    ]);
  });
  it("never books a demo result", async () => {
    const { runner, browser } = await setup();
    const task = await runner.create(input({ source: "demo" }));
    await runner.check(task.id);
    expect(browser.reserve).not.toHaveBeenCalled();
    expect(runner.get(task.id).status).toBe("awaiting_user");
    await runner.reserve(task.id);
    expect(browser.reserve).not.toHaveBeenCalled();
    expect(runner.get(task.id).error).toContain("Demo");
  });
  it("a stop during a check prevents later browser actions", async () => {
    let finish!: (results: Candidate[]) => void;
    const search = vi.fn(
      () =>
        new Promise<Candidate[]>((resolve) => {
          finish = resolve;
        }),
    );
    const { runner, browser } = await setup(search);
    const task = await runner.create(input());
    const checking = runner.check(task.id);
    await vi.waitFor(() => expect(search).toHaveBeenCalledOnce());
    await runner.stop(task.id);
    finish([candidate()]);
    await checking;
    expect(runner.get(task.id).status).toBe("stopped");
    expect(browser.reserve).not.toHaveBeenCalled();
  });
  it("scheduled tasks do not check before their start time", async () => {
    const { runner, search } = await setup();
    const task = await runner.create(
      input({ mode: "monitor", scheduledAt: "2099-11-30T18:00:00Z" }),
    );
    await runner.check(task.id);
    expect(search).not.toHaveBeenCalled();
    expect(runner.get(task.id).status).toBe("scheduled");
  });
  it("network errors keep monitors alive with a visible error", async () => {
    const search = vi.fn(async () => {
      throw new Error("Cinema unavailable");
    });
    const { runner } = await setup(search);
    const task = await runner.create(input({ mode: "monitor" }));
    await runner.check(task.id);
    expect(runner.get(task.id).status).toBe("monitoring");
    expect(runner.get(task.id).error).toBe("Cinema unavailable");
    expect(runner.get(task.id).nextCheckAt).toBeTruthy();
  });
  it("restores monitor state from the saved store", async () => {
    const { runner, store, browser } = await setup(vi.fn(async () => []));
    const task = await runner.create(input({ mode: "monitor" }));
    await runner.check(task.id);
    await runner.shutdown();
    const restored = new BotRunner(
      store,
      { search: vi.fn(async () => []) },
      browser,
    );
    runners.push(restored);
    await restored.init();
    expect(restored.get(task.id).checks).toBe(1);
    expect(restored.get(task.id).status).toBe("monitoring");
    expect(restored.get(task.id).nextCheckAt).toBeTruthy();
  });
  it("serializes concurrent writes into readable state", async () => {
    const { store } = await setup();
    await Promise.all([store.save([]), store.save([]), store.save([])]);
    expect(await store.load()).toEqual([]);
  });
});
describe("local HTTP API", () => {
  it("serves and streams live inventory and accepts a protected refresh request", async () => {
    const { runner } = await setup();
    const fixture = inventoryFixture();
    const inventory = new LiveInventoryService(fixture.fetcher, {
      now: () => Date.parse("2026-11-16T06:00:00Z"),
    });
    await inventory.refresh();
    const { server, closeEvents } = createBotServer(runner, { inventory });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string")
      throw new Error("Missing address");
    const url = `http://127.0.0.1:${address.port}`;
    try {
      const response = await fetch(`${url}/api/live`);
      expect(response.status).toBe(200);
      expect((await response.json()).counts.openShows).toBe(1);
      const events = await fetch(`${url}/api/events`, {
        signal: AbortSignal.timeout(5000),
      });
      const reader = events.body!.getReader();
      let content = "";
      while (!content.includes("event: inventory")) {
        const next = await reader.read();
        if (next.done) break;
        content += new TextDecoder().decode(next.value);
      }
      expect(content).toContain("event: inventory");
      fixture.shows[1].availableSeats = 2;
      const refreshed = await fetch(`${url}/api/live/refresh`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-ticket-bot": "dashboard",
        },
        body: "{}",
      });
      expect(refreshed.status).toBe(202);
      await vi.waitFor(() =>
        expect(inventory.snapshot().counts.openShows).toBe(2),
      );
      content = "";
      while (!content.includes('"openShows":2')) {
        const next = await reader.read();
        if (next.done) break;
        content += new TextDecoder().decode(next.value);
      }
      expect(content).toContain('"openShows":2');
      await reader.cancel();
      expect(
        (
          await fetch(`${url}/api/live/refresh`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: "{}",
          })
        ).status,
      ).toBe(403);
    } finally {
      closeEvents();
      server.closeAllConnections();
      await new Promise<void>((done) => server.close(() => done()));
      await inventory.stop();
    }
  });
  it("creates tasks, streams snapshots, rejects foreign origins and serves the dashboard", async () => {
    const { runner, store } = await setup();
    await writeFile(
      resolve(dirname(store.filename), "index.html"),
      "<title>Cinebot fixture</title>",
    );
    const { server, closeEvents } = createBotServer(runner, {
      staticDirectory: dirname(store.filename),
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string")
      throw new Error("Missing address");
    const url = `http://127.0.0.1:${address.port}`;
    try {
      expect((await fetch(`${url}/api/health`)).status).toBe(200);
      const response = await fetch(`${url}/api/tasks`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-ticket-bot": "dashboard",
        },
        body: JSON.stringify(input({ autoReserve: false })),
      });
      expect(response.status).toBe(201);
      const state = await (await fetch(`${url}/api/state`)).json();
      expect(state.tasks).toHaveLength(1);
      const events = await fetch(`${url}/api/events`);
      const reader = events.body!.getReader();
      const first = await reader.read();
      expect(new TextDecoder().decode(first.value)).toContain(
        "event: snapshot",
      );
      await reader.cancel();
      expect(
        (
          await fetch(`${url}/api/tasks`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-ticket-bot": "dashboard",
              origin: "https://foreign.example",
            },
            body: "{}",
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await fetch(`${url}/api/tasks`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: "{}",
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await fetch(`${url}/api/tasks`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-ticket-bot": "dashboard",
            },
            body: "{}",
          })
        ).status,
      ).toBe(400);
      const home = await fetch(url);
      expect(home.status).toBe(200);
      expect(await home.text()).toContain("Cinebot");
    } finally {
      closeEvents();
      server.closeAllConnections();
      await new Promise<void>((done) => server.close(() => done()));
    }
  });
});

describe("1s drop sniper, exact seats, live page refresh and telemetry", () => {
  it("normalizes and validates targetSeats, exactSeatsOnly, refreshBrowserPage, preferredHall and preferredShowtime", () => {
    const validated = validateTask({
      ...input({ mode: "monitor", source: "live" }),
      requiredSeats: undefined,
      targetSeats: [" e-05 ", "E 06", "E_7", "e5"],
      exactSeatsOnly: true,
      preferredHall: "Hall 1",
      preferredShowtime: "19:30",
    });
    expect(validated.targetSeats).toEqual(["E5", "E6", "E7"]);
    expect(validated.requiredSeats).toBe(3);
    expect(validated.exactSeatsOnly).toBe(true);
    expect(validated.refreshBrowserPage).toBe(true);
    expect(validated.preferredHall).toBe("Hall 1");
    expect(validated.preferredShowtime).toBe("19:30");

    // Candidate pool (targetSeats.length > requiredSeats) is valid with exactSeatsOnly
    const pool = validateTask({
      ...input({ requiredSeats: 2 }),
      targetSeats: ["E5", "E_06", "e-07"],
      exactSeatsOnly: true,
    });
    expect(pool.targetSeats).toEqual(["E5", "E6", "E7"]);

    // B1 + W4: exactSeatsOnly requires at least one target seat
    expect(() =>
      validateTask({ ...input(), exactSeatsOnly: true }),
    ).toThrow("Exact seats only requires at least one target seat.");
    expect(() =>
      validateTask({ ...input(), targetSeats: [], exactSeatsOnly: true }),
    ).toThrow("Exact seats only requires at least one target seat.");

    expect(() =>
      validateTask({ ...input(), targetSeats: ["not-a-seat"] }),
    ).toThrow("Invalid seat label");
    expect(() =>
      validateTask({
        ...input({ requiredSeats: 3 }),
        targetSeats: ["E5", "E6"],
        exactSeatsOnly: true,
      }),
    ).toThrow("exact seats");
    expect(() =>
      validateTask({ ...input(), preferredShowtime: "25:99" }),
    ).toThrow("HH:MM");
    expect(() =>
      validateTask({ ...input(), refreshBrowserPage: "yes" }),
    ).toThrow("refreshBrowserPage");
  });

  it("refreshes the Cineplex page every tick when a show URL exists and triggers immediate reservation on DOM drop", async () => {
    const root = resolve(".bot-test-data");
    await mkdir(root, { recursive: true });
    const directory = await mkdtemp(resolve(root, "sniper-"));
    roots.push(directory);
    const store = new TaskStore(resolve(directory, "tasks.json"));
    let dropNow = false;
    const targetShow = candidate().showtime;
    const refreshPage = vi.fn(
      async (): Promise<PageRefreshResult> => ({
        refreshedAt: new Date().toISOString(),
        latencyMs: 35,
        url: targetShow.bookingUrl,
        pageReady: true,
        dropDetected: dropNow,
        availableSeatCount: dropNow ? 10 : 0,
        availableTargetSeats: dropNow ? ["E5", "E6"] : [],
      }),
    );
    const reserve = vi.fn(
      async (): Promise<Handoff> => ({
        status: "awaiting_payment",
        message: "Exact seats E5, E6 verified and checkout opened.",
        url: "https://kichole.com/checkout",
        selectedSeats: ["E5", "E6"],
      }),
    );
    const browser: BrowserPort = {
      status: () => ({ connected: true, pages: 1, headless: true }),
      openSession: vi.fn(async () => {}),
      refreshPage,
      reserve,
      cancel: vi.fn(async () => {}),
      focus: vi.fn(async () => {}),
      close: vi.fn(async () => {}),
    };
    const discovery: DiscoveryPort = {
      search: vi.fn(async () => []),
      resolveMonitorTarget: vi.fn(() => ({
        url: targetShow.bookingUrl,
        show: targetShow,
      })),
    };
    const runner = new BotRunner(store, discovery, browser);
    runners.push(runner);
    await runner.init();

    const task = await runner.create(
      input({
        mode: "monitor",
        intervalSeconds: 1,
        targetSeats: ["E5", "E6"],
        exactSeatsOnly: true,
        refreshBrowserPage: true,
      }),
    );
    // Tick 1: not open yet -> refreshes page, updates telemetry, stays monitoring
    await runner.check(task.id);
    const afterTick1 = runner.get(task.id);
    expect(afterTick1.status).toBe("monitoring");
    expect(afterTick1.pageRefreshCount).toBe(1);
    expect(afterTick1.pageRefreshState).toBe("refreshing");
    expect(afterTick1.lastPageRefreshAt).toBeTruthy();
    expect(afterTick1.lastCheckLatencyMs).toBeGreaterThanOrEqual(0);
    expect(afterTick1.consecutiveErrors).toBe(0);
    expect(reserve).not.toHaveBeenCalled();

    // Tick 2: DOM detects ticket drop before API catches up -> immediate reserve!
    dropNow = true;
    await runner.check(task.id);
    const afterDrop = runner.get(task.id);
    expect(refreshPage).toHaveBeenCalledTimes(2);
    expect(reserve).toHaveBeenCalledOnce();
    expect(afterDrop.status).toBe("awaiting_payment");
    expect(afterDrop.dropDetectedAt).toBeTruthy();
    expect(afterDrop.pageRefreshState).toBe("handoff");
    expect(afterDrop.results[0].handoff?.selectedSeats).toEqual(["E5", "E6"]);

    // Completing an awaiting_payment task must NOT close the user's checkout page
    await runner.complete(task.id);
    expect(browser.cancel).not.toHaveBeenCalled();
    expect(runner.get(task.id).status).toBe("completed");
  });

  it("downgrades awaiting_payment if acquired seats violate exactSeatsOnly or requiredSeats", async () => {
    const { runner, browser } = await setup();
    browser.reserve.mockResolvedValueOnce({
      status: "awaiting_payment",
      message: "Wrong seats returned",
      url: "https://kichole.com/checkout",
      selectedSeats: ["B1", "B2"],
    });
    const task = await runner.create(
      input({
        mode: "instant",
        targetSeats: ["E5", "E6"],
        exactSeatsOnly: true,
      }),
    );
    await runner.check(task.id);
    expect(runner.get(task.id).status).toBe("awaiting_user");
    expect(runner.get(task.id).results[0].handoff?.message).toContain(
      "did not strictly match target seats",
    );
  });

  it("recovers cleanly into monitoring on retryable handoff (seat stolen mid-click) and transient network errors", async () => {
    const root = resolve(".bot-test-data");
    await mkdir(root, { recursive: true });
    const directory = await mkdtemp(resolve(root, "retry-"));
    roots.push(directory);
    const store = new TaskStore(resolve(directory, "tasks.json"));
    let call = 0;
    const search = vi.fn(async () => {
      call++;
      if (call === 1) throw new Error("Transient 503");
      return [candidate()];
    });
    let reserveCalls = 0;
    const browser: BrowserPort = {
      status: () => ({ connected: true, pages: 1, headless: true }),
      openSession: vi.fn(async () => {}),
      reserve: vi.fn(async (): Promise<Handoff> => {
        reserveCalls++;
        if (reserveCalls === 1) {
          return {
            status: "awaiting_user",
            message: "E6 was taken mid-click; E5 rolled back cleanly.",
            url: "https://kichole.com/shows/show-1/seats",
            selectedSeats: [],
            retryable: true,
            reason: "seat_stolen_mid_click",
          };
        }
        return {
          status: "awaiting_payment",
          message: "Seats verified on retry.",
          url: "https://kichole.com/checkout",
          selectedSeats: ["E5", "E6"],
        };
      }),
      cancel: vi.fn(async () => {}),
      focus: vi.fn(async () => {}),
      close: vi.fn(async () => {}),
    };
    const runner = new BotRunner(store, { search }, browser);
    runners.push(runner);
    await runner.init();

    const task = await runner.create(
      input({
        mode: "monitor",
        intervalSeconds: 1,
        targetSeats: ["E5", "E6"],
        exactSeatsOnly: true,
      }),
    );
    // Tick 1: transient error increments consecutiveErrors without stopping monitor
    await runner.check(task.id);
    expect(runner.get(task.id).status).toBe("monitoring");
    expect(runner.get(task.id).consecutiveErrors).toBe(1);

    // Tick 2: recovers from error, seat stolen mid-click -> retryable re-enters monitoring
    await runner.check(task.id);
    expect(runner.get(task.id).status).toBe("monitoring");
    expect(runner.get(task.id).consecutiveErrors).toBe(0);
    expect(runner.get(task.id).waitReason?.title).toBe(
      "Retrying seat selection",
    );

    // Tick 3: retry succeeds -> awaiting_payment
    await runner.check(task.id);
    expect(runner.get(task.id).status).toBe("awaiting_payment");
    expect(runner.get(task.id).results[0].handoff?.selectedSeats).toEqual([
      "E5",
      "E6",
    ]);
  });

  it("emits snapshot immediately on browser disconnect and cancels active page refresh on stop", async () => {
    const root = resolve(".bot-test-data");
    await mkdir(root, { recursive: true });
    const directory = await mkdtemp(resolve(root, "disconnect-"));
    roots.push(directory);
    const store = new TaskStore(resolve(directory, "tasks.json"));
    let connected = true;
    const disconnectListeners = new Set<() => void>();
    const browser: BrowserPort = {
      status: () => ({ connected, pages: connected ? 1 : 0, headless: true }),
      onDisconnect: (fn) => {
        disconnectListeners.add(fn);
        return () => disconnectListeners.delete(fn);
      },
      openSession: vi.fn(async () => {
        connected = true;
      }),
      refreshPage: vi.fn(async () => ({
        refreshedAt: new Date().toISOString(),
        latencyMs: 12,
        url: "https://kichole.com/shows/show-1/seats",
        pageReady: true,
        dropDetected: false,
        availableSeatCount: 0,
        availableTargetSeats: [],
      })),
      reserve: vi.fn(async () => ({
        status: "awaiting_payment" as const,
        message: "ok",
        url: "https://kichole.com/checkout",
        selectedSeats: ["B1", "B2"],
      })),
      cancel: vi.fn(async () => {}),
      focus: vi.fn(async () => {}),
      close: vi.fn(async () => {}),
    };
    const runner = new BotRunner(
      store,
      {
        search: vi.fn(async () => []),
        resolveMonitorTarget: () => ({
          url: "https://kichole.com/shows/show-1/seats",
        }),
      },
      browser,
    );
    runners.push(runner);
    await runner.init();

    const snapshots: boolean[] = [];
    runner.subscribe(() => snapshots.push(runner.snapshot().browser.connected));
    expect(runner.snapshot().browser.connected).toBe(true);

    // Simulate external Chrome close
    connected = false;
    for (const fn of disconnectListeners) fn();
    expect(snapshots.at(-1)).toBe(false);
    expect(runner.snapshot().browser.connected).toBe(false);

    // Active monitor with pageRefreshCount > 0 cancels watch page on stop
    const task = await runner.create(
      input({ mode: "monitor", intervalSeconds: 1, refreshBrowserPage: true }),
    );
    await runner.check(task.id);
    expect(runner.get(task.id).pageRefreshCount).toBe(1);
    await runner.stop(task.id);
    expect(browser.cancel).toHaveBeenCalledWith(task.id);
    expect(runner.get(task.id).pageRefreshState).toBe("idle");
  });

  it("gates open-show targetSeats monitoring behind refreshPage without tight 50ms loops, premature dropDetectedAt, or disk write storms", async () => {
    const root = resolve(".bot-test-data");
    await mkdir(root, { recursive: true });
    const directory = await mkdtemp(resolve(root, "b2-open-exact-"));
    roots.push(directory);
    const store = new TaskStore(resolve(directory, "tasks.json"));
    const saveSpy = vi.spyOn(store, "save");
    let exactAvailable = false;
    const targetShow = candidate().showtime;
    const refreshPage = vi.fn(
      async (): Promise<PageRefreshResult> => ({
        refreshedAt: new Date().toISOString(),
        latencyMs: 950,
        url: targetShow.bookingUrl,
        pageReady: true,
        dropDetected: exactAvailable,
        availableSeatCount: 6,
        availableTargetSeats: exactAvailable ? ["E5", "E6"] : [],
      }),
    );
    const reserve = vi.fn(
      async (): Promise<Handoff> => ({
        status: "awaiting_payment",
        message: "Exact seats E5, E6 held.",
        url: "https://kichole.com/checkout",
        selectedSeats: ["E5", "E6"],
      }),
    );
    const browser: BrowserPort = {
      status: () => ({ connected: true, pages: 1, headless: true }),
      openSession: vi.fn(async () => {}),
      refreshPage,
      reserve,
      cancel: vi.fn(async () => {}),
      focus: vi.fn(async () => {}),
      close: vi.fn(async () => {}),
    };
    const runner = new BotRunner(
      store,
      { search: vi.fn(async () => [candidate()]) },
      browser,
    );
    runners.push(runner);
    await runner.init();

    const task = await runner.create(
      input({
        mode: "monitor",
        intervalSeconds: 2,
        targetSeats: ["E5", "E6"],
        exactSeatsOnly: true,
        refreshBrowserPage: true,
      }),
    );

    // Tick 1: open show in API, but E5/E6 occupied on live DOM -> gated by refreshPage
    const beforeTick1 = Date.now();
    await runner.check(task.id);
    const afterTick1 = runner.get(task.id);
    expect(refreshPage).toHaveBeenCalledTimes(1);
    expect(reserve).not.toHaveBeenCalled();
    expect(afterTick1.status).toBe("monitoring");
    expect(afterTick1.pageRefreshState).toBe("refreshing");
    expect(afterTick1.dropDetectedAt).toBeUndefined();
    const delay1 = Date.parse(afterTick1.nextCheckAt!) - beforeTick1;
    expect(delay1).toBeGreaterThanOrEqual(1900);

    // Tick 2: steady-state occupied tick must not call reserve or spam store.save()
    saveSpy.mockClear();
    const beforeTick2 = Date.now();
    await runner.check(task.id);
    const afterTick2 = runner.get(task.id);
    expect(refreshPage).toHaveBeenCalledTimes(2);
    expect(reserve).not.toHaveBeenCalled();
    expect(saveSpy).not.toHaveBeenCalled();
    expect(afterTick2.dropDetectedAt).toBeUndefined();
    const delay2 = Date.parse(afterTick2.nextCheckAt!) - beforeTick2;
    expect(delay2).toBeGreaterThanOrEqual(1900);

    // Tick 3: E5/E6 open up on live DOM -> dropDetectedAt stamped & reserve() triggered
    exactAvailable = true;
    await runner.check(task.id);
    const afterTick3 = runner.get(task.id);
    expect(refreshPage).toHaveBeenCalledTimes(3);
    expect(reserve).toHaveBeenCalledOnce();
    expect(afterTick3.dropDetectedAt).toBeTruthy();
    expect(afterTick3.status).toBe("awaiting_payment");
  });

  it("enforces full interval delay and DOM gating after a retryable seat_map_not_ready reserve miss", async () => {
    const root = resolve(".bot-test-data");
    await mkdir(root, { recursive: true });
    const directory = await mkdtemp(resolve(root, "b2-retry-gate-"));
    roots.push(directory);
    const store = new TaskStore(resolve(directory, "tasks.json"));
    let mapReady = false;
    const refreshPage = vi.fn(
      async (): Promise<PageRefreshResult> => ({
        refreshedAt: new Date().toISOString(),
        latencyMs: 25,
        url: candidate().showtime.bookingUrl,
        pageReady: mapReady,
        dropDetected: mapReady,
        availableSeatCount: mapReady ? 4 : 0,
        availableTargetSeats: [],
      }),
    );
    const reserve = vi
      .fn<BrowserPort["reserve"]>()
      .mockResolvedValueOnce({
        status: "awaiting_user",
        message: "Seat map not ready yet.",
        url: candidate().showtime.bookingUrl,
        selectedSeats: [],
        retryable: true,
        reason: "seat_map_not_ready",
      })
      .mockResolvedValueOnce({
        status: "awaiting_payment",
        message: "Seats held.",
        url: "https://kichole.com/checkout",
        selectedSeats: ["B1", "B2"],
      });
    const browser: BrowserPort = {
      status: () => ({ connected: true, pages: 1, headless: true }),
      openSession: vi.fn(async () => {}),
      refreshPage,
      reserve,
      cancel: vi.fn(async () => {}),
      focus: vi.fn(async () => {}),
      close: vi.fn(async () => {}),
    };
    const runner = new BotRunner(
      store,
      { search: vi.fn(async () => [candidate()]) },
      browser,
    );
    runners.push(runner);
    await runner.init();

    const task = await runner.create(
      input({
        mode: "monitor",
        intervalSeconds: 2,
        refreshBrowserPage: true,
      }),
    );

    // Tick 1: no targetSeats -> calls reserve directly -> retryable seat_map_not_ready
    const beforeTick1 = Date.now();
    await runner.check(task.id);
    expect(reserve).toHaveBeenCalledTimes(1);
    expect(runner.get(task.id).status).toBe("monitoring");
    expect(runner.get(task.id).dropDetectedAt).toBeUndefined();
    expect(
      Date.parse(runner.get(task.id).nextCheckAt!) - beforeTick1,
    ).toBeGreaterThanOrEqual(1900);

    // Tick 2: now DOM-gated until refreshPage reports dropDetected: true
    await runner.check(task.id);
    expect(refreshPage).toHaveBeenCalledTimes(1);
    expect(reserve).toHaveBeenCalledTimes(1);
    expect(runner.get(task.id).dropDetectedAt).toBeUndefined();

    // Tick 3: live page becomes ready -> reserve called and completes handoff
    mapReady = true;
    await runner.check(task.id);
    expect(refreshPage).toHaveBeenCalledTimes(2);
    expect(reserve).toHaveBeenCalledTimes(2);
    expect(runner.get(task.id).status).toBe("awaiting_payment");
  });

  it("cancels the browser tab when stopped during initial warming (pageRefreshCount === 0)", async () => {
    const root = resolve(".bot-test-data");
    await mkdir(root, { recursive: true });
    const directory = await mkdtemp(resolve(root, "b3-warming-"));
    roots.push(directory);
    const store = new TaskStore(resolve(directory, "tasks.json"));
    let resolveWarm!: (result: PageRefreshResult) => void;
    const refreshPage = vi.fn(
      () =>
        new Promise<PageRefreshResult>((res) => {
          resolveWarm = res;
        }),
    );
    const browser: BrowserPort = {
      status: () => ({ connected: true, pages: 1, headless: true }),
      openSession: vi.fn(async () => {}),
      refreshPage,
      reserve: vi.fn(async () => ({
        status: "awaiting_payment" as const,
        message: "ok",
        url: "https://kichole.com/checkout",
        selectedSeats: ["B1", "B2"],
      })),
      cancel: vi.fn(async () => {}),
      focus: vi.fn(async () => {}),
      close: vi.fn(async () => {}),
    };
    const runner = new BotRunner(
      store,
      {
        search: vi.fn(async () => []),
        resolveMonitorTarget: () => ({
          url: "https://kichole.com/shows/show-1/seats",
        }),
      },
      browser,
    );
    runners.push(runner);
    await runner.init();

    const task = await runner.create(
      input({ mode: "monitor", intervalSeconds: 1, refreshBrowserPage: true }),
    );
    const checking = runner.check(task.id);
    await vi.waitFor(() =>
      expect(runner.get(task.id).pageRefreshState).toBe("warming"),
    );
    expect(runner.get(task.id).pageRefreshCount).toBe(0);

    await runner.stop(task.id);
    expect(browser.cancel).toHaveBeenCalledWith(task.id);
    expect(runner.get(task.id).status).toBe("stopped");
    expect(runner.get(task.id).pageRefreshState).toBe("idle");

    resolveWarm({
      refreshedAt: new Date().toISOString(),
      latencyMs: 50,
      url: "https://kichole.com/shows/show-1/seats",
      pageReady: true,
      dropDetected: false,
      availableSeatCount: 0,
      availableTargetSeats: [],
    });
    await checking;
  });

  it("never synthesizes fake SEAT1/SEAT2 labels on DOM drop when targetSeats is empty", async () => {
    const root = resolve(".bot-test-data");
    await mkdir(root, { recursive: true });
    const directory = await mkdtemp(resolve(root, "w5-no-fake-seats-"));
    roots.push(directory);
    const store = new TaskStore(resolve(directory, "tasks.json"));
    const targetShow = candidate().showtime;
    const browser: BrowserPort = {
      status: () => ({ connected: true, pages: 1, headless: true }),
      openSession: vi.fn(async () => {}),
      refreshPage: vi.fn(async () => ({
        refreshedAt: new Date().toISOString(),
        latencyMs: 20,
        url: targetShow.bookingUrl,
        pageReady: true,
        dropDetected: true,
        availableSeatCount: 12,
        availableTargetSeats: [],
      })),
      reserve: vi.fn(async () => ({
        status: "awaiting_payment" as const,
        message: "ok",
        url: "https://kichole.com/checkout",
        selectedSeats: ["B1", "B2"],
      })),
      cancel: vi.fn(async () => {}),
      focus: vi.fn(async () => {}),
      close: vi.fn(async () => {}),
    };
    const runner = new BotRunner(
      store,
      {
        search: vi.fn(async () => []),
        resolveMonitorTarget: () => ({
          url: targetShow.bookingUrl,
          show: targetShow,
        }),
      },
      browser,
    );
    runners.push(runner);
    await runner.init();

    const task = await runner.create(
      input({
        mode: "monitor",
        intervalSeconds: 1,
        autoReserve: false,
        refreshBrowserPage: true,
      }),
    );
    await runner.check(task.id);
    const after = runner.get(task.id);
    expect(after.status).toBe("awaiting_user");
    expect(after.results).toHaveLength(1);
    expect(after.results[0].seatLabels).toEqual([]);
    expect(after.results[0].seatBlock.seats).toEqual([]);
    expect(JSON.stringify(after.results)).not.toContain("SEAT1");
  });

  it("prevents stop() from being overwritten back to selecting, isolates throwing listeners, deduplicates error logs, and rejects duplicate handoff seats", async () => {
    const root = resolve(".bot-test-data");
    await mkdir(root, { recursive: true });
    const directory = await mkdtemp(resolve(root, "race-stop-"));
    roots.push(directory);
    const store = new TaskStore(resolve(directory, "tasks.json"));

    let releaseMidPersist!: () => void;
    let holdNextSave = false;
    const origSave = store.save.bind(store);
    vi.spyOn(store, "save").mockImplementation((tasks) => {
      if (holdNextSave && tasks.some((t) => t.status === "awaiting_user")) {
        holdNextSave = false;
        return new Promise<void>((res) => {
          releaseMidPersist = () => {
            void origSave(tasks).then(res);
          };
        });
      }
      return origSave(tasks);
    });

    const reserve = vi.fn(async () => ({
      status: "awaiting_payment" as const,
      message: "Dup seats",
      url: "https://kichole.com/checkout",
      selectedSeats: ["E5", "E5"],
    }));
    const browser: BrowserPort = {
      status: () => ({ connected: true, pages: 1, headless: true }),
      openSession: vi.fn(async () => {}),
      reserve,
      cancel: vi.fn(async () => {}),
      focus: vi.fn(async () => {}),
      close: vi.fn(async () => {}),
    };
    let shouldFail = false;
    const runner = new BotRunner(
      store,
      {
        search: vi.fn(async () => {
          if (shouldFail) throw new Error("fetch failed");
          return [candidate()];
        }),
      },
      browser,
    );
    runners.push(runner);
    await runner.init();

    // A throwing subscriber must not break emit or crash runner.check()
    const goodListener = vi.fn();
    runner.subscribe(() => {
      throw new Error("broken SSE listener");
    });
    runner.subscribe(goodListener);

    const task = await runner.create(
      input({ mode: "instant", autoReserve: true }),
    );
    holdNextSave = true;
    const checking = runner.check(task.id);
    await vi.waitFor(() => expect(releaseMidPersist).toBeDefined());

    // Stop while check() is awaiting persist() right before reserveResults()
    const stopping = runner.stop(task.id);
    releaseMidPersist();
    await Promise.all([checking, stopping]);

    expect(runner.get(task.id).status).toBe("stopped");
    expect(reserve).not.toHaveBeenCalled();
    expect(goodListener).toHaveBeenCalled();

    // Duplicate handoff seats ["E5", "E5"] for requiredSeats: 2 must downgrade to awaiting_user
    const dupTask = await runner.create(
      input({ mode: "instant", autoReserve: true, requiredSeats: 2 }),
    );
    await runner.check(dupTask.id);
    expect(runner.get(dupTask.id).status).toBe("awaiting_user");
    expect(runner.get(dupTask.id).results[0]?.handoff?.message).toContain(
      "unique verified seat",
    );

    // Consecutive identical error logs deduplicate instead of flooding the log ring buffer
    shouldFail = true;
    const monitorTask = await runner.create(
      input({ mode: "monitor", intervalSeconds: 10 }),
    );
    await runner.check(monitorTask.id);
    await runner.check(monitorTask.id);
    await runner.check(monitorTask.id);
    const errLogs = runner
      .get(monitorTask.id)
      .logs.filter((l) => l.level === "error");
    expect(errLogs).toHaveLength(1);
    expect(errLogs[0].message).toContain("fetch failed (×3)");
  });

  it("fails over across distinct shows when Show #1 returns exact_seats_unavailable, but stops failover on login_required", async () => {
    const root = resolve(".bot-test-data");
    await mkdir(root, { recursive: true });
    const directory = await mkdtemp(resolve(root, "failover-"));
    roots.push(directory);
    const store = new TaskStore(resolve(directory, "tasks.json"));

    const base1 = candidate();
    const show1Cand: Candidate = {
      ...base1,
      key: "show-1:block",
      showtime: {
        ...base1.showtime,
        id: "show-1",
        time: "14:00",
        hall: { ...base1.showtime.hall, id: "h1", name: "Hall 1" },
        bookingUrl: "https://kichole.com/shows/show-1/seats",
      },
    };
    const show2Cand: Candidate = {
      ...base1,
      key: "show-2:block",
      showtime: {
        ...base1.showtime,
        id: "show-2",
        time: "16:30",
        hall: { ...base1.showtime.hall, id: "h2", name: "Hall 2" },
        bookingUrl: "https://kichole.com/shows/show-2/seats",
      },
    };

    let mode: "failover" | "login" = "failover";
    const reserve = vi.fn(async (_taskId: string, show: Candidate["showtime"]) => {
      if (show.id === "show-1") {
        if (mode === "login") {
          return {
            status: "awaiting_user" as const,
            message: "Cinema login required.",
            url: show.bookingUrl,
            selectedSeats: [],
            reason: "login_required" as const,
          };
        }
        return {
          status: "awaiting_user" as const,
          message: "No matching block on Hall 1.",
          url: show.bookingUrl,
          selectedSeats: [],
          retryable: true,
          reason: "exact_seats_unavailable" as const,
        };
      }
      return {
        status: "awaiting_payment" as const,
        message: "Seats locked on Hall 2.",
        url: "https://kichole.com/checkout?show=show-2",
        selectedSeats: ["B1", "B2"],
      };
    });

    const browser: BrowserPort = {
      status: () => ({ connected: true, pages: 1, headless: true }),
      openSession: vi.fn(async () => {}),
      reserve,
      cancel: vi.fn(async () => {}),
      focus: vi.fn(async () => {}),
      close: vi.fn(async () => {}),
    };
    const runner = new BotRunner(
      store,
      { search: vi.fn(async () => [show1Cand, show2Cand]) },
      browser,
    );
    runners.push(runner);
    await runner.init();

    // 1. Failover succeeds on Show #2 and promotes it to results[0]
    const task1 = await runner.create(
      input({ mode: "instant", autoReserve: true, requiredSeats: 2 }),
    );
    await runner.check(task1.id);
    const after1 = runner.get(task1.id);
    expect(reserve).toHaveBeenCalledTimes(2);
    expect(after1.status).toBe("awaiting_payment");
    expect(after1.results[0].showtime.id).toBe("show-2");
    expect(after1.results[0].handoff?.status).toBe("awaiting_payment");
    expect(after1.logs.some((l) => l.message.includes("Failing over to"))).toBe(
      true,
    );

    // 2. Blocking login_required on Show #1 must NOT fail over to Show #2
    reserve.mockClear();
    mode = "login";
    const task2 = await runner.create(
      input({ mode: "instant", autoReserve: true, requiredSeats: 2 }),
    );
    await runner.check(task2.id);
    const after2 = runner.get(task2.id);
    expect(reserve).toHaveBeenCalledTimes(1);
    expect(after2.status).toBe("awaiting_user");
    expect(after2.results[0].handoff?.reason).toBe("login_required");
  });

  it("handles in_queue state without incrementing errors, deduplicates [IN QUEUE] logs, and updates queueStatus during reserve()", async () => {
    const root = resolve(".bot-test-data");
    await mkdir(root, { recursive: true });
    const directory = await mkdtemp(resolve(root, "queue-runner-"));
    roots.push(directory);
    const store = new TaskStore(resolve(directory, "tasks.json"));

    let phase: "queue" | "admitted" = "queue";
    const refreshPage = vi.fn(async () => {
      if (phase === "queue") {
        return {
          refreshedAt: new Date().toISOString(),
          latencyMs: 12,
          url: "https://starcineplex.com/shows/show-q/seats",
          pageReady: false,
          dropDetected: false,
          inQueue: true,
          queueStatus: "Queue position: #12 · Up to about 2 minutes",
          reloaded: false,
          availableSeatCount: 0,
          availableTargetSeats: [],
        };
      }
      return {
        refreshedAt: new Date().toISOString(),
        latencyMs: 8,
        url: "https://starcineplex.com/shows/show-q/seats",
        pageReady: true,
        dropDetected: true,
        inQueue: false,
        reloaded: false,
        availableSeatCount: 2,
        availableTargetSeats: ["E5", "E6"],
      };
    });

    const reserve = vi.fn(
      async (
        _taskId: string,
        show: Candidate["showtime"],
        _input: unknown,
        _signal: AbortSignal,
        options?: { onQueueState?: (s: { inQueue: boolean; queueStatus?: string; url: string }) => void },
      ) => {
        options?.onQueueState?.({
          inQueue: true,
          queueStatus: "Queue position: #1",
          url: show.bookingUrl,
        });
        options?.onQueueState?.({
          inQueue: false,
          url: show.bookingUrl,
        });
        return {
          status: "awaiting_payment" as const,
          message: "Seats E5, E6 locked.",
          url: "https://starcineplex.com/checkout?seats=E5,E6",
          selectedSeats: ["E5", "E6"],
        };
      },
    );

    const browser: BrowserPort = {
      status: () => ({ connected: true, pages: 1, headless: true }),
      openSession: vi.fn(async () => {}),
      refreshPage,
      reserve,
      cancel: vi.fn(async () => {}),
      focus: vi.fn(async () => {}),
      close: vi.fn(async () => {}),
    };

    const search = vi.fn(async () => []);
    const runner = new BotRunner(
      store,
      {
        search,
        resolveMonitorTarget: () => ({
          url: "https://starcineplex.com/shows/show-q/seats",
        }),
      },
      browser,
    );
    runners.push(runner);
    await runner.init();

    const task = await runner.create(
      input({
        mode: "monitor",
        source: "live",
        autoReserve: true,
        refreshBrowserPage: true,
        targetSeats: ["E5", "E6"],
        exactSeatsOnly: true,
        intervalSeconds: 10,
      }),
    );

    // Tick 1 enters queue
    await runner.check(task.id);
    const queued1 = runner.get(task.id);
    expect(queued1.status).toBe("monitoring");
    expect(queued1.pageRefreshState).toBe("in_queue");
    expect(queued1.queueStatus).toBe("Queue position: #12 · Up to about 2 minutes");
    expect(queued1.consecutiveErrors).toBe(0);
    expect(queued1.pageRefreshCount).toBe(0);
    expect(search).toHaveBeenCalledTimes(1);

    // Tick 2 stays in queue (fast-path: 0 upstream API searches, deduplicated [IN QUEUE] log)
    await runner.check(task.id);
    const queued2 = runner.get(task.id);
    expect(queued2.pageRefreshState).toBe("in_queue");
    expect(queued2.consecutiveErrors).toBe(0);
    expect(search).toHaveBeenCalledTimes(1);
    expect(
      queued2.logs.filter((l) => l.message.includes("[IN QUEUE]")),
    ).toHaveLength(1);

    // Tick 3: admitted onto live seat map -> immediately locks E5, E6!
    phase = "admitted";
    await runner.check(task.id);
    const finalTask = runner.get(task.id);
    expect(finalTask.status).toBe("awaiting_payment");
    expect(finalTask.queueStatus).toBeUndefined();
    expect(reserve).toHaveBeenCalledOnce();
  });
});
