import { test, expect } from "@playwright/test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { resolve, sep } from "node:path";
import { BrowserDriver } from "../../bot/src/browser";
import { BrowserConnection } from "../../bot/src/browser-connection";
import { validateTask } from "../../bot/src/contracts";
import { CredentialStore } from "../../bot/src/credentials";
import { DiscoveryService } from "../../bot/src/discovery";
import { LiveStarCineplexAdapter } from "../../bot/src/live-adapter";
import { LiveInventoryService } from "../../bot/src/live-inventory";
import { BotRunner } from "../../bot/src/runner";
import { createBotServer } from "../../bot/src/server";
import { TaskStore } from "../../bot/src/store";
import {
  createCineplexPageFixture,
  inventoryFixture,
  type CineplexPageFixtureOptions,
  type InventoryFixtureOptions,
} from "../../bot/src/testing/live-fixture";
import type { Showtime } from "../../packages/core/src";

const screenshotPath = (name: string) =>
  resolve(process.env.QA_SCREENSHOT_DIR || "test-results", name);

const futureDate = () =>
  new Date(Date.now() + 30 * 3600_000).toISOString().slice(0, 10);

async function startIsolatedStack(
  browser: import("@playwright/test").Browser,
  options: {
    inventoryOptions?: InventoryFixtureOptions;
    pageOptions?: CineplexPageFixtureOptions;
    includeSettings?: boolean;
  } = {},
) {
  await mkdir(".bot-test-data", { recursive: true });
  const dataDir = await mkdtemp(resolve(".bot-test-data", "sniper-e2e-"));
  const date = futureDate();
  const invFixture = inventoryFixture(date, options.inventoryOptions);
  const pageFixture = createCineplexPageFixture({
    showId: "show-later",
    rows: ["D", "E", "F"],
    seatsPerRow: 10,
    ...options.pageOptions,
  });

  const cinemaContext = await browser.newContext();
  await pageFixture.attach(cinemaContext);

  const inventory = new LiveInventoryService(invFixture.fetcher);
  await inventory.refresh();

  const browserConnection = options.includeSettings
    ? new BrowserConnection(dataDir)
    : undefined;
  const credentials = options.includeSettings
    ? new CredentialStore(resolve(dataDir, "credentials.json"), undefined)
    : undefined;

  const driver = new BrowserDriver(resolve(dataDir, "unused-profile"), true);
  Object.assign(driver, { context: cinemaContext });

  const runner = new BotRunner(
    new TaskStore(resolve(dataDir, "tasks.json")),
    new DiscoveryService(new LiveStarCineplexAdapter(inventory)),
    driver,
  );
  await runner.init();

  const { server, closeEvents } = createBotServer(runner, {
    staticDirectory: resolve("dashboard/dist"),
    inventory,
    browserConnection,
    credentials,
  });
  await new Promise<void>((done, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => done());
  });
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Missing port");
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  const cleanup = async () => {
    closeEvents();
    await inventory.stop();
    await new Promise<void>((done) => server.close(() => done()));
    await runner.shutdown();
    await cinemaContext.close().catch(() => {});
    if (dataDir.startsWith(resolve(".bot-test-data") + sep)) {
      await rm(dataDir, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 100,
      }).catch(() => {});
    }
  };

  return {
    baseUrl,
    date,
    invFixture,
    pageFixture,
    cinemaContext,
    driver,
    runner,
    inventory,
    cleanup,
  };
}

test("target upcoming not_open show from LiveCineplex, TaskForm, and MovieBooking with exact seats E5, E6 + 1s refresh", async ({
  page,
  request,
}) => {
  await page.goto("/");
  await page
    .getByRole("button", { name: "Live Cineplex", exact: true })
    .click();
  await page
    .getByRole("tab", { name: "Showtimes & tickets", exact: true })
    .click();
  await page.getByLabel("Online sales open only", { exact: true }).uncheck();

  const upcomingRow = page
    .locator(".live-show-row")
    .filter({ hasText: "Upcoming Film" });
  await expect(upcomingRow).toBeVisible();
  const targetDropBtn = upcomingRow.getByTestId("live-target-drop");
  await expect(targetDropBtn).toBeEnabled();
  await expect(targetDropBtn).toContainText("Target drop (2s)");

  await page.screenshot({
    path: screenshotPath("live-cineplex-upcoming-target.png"),
    fullPage: true,
  });

  await targetDropBtn.click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  await expect(dialog.locator(".pinned-show")).toContainText("Sony Square");
  await expect(dialog.getByTestId("refresh-browser-page-toggle")).toBeChecked();

  // Select exact seats E5 and E6 via the interactive seat map grid
  await dialog.getByTestId("seat-picker-cell-E5").click();
  await dialog.getByTestId("seat-picker-cell-E6").click();
  await expect(dialog.getByTestId("seat-picker-cell-E5")).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await expect(dialog.getByTestId("seat-picker-cell-E6")).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await expect(dialog.getByTestId("target-seats-input")).toHaveValue("E5, E6");
  await dialog.getByTestId("exact-seats-only-toggle").check();

  await page.screenshot({
    path: screenshotPath("task-form-exact-seat-picker.png"),
    fullPage: true,
  });

  let submitted: Record<string, unknown> | undefined;
  await page.route("**/api/tasks", async (route) => {
    submitted = route.request().postDataJSON();
    await route.fulfill({
      status: 400,
      json: { error: "Intercepted exact-seat target check." },
    });
  });

  await dialog
    .getByRole("button", { name: "Start monitoring", exact: true })
    .click();
  await expect(dialog.getByRole("alert")).toContainText(
    "Intercepted exact-seat target check.",
  );
  expect(submitted).toMatchObject({
    targetShowId: "show-later",
    targetMovieId: "movie-upcoming",
    movieName: "Upcoming Film",
    mode: "monitor",
    source: "live",
    intervalSeconds: 2,
    requiredSeats: 2,
    targetSeats: ["E5", "E6"],
    exactSeatsOnly: true,
    refreshBrowserPage: true,
  });
  await dialog.getByRole("button", { name: "Close new task" }).click();

  // Also verify MovieBooking opening-time quick schedule, exact seats, and stale monitor arming
  const inventory = await (await request.get("/api/live")).json();
  const showLater = inventory.shows.find(
    (s: { id: string }) => s.id === "show-later",
  );
  showLater.onlineSalesOpenAt = `${showLater.date}T03:00:00.000Z`;
  inventory.status = "stale";
  const snapshot = await (await request.get("/api/state")).json();

  await page.addInitScript(
    ({ snap, inv }) => {
      class MockEventSource {
        onerror: ((ev: Event) => void) | null = null;
        private listeners = new Map<string, Array<(ev: MessageEvent) => void>>();
        constructor() {
          queueMicrotask(() => {
            for (const fn of this.listeners.get("snapshot") || []) {
              fn(new MessageEvent("snapshot", { data: JSON.stringify(snap) }));
            }
            for (const fn of this.listeners.get("inventory") || []) {
              fn(new MessageEvent("inventory", { data: JSON.stringify(inv) }));
            }
          });
        }
        addEventListener(type: string, fn: (ev: MessageEvent) => void) {
          const list = this.listeners.get(type) || [];
          list.push(fn);
          this.listeners.set(type, list);
        }
        close() {}
      }
      (window as unknown as { EventSource: unknown }).EventSource =
        MockEventSource;
    },
    { snap: snapshot, inv: inventory },
  );
  await page.route("**/api/live", (route) => route.fulfill({ json: inventory }));

  await page.goto("/");
  await page
    .getByRole("button", { name: "Live Cineplex", exact: true })
    .click();
  await page.getByLabel("Movie release filter").selectOption("upcoming");
  await page
    .getByRole("button", { name: "Book Upcoming Film", exact: true })
    .click();

  const bookingDialog = page.getByRole("dialog");
  await bookingDialog.getByLabel("Booking date", { exact: true }).fill(
    showLater.date,
  );
  await expect(
    bookingDialog.getByTestId("schedule-opening-btn"),
  ).toBeVisible();
  await bookingDialog.getByTestId("schedule-opening-btn").click();
  await expect(
    bookingDialog.getByLabel("Monitor start time", { exact: true }),
  ).not.toHaveValue("");

  await bookingDialog.getByTestId("target-seats-input").fill("e5, e6");
  await bookingDialog.getByTestId("target-seats-input").blur();
  await expect(bookingDialog.getByTestId("target-seats-input")).toHaveValue(
    "E5, E6",
  );
  await expect(
    bookingDialog.getByRole("button", {
      name: /Get seats & open payment|Watch selected date/,
    }),
  ).toBeDisabled();
  const armStaleBtn = bookingDialog.getByTestId("arm-stale-monitor-btn");
  await expect(armStaleBtn).toBeEnabled();

  submitted = undefined;
  await armStaleBtn.click();
  await expect(bookingDialog.getByRole("alert")).toContainText(
    "Intercepted exact-seat target check.",
  );
  expect(submitted).toMatchObject({
    targetMovieId: "movie-upcoming",
    targetDate: showLater.date,
    mode: "monitor",
    source: "live",
    intervalSeconds: 2,
    requiredSeats: 2,
    targetSeats: ["E5", "E6"],
    refreshBrowserPage: true,
  });
});

