import { test, expect } from "@playwright/test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { resolve, sep } from "node:path";
import { BrowserDriver } from "../../bot/src/browser";
import { DiscoveryService } from "../../bot/src/discovery";
import { LiveStarCineplexAdapter } from "../../bot/src/live-adapter";
import { LiveInventoryService } from "../../bot/src/live-inventory";
import { BotRunner } from "../../bot/src/runner";
import { createBotServer } from "../../bot/src/server";
import { TaskStore } from "../../bot/src/store";
import {
  createCineplexPageFixture,
  inventoryFixture,
} from "../../bot/src/testing/live-fixture";

const futureDate = () =>
  new Date(Date.now() + 30 * 3600_000).toISOString().slice(0, 10);

test("zero-refresh virtual queue holds slot with 0 reloads, displays In Cineplex Queue in Dashboard, and instantly locks E5 & E6 upon forward", async ({
  browser,
  page,
}) => {
  test.setTimeout(45_000);
  await mkdir(".bot-test-data", { recursive: true });
  const dataDir = await mkdtemp(resolve(".bot-test-data", "queue-e2e-"));
  const date = futureDate();
  const invFixture = inventoryFixture(date);
  invFixture.shows[0].availableSeats = 20;

  const seatFixture = createCineplexPageFixture({
    showId: "show-open",
    initiallyOpen: true,
    rows: ["D", "E", "F"],
    seatsPerRow: 10,
    occupiedSeats: ["E4", "E7"],
  });

  let queueLoads = 0;
  let seatMapLoads = 0;
  let checkoutSeats: string[] = [];

  const cinemaContext = await browser.newContext();
  await cinemaContext.route("https://kichole.com/**", async (route) => {
    const url = new URL(route.request().url());

    if (url.pathname.startsWith("/checkout")) {
      checkoutSeats = (url.searchParams.get("seats") || "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      await route.fulfill({
        status: 200,
        contentType: "text/html",
        body: seatFixture.renderCheckoutHtml(checkoutSeats),
      });
      return;
    }

    if (url.pathname.startsWith("/queue")) {
      queueLoads++;
      await route.fulfill({
        status: 200,
        contentType: "text/html",
        body: `<!doctype html>
<html>
  <body>
    <main data-testid="waiting-room">
      <h1>You are in the queue — do not refresh</h1>
      <p>Keep this page open. You will go to the seat map automatically when it is your turn.</p>
      <div data-testid="waiting-room-position">Position 42 · Up to about 2 minutes</div>
    </main>
    <script>
      setTimeout(() => {
        window.location.href = "/shows/show-open/seats?tenant=star-cineplex&admitted=1";
      }, 2200);
    </script>
  </body>
</html>`,
      });
      return;
    }

    if (url.pathname.includes("/shows/show-open/seats")) {
      if (url.searchParams.get("admitted") !== "1") {
        await route.fulfill({
          status: 200,
          contentType: "text/html",
          body: `<!doctype html><html><body><p>Entering queue…</p><script>window.location.replace("/queue?show=show-open");</script></body></html>`,
        });
        return;
      }
      seatMapLoads++;
      await route.fulfill({
        status: 200,
        contentType: "text/html",
        body: seatFixture.renderSeatMapHtml(),
      });
      return;
    }

    await route.fulfill({ status: 404, contentType: "text/html", body: "Not found" });
  });

  const inventory = new LiveInventoryService(invFixture.fetcher);
  await inventory.refresh();

  const driver = new BrowserDriver(resolve(dataDir, "unused-profile"), true, {
    queueWaitTimeoutMs: 20_000,
  });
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
  });
  await new Promise<void>((done, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => done());
  });
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Missing port");
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    await page.goto(baseUrl);

    const created = await runner.create({
      movieName: "Running Film",
      targetDate: date,
      requiredSeats: 2,
      mode: "monitor",
      source: "live",
      intervalSeconds: 1,
      allowedRows: ["E"],
      preferredTimes: [],
      locationIds: ["bashundhara"],
      targetSeats: ["E5", "E6"],
      exactSeatsOnly: true,
      refreshBrowserPage: true,
      autoReserve: true,
    });

    // Wait for backend task to enter in_queue and Dashboard to render the live In Cineplex Queue badge
    await expect
      .poll(() => runner.get(created.id).pageRefreshState, { timeout: 10_000 })
      .toBe("in_queue");

    const queueBadge = page.getByTestId(`task-queue-badge-${created.id}`);
    await expect(queueBadge).toBeVisible({ timeout: 5_000 });
    await expect(queueBadge).toContainText("In Cineplex Queue");

    // Open Mission Detail while in queue or right as it transitions, then wait for automatic seat lock
    await expect
      .poll(() => runner.get(created.id).status, { timeout: 15_000 })
      .toBe("awaiting_payment");

    const finalTask = runner.get(created.id);
    expect(queueLoads).toBe(1);
    expect(seatMapLoads).toBe(1);
    expect(finalTask.results[0]?.handoff?.status).toBe("awaiting_payment");
    expect([...(finalTask.results[0]?.handoff?.selectedSeats || [])].sort()).toEqual([
      "E5",
      "E6",
    ]);
    expect([...checkoutSeats].sort()).toEqual(["E5", "E6"]);
  } finally {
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
  }
});

