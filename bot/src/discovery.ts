import {
  StarCineplexAdapter,
  DemoAdapter,
  detectSeatBlocks,
  selectOptimalSeats,
  selectExactSeats,
  createExactSeatBlock,
  fulfillRequiredSeats,
  createCompositeSeatBlock,
  createSeatBlock,
  calculateRowPositionScore,
  rankResults,
  matchesLocation,
  getTimeSlot,
} from "../../packages/core/src";
import type {
  CinemaAdapter,
  SeatMap,
  SeatBlock,
  Seat,
  Showtime,
  Movie,
  ShowtimeFilters,
} from "../../packages/core/src";
import type { Candidate, TaskInput } from "./contracts";
import type { DemoSandboxService } from "./demo-sandbox";
import type { MonitorTarget } from "./live-adapter";

type SignalAwareAdapter = CinemaAdapter & {
  searchMovies(query: string, signal?: AbortSignal): Promise<Movie[]>;
  getShowtimes(
    movie: Movie,
    filters?: ShowtimeFilters,
    signal?: AbortSignal,
  ): Promise<Showtime[]>;
  explainEmptyResult?(
    input: TaskInput,
    signal?: AbortSignal,
  ): Promise<{ title: string; message: string }>;
  resolveMonitorTarget?(input: TaskInput): MonitorTarget | undefined;
};

function matchesHall(show: Showtime, preferredHall?: string): boolean {
  if (!preferredHall) return true;
  const query = preferredHall.trim().toLowerCase();
  return (
    show.hall.id.toLowerCase() === query ||
    show.hall.name.toLowerCase().includes(query)
  );
}

function matchesShowtime(show: Showtime, preferredShowtime?: string): boolean {
  if (!preferredShowtime) return true;
  return show.time.slice(0, 5) === preferredShowtime;
}

export class DiscoveryService {
  constructor(
    private live: CinemaAdapter = new StarCineplexAdapter(),
    private demo: CinemaAdapter = new DemoAdapter(),
    private sandbox?: DemoSandboxService,
    private getBaseUrl?: () => string,
  ) {}
  async explainEmptyResult(
    input: TaskInput,
    signal?: AbortSignal,
  ): Promise<{ title: string; message: string } | undefined> {
    if (input.source === "sandbox") {
      if (!this.sandbox?.snapshot().released) {
        return {
          title: "Waiting for demo ticket release",
          message:
            "Click Release Movie Tickets in the Demo Test Window to trigger the drop.",
        };
      }
      return {
        title: "No matching demo seats available",
        message:
          "Adjust your target seats or rows, or click Reset Test Window to try again.",
      };
    }
    if (input.source !== "live") return undefined;
    const adapter = this.live as SignalAwareAdapter;
    return adapter.explainEmptyResult?.(input, signal);
  }
  resolveMonitorTarget(
    input: TaskInput,
  ): { url: string; show?: Showtime } | undefined {
    if (input.source === "sandbox") {
      return this.sandbox?.resolveMonitorTarget(this.getBaseUrl?.());
    }
    if (input.source !== "live") return undefined;
    const adapter = this.live as SignalAwareAdapter;
    return adapter.resolveMonitorTarget?.(input);
  }

