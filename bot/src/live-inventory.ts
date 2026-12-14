import {
  STAR_CINEPLEX_LOCATIONS,
  normalizeSeatLabel,
} from "../../packages/core/src";
import { movieCatalogState } from "./availability";
import type { ScreenType } from "../../packages/core/src";
import type {
  InventoryChange,
  LiveBranch,
  LiveHall,
  LiveInventory,
  LiveMovie,
  LiveSeatMapCell,
  LiveSeatMapLayout,
  LiveSeatMapRow,
  LiveSeatMapSection,
  LiveShow,
  TicketStatus,
} from "./live-types";

export const STAR_ORG_ID = "0ab00001-0000-0000-0000-000000000001";
export const STAR_PUBLIC_ENDPOINTS = {
  movies: "https://api.kichole.com/catalog/api/movies",
  venues: `https://api.kichole.com/catalog/api/venues?orgId=${STAR_ORG_ID}`,
  shows: `https://api.kichole.com/inventory/api/shows?orgId=${STAR_ORG_ID}`,
};
export type InventoryFetcher = (
  url: string,
  signal: AbortSignal,
) => Promise<unknown>;
type RecordValue = Record<string, unknown>;
const object = (value: unknown): RecordValue =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as RecordValue)
    : {};
const text = (value: unknown) => (typeof value === "string" ? value : "");
const localized = (value: unknown) =>
  typeof value === "string"
    ? value
    : text(object(value).en) || text(object(value).bn);
const number = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : undefined;
const seatCount = (value: unknown) => {
  const count = number(value);
  return count !== undefined && Number.isInteger(count) ? count : undefined;
};
const strings = (value: unknown) =>
  Array.isArray(value)
    ? value.filter((x): x is string => typeof x === "string")
    : [];
function records(
  value: unknown,
  label: string,
  warnings: string[],
): RecordValue[] {
  if (!Array.isArray(value))
    throw new Error(`Unexpected ${label} response from Star Cineplex.`);
  const valid: RecordValue[] = [];
  let skipped = 0;
  for (const item of value) {
    const rec = object(item);
    if (!text(rec.id)) {
      skipped++;
      continue;
    }
    valid.push(rec);
  }
  if (value.length > 0 && valid.length === 0) {
    throw new Error(`Unexpected ${label} response from Star Cineplex.`);
  }
  if (skipped > 0) {
    warnings.push(
      `Skipped ${skipped} malformed ${label} record${skipped === 1 ? "" : "s"} missing an identifier.`,
    );
  }
  return valid;
}
const format = (raw: unknown): ScreenType => {
  const value = text(raw).toLowerCase();
  if (value.includes("imax")) return "imax";
  if (value.includes("atmos")) return "dolby_atmos";
  if (value.includes("4dx")) return "4dx";
  if (value.includes("3d")) return "3d";
  if (value.includes("2d")) return "2d";
  if (value.includes("premium")) return "premium";
  return "standard";
};
function startTime(date: string, time: string) {
  if (
    !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
    !/^\d{2}:\d{2}(?::\d{2})?$/.test(time)
  )
    return undefined;
  const calendar = new Date(`${date}T00:00:00Z`);
  const [hour, minute, second = 0] = time.split(":").map(Number);
  if (
    !Number.isFinite(calendar.getTime()) ||
    calendar.toISOString().slice(0, 10) !== date ||
    hour > 23 ||
    minute > 59 ||
    second > 59
  )
    return undefined;
  const dateTime = new Date(
    `${date}T${time.length === 5 ? time + ":00" : time}+06:00`,
  );
  return Number.isFinite(dateTime.getTime())
    ? dateTime.toISOString()
    : undefined;
}

export function ticketStatus(
  show: Pick<
    LiveShow,
    | "sourceStatus"
    | "salesChannel"
    | "startsAt"
    | "onlineSalesCloseAt"
    | "onlineSalesOpenAt"
    | "availableKnown"
    | "availableSeats"
    | "branchActive"
  >,
  now = Date.now(),
): TicketStatus {
  if (!show.startsAt || !Number.isFinite(Date.parse(show.startsAt)))
    return "unknown";
  if (Date.parse(show.startsAt) <= now) return "started";
  if (!show.branchActive) return "closed";
  const status = show.sourceStatus.toLowerCase().replace(/[^a-z]/g, "");
  if (status === "soldout") return "sold_out";
  if (["closed", "cancelled", "canceled", "archived"].includes(status))
    return "closed";
  if (status !== "selling") return status ? "not_open" : "unknown";
  if (show.onlineSalesOpenAt && Date.parse(show.onlineSalesOpenAt) > now)
    return "not_open";
  const channel = show.salesChannel.toLowerCase().replace(/[^a-z]/g, "");
  if (channel === "counter" || channel === "counteronly") return "counter_only";
  if (!["both", "online", "onlineonly"].includes(channel)) return "unknown";
  if (
    !show.onlineSalesCloseAt ||
    !Number.isFinite(Date.parse(show.onlineSalesCloseAt))
  )
    return "unknown";
  if (Date.parse(show.onlineSalesCloseAt) <= now) return "closed";
  if (!show.availableKnown) return "unknown";
  return show.availableSeats > 0 ? "open" : "sold_out";
}

