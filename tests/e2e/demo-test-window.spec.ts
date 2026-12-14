import { test, expect } from "@playwright/test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { resolve, sep } from "node:path";
import type { DemoSandboxState } from "../../bot/src/contracts";
import { LiveInventoryService } from "../../bot/src/live-inventory";
import { inventoryFixture } from "../../bot/src/testing/live-fixture";

async function startIsolatedDemoBot() {
  process.env.BOT_EMBEDDED = "1";
  process.env.BOT_HEADLESS = "1";
  process.env.BOT_NO_NOTIFY = "1";
  const distEntry: string = "../../bot/dist/index.js";
  const { startBot } = (await import(
    distEntry
  )) as typeof import("../../bot/src/index");
  const root = resolve(".bot-test-data");
  await mkdir(root, { recursive: true });
  const dataDirectory = await mkdtemp(resolve(root, "demo-window-e2e-"));
  const tomorrow = new Date(Date.now() + 30 * 3600_000)
    .toISOString()
    .slice(0, 10);
  const inventory = new LiveInventoryService(inventoryFixture(tomorrow).fetcher);
  await inventory.refresh();
  const bot = await startBot({
    port: 0,
    dataDirectory,
    inventory,
  });
  const baseUrl = `http://127.0.0.1:${bot.port}`;
  const cleanup = async () => {
    await bot.close();
    if (dataDirectory.startsWith(root + sep)) {
      await rm(dataDirectory, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 100,
      }).catch(() => {});
    }
  };
  return { baseUrl, bot, cleanup };
}

test("Demo Test Window arms bot, waits while unreleased, auto-captures E5 & E6 on release, and resets cleanly", async ({
  page,
  request,
}) => {
  test.setTimeout(60_000);
  const { baseUrl, cleanup } = await startIsolatedDemoBot();
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));

  try {
    await page.goto(baseUrl);
    await page.getByTestId("nav-demo-test").click();
    await expect(page.getByTestId("demo-test-window")).toBeVisible();

    await page.getByTestId("demo-movie-input").fill("Interstellar IMAX Demo");
    await page.getByTestId("demo-interval-select").selectOption("1");
    await page.getByTestId("demo-occupied-input").fill("D4, D5");
    await page.getByTestId("demo-row-E").click();
    await page.getByTestId("seat-picker-cell-E5").click();
    await page.getByTestId("seat-picker-cell-E6").click();
    await page.getByTestId("exact-seats-only-toggle").check();
    await expect(page.getByTestId("target-seats-input")).toHaveValue("E5, E6");

    await page.getByTestId("demo-start-bot-btn").click();

    let sandboxTaskId: string | undefined;
    await expect
      .poll(
        async () => {
          const [stateRes, sandboxRes] = await Promise.all([
            request.get(`${baseUrl}/api/state`),
            request.get(`${baseUrl}/api/demo-sandbox`),
          ]);
          const state = await stateRes.json();
          const sandbox: DemoSandboxState = await sandboxRes.json();
          if (sandbox.activeTaskId) sandboxTaskId = sandbox.activeTaskId;
          const active = state.tasks.find(
            (t: { id: string }) => t.id === sandbox.activeTaskId,
          );
          return {
            status: active?.status,
            hasCheck: (active?.checks ?? 0) >= 1,
            released: sandbox.released,
            bookedCount: sandbox.bookedSeats.length,
            movieTitle: sandbox.movieTitle,
          };
        },
        {
          timeout: 15_000,
          message: "sandbox bot should monitor unreleased show with checks >= 1",
        },
      )
      .toEqual({
        status: "monitoring",
        hasCheck: true,
        released: false,
        bookedCount: 0,
        movieTitle: "Interstellar IMAX Demo",
      });

    await expect(page.getByTestId("demo-live-status")).toContainText(
      /Watching every 1s \[Check #[1-9]\d*\]/,
    );
    await expect(page.getByTestId("demo-live-seat-E5")).toHaveAttribute(
      "data-status",
      "locked",
    );

    await page.getByTestId("demo-release-tickets-btn").click();

    await expect
      .poll(
        async () => {
          const [stateRes, sandboxRes] = await Promise.all([
            request.get(`${baseUrl}/api/state`),
            request.get(`${baseUrl}/api/demo-sandbox`),
          ]);
          const state = await stateRes.json();
          const sandbox: DemoSandboxState = await sandboxRes.json();
          const active = state.tasks.find(
            (t: { id: string }) => t.id === sandboxTaskId,
          );
          if (active?.status === "error") {
            throw new Error(active.error || "Sandbox capture errored.");
          }
          return {
            status: active?.status,
            checkoutReached: sandbox.checkoutReached,
            bookedSeats: [...sandbox.bookedSeats].sort(),
          };
        },
        {
          timeout: 30_000,
          message: "sandbox bot should capture E5 & E6 and reach checkout",
        },
      )
      .toEqual({
        status: "awaiting_payment",
        checkoutReached: true,
        bookedSeats: ["E5", "E6"],
      });

    await expect(page.getByTestId("demo-live-status")).toContainText(
      "Seats Locked / Checkout Ready!",
    );
    await expect(page.getByTestId("demo-live-seat-E5")).toHaveAttribute(
      "data-status",
      "booked",
    );
    await expect(page.getByTestId("demo-live-seat-E6")).toHaveAttribute(
      "data-status",
      "booked",
    );
    await expect(page.getByTestId("demo-live-seat-D4")).toHaveAttribute(
      "data-status",
      "occupied",
    );
    await expect(page.getByTestId("demo-live-seat-D5")).toHaveAttribute(
      "data-status",
      "occupied",
    );

    const sandboxSnapshot: DemoSandboxState = await (
      await request.get(`${baseUrl}/api/demo-sandbox`)
    ).json();
    const checkoutHtml = await (
      await request.get(sandboxSnapshot.checkoutUrl)
    ).text();
    expect(checkoutHtml).toContain("E5");
    expect(checkoutHtml).toContain("E6");

    await page.getByTestId("demo-reset-btn").click();
    await expect
      .poll(
        async () => {
          const sandbox: DemoSandboxState = await (
            await request.get(`${baseUrl}/api/demo-sandbox`)
          ).json();
          return {
            released: sandbox.released,
            checkoutReached: sandbox.checkoutReached,
            bookedCount: sandbox.bookedSeats.length,
            activeTaskId: sandbox.activeTaskId ?? null,
          };
        },
        { timeout: 10_000 },
      )
      .toEqual({
        released: false,
        checkoutReached: false,
        bookedCount: 0,
        activeTaskId: null,
      });

    await expect(page.getByTestId("demo-live-status")).toContainText(
      "Not Started",
    );
    await expect(page.getByTestId("demo-release-tickets-btn")).toBeEnabled();
    expect(errors).toEqual([]);
  } finally {
    await cleanup();
  }
});