  private searchSandbox(input: TaskInput, signal: AbortSignal): Candidate[] {
    signal.throwIfAborted();
    if (!this.sandbox) return [];
    const rawShow = this.sandbox.getShowtime(this.getBaseUrl?.());
    if (!rawShow) {
      if (input.mode === "monitor") return [];
      throw new Error(
        "Demo tickets are not released yet. Click Release Movie Tickets in the Demo Test Window.",
      );
    }
    if (input.targetShowId && rawShow.id !== input.targetShowId) {
      if (input.mode === "monitor") return [];
      throw new Error("The selected demo show is not available.");
    }
    if (input.targetMovieId && rawShow.movie.id !== input.targetMovieId) {
      if (input.mode === "monitor") return [];
      throw new Error("The selected demo movie is not available.");
    }
    if (
      !input.targetMovieId &&
      !input.targetShowId &&
      input.movieName.trim().toLowerCase() !== "all" &&
      !rawShow.movie.title
        .toLowerCase()
        .includes(input.movieName.trim().toLowerCase())
    ) {
      if (input.mode === "monitor") return [];
      throw new Error(`No demo sandbox match for “${input.movieName}”.`);
    }
    const showtime: Showtime = { ...rawShow, date: input.targetDate };
    if (showtime.availableSeats < input.requiredSeats) return [];
    if (
      (input.preferredTimes.length &&
        !input.preferredTimes.includes(getTimeSlot(showtime.time))) ||
      !matchesShowtime(showtime, input.preferredShowtime) ||
      !matchesHall(showtime, input.preferredHall)
    ) {
      return [];
    }
    const map = this.sandbox.getSeatMap();
    const blocks = eligibleBlocks(map, input);
    if (!blocks.length) return [];
    const rawPairs = blocks.map((seatBlock) => ({ showtime, seatBlock }));
    const candidates: Candidate[] = rankResults(rawPairs, undefined, {
      preferredTimes: input.preferredTimes,
      allowedRows: input.allowedRows,
      allowRowFallback: input.allowRowFallback !== false,
      preferredLocationIds: input.locationIds,
    }).map((result) => ({
      ...result,
      key: `${result.showtime.id}:${result.seatBlock.id}`,
      seatLabels: result.seatBlock.id.startsWith("exact-")
        ? result.seatBlock.seats.map((s) => s.label)
        : selectOptimalSeats(result.seatBlock, input.requiredSeats).map(
            (s) => s.label,
          ),
      simulated: false,
    }));
    return candidates
      .sort((a, b) => {
        const tierDiff =
          candidateRowTier(b, input) - candidateRowTier(a, input);
        if (tierDiff !== 0) return tierDiff;
        const rowDiff = rowToOrder(a.seatBlock.row) - rowToOrder(b.seatBlock.row);
        if (input.rowPreference === "front" && rowDiff !== 0) return rowDiff;
        if (input.rowPreference === "back" && rowDiff !== 0) return -rowDiff;
        return b.overallScore - a.overallScore;
      })
      .slice(0, 150);
  }