async function publicFetch(url: string, signal: AbortSignal) {
  let lastError: unknown;
  for (let attempt = 0; attempt < 2; attempt++) {
    signal.throwIfAborted();
    let retryDelayMs = 250;
    try {
      const response = await fetch(url, {
        signal: AbortSignal.any([signal, AbortSignal.timeout(6_000)]),
        cache: "no-store",
        headers: {
          Accept: "application/json",
          "Cache-Control": "no-cache",
        },
      });
      if (response.ok) return response.json();
      const error = new Error(
        `Star Cineplex ${new URL(url).pathname.split("/").at(-1)} request failed (HTTP ${response.status}).`,
      );
      if (response.status < 500 && response.status !== 429) throw error;
      if (response.status === 429) {
        const header = Number(response.headers.get("retry-after"));
        if (Number.isFinite(header) && header > 0)
          retryDelayMs = Math.min(1500, Math.round(header * 1000));
      }
      lastError = error;
    } catch (error) {
      if (signal.aborted) throw error;
      lastError = error;
    }
    if (attempt === 0) {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          signal.removeEventListener("abort", onAbort);
          resolve();
        }, retryDelayMs);
        const onAbort = () => {
          clearTimeout(timer);
          reject(signal.reason);
        };
        signal.addEventListener("abort", onAbort, { once: true });
      });
    }
  }
  throw lastError;
}

export const SEAT_MAP_ID_PATTERN = /^[a-zA-Z0-9_-]{1,120}$/;

export function parseHallNumber(hallName: string): number | undefined {
  const match = hallName.match(/\bHall\s+(\d+)\b/i);
  return match ? Number(match[1]) : undefined;
}

