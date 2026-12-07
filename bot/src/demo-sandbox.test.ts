import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DemoSandboxService,
  renderDemoCheckoutHtml,
  renderDemoSeatMapHtml,
} from "./demo-sandbox";
import { DiscoveryService } from "./discovery";
import {
  BrowserDriver,
  allowedBookingUrl,
  allowedBookingUrlForSource,
  isSandboxCheckoutUrl,
} from "./browser";
import { BotRunner } from "./runner";
import { TaskStore } from "./store";
import { createBotServer } from "./server";
import { BotNotifier } from "./notifier";
import { TerminalMonitor } from "./terminal-monitor";
import { validateTask } from "./contracts";
import type { CredentialStore } from "./credentials";
import { LiveInventoryService, STAR_ORG_ID } from "./live-inventory";
import { LiveStarCineplexAdapter } from "./live-adapter";
import { createCineplexPageFixture } from "./testing/live-fixture";
import { chromium } from "playwright";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length) {
    const fn = cleanups.pop();
    if (fn) await fn().catch(() => {});
  }
});

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 15_000,
  stepMs = 100,
) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition.`);
}

describe("DemoSandboxService & HTML rendering", () => {
  it("initializes locked with rows A-H x 12 seats and transitions through release, select, checkout, reset", () => {
    const sandbox = new DemoSandboxService("http://127.0.0.1:4555");
    const events: boolean[] = [];
    const unsubscribe = sandbox.subscribe(() => {
      events.push(sandbox.snapshot().released);
    });

    const initial = sandbox.snapshot();
    expect(initial.showId).toBe("demo-drop-show-1");
    expect(initial.movieTitle).toBe("Demo Blockbuster (Test Drop)");
    expect(initial.rows).toEqual(["A", "B", "C", "D", "E", "F", "G", "H"]);
    expect(initial.seatsPerRow).toBe(12);
    expect(initial.seats).toHaveLength(96);
    expect(initial.released).toBe(false);
    expect(initial.seats.every((seat) => seat.status === "locked")).toBe(true);
    expect(initial.pageUrl).toBe(
      "http://127.0.0.1:4555/demo-cinema/shows/demo-drop-show-1/seats",
    );
    expect(initial.checkoutUrl).toBe(
      "http://127.0.0.1:4555/demo-cinema/checkout",
    );
    expect(sandbox.getShowtime()).toBeUndefined();
    expect(sandbox.resolveMonitorTarget().url).toBe(initial.pageUrl);

    const released = sandbox.release();
    expect(released.released).toBe(true);
    expect(released.releasedAt).toBeTruthy();
    expect(sandbox.getShowtime()?.bookingUrl).toBe(initial.pageUrl);
    expect(released.seats.find((s) => s.label === "E5")?.status).toBe(
      "available",
    );
    expect(released.seats.find((s) => s.label === "A1")?.status).toBe(
      "occupied",
    );

    const selected = sandbox.recordSeatSelection(["e5", "E6", "A1", "Z99"]);
    expect(selected.selectedSeats).toEqual(["E5", "E6"]);
    expect(selected.seats.find((s) => s.label === "E5")?.status).toBe(
      "selected",
    );

    const checkedOut = sandbox.recordCheckout(["E5", "E6"]);
    expect(checkedOut.checkoutReached).toBe(true);
    expect(checkedOut.checkoutAt).toBeTruthy();
    expect(checkedOut.bookedSeats).toEqual(["E5", "E6"]);
    expect(checkedOut.seats.find((s) => s.label === "E5")?.status).toBe(
      "booked",
    );

    // Late select callbacks must not clobber booked seats after checkout
    const afterLateSelect = sandbox.recordSeatSelection(["E5"]);
    expect(afterLateSelect.bookedSeats).toEqual(["E5", "E6"]);
    expect(afterLateSelect.selectedSeats).toEqual(["E5", "E6"]);

    const reset = sandbox.reset({
      movieTitle: "Custom Drop Film",
      occupiedSeats: ["B1", "B2"],
    });
    expect(reset.released).toBe(false);
    expect(reset.movieTitle).toBe("Custom Drop Film");
    expect(reset.occupiedSeats).toEqual(["B1", "B2"]);
    expect(reset.selectedSeats).toEqual([]);
    expect(reset.bookedSeats).toEqual([]);
    expect(reset.checkoutReached).toBe(false);
    expect(reset.activeTaskId).toBeUndefined();
    expect(events.length).toBeGreaterThanOrEqual(4);
    unsubscribe();
  });

  it("renders locked HTML before release, clickable seat map after release, and checkout HTML safely", () => {
    const sandbox = new DemoSandboxService("http://127.0.0.1:4317");
    sandbox.reset({ movieTitle: "<script>alert(1)</script> Action" });

    const lockedHtml = renderDemoSeatMapHtml(sandbox.snapshot());
    expect(lockedHtml).toContain("Tickets Not Released Yet");
    expect(lockedHtml).not.toContain("<script>alert(1)</script>");
    expect(lockedHtml).not.toContain("data-seat-label");
    expect(lockedHtml).not.toContain('role="gridcell"');

    sandbox.release();
    const openHtml = renderDemoSeatMapHtml(sandbox.snapshot());
    expect(openHtml).toContain("Proceed to checkout");
    expect(openHtml).toContain("data-seat-label");
    expect(openHtml).toContain("/demo-cinema/api/select");
    expect(openHtml).toContain("/demo-cinema/checkout?seats=");

    sandbox.recordCheckout(["E5", "E6"]);
    const checkoutHtml = renderDemoCheckoutHtml(sandbox.snapshot());
    expect(checkoutHtml).toContain("Demo Payment Ready");
    expect(checkoutHtml).toContain('data-testid="checkout-seats">E5, E6<');
    expect(checkoutHtml).toContain("BDT 1100");
  });
});

describe("Demo sandbox URL restriction & discovery", () => {
  it("keeps allowedBookingUrl strictly Star Cineplex HTTPS and restricts sandbox URLs to local /demo-cinema/", () => {
    const sandboxSeatUrl =
      "http://127.0.0.1:4317/demo-cinema/shows/demo-drop-show-1/seats";
    const sandboxCheckoutUrl =
      "http://127.0.0.1:4317/demo-cinema/checkout?seats=E5,E6";

    expect(() => allowedBookingUrl(sandboxSeatUrl)).toThrow(
      "Unsupported cinema booking URL.",
    );
    expect(() => allowedBookingUrlForSource(sandboxSeatUrl, "live")).toThrow(
      "Unsupported cinema booking URL.",
    );
    expect(
      allowedBookingUrlForSource(
        "https://kichole.com/shows/abc/seats?tenant=star-cineplex",
        "live",
      ),
    ).toContain("kichole.com");

    expect(allowedBookingUrlForSource(sandboxSeatUrl, "sandbox")).toBe(
      sandboxSeatUrl,
    );
    expect(allowedBookingUrlForSource(sandboxCheckoutUrl, "sandbox")).toBe(
      sandboxCheckoutUrl,
    );
    expect(() =>
      allowedBookingUrlForSource("http://127.0.0.1:4317/api/tasks", "sandbox"),
    ).toThrow("Unsupported demo sandbox booking URL.");
    expect(() =>
      allowedBookingUrlForSource(
        "http://evil.example.com/demo-cinema/shows/1/seats",
        "sandbox",
      ),
    ).toThrow("Unsupported demo sandbox booking URL.");
    expect(() =>
      allowedBookingUrlForSource(
        "https://kichole.com/shows/abc/seats",
        "sandbox",
      ),
    ).toThrow("Unsupported demo sandbox booking URL.");

    expect(isSandboxCheckoutUrl(sandboxCheckoutUrl)).toBe(true);
    expect(isSandboxCheckoutUrl(sandboxSeatUrl)).toBe(false);
    expect(isSandboxCheckoutUrl("https://kichole.com/checkout")).toBe(false);
  });

  it("discovers empty before release with clear wait reason, then returns real sandbox candidate after release", async () => {
    const sandbox = new DemoSandboxService("http://127.0.0.1:4999");
    const discovery = new DiscoveryService(
      undefined,
      undefined,
      sandbox,
      () => sandbox.getBaseUrl(),
    );
    const input = validateTask({
      movieName: sandbox.snapshot().movieTitle,
      targetDate: sandbox.snapshot().date,
      requiredSeats: 2,
      mode: "monitor",
      source: "sandbox",
      intervalSeconds: 2,
      allowedRows: ["E"],
      targetSeats: ["E5", "E6"],
      exactSeatsOnly: true,
      targetShowId: sandbox.showId,
      targetMovieId: sandbox.movieId,
    });

    expect(input.source).toBe("sandbox");
    expect(input.refreshBrowserPage).toBe(true);

    const beforeResults = await discovery.search(
      input,
      new AbortController().signal,
    );
    expect(beforeResults).toEqual([]);
    expect(await discovery.explainEmptyResult(input)).toEqual({
      title: "Waiting for demo ticket release",
      message:
        "Click Release Movie Tickets in the Demo Test Window to trigger the drop.",
    });
    expect(discovery.resolveMonitorTarget(input)?.url).toBe(
      "http://127.0.0.1:4999/demo-cinema/shows/demo-drop-show-1/seats",
    );

    sandbox.release();
    const afterResults = await discovery.search(
      input,
      new AbortController().signal,
    );
    expect(afterResults).toHaveLength(1);
    expect(afterResults[0].simulated).toBe(false);
    expect(afterResults[0].seatLabels).toEqual(["E5", "E6"]);
    expect(afterResults[0].showtime.bookingUrl).toBe(
      "http://127.0.0.1:4999/demo-cinema/shows/demo-drop-show-1/seats",
    );
  });
});

describe("Demo sandbox API, SSE & full Playwright E2E runner flow", () => {
  it(
    "arms the real BotRunner + BrowserDriver, waits while unreleased, auto-captures E5 & E6 on release, notifies, and resets cleanly",
    async () => {
      const dir = await mkdtemp(join(tmpdir(), "cinebot-sandbox-test-"));
      cleanups.push(() => rm(dir, { recursive: true, force: true }));

      const sandbox = new DemoSandboxService();
      const discovery = new DiscoveryService(
        undefined,
        undefined,
        sandbox,
        () => sandbox.getBaseUrl(),
      );
      const browser = new BrowserDriver(join(dir, "browser-profile"), true);
      const runner = new BotRunner(
        new TaskStore(join(dir, "tasks.json")),
        discovery,
        browser,
      );
      await runner.init();

      const notifications: string[] = [];
      const notifier = new BotNotifier(undefined, {
        disabledByEnv: false,
        runCommand: vi.fn(async () => {}),
        onDispatch: (result) => {
          notifications.push(result.payload.kind);
        },
      });
      notifier.handleSnapshot(runner.snapshot());
      const unsubNotifier = runner.subscribe(() => {
        notifier.handleSnapshot(runner.snapshot());
      });

      const terminalLines: string[] = [];
      const monitor = new TerminalMonitor({
        write: (line) => terminalLines.push(line),
        color: false,
        bell: false,
      });
      monitor.handleSnapshot(runner.snapshot());
      const unsubMonitor = runner.subscribe(() => {
        monitor.handleSnapshot(runner.snapshot());
      });

      const { server, closeEvents } = createBotServer(runner, {
        demoSandbox: sandbox,
        notifier,
      });
      await new Promise<void>((resolve) => {
        server.listen(0, "127.0.0.1", () => resolve());
      });
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      const base = `http://127.0.0.1:${port}`;
      sandbox.setBaseUrl(base);

      cleanups.push(async () => {
        unsubNotifier();
        unsubMonitor();
        closeEvents();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await runner.shutdown();
      });

      // Security: dashboard header required on sandbox mutating APIs
      const unauthRes = await fetch(`${base}/api/demo-sandbox/release`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      expect(unauthRes.status).toBe(403);

      // Verify initial SSE stream sends demo-sandbox event
      const sseController = new AbortController();
      const sseRes = await fetch(`${base}/api/events`, {
        signal: sseController.signal,
      });
      expect(sseRes.status).toBe(200);
      const sseReader = sseRes.body!.getReader();
      const decoder = new TextDecoder();
      let sseBuffer = "";
      await waitFor(async () => {
        const chunk = await sseReader.read();
        if (!chunk.done && chunk.value) {
          sseBuffer += decoder.decode(chunk.value, { stream: true });
        }
        return sseBuffer.includes("event: demo-sandbox");
      }, 5000);
      sseController.abort();

      // Verify seat page is directly GET-able and locked before release
      const lockedPageRes = await fetch(
        `${base}/demo-cinema/shows/demo-drop-show-1/seats`,
      );
      expect(lockedPageRes.status).toBe(200);
      expect(await lockedPageRes.text()).toContain("Tickets Not Released Yet");

      // Start Bot via /api/demo-sandbox/start-bot
      const startRes = await fetch(`${base}/api/demo-sandbox/start-bot`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Ticket-Bot": "dashboard",
        },
        body: JSON.stringify({
          movieTitle: "Sandbox Test Drop",
          requiredSeats: 2,
          allowedRows: ["E"],
          targetSeats: ["E5", "E6"],
          exactSeatsOnly: true,
          intervalSeconds: 1,
        }),
      });
      expect(startRes.status).toBe(201);
      const started = (await startRes.json()) as {
        task: { id: string; input: { source: string } };
        sandbox: { activeTaskId?: string; movieTitle: string };
      };
      expect(started.task.input.source).toBe("sandbox");
      expect(started.sandbox.activeTaskId).toBe(started.task.id);
      expect(started.sandbox.movieTitle).toBe("Sandbox Test Drop");

      // Wait for at least 1 real check while tickets are NOT released yet
      await waitFor(() => {
        const task = runner.get(started.task.id);
        return task.checks >= 1 && task.status === "monitoring";
      }, 15_000);

      const waitingTask = runner.get(started.task.id);
      expect(waitingTask.status).toBe("monitoring");
      expect(waitingTask.waitReason?.title).toBe(
        "Waiting for demo ticket release",
      );
      expect(sandbox.snapshot().released).toBe(false);
      expect(sandbox.snapshot().bookedSeats).toEqual([]);

      // Click "Release Movie Tickets" via API
      const releaseRes = await fetch(`${base}/api/demo-sandbox/release`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Ticket-Bot": "dashboard",
        },
        body: "{}",
      });
      expect(releaseRes.status).toBe(200);

      // Watch REAL BotRunner + BrowserDriver automatically detect drop, click E5 & E6, and reach checkout!
      await waitFor(() => {
        const task = runner.get(started.task.id);
        return task.status === "awaiting_payment";
      }, 20_000);

      const capturedTask = runner.get(started.task.id);
      expect(capturedTask.status).toBe("awaiting_payment");
      const handoff = capturedTask.results.find((r) => r.handoff)?.handoff;
      expect(handoff?.status).toBe("awaiting_payment");
      expect(handoff?.selectedSeats).toEqual(["E5", "E6"]);
      expect(handoff?.url).toContain("/demo-cinema/checkout");

      const capturedSandbox = sandbox.snapshot();
      expect(capturedSandbox.released).toBe(true);
      expect(capturedSandbox.checkoutReached).toBe(true);
      expect(capturedSandbox.bookedSeats).toEqual(["E5", "E6"]);

      await waitFor(
        () =>
          notifications.includes("seats_found") &&
          notifications.includes("seats_reserved"),
        5_000,
      );
      expect(terminalLines.some((l) => l.includes("RESERVED!"))).toBe(true);

      // Reset cleanly stops task and resets sandbox state
      const resetRes = await fetch(`${base}/api/demo-sandbox/reset`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Ticket-Bot": "dashboard",
        },
        body: JSON.stringify({}),
      });
      expect(resetRes.status).toBe(200);
      const afterReset = (await resetRes.json()) as {
        released: boolean;
        checkoutReached: boolean;
        bookedSeats: string[];
        activeTaskId?: string;
      };
      expect(afterReset.released).toBe(false);
      expect(afterReset.checkoutReached).toBe(false);
      expect(afterReset.bookedSeats).toEqual([]);
      expect(afterReset.activeTaskId).toBeUndefined();
      expect(runner.get(started.task.id).status).toBe("stopped");
    },
    35_000,
  );

  it(
    "progressively falls back E -> F -> G on the live DOM when preferred row is full",
    async () => {
      const dir = await mkdtemp(join(tmpdir(), "cinebot-row-fallback-"));
      cleanups.push(() => rm(dir, { recursive: true, force: true }));

      const sandbox = new DemoSandboxService();
      const discovery = new DiscoveryService(
        undefined,
        undefined,
        sandbox,
        () => sandbox.getBaseUrl(),
      );
      const browser = new BrowserDriver(join(dir, "browser-profile"), true);
      const runner = new BotRunner(
        new TaskStore(join(dir, "tasks.json")),
        discovery,
        browser,
      );
      await runner.init();

      const { server, closeEvents } = createBotServer(runner, {
        demoSandbox: sandbox,
      });
      await new Promise<void>((resolve) => {
        server.listen(0, "127.0.0.1", () => resolve());
      });
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      const base = `http://127.0.0.1:${port}`;
      sandbox.setBaseUrl(base);

      cleanups.push(async () => {
        closeEvents();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await runner.shutdown();
      });

      const fullRowE = Array.from({ length: 12 }, (_, i) => `E${i + 1}`);
      const fullRowF = Array.from({ length: 12 }, (_, i) => `F${i + 1}`);

      // Case 1: Row E is completely occupied -> bot targeting Row E automatically takes 3 seats in Row F
      sandbox.reset({ occupiedSeats: fullRowE });
      const task1 = await runner.create({
        movieName: sandbox.snapshot().movieTitle,
        targetDate: sandbox.snapshot().date,
        requiredSeats: 3,
        mode: "monitor",
        source: "sandbox",
        intervalSeconds: 1,
        allowedRows: ["E"],
        autoReserve: true,
        openPaymentGateway: true,
        refreshBrowserPage: true,
        targetShowId: sandbox.showId,
        targetMovieId: sandbox.movieId,
      });
      sandbox.release();

      await waitFor(
        () => runner.get(task1.id).status === "awaiting_payment",
        20_000,
      );
      const seats1 =
        runner.get(task1.id).results.find((r) => r.handoff)?.handoff
          ?.selectedSeats || [];
      expect(seats1).toHaveLength(3);
      expect(seats1.every((label) => label.startsWith("F"))).toBe(true);
      await runner.stop(task1.id);

      // Case 2: Both Row E and Row F are completely occupied -> bot targeting Row E automatically takes 2 seats in Row G
      sandbox.reset({ occupiedSeats: [...fullRowE, ...fullRowF] });
      const task2 = await runner.create({
        movieName: sandbox.snapshot().movieTitle,
        targetDate: sandbox.snapshot().date,
        requiredSeats: 2,
        mode: "monitor",
        source: "sandbox",
        intervalSeconds: 1,
        allowedRows: ["E"],
        autoReserve: true,
        openPaymentGateway: true,
        refreshBrowserPage: true,
        targetShowId: sandbox.showId,
        targetMovieId: sandbox.movieId,
      });
      sandbox.release();

      await waitFor(
        () => runner.get(task2.id).status === "awaiting_payment",
        20_000,
      );
      const seats2 =
        runner.get(task2.id).results.find((r) => r.handoff)?.handoff
          ?.selectedSeats || [];
      expect(seats2).toHaveLength(2);
      expect(seats2.every((label) => label.startsWith("G"))).toBe(true);
    },
    35_000,
  );

  it(
    "auto-relogins repeatedly when Star Cineplex expires a session, while still blocking infinite loops on wrong password",
    async () => {
      const dir = await mkdtemp(join(tmpdir(), "cinebot-relogin-"));
      cleanups.push(() => rm(dir, { recursive: true, force: true }));

      const context = await chromium.launchPersistentContext(
        join(dir, "profile"),
        { headless: true },
      );
      cleanups.push(() => context.close());

      let loggedIn = false;
      let rejectPassword = false;
      let loginSubmits = 0;

      await context.route("https://starcineplex.com/**", async (route) => {
        const path = new URL(route.request().url()).pathname;
        if (path === "/api/login") {
          loginSubmits++;
          if (!rejectPassword) loggedIn = true;
          await route.fulfill({
            status: rejectPassword ? 401 : 200,
            contentType: "application/json",
            body: JSON.stringify({ ok: !rejectPassword }),
          });
          return;
        }
        if (!loggedIn || path === "/login") {
          await route.fulfill({
            status: 200,
            contentType: "text/html",
            body: `<!doctype html><html><body>
              <form action="/api/login" onsubmit="event.preventDefault();fetch('/api/login',{method:'POST',body:JSON.stringify({email:this.email.value,password:this.password.value})}).then(r=>{if(r.ok)location.href='/shows/s1/seats';else document.getElementById('err').textContent='Bad password';})">
                <input name="email" type="email" />
                <input name="password" type="password" />
                <button type="submit">Sign in</button>
                <p id="err"></p>
              </form>
            </body></html>`,
          });
          return;
        }
        await route.fulfill({
          status: 200,
          contentType: "text/html",
          body: `<!doctype html><html><body><h1>Upcoming Show</h1><p>Tickets not open yet</p></body></html>`,
        });
      });

      const driver = new BrowserDriver(join(dir, "unused"), true, {
        credentials: {
          get: () => ({ email: "user@gmail.com", password: "secret-password" }),
        } as CredentialStore,
      });
      Object.assign(driver, { context });

      const taskInput = validateTask({
        movieName: "Relogin Movie",
        targetDate: "2099-12-01",
        requiredSeats: 2,
        mode: "monitor",
        source: "live",
        intervalSeconds: 2,
        allowedRows: ["E"],
      });
      const showUrl = "https://starcineplex.com/shows/s1/seats";
      const signal = new AbortController().signal;

      // Refresh 1: session expired -> auto-login succeeds (submit #1)
      const r1 = await driver.refreshPage("task-relogin", showUrl, taskInput, signal);
      expect(r1.warning).toBeUndefined();
      expect(loginSubmits).toBe(1);
      expect(loggedIn).toBe(true);

      // Refresh 2: confirmed logged in on seat page -> resets submitted state
      const r2 = await driver.refreshPage("task-relogin", showUrl, taskInput, signal);
      expect(r2.warning).toBeUndefined();
      expect(loginSubmits).toBe(1);

      // Simulate Star Cineplex logging out 10 minutes later
      loggedIn = false;

      // Refresh 3: auto-relogins cleanly a SECOND time (submit #2)
      const r3 = await driver.refreshPage("task-relogin", showUrl, taskInput, signal);
      expect(r3.warning).toBeUndefined();
      expect(loginSubmits).toBe(2);
      expect(loggedIn).toBe(true);

      // Refresh 4: confirmed logged in again -> resets submitted state
      const r4 = await driver.refreshPage("task-relogin", showUrl, taskInput, signal);
      expect(r4.warning).toBeUndefined();

      // Now simulate wrong password on next expiry: must submit ONLY once, then stop looping
      loggedIn = false;
      rejectPassword = true;
      const r5 = await driver.refreshPage("task-relogin", showUrl, taskInput, signal);
      expect(r5.requiresUserAttention).toBe(true);
      expect(loginSubmits).toBe(3);

      const r6 = await driver.refreshPage("task-relogin", showUrl, taskInput, signal);
      expect(r6.requiresUserAttention).toBe(true);
      expect(loginSubmits).toBe(3); // did NOT resubmit!
    },
    25_000,
  );

  it(
    "runs 3 simultaneous monitoring missions cleanly with shared inventory and serialized reservations",
    async () => {
      const dir = await mkdtemp(join(tmpdir(), "cinebot-3-missions-"));
      cleanups.push(() => rm(dir, { recursive: true, force: true }));

      const tomorrow = new Date(Date.now() + 30 * 3600_000)
        .toISOString()
        .slice(0, 10);

      let showsFetchCount = 0;
      const openShows = new Set<string>();
      const movies = [1, 2, 3].map((i) => ({
        id: `movie-${i}`,
        title: { en: `Simultaneous Film ${i}` },
        isNowShowing: false,
        isUpcoming: true,
        organizerOrgId: STAR_ORG_ID,
        formats: ["2D"],
        duration: 130,
      }));
      const venues = [
        {
          id: "8be12859-1385-45b6-89da-46ab8154ea3d",
          ownerOrgId: STAR_ORG_ID,
          name: { en: "Bashundhara City" },
          cityName: "Dhaka",
          address: { en: "Panthapath" },
          isActive: true,
        },
      ];
      const shows = [1, 2, 3].map((i) => ({
        id: `show-${i}`,
        ownerOrgId: STAR_ORG_ID,
        movieId: `movie-${i}`,
        venueId: venues[0].id,
        hallId: `hall-${i}`,
        seatMapId: `map-${i}`,
        date: tomorrow,
        time: `1${6 + i}:00`,
        status: "Scheduled",
        effectiveSalesChannel: "Both",
        effectiveOnlineSalesCutoffMinutes: 60,
        totalSeats: 30,
        availableSeats: 20,
        format: "2D",
        pricing: [{ category: "premium", price: 50000 }],
        priceRange: { minPaisa: 50000, maxPaisa: 50000 },
      }));

      const inventory = new LiveInventoryService(async (url, signal) => {
        signal.throwIfAborted();
        const path = new URL(url).pathname;
        if (path.endsWith("/movies")) return structuredClone(movies);
        if (path.endsWith("/venues")) return structuredClone(venues);
        if (path.endsWith("/shows")) {
          showsFetchCount++;
          return shows.map((s) => ({
            ...s,
            status: openShows.has(s.id) ? "Selling" : "Scheduled",
          }));
        }
        return { hallId: "h", name: "Hall Seat Map", sections: [] };
      });
      await inventory.fresh(0);

      const context = await chromium.launchPersistentContext(
        join(dir, "profile"),
        { headless: true },
      );
      cleanups.push(() => context.close());

      const seatPagesOpen = new Set<string>();
      const fixtures = new Map(
        [1, 2, 3].map((i) => {
          const showId = `show-${i}`;
          return [
            showId,
            createCineplexPageFixture({
              showId,
              initiallyOpen: false,
              rows: ["D", "E", "F"],
              seatsPerRow: 8,
            }),
          ] as const;
        }),
      );

      await context.route("https://kichole.com/**", async (route) => {
        const parsed = new URL(route.request().url());
        if (parsed.pathname.startsWith("/checkout")) {
          const seats = (parsed.searchParams.get("seats") || "")
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean);
          await route.fulfill({
            status: 200,
            contentType: "text/html",
            body: `<!doctype html><html><body><h1>Checkout</h1><p>${seats.join(", ")}</p><button>Pay now</button></body></html>`,
          });
          return;
        }
        const m = parsed.pathname.match(/\/shows\/([^/]+)\/seats/);
        const fx = m ? fixtures.get(m[1]) : undefined;
        if (!fx) {
          await route.fulfill({ status: 404, body: "Not found" });
          return;
        }
        if (seatPagesOpen.has(fx.showId)) fx.triggerDrop();
        await route.fulfill({
          status: 200,
          contentType: "text/html",
          body: fx.state.open ? fx.renderSeatMapHtml() : fx.renderNotOpenHtml(),
        });
      });

      const browser = new BrowserDriver(join(dir, "unused"), true);
      Object.assign(browser, { context });

      const discovery = new DiscoveryService(
        new LiveStarCineplexAdapter(inventory),
      );
      const runner = new BotRunner(
        new TaskStore(join(dir, "tasks.json")),
        discovery,
        browser,
      );
      await runner.init();
      cleanups.push(() => runner.shutdown());

      // Start 3 simultaneous monitoring missions
      const tasks = await Promise.all(
        [1, 2, 3].map((i) =>
          runner.create({
            movieName: `Simultaneous Film ${i}`,
            targetMovieId: `movie-${i}`,
            targetShowId: `show-${i}`,
            targetDate: tomorrow,
            requiredSeats: 2,
            mode: "monitor",
            source: "live",
            intervalSeconds: 1,
            allowedRows: ["E"],
            targetSeats: [`E${i}`, `E${i + 1}`],
            exactSeatsOnly: true,
            autoReserve: true,
            refreshBrowserPage: true,
          }),
        ),
      );

      // Wait until all 3 missions have completed at least 1 monitoring check
      await waitFor(
        () =>
          tasks.every((t) => {
            const cur = runner.get(t.id);
            return cur.checks >= 1 && cur.status === "monitoring";
          }),
        15_000,
      );

      const fetchesBeforeDrop = showsFetchCount;
      expect(fetchesBeforeDrop).toBeLessThan(12); // coalesced, not flooded

      // Drop ALL 3 shows simultaneously!
      for (const id of ["show-1", "show-2", "show-3"]) {
        openShows.add(id);
        seatPagesOpen.add(id);
      }

      // All 3 missions must reach awaiting_payment with their own exact seats
      await waitFor(
        () =>
          tasks.every(
            (t) => runner.get(t.id).status === "awaiting_payment",
          ),
        25_000,
      );

      for (let i = 1; i <= 3; i++) {
        const cur = runner.get(tasks[i - 1].id);
        expect(cur.status).toBe("awaiting_payment");
        const handoff = cur.results.find((r) => r.handoff)?.handoff;
        expect(handoff?.status).toBe("awaiting_payment");
        expect(handoff?.selectedSeats).toEqual([`E${i}`, `E${i + 1}`]);
      }
    },
    35_000,
  );

  it(
    "waits for progressive seat-map DOM hydration on first run instead of failing with 0 seats",
    async () => {
      const dir = await mkdtemp(join(tmpdir(), "cinebot-hydration-"));
      cleanups.push(() => rm(dir, { recursive: true, force: true }));

      const context = await chromium.launchPersistentContext(
        join(dir, "profile"),
        { headless: true },
      );
      cleanups.push(() => context.close());

      await context.route("https://starcineplex.com/**", async (route) => {
        const path = new URL(route.request().url()).pathname;
        if (path === "/checkout") {
          await route.fulfill({
            status: 200,
            contentType: "text/html",
            body: "<!doctype html><html><body><h1>Checkout</h1><button>Pay now</button></body></html>",
          });
          return;
        }
        await route.fulfill({
          status: 200,
          contentType: "text/html",
          body: `<!doctype html><html><body>
            <div id="map" style="display:flex;gap:6px"></div>
            <button id="proceed" disabled onclick="location.href='/checkout'">Proceed to checkout</button>
            <script>
              const map = document.getElementById("map");
              const selected = new Set();
              function addSeat(label) {
                const btn = document.createElement("button");
                btn.type = "button";
                btn.setAttribute("data-seat-label", label);
                btn.setAttribute("aria-selected", "false");
                btn.style.cssText = "width:34px;height:34px";
                btn.textContent = label;
                btn.onclick = () => {
                  if (selected.has(label)) selected.delete(label);
                  else selected.add(label);
                  btn.setAttribute("aria-selected", selected.has(label) ? "true" : "false");
                  document.getElementById("proceed").disabled = selected.size === 0;
                };
                map.appendChild(btn);
              }
              // Initially render ONLY 1 seat in Row G (not enough for 4 seats!)
              addSeat("G1");
              // Stream remaining Row G seats in two batches over 360ms
              setTimeout(() => { addSeat("G2"); addSeat("G3"); addSeat("G4"); }, 120);
              setTimeout(() => { addSeat("G5"); addSeat("G6"); addSeat("G7"); addSeat("G8"); }, 340);
            </script>
          </body></html>`,
        });
      });

      const driver = new BrowserDriver(join(dir, "unused"), true);
      Object.assign(driver, { context });

      const show = {
        id: "hydrate-1",
        movie: { id: "m1", title: "Hydration Test" },
        cinema: { id: "star-cineplex", name: "Star Cineplex", location: "Dhaka" },
        hall: { id: "h1", name: "Hall 1", screenType: "standard" as const, capacity: 8 },
        date: "2099-12-01",
        time: "18:00",
        screenType: "standard" as const,
        price: 500,
        currency: "BDT",
        availableSeats: 8,
        totalSeats: 8,
        bookingUrl: "https://starcineplex.com/shows/hydrate-1/seats",
      };
      const taskInput = validateTask({
        movieName: "Hydration Test",
        targetDate: "2099-12-01",
        requiredSeats: 4,
        mode: "instant",
        source: "live",
        allowedRows: ["G"],
        autoReserve: true,
      });

      const result = await driver.reserve(
        "hydrate-task",
        show,
        taskInput,
        new AbortController().signal,
      );
      expect(result.status).toBe("awaiting_payment");
      expect(result.selectedSeats).toHaveLength(4);
      expect(result.selectedSeats.every((s) => s.startsWith("G"))).toBe(true);
    },
    20_000,
  );

  it(
    "detects Star Cineplex maxSeats=10 per-booking limit, rolls back partial seats, and reports an actionable message",
    async () => {
      const dir = await mkdtemp(join(tmpdir(), "cinebot-max-seats-"));
      cleanups.push(() => rm(dir, { recursive: true, force: true }));

      const context = await chromium.launchPersistentContext(
        join(dir, "profile"),
        { headless: true },
      );
      cleanups.push(() => context.close());

      await context.route("https://starcineplex.com/**", async (route) => {
        await route.fulfill({
          status: 200,
          contentType: "text/html",
          body: `<!doctype html><html><body>
            <div id="toast" role="alert" style="display:none"></div>
            <div id="map" style="display:flex;gap:4px"></div>
            <button id="proceed" disabled>Proceed to checkout</button>
            <script>
              const map = document.getElementById("map");
              const toast = document.getElementById("toast");
              const selected = new Set();
              for (let i = 1; i <= 14; i++) {
                const label = "G" + i;
                const btn = document.createElement("button");
                btn.type = "button";
                btn.setAttribute("data-seat-label", label);
                btn.setAttribute("aria-selected", "false");
                btn.style.cssText = "width:30px;height:30px";
                btn.textContent = label;
                btn.onclick = () => {
                  if (selected.has(label)) {
                    selected.delete(label);
                    btn.setAttribute("aria-selected", "false");
                    return;
                  }
                  if (selected.size >= 10) {
                    toast.style.display = "block";
                    toast.textContent = "You can select a maximum of 10 seats per booking.";
                    return;
                  }
                  selected.add(label);
                  btn.setAttribute("aria-selected", "true");
                };
                map.appendChild(btn);
              }
            </script>
          </body></html>`,
        });
      });

      const driver = new BrowserDriver(join(dir, "unused"), true);
      Object.assign(driver, { context });

      const show = {
        id: "limit-1",
        movie: { id: "m1", title: "Limit Test" },
        cinema: { id: "star-cineplex", name: "Star Cineplex", location: "Dhaka" },
        hall: { id: "h1", name: "Hall 1", screenType: "standard" as const, capacity: 14 },
        date: "2099-12-01",
        time: "18:00",
        screenType: "standard" as const,
        price: 500,
        currency: "BDT",
        availableSeats: 14,
        totalSeats: 14,
        bookingUrl: "https://starcineplex.com/shows/limit-1/seats",
      };
      const taskInput = validateTask({
        movieName: "Limit Test",
        targetDate: "2099-12-01",
        requiredSeats: 14,
        mode: "instant",
        source: "live",
        allowedRows: ["G"],
        autoReserve: true,
      });

      const result = await driver.reserve(
        "limit-task",
        show,
        taskInput,
        new AbortController().signal,
      );
      expect(result.status).toBe("awaiting_user");
      expect(result.retryable).toBe(false);
      expect(result.message).toBe(
        "Star Cineplex allows a maximum of 10 seats per booking. Reduce seats to 10 or split into 2 simultaneous missions.",
      );
      expect(result.selectedSeats).toEqual([]);
    },
    25_000,
  );
});