  async search(input: TaskInput, signal: AbortSignal): Promise<Candidate[]> {
    if (input.source === "sandbox") {
      return this.searchSandbox(input, signal);
    }
    const adapter = (
      input.source === "demo" ? this.demo : this.live
    ) as SignalAwareAdapter;
    const movies = (
      await adapter.searchMovies(
        input.targetMovieId ? "all" : input.movieName,
        signal,
      )
    ).filter(
      (movie) => !input.targetMovieId || movie.id === input.targetMovieId,
    );
    signal.throwIfAborted();
    if (!movies.length) {
      if (input.mode === "monitor") return [];
      throw new Error(
        `No catalog match for “${input.movieName}”. Check the movie name and cinema connection.`,
      );
    }
    const shows = (
      await Promise.all(
        movies.slice(0, 8).map((movie) =>
          adapter.getShowtimes(
            movie,
            {
              date: input.targetDate,
              minAvailableSeats: input.requiredSeats,
            },
            signal,
          ),
        ),
      )
    ).flat();
    signal.throwIfAborted();
    if (input.targetShowId) {
      const selected = shows.find((show) => show.id === input.targetShowId);
      if (!selected) {
        if (input.mode === "monitor") return [];
        throw new Error(
          "The selected show is not currently available for this movie, date and seat count. Use Adjust search to unpin it or choose another show.",
        );
      }
      if (!matchesLocation(selected, input.locationIds)) {
        if (input.mode === "monitor") return [];
        throw new Error(
          `The selected show is at ${selected.cinema.name}, but your branch filter excludes it. Use Adjust search to change the branch or unpin the show.`,
        );
      }
      if (
        (input.preferredTimes.length &&
          !input.preferredTimes.includes(getTimeSlot(selected.time))) ||
        !matchesShowtime(selected, input.preferredShowtime)
      ) {
        if (input.mode === "monitor") return [];
        throw new Error(
          `The selected show starts at ${selected.time}, but your time filter excludes it. Use Adjust search to change the time filter or unpin the show.`,
        );
      }
      if (!matchesHall(selected, input.preferredHall)) {
        if (input.mode === "monitor") return [];
        throw new Error(
          `The selected show is in ${selected.hall.name}, but your hall filter excludes it. Use Adjust search to change the hall filter or unpin the show.`,
        );
      }
    }
    const filtered = shows
      .map((show) =>
        input.source === "demo" ? { ...show, date: input.targetDate } : show,
      )
      .filter(
        (show) =>
          show.date === input.targetDate &&
          (!input.targetShowId || show.id === input.targetShowId) &&
          matchesLocation(show, input.locationIds) &&
          (!input.preferredTimes.length ||
            input.preferredTimes.includes(getTimeSlot(show.time))) &&
          matchesHall(show, input.preferredHall) &&
          matchesShowtime(show, input.preferredShowtime),
      )
      .sort((a, b) => a.time.localeCompare(b.time));
    const rawPairs: Array<{
      showtime: (typeof filtered)[number];
      seatBlock: SeatBlock;
    }> = [];
    // Bounded concurrency prevents catalog searches from flooding inventory endpoints.
    const queue = filtered.slice(0, 36);
    for (let index = 0; index < queue.length; index += 4) {
      const batch = await Promise.all(
        queue.slice(index, index + 4).map(async (showtime) => {
          signal.throwIfAborted();
          const map = await adapter.getSeatMap(showtime, signal);
          signal.throwIfAborted();
          const blocks = eligibleBlocks(map, input);
          return blocks.map((seatBlock) => ({ showtime, seatBlock }));
        }),
      );
      rawPairs.push(...batch.flat());
    }
    // Rank across all matching showtimes together so price and format scores normalize fairly.
    const candidates: Candidate[] = rankResults(rawPairs, undefined, {
      preferredTimes: input.preferredTimes,
      allowedRows: input.allowedRows,
      allowRowFallback: input.allowRowFallback !== false,
      preferredLocationIds: input.locationIds,
    }).map((result) => ({
      ...result,
      key: `${result.showtime.id}:${result.seatBlock.id}`,
      seatLabels: result.seatBlock.id.startsWith("exact-")
        ? result.seatBlock.seats.map((s) => s.label)
        : selectOptimalSeats(result.seatBlock, input.requiredSeats).map(
            (s) => s.label,
          ),
      simulated: input.source === "demo",
    }));
    return candidates
      .sort((a, b) => {
        const tierDiff =
          candidateRowTier(b, input) - candidateRowTier(a, input);
        if (tierDiff !== 0) return tierDiff;
        const rowDiff = rowToOrder(a.seatBlock.row) - rowToOrder(b.seatBlock.row);
        if (input.rowPreference === "front" && rowDiff !== 0) return rowDiff;
        if (input.rowPreference === "back" && rowDiff !== 0) return -rowDiff;
        return b.overallScore - a.overallScore;
      })
      .slice(0, 150);
  }
}

function normalizeBaseRow(raw: string): string {
  return raw
    .trim()
    .toUpperCase()
    .replace(/^ROW\s*/i, "")
    .replace(/:\d+$/, "")
    .replace(/\d+$/, "");
}

