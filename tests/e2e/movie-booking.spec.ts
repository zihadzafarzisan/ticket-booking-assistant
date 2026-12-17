import { test, expect } from "@playwright/test";

test("movie click shows location, showtime & prices, hall number, row numbers and live seat map and submits exact choices", async ({
  page,
  request,
}) => {
  const live = await (await request.get("/api/live")).json();
  const date = live.shows.find(
    (show: { id: string }) => show.id === "show-open",
  ).date;
  let submitted: Record<string, unknown> | undefined;
  await page.route("**/api/tasks", async (route) => {
    submitted = route.request().postDataJSON();
    await route.fulfill({
      status: 400,
      json: { error: "Fixture checked booking choices; no real booking." },
    });
  });
  await page.goto("/");
  await page
    .getByRole("button", { name: "Live Cineplex", exact: true })
    .click();
  await page
    .getByRole("button", { name: "Book Running Film", exact: true })
    .click();
  const dialog = page.getByRole("dialog");
  await expect(
    dialog.getByRole("heading", { name: "Running Film", exact: true }),
  ).toBeVisible();
  await dialog.getByLabel("Booking date", { exact: true }).fill(date);
  await dialog
    .getByRole("button", { name: "Bashundhara City", exact: true })
    .click();

  // Live seat map, showtime prices, and section prices render cleanly
  await expect(dialog.getByTestId("real-seat-map")).toBeVisible();
  await expect(dialog.getByTestId("showtime-select")).toContainText("14:00");
  await expect(dialog.getByTestId("showtime-select")).toContainText("৳500");
  await expect(dialog.getByTestId("mission-price-summary")).toContainText(
    "৳450",
  );

  // Pick rows D & E and exact seats E5 & E6 on the live seat map
  await dialog.getByRole("button", { name: "D", exact: true }).click();
  await dialog.getByRole("button", { name: "E", exact: true }).click();
  await dialog.getByTestId("seat-picker-cell-E5").click();
  await dialog.getByTestId("seat-picker-cell-E6").click();
  await expect(dialog.getByTestId("mission-price-summary")).toContainText(
    "৳900",
  );

  await page.screenshot({
    path: "test-results/movie-booking-desktop.png",
    fullPage: true,
  });

  await dialog.getByTestId("booking-submit-btn").click();
  await expect(dialog.getByRole("alert")).toContainText("Fixture checked");
  expect(submitted).toMatchObject({
    targetMovieId: "movie-running",
    movieName: "Running Film",
    targetDate: date,
    requiredSeats: 2,
    locationIds: ["bashundhara"],
    source: "live",
    mode: "monitor",
    autoReserve: true,
    openPaymentGateway: true,
    allowRowFallback: true,
    refreshBrowserPage: true,
    allowedRows: ["D", "E"],
    targetSeats: ["E5", "E6"],
  });
  expect(submitted?.targetShowId).toBeUndefined();

  // "Any row" resets selected row chips cleanly
  await dialog.getByRole("button", { name: "Any row", exact: true }).click();
  await expect(
    dialog.getByRole("button", { name: "D", exact: true }),
  ).toHaveAttribute("aria-pressed", "false");
});

test("upcoming movie supports unpublished future date, custom showtime, rows, and fits 390px mobile without overflow", async ({
  page,
  request,
}) => {
  const live = await (await request.get("/api/live")).json();
  const published = live.shows.find(
    (show: { id: string }) => show.id === "show-later",
  ).date;
  const date = new Date(`${published}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() + 5);
  const future = date.toISOString().slice(0, 10);
  let submitted: Record<string, unknown> | undefined;
  await page.route("**/api/tasks", async (route) => {
    submitted = route.request().postDataJSON();
    await route.fulfill({
      status: 400,
      json: { error: "Monitor intercepted; no real booking." },
    });
  });
  await page.goto("/");
  await page
    .getByRole("button", { name: "Live Cineplex", exact: true })
    .click();
  await page.getByLabel("Movie release filter").selectOption("upcoming");
  await page
    .getByRole("button", { name: "Book Upcoming Film", exact: true })
    .click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Booking date", { exact: true }).fill(future);
  await dialog
    .getByRole("button", { name: "Sony Square", exact: true })
    .click();
  await dialog.getByTestId("showtime-select").selectOption("__custom__");
  await dialog.getByTestId("custom-showtime-input").fill("20:00");
  await dialog.getByRole("button", { name: "D", exact: true }).click();

  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({
    path: "test-results/movie-booking-mobile.png",
    fullPage: true,
  });
  expect(
    await dialog.evaluate(
      (element) => element.scrollWidth <= element.clientWidth,
    ),
  ).toBe(true);

  await dialog.getByTestId("booking-submit-btn").click();
  await expect(dialog.getByRole("alert")).toContainText("Monitor intercepted");
  expect(submitted).toMatchObject({
    targetMovieId: "movie-upcoming",
    targetDate: future,
    requiredSeats: 2,
    locationIds: ["sony-square"],
    mode: "monitor",
    source: "live",
    preferredShowtime: "20:00",
    allowedRows: ["D"],
    autoReserve: true,
    openPaymentGateway: true,
    refreshBrowserPage: true,
  });
});

test("stale inventory still permits creating a live monitor mission seamlessly", async ({
  page,
  request,
}) => {
  const inventory = await (await request.get("/api/live")).json();
  inventory.status = "stale";
  const snapshot = await (await request.get("/api/state")).json();
  await page.addInitScript(
    ({ snap, inv }) => {
      class MockEventSource {
        onerror: ((ev: Event) => void) | null = null;
        private listeners = new Map<
          string,
          Array<(ev: MessageEvent) => void>
        >();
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
  await page.route("**/api/live", (route) =>
    route.fulfill({ json: inventory }),
  );
  let submitted: Record<string, unknown> | undefined;
  await page.route("**/api/tasks", async (route) => {
    submitted = route.request().postDataJSON();
    await route.fulfill({
      status: 400,
      json: { error: "Stale monitor intercepted." },
    });
  });

  await page.goto("/");
  await page
    .getByRole("button", { name: "Live Cineplex", exact: true })
    .click();
  await page
    .getByRole("button", { name: "Book Running Film", exact: true })
    .click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByTestId("booking-submit-btn")).toBeEnabled();
  await dialog.getByTestId("booking-submit-btn").click();
  await expect(dialog.getByRole("alert")).toContainText(
    "Stale monitor intercepted.",
  );
  expect(submitted).toMatchObject({
    targetMovieId: "movie-running",
    mode: "monitor",
    source: "live",
    refreshBrowserPage: true,
  });
});

test("published date chips switch booking date and show matching showtimes with prices", async ({
  page,
  request,
}) => {
  const inventory = await (await request.get("/api/live")).json();
  const show = inventory.shows.find(
    (item: { id: string }) => item.id === "show-later",
  );
  await page.goto("/");
  await page
    .getByRole("button", { name: "Live Cineplex", exact: true })
    .click();
  await page.getByLabel("Movie release filter").selectOption("upcoming");
  await page
    .getByRole("button", { name: "Book Upcoming Film", exact: true })
    .click();
  const dialog = page.getByRole("dialog");
  await dialog.locator(".booking-date-options button").first().click();
  await expect(dialog.getByLabel("Booking date", { exact: true })).toHaveValue(
    show.date,
  );
  await expect(dialog.locator(".booking-show-list")).toContainText("20:00");
  await expect(dialog.locator(".booking-show-list")).toContainText("৳500");
  await expect(dialog.locator(".booking-show-list")).toContainText("VIP Hall");
});