test("TaskForm Showtime + Hall No selectors persist preferredShowtime & preferredHall and render visibly on Mission Detail & Mission card", async ({
  browser,
  page,
}) => {
  await mkdir(".bot-test-data", { recursive: true });
  const dataDir = await mkdtemp(resolve(".bot-test-data", "showtime-hall-e2e-"));
  const date = futureDate();
  const invFixture = inventoryFixture(date);

  const inventory = new LiveInventoryService(invFixture.fetcher);
  await inventory.refresh();

  const cinemaContext = await browser.newContext();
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
  });
  await new Promise<void>((done, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => done());
  });
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Missing port");
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    await page.goto(baseUrl);
    await page.getByRole("button", { name: "New mission", exact: true }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();

    await dialog.getByLabel("Movie name").fill("Upcoming Film");
    await dialog.getByLabel("Show date").fill(date);

    // Pick published showtime (20:00 · VIP Hall) -> auto-syncs Hall selector & loads real seat map
    const showtimeSelect = dialog.getByTestId("showtime-select");
    await expect(showtimeSelect).toBeVisible();
    const showOption = await showtimeSelect.locator("option").evaluateAll((opts) => {
      const match = opts.find((opt) => (opt.textContent || "").includes("20:00"));
      return match ? (match as HTMLOptionElement).value : "";
    });
    expect(showOption).toBe("show:show-later");
    await showtimeSelect.selectOption(showOption);

    await expect(dialog.getByTestId("real-seat-map")).toHaveAttribute(
      "data-seat-map-id",
      "map-two",
    );
    await dialog.getByTestId("seat-picker-cell-E5").click();
    await dialog.getByTestId("seat-picker-cell-E6").click();
    await dialog.getByTestId("task-submit-btn").click();

    // Mission Detail displays Hall and Showtime cleanly
    await expect(page.getByTestId("mission-spec-hall")).toContainText("VIP Hall");
    await expect(page.getByTestId("mission-spec-showtime")).toContainText("20:00");

    const tasks = runner.snapshot().tasks;
    expect(tasks).toHaveLength(1);
    expect(tasks[0].input.preferredShowtime).toBe("20:00");
    expect(tasks[0].input.preferredHall).toBe("VIP Hall");

    // Navigate back to Missions list and verify Showtime + Hall No appear on the mission card
    await page.getByRole("button", { name: "← All missions" }).click();
    const cardMeta = page.getByTestId(`task-showtime-hall-${tasks[0].id}`);
    await expect(cardMeta).toBeVisible();
    await expect(cardMeta).toContainText("20:00");
    await expect(cardMeta).toContainText("VIP Hall");

    // Also verify custom showtime (HH:MM) input for unpublished drops
    await page.getByRole("button", { name: "New mission", exact: true }).click();
    const customDialog = page.getByRole("dialog");
    await customDialog.getByLabel("Movie name").fill("Avengers: Doomsday");
    await customDialog.getByTestId("showtime-select").selectOption("__custom__");
    const customTimeInput = customDialog.getByTestId("custom-showtime-input");
    await expect(customTimeInput).toBeVisible();
    await customTimeInput.fill("19:30");

    const hallSelect = customDialog.getByTestId("hall-select");
    const hallOneVal = await hallSelect.locator("option").evaluateAll((opts) => {
      const match = opts.find(
        (opt) =>
          Boolean((opt as HTMLOptionElement).value) &&
          (opt.textContent || "").includes("Hall #1"),
      );
      return match ? (match as HTMLOptionElement).value : "";
    });
    expect(hallOneVal).toBeTruthy();
    await hallSelect.selectOption(hallOneVal);

    let submittedPayload: Record<string, unknown> | undefined;
    await page.route("**/api/tasks", async (route) => {
      submittedPayload = route.request().postDataJSON();
      await route.fulfill({
        status: 400,
        json: { error: "Intercepted custom showtime + hall check." },
      });
    });

    await customDialog.getByTestId("task-submit-btn").click();
    await expect(customDialog.getByRole("alert")).toContainText(
      "Intercepted custom showtime + hall check.",
    );
    expect(submittedPayload).toMatchObject({
      movieName: "Avengers: Doomsday",
      preferredShowtime: "19:30",
      preferredHall: "Hall 1",
    });
  } finally {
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
  }
});