export function normalizeSeatMapLayout(
  seatMapId: string,
  rawPayload: unknown,
  meta: {
    hallId?: string;
    hallName?: string;
    branchName?: string;
    venueId?: string;
    locationId?: string;
    fetchedAt?: string;
  } = {},
): LiveSeatMapLayout {
  const raw = object(rawPayload);
  const orientationRaw = object(raw.orientation);
  const reverseRowOrder = orientationRaw.reverseRowOrder === true;
  const reverseColumnOrder = orientationRaw.reverseColumnOrder === true;

  const rawName = text(raw.name)
    .replace(/\s+seat\s*map\s*$/i, "")
    .trim();
  const hallId = text(raw.hallId) || meta.hallId || undefined;
  const hallName =
    rawName || meta.hallName || `Hall ${(hallId || seatMapId).slice(0, 8)}`;
  const hallNumber = parseHallNumber(hallName);

  interface RawSeatEntry {
    column: number;
    label: string;
    normalizedLabel: string;
    row: string;
    number: number;
    category?: string;
    price?: number;
    wheelchair: boolean;
  }
  interface FlattenedRow {
    label: string;
    rowIndex: number;
    originalOrder: number;
    sectionName: string;
    category?: string;
    price?: number;
    seats: RawSeatEntry[];
  }

  const flattenedRows: FlattenedRow[] = [];
  const categorySet = new Set<string>();
  let minCol = Number.POSITIVE_INFINITY;
  let maxCol = Number.NEGATIVE_INFINITY;
  let fallbackOrder = 0;

  const rawSections = Array.isArray(raw.sections) ? raw.sections : [];
  for (const secItem of rawSections) {
    const sec = object(secItem);
    const sectionCategory = text(sec.category).trim().toLowerCase() || undefined;
    const sectionName = text(sec.name).trim() || sectionCategory || "Main";
    const sectionPricePaisa = number(sec.price);
    const sectionPrice =
      sectionPricePaisa !== undefined ? sectionPricePaisa / 100 : undefined;
    if (sectionCategory) categorySet.add(sectionCategory);

    const rawRows = Array.isArray(sec.rows) ? sec.rows : [];
    for (const rowItem of rawRows) {
      const r = object(rowItem);
      const rowLabel = text(r.rowLabel).trim();
      const rowIndex =
        typeof r.rowIndex === "number" && Number.isFinite(r.rowIndex)
          ? r.rowIndex
          : fallbackOrder;
      const originalOrder = fallbackOrder++;
      const rawSeats = Array.isArray(r.seats) ? r.seats : [];
      const parsedSeats: RawSeatEntry[] = [];

      for (let i = 0; i < rawSeats.length; i++) {
        const s = object(rawSeats[i]);
        const rawLabel = text(s.label).trim();
        const col = number(s.column) ?? i + 1;
        const numMatch = rawLabel.match(/\d+/);
        const seatNumber = numMatch ? Number(numMatch[0]) : col;
        const fallbackLabel =
          rowLabel && seatNumber > 0 ? `${rowLabel}${seatNumber}` : rawLabel;
        const label = rawLabel || fallbackLabel;
        const normalizedLabel =
          normalizeSeatLabel(label) ||
          normalizeSeatLabel(`${rowLabel}${seatNumber}`) ||
          label.toUpperCase();
        const seatCategory =
          text(s.category).trim().toLowerCase() || sectionCategory;
        if (seatCategory) categorySet.add(seatCategory);
        if (col < minCol) minCol = col;
        if (col > maxCol) maxCol = col;
        parsedSeats.push({
          column: col,
          label,
          normalizedLabel,
          row: rowLabel || normalizedLabel.replace(/\d+$/, ""),
          number: seatNumber,
          category: seatCategory,
          price: sectionPrice,
          wheelchair: s.wheelchair === true,
        });
      }

      if (rowLabel || parsedSeats.length > 0) {
        flattenedRows.push({
          label: rowLabel || parsedSeats[0]?.row || "",
          rowIndex,
          originalOrder,
          sectionName,
          category: sectionCategory,
          price: sectionPrice,
          seats: parsedSeats,
        });
      }
    }
  }

  flattenedRows.sort(
    (a, b) => a.rowIndex - b.rowIndex || a.originalOrder - b.originalOrder,
  );
  if (reverseRowOrder) {
    flattenedRows.reverse();
  }

  const hasColumns =
    Number.isFinite(minCol) && Number.isFinite(maxCol) && minCol <= maxCol;
  const columnCount = hasColumns ? maxCol - minCol + 1 : 0;

  const sections: LiveSeatMapSection[] = [];
  let totalSeats = 0;

  for (const row of flattenedRows) {
    const byCol = new Map<number, RawSeatEntry>();
    for (const seat of row.seats) {
      byCol.set(seat.column, seat);
    }
    const cells: LiveSeatMapCell[] = [];
    if (hasColumns) {
      for (let col = minCol; col <= maxCol; col++) {
        const seat = byCol.get(col);
        if (seat) {
          cells.push({
            type: "seat",
            column: col,
            label: seat.label,
            normalizedLabel: seat.normalizedLabel,
            row: seat.row,
            number: seat.number,
            ...(seat.category ? { category: seat.category } : {}),
            ...(seat.price !== undefined ? { price: seat.price } : {}),
            ...(seat.wheelchair ? { wheelchair: true } : {}),
          });
        } else {
          cells.push({ type: "gap", column: col });
        }
      }
    }
    if (reverseColumnOrder) {
      cells.reverse();
    }
    totalSeats += row.seats.length;

    const normalizedRow: LiveSeatMapRow = {
      label: row.label,
      rowIndex: row.rowIndex,
      sectionName: row.sectionName,
      ...(row.category ? { category: row.category } : {}),
      ...(row.price !== undefined ? { price: row.price } : {}),
      seatCount: row.seats.length,
      cells,
    };

    const prevSection = sections.at(-1);
    if (
      prevSection &&
      prevSection.name === row.sectionName &&
      prevSection.category === row.category
    ) {
      prevSection.rows.push(normalizedRow);
    } else {
      sections.push({
        name: row.sectionName,
        ...(row.category ? { category: row.category } : {}),
        ...(row.price !== undefined ? { price: row.price } : {}),
        rows: [normalizedRow],
      });
    }
  }

  return {
    seatMapId,
    ...(hallId ? { hallId } : {}),
    hallName,
    ...(hallNumber !== undefined ? { hallNumber } : {}),
    ...(meta.branchName ? { branchName: meta.branchName } : {}),
    ...(meta.venueId ? { venueId: meta.venueId } : {}),
    ...(meta.locationId ? { locationId: meta.locationId } : {}),
    totalSeats,
    rowCount: flattenedRows.length,
    columnCount,
    rows: flattenedRows.map((r) => r.label).filter(Boolean),
    categories: [...categorySet],
    orientation: {
      reverseRowOrder,
      reverseColumnOrder,
    },
    sections,
    fetchedAt: meta.fetchedAt || new Date().toISOString(),
  };
}