test("1s refresh heartbeat survives transient 503 blips, detects drop, acquires exact E5 & E6, and hands off to payment", async ({
  page,
  browser,
}) => {
  test.setTimeout(45_000);
  const stack = await startIsolatedStack(browser, {
    inventoryOptions: {
      failOnRefreshes: [2],
    },
    pageOptions: {
      initiallyOpen: false,
      triggerDialogOnLoad: true,
      rerenderOnClick: true,
      failOnLoads: [2],
      paymentGatewayUrl:
        "https://securepay.sslcommerz.com/gwprocess/v4/gw.php?fixture=1",
    },
  });

  const pageErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(err.message));

  try {
    await page.goto(stack.baseUrl);
    await page
      .getByRole("button", { name: "Live Cineplex", exact: true })
      .click();
    await page
      .getByRole("tab", { name: "Showtimes & tickets", exact: true })
      .click();
    await page.getByLabel("Online sales open only", { exact: true }).uncheck();

    const upcomingRow = page
      .locator(".live-show-row")
      .filter({ hasText: "Upcoming Film" });
    await upcomingRow.getByTestId("live-target-drop").click();

    const dialog = page.getByRole("dialog");
    await dialog.getByTestId("seat-picker-cell-E5").click();
    await dialog.getByTestId("seat-picker-cell-E6").click();
    await dialog.getByTestId("exact-seats-only-toggle").check();
    await expect(
      dialog.getByTestId("refresh-browser-page-toggle"),
    ).toBeChecked();

    await dialog
      .getByRole("button", { name: "Start monitoring", exact: true })
      .click();

    // Verify Sniper Monitor Panel ticks reliably every 1s & survives transient 503 on both API and page
    await expect(page.getByTestId("sniper-monitor-panel")).toBeVisible();
    await expect(page.getByTestId("sniper-target-seats")).toContainText("E5");
    await expect(page.getByTestId("sniper-target-seats")).toContainText("E6");
    await expect(page.getByTestId("sniper-target-seats")).toContainText(
      "Exact seats only",
    );

    await expect
      .poll(
        async () =>
          Number(
            (await page.getByTestId("sniper-check-count").textContent()) || "0",
          ),
        { timeout: 12_000, message: "1s API refresh checks should advance" },
      )
      .toBeGreaterThanOrEqual(3);

    await expect
      .poll(
        async () =>
          Number(
            (await page
              .getByTestId("sniper-page-refresh-count")
              .textContent()) || "0",
          ),
        {
          timeout: 12_000,
          message:
            "1s live Cineplex tab refresh count should advance past transient 503 + alert",
        },
      )
      .toBeGreaterThanOrEqual(3);

    // Must remain actively monitoring with zero fatal error
    expect(stack.runner.snapshot().tasks[0]?.status).toBe("monitoring");
    await expect(page.getByTestId("sniper-latency-ms")).toContainText("ms");

    await page.screenshot({
      path: screenshotPath("sniper-monitor-heartbeat.png"),
      fullPage: true,
    });

    // Trigger instant ticket drop on both Cineplex DOM and live inventory
    stack.pageFixture.triggerDrop();
    stack.invFixture.triggerDrop("show-later");

    // Verify immediate exact-seat acquisition -> awaiting_payment
    await expect
      .poll(() => stack.runner.snapshot().tasks[0]?.status, {
        timeout: 15_000,
        message: "Task should transition to awaiting_payment upon ticket drop",
      })
      .toBe("awaiting_payment");

    await expect(page.getByTestId("sniper-acquired-seats")).toContainText("E5");
    await expect(page.getByTestId("sniper-acquired-seats")).toContainText("E6");
    await expect(page.getByTestId("handoff-toast")).toContainText(
      "Seats E5, E6 locked",
    );
    await expect(
      page.getByRole("button", { name: "Open browser" }).first(),
    ).toBeEnabled();
    await expect(
      page.getByRole("button", { name: "Mark complete", exact: true }),
    ).toBeEnabled();

    // Verify checkout page received exact seats E5, E6 and never auto-paid
    expect(stack.pageFixture.state.checkoutVisits).toBe(1);
    expect([...stack.pageFixture.state.lastCheckoutSeats].sort()).toEqual([
      "E5",
      "E6",
    ]);
    const paymentPage = stack.cinemaContext
      .pages()
      .find((p) => p.url().includes("securepay.sslcommerz.com"));
    expect(paymentPage).toBeDefined();
    expect(
      await paymentPage!.evaluate(
        () =>
          (window as unknown as { paymentSubmitted?: boolean })
            .paymentSubmitted,
      ),
    ).toBeUndefined();

    await page.screenshot({
      path: screenshotPath("sniper-payment-handoff.png"),
      fullPage: true,
    });

    // Mark complete preserves the open payment tab for the user
    await page
      .getByRole("button", { name: "Mark complete", exact: true })
      .click();
    await expect(page.getByText("Completed", { exact: true })).toBeVisible();
    expect(paymentPage!.isClosed()).toBe(false);
    expect(pageErrors).toEqual([]);
  } finally {
    await stack.cleanup();
  }
});

