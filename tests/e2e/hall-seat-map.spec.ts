import { test, expect } from "@playwright/test";

test("Live Cineplex lists real hall numbers, renders interactive hall seat map with sections & aisle gaps, and pre-fills New Mission", async ({
  page,
}) => {
  await page.goto("/");
  await page
    .getByRole("button", { name: "Live Cineplex", exact: true })
    .click();
  await page.getByRole("tab", { name: "Halls", exact: true }).click();

  // Verify enriched real Hall Number badge, seat/row summary, and category chips
  const hallOneBadge = page.getByTestId("hall-number-badge-hall-one");
  await expect(hallOneBadge).toBeVisible();
  await expect(hallOneBadge).toContainText("Hall #1");

  const viewMapBtn = page.getByTestId("view-hall-seatmap-hall-one");
  await expect(viewMapBtn).toBeVisible();
  await viewMapBtn.click();

  const modal = page.getByTestId("hall-seatmap-modal");
  await expect(modal).toBeVisible();

  const realMap = modal.getByTestId("real-seat-map");
  await expect(realMap).toBeVisible();
  await expect(realMap).toHaveAttribute("data-seat-map-id", "map-one");

  // Verify both real sections (Regular D-E, Semi-Recliner F) and aisle gaps
  await expect(realMap.getByTestId("seat-map-section-regular")).toContainText(
    "৳450",
  );
  await expect(
    realMap.getByTestId("seat-map-section-semi-recliner"),
  ).toContainText("৳600");
  expect(await realMap.getByTestId("seat-picker-gap").count()).toBeGreaterThan(
    0,
  );

  // Verify L->R ordering on map-one (D1 appears before D10)
  const d1Box = await realMap.getByTestId("seat-picker-cell-D1").boundingBox();
  const d10Box = await realMap
    .getByTestId("seat-picker-cell-D10")
    .boundingBox();
  expect(d1Box).not.toBeNull();
  expect(d10Box).not.toBeNull();
  expect(d1Box!.x).toBeLessThan(d10Box!.x);

  // Select F5 & F6 and transfer them straight into TaskForm
  await realMap.getByTestId("seat-picker-cell-F5").click();
  await realMap.getByTestId("seat-picker-cell-F6").click();
  await expect(realMap.getByTestId("seat-picker-cell-F5")).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await expect(modal).toContainText("৳1,200");

  const useBtn = modal.getByTestId("hall-modal-use-mission-btn");
  await expect(useBtn).toContainText("Use 2 seats in New Mission");
  await useBtn.click();

  // TaskForm opens pre-filled with Hall 1, its real seat map, and F5/F6
  const taskDialog = page.getByRole("dialog");
  await expect(taskDialog).toBeVisible();
  await expect(taskDialog.getByTestId("real-seat-map")).toHaveAttribute(
    "data-seat-map-id",
    "map-one",
  );
  await expect(taskDialog.getByTestId("target-seats-input")).toHaveValue(
    "F5, F6",
  );
  await expect(taskDialog.getByTestId("mission-price-summary")).toContainText(
    "৳1,200",
  );
  await expect(
    taskDialog.getByTestId("exact-seats-only-toggle"),
  ).toHaveCount(0);
});

test("TaskForm and MovieBooking hall selectors load real seat maps (incl. R->L order) and submit preferredHall + targetSeats", async ({
  page,
}) => {
  await page.goto("/");

  // 1. TaskForm: select VIP Hall (map-two, R->L) and verify payload
  await page.getByRole("button", { name: "New mission", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();

  await dialog.getByLabel("Movie name").fill("Upcoming Film");
  const hallSelect = dialog.getByTestId("hall-select");
  await expect(hallSelect).toBeVisible();

  // Select VIP Hall (Sony Square, map-two)
  const vipOptionValue = await hallSelect
    .locator("option")
    .evaluateAll((opts) => {
      const match = opts.find((opt) =>
        (opt.textContent || "").includes("VIP Hall"),
      );
      return match ? (match as HTMLOptionElement).value : "";
    });
  expect(vipOptionValue).toBeTruthy();
  await hallSelect.selectOption(vipOptionValue);

  const realMap = dialog.getByTestId("real-seat-map");
  await expect(realMap).toBeVisible();
  await expect(realMap).toHaveAttribute("data-seat-map-id", "map-two");
  await expect(realMap.getByTestId("seat-map-section-vip")).toContainText(
    "৳900",
  );

  // Verify R->L visual order on map-two (E10 is visually left of E1)
  const e10Box = await realMap
    .getByTestId("seat-picker-cell-E10")
    .boundingBox();
  const e1Box = await realMap.getByTestId("seat-picker-cell-E1").boundingBox();
  expect(e10Box).not.toBeNull();
  expect(e1Box).not.toBeNull();
  expect(e10Box!.x).toBeLessThan(e1Box!.x);

  await realMap.getByTestId("seat-picker-cell-E7").click();
  await realMap.getByTestId("seat-picker-cell-E8").click();
  await expect(dialog.getByTestId("mission-price-summary")).toContainText(
    "৳1,800",
  );

  let submittedTaskForm: Record<string, unknown> | undefined;
  await page.route("**/api/tasks", async (route) => {
    submittedTaskForm = route.request().postDataJSON();
    await route.fulfill({
      status: 400,
      json: { error: "Intercepted hall seat map payload." },
    });
  });

  await dialog.getByRole("button", { name: "Create mission" }).click();
  await expect(dialog.getByRole("alert")).toContainText(
    "Intercepted hall seat map payload.",
  );
  expect(submittedTaskForm).toMatchObject({
    movieName: "Upcoming Film",
    preferredHall: "VIP Hall",
    targetSeats: ["E7", "E8"],
    requiredSeats: 2,
    mode: "monitor",
    source: "live",
    allowRowFallback: true,
  });

  await page.unroute("**/api/tasks");
  await dialog.getByRole("button", { name: "Close new task" }).click();

  // 2. MovieBooking: click "Seat map" on a published show row -> loads real map-one & submits preferredHall
  await page
    .getByRole("button", { name: "Live Cineplex", exact: true })
    .click();
  await page.getByRole("button", { name: "Running Film", exact: true }).click();

  const bookingDialog = page.getByRole("dialog");
  await expect(bookingDialog).toBeVisible();
  await bookingDialog
    .getByRole("button", { name: /Tickets available/ })
    .click();
  await bookingDialog.getByTestId("booking-show-seatmap-show-open").click();

  const bookingMap = bookingDialog.getByTestId("real-seat-map");
  await expect(bookingMap).toBeVisible();
  await expect(bookingMap).toHaveAttribute("data-seat-map-id", "map-one");

  await bookingMap.getByTestId("seat-picker-cell-E5").click();
  await bookingMap.getByTestId("seat-picker-cell-E6").click();

  let submittedBooking: Record<string, unknown> | undefined;
  await page.route("**/api/tasks", async (route) => {
    submittedBooking = route.request().postDataJSON();
    await route.fulfill({
      status: 400,
      json: { error: "Intercepted movie booking hall payload." },
    });
  });

  await bookingDialog
    .getByRole("button", { name: "Create mission", exact: true })
    .click();
  await expect(bookingDialog.getByRole("alert")).toContainText(
    "Intercepted movie booking hall payload.",
  );
  expect(submittedBooking).toMatchObject({
    movieName: "Running Film",
    preferredHall: "Hall 1",
    targetSeats: ["E5", "E6"],
    requiredSeats: 2,
  });
});
