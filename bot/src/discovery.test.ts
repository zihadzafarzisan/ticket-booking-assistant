import { describe, expect, it, vi } from "vitest";
import {
  DiscoveryService,
  eligibleBlocks,
  matchesPreferredHall,
  matchesPreferredShowtime,
  progressiveFallbackRows,
} from "./discovery";
import {
  DEFAULT_WEIGHTS,
  DemoAdapter,
  StarCineplexAdapter,
  createSeatBlock,
  detectSeatBlocks,
  matchesLocation,
  rankResults,
  scoreResult,
  selectOptimalSeats,
  type Seat,
  type SeatMap,
  type Showtime,
} from "../../packages/core/src";
import { validateTask } from "./contracts";
const input = () =>
  validateTask({
    movieName: "Demo film",
    targetDate: "2099-12-01",
    requiredSeats: 2,
    source: "demo",
    autoReserve: false,
    allowedRows: ["B", "C", "D"],
    locationIds: [],
    preferredTimes: ["afternoon"],
  });
describe("standalone discovery", () => {
  it("uses the selected catalog movie ID instead of another title match", async () => {
    const demo = new DemoAdapter();
    vi.spyOn(demo, "searchMovies").mockResolvedValue([
      { id: "wrong-movie", title: "Demo film" },
      { id: "chosen-movie", title: "Demo film" },
    ]);
    const shows = vi.spyOn(demo, "getShowtimes");
    await new DiscoveryService(demo, demo).search(
      { ...input(), targetMovieId: "chosen-movie" },
      new AbortController().signal,
    );
    expect(shows).toHaveBeenCalledOnce();
    expect(shows.mock.calls[0][0].id).toBe("chosen-movie");
    expect(() => validateTask({ ...input(), targetMovieId: "../bad" })).toThrow(
      "selected movie",
    );
    expect(() =>
      validateTask({ ...input(), openPaymentGateway: "true" }),
    ).toThrow("openPaymentGateway");
  });
  it("pins a live-selected mission to the exact show ID", async () => {
    const config = { ...input(), targetShowId: "demo-show-1" };
    const results = await new DiscoveryService(
      new DemoAdapter(),
      new DemoAdapter(),
    ).search(config, new AbortController().signal);
    expect(results.length).toBeGreaterThan(0);
    expect(
      results.every((result) => result.showtime.id === "demo-show-1"),
    ).toBe(true);
    await expect(
      new DiscoveryService().search(
        { ...config, targetShowId: "not-published" },
        new AbortController().signal,
      ),
    ).rejects.toThrow("selected show");
  });
  it("explains a selected show conflicting with branch or time filters", async () => {
    const discovery = new DiscoveryService(
      new DemoAdapter(),
      new DemoAdapter(),
    );
    await expect(
      discovery.search(
        {
          ...input(),
          targetShowId: "demo-show-0",
          locationIds: ["sony-square"],
          preferredTimes: [],
        },
        new AbortController().signal,
      ),
    ).rejects.toThrow("branch filter excludes");
    await expect(
      discovery.search(
        { ...input(), targetShowId: "demo-show-0" },
        new AbortController().signal,
      ),
    ).rejects.toThrow("time filter excludes");
  });
  it("never merges explicitly disconnected seats into a together candidate", () => {
    const seats = [1, 2].map((number) => ({
      id: `B${number}`,
      row: "B",
      number,
      label: `B${number}`,
      status: "available" as const,
      adjacentSeatIds: [] as string[],
      x: number * 25,
      y: 0,
    }));
    const map: SeatMap = {
      rows: new Map([["B", seats]]),
      blocks: [],
      cinemaId: "demo",
      movieId: "m",
      showtimeId: "s",
      hallName: "Hall",
      screenType: "standard",
      totalSeats: 2,
      availableSeats: 2,
      fetchedAt: new Date(),
    };
    expect(eligibleBlocks(map, input())).toEqual([]);
    expect(
      eligibleBlocks(map, { ...input(), keepTogether: false }),
    ).toHaveLength(1);
  });
  it("carries date, time and row constraints through discovery", async () => {
    const results = await new DiscoveryService(
      new DemoAdapter(),
      new DemoAdapter(),
    ).search(input(), new AbortController().signal);
    expect(results.length).toBeGreaterThan(0);
    for (const result of results) {
      expect(result.showtime.date).toBe("2099-12-01");
      expect(result.showtime.time < "17:00").toBe(true);
      expect(["B", "C", "D"]).toContain(result.seatBlock.row);
      expect(result.seatLabels).toHaveLength(2);
      expect(result.simulated).toBe(true);
    }
  });
  it("does not relax a branch that has no matches", async () => {
    const config = input();
    config.locationIds = ["not-a-branch"];
    const results = await new DiscoveryService().search(
      config,
      new AbortController().signal,
    );
    expect(results).toEqual([]);
  });
  it("rejects incomplete groups and requires opt-in for splitting", () => {
    const rows = new Map(
      ["B", "C"].map((row) => [
        row,
        [
          {
            id: row + "1",
            row,
            number: 1,
            label: row + "1",
            status: "available" as const,
          },
        ],
      ]),
    );
    const map: SeatMap = {
      rows,
      blocks: [],
      cinemaId: "demo",
      movieId: "m",
      showtimeId: "s",
      hallName: "hall",
      screenType: "standard",
      totalSeats: 2,
      availableSeats: 2,
      fetchedAt: new Date(),
    };
    expect(eligibleBlocks(map, input())).toEqual([]);
    expect(
      eligibleBlocks(map, { ...input(), keepTogether: false }),
    ).toHaveLength(1);
    expect(
      eligibleBlocks(map, {
        ...input(),
        requiredSeats: 3,
        keepTogether: false,
      }),
    ).toEqual([]);
  });
  it("keeps centerScore in [0, 1] using full row width and ranks cheaper shows higher", () => {
    const rowSeats = Array.from({ length: 12 }, (_, idx) => ({
      id: `B${idx + 1}`,
      row: "B",
      number: idx + 1,
      label: `B${idx + 1}`,
      status:
        idx + 1 === 6 || idx + 1 === 7 || idx + 1 === 10 || idx + 1 === 11
          ? ("available" as const)
          : ("occupied" as const),
    }));
    const map: SeatMap = {
      rows: new Map([["B", rowSeats]]),
      blocks: [],
      cinemaId: "demo",
      movieId: "m",
      showtimeId: "s",
      hallName: "Hall",
      screenType: "standard",
      totalSeats: 12,
      availableSeats: 4,
      fetchedAt: new Date(),
    };
    const blocks = detectSeatBlocks(map, { requiredSeats: 2 });
    expect(blocks).toHaveLength(2);
    for (const block of blocks) {
      expect(block.centerScore).toBeGreaterThanOrEqual(0);
      expect(block.centerScore).toBeLessThanOrEqual(1);
    }
    const centerBlock = blocks.find((b) => b.startSeat === "B6")!;
    const edgeBlock = blocks.find((b) => b.startSeat === "B10")!;
    expect(centerBlock.centerScore).toBeGreaterThan(edgeBlock.centerScore);

    const baseShow: Showtime = {
      id: "s1",
      movie: { id: "m", title: "Film" },
      cinema: { id: "star-cineplex", name: "Star Cineplex", location: "Dhaka" },
      hall: { id: "h1", name: "Hall 1", screenType: "2d", capacity: 12 },
      date: "2099-12-01",
      time: "18:00",
      screenType: "2d",
      price: 500,
      currency: "BDT",
      availableSeats: 4,
      totalSeats: 12,
      bookingUrl: "https://kichole.com/shows/s1/seats",
    };
    const ranked = rankResults([
      { showtime: { ...baseShow, id: "expensive", price: 1200 }, seatBlock: centerBlock },
      { showtime: { ...baseShow, id: "cheap", price: 450 }, seatBlock: centerBlock },
    ]);
    expect(ranked[0].showtime.id).toBe("cheap");
    expect(ranked[0].priceScore).toBeGreaterThan(ranked[1].priceScore);

    // Prime center rows (C/D/E) must strictly outscore back rows (M) and front row (A) on open rows
    const fullRow = (row: string) =>
      detectSeatBlocks(
        {
          ...map,
          rows: new Map([
            [
              row,
              Array.from({ length: 12 }, (_, idx) => ({
                id: `${row}${idx + 1}`,
                row,
                number: idx + 1,
                label: `${row}${idx + 1}`,
                status: "available" as const,
              })),
            ],
          ]),
        },
        { requiredSeats: 10 },
      )[0];
    const byRow = rankResults(
      ["M", "A", "G", "B", "D"].map((row) => ({
        showtime: baseShow,
        seatBlock: fullRow(row),
      })),
    );
    expect(byRow.map((r) => r.seatBlock.row)).toEqual(["D", "B", "G", "M", "A"]);

    // Live arm-grouped rows (A:0, M:0, D:0) must still pick prime row D first under center preference
    const armMap: SeatMap = {
      ...map,
      rows: new Map(
        ["A", "M", "D"].map((row) => [
          `${row}:0`,
          Array.from({ length: 12 }, (_, idx) => ({
            id: `${row}${idx + 1}`,
            row,
            number: idx + 1,
            label: `${row}${idx + 1}`,
            status: "available" as const,
          })),
        ]),
      ),
    };
    const chosen = eligibleBlocks(armMap, {
      ...input(),
      allowedRows: [],
      requiredSeats: 10,
      rowPreference: "center",
    });
    expect(chosen[0].row).toBe("D:0");
  });
  it("never synthesizes fake occupied seats or fails open in StarCineplexAdapter", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
      if (String(url).includes("/seat-maps/")) {
        return new Response(
          JSON.stringify({
            sections: [
              {
                name: "Main",
                rows: [
                  {
                    rowLabel: "J",
                    seatCount: 4,
                    startColumn: 1,
                    rowIndex: 0,
                    seats: [
                      { label: "J1", column: 1 },
                      { label: "J2", column: 2 },
                      // Aisle gap at column 3
                      { label: "J3", column: 4 },
                      { label: "J4", column: 5 },
                    ],
                  },
                ],
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("Service Unavailable", { status: 503 });
    });
    try {
      const adapter = new StarCineplexAdapter();
      const show: Showtime = {
        id: "show-1",
        movie: { id: "m1", title: "Film" },
        cinema: { id: "star-cineplex", name: "Star Cineplex", location: "Dhaka" },
        hall: { id: "h1", name: "Hall 1", screenType: "2d", capacity: 4 },
        date: "2099-12-01",
        time: "18:00",
        screenType: "2d",
        price: 500,
        currency: "BDT",
        availableSeats: 0,
        totalSeats: 4,
        seatMapId: "map-j",
        bookingUrl: "https://kichole.com/shows/show-1/seats",
      };
      const soldOut = await adapter.getSeatMap(show);
      expect(soldOut.availableSeats).toBe(0);
      expect(
        soldOut.rows.get("J")?.every((seat) => seat.status === "occupied"),
      ).toBe(true);

      const open = await adapter.getSeatMap({ ...show, availableSeats: 2 });
      expect(open.availableSeats).toBe(2);
      const jSeats = open.rows.get("J")!;
      expect(jSeats.every((seat) => seat.status === "available")).toBe(true);
      // Column gap between J2 (col 2) and J3 (col 4) must split blocks
      const blocks = detectSeatBlocks(open, { requiredSeats: 2 });
      expect(blocks).toHaveLength(2);
      expect(blocks.map((b) => b.startSeat).sort()).toEqual(["J1", "J3"]);

      const recheck = await adapter.recheckAvailability("show-1", 2);
      expect(recheck).toEqual({ available: false, remainingSeats: 0 });
    } finally {
      fetchMock.mockRestore();
    }
  });
  it("supports exact targetSeats with strict exactSeatsOnly vs contiguous fallback", () => {
    const seats = [1, 2, 3, 4, 5, 6, 7, 8].map((number) => ({
      id: `E${number}`,
      row: "E",
      number,
      label: `E${number}`,
      status: number === 6 ? ("occupied" as const) : ("available" as const),
    }));
    const map: SeatMap = {
      rows: new Map([["E", seats]]),
      blocks: [],
      cinemaId: "star-cineplex",
      movieId: "m1",
      showtimeId: "s1",
      hallName: "Hall 1",
      screenType: "2d",
      totalSeats: 8,
      availableSeats: 7,
      fetchedAt: new Date(),
    };
    // Exact E5, E6 with E6 occupied: exactSeatsOnly returns [], fallback returns best contiguous block
    expect(
      eligibleBlocks(map, {
        ...input(),
        allowedRows: ["E"],
        targetSeats: ["E5", "E6"],
        exactSeatsOnly: true,
      }),
    ).toEqual([]);
    const fallback = eligibleBlocks(map, {
      ...input(),
      allowedRows: ["E"],
      targetSeats: ["E5", "E6"],
      exactSeatsOnly: false,
    });
    expect(fallback.length).toBeGreaterThan(0);
    expect(fallback[0].id.startsWith("exact-")).toBe(false);

    // Once E6 opens, exact block E5-E6 ranks first
    seats[5].status = "available";
    const exactOnly = eligibleBlocks(map, {
      ...input(),
      allowedRows: ["E"],
      targetSeats: ["E5", "E6"],
      exactSeatsOnly: true,
    });
    expect(exactOnly).toHaveLength(1);
    expect(exactOnly[0].id).toBe("exact-E5-E6");
    expect(exactOnly[0].seats.map((s) => s.label)).toEqual(["E5", "E6"]);

    const withFallback = eligibleBlocks(map, {
      ...input(),
      allowedRows: ["E"],
      targetSeats: ["E5", "E6"],
      exactSeatsOnly: false,
    });
    expect(withFallback[0].id).toBe("exact-E5-E6");
  });
  it("returns empty instead of throwing for pinned upcoming targetShowId in monitor mode and filters hall/showtime", async () => {
    const demo = new DemoAdapter();
    const discovery = new DiscoveryService(demo, demo);
    // Monitor mode on not-yet-open/unpublished pinned show returns [] cleanly
    const monitored = await discovery.search(
      {
        ...input(),
        mode: "monitor",
        targetShowId: "not-yet-open-show",
      },
      new AbortController().signal,
    );
    expect(monitored).toEqual([]);

    // Exact showtime filter matches only that HH:MM show
    const allDemo = await discovery.search(
      { ...input(), preferredTimes: [] },
      new AbortController().signal,
    );
    const sampleTime = allDemo[0].showtime.time.slice(0, 5);
    const byTime = await discovery.search(
      { ...input(), preferredTimes: [], preferredShowtime: sampleTime },
      new AbortController().signal,
    );
    expect(byTime.length).toBeGreaterThan(0);
    expect(
      byTime.every((r) => r.showtime.time.slice(0, 5) === sampleTime),
    ).toBe(true);

    // Preferred hall filter
    const sampleHall = allDemo[0].showtime.hall.name;
    const byHall = await discovery.search(
      { ...input(), preferredTimes: [], preferredHall: sampleHall },
      new AbortController().signal,
    );
    expect(byHall.length).toBeGreaterThan(0);
    expect(
      byHall.every((r) =>
        r.showtime.hall.name.toLowerCase().includes(sampleHall.toLowerCase()),
      ),
    ).toBe(true);

    // W2: in monitor mode, a pinned targetShowId conflicting with location/time/showtime/hall returns [] instead of throwing
    expect(
      await discovery.search(
        {
          ...input(),
          mode: "monitor",
          targetShowId: "demo-show-0",
          locationIds: ["sony-square"],
          preferredTimes: [],
        },
        new AbortController().signal,
      ),
    ).toEqual([]);
    expect(
      await discovery.search(
        {
          ...input(),
          mode: "monitor",
          targetShowId: "demo-show-0",
          preferredTimes: ["afternoon"],
        },
        new AbortController().signal,
      ),
    ).toEqual([]);
    expect(
      await discovery.search(
        {
          ...input(),
          mode: "monitor",
          targetShowId: "demo-show-0",
          preferredTimes: [],
          preferredShowtime: "23:55",
        },
        new AbortController().signal,
      ),
    ).toEqual([]);
    expect(
      await discovery.search(
        {
          ...input(),
          mode: "monitor",
          targetShowId: "demo-show-0",
          preferredTimes: [],
          preferredHall: "Nonexistent Hall 99",
        },
        new AbortController().signal,
      ),
    ).toEqual([]);
  });

  it("progressively falls back up to 3 nearby subsequent rows (E -> F -> G -> H) and never jumps to distant rows like S or front row A", () => {
    expect(
      progressiveFallbackRows(["A", "B", "C", "D", "E", "F", "G", "H"], ["E"]),
    ).toEqual(["F", "G", "H"]);

    expect(
      progressiveFallbackRows(
        ["A", "B", "C", "D", "E", "F", "G", "H", "I", "J", "K", "L", "S"],
        ["G", "H"],
      ),
    ).toEqual(["I", "J", "K"]);

    // Skipped cinema letter I still checks at most 3 nearby rows (J, K, L) and never Row S
    expect(
      progressiveFallbackRows(
        ["A", "G", "H", "J", "K", "L", "M", "S"],
        ["G", "H"],
      ),
    ).toEqual(["J", "K", "L"]);

    // Even in a sparse map with only G, H, S, never jump 11 letters to Row S
    expect(progressiveFallbackRows(["G", "H", "S"], ["G", "H"])).toEqual([]);

    const buildMap = (occupiedRows: string[]): SeatMap => {
      const occupied = new Set(occupiedRows);
      const rows = new Map(
        ["A", "D", "E", "F", "G", "H", "I", "J", "K", "S"].map((row) => [
          row,
          Array.from(
            { length: row === "S" ? 16 : 6 },
            (_, idx) => ({
              id: `${row}${idx + 1}`,
              row,
              number: idx + 1,
              label: `${row}${idx + 1}`,
              status: occupied.has(row)
                ? ("occupied" as const)
                : ("available" as const),
            }),
          ),
        ]),
      );
      return {
        rows,
        blocks: [],
        cinemaId: "star-cineplex",
        movieId: "m1",
        showtimeId: "s1",
        hallName: "Hall 1",
        screenType: "2d",
        totalSeats: 70,
        availableSeats: 70,
        fetchedAt: new Date(),
      };
    };

    const rowEInput = {
      ...input(),
      allowedRows: ["E"],
      requiredSeats: 2,
      exactSeatsOnly: false,
    };

    // Row E free -> picks E
    expect(eligibleBlocks(buildMap([]), rowEInput)[0]?.row).toBe("E");

    // Row E full -> falls back to F
    expect(eligibleBlocks(buildMap(["E"]), rowEInput)[0]?.row).toBe("F");

    // Rows E & F full -> falls back to G
    expect(eligibleBlocks(buildMap(["E", "F"]), rowEInput)[0]?.row).toBe("G");

    // Rows E, F, G full -> falls back to H (3rd nearby row)
    expect(eligibleBlocks(buildMap(["E", "F", "G"]), rowEInput)[0]?.row).toBe(
      "H",
    );

    // Rows E, F, G, H all full -> does NOT jump to Row I/S or backward to D/A
    expect(
      eligibleBlocks(buildMap(["E", "F", "G", "H"]), rowEInput),
    ).toEqual([]);

    // Centrepoint regression: ["G", "H"] with 14 seats required must NEVER jump to Row S (16 seats)
    expect(
      eligibleBlocks(buildMap([]), {
        ...input(),
        allowedRows: ["G", "H"],
        requiredSeats: 14,
        exactSeatsOnly: false,
      }),
    ).toEqual([]);

    // Explicit allowRowFallback: false enforces strict row match
    expect(
      eligibleBlocks(buildMap(["E"]), {
        ...rowEInput,
        allowRowFallback: false,
      }),
    ).toEqual([]);
  });

  it("matches Chattogram branches strictly by venueId, preserves VIP blocks in mixed rows, and avoids split seats in selectOptimalSeats", () => {
    const finlayShow = {
      venueId: "ec41bb92-83ea-4eeb-939f-67b1c6ab51bd",
      cinema: {
        id: "star-cineplex",
        name: "Star Cineplex (Finlay Square, Chattogram)",
        location: "Chattogram",
      },
    } as Showtime;
    expect(matchesLocation(finlayShow, ["chattogram-bali"])).toBe(false);
    expect(matchesLocation(finlayShow, ["chattogram-finlay"])).toBe(true);

    // Mixed VIP + Regular row must preserve both VIP blocks instead of merging & discarding
    const mixedSeats: Seat[] = [
      { id: "E1", row: "E", number: 1, label: "E1", status: "available", category: "vip" },
      { id: "E2", row: "E", number: 2, label: "E2", status: "available", category: "vip" },
      { id: "E3", row: "E", number: 3, label: "E3", status: "available", category: "regular" },
      { id: "E4", row: "E", number: 4, label: "E4", status: "available", category: "vip" },
      { id: "E5", row: "E", number: 5, label: "E5", status: "available", category: "vip" },
    ];
    const mixedMap: SeatMap = {
      rows: new Map([["E", mixedSeats]]),
      blocks: [],
      cinemaId: "star-cineplex",
      movieId: "m1",
      showtimeId: "s1",
      hallName: "Hall 1",
      screenType: "2d",
      totalSeats: 5,
      availableSeats: 5,
      fetchedAt: new Date(),
    };
    const vipBlocks = eligibleBlocks(mixedMap, {
      ...input(),
      allowedRows: ["E"],
      requiredSeats: 2,
      preferredCategory: "vip",
      exactSeatsOnly: false,
    });
    expect(vipBlocks).toHaveLength(2);

    // selectOptimalSeats must return a contiguous run even if a "selected" seat splits the block
    const splitBlock = createSeatBlock("E", [
      { id: "E1", row: "E", number: 1, label: "E1", status: "available" },
      { id: "E2", row: "E", number: 2, label: "E2", status: "selected" },
      { id: "E3", row: "E", number: 3, label: "E3", status: "available" },
      { id: "E4", row: "E", number: 4, label: "E4", status: "available" },
    ]);
    expect(selectOptimalSeats(splitBlock, 2).map((s) => s.label)).toEqual([
      "E3",
      "E4",
    ]);

    // Progressive fallback rows keep positive seatQualityScore when allowRowFallback is enabled
    const fallbackScore = scoreResult(
      {
        ...finlayShow,
        id: "s1",
        movie: { id: "m1", title: "Film" },
        hall: { id: "h1", name: "Hall 1", screenType: "2d", capacity: 40 },
        date: "2099-12-01",
        time: "19:00",
        screenType: "2d",
        price: 500,
        currency: "BDT",
        availableSeats: 10,
        totalSeats: 40,
        bookingUrl: "https://kichole.com/shows/s1/seats",
      },
      createSeatBlock("F", mixedSeats.slice(0, 2)),
      DEFAULT_WEIGHTS,
      { allowedRows: ["E"], allowRowFallback: true },
    );
    expect(fallbackScore.seatQualityScore).toBeGreaterThan(0);
  });

  it("ranks halls containing the requested row strictly above fallback-only halls even when fallback hall has higher format/price score", async () => {
    const showHallWithTargetRow: Showtime = {
      id: "show-hall-1",
      movie: { id: "m1", title: "Blockbuster" },
      cinema: {
        id: "star-cineplex",
        name: "Star Cineplex (SKS Tower)",
        location: "Dhaka",
      },
      hall: { id: "hall-1", name: "Hall 1", screenType: "standard", capacity: 80 },
      date: "2099-12-01",
      time: "19:00",
      screenType: "standard",
      price: 700,
      currency: "BDT",
      availableSeats: 40,
      totalSeats: 80,
      bookingUrl: "https://kichole.com/shows/show-hall-1/seats",
    };
    const showFallbackHall: Showtime = {
      ...showHallWithTargetRow,
      id: "show-hall-3",
      hall: { id: "hall-3", name: "Hall 3 IMAX", screenType: "imax", capacity: 80 },
      screenType: "imax",
      price: 400,
      bookingUrl: "https://kichole.com/shows/show-hall-3/seats",
    };

    const makeMap = (showtimeId: string, rows: string[], fullRows: string[] = []): SeatMap => {
      const full = new Set(fullRows);
      return {
        cinemaId: "star-cineplex",
        movieId: "m1",
        showtimeId,
        hallName: showtimeId,
        screenType: "standard",
        totalSeats: rows.length * 6,
        availableSeats: rows.length * 6,
        fetchedAt: new Date(),
        blocks: [],
        rows: new Map(
          rows.map((row) => [
            row,
            [1, 2, 3, 4, 5, 6].map((n) => ({
              id: `${row}${n}`,
              row,
              number: n,
              label: `${row}${n}`,
              status: full.has(row) ? ("occupied" as const) : ("available" as const),
            })),
          ]),
        ),
      };
    };

    const adapter = {
      id: "star-cineplex",
      name: "Star Cineplex",
      supportedDomains: ["kichole.com"],
      config: { enabled: true, priority: 1, timeout: 5000 },
      searchMovies: async () => [{ id: "m1", title: "Blockbuster" }],
      getShowtimes: async () => [showFallbackHall, showHallWithTargetRow],
      getSeatMap: async (show: Showtime) =>
        show.id === "show-hall-1"
          ? makeMap(show.id, ["E", "F", "G", "H"])
          : makeMap(show.id, ["A", "B", "C", "D", "E", "F"], ["E"]), // Row E full -> falls back to F
      selectSeats: async () => ({ success: true }),
      addToCart: async () => ({ success: true }),
      checkout: async () => ({ success: true }),
      canHandleUrl: () => true,
      validate: () => ({ valid: true, errors: [] }),
      getStatus: () => ({ healthy: true, message: "ok" }),
    };

    const discovery = new DiscoveryService(adapter);
    const results = await discovery.search(
      validateTask({
        movieName: "Blockbuster",
        targetDate: "2099-12-01",
        requiredSeats: 2,
        source: "live",
        allowedRows: ["E"],
        allowRowFallback: true,
        preferredTimes: [],
      }),
      new AbortController().signal,
    );
    expect(results.length).toBeGreaterThanOrEqual(2);
    // Hall 1 (direct Row E match) must strictly outrank Hall 3 IMAX (Row F fallback only)
    expect(results[0].showtime.id).toBe("show-hall-1");
    expect(results[0].seatBlock.row).toBe("E");
  });

  it("matches preferredShowtime (24h and 12h AM/PM) and preferredHall (hall number without Hall 1 vs Hall 10 collision, and hall name)", async () => {
    // 1. validateTask normalizes 12h & 24h showtime inputs
    expect(
      validateTask({
        movieName: "Avengers: Doomsday",
        targetDate: "2099-12-18",
        requiredSeats: 2,
        preferredShowtime: "7:30 PM",
        preferredHall: "Hall 5 (VIP)",
      }),
    ).toMatchObject({
      preferredShowtime: "19:30",
      preferredHall: "Hall 5 (VIP)",
    });
    expect(
      validateTask({
        movieName: "Avengers: Doomsday",
        targetDate: "2099-12-18",
        requiredSeats: 2,
        preferredShowtime: "9:05",
        preferredHall: "1",
      }),
    ).toMatchObject({
      preferredShowtime: "09:05",
      preferredHall: "1",
    });

    // 2. matchesPreferredShowtime handles 24h, seconds, and 12h AM/PM
    expect(matchesPreferredShowtime("19:30:00", "19:30")).toBe(true);
    expect(matchesPreferredShowtime("19:30", "7:30 PM")).toBe(true);
    expect(matchesPreferredShowtime("09:15", "9:15 AM")).toBe(true);
    expect(matchesPreferredShowtime("14:00", "19:30")).toBe(false);

    // 3. matchesPreferredHall matches by hall number cleanly without colliding Hall 1 with Hall 10
    const hall1 = { id: "h-1", name: "Hall 1 (2D)" };
    const hall5Vip = { id: "h-5", name: "Hall 5 (VIP)" };
    const hall10 = { id: "h-10", name: "Hall 10 (IMAX)" };

    expect(matchesPreferredHall(hall1, "Hall 1")).toBe(true);
    expect(matchesPreferredHall(hall1, "1")).toBe(true);
    expect(matchesPreferredHall(hall1, "#1")).toBe(true);
    expect(matchesPreferredHall(hall1, "Hall No. 1")).toBe(true);
    expect(matchesPreferredHall(hall10, "Hall 1")).toBe(false);
    expect(matchesPreferredHall(hall10, "1")).toBe(false);
    expect(matchesPreferredHall(hall5Vip, "VIP")).toBe(true);
    expect(matchesPreferredHall(hall5Vip, "5")).toBe(true);
    expect(matchesPreferredHall(hall10, "imax")).toBe(true);
    expect(matchesPreferredHall(hall10, "h-10")).toBe(true);

    // 4. End-to-end DiscoveryService filtering by showtime + hall number
    const makeShow = (id: string, hallName: string, time: string): Showtime => ({
      id,
      movie: { id: "m-doomsday", title: "Avengers: Doomsday" },
      cinema: { id: "star-cineplex", name: "Star Cineplex (Bashundhara City)", location: "Dhaka" },
      hall: { id: `id-${id}`, name: hallName, screenType: "2d", capacity: 10 },
      date: "2099-12-18",
      time,
      screenType: "2d",
      price: 900,
      currency: "BDT",
      availableSeats: 6,
      totalSeats: 10,
      bookingUrl: `https://starcineplex.com/shows/${id}/seats`,
    });
    const shows = [
      makeShow("s1", "Hall 1", "19:30"),
      makeShow("s10", "Hall 10", "19:30"),
      makeShow("s5-early", "Hall 5 (VIP)", "13:55"),
      makeShow("s5-eve", "Hall 5 (VIP)", "19:30"),
    ];
    const adapter = {
      id: "star-cineplex",
      name: "Star Cineplex",
      supportedDomains: ["starcineplex.com"],
      config: { enabled: true, priority: 1, timeout: 5000 },
      searchMovies: async () => [{ id: "m-doomsday", title: "Avengers: Doomsday" }],
      getShowtimes: async () => shows,
      getSeatMap: async (show: Showtime): Promise<SeatMap> => ({
        cinemaId: "star-cineplex",
        movieId: "m-doomsday",
        showtimeId: show.id,
        hallName: show.hall.name,
        screenType: "2d",
        totalSeats: 6,
        availableSeats: 6,
        fetchedAt: new Date(),
        blocks: [],
        rows: new Map([
          [
            "E",
            [1, 2, 3, 4, 5, 6].map((n) => ({
              id: `E${n}`,
              row: "E",
              number: n,
              label: `E${n}`,
              status: "available" as const,
            })),
          ],
        ]),
      }),
      selectSeats: async () => ({ success: true }),
      addToCart: async () => ({ success: true }),
      checkout: async () => ({ success: true }),
      canHandleUrl: () => true,
      validate: () => ({ valid: true, errors: [] }),
      getStatus: () => ({ healthy: true, message: "ok" }),
    };

    const discovery = new DiscoveryService(adapter);
    const hall1Only = await discovery.search(
      validateTask({
        movieName: "Avengers: Doomsday",
        targetDate: "2099-12-18",
        requiredSeats: 2,
        source: "live",
        preferredHall: "1",
        preferredShowtime: "7:30 PM",
      }),
      new AbortController().signal,
    );
    expect(hall1Only.map((r) => r.showtime.id)).toEqual(["s1"]);

    const vipEveOnly = await discovery.search(
      validateTask({
        movieName: "Avengers: Doomsday",
        targetDate: "2099-12-18",
        requiredSeats: 2,
        source: "live",
        preferredHall: "VIP",
        preferredShowtime: "19:30",
      }),
      new AbortController().signal,
    );
    expect(vipEveOnly.map((r) => r.showtime.id)).toEqual(["s5-eve"]);
  });
});