test("E6 stolen mid-click performs atomic rollback of E5 in strict exact mode and contiguous fallback in fallback mode", async ({
  browser,
}) => {
  const show: Showtime = {
    id: "show-later",
    movie: { id: "movie-upcoming", title: "Upcoming Film" },
    cinema: { id: "star-cineplex", name: "Sony Square", location: "Mirpur" },
    hall: { id: "hall-two", name: "VIP Hall", screenType: "2d", capacity: 30 },
    date: futureDate(),
    time: "20:00",
    screenType: "2d",
    price: 500,
    currency: "BDT",
    availableSeats: 20,
    totalSeats: 30,
    bookingUrl:
      "https://kichole.com/shows/show-later/seats?tenant=star-cineplex",
  };

  // 1. Strict exact mode (exactSeatsOnly: true): E6 stolen mid-click -> atomic rollback of E5 -> retryable outcome
  const strictContext = await browser.newContext();
  try {
    const strictFixture = createCineplexPageFixture({
      showId: "show-later",
      initiallyOpen: true,
      rows: ["D", "E", "F"],
      seatsPerRow: 10,
      stealSeatsOnClick: ["E6"],
      rerenderOnClick: true,
    });
    await strictFixture.attach(strictContext);
    const strictPage = await strictContext.newPage();
    await strictPage.goto(strictFixture.bookingUrl);

    const strictDriver = new BrowserDriver(".bot-test-data/unused-strict", true);
    Object.assign(strictDriver, {
      context: strictContext,
      pages: new Map([["strict-task:show-later", strictPage]]),
    });

    const strictInput = validateTask({
      movieName: "Upcoming Film",
      targetDate: show.date,
      requiredSeats: 2,
      allowedRows: ["E"],
      targetSeats: ["E5", "E6"],
      exactSeatsOnly: true,
      autoReserve: true,
      mode: "monitor",
    });

    const strictResult = await strictDriver.reserve(
      "strict-task",
      show,
      strictInput,
      new AbortController().signal,
    );

    expect(strictResult.status).toBe("awaiting_user");
    expect(strictResult.retryable).toBe(true);
    expect(strictResult.reason).toBe("seat_stolen_mid_click");
    expect(strictResult.selectedSeats).toEqual([]);
    expect(strictFixture.state.checkoutVisits).toBe(0);
    // Atomic rollback check: E5 must be deselected, 0 selected seats left in live DOM
    expect(await strictPage.locator('[aria-selected="true"]').count()).toBe(0);
  } finally {
    await strictContext.close();
  }

  // 2. Fallback mode (exactSeatsOnly: false): E6 stolen mid-click -> atomic rollback of E5 -> acquires best contiguous block
  const fallbackContext = await browser.newContext();
  try {
    const fallbackFixture = createCineplexPageFixture({
      showId: "show-later",
      initiallyOpen: true,
      rows: ["D", "E", "F"],
      seatsPerRow: 10,
      stealSeatsOnClick: ["E6"],
      rerenderOnClick: true,
    });
    await fallbackFixture.attach(fallbackContext);
    const fallbackPage = await fallbackContext.newPage();
    await fallbackPage.goto(fallbackFixture.bookingUrl);

    const fallbackDriver = new BrowserDriver(
      ".bot-test-data/unused-fallback",
      true,
    );
    Object.assign(fallbackDriver, {
      context: fallbackContext,
      pages: new Map([["fallback-task:show-later", fallbackPage]]),
    });

    const fallbackInput = validateTask({
      movieName: "Upcoming Film",
      targetDate: show.date,
      requiredSeats: 2,
      allowedRows: ["E"],
      targetSeats: ["E5", "E6"],
      exactSeatsOnly: false,
      autoReserve: true,
      mode: "monitor",
    });

    const fallbackResult = await fallbackDriver.reserve(
      "fallback-task",
      show,
      fallbackInput,
      new AbortController().signal,
    );

    expect(fallbackResult.status).toBe("awaiting_payment");
    expect(fallbackResult.selectedSeats).toHaveLength(2);
    expect(fallbackResult.selectedSeats).not.toContain("E6");
    // Verify acquired fallback seats are contiguous in row E
    const nums = fallbackResult.selectedSeats
      .map((label) => {
        expect(label.startsWith("E")).toBe(true);
        return Number(label.slice(1));
      })
      .sort((a, b) => a - b);
    expect(nums[1] - nums[0]).toBe(1);
    expect(fallbackFixture.state.checkoutVisits).toBe(1);
    expect([...fallbackFixture.state.lastCheckoutSeats].sort()).toEqual(
      [...fallbackResult.selectedSeats].sort(),
    );
  } finally {
    await fallbackContext.close();
  }
});

test("stopping mid-refresh guarantees zero post-stop clicks or navigations", async ({
  page,
  browser,
}) => {
  test.setTimeout(35_000);
  const stack = await startIsolatedStack(browser, {
    pageOptions: {
      initiallyOpen: false,
    },
  });

  try {
    await page.goto(stack.baseUrl);
    const created = await page.request.post(`${stack.baseUrl}/api/tasks`, {
      headers: { "X-Ticket-Bot": "dashboard" },
      data: {
        movieName: "Upcoming Film",
        targetMovieId: "movie-upcoming",
        targetShowId: "show-later",
        targetDate: stack.date,
        requiredSeats: 2,
        targetSeats: ["E5", "E6"],
        exactSeatsOnly: true,
        refreshBrowserPage: true,
        mode: "monitor",
        source: "live",
        intervalSeconds: 1,
        locationIds: ["sony-square"],
        allowedRows: ["E"],
        preferredTimes: [],
        autoReserve: true,
      },
    });
    expect(created.status()).toBe(201);
    const task = await created.json();

    await expect
      .poll(
        () =>
          stack.runner.snapshot().tasks.find((t) => t.id === task.id)
            ?.pageRefreshCount ?? 0,
        { timeout: 10_000 },
      )
      .toBeGreaterThanOrEqual(2);

    // Stop mid-refresh via API (same endpoint as Stop button)
    const stopped = await page.request.post(
      `${stack.baseUrl}/api/tasks/${task.id}/stop`,
      {
        headers: { "X-Ticket-Bot": "dashboard" },
        data: {},
      },
    );
    expect(stopped.status()).toBe(200);
    const loadsAtStop = stack.pageFixture.state.loads;

    // Immediately trigger drop after stop — must perform zero clicks/checkouts or further page loads
    stack.pageFixture.triggerDrop();
    stack.invFixture.triggerDrop("show-later");
    await page.waitForTimeout(2200);

    const after = stack.runner.snapshot().tasks.find((t) => t.id === task.id);
    expect(after?.status).toBe("stopped");
    expect(stack.pageFixture.state.checkoutVisits).toBe(0);
    expect(stack.pageFixture.state.loads).toBe(loadsAtStop);
  } finally {
    await stack.cleanup();
  }
});

