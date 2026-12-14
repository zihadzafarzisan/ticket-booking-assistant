import { describe, expect, it, vi } from "vitest";
import { once } from "node:events";
import {
  LiveInventoryService,
  normalizeSeatMapLayout,
  ticketStatus,
} from "./live-inventory";
import { LiveStarCineplexAdapter } from "./live-adapter";
import { inventoryFixture } from "./testing/live-fixture";
import { createBotServer } from "./server";
import type { BotRunner } from "./runner";
import type { LiveShow } from "./live-types";

const now = Date.parse("2026-11-16T06:00:00Z");
const service = (fixture = inventoryFixture()) =>
  new LiveInventoryService(fixture.fetcher, { now: () => now });
describe("live Star Cineplex inventory", () => {
  it("joins public catalog, branches, real hall metadata and provider counts", async () => {
    const fixture = inventoryFixture();
    const inventory = service(fixture);
    await inventory.refresh();
    const data = inventory.snapshot();
    expect(data.status).toBe("live");
    expect(data.movies.map((m) => m.title)).toEqual([
      "Running Film",
      "Upcoming Film",
    ]);
    expect(data.branches).toHaveLength(2);
    expect(data.counts).toEqual({
      nowShowingMovies: 1,
      openShows: 1,
      hallsWithOpenTickets: 1,
      reportedAvailableSeats: 8,
    });
    expect(data.shows.find((show) => show.id === "show-open")).toMatchObject({
      hall: { name: "Hall 1" },
      availableSeats: 8,
      price: 500,
      ticketStatus: "open",
      onlineSalesCloseAt: "2026-11-17T07:00:00.000Z",
    });
    expect(data.halls).toHaveLength(2);
    expect(data.changes).toEqual([]);
    expect(
      fixture.requests.some((url) => url.includes("/catalog/api/halls")),
    ).toBe(false);
  });
  it("keeps zero seats sold out and distinguishes closed, scheduled and counter-only sales", async () => {
    const inventory = service();
    await inventory.refresh();
    const byId = new Map(
      inventory.snapshot().shows.map((show) => [show.id, show]),
    );
    expect(byId.get("show-sold")).toMatchObject({
      ticketStatus: "sold_out",
      availableSeats: 0,
    });
    expect(byId.get("show-closed")?.ticketStatus).toBe("closed");
    expect(byId.get("show-later")?.ticketStatus).toBe("not_open");
    expect(byId.get("show-counter")?.ticketStatus).toBe("counter_only");
  });
  it("expires ticket sales at the provider effective cutoff without another fetch", async () => {
    let clock = now;
    const fixture = inventoryFixture();
    const inventory = new LiveInventoryService(fixture.fetcher, {
      now: () => clock,
    });
    await inventory.refresh();
    clock = Date.parse("2026-11-17T07:00:00Z");
    expect(
      inventory.snapshot().shows.find((s) => s.id === "show-open")
        ?.ticketStatus,
    ).toBe("closed");
    expect(inventory.snapshot().counts.openShows).toBe(0);
  });
  it("never guesses availability or sales channel when a required value is missing", async () => {
    const fixture = inventoryFixture();
    (fixture.shows[0] as { availableSeats?: number }).availableSeats =
      undefined;
    const inventory = service(fixture);
    await inventory.refresh();
    expect(inventory.snapshot().shows[0]).toMatchObject({
      availableKnown: false,
      ticketStatus: "unknown",
    });
    const show = inventory.snapshot().shows.find((s) => s.id === "show-sold")!;
    expect(
      ticketStatus({ ...show, salesChannel: "", availableSeats: 10 }, now),
    ).toBe("unknown");
    expect(ticketStatus({ ...show, startsAt: undefined }, now)).toBe("unknown");
    expect(ticketStatus({ ...show, startsAt: "not-a-date" }, now)).toBe(
      "unknown",
    );
    expect(
      ticketStatus({ ...show, onlineSalesCloseAt: "not-a-date" }, now),
    ).toBe("unknown");
  });
  it("marks data stale on failure, preserves last-success counts and refuses stale bot discovery", async () => {
    const fixture = inventoryFixture();
    let fail = false;
    const inventory = new LiveInventoryService(
      async (url, signal) => {
        if (fail) throw new Error("Provider HTTP 503");
        return fixture.fetcher(url, signal);
      },
      { now: () => now },
    );
    await inventory.refresh();
    fail = true;
    await expect(inventory.refresh()).rejects.toThrow("503");
    expect(inventory.snapshot()).toMatchObject({
      status: "stale",
      error: "Provider HTTP 503",
      counts: { reportedAvailableSeats: 8 },
    });
    await expect(
      new LiveStarCineplexAdapter(inventory).searchMovies("Running"),
    ).rejects.toThrow("503");
    fail = false;
    await inventory.refresh();
    expect(inventory.snapshot().status).toBe("live");
    expect(inventory.snapshot().error).toBeUndefined();
  });
  it("reports a first-load error without substituting demo listings", async () => {
    const inventory = new LiveInventoryService(async () => {
      throw new Error("Offline");
    });
    await expect(inventory.refresh()).rejects.toThrow("Offline");
    expect(inventory.snapshot()).toMatchObject({
      status: "error",
      movies: [],
      shows: [],
      halls: [],
    });
  });
  it("deduplicates refreshes and reuses public hall-name metadata", async () => {
    const fixture = inventoryFixture();
    const inventory = service(fixture);
    await Promise.all([
      inventory.refresh(),
      inventory.refresh(),
      inventory.fresh(),
    ]);
    expect(
      fixture.requests.filter((url) => url.includes("/inventory/api/shows")),
    ).toHaveLength(1);
    await inventory.refresh();
    expect(
      fixture.requests.filter((url) => url.includes("/seat-maps/")),
    ).toHaveLength(2);
  });
  it("only reports newly opened and reopened sales after comparing successful snapshots", async () => {
    const fixture = inventoryFixture();
    const inventory = service(fixture);
    await inventory.refresh();
    expect(inventory.snapshot().changes).toEqual([]);
    fixture.shows.find((s) => s.id === "show-later")!.status = "Selling";
    fixture.shows.find((s) => s.id === "show-sold")!.availableSeats = 3;
    await inventory.refresh();
    expect(
      inventory
        .snapshot()
        .changes.map((change) => [change.showId, change.type]),
    ).toEqual([
      ["show-sold", "tickets_reopened"],
      ["show-later", "sales_opened"],
    ]);
    expect(inventory.snapshot().counts.openShows).toBe(3);
    await inventory.refresh();
    expect(inventory.snapshot().changes).toHaveLength(2);
  });
  it("continues with explicit hall identifiers when optional public names are unavailable", async () => {
    const fixture = inventoryFixture();
    const inventory = new LiveInventoryService(
      async (url, signal) => {
        if (url.includes("/seat-maps/"))
          throw new Error("Metadata unavailable");
        return fixture.fetcher(url, signal);
      },
      { now: () => now },
    );
    await inventory.refresh();
    const data = inventory.snapshot();
    expect(data.status).toBe("live");
    expect(data.warnings).toHaveLength(2);
    expect(data.shows[0].hallNameResolved).toBe(false);
    expect(data.shows[0].hall.name).toContain("hall-one");
  });
  it("rejects a broken provider response instead of silently reporting an empty cinema", async () => {
    const fixture = inventoryFixture();
    const inventory = new LiveInventoryService(async (url, signal) =>
      url.includes("/api/shows")
        ? { error: "bad schema" }
        : fixture.fetcher(url, signal),
    );
    await expect(inventory.refresh()).rejects.toThrow("Unexpected shows");
    expect(inventory.snapshot().status).toBe("error");
  });
  it("provides live bot searches only with bookable shows and resolved hall names", async () => {
    const inventory = service();
    const adapter = new LiveStarCineplexAdapter(inventory);
    const movies = await adapter.searchMovies("Running");
    const shows = await adapter.getShowtimes(movies[0], { date: "2026-11-17" });
    expect(shows.map((s) => s.id)).toEqual(["show-open"]);
    expect(shows[0].hall.name).toBe("Hall 1");
    expect(
      await adapter.getShowtimes(movies[0], {
        date: "2026-11-17",
        minAvailableSeats: 9,
      }),
    ).toEqual([]);
  });
  it("classifies a started show separately from an open future show", () => {
    const facts: Pick<
      LiveShow,
      | "sourceStatus"
      | "salesChannel"
      | "startsAt"
      | "onlineSalesCloseAt"
      | "availableKnown"
      | "availableSeats"
      | "branchActive"
    > = {
      sourceStatus: "Selling",
      salesChannel: "Both",
      startsAt: "2026-11-16T05:00:00Z",
      onlineSalesCloseAt: "2026-11-16T04:00:00Z",
      availableKnown: true,
      availableSeats: 8,
      branchActive: true,
    };
    expect(ticketStatus(facts, now)).toBe("started");
    expect(
      ticketStatus(
        {
          ...facts,
          startsAt: "2026-11-17T05:00:00Z",
          onlineSalesCloseAt: "2026-11-17T04:00:00Z",
          branchActive: false,
        },
        now,
      ),
    ).toBe("closed");
  });
  it("negative-caches failed hall metadata lookups and unblocks aborted fresh() callers immediately", async () => {
    const fixture = inventoryFixture();
    let seatMapRequests = 0;
    const inventory = new LiveInventoryService(
      async (url, signal) => {
        if (url.includes("/seat-maps/")) {
          seatMapRequests++;
          throw new Error("Metadata 404");
        }
        return fixture.fetcher(url, signal);
      },
      { now: () => now },
    );
    await inventory.refresh();
    expect(seatMapRequests).toBe(2);
    await inventory.refresh();
    // Second 1s tick must not re-fetch failing seat-map metadata within negative-cache window
    expect(seatMapRequests).toBe(2);
    expect(inventory.snapshot().warnings).toHaveLength(2);

    // Aborting a caller's signal unblocks fresh() immediately
    const slowInventory = new LiveInventoryService(
      (_url, signal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), {
            once: true,
          });
        }),
      { now: () => now },
    );
    const controller = new AbortController();
    const pending = slowInventory.fresh(0, controller.signal);
    controller.abort(new Error("Task stopped"));
    await expect(pending).rejects.toThrow("Task stopped");
    await slowInventory.stop();
  });
  it("resolves live monitor targets for upcoming shows while returning undefined for unannounced movies", async () => {
    const fixture = inventoryFixture();
    fixture.movies.push({
      id: "movie-unannounced",
      title: { en: "Unannounced Film" },
      isNowShowing: false,
      isUpcoming: true,
      organizerOrgId: fixture.movies[0].organizerOrgId,
      formats: ["2D"],
      duration: 110,
      language: "en",
    });
    const inventory = service(fixture);
    await inventory.refresh();
    const adapter = new LiveStarCineplexAdapter(inventory);
    const upcomingTarget = adapter.resolveMonitorTarget({
      targetMovieId: "movie-upcoming",
      movieName: "Upcoming Film",
      targetDate: "2026-11-17",
      requiredSeats: 2,
      mode: "monitor",
      source: "live",
      intervalSeconds: 1,
      allowedRows: [],
      preferredTimes: [],
      locationIds: [],
      preferredCategory: "any",
      rowPreference: "center",
      strategy: "best",
      keepTogether: true,
      autoReserve: true,
    });
    expect(upcomingTarget?.show?.id).toBe("show-later");
    expect(upcomingTarget?.url).toContain("/shows/show-later/seats");

    const unannouncedTarget = adapter.resolveMonitorTarget({
      targetMovieId: "movie-unannounced",
      movieName: "Unannounced Film",
      targetDate: "2026-11-17",
      requiredSeats: 2,
      mode: "monitor",
      source: "live",
      intervalSeconds: 1,
      allowedRows: [],
      preferredTimes: [],
      locationIds: [],
      preferredCategory: "any",
      rowPreference: "center",
      strategy: "best",
      keepTogether: true,
      autoReserve: true,
    });
    expect(unannouncedTarget).toBeUndefined();

    // W2: pinned shows that are closed, counter_only, or started must return undefined
    const pinnedBase = {
      movieName: "Running Film",
      targetDate: "2026-11-17",
      requiredSeats: 2,
      mode: "monitor" as const,
      source: "live" as const,
      intervalSeconds: 1,
      allowedRows: [],
      preferredTimes: [],
      locationIds: [],
      preferredCategory: "any" as const,
      rowPreference: "center" as const,
      strategy: "best" as const,
      keepTogether: true,
      autoReserve: true,
    };
    expect(
      adapter.resolveMonitorTarget({
        ...pinnedBase,
        targetShowId: "show-closed",
      }),
    ).toBeUndefined();
    expect(
      adapter.resolveMonitorTarget({
        ...pinnedBase,
        targetShowId: "show-counter",
      }),
    ).toBeUndefined();
    expect(
      adapter.resolveMonitorTarget({
        ...pinnedBase,
        targetShowId: "show-later",
      })?.show?.id,
    ).toBe("show-later");

    // Verify started pinned show also returns undefined
    const startedInventory = new LiveInventoryService(fixture.fetcher, {
      now: () => Date.parse("2026-11-18T00:00:00Z"),
    });
    await startedInventory.refresh();
    const startedAdapter = new LiveStarCineplexAdapter(startedInventory);
    expect(
      startedAdapter.resolveMonitorTarget({
        ...pinnedBase,
        targetShowId: "show-open",
      }),
    ).toBeUndefined();
  });

  it("skips individual malformed shows with warnings and promotes IMAX 3D hall format", async () => {
    const fixture = inventoryFixture();
    // Inject one malformed show missing hallId and one 3D show in an IMAX hall
    fixture.shows.push({
      ...fixture.shows[0],
      id: "show-malformed",
      hallId: "",
    });
    fixture.shows[0].format = "3D";
    const inventory = new LiveInventoryService(
      async (url, signal) => {
        if (url.includes(`/seat-maps/${fixture.shows[0].seatMapId}`)) {
          return {
            hallId: fixture.shows[0].hallId,
            name: "IMAX Hall Seat Map",
          };
        }
        return fixture.fetcher(url, signal);
      },
      { now: () => now },
    );
    await inventory.refresh();
    const data = inventory.snapshot();
    expect(data.status).toBe("live");
    expect(data.shows.some((s) => s.id === "show-open")).toBe(true);
    expect(data.shows.some((s) => s.id === "show-malformed")).toBe(false);
    expect(data.warnings.some((w) => w.includes("Skipped 1 show"))).toBe(true);
    expect(data.shows.find((s) => s.id === "show-open")?.screenType).toBe(
      "imax",
    );
  });

  it("normalizes interleaved sections, orientation reversal, non-1 starting columns, and aisle gaps accurately", () => {
    // Mirrors Bashundhara / SKS Tower interleaved Semi Recliner row + Centrepoint col>=3 + R->L visual order
    const layout = normalizeSeatMapLayout(
      "map-interleaved",
      {
        id: "map-interleaved",
        hallId: "hall-1-id",
        name: "Hall 1 Seat Map",
        orientation: { reverseRowOrder: true, reverseColumnOrder: true },
        sections: [
          {
            name: "Premium",
            category: "premium",
            price: 50000,
            rows: [
              {
                rowLabel: "F",
                rowIndex: 0,
                seats: [
                  { label: "F1", column: 3, width: 1, wheelchair: false },
                  { label: "F2", column: 4, width: 1, wheelchair: false },
                  // column 5 gap
                  { label: "F3", column: 6, width: 1, wheelchair: false },
                ],
              },
              {
                rowLabel: "A",
                rowIndex: 2,
                seats: [
                  { label: "A1", column: 3, width: 1, wheelchair: false },
                  { label: "A2", column: 4, width: 1, wheelchair: false },
                  { label: "A3", column: 6, width: 1, wheelchair: false },
                ],
              },
            ],
          },
          {
            name: "Semi Recliner",
            category: "semi-recliner",
            price: 60000,
            rows: [
              {
                rowLabel: "E",
                rowIndex: 1,
                seats: [
                  { label: "E1", column: 4, width: 1, wheelchair: false },
                  { label: "E2", column: 6, width: 1, wheelchair: false },
                ],
              },
            ],
          },
        ],
      },
      { branchName: "Star Cineplex (Bashundhara City)", locationId: "bashundhara" },
    );

    expect(layout.hallName).toBe("Hall 1");
    expect(layout.hallNumber).toBe(1);
    expect(layout.totalSeats).toBe(8);
    expect(layout.rowCount).toBe(3);
    // Columns 3..6 -> 4 columns (no phantom columns 1..2)
    expect(layout.columnCount).toBe(4);
    // reverseRowOrder=true puts highest rowIndex (A) at top -> A, E, F
    expect(layout.rows).toEqual(["A", "E", "F"]);
    expect(layout.categories).toEqual(["premium", "semi-recliner"]);
    // Interleaved Semi Recliner splits Premium into 3 visual bands
    expect(layout.sections.map((s) => `${s.name}:${s.rows.map((r) => r.label).join(",")}`)).toEqual([
      "Premium:A",
      "Semi Recliner:E",
      "Premium:F",
    ]);
    // reverseColumnOrder=true puts col 6 on the left, col 5 gap, then col 4, col 3
    expect(
      layout.sections[0].rows[0].cells.map((c) =>
        c.type === "seat" ? c.normalizedLabel : "GAP",
      ),
    ).toEqual(["A3", "GAP", "A2", "A1"]);
    expect(layout.sections[1].price).toBe(600);
  });

  it("enriches LiveHall catalog, caches seat maps, and serves /api/live/halls and /api/live/seat-map endpoints", async () => {
    const fixture = inventoryFixture();
    const inventory = service(fixture);
    await inventory.refresh();

    // Enriched halls should already have real metadata from load() with 0 extra fetches
    const snap = inventory.snapshot();
    const hall1 = snap.halls.find((h) => h.id === "hall-one");
    const hall2 = snap.halls.find((h) => h.id === "hall-two");
    expect(hall1).toMatchObject({
      hallNumber: 1,
      locationId: "bashundhara",
      seatMapId: "map-one",
      totalSeats: 30,
      rowCount: 3,
      rows: ["D", "E", "F"],
      categories: ["regular", "semi-recliner"],
      screenTypes: ["2d"],
    });
    expect(hall2).toMatchObject({
      locationId: "sony-square",
      seatMapId: "map-two",
      totalSeats: 30,
      rowCount: 3,
      rows: ["D", "E", "F"],
      categories: ["vip"],
    });

    const fetchesBefore = fixture.requests.filter((u) =>
      u.includes("/seat-maps/"),
    ).length;
    const cachedMap = await inventory.getSeatMap("map-one");
    expect(cachedMap.hallName).toBe("Hall 1");
    expect(cachedMap.branchName).toBe("Star Cineplex (Bashundhara City)");
    expect(cachedMap.locationId).toBe("bashundhara");
    expect(
      fixture.requests.filter((u) => u.includes("/seat-maps/")).length,
    ).toBe(fetchesBefore);

    // LiveStarCineplexAdapter.getSeatMap() must reuse inventory's cached layout without calling global fetch
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    try {
      const adapter = new LiveStarCineplexAdapter(inventory);
      const showOpen = snap.shows.find((s) => s.id === "show-open")!;
      const seatMap = await adapter.getSeatMap(showOpen);
      expect(seatMap.rows.get("E")).toHaveLength(10);
      // Aisle gap at column 5 must split adjacency between E4 (col 4) and E5 (col 6)
      const e4 = seatMap.rows.get("E")!.find((s) => s.label === "E4")!;
      expect(e4.adjacentSeatIds).not.toContain("E-E5");
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }

    const runner = {
      snapshot: () => ({
        tasks: [],
        browser: { connected: false, pages: 0, headless: true },
        startedAt: new Date(now).toISOString(),
        version: "0.2.0",
      }),
    } as unknown as BotRunner;
    const { server, closeEvents } = createBotServer(runner, { inventory });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("No server address");
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      // GET /api/live/halls + locationId filter
      const hallsRes = await fetch(`${baseUrl}/api/live/halls`);
      expect(hallsRes.status).toBe(200);
      const hallsJson = await hallsRes.json();
      expect(hallsJson.halls).toHaveLength(2);
      expect(hallsJson.branches).toHaveLength(2);

      const filteredRes = await fetch(
        `${baseUrl}/api/live/halls?locationId=bashundhara`,
      );
      expect(filteredRes.status).toBe(200);
      const filteredJson = await filteredRes.json();
      expect(filteredJson.halls.map((h: { id: string }) => h.id)).toEqual([
        "hall-one",
      ]);

      // GET /api/live/seat-map/:seatMapId
      const byIdRes = await fetch(`${baseUrl}/api/live/seat-map/map-one`);
      expect(byIdRes.status).toBe(200);
      const byIdJson = await byIdRes.json();
      expect(byIdJson.seatMapId).toBe("map-one");
      expect(byIdJson.sections).toHaveLength(2);
      expect(byIdJson.sections[0].rows[0].cells[4]).toMatchObject({
        type: "gap",
        column: 5,
      });

      // GET /api/live/seat-map?hallId=... and ?showId=...
      const byHallRes = await fetch(
        `${baseUrl}/api/live/seat-map?hallId=hall-two`,
      );
      expect(byHallRes.status).toBe(200);
      const byHallJson = await byHallRes.json();
      expect(byHallJson.seatMapId).toBe("map-two");
      expect(byHallJson.orientation.reverseColumnOrder).toBe(true);
      expect(byHallJson.sections[0].rows[0].cells[0].normalizedLabel).toBe(
        "D10",
      );

      const byShowRes = await fetch(
        `${baseUrl}/api/live/seat-map?showId=show-open`,
      );
      expect(byShowRes.status).toBe(200);
      expect((await byShowRes.json()).seatMapId).toBe("map-one");

      // Error handling: 400 on missing/invalid ID, 404 on unknown seatMapId/hallId
      expect((await fetch(`${baseUrl}/api/live/seat-map`)).status).toBe(400);
      expect(
        (await fetch(`${baseUrl}/api/live/seat-map/bad%20id!`)).status,
      ).toBe(400);
      expect(
        (await fetch(`${baseUrl}/api/live/seat-map/nonexistent-map`)).status,
      ).toBe(404);
      expect(
        (await fetch(`${baseUrl}/api/live/seat-map?hallId=unknown-hall`))
          .status,
      ).toBe(404);
    } finally {
      closeEvents();
      server.closeAllConnections?.();
      await new Promise<void>((done) => server.close(() => done()));
    }
  });
});