function candidateRowTier(candidate: Candidate, input: TaskInput): number {
  if (candidate.seatBlock.id.startsWith("exact-")) return 3;
  const parts = candidate.seatBlock.row
    .split(",")
    .map(normalizeBaseRow)
    .filter(Boolean);
  if (input.allowedRows.length > 0) {
    const allowed = new Set(
      input.allowedRows.map(normalizeBaseRow).filter(Boolean),
    );
    if (parts.length > 0 && parts.every((part) => allowed.has(part))) {
      return 2;
    }
  }
  if (input.targetSeats?.length) {
    const targetRows = new Set(
      input.targetSeats.map(normalizeBaseRow).filter(Boolean),
    );
    if (parts.length > 0 && parts.every((part) => targetRows.has(part))) {
      return 2;
    }
  }
  return 1;
}

function rowToOrder(rawRow: string): number {
  const letters = normalizeBaseRow(rawRow);
  let value = 0;
  for (let i = 0; i < letters.length; i++) {
    const code = letters.charCodeAt(i);
    if (code < 65 || code > 90) return Number.MAX_SAFE_INTEGER;
    value = value * 26 + (code - 64);
  }
  return value || Number.MAX_SAFE_INTEGER;
}

/**
 * Builds the bounded nearby progressive fallback row search order when selected rows
 * have insufficient seats.
 * Example: selected ["E"] on rows A..H -> ["F", "G", "H"];
 * selected ["G", "H"] on rows A..S -> ["I", "J", "K"] (never jumps across the hall to Row S or front Row A).
 */
export function progressiveFallbackRows(
  availableRowKeys: Iterable<string>,
  selectedRows: string[],
  maxDistance = 3,
): string[] {
  const selectedNorm = selectedRows.map(normalizeBaseRow).filter(Boolean);
  if (!selectedNorm.length || maxDistance <= 0) return [];
  const selectedSet = new Set(selectedNorm);
  const minSelectedOrder = Math.min(...selectedNorm.map(rowToOrder));
  const maxSelectedOrder = Math.max(...selectedNorm.map(rowToOrder));
  const maxLetterSpan = maxDistance + 2;

  const seen = new Set<string>();
  const subsequent: string[] = [];
  for (const key of availableRowKeys) {
    const base = normalizeBaseRow(key);
    if (!base || selectedSet.has(base) || seen.has(base)) continue;
    const order = rowToOrder(base);
    if (
      order > minSelectedOrder &&
      order - maxSelectedOrder <= maxLetterSpan
    ) {
      seen.add(base);
      subsequent.push(base);
    }
  }

  subsequent.sort((a, b) => rowToOrder(a) - rowToOrder(b));
  return subsequent.slice(0, maxDistance);
}

function detectEligibleForRows(
  map: SeatMap,
  input: TaskInput,
  allowedRows: string[],
): SeatBlock[] {
  const all = detectSeatBlocks(map, {
    requiredSeats: input.requiredSeats,
    allowedRows,
    respectCategories: input.preferredCategory !== "any",
    preferredCategories:
      input.preferredCategory === "any" ? undefined : [input.preferredCategory],
  })
    .flatMap((block) => honorKnownBoundaries(block, input.requiredSeats))
    .filter(
      (block) =>
        input.preferredCategory === "any" ||
        block.seats.every((s) => s.category === input.preferredCategory),
    );
  let sufficient = all.filter(
    (block) =>
      selectOptimalSeats(block, input.requiredSeats).length ===
      input.requiredSeats,
  );
  if (!sufficient.length && !input.keepTogether) {
    const seats = fulfillRequiredSeats(
      all,
      input.requiredSeats,
      allowedRows,
    );
    if (seats.length === input.requiredSeats)
      sufficient = [createCompositeSeatBlock(seats, input.requiredSeats)];
  }
  if (input.rowPreference === "front")
    sufficient.sort(
      (a, b) =>
        rowToOrder(a.row) - rowToOrder(b.row) || b.centerScore - a.centerScore,
    );
  else if (input.rowPreference === "back")
    sufficient.sort(
      (a, b) =>
        rowToOrder(b.row) - rowToOrder(a.row) || b.centerScore - a.centerScore,
    );
  else
    sufficient.sort(
      (a, b) =>
        calculateRowPositionScore(b.row) - calculateRowPositionScore(a.row) ||
        b.centerScore - a.centerScore ||
        b.capacity - a.capacity,
    );
  return sufficient;
}