test("awaiting_user and error alerts trigger toast and re-trigger after retry", async ({
  page,
  request,
}) => {
  const inventory = await (await request.get("/api/live")).json();
  const baseSnapshot = await (await request.get("/api/state")).json();

  const makeTask = (status: string, message?: string) => ({
    id: "alert-task-1",
    status,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    checks: 2,
    input: {
      movieName: "Alert Test Film",
      targetDate: futureDate(),
      requiredSeats: 2,
      mode: "monitor",
      source: "live",
      intervalSeconds: 1,
      allowedRows: ["E"],
      preferredTimes: [],
      locationIds: ["sony-square"],
      preferredCategory: "any",
      rowPreference: "center",
      strategy: "best",
      keepTogether: true,
      autoReserve: true,
      targetSeats: ["E5", "E6"],
      exactSeatsOnly: true,
      refreshBrowserPage: true,
    },
    ...(status === "error" ? { error: message || "Transient failure" } : {}),
    results:
      status === "awaiting_user"
        ? [
            {
              key: "res-1",
              seatLabels: ["E5", "E6"],
              simulated: false,
              score: 95,
              reasoning: ["Exact target match"],
              showtime: {
                id: "show-later",
                movie: { id: "movie-upcoming", title: "Alert Test Film" },
                cinema: {
                  id: "star-cineplex",
                  name: "Sony Square",
                  location: "Mirpur",
                },
                hall: {
                  id: "hall-two",
                  name: "VIP Hall",
                  screenType: "2d",
                  capacity: 30,
                },
                date: futureDate(),
                time: "20:00",
                screenType: "2d",
                price: 500,
                currency: "BDT",
                availableSeats: 10,
                totalSeats: 30,
                bookingUrl: "https://kichole.com/shows/show-later/seats",
              },
              seats: [],
              handoff: {
                status: "awaiting_user",
                message: message || "Cinema login or OTP verification needed.",
                url: "https://kichole.com/login",
                selectedSeats: ["E5", "E6"],
              },
            },
          ]
        : [],
    logs: [],
  });

  // Stream 1: monitoring -> awaiting_user (first alert) -> monitoring (retry clears notified) -> awaiting_user (re-alert!)
  let seq = 10;
  const snapshots = [
    { ...baseSnapshot, seq: ++seq, tasks: [makeTask("monitoring")] },
    {
      ...baseSnapshot,
      seq: ++seq,
      tasks: [makeTask("awaiting_user", "Complete OTP verification in Chrome.")],
    },
  ];
  let streamPhase = 0;

  await page.route("**/api/live", (route) => route.fulfill({ json: inventory }));
  await page.route("**/api/state", (route) =>
    route.fulfill({ json: snapshots[0] }),
  );
  await page.route("**/api/events", (route) => {
    const body =
      streamPhase === 0
        ? `event: snapshot\ndata: ${JSON.stringify(snapshots[1])}\n\n`
        : streamPhase === 1
          ? `event: snapshot\ndata: ${JSON.stringify({ ...baseSnapshot, seq: ++seq, tasks: [makeTask("monitoring")] })}\n\nevent: snapshot\ndata: ${JSON.stringify({ ...baseSnapshot, seq: ++seq, tasks: [makeTask("awaiting_user", "Complete CAPTCHA check in Chrome.")] })}\n\n`
          : `event: snapshot\ndata: ${JSON.stringify({ ...baseSnapshot, seq: ++seq, tasks: [makeTask("error", "Show selection failed cleanly.")] })}\n\n`;
    streamPhase++;
    return route.fulfill({
      contentType: "text/event-stream",
      body,
    });
  });

  await page.goto("/");

  // First awaiting_user alert appears
  await expect(page.getByTestId("handoff-toast")).toBeVisible();
  await expect(page.getByTestId("handoff-toast")).toHaveAttribute(
    "role",
    "alert",
  );
  await expect(page.getByTestId("handoff-toast")).toContainText(
    "Alert Test Film: action needed in cinema browser",
  );

  // Dismiss toast; EventSource reconnect delivers monitoring -> awaiting_user retry re-alert
  await page.getByRole("button", { name: "Dismiss notification" }).click();
  await expect(page.getByTestId("handoff-toast")).toBeVisible({
    timeout: 10_000,
  });
  await expect(page.getByTestId("handoff-toast")).toContainText(
    "Alert Test Film: action needed in cinema browser",
  );

  // Dismiss and verify error toast triggers with role="alert"
  await page.getByRole("button", { name: "Dismiss notification" }).click();
  await expect(page.getByTestId("handoff-toast")).toHaveAttribute(
    "role",
    "alert",
    { timeout: 10_000 },
  );
  await expect(page.getByTestId("handoff-toast")).toContainText(
    "Show selection failed cleanly.",
  );
});

test("[B1] candidate pool targetSeats picks exact requiredSeats without over-booking or infinite retry, and undersized targetSeats falls back cleanly to contiguous pair", async ({
  browser,
}) => {
  const show: Showtime = {
    id: "show-later",
    movie: { id: "movie-upcoming", title: "Upcoming Film" },
    cinema: { id: "star-cineplex", name: "Sony Square", location: "Mirpur" },
    hall: { id: "hall-two", name: "VIP Hall", screenType: "2d", capacity: 30 },
    date: futureDate(),
    time: "20:00",
    screenType: "2d",
    price: 500,
    currency: "BDT",
    availableSeats: 20,
    totalSeats: 30,
    bookingUrl:
      "https://kichole.com/shows/show-later/seats?tenant=star-cineplex",
  };

  // 1a. Candidate pool ["E5", "E6", "E7"] for requiredSeats: 2 when E7 is occupied -> picks E5, E6 cleanly (no retry loop)
  const poolOccupiedContext = await browser.newContext();
  try {
    const fixture = createCineplexPageFixture({
      showId: "show-later",
      initiallyOpen: true,
      rows: ["D", "E", "F"],
      seatsPerRow: 10,
      occupiedSeats: ["E7"],
      rerenderOnClick: true,
    });
    await fixture.attach(poolOccupiedContext);
    const page = await poolOccupiedContext.newPage();
    await page.goto(fixture.bookingUrl);

    const driver = new BrowserDriver(".bot-test-data/unused-b1-pool", true);
    Object.assign(driver, {
      context: poolOccupiedContext,
      pages: new Map([["b1-pool-occ:show-later", page]]),
    });

    const input = validateTask({
      movieName: "Upcoming Film",
      targetDate: show.date,
      requiredSeats: 2,
      allowedRows: ["E"],
      targetSeats: ["E5", "E6", "E7"],
      exactSeatsOnly: true,
      autoReserve: true,
      mode: "monitor",
    });

    const result = await driver.reserve(
      "b1-pool-occ",
      show,
      input,
      new AbortController().signal,
    );

    expect(result.status).toBe("awaiting_payment");
    expect([...result.selectedSeats].sort()).toEqual(["E5", "E6"]);
    expect(fixture.state.checkoutVisits).toBe(1);
    expect([...fixture.state.lastCheckoutSeats].sort()).toEqual(["E5", "E6"]);
  } finally {
    await poolOccupiedContext.close();
  }

  // 1b. Candidate pool ["E5", "E6", "E7"] for requiredSeats: 2 when ALL 3 are free -> picks strictly 2 seats (never 3)
  const poolFreeContext = await browser.newContext();
  try {
    const fixture = createCineplexPageFixture({
      showId: "show-later",
      initiallyOpen: true,
      rows: ["D", "E", "F"],
      seatsPerRow: 10,
      rerenderOnClick: true,
    });
    await fixture.attach(poolFreeContext);
    const page = await poolFreeContext.newPage();
    await page.goto(fixture.bookingUrl);

    const driver = new BrowserDriver(".bot-test-data/unused-b1-free", true);
    Object.assign(driver, {
      context: poolFreeContext,
      pages: new Map([["b1-pool-free:show-later", page]]),
    });

    const input = validateTask({
      movieName: "Upcoming Film",
      targetDate: show.date,
      requiredSeats: 2,
      allowedRows: ["E"],
      targetSeats: ["E5", "E6", "E7"],
      exactSeatsOnly: true,
      autoReserve: true,
      mode: "monitor",
    });

    const result = await driver.reserve(
      "b1-pool-free",
      show,
      input,
      new AbortController().signal,
    );

    expect(result.status).toBe("awaiting_payment");
    expect(result.selectedSeats).toHaveLength(2);
    expect(
      result.selectedSeats.every((seat) => ["E5", "E6", "E7"].includes(seat)),
    ).toBe(true);
    expect(fixture.state.checkoutVisits).toBe(1);
    expect(fixture.state.lastCheckoutSeats).toHaveLength(2);
  } finally {
    await poolFreeContext.close();
  }

  // 2. Undersized targetSeats: ["E5"] with requiredSeats: 2, exactSeatsOnly: false -> falls back to 2 contiguous seats (never 1)
  const partialContext = await browser.newContext();
  try {
    const fixture = createCineplexPageFixture({
      showId: "show-later",
      initiallyOpen: true,
      rows: ["D", "E", "F"],
      seatsPerRow: 10,
      rerenderOnClick: true,
    });
    await fixture.attach(partialContext);
    const page = await partialContext.newPage();
    await page.goto(fixture.bookingUrl);

    const driver = new BrowserDriver(".bot-test-data/unused-b1-partial", true);
    Object.assign(driver, {
      context: partialContext,
      pages: new Map([["b1-partial:show-later", page]]),
    });

    const input = validateTask({
      movieName: "Upcoming Film",
      targetDate: show.date,
      requiredSeats: 2,
      allowedRows: ["E"],
      targetSeats: ["E5"],
      exactSeatsOnly: false,
      autoReserve: true,
      mode: "monitor",
    });

    const result = await driver.reserve(
      "b1-partial",
      show,
      input,
      new AbortController().signal,
    );

    expect(result.status).toBe("awaiting_payment");
    expect(result.selectedSeats).toHaveLength(2);
    expect(result.selectedSeats).toContain("E5");
    const nums = result.selectedSeats
      .map((label) => {
        expect(label.startsWith("E")).toBe(true);
        return Number(label.slice(1));
      })
      .sort((a, b) => a - b);
    expect(nums[1] - nums[0]).toBe(1);
    expect(fixture.state.checkoutVisits).toBe(1);
    expect([...fixture.state.lastCheckoutSeats].sort()).toEqual(
      [...result.selectedSeats].sort(),
    );
  } finally {
    await partialContext.close();
  }
});

