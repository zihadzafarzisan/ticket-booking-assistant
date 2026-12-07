import { test, expect } from "@playwright/test";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { DemoSandboxState } from "../../bot/src/contracts";
import type { LiveInventory } from "../../bot/src/live-types";

test("production bot, dashboard, inventory refresh, demo task lifecycle and Demo Test Window", async ({
  page,
  request,
}) => {
  test.setTimeout(90_000);
  const base = process.env.CINEBOT_SMOKE_URL;
  if (!base) throw new Error("Smoke setup did not start the isolated bot.");
  const live = process.env.CINEBOT_SMOKE_LIVE === "1";
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const checks: string[] = [];
  const directory = resolve("test-results/smoke");
  await mkdir(directory, { recursive: true });
  const post = async (path: string, data: unknown = {}) => {
    const response = await request.post(`${base}/api${path}`, {
      headers: { "X-Ticket-Bot": "dashboard" },
      data,
    });
    expect(response.ok(), `${path}: ${await response.text()}`).toBe(true);
    return response;
  };

  const health = await request.get(`${base}/api/health`);
  expect(health.status()).toBe(200);
  expect(await health.json()).toMatchObject({
    ok: true,
    service: "movie-ticket-bot",
  });
  const config = await (await request.get(`${base}/api/config`)).json();
  expect(config.locations.length).toBeGreaterThan(0);
  const initial = await (await request.get(`${base}/api/state`)).json();
  expect(initial.tasks).toEqual([]);
  expect(initial.browser.connected).toBe(false);
  const settings = await (await request.get(`${base}/api/settings`)).json();
  expect(settings.notifier).toMatchObject({
    enabled: true,
    desktop: true,
    sound: true,
  });
  const notifierUpdated = await (
    await post("/settings/notifier", { enabled: true, desktop: true, sound: true })
  ).json();
  expect(notifierUpdated.enabled).toBe(true);
  const notifierTest = await (await post("/settings/notifier/test", {})).json();
  expect(notifierTest.status.enabled).toBe(true);
  checks.push("production startup, health/config/notifier APIs and isolated state");

  const inventoryResponse = await request.get(`${base}/api/live`);
  expect(inventoryResponse.status()).toBe(200);
  const inventory: LiveInventory = await inventoryResponse.json();
  expect(inventory.status).toBe("live");
  expect(inventory.error).toBeUndefined();
  expect(inventory.movies.length).toBeGreaterThan(0);
  expect(inventory.branches.length).toBeGreaterThan(0);
  expect(
    inventory.shows.every(
      (show) =>
        Number.isInteger(show.availableSeats) && show.availableSeats >= 0,
    ),
  ).toBe(true);
  const open = inventory.shows.filter((show) => show.ticketStatus === "open");
  expect(inventory.counts.openShows).toBe(open.length);
  expect(
    open.every((show) => show.availableKnown && show.availableSeats > 0),
  ).toBe(true);
  checks.push(
    `${live ? "real provider" : "fixture"} inventory: movies, branches, halls and ticket counts`,
  );

  await page.goto(base);
  await expect(
    page.getByRole("heading", { name: "Mission control." }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "New mission", exact: true }),
  ).toBeEnabled();
  await page.screenshot({
    path: resolve(directory, "dashboard.png"),
    fullPage: true,
  });
  await page
    .getByRole("button", { name: "Live Cineplex", exact: true })
    .click();
  await expect(
    page.getByRole("heading", { name: "Star Cineplex, live." }),
  ).toBeVisible();
  if (inventory.counts.nowShowingMovies > 0)
    await expect(page.locator(".live-movie-card").first()).toBeVisible();
  await page
    .getByRole("tab", { name: "Showtimes & tickets", exact: true })
    .click();
  if (open.length)
    await expect(page.locator(".live-show-row").first()).toBeVisible();
  else
    await expect(
      page.getByText("No shows match these choices.", { exact: true }),
    ).toBeVisible();
  await page.screenshot({
    path: resolve(directory, "live-inventory.png"),
    fullPage: true,
  });
  checks.push("dashboard and live inventory render without JavaScript errors");

  await page.getByRole("button", { name: "Refresh now", exact: true }).click();
  await expect
    .poll(
      async () => {
        const current: LiveInventory = await (
          await request.get(`${base}/api/live`)
        ).json();
        if (current.status === "error" || current.status === "stale")
          throw new Error(current.error || "Provider refresh failed.");
        return (
          !current.refreshing &&
          current.status === "live" &&
          current.fetchedAt !== inventory.fetchedAt
        );
      },
      {
        timeout: 30_000,
        message: "inventory refresh should return a new successful snapshot",
      },
    )
    .toBe(true);
  await expect(
    page.getByRole("button", { name: "Refresh now", exact: true }),
  ).toBeEnabled();
  checks.push("manual inventory refresh reaches the open dashboard");

  const created = await post("/tasks", {
    movieName: "Smoke Test Demo",
    targetDate: new Date(Date.now() + 6 * 3600_000).toISOString().slice(0, 10),
    requiredSeats: 2,
    mode: "instant",
    source: "demo",
    autoReserve: false,
    keepTogether: true,
    allowedRows: ["B", "C", "D", "E", "F"],
    locationIds: [],
    preferredTimes: [],
  });
  const task = await created.json();
  try {
    await expect
      .poll(
        async () => {
          const state = await (await request.get(`${base}/api/state`)).json();
          const current = state.tasks.find(
            (t: { id: string }) => t.id === task.id,
          );
          if (current?.status === "error")
            throw new Error(current.error || "Demo task failed.");
          return (
            current?.status === "awaiting_user" &&
            current.results.length > 0 &&
            current.checks === 1
          );
        },
        {
          timeout: 10_000,
          message: "demo task should finish discovery without live booking",
        },
      )
      .toBe(true);
    await post(`/tasks/${task.id}/stop`);
    await post(`/tasks/${task.id}/remove`);
  } finally {
    const state = await (await request.get(`${base}/api/state`)).json();
    if (state.tasks.some((t: { id: string }) => t.id === task.id)) {
      await post(`/tasks/${task.id}/stop`);
      await post(`/tasks/${task.id}/remove`);
    }
  }
  const final = await (await request.get(`${base}/api/state`)).json();
  expect(final.tasks).toEqual([]);
  expect(final.browser.connected).toBe(false);
  checks.push(
    "isolated demo discovery, stop and removal; no cinema booking browser opened",
  );

  // Full end-to-end smoke test of the interactive Demo Test Window
  await page.getByTestId("nav-demo-test").click();
  await expect(page.getByTestId("demo-test-window")).toBeVisible();
  await expect(page.getByTestId("demo-open-cinema-link")).toHaveAttribute(
    "href",
    /\/demo-cinema\/shows\//,
  );

  await page.getByTestId("demo-row-E").click();
  await expect(page.getByTestId("demo-row-E")).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await page.getByTestId("seat-picker-cell-E5").click();
  await page.getByTestId("seat-picker-cell-E6").click();
  await expect(page.getByTestId("target-seats-input")).toHaveValue("E5, E6");
  await page.getByTestId("exact-seats-only-toggle").check();

  let sandboxTaskId: string | undefined;
  try {
    await page.getByTestId("demo-start-bot-btn").click();

    await expect
      .poll(
        async () => {
          const [stateRes, sandboxRes] = await Promise.all([
            request.get(`${base}/api/state`),
            request.get(`${base}/api/demo-sandbox`),
          ]);
          const state = await stateRes.json();
          const sandbox: DemoSandboxState = await sandboxRes.json();
          if (sandbox.activeTaskId) sandboxTaskId = sandbox.activeTaskId;
          const active = state.tasks.find(
            (t: { id: string }) => t.id === sandbox.activeTaskId,
          );
          if (active?.status === "error") {
            throw new Error(active.error || "Sandbox demo task errored.");
          }
          return {
            status: active?.status,
            checks: active?.checks ?? 0,
            released: sandbox.released,
            selected: sandbox.selectedSeats.length,
            booked: sandbox.bookedSeats.length,
            checkoutReached: sandbox.checkoutReached,
          };
        },
        {
          timeout: 15_000,
          message:
            "demo sandbox bot should run at least 1 check while tickets are unreleased",
        },
      )
      .toMatchObject({
        status: "monitoring",
        released: false,
        selected: 0,
        booked: 0,
        checkoutReached: false,
      });

    await expect
      .poll(
        async () => {
          const state = await (await request.get(`${base}/api/state`)).json();
          const active = state.tasks.find(
            (t: { id: string }) => t.id === sandboxTaskId,
          );
          return active?.checks ?? 0;
        },
        {
          timeout: 15_000,
          message: "demo sandbox bot should record at least 1 monitoring check",
        },
      )
      .toBeGreaterThanOrEqual(1);

    await expect(page.getByTestId("demo-live-status")).toContainText(
      /Watching every \d+s \[Check #[1-9]\d*\]/,
    );
    await expect(page.getByTestId("demo-live-seat-E5")).toHaveAttribute(
      "data-status",
      "locked",
    );
    await expect(page.getByTestId("demo-live-seat-E6")).toHaveAttribute(
      "data-status",
      "locked",
    );

    await page.screenshot({
      path: resolve(directory, "demo-before-release.png"),
      fullPage: true,
    });

    await page.getByTestId("demo-release-tickets-btn").click();

    await expect
      .poll(
        async () => {
          const [stateRes, sandboxRes] = await Promise.all([
            request.get(`${base}/api/state`),
            request.get(`${base}/api/demo-sandbox`),
          ]);
          const state = await stateRes.json();
          const sandbox: DemoSandboxState = await sandboxRes.json();
          const active = state.tasks.find(
            (t: { id: string }) => t.id === sandboxTaskId,
          );
          if (active?.status === "error") {
            throw new Error(active.error || "Sandbox demo task errored.");
          }
          return {
            status: active?.status,
            released: sandbox.released,
            checkoutReached: sandbox.checkoutReached,
            bookedSeats: [...sandbox.bookedSeats].sort(),
          };
        },
        {
          timeout: 30_000,
          message:
            "demo sandbox bot should auto-detect release, select E5 & E6, and reach checkout",
        },
      )
      .toEqual({
        status: "awaiting_payment",
        released: true,
        checkoutReached: true,
        bookedSeats: ["E5", "E6"],
      });

    await expect(page.getByTestId("demo-live-status")).toContainText(
      "Seats Locked / Checkout Ready!",
    );
    await expect(page.getByTestId("demo-live-status")).toContainText("E5, E6");
    await expect(page.getByTestId("demo-live-seat-E5")).toHaveAttribute(
      "data-status",
      "booked",
    );
    await expect(page.getByTestId("demo-live-seat-E6")).toHaveAttribute(
      "data-status",
      "booked",
    );

    await page.screenshot({
      path: resolve(directory, "demo-after-capture.png"),
      fullPage: true,
    });

    await page.getByTestId("demo-reset-btn").click();

    await expect
      .poll(
        async () => {
          const [stateRes, sandboxRes] = await Promise.all([
            request.get(`${base}/api/state`),
            request.get(`${base}/api/demo-sandbox`),
          ]);
          const state = await stateRes.json();
          const sandbox: DemoSandboxState = await sandboxRes.json();
          const taskAfterReset = state.tasks.find(
            (t: { id: string }) => t.id === sandboxTaskId,
          );
          return {
            released: sandbox.released,
            checkoutReached: sandbox.checkoutReached,
            bookedCount: sandbox.bookedSeats.length,
            selectedCount: sandbox.selectedSeats.length,
            activeTaskId: sandbox.activeTaskId ?? null,
            taskStatus: taskAfterReset?.status ?? "removed",
          };
        },
        {
          timeout: 10_000,
          message: "demo reset should clear sandbox state and stop sandbox task",
        },
      )
      .toEqual({
        released: false,
        checkoutReached: false,
        bookedCount: 0,
        selectedCount: 0,
        activeTaskId: null,
        taskStatus: "stopped",
      });

    await expect(page.getByTestId("demo-live-status")).toContainText(
      "Not Started",
    );
    await expect(page.getByTestId("demo-release-tickets-btn")).toBeEnabled();
    await expect(page.getByTestId("demo-live-seat-E5")).toHaveAttribute(
      "data-status",
      "locked",
    );
  } finally {
    if (sandboxTaskId) {
      const state = await (await request.get(`${base}/api/state`)).json();
      if (state.tasks.some((t: { id: string }) => t.id === sandboxTaskId)) {
        await post(`/tasks/${sandboxTaskId}/stop`);
        await post(`/tasks/${sandboxTaskId}/remove`);
      }
    }
  }

  const cleaned = await (await request.get(`${base}/api/state`)).json();
  expect(cleaned.tasks).toEqual([]);
  expect(errors).toEqual([]);
  checks.push(
    "Demo Test Window: pre-release monitoring, automatic E5/E6 capture on release, checkout handoff, and clean reset",
  );
  const report = {
    status: "passed",
    mode: live ? "live" : "fixture",
    checkedAt: new Date().toISOString(),
    version: cleaned.version,
    checks,
    inventory: {
      fetchedAt: inventory.fetchedAt,
      movies: inventory.movies.length,
      branches: inventory.branches.length,
      shows: inventory.shows.length,
      halls: inventory.halls.length,
      ...inventory.counts,
    },
    screenshots: [
      "dashboard.png",
      "live-inventory.png",
      "demo-before-release.png",
      "demo-after-capture.png",
    ],
  };
  await writeFile(
    resolve(directory, "summary.json"),
    JSON.stringify(report, null, 2) + "\n",
  );
  console.log(
    `\nSmoke passed (${report.mode}): ${checks.length} checks; ${report.inventory.movies} movies, ${report.inventory.shows} published shows, ${report.inventory.halls} halls.\nReport: test-results/smoke/summary.json\n`,
  );
});