export class SeatMapNotFoundError extends Error {}

export class LiveInventoryService {
  private data?: LiveInventory;
  private lastAttemptAt?: string;
  private lastError?: string;
  private inFlight?: Promise<LiveInventory>;
  private controller?: AbortController;
  private timer?: ReturnType<typeof setInterval>;
  private listeners = new Set<() => void>();
  private hallNames = new Map<string, { name: string; expires: number }>();
  private seatMapLayouts = new Map<
    string,
    { layout: LiveSeatMapLayout; expires: number }
  >();
  private pendingSeatMaps = new Map<string, Promise<LiveSeatMapLayout>>();
  private readonly MAX_CACHED_LAYOUTS = 64;
  private readonly LAYOUT_TTL_MS = 30 * 60_000;
  private stopped = false;
  private now: () => number;
  readonly intervalSeconds: number;
  constructor(
    private fetcher: InventoryFetcher = publicFetch,
    options: { now?: () => number; intervalSeconds?: number } = {},
  ) {
    this.now = options.now || Date.now;
    this.intervalSeconds = options.intervalSeconds ?? 30;
  }
  subscribe(listener: () => void) {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
  private emit() {
    for (const listener of this.listeners) {
      try {
        listener();
      } catch {
        /* isolate subscriber errors */
      }
    }
  }
  start() {
    if (this.timer) return;
    this.stopped = false;
    void this.refresh().catch(() => {});
    this.timer = setInterval(() => {
      void this.refresh().catch(() => {});
    }, this.intervalSeconds * 1000);
  }
  async stop() {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    this.controller?.abort();
    await this.inFlight?.catch(() => {});
  }
  snapshot(): LiveInventory {
    const now = this.now();
    const base: LiveInventory = this.data
      ? structuredClone(this.data)
      : {
          status: this.lastError ? "error" : "loading",
          refreshing: !!this.inFlight,
          refreshIntervalSeconds: this.intervalSeconds,
          sourceUrl: "https://starcineplex.com/showtimes",
          warnings: [],
          movies: [],
          branches: [],
          shows: [],
          halls: [],
          changes: [],
          counts: {
            nowShowingMovies: 0,
            openShows: 0,
            hallsWithOpenTickets: 0,
            reportedAvailableSeats: 0,
          },
        };
    base.lastAttemptAt = this.lastAttemptAt;
    base.refreshing = !!this.inFlight;
    base.error = this.lastError;
    base.nextRefreshAt = new Date(
      (this.lastAttemptAt ? Date.parse(this.lastAttemptAt) : now) +
        this.intervalSeconds * 1000,
    ).toISOString();
    if (this.data) {
      base.status =
        this.lastError ||
        now - Date.parse(this.data.fetchedAt!) > this.intervalSeconds * 2000
          ? "stale"
          : "live";
    }
    base.shows = base.shows.map((show) => ({
      ...show,
      ticketStatus: ticketStatus(show, now),
    }));
    base.halls = aggregateHalls(
      base.shows,
      now,
      base.branches,
      this.seatMapLayouts,
    );
    base.counts = {
      nowShowingMovies: base.movies.filter(
        (movie) =>
          movieCatalogState(
            movie,
            base.shows,
            new Date(now + 6 * 3600_000).toISOString().slice(0, 10),
          ) === "showing",
      ).length,
      openShows: base.shows.filter((s) => s.ticketStatus === "open").length,
      hallsWithOpenTickets: base.halls.filter((h) => h.openShows > 0).length,
      reportedAvailableSeats: base.shows
        .filter((s) => s.ticketStatus === "open")
        .reduce((sum, show) => sum + show.availableSeats, 0),
    };
    return base;
  }
  async fresh(maxAgeMs = 1500, signal?: AbortSignal): Promise<LiveInventory> {
    signal?.throwIfAborted();
    if (
      this.data &&
      !this.lastError &&
      this.now() - Date.parse(this.data.fetchedAt!) < maxAgeMs
    )
      return this.snapshot();
    const pending = this.refresh();
    if (!signal) {
      await pending;
      return this.snapshot();
    }
    await new Promise<void>((resolve, reject) => {
      if (signal.aborted) {
        reject(signal.reason);
        return;
      }
      const onAbort = () => reject(signal.reason);
      signal.addEventListener("abort", onAbort, { once: true });
      pending.then(
        () => {
          signal.removeEventListener("abort", onAbort);
          resolve();
        },
        (error) => {
          signal.removeEventListener("abort", onAbort);
          reject(error);
        },
      );
    });
    signal.throwIfAborted();
    return this.snapshot();
  }
  private cacheSeatMapLayout(mapId: string, layout: LiveSeatMapLayout, now: number) {
    if (
      !this.seatMapLayouts.has(mapId) &&
      this.seatMapLayouts.size >= this.MAX_CACHED_LAYOUTS
    ) {
      const oldest = this.seatMapLayouts.keys().next().value;
      if (oldest) this.seatMapLayouts.delete(oldest);
    }
    this.seatMapLayouts.set(mapId, {
      layout,
      expires: now + this.LAYOUT_TTL_MS,
    });
  }

  private resolveSeatMapMeta(seatMapId: string) {
    const snap = this.data;
    const matchedShow = snap?.shows.find((s) => s.seatMapId === seatMapId);
    const matchedBranch = matchedShow?.venueId
      ? snap?.branches.find((b) => b.id === matchedShow.venueId)
      : undefined;
    return {
      hallId: matchedShow?.hall.id,
      hallName: matchedShow?.hall.name,
      branchName: matchedShow?.cinema.name,
      venueId: matchedShow?.venueId,
      locationId: matchedBranch?.locationId,
    };
  }

  resolveSeatMapId(query: {
    seatMapId?: string;
    hallId?: string;
    showId?: string;
  }): string | undefined {
    if (query.seatMapId) return query.seatMapId;
    const snap = this.data;
    if (!snap) return undefined;
    if (query.showId) {
      return snap.shows.find((s) => s.id === query.showId)?.seatMapId;
    }
    if (query.hallId) {
      const fromShow = snap.shows.find((s) => s.hall.id === query.hallId)?.seatMapId;
      if (fromShow) return fromShow;
      for (const entry of this.seatMapLayouts.values()) {
        if (entry.layout.hallId === query.hallId) return entry.layout.seatMapId;
      }
    }
    return undefined;
  }

  async getSeatMap(
    seatMapId: string,
    signal?: AbortSignal,
  ): Promise<LiveSeatMapLayout> {
    const cleanId = seatMapId.trim();
    if (!SEAT_MAP_ID_PATTERN.test(cleanId)) {
      throw new Error("Invalid seat map ID.");
    }
    signal?.throwIfAborted();
    const now = this.now();
    const meta = this.resolveSeatMapMeta(cleanId);
    const cached = this.seatMapLayouts.get(cleanId);
    if (cached && cached.expires > now) {
      return structuredClone({
        ...cached.layout,
        ...(meta.branchName ? { branchName: meta.branchName } : {}),
        ...(meta.venueId ? { venueId: meta.venueId } : {}),
        ...(meta.locationId ? { locationId: meta.locationId } : {}),
      });
    }
    let pending = this.pendingSeatMaps.get(cleanId);
    if (!pending) {
      pending = (async () => {
        const reqSignal = AbortSignal.timeout(6_000);
        try {
          const payload = await this.fetcher(
            `https://api.kichole.com/inventory/api/seat-maps/${encodeURIComponent(cleanId)}`,
            reqSignal,
          );
          const raw = object(payload);
          if (!text(raw.name) && !Array.isArray(raw.sections)) {
            throw new SeatMapNotFoundError("Seat map not found.");
          }
          const layout = normalizeSeatMapLayout(cleanId, payload, {
            ...this.resolveSeatMapMeta(cleanId),
            fetchedAt: new Date(this.now()).toISOString(),
          });
          this.cacheSeatMapLayout(cleanId, layout, this.now());
          return layout;
        } catch (error) {
          const msg = (error as Error).message || "";
          if (
            error instanceof SeatMapNotFoundError ||
            /HTTP 404/i.test(msg) ||
            /Unexpected fixture URL/i.test(msg)
          ) {
            throw new SeatMapNotFoundError("Seat map not found.");
          }
          throw error;
        } finally {
          this.pendingSeatMaps.delete(cleanId);
        }
      })();
      this.pendingSeatMaps.set(cleanId, pending);
    }
    const layout = await (signal
      ? new Promise<LiveSeatMapLayout>((resolve, reject) => {
          if (signal.aborted) {
            reject(signal.reason);
            return;
          }
          const onAbort = () => reject(signal.reason);
          signal.addEventListener("abort", onAbort, { once: true });
          pending!.then(
            (val) => {
              signal.removeEventListener("abort", onAbort);
              resolve(val);
            },
            (err) => {
              signal.removeEventListener("abort", onAbort);
              reject(err);
            },
          );
        })
      : pending);
    return structuredClone({
      ...layout,
      ...(meta.branchName ? { branchName: meta.branchName } : {}),
      ...(meta.venueId ? { venueId: meta.venueId } : {}),
      ...(meta.locationId ? { locationId: meta.locationId } : {}),
    });
  }

  refresh(): Promise<LiveInventory> {
    if (this.inFlight) return this.inFlight;
    if (this.stopped)
      return Promise.reject(new Error("Live inventory service is stopped."));
    this.lastAttemptAt = new Date(this.now()).toISOString();
    this.controller = new AbortController();
    this.inFlight = this.load(this.controller.signal)
      .then((next) => {
        if (this.stopped)
          throw new Error("Live inventory refresh was cancelled.");
        const previous = new Map(
          this.data?.shows.map((show) => [show.id, show]),
        );
        const changes: InventoryChange[] = [];
        if (this.data)
          for (const show of next.shows) {
            const old = previous.get(show.id);
            if (
              show.ticketStatus === "open" &&
              (!old || old.ticketStatus !== "open")
            )
              changes.push({
                id: `${show.id}:${next.fetchedAt}`,
                showId: show.id,
                movieTitle: show.movie.title,
                branchName: show.cinema.name,
                hallName: show.hall.name,
                date: show.date,
                time: show.time,
                type:
                  old?.ticketStatus === "sold_out"
                    ? "tickets_reopened"
                    : "sales_opened",
                detectedAt: next.fetchedAt!,
              });
          }
        next.changes = [...changes, ...(this.data?.changes || [])]
          .filter(
            (change) =>
              this.now() - Date.parse(change.detectedAt) < 24 * 3600_000,
          )
          .slice(0, 60);
        this.data = next;
        this.lastError = undefined;
        return this.snapshot();
      })
      .catch((error) => {
        if (!this.stopped) this.lastError = (error as Error).message;
        throw error;
      })
      .finally(() => {
        this.inFlight = undefined;
        this.emit();
      });
    this.emit();
    return this.inFlight;
  }
  private async load(signal: AbortSignal): Promise<LiveInventory> {
    const [moviePayload, venuePayload, showPayload] = await Promise.all(
      Object.values(STAR_PUBLIC_ENDPOINTS).map((url) =>
        this.fetcher(url, signal),
      ),
    );
    signal.throwIfAborted();
    const warnings: string[] = [];
    const rawMovies = records(moviePayload, "movie catalog", warnings);
    const rawVenues = records(venuePayload, "branches", warnings);
    const rawShows = records(showPayload, "shows", warnings).filter(
      (show) => show.ownerOrgId === STAR_ORG_ID,
    );
    const movieIds = new Set(rawShows.map((show) => text(show.movieId)));
    const movies: LiveMovie[] = rawMovies
      .filter(
        (movie) =>
          movie.organizerOrgId === STAR_ORG_ID ||
          (!movie.organizerOrgId && movieIds.has(text(movie.id))),
      )
      .map((movie) => ({
        id: text(movie.id),
        title: localized(movie.title) || text(movie.slug) || "Untitled movie",
        posterUrl: text(movie.posterUrl),
        synopsis: localized(movie.synopsis),
        duration: number(movie.duration),
        releaseDate: text(movie.localReleaseDate) || text(movie.releaseDate),
        language: text(movie.language),
        genres: strings(movie.genres),
        rating: text(movie.certificate),
        isNowShowing: movie.isNowShowing === true,
        isUpcoming: movie.isUpcoming === true,
        formats: strings(movie.formats),
      }));
    const movieMap = new Map(movies.map((movie) => [movie.id, movie]));
    const branches: LiveBranch[] = rawVenues
      .filter((venue) => venue.ownerOrgId === STAR_ORG_ID)
      .map((venue) => ({
        id: text(venue.id),
        locationId:
          STAR_CINEPLEX_LOCATIONS.find((loc) => loc.venueId === venue.id)?.id ||
          text(venue.id),
        name: localized(venue.name) || `Branch ${text(venue.id).slice(0, 8)}`,
        city: text(venue.cityName),
        address: localized(venue.address),
        active: venue.isActive === true,
      }));
    const branchMap = new Map(branches.map((branch) => [branch.id, branch]));
    const candidateShows = rawShows.filter(
      (show) =>
        movieMap.has(text(show.movieId)) && branchMap.has(text(show.venueId)),
    );
    const validShows: RecordValue[] = [];
    let skippedMalformedShows = 0;
    for (const show of candidateShows) {
      if (!text(show.hallId) || !text(show.date) || !text(show.time)) {
        skippedMalformedShows++;
        continue;
      }
      validShows.push(show);
    }
    if (candidateShows.length > 0 && validShows.length === 0) {
      throw new Error("Unexpected show schedule fields from Star Cineplex.");
    }
    if (skippedMalformedShows > 0) {
      warnings.push(
        `Skipped ${skippedMalformedShows} show${skippedMalformedShows === 1 ? "" : "s"} with incomplete schedule fields.`,
      );
    }
    const now = this.now();
    const maps = new Map<string, string>();
    for (const show of validShows)
      if (text(show.seatMapId) && text(show.hallId))
        maps.set(text(show.hallId), text(show.seatMapId));
    const names = new Map<string, string>();
    const queue = [...maps];
    for (let offset = 0; offset < queue.length; offset += 4)
      await Promise.all(
        queue.slice(offset, offset + 4).map(async ([hallId, mapId]) => {
          const cached = this.hallNames.get(mapId);
          if (cached && cached.expires > now) {
            if (cached.name) names.set(hallId, cached.name);
            else
              warnings.push(
                `Hall ${hallId.slice(0, 8)}: public name unavailable; showing its identifier.`,
              );
            return;
          }
          const reqTimeout = AbortSignal.timeout(4000);
          const reqSignal = AbortSignal.any([signal, reqTimeout]);
          try {
            reqSignal.throwIfAborted();
            const map = object(
              await this.fetcher(
                `https://api.kichole.com/inventory/api/seat-maps/${encodeURIComponent(mapId)}`,
                reqSignal,
              ),
            );
            if (map.hallId !== hallId || !text(map.name))
              throw new Error("Hall metadata unavailable");
            const name = text(map.name)
              .replace(/\s+seat\s*map\s*$/i, "")
              .trim();
            if (!name) throw new Error("Hall metadata unavailable");
            names.set(hallId, name);
            this.hallNames.set(mapId, { name, expires: now + 24 * 3600_000 });
            const normalized = normalizeSeatMapLayout(mapId, map, {
              hallId,
              hallName: name,
              fetchedAt: new Date(now).toISOString(),
            });
            this.cacheSeatMapLayout(mapId, normalized, now);
          } catch (error) {
            signal.throwIfAborted();
            // Do not poison the negative cache for transient per-request timeouts.
            if (!reqTimeout.aborted) {
              this.hallNames.set(mapId, { name: "", expires: now + 5 * 60_000 });
            }
            warnings.push(
              `Hall ${hallId.slice(0, 8)}: public name unavailable; showing its identifier.`,
            );
          }
        }),
      );
    signal.throwIfAborted();
    const shows: LiveShow[] = validShows
      .map((raw) => {
        const movie = movieMap.get(text(raw.movieId))!;
        const branch = branchMap.get(text(raw.venueId))!;
        const startsAt = startTime(text(raw.date), text(raw.time));
        const cutoff =
          number(raw.effectiveOnlineSalesCutoffMinutes) ??
          number(raw.onlineSalesCutoffMinutes);
        const prices = Array.isArray(raw.pricing)
          ? raw.pricing
              .map((item) => number(object(item).price))
              .filter((price): price is number => price !== undefined)
          : [];
        const price =
          number(object(raw.priceRange).minPaisa) ??
          (prices.length ? Math.min(...prices) : undefined);
        const available = seatCount(raw.availableSeats);
        const total = seatCount(raw.totalSeats) ?? 0;
        const resolvedHallName =
          names.get(text(raw.hallId)) || `Hall ${text(raw.hallId).slice(0, 8)}`;
        const rawFormat = format(raw.format);
        const hallFormat = format(resolvedHallName);
        const screenType =
          (rawFormat === "2d" ||
            rawFormat === "3d" ||
            rawFormat === "standard") &&
          ["imax", "dolby_atmos", "4dx"].includes(hallFormat)
            ? hallFormat
            : rawFormat;
        const show: LiveShow = {
          id: text(raw.id),
          movie,
          cinema: {
            id: "star-cineplex",
            name: `Star Cineplex (${branch.name})`,
            location: branch.city,
            address: branch.address,
            website: "https://starcineplex.com",
          },
          hall: {
            id: text(raw.hallId),
            name: resolvedHallName,
            screenType,
            capacity: total,
          },
          date: text(raw.date),
          time: text(raw.time),
          screenType,
          price: price === undefined ? 0 : price / 100,
          currency: "BDT",
          availableSeats: available ?? 0,
          totalSeats: total,
          seatMapId: text(raw.seatMapId),
          venueId: branch.id,
          bookingUrl: `https://kichole.com/shows/${encodeURIComponent(text(raw.id))}/seats?tenant=star-cineplex`,
          sourceStatus: text(raw.status),
          salesChannel:
            text(raw.effectiveSalesChannel) || text(raw.salesChannel),
          startsAt,
          // Use only explicit sales-opening metadata; never infer from show/release dates.
          onlineSalesOpenAt:
            typeof raw.onlineSalesOpenAt === "string" &&
            /(?:Z|[+-]\d{2}:\d{2})$/.test(raw.onlineSalesOpenAt) &&
            Number.isFinite(Date.parse(raw.onlineSalesOpenAt))
              ? new Date(raw.onlineSalesOpenAt).toISOString()
              : undefined,
          onlineSalesCloseAt:
            startsAt && cutoff !== undefined
              ? new Date(Date.parse(startsAt) - cutoff * 60_000).toISOString()
              : undefined,
          availableKnown: available !== undefined,
          priceKnown: price !== undefined,
          hallNameResolved: names.has(text(raw.hallId)),
          branchActive: branch.active,
          ticketStatus: "unknown",
        };
        show.ticketStatus = ticketStatus(show, now);
        return show;
      })
      .sort((a, b) =>
        `${a.date} ${a.time}`.localeCompare(`${b.date} ${b.time}`),
      );
    return {
      status: "live",
      refreshing: false,
      fetchedAt: new Date(this.now()).toISOString(),
      refreshIntervalSeconds: this.intervalSeconds,
      sourceUrl: "https://starcineplex.com/showtimes",
      warnings,
      movies,
      branches,
      shows,
      halls: aggregateHalls(shows, now, branches, this.seatMapLayouts),
      changes: [],
      counts: {
        nowShowingMovies: 0,
        openShows: 0,
        hallsWithOpenTickets: 0,
        reportedAvailableSeats: 0,
      },
    };
  }
}

function aggregateHalls(
  shows: LiveShow[],
  now: number,
  branches: LiveBranch[] = [],
  seatMapLayouts?: Map<string, { layout: LiveSeatMapLayout; expires: number }>,
): LiveHall[] {
  const branchLocationById = new Map(branches.map((b) => [b.id, b.locationId]));
  const halls = new Map<string, LiveHall>();
  for (const show of shows) {
    if (!show.startsAt || Date.parse(show.startsAt) <= now) continue;
    const key = `${show.venueId}:${show.hall.id}`;
    const cachedLayout = show.seatMapId
      ? seatMapLayouts?.get(show.seatMapId)?.layout
      : undefined;
    const hall = halls.get(key) || {
      key,
      id: show.hall.id,
      name: show.hall.name,
      ...(parseHallNumber(show.hall.name) !== undefined
        ? { hallNumber: parseHallNumber(show.hall.name) }
        : {}),
      nameResolved: show.hallNameResolved,
      branchId: show.venueId!,
      locationId:
        branchLocationById.get(show.venueId || "") ||
        STAR_CINEPLEX_LOCATIONS.find((l) => l.venueId === show.venueId)?.id ||
        show.venueId ||
        "",
      branchName: show.cinema.name,
      ...(show.seatMapId ? { seatMapId: show.seatMapId } : {}),
      totalSeats: cachedLayout?.totalSeats || show.totalSeats || 0,
      rowCount: cachedLayout?.rowCount || 0,
      rows: cachedLayout ? [...cachedLayout.rows] : [],
      categories: cachedLayout ? [...cachedLayout.categories] : [],
      screenTypes: [],
      scheduledShows: 0,
      openShows: 0,
      reportedAvailableSeats: 0,
    };
    if (!hall.seatMapId && show.seatMapId) {
      hall.seatMapId = show.seatMapId;
    }
    if (cachedLayout) {
      if (cachedLayout.totalSeats > 0) hall.totalSeats = cachedLayout.totalSeats;
      if (cachedLayout.rowCount > 0) hall.rowCount = cachedLayout.rowCount;
      if (cachedLayout.rows.length > 0) hall.rows = [...cachedLayout.rows];
      if (cachedLayout.categories.length > 0)
        hall.categories = [...cachedLayout.categories];
    } else if (show.totalSeats > hall.totalSeats) {
      hall.totalSeats = show.totalSeats;
    }
    if (!hall.screenTypes.includes(show.screenType)) {
      hall.screenTypes.push(show.screenType);
    }
    hall.scheduledShows++;
    if (show.ticketStatus === "open") {
      hall.openShows++;
      hall.reportedAvailableSeats += show.availableSeats;
    }
    halls.set(key, hall);
  }
  return [...halls.values()].sort(
    (a, b) =>
      a.branchName.localeCompare(b.branchName) ||
      a.name.localeCompare(b.name, undefined, { numeric: true }),
  );
}