test("[B2] open show with initially occupied exact seats uses refreshPage cleanly until free without premature dropDetectedAt", async ({
  page,
  browser,
}) => {
  test.setTimeout(35_000);
  const stack = await startIsolatedStack(browser, {
    pageOptions: {
      showId: "show-open",
      initiallyOpen: true,
      rows: ["D", "E", "F"],
      seatsPerRow: 10,
      occupiedSeatsUntilRefresh: {
        seats: ["E5", "E6"],
        freeAfterRefresh: 4,
      },
      rerenderOnClick: true,
    },
  });

  let prematureDropDetectedAt = false;
  let prematureCheckout = false;
  let sawDomGateRefreshing = false;
  const unsubscribe = stack.runner.subscribe(() => {
    const task = stack.runner.snapshot().tasks[0];
    if (!task) return;
    if (stack.pageFixture.state.loads < 4) {
      if (task.dropDetectedAt) prematureDropDetectedAt = true;
      if (stack.pageFixture.state.checkoutVisits > 0) prematureCheckout = true;
      if (
        (task.pageRefreshCount ?? 0) >= 1 &&
        task.pageRefreshState === "refreshing"
      ) {
        sawDomGateRefreshing = true;
      }
    }
  });

  try {
    const created = await page.request.post(`${stack.baseUrl}/api/tasks`, {
      headers: { "X-Ticket-Bot": "dashboard" },
      data: {
        movieName: "Running Film",
        targetMovieId: "movie-running",
        targetShowId: "show-open",
        targetDate: stack.date,
        requiredSeats: 2,
        targetSeats: ["E5", "E6"],
        exactSeatsOnly: true,
        refreshBrowserPage: true,
        mode: "monitor",
        source: "live",
        intervalSeconds: 1,
        locationIds: ["bashundhara"],
        allowedRows: ["E"],
        preferredTimes: [],
        autoReserve: true,
      },
    });
    expect(created.status()).toBe(201);
    const task = await created.json();

    await expect
      .poll(
        () =>
          stack.runner.snapshot().tasks.find((t) => t.id === task.id)?.status,
        {
          timeout: 20_000,
          message:
            "Task should wait cleanly via refreshPage until E5, E6 free up on refresh 4 then acquire immediately",
        },
      )
      .toBe("awaiting_payment");

    const finalTask = stack.runner
      .snapshot()
      .tasks.find((t) => t.id === task.id);
    expect(prematureDropDetectedAt).toBe(false);
    expect(prematureCheckout).toBe(false);
    expect(sawDomGateRefreshing).toBe(true);
    expect(finalTask?.pageRefreshCount ?? 0).toBeGreaterThanOrEqual(4);
    expect(finalTask?.dropDetectedAt).toBeTruthy();
    expect(stack.pageFixture.state.checkoutVisits).toBe(1);
    expect([...stack.pageFixture.state.lastCheckoutSeats].sort()).toEqual([
      "E5",
      "E6",
    ]);
  } finally {
    unsubscribe();
    await stack.cleanup();
  }
});

test("[B3] stopping during warming (pageRefreshCount === 0) and aborting mid-newPage leak zero watch tabs", async ({
  page,
  browser,
}) => {
  test.setTimeout(30_000);
  const stack = await startIsolatedStack(browser, {
    pageOptions: {
      initiallyOpen: false,
    },
  });

  let markWarmingHit!: () => void;
  const warmingHit = new Promise<void>((res) => {
    markWarmingHit = res;
  });
  let releaseFirstLoad!: () => void;
  const firstLoadGate = new Promise<void>((res) => {
    releaseFirstLoad = res;
  });
  let interceptedFirst = false;

  // LIFO route runs before pageFixture.attach to pause the initial page.goto right during "warming"
  await stack.cinemaContext.route(
    "https://kichole.com/shows/show-later/seats*",
    async (route) => {
      if (!interceptedFirst) {
        interceptedFirst = true;
        markWarmingHit();
        await Promise.race([
          firstLoadGate,
          new Promise<void>((res) => setTimeout(res, 8000)),
        ]);
        await route.abort().catch(() => {});
        return;
      }
      await route.fallback();
    },
  );

  try {
    const created = await page.request.post(`${stack.baseUrl}/api/tasks`, {
      headers: { "X-Ticket-Bot": "dashboard" },
      data: {
        movieName: "Upcoming Film",
        targetMovieId: "movie-upcoming",
        targetShowId: "show-later",
        targetDate: stack.date,
        requiredSeats: 2,
        targetSeats: ["E5", "E6"],
        exactSeatsOnly: true,
        refreshBrowserPage: true,
        mode: "monitor",
        source: "live",
        intervalSeconds: 1,
        locationIds: ["sony-square"],
        allowedRows: ["E"],
        preferredTimes: [],
        autoReserve: true,
      },
    });
    expect(created.status()).toBe(201);
    const task = await created.json();

    await warmingHit;
    const mid = stack.runner.snapshot().tasks.find((t) => t.id === task.id);
    expect(mid?.pageRefreshState).toBe("warming");
    expect(mid?.pageRefreshCount).toBe(0);
    expect(stack.cinemaContext.pages().length).toBe(1);

    const stopped = await page.request.post(
      `${stack.baseUrl}/api/tasks/${task.id}/stop`,
      {
        headers: { "X-Ticket-Bot": "dashboard" },
        data: {},
      },
    );
    expect(stopped.status()).toBe(200);
    releaseFirstLoad();

    await expect
      .poll(() => stack.cinemaContext.pages().length, {
        timeout: 5_000,
        message: "Warming watch tab must be closed immediately on stop()",
      })
      .toBe(0);

    const after = stack.runner.snapshot().tasks.find((t) => t.id === task.id);
    expect(after?.status).toBe("stopped");
    expect(after?.pageRefreshCount).toBe(0);
    expect(stack.pageFixture.state.checkoutVisits).toBe(0);
  } finally {
    releaseFirstLoad();
    await stack.cleanup();
  }

  // Also verify direct abort while context.newPage() is in flight closes the created tab cleanly
  const abortContext = await browser.newContext();
  try {
    const controller = new AbortController();
    const origNewPage = abortContext.newPage.bind(abortContext);
    const wrappedContext = Object.create(abortContext) as typeof abortContext;
    wrappedContext.newPage = async () => {
      const p = await origNewPage();
      controller.abort(new Error("Aborted mid-newPage"));
      return p;
    };

    const driver = new BrowserDriver(".bot-test-data/unused-b3-abort", true);
    Object.assign(driver, { context: wrappedContext });

    const input = validateTask({
      movieName: "Upcoming Film",
      targetDate: futureDate(),
      requiredSeats: 2,
      targetSeats: ["E5", "E6"],
      exactSeatsOnly: true,
      mode: "monitor",
    });

    await expect(
      driver.refreshPage(
        "b3-abort",
        "https://kichole.com/shows/show-later/seats?tenant=star-cineplex",
        input,
        controller.signal,
      ),
    ).rejects.toThrow();

    expect(abortContext.pages().length).toBe(0);
  } finally {
    await abortContext.close();
  }
});