export function eligibleBlocks(map: SeatMap, input: TaskInput) {
  let exactBlock: SeatBlock | undefined;
  if (input.targetSeats && input.targetSeats.length > 0) {
    const exact = selectExactSeats(map, input.targetSeats, input.requiredSeats);
    if (exact.length === input.requiredSeats) {
      exactBlock = createExactSeatBlock(exact, input.requiredSeats);
    }
    if (input.exactSeatsOnly) {
      return exactBlock ? [exactBlock] : [];
    }
  }

  const primary = detectEligibleForRows(map, input, input.allowedRows);
  if (primary.length > 0) {
    return exactBlock ? [exactBlock, ...primary] : primary;
  }

  // Progressive row fallback (e.g. E -> F -> G -> H -> D -> C...) when selected rows are full.
  if (input.allowedRows.length > 0 && input.allowRowFallback !== false) {
    const fallbackOrder = progressiveFallbackRows(
      map.rows.keys(),
      input.allowedRows,
    );
    for (const fallbackRow of fallbackOrder) {
      const found = detectEligibleForRows(map, input, [fallbackRow]);
      if (found.length > 0) {
        return exactBlock ? [exactBlock, ...found] : found;
      }
    }
    if (!input.keepTogether && fallbackOrder.length > 0) {
      const orderedRows = [
        ...input.allowedRows.map(normalizeBaseRow).filter(Boolean),
        ...fallbackOrder,
      ];
      const collected: Seat[] = [];
      for (const rowName of orderedRows) {
        for (const [key, seats] of map.rows) {
          if (normalizeBaseRow(key) !== rowName) continue;
          for (const seat of seats) {
            if (seat.status !== "available") continue;
            if (
              input.preferredCategory !== "any" &&
              seat.category !== input.preferredCategory
            )
              continue;
            collected.push(seat);
            if (collected.length === input.requiredSeats) break;
          }
          if (collected.length === input.requiredSeats) break;
        }
        if (collected.length === input.requiredSeats) break;
      }
      if (collected.length === input.requiredSeats) {
        const composite = createCompositeSeatBlock(
          collected,
          input.requiredSeats,
        );
        return exactBlock ? [exactBlock, composite] : [composite];
      }
    }
  }

  return exactBlock ? [exactBlock] : [];
}

function honorKnownBoundaries(
  block: SeatBlock,
  requiredSeats: number,
): SeatBlock[] {
  const runs: Seat[][] = [];
  let run: Seat[] = [];
  for (const seat of block.seats) {
    const previous = run.at(-1);
    const separated =
      previous &&
      (previous.aisle ||
        seat.aisle ||
        previous.section !== seat.section ||
        (previous.adjacentSeatIds !== undefined &&
          !previous.adjacentSeatIds.includes(seat.id)) ||
        (seat.adjacentSeatIds !== undefined &&
          !seat.adjacentSeatIds.includes(previous.id)) ||
        (seat.number !== previous.number + 1 &&
          !previous.adjacentSeatIds?.includes(seat.id)));
    if (separated && run.length) {
      runs.push(run);
      run = [];
    }
    run.push(seat);
  }
  if (run.length) runs.push(run);
  const numbers = block.seats.map((s) => s.number);
  const rowBounds = numbers.length
    ? { min: Math.min(...numbers), max: Math.max(...numbers) }
    : undefined;
  return runs.map((seats) => ({
    ...createSeatBlock(block.row, seats, block.section, rowBounds),
    meetsRequirement: seats.length >= requiredSeats,
  }));
}
