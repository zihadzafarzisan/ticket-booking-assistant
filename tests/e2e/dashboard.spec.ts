import { test, expect } from "@playwright/test";

test("create a demo mission, inspect seats, reconnect and manage history", async ({
  page,
  request,
}) => {
  // Every fixture task is removed so no test data is left in the operator workspace.
  await page.goto("/");
  await expect(
    page.getByRole("heading", { name: "Mission control." }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "New mission", exact: true }),
  ).toBeEnabled();
  await page.screenshot({
    path: "test-results/dashboard-overview.png",
    fullPage: true,
  });

  // Verify the streamlined New mission dialog renders the 6 core fields + live seat map cleanly
  await page.getByRole("button", { name: "New mission", exact: true }).click();
  const formDialog = page.getByRole("dialog");
  await expect(formDialog).toBeVisible();
  await expect(formDialog.getByLabel("Movie name")).toBeVisible();
  await expect(formDialog.getByTestId("showtime-select")).toBeVisible();
  await expect(formDialog.getByTestId("hall-select")).toBeVisible();
  await expect(formDialog.getByTestId("real-seat-map")).toBeVisible();
  await formDialog.getByRole("button", { name: "Close new task" }).click();

  // Create a simulated demo mission via API to exercise seat inspection, reload persistence, completion & removal
  const targetDate = new Date(Date.now() + 24 * 3600_000)
    .toISOString()
    .slice(0, 10);
  const createdRes = await request.post("/api/tasks", {
    headers: { "X-Ticket-Bot": "dashboard" },
    data: {
      movieName: "Interstellar",
      targetDate,
      requiredSeats: 2,
      mode: "instant",
      source: "demo",
      intervalSeconds: 2,
      allowedRows: ["B", "C", "D", "E", "F"],
      preferredTimes: [],
      locationIds: ["bashundhara"],
      preferredCategory: "any",
      rowPreference: "center",
      strategy: "best",
      keepTogether: true,
      autoReserve: true,
      openPaymentGateway: true,
    },
  });
  expect(createdRes.status()).toBe(201);
  const createdTask = await createdRes.json();

  try {
    await page.getByRole("button", { name: /^Missions/ }).click();
    await page
      .getByRole("button", { name: /Interstellar.*Instant search/ })
      .click();
    await expect(
      page.getByRole("heading", { name: "Interstellar", exact: true }),
    ).toBeVisible();
    await expect(
      page.getByText("This is a demo mission.", { exact: false }),
    ).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Inspect block" }).first(),
    ).toBeVisible();
    await page.screenshot({
      path: "test-results/dashboard-mission.png",
      fullPage: true,
    });
    await page.getByRole("button", { name: "Inspect block" }).first().click();
    await expect(page.getByRole("dialog")).toBeVisible();
    await expect(page.getByText("Proposed seats", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Close seat map" }).click();
    await page.reload();
    await page.getByRole("button", { name: /^Missions/ }).click();
    await expect(
      page.getByRole("button", {
        name: /Interstellar.*Demo|Interstellar.*Instant search/,
      }),
    ).toBeVisible();
    await page
      .getByRole("button", { name: /Interstellar.*Instant search/ })
      .click();
    await page.getByRole("button", { name: "Mark complete" }).click();
    await expect(page.getByText("Completed", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Remove mission" }).click();
    await expect(
      page.getByRole("heading", { name: "Your missions." }),
    ).toBeVisible();
    const state = await (await request.get("/api/state")).json();
    expect(
      state.tasks.filter(
        (t: { input: { movieName: string } }) =>
          t.input.movieName === "Interstellar",
      ),
    ).toHaveLength(0);
  } finally {
    await request
      .post(`/api/tasks/${createdTask.id}/stop`, {
        headers: { "X-Ticket-Bot": "dashboard" },
        data: {},
      })
      .catch(() => {});
    await request
      .post(`/api/tasks/${createdTask.id}/remove`, {
        headers: { "X-Ticket-Bot": "dashboard" },
        data: {},
      })
      .catch(() => {});
  }
});

test("mobile dashboard and scheduled monitor cancellation", async ({
  page,
  request,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");

  // Verify the streamlined New mission dialog has zero horizontal overflow on 390px mobile
  await page.getByRole("button", { name: "New mission", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  await expect(dialog.getByTestId("real-seat-map")).toBeVisible();
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
  ).toBe(true);
  await dialog.getByRole("button", { name: "Close new task" }).click();

  // Create a scheduled monitor via API and verify mobile mission rendering, stop, and remove
  const future = new Date(Date.now() + 3600_000);
  const targetDate = new Date(Date.now() + 24 * 3600_000)
    .toISOString()
    .slice(0, 10);
  const res = await request.post("/api/tasks", {
    headers: { "X-Ticket-Bot": "dashboard" },
    data: {
      movieName: "Dune scheduled fixture",
      targetDate,
      requiredSeats: 2,
      mode: "monitor",
      source: "demo",
      intervalSeconds: 2,
      scheduledAt: future.toISOString(),
      allowedRows: ["D"],
      preferredTimes: ["night"],
      locationIds: ["bashundhara"],
      preferredCategory: "any",
      rowPreference: "center",
      strategy: "best",
      keepTogether: true,
      autoReserve: true,
      openPaymentGateway: true,
    },
  });
  expect(res.status()).toBe(201);
  const createdTask = await res.json();

  try {
    await page
      .getByRole("button", { name: /Dune scheduled fixture/ })
      .click();
    await expect(page.getByText("Scheduled", { exact: true })).toBeVisible();
    await expect(
      page.getByText("Armed and ready.", { exact: true }),
    ).toBeVisible();
    await expect(page.locator(".mission-specs")).toContainText("Night");
    const saved = await (await request.get("/api/state")).json();
    expect(
      saved.tasks.find(
        (task: { input: { movieName: string } }) =>
          task.input.movieName === "Dune scheduled fixture",
      ).input,
    ).toMatchObject({ allowedRows: ["D"], preferredTimes: ["night"] });
    await page.screenshot({
      path: "test-results/dashboard-mobile.png",
      fullPage: true,
    });
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth,
      ),
    ).toBe(true);
    await page.getByRole("button", { name: "Stop", exact: true }).click();
    await expect(page.getByText("Stopped", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Remove mission" }).click();
    const state = await (await request.get("/api/state")).json();
    expect(
      state.tasks.filter(
        (t: { input: { movieName: string } }) =>
          t.input.movieName === "Dune scheduled fixture",
      ),
    ).toHaveLength(0);
  } finally {
    await request
      .post(`/api/tasks/${createdTask.id}/stop`, {
        headers: { "X-Ticket-Bot": "dashboard" },
        data: {},
      })
      .catch(() => {});
    await request
      .post(`/api/tasks/${createdTask.id}/remove`, {
        headers: { "X-Ticket-Bot": "dashboard" },
        data: {},
      })
      .catch(() => {});
  }
});