test("[B4] POST /api/settings/browser rejects changes during active monitoring with refreshBrowserPage and close() + reconnect preserves onDisconnect", async ({
  page,
  browser,
}) => {
  test.setTimeout(35_000);
  const stack = await startIsolatedStack(browser, {
    includeSettings: true,
    pageOptions: {
      initiallyOpen: false,
    },
  });

  try {
    const created = await page.request.post(`${stack.baseUrl}/api/tasks`, {
      headers: { "X-Ticket-Bot": "dashboard" },
      data: {
        movieName: "Upcoming Film",
        targetMovieId: "movie-upcoming",
        targetShowId: "show-later",
        targetDate: stack.date,
        requiredSeats: 2,
        targetSeats: ["E5", "E6"],
        exactSeatsOnly: true,
        refreshBrowserPage: true,
        mode: "monitor",
        source: "live",
        intervalSeconds: 3,
        locationIds: ["sony-square"],
        allowedRows: ["E"],
        preferredTimes: [],
        autoReserve: true,
      },
    });
    expect(created.status()).toBe(201);
    const task = await created.json();

    // Wait until task has completed a tick and is resting in "monitoring"
    await expect
      .poll(
        () =>
          stack.runner.snapshot().tasks.find((t) => t.id === task.id)?.status,
        { timeout: 10_000 },
      )
      .toBe("monitoring");

    const blocked = await page.request.post(
      `${stack.baseUrl}/api/settings/browser`,
      {
        headers: { "X-Ticket-Bot": "dashboard" },
        data: { endpoint: "http://127.0.0.1:9223" },
      },
    );
    expect(blocked.status()).toBe(409);
    const blockedBody = await blocked.json();
    expect(blockedBody.error).toContain("Stop active seat searches");

    // Stopping the task allows browser settings update cleanly
    const stopped = await page.request.post(
      `${stack.baseUrl}/api/tasks/${task.id}/stop`,
      {
        headers: { "X-Ticket-Bot": "dashboard" },
        data: {},
      },
    );
    expect(stopped.status()).toBe(200);

    const allowed = await page.request.post(
      `${stack.baseUrl}/api/settings/browser`,
      {
        headers: { "X-Ticket-Bot": "dashboard" },
        data: { endpoint: "http://127.0.0.1:9223" },
      },
    );
    expect(allowed.status()).toBe(200);
    expect(await allowed.json()).toEqual({ endpoint: "http://127.0.0.1:9223" });
  } finally {
    await stack.cleanup();
  }

  // Verify BrowserDriver.close() + reconnect preserves external disconnect propagation to onDisconnect
  const ctx1 = await browser.newContext();
  const ctx2 = await browser.newContext();
  try {
    const page1 = await ctx1.newPage();
    await ctx1.route("https://kichole.com/**", (route) =>
      route.fulfill({ status: 200, contentType: "text/html", body: "<h1>1</h1>" }),
    );
    await page1.goto("https://kichole.com/?tenant=star-cineplex");

    const page2 = await ctx2.newPage();
    await ctx2.route("https://kichole.com/**", (route) =>
      route.fulfill({ status: 200, contentType: "text/html", body: "<h1>2</h1>" }),
    );
    await page2.goto("https://kichole.com/?tenant=star-cineplex");

    const listeners = new Set<() => void>();
    let connected = false;
    let connectCalls = 0;
    const mockConnection = {
      onDisconnect(listener: () => void) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      isConnected() {
        return connected;
      },
      async connect() {
        connectCalls++;
        connected = true;
        return connectCalls === 1 ? ctx1 : ctx2;
      },
      async openRegular() {
        return this.connect();
      },
      async disconnect() {
        connected = false;
      },
    };

    const driver = new BrowserDriver(".bot-test-data/unused-b4-conn", true, {
      connection: mockConnection as unknown as BrowserConnection,
    });

    let disconnectEvents = 0;
    driver.onDisconnect(() => {
      disconnectEvents++;
    });

    // Initial connect
    await driver.openSession(true);
    expect(driver.status().connected).toBe(true);

    // Settings-style close() followed by reconnect
    await driver.close();
    expect(driver.status().connected).toBe(false);

    await driver.openSession(true);
    expect(driver.status().connected).toBe(true);

    // External browser disconnect MUST still fire onDisconnect!
    connected = false;
    for (const listener of [...listeners]) listener();

    expect(disconnectEvents).toBe(1);
    expect(driver.status().connected).toBe(false);
  } finally {
    await ctx1.close().catch(() => {});
    await ctx2.close().catch(() => {});
  }
});

test("[W1] SVG seat elements with hyphenated seat-booked and seat-selected classes are read, avoided, clicked, and verified cleanly", async ({
  browser,
}) => {
  const show: Showtime = {
    id: "show-later",
    movie: { id: "movie-upcoming", title: "Upcoming Film" },
    cinema: { id: "star-cineplex", name: "Sony Square", location: "Mirpur" },
    hall: { id: "hall-two", name: "VIP Hall", screenType: "2d", capacity: 30 },
    date: futureDate(),
    time: "20:00",
    screenType: "2d",
    price: 500,
    currency: "BDT",
    availableSeats: 20,
    totalSeats: 30,
    bookingUrl:
      "https://kichole.com/shows/show-later/seats?tenant=star-cineplex",
  };

  const svgContext = await browser.newContext();
  try {
    const fixture = createCineplexPageFixture({
      showId: "show-later",
      initiallyOpen: true,
      rows: ["D", "E", "F"],
      seatsPerRow: 10,
      occupiedSeats: ["E4", "E7"],
      useSvgSeats: true,
      rerenderOnClick: true,
    });
    await fixture.attach(svgContext);
    const page = await svgContext.newPage();
    await page.goto(fixture.bookingUrl);

    // Confirm fixture genuinely rendered SVG <g> elements with hyphenated classes
    await expect(page.locator('svg g.seat-booked[data-seat="E4"]')).toBeVisible();
    await expect(page.locator('svg g.seat-available[data-seat="E5"]')).toBeVisible();

    const driver = new BrowserDriver(".bot-test-data/unused-w1-svg", true);
    Object.assign(driver, {
      context: svgContext,
      pages: new Map([["w1-svg:show-later", page]]),
    });

    const input = validateTask({
      movieName: "Upcoming Film",
      targetDate: show.date,
      requiredSeats: 2,
      allowedRows: ["E"],
      targetSeats: ["E4", "E5", "E6", "E7"],
      exactSeatsOnly: true,
      autoReserve: true,
      mode: "monitor",
    });

    const result = await driver.reserve(
      "w1-svg",
      show,
      input,
      new AbortController().signal,
    );

    expect(result.status).toBe("awaiting_payment");
    expect([...result.selectedSeats].sort()).toEqual(["E5", "E6"]);
    expect(fixture.state.checkoutVisits).toBe(1);
    expect([...fixture.state.lastCheckoutSeats].sort()).toEqual(["E5", "E6"]);
  } finally {
    await svgContext.close();
  }
});

