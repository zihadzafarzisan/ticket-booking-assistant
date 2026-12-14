import {
  StarCineplexAdapter,
  matchesFilters,
  matchesLocation,
  getTimeSlot,
} from "../../packages/core/src";
import type {
  Movie,
  Seat,
  SeatCategory,
  SeatMap,
  Showtime,
  ShowtimeFilters,
} from "../../packages/core/src";
import { LiveInventoryService } from "./live-inventory";
import { explainMovieAvailability } from "./availability";
import type { TaskInput } from "./contracts";
import type { LiveSeatMapLayout, LiveShow } from "./live-types";

export interface MonitorTarget {
  url: string;
  show?: LiveShow;
}

export class LiveStarCineplexAdapter extends StarCineplexAdapter {
  constructor(private inventory: LiveInventoryService) {
    super();
  }
  override async searchMovies(
    query: string,
    signal?: AbortSignal,
  ): Promise<Movie[]> {
    const live = await this.inventory.fresh(undefined, signal);
    const search = query.trim().toLowerCase();
    return live.movies.filter(
      (movie) =>
        !search ||
        search === "all" ||
        movie.title.toLowerCase().includes(search),
    );
  }
  override async getShowtimes(
    movie: Movie,
    filters?: ShowtimeFilters,
    signal?: AbortSignal,
  ) {
    const live = await this.inventory.fresh(undefined, signal);
    return live.shows.filter(
      (show) =>
        show.movie.id === movie.id &&
        show.ticketStatus === "open" &&
        (!filters || matchesFilters(show, filters)),
    );
  }
  override async getSeatMap(
    showtime: Showtime,
    signal?: AbortSignal,
  ): Promise<SeatMap> {
    signal?.throwIfAborted();
    if (!showtime.seatMapId) {
      return this.generateFallbackSeatMap(showtime);
    }
    try {
      const layout = await this.inventory.getSeatMap(showtime.seatMapId, signal);
      signal?.throwIfAborted();
      if (layout.sections.length > 0 && layout.totalSeats > 0) {
        return layoutToSeatMap(layout, showtime);
      }
    } catch (error) {
      if (signal?.aborted) throw error;
    }
    return this.generateFallbackSeatMap(showtime);
  }
  async explainEmptyResult(input: TaskInput, signal?: AbortSignal) {
    // Reuse the snapshot just fetched by search() instead of triggering a duplicate upstream fetch.
    const live = await this.inventory.fresh(5_000, signal);
    return explainMovieAvailability(
      live.movies,
      live.shows,
      live.branches,
      input,
    );
  }
  resolveMonitorTarget(input: TaskInput): MonitorTarget | undefined {
    const live = this.inventory.snapshot();
    if (input.targetShowId) {
      const pinned = live.shows.find((show) => show.id === input.targetShowId);
      if (
        pinned &&
        ["started", "closed", "counter_only"].includes(pinned.ticketStatus)
      ) {
        return undefined;
      }
      return {
        url:
          pinned?.bookingUrl ||
          `https://kichole.com/shows/${encodeURIComponent(input.targetShowId)}/seats?tenant=star-cineplex`,
        show: pinned,
      };
    }
    const query = input.movieName.trim().toLowerCase();
    const movieIds = new Set(
      live.movies
        .filter((movie) =>
          input.targetMovieId
            ? movie.id === input.targetMovieId
            : movie.title.toLowerCase().includes(query),
        )
        .map((movie) => movie.id),
    );
    if (!movieIds.size) return undefined;
    const preferredHall = input.preferredHall?.trim().toLowerCase();
    const matching = live.shows
      .filter(
        (show) =>
          movieIds.has(show.movie.id) &&
          show.date === input.targetDate &&
          show.branchActive &&
          !["started", "closed", "counter_only"].includes(show.ticketStatus) &&
          matchesLocation(show, input.locationIds) &&
          (!input.preferredTimes.length ||
            input.preferredTimes.includes(getTimeSlot(show.time))) &&
          (!preferredHall ||
            show.hall.id.toLowerCase() === preferredHall ||
            show.hall.name.toLowerCase().includes(preferredHall)) &&
          (!input.preferredShowtime ||
            show.time.slice(0, 5) === input.preferredShowtime),
      )
      .sort((a, b) => {
        const rank = (s: LiveShow) =>
          s.ticketStatus === "open"
            ? 0
            : s.ticketStatus === "not_open"
              ? 1
              : s.ticketStatus === "sold_out"
                ? 2
                : 3;
        return rank(a) - rank(b) || a.time.localeCompare(b.time);
      });
    const best = matching[0];
    if (!best) return undefined;
    return { url: best.bookingUrl, show: best };
  }
}

function layoutToSeatMap(
  layout: LiveSeatMapLayout,
  showtime: Showtime,
): SeatMap {
  const reportedAvailable = Math.max(0, showtime.availableSeats ?? 0);
  const totalCapacity = showtime.totalSeats || layout.totalSeats || 100;
  const availableCount = Math.min(reportedAvailable, totalCapacity);
  const showHasOpenSeats = availableCount > 0;

  interface Entry {
    seat: Seat;
    column: number;
    section: string;
  }

  const byRow = new Map<string, Entry[]>();
  for (const section of layout.sections) {
    for (const row of section.rows) {
      const list = byRow.get(row.label) || [];
      for (const cell of row.cells) {
        if (cell.type !== "seat") continue;
        const label = cell.normalizedLabel || cell.label || "";
        if (!label) continue;
        const num = cell.number ?? cell.column;
        const seat: Seat = {
          id: `${row.label}-${label}`,
          row: row.label,
          number: num,
          label,
          status: showHasOpenSeats ? "available" : "occupied",
          category: (cell.category ||
            section.category ||
            "regular") as SeatCategory,
          price: cell.price ?? row.price ?? showtime.price,
          section: row.sectionName || section.name || undefined,
        };
        list.push({
          seat,
          column: cell.column,
          section: row.sectionName || section.name || "",
        });
      }
      byRow.set(row.label, list);
    }
  }

  const rowsMap = new Map<string, Seat[]>();
  for (const [rowLabel, entries] of byRow.entries()) {
    const ordered = [...entries].sort(
      (a, b) => a.column - b.column || a.seat.number - b.seat.number,
    );
    const rowSeats = ordered.map((e) => e.seat);
    for (let i = 0; i < rowSeats.length; i++) {
      const adj: string[] = [];
      if (i > 0) {
        const prev = ordered[i - 1];
        const curr = ordered[i];
        if (
          prev.section === curr.section &&
          Math.abs(curr.column - prev.column) === 1 &&
          Math.abs(curr.seat.number - prev.seat.number) === 1
        ) {
          adj.push(prev.seat.id);
        }
      }
      if (i < rowSeats.length - 1) {
        const curr = ordered[i];
        const next = ordered[i + 1];
        if (
          curr.section === next.section &&
          Math.abs(next.column - curr.column) === 1 &&
          Math.abs(next.seat.number - curr.seat.number) === 1
        ) {
          adj.push(next.seat.id);
        }
      }
      rowSeats[i].adjacentSeatIds = adj;
    }
    rowsMap.set(rowLabel, rowSeats);
  }

  return {
    cinemaId: showtime.cinema.id,
    movieId: showtime.movie.id,
    showtimeId: showtime.id,
    rows: rowsMap,
    blocks: [],
    hallName: showtime.hall.name,
    screenType: showtime.screenType,
    totalSeats: totalCapacity,
    availableSeats: availableCount,
    fetchedAt: new Date(),
  };
}