test("stopping the Demo Test Window bot prevents capture when tickets release afterwards", async ({
  page,
  request,
}) => {
  test.setTimeout(45_000);
  const { baseUrl, cleanup } = await startIsolatedDemoBot();

  try {
    await page.goto(baseUrl);
    await page.getByTestId("nav-demo-test").click();
    await page.getByTestId("demo-interval-select").selectOption("1");
    await page.getByTestId("seat-picker-cell-E5").click();
    await page.getByTestId("seat-picker-cell-E6").click();
    await page.getByTestId("demo-start-bot-btn").click();

    await expect(page.getByTestId("demo-stop-bot-btn")).toBeVisible();
    await expect(page.getByTestId("demo-live-status")).toContainText(
      /Watching every 1s \[Check #[1-9]\d*\]/,
    );

    await page.getByTestId("demo-stop-bot-btn").click();
    await expect(page.getByTestId("demo-live-status")).toContainText(
      "Bot Stopped",
    );

    await page.getByTestId("demo-release-tickets-btn").click();
    await page.waitForTimeout(2_500);

    const sandbox: DemoSandboxState = await (
      await request.get(`${baseUrl}/api/demo-sandbox`)
    ).json();
    expect(sandbox.released).toBe(true);
    expect(sandbox.checkoutReached).toBe(false);
    expect(sandbox.bookedSeats).toEqual([]);
  } finally {
    await cleanup();
  }
});

test("Demo Test Window progressive row fallback automatically captures F when E is full, and G when E and F are full", async ({
  page,
  request,
}) => {
  test.setTimeout(60_000);
  const { baseUrl, cleanup } = await startIsolatedDemoBot();
  const allSeatsInRow = (row: string) =>
    Array.from({ length: 12 }, (_, idx) => `${row}${idx + 1}`).join(", ");

  try {
    await page.goto(baseUrl);
    await page.getByTestId("nav-demo-test").click();
    await expect(page.getByTestId("demo-test-window")).toBeVisible();
    await page.getByTestId("demo-interval-select").selectOption("1");
    await page.getByTestId("demo-seat-count-input").fill("2");
    await page.getByTestId("demo-row-E").click();

    // Case 1: Row E completely occupied -> falls back to Row F
    await page.getByTestId("demo-occupied-input").fill(allSeatsInRow("E"));
    await page.getByTestId("demo-start-bot-btn").click();
    await expect(page.getByTestId("demo-live-status")).toContainText(
      /Watching every 1s \[Check #[1-9]\d*\]/,
    );
    await page.getByTestId("demo-release-tickets-btn").click();

    await expect
      .poll(
        async () => {
          const sandbox: DemoSandboxState = await (
            await request.get(`${baseUrl}/api/demo-sandbox`)
          ).json();
          return {
            checkoutReached: sandbox.checkoutReached,
            count: sandbox.bookedSeats.length,
            rows: [...new Set(sandbox.bookedSeats.map((s) => s[0]))],
          };
        },
        {
          timeout: 25_000,
          message: "bot should fall back from full Row E to Row F",
        },
      )
      .toEqual({
        checkoutReached: true,
        count: 2,
        rows: ["F"],
      });

    // Reset and Case 2: Both Row E and Row F completely occupied -> falls back to Row G
    await page
      .getByTestId("demo-occupied-input")
      .fill(`${allSeatsInRow("E")}, ${allSeatsInRow("F")}`);
    await page.getByTestId("demo-reset-btn").click();
    await expect(page.getByTestId("demo-release-tickets-btn")).toBeEnabled();

    await page.getByTestId("demo-start-bot-btn").click();
    await expect(page.getByTestId("demo-live-status")).toContainText(
      /Watching every 1s \[Check #[1-9]\d*\]/,
    );
    await page.getByTestId("demo-release-tickets-btn").click();

    await expect
      .poll(
        async () => {
          const sandbox: DemoSandboxState = await (
            await request.get(`${baseUrl}/api/demo-sandbox`)
          ).json();
          return {
            checkoutReached: sandbox.checkoutReached,
            count: sandbox.bookedSeats.length,
            rows: [...new Set(sandbox.bookedSeats.map((s) => s[0]))],
          };
        },
        {
          timeout: 25_000,
          message: "bot should fall back E -> F -> G when E and F are full",
        },
      )
      .toEqual({
        checkoutReached: true,
        count: 2,
        rows: ["G"],
      });
  } finally {
    await cleanup();
  }
});