test("[W4/W7] UI disables exactSeatsOnly with 0 seats, wires hall tier & showtime without clutter, and renders 16-column seat picker cleanly on desktop & mobile", async ({
  page,
}) => {
  await page.goto("/");
  await page.getByRole("button", { name: "New mission", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();

  // Streamlined UI: removed cluttered inputs are absent; Hall Tier + Showtime + E->F->G fallback are primary
  await expect(dialog.getByTestId("preferred-hall-input")).toHaveCount(0);
  await expect(dialog.getByTestId("preferred-showtime-input")).toHaveCount(0);
  await expect(dialog.getByTestId("hall-tier-select")).toBeVisible();
  await expect(dialog).toContainText(/F → G/);

  // Star Cineplex 10-seat per-booking warning appears for > 10 seats in live mode
  await expect(dialog.getByTestId("seat-limit-warning")).toHaveCount(0);
  await dialog.getByLabel("Number of seats", { exact: true }).fill("14");
  await expect(dialog.getByTestId("seat-limit-warning")).toBeVisible();
  await expect(dialog.getByTestId("seat-limit-warning")).toContainText(
    "10 seats per online booking",
  );
  await dialog.getByLabel("Number of seats", { exact: true }).fill("2");
  await expect(dialog.getByTestId("seat-limit-warning")).toHaveCount(0);

  // W4: Exact seats only is disabled when 0 target seats are selected
  const exactToggle = dialog.getByTestId("exact-seats-only-toggle");
  await expect(exactToggle).toBeDisabled();
  await expect(exactToggle).not.toBeChecked();
  await expect(
    dialog.getByText(
      "Select at least 1 exact seat above to enable strict exact-only mode.",
    ),
  ).toBeVisible();

  // W7: Column 16 renders and is interactive
  const cellE15 = dialog.getByTestId("seat-picker-cell-E15");
  const cellE16 = dialog.getByTestId("seat-picker-cell-E16");
  await expect(cellE16).toBeVisible();
  await cellE15.click();
  await cellE16.click();
  await expect(dialog.getByTestId("target-seats-input")).toHaveValue("E15, E16");

  // Once seats are selected, exact-seats-only becomes enabled; clearing disables & unchecks it
  await expect(exactToggle).toBeEnabled();
  await exactToggle.check();
  await expect(exactToggle).toBeChecked();
  await dialog.getByRole("button", { name: "Clear seats", exact: true }).click();
  await expect(exactToggle).toBeDisabled();
  await expect(exactToggle).not.toBeChecked();

  // Re-select E15 & E16, enable strict mode, and select Hall Tier + Showtime
  await cellE15.click();
  await cellE16.click();
  await exactToggle.check();
  await dialog.getByLabel("Movie name").fill("Upcoming Film");
  await dialog.getByRole("button", { name: /Monitor a drop/ }).click();
  await dialog.getByTestId("hall-tier-select").selectOption("vip");
  await dialog.getByRole("button", { name: "Any time", exact: true }).click();
  await dialog.getByRole("button", { name: /Evening/ }).click();

  await page.screenshot({
    path: screenshotPath("simplified-booking-ui.png"),
    fullPage: true,
  });

  let submitted: Record<string, unknown> | undefined;
  await page.route("**/api/tasks", async (route) => {
    submitted = route.request().postDataJSON();
    await route.fulfill({
      status: 400,
      json: { error: "Intercepted W4/W7 payload verification." },
    });
  });

  await dialog
    .getByRole("button", { name: "Start monitoring", exact: true })
    .click();
  await expect(dialog.getByRole("alert")).toContainText(
    "Intercepted W4/W7 payload verification.",
  );
  expect(submitted).toMatchObject({
    movieName: "Upcoming Film",
    requiredSeats: 2,
    targetSeats: ["E15", "E16"],
    exactSeatsOnly: true,
    preferredCategory: "vip",
    preferredTimes: ["evening"],
    rowPreference: "center",
    strategy: "best",
    mode: "monitor",
    refreshBrowserPage: true,
  });

  // Also verify backend contract rejects exactSeatsOnly: true with empty targetSeats
  const badRes = await page.request.post("/api/tasks", {
    headers: { "X-Ticket-Bot": "dashboard" },
    data: {
      movieName: "Upcoming Film",
      targetDate: futureDate(),
      requiredSeats: 2,
      exactSeatsOnly: true,
      mode: "monitor",
      source: "live",
    },
  });
  expect(badRes.status()).toBe(400);
  expect((await badRes.json()).error).toContain(
    "Exact seats only requires at least one target seat",
  );

  // Mobile 390px overflow check with 16-column seat picker open
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(dialog.getByTestId("seat-picker-cell-E16")).toBeAttached();
  const noOverflow = await page.evaluate(
    () => document.documentElement.scrollWidth <= window.innerWidth,
  );
  expect(noOverflow).toBe(true);
});

test("Dashboard Missions view shows pre-flight drop-readiness warnings and jumps to Cinema Settings", async ({
  page,
  request,
}) => {
  const inventory = await (await request.get("/api/live")).json();
  const baseSnapshot = await (await request.get("/api/state")).json();
  const targetDate = futureDate();

  const makeLiveMonitor = (id: string, movieName: string, seats: number) => ({
    id,
    status: "monitoring",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    checks: 1,
    input: {
      movieName,
      targetDate,
      requiredSeats: seats,
      mode: "monitor",
      source: "live",
      intervalSeconds: 2,
      allowedRows: ["E", "F"],
      preferredTimes: [],
      locationIds: ["bashundhara"],
      preferredCategory: "any",
      rowPreference: "center",
      strategy: "best",
      keepTogether: true,
      autoReserve: true,
      refreshBrowserPage: true,
    },
    results: [],
    logs: [],
  });

  const warningSnapshot = {
    ...baseSnapshot,
    seq: (baseSnapshot.seq ?? 0) + 1,
    browser: { connected: false, pages: 0, headless: false },
    tasks: [
      makeLiveMonitor("readiness-1", "Avengers: Doomsday", 6),
      makeLiveMonitor("readiness-2", "Avengers: Doomsday", 6),
    ],
  };

  await page.route("**/api/live", (route) => route.fulfill({ json: inventory }));
  await page.route("**/api/settings", (route) =>
    route.fulfill({
      json: {
        browser: { endpoint: "http://127.0.0.1:9222" },
        credentials: {
          configured: false,
          email: "",
          remembered: false,
          canRemember: false,
        },
      },
    }),
  );
  await page.route("**/api/state", (route) =>
    route.fulfill({ json: warningSnapshot }),
  );
  await page.route("**/api/events", (route) =>
    route.fulfill({
      contentType: "text/event-stream",
      body: `event: snapshot\ndata: ${JSON.stringify(warningSnapshot)}\n\n`,
    }),
  );

  await page.goto("/");
  await page.getByTestId("nav-tasks").click();

  const banner = page.getByTestId("drop-readiness-banner");
  await expect(banner).toBeVisible();
  await expect(
    banner.getByTestId("readiness-warning-browser-disconnected"),
  ).toContainText("Cinema browser is not connected yet");
  await expect(
    banner.getByTestId("readiness-warning-high-seat-count"),
  ).toContainText("12 seats across 2 missions");
  await expect(
    banner.getByTestId("readiness-warning-credentials-missing"),
  ).toContainText("No saved Cineplex login configured");

  // Quick button jumps directly to Cinema Settings
  await banner.getByTestId("readiness-open-settings-btn").click();
  await expect(
    page.getByRole("heading", { name: "Your cinema browser" }),
  ).toBeVisible();
});

test("stale pre-selected stray seat is auto-cleared before locking exact target seats", async ({
  browser,
}) => {
  const show: Showtime = {
    id: "show-stale-clear",
    movie: { id: "movie-upcoming", title: "Upcoming Film" },
    cinema: { id: "star-cineplex", name: "Sony Square", location: "Mirpur" },
    hall: { id: "hall-two", name: "VIP Hall", screenType: "2d", capacity: 30 },
    date: futureDate(),
    time: "20:00",
    screenType: "2d",
    price: 500,
    currency: "BDT",
    availableSeats: 25,
    totalSeats: 30,
    bookingUrl:
      "https://kichole.com/shows/show-stale-clear/seats?tenant=star-cineplex",
  };

  const context = await browser.newContext();
  try {
    const fixture = createCineplexPageFixture({
      showId: "show-stale-clear",
      initiallyOpen: true,
      rows: ["D", "E", "F"],
      seatsPerRow: 10,
      occupiedSeats: ["E4", "E7"],
    });
    await fixture.attach(context);
    const page = await context.newPage();
    await page.goto(fixture.bookingUrl);

    // Pre-select a stray seat D1 simulating leftover selection before the drop
    const straySeat = page.locator('[data-seat-label="D1"]');
    await expect(straySeat).toBeVisible();
    await straySeat.click();
    await expect(straySeat).toHaveAttribute("aria-selected", "true");

    const driver = new BrowserDriver(
      ".bot-test-data/unused-stale-clear-e2e",
      true,
    );
    Object.assign(driver, {
      context,
      pages: new Map([["stale-clear-e2e:show-stale-clear", page]]),
    });

    const input = validateTask({
      movieName: "Upcoming Film",
      targetDate: show.date,
      requiredSeats: 2,
      allowedRows: ["E"],
      targetSeats: ["E5", "E6"],
      exactSeatsOnly: true,
      autoReserve: true,
      mode: "monitor",
    });

    const result = await driver.reserve(
      "stale-clear-e2e",
      show,
      input,
      new AbortController().signal,
    );

    expect(fixture.state.loads).toBe(1);
    expect(result.status).toBe("awaiting_payment");
    expect([...result.selectedSeats].sort()).toEqual(["E5", "E6"]);
    expect(fixture.state.checkoutVisits).toBe(1);
    expect([...fixture.state.lastCheckoutSeats].sort()).toEqual(["E5", "E6"]);
  } finally {
    await context.close();
  }
});

test("multi-show failover automatically locks contiguous seats on Show #2 when Show #1 live DOM is fragmented", async ({
  browser,
}) => {
  await mkdir(".bot-test-data", { recursive: true });
  const dataDir = await mkdtemp(resolve(".bot-test-data", "failover-e2e-"));
  const date = futureDate();
  const invFixture = inventoryFixture(date);

  // Ensure Show #1 (cheaper IMAX) ranks #1 over Show #2 (2D) in static discovery
  invFixture.shows[0].availableSeats = 20;
  invFixture.shows[0].format = "IMAX";
  invFixture.shows[0].pricing = [{ category: "premium", price: 40000 }];
  invFixture.shows[0].priceRange = { minPaisa: 40000, maxPaisa: 40000 };
  invFixture.shows.push({
    ...invFixture.shows[0],
    id: "show-open-backup",
    hallId: "hall-two",
    seatMapId: "map-two",
    time: "16:00",
    format: "2D",
    pricing: [{ category: "premium", price: 65000 }],
    priceRange: { minPaisa: 65000, maxPaisa: 65000 },
    availableSeats: 20,
    status: "Selling",
    effectiveSalesChannel: "Both",
  });

  const fragmentedOccupied = [
    "D2",
    "D4",
    "D6",
    "D8",
    "D10",
    "E2",
    "E4",
    "E6",
    "E8",
    "E10",
    "F2",
    "F4",
    "F6",
    "F8",
    "F10",
  ];
  const show1Fixture = createCineplexPageFixture({
    showId: "show-open",
    initiallyOpen: true,
    rows: ["D", "E", "F"],
    seatsPerRow: 10,
    occupiedSeats: fragmentedOccupied,
  });
  const show2Fixture = createCineplexPageFixture({
    showId: "show-open-backup",
    initiallyOpen: true,
    rows: ["D", "E", "F"],
    seatsPerRow: 10,
    occupiedSeats: [],
  });

  const visitedShows: string[] = [];
  let checkoutSeats: string[] = [];
  let checkoutCount = 0;

  const cinemaContext = await browser.newContext();
  await cinemaContext.route("https://kichole.com/**", async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.startsWith("/checkout")) {
      checkoutCount++;
      checkoutSeats = (url.searchParams.get("seats") || "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      await route.fulfill({
        status: 200,
        contentType: "text/html",
        body: show2Fixture.renderCheckoutHtml(checkoutSeats),
      });
      return;
    }
    if (url.pathname.includes("/shows/show-open-backup/seats")) {
      visitedShows.push("show-open-backup");
      await route.fulfill({
        status: 200,
        contentType: "text/html",
        body: show2Fixture.renderSeatMapHtml(),
      });
      return;
    }
    if (url.pathname.includes("/shows/show-open/seats")) {
      visitedShows.push("show-open");
      await route.fulfill({
        status: 200,
        contentType: "text/html",
        body: show1Fixture.renderSeatMapHtml(),
      });
      return;
    }
    await route.fulfill({ status: 404, contentType: "text/html", body: "Not found" });
  });

  const inventory = new LiveInventoryService(invFixture.fetcher);
  await inventory.refresh();
  const driver = new BrowserDriver(resolve(dataDir, "unused-profile"), true);
  Object.assign(driver, { context: cinemaContext });
  const runner = new BotRunner(
    new TaskStore(resolve(dataDir, "tasks.json")),
    new DiscoveryService(new LiveStarCineplexAdapter(inventory)),
    driver,
  );
  await runner.init();

  try {
    const created = await runner.create({
      movieName: "Running Film",
      targetDate: date,
      requiredSeats: 3,
      mode: "instant",
      source: "live",
      allowedRows: ["E"],
      preferredTimes: [],
      locationIds: ["bashundhara"],
      keepTogether: true,
      autoReserve: true,
    });

    await expect
      .poll(() => runner.get(created.id).status, { timeout: 15_000 })
      .toBe("awaiting_payment");

    const finalTask = runner.get(created.id);
    expect(visitedShows).toContain("show-open");
    expect(visitedShows).toContain("show-open-backup");
    expect(finalTask.results[0]?.showtime.id).toBe("show-open-backup");
    expect(finalTask.results[0]?.handoff?.status).toBe("awaiting_payment");
    expect(finalTask.results[0]?.handoff?.selectedSeats).toHaveLength(3);
    expect(
      finalTask.results[0]?.handoff?.selectedSeats.every((s) =>
        s.startsWith("E"),
      ),
    ).toBe(true);
    expect(checkoutCount).toBe(1);
    expect(checkoutSeats).toHaveLength(3);
  } finally {
    await inventory.stop();
    await runner.shutdown();
    await cinemaContext.close().catch(() => {});
    if (dataDir.startsWith(resolve(".bot-test-data") + sep)) {
      await rm(dataDir, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 100,
      }).catch(() => {});
    }
  }
});
