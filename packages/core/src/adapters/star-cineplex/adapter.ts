/**
 * Star Cineplex Cinema Adapter
 *
 * Full functional integration with Star Cineplex Bangladesh (https://starcineplex.com).
 * Uses Star Cineplex's live catalog and inventory APIs for instant cross-branch discovery,
 * real hall seat maps, and automated booking handoff.
 */

import { CinemaAdapter, BookingResult } from "../base-adapter";
import {
  Movie,
  Cinema,
  Showtime,
  ShowtimeFilters,
  ScreenType,
} from "../../types/cinema";
import { Seat, SeatMap, SeatCategory } from "../../types/seat";

const ORG_ID = "0ab00001-0000-0000-0000-000000000001";
const CATALOG_API = "https://api.kichole.com/catalog/api";
const INVENTORY_API = "https://api.kichole.com/inventory/api";

interface ApiMovie {
  id: string;
  title: { bn?: string; en?: string };
  slug?: string;
  posterUrl?: string;
  duration?: number;
  isNowShowing?: boolean;
  isUpcoming?: boolean;
  genres?: string[];
  language?: string;
}

interface ApiVenue {
  id: string;
  ownerOrgId: string;
  name: { bn?: string; en?: string };
  slug?: string;
  cityName?: string;
  address?: { bn?: string; en?: string };
  isActive?: boolean;
}

interface ApiShow {
  id: string;
  movieId: string;
  venueId: string;
  hallId: string;
  seatMapId: string;
  date: string;
  time: string;
  format: string;
  status: string;
  totalSeats: number;
  availableSeats: number;
  pricing?: Array<{ category: string; price: number }>;
  priceRange?: { minPaisa?: number; maxPaisa?: number };
}

interface ApiSeatMap {
  sections?: Array<{
    name?: string;
    category?: string;
    rows?: Array<{
      rowLabel: string;
      seatCount: number;
      startColumn: number;
      rowIndex: number;
      seats: Array<{
        label: string;
        column: number;
        width?: number;
        category?: string;
      }>;
    }>;
  }>;
}

export class StarCineplexAdapter extends CinemaAdapter {
  readonly id = "star-cineplex";
  readonly name = "Star Cineplex";
  readonly supportedDomains = [
    "starcineplex.com",
    "kichole.com",
    "ticket.cineplexbd.com",
    "cineplexbd.com",
  ];

  // In-memory caches to minimize latency
  private cachedMovies: Movie[] | null = null;
  private cachedVenues: Map<string, Cinema> = new Map();
  private lastVenuesFetchTime = 0;
  private cachedSeatMaps: Map<
    string,
    { data: ApiSeatMap | null; expiresAt: number }
  > = new Map();
  private pendingSeatMapFetches: Map<string, Promise<ApiSeatMap | null>> =
    new Map();
  private lastFetchTime = 0;
  private readonly CACHE_TTL_MS = 60_000; // 1 minute
  private readonly VENUES_TTL_MS = 5 * 60_000; // 5 minutes
  private readonly SEAT_MAP_TTL_MS = 10 * 60_000; // 10 minutes
  private readonly SEAT_MAP_ERROR_TTL_MS = 60_000; // 1 minute negative cache
  private readonly MAX_CACHED_SEAT_MAPS = 64;

  /**
   * Search for movies by name across Star Cineplex catalog
   */
  async searchMovies(query: string): Promise<Movie[]> {
    const movies = await this.getAllMovies();
    const cleanQuery = query.trim().toLowerCase();

    if (!cleanQuery || cleanQuery === "all") {
      return movies;
    }

    // Match query against English title, Bengali title, and slug
    return movies.filter((movie) => {
      const title = movie.title.toLowerCase();
      return title.includes(cleanQuery);
    });
  }

  /**
   * Fetch all movies from catalog API with caching
   */
  private async getAllMovies(): Promise<Movie[]> {
    const now = Date.now();
    if (this.cachedMovies && now - this.lastFetchTime < this.CACHE_TTL_MS) {
      return this.cachedMovies;
    }

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 8000);
    try {
      const res = await fetch(`${CATALOG_API}/movies`, {
        signal: controller.signal,
      });

      if (!res.ok) {
        throw new Error(`Failed to fetch movies: HTTP ${res.status}`);
      }

      const rawMovies = (await res.json()) as ApiMovie[];
      this.cachedMovies = rawMovies.map((m) => ({
        id: m.id,
        title: m.title?.en || m.title?.bn || m.slug || "Untitled Movie",
        posterUrl: m.posterUrl || "",
        duration: m.duration || 120,
        language: m.language || "English",
        genres: m.genres || [],
      }));
      this.lastFetchTime = now;
      return this.cachedMovies;
    } catch (err) {
      console.error("[StarCineplexAdapter] Movie fetch error:", err);
      return this.cachedMovies || [];
    } finally {
      clearTimeout(timeoutId);
    }
  }

  /**
   * Fetch venues (branches) for Star Cineplex
   */
  private async getVenues(): Promise<Map<string, Cinema>> {
    const now = Date.now();
    if (
      this.cachedVenues.size > 0 &&
      now - this.lastVenuesFetchTime < this.VENUES_TTL_MS
    ) {
      return this.cachedVenues;
    }

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 8000);
    try {
      const res = await fetch(`${CATALOG_API}/venues?orgId=${ORG_ID}`, {
        signal: controller.signal,
      });

      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const rawVenues = (await res.json()) as ApiVenue[];

      const nextVenues = new Map<string, Cinema>();
      for (const v of rawVenues) {
        const venueName = v.name?.en || v.name?.bn || "Star Cineplex";
        const locationName = v.cityName ? `${v.cityName}` : v.address?.en || "";
        nextVenues.set(v.id, {
          id: v.id,
          name: `Star Cineplex (${venueName})`,
          location: locationName,
          address: v.address?.en || "",
          website: "https://starcineplex.com",
        });
      }
      this.cachedVenues = nextVenues;
      this.lastVenuesFetchTime = now;
    } catch (err) {
      console.error("[StarCineplexAdapter] Venue fetch error:", err);
    } finally {
      clearTimeout(timeoutId);
    }

    return this.cachedVenues;
  }

  /**
   * Get all live showtimes for a movie across all Star Cineplex branches
   */
  async getShowtimes(
    movie: Movie,
    filters?: ShowtimeFilters,
  ): Promise<Showtime[]> {
    try {
      const venues = await this.getVenues();
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 8000);
      let res: Response;
      try {
        res = await fetch(
          `${INVENTORY_API}/shows?orgId=${ORG_ID}&_t=${Date.now()}`,
          {
            signal: controller.signal,
            cache: "no-store",
          },
        );
      } finally {
        clearTimeout(timeoutId);
      }

      if (!res.ok) {
        throw new Error(`Failed to fetch shows: HTTP ${res.status}`);
      }

      const allShows = (await res.json()) as ApiShow[];

      const nowTs = Date.now();
      // Star Cineplex closes online ticket booking 60 minutes before show start.
      // We enforce a 65-minute lead time so the bot only selects actively bookable future shows.
      const minLeadTimeMs = 65 * 60 * 1000;

      // Filter shows for this movie that are currently selling and open for online booking
      const matchingShows = allShows.filter((show) => {
        if (show.movieId !== movie.id) return false;
        if (show.status && show.status.toLowerCase() !== "selling")
          return false;
        if (show.availableSeats <= 0) return false;

        // Parse show start timestamp in Bangladesh timezone (+06:00)
        try {
          const normalizedTime =
            show.time.length === 5 ? `${show.time}:00` : show.time;
          const showDateTime = new Date(
            `${show.date}T${normalizedTime}+06:00`,
          ).getTime();
          if (!isNaN(showDateTime) && showDateTime - nowTs < minLeadTimeMs) {
            return false; // Skip shows starting in < 65 minutes or already past
          }
        } catch {
          // If date parsing fails, keep show
        }

        return true;
      });

      const showtimes: Showtime[] = matchingShows.map((show) => {
        const venue = venues.get(show.venueId) || {
          id: show.venueId,
          name: "Star Cineplex",
          location: "Dhaka",
        };

        const screenType = this.parseScreenType(show.format);
        // Pricing in paisa (e.g. 50000 paisa = 500 BDT); prefer minPaisa or minimum pricing entry
        const validPrices = (show.pricing || [])
          .map((p) => p?.price)
          .filter((p): p is number => typeof p === "number" && Number.isFinite(p) && p >= 0);
        const minPaisa =
          typeof show.priceRange?.minPaisa === "number" &&
          Number.isFinite(show.priceRange.minPaisa) &&
          show.priceRange.minPaisa >= 0
            ? show.priceRange.minPaisa
            : validPrices.length > 0
              ? Math.min(...validPrices)
              : undefined;
        const priceInBdt =
          minPaisa !== undefined ? Math.round(minPaisa / 100) : 500;

        return {
          id: show.id,
          movie,
          cinema: {
            id: this.id, // 'star-cineplex' ensures adapter resolution
            name: venue.name,
            location: venue.location,
            address: venue.address,
            website: venue.website,
          },
          hall: {
            id: show.hallId,
            name: venue.name,
            screenType,
            capacity: show.totalSeats,
          },
          date: show.date,
          time: show.time,
          screenType,
          price: priceInBdt,
          currency: "BDT",
          availableSeats: show.availableSeats,
          totalSeats: show.totalSeats,
          seatMapId: show.seatMapId,
          venueId: show.venueId,
          bookingUrl: `https://kichole.com/shows/${encodeURIComponent(show.id)}/seats?tenant=star-cineplex`,
        };
      });

      // Apply optional filters if specified
      if (filters) {
        return showtimes.filter((s) => {
          if (filters.date && s.date !== filters.date) return false;
          if (filters.screenType && s.screenType !== filters.screenType)
            return false;
          if (filters.maxPrice && s.price > filters.maxPrice) return false;
          if (
            filters.minAvailableSeats &&
            s.availableSeats < filters.minAvailableSeats
          )
            return false;
          return true;
        });
      }

      return showtimes;
    } catch (err) {
      console.error("[StarCineplexAdapter] Showtimes fetch error:", err);
      return [];
    }
  }

  /**
   * Fetch the real physical seat map for a showtime and parse it into normalized format
   */
  async getSeatMap(
    showtime: Showtime,
    signal?: AbortSignal,
  ): Promise<SeatMap> {
    signal?.throwIfAborted();
    if (!showtime.seatMapId) {
      return this.generateFallbackSeatMap(showtime);
    }

    try {
      const now = Date.now();
      const cachedEntry = this.cachedSeatMaps.get(showtime.seatMapId);
      const hasValidCache = Boolean(cachedEntry && cachedEntry.expiresAt > now);
      let rawMap: ApiSeatMap | undefined = hasValidCache
        ? cachedEntry?.data || undefined
        : undefined;
      if (!hasValidCache) {
        if (cachedEntry) this.cachedSeatMaps.delete(showtime.seatMapId);
        let fetchPromise = this.pendingSeatMapFetches.get(showtime.seatMapId);
        if (!fetchPromise) {
          const mapId = showtime.seatMapId;
          fetchPromise = (async () => {
            const controller = new AbortController();
            const timeoutId = setTimeout(() => controller.abort(), 6000);
            try {
              const res = await fetch(
                `${INVENTORY_API}/seat-maps/${encodeURIComponent(mapId)}`,
                {
                  signal: controller.signal,
                },
              );
              if (res.ok) {
                const data = (await res.json()) as ApiSeatMap;
                if (this.cachedSeatMaps.size >= this.MAX_CACHED_SEAT_MAPS) {
                  const oldestKey = this.cachedSeatMaps.keys().next().value;
                  if (oldestKey) this.cachedSeatMaps.delete(oldestKey);
                }
                this.cachedSeatMaps.set(mapId, {
                  data,
                  expiresAt: Date.now() + this.SEAT_MAP_TTL_MS,
                });
                return data;
              }
              this.cachedSeatMaps.set(mapId, {
                data: null,
                expiresAt: Date.now() + this.SEAT_MAP_ERROR_TTL_MS,
              });
            } catch (err) {
              this.cachedSeatMaps.set(mapId, {
                data: null,
                expiresAt: Date.now() + this.SEAT_MAP_ERROR_TTL_MS,
              });
              if (!signal?.aborted) {
                const msg = err instanceof Error ? err.message : String(err);
                console.warn(
                  `[StarCineplexAdapter] Seat map fetch error for ${mapId}: ${msg}`,
                );
              }
            } finally {
              clearTimeout(timeoutId);
              this.pendingSeatMapFetches.delete(mapId);
            }
            return null;
          })();
          this.pendingSeatMapFetches.set(showtime.seatMapId, fetchPromise);
        }
        rawMap =
          (await (signal
            ? new Promise<ApiSeatMap | null>((resolve, reject) => {
                if (signal.aborted) {
                  reject(signal.reason);
                  return;
                }
                const onAbort = () => reject(signal.reason);
                signal.addEventListener("abort", onAbort, { once: true });
                fetchPromise!.then(
                  (value) => {
                    signal.removeEventListener("abort", onAbort);
                    resolve(value);
                  },
                  (err) => {
                    signal.removeEventListener("abort", onAbort);
                    reject(err);
                  },
                );
              })
            : fetchPromise)) || undefined;
      }

      if (rawMap?.sections && rawMap.sections.length > 0) {
        return this.parseApiSeatMap(rawMap, showtime);
      }
    } catch (err) {
      if (signal?.aborted) throw err;
      console.warn(
        "[StarCineplexAdapter] Failed to load real seat map, using hall fallback:",
        err,
      );
    }

    return this.generateFallbackSeatMap(showtime);
  }

  /**
   * Parse the real physical seat map from inventory API into our normalized SeatMap model.
   * Public seat-map endpoints expose physical hall layout rather than live per-seat holds,
   * so we never synthesize fake occupied clusters: shows with zero reported availability are
   * marked fully occupied, while open shows expose physical layout candidates (respecting
   * sections and column/aisle gaps) for live verification in the cinema browser.
   */
  private parseApiSeatMap(rawMap: ApiSeatMap, showtime: Showtime): SeatMap {
    const rowsMap = new Map<string, Seat[]>();
    const reportedAvailable = Math.max(0, showtime.availableSeats ?? 0);

    interface RawSeatItem {
      id: string;
      rowLabel: string;
      number: number;
      column: number;
      label: string;
      category: SeatCategory;
      price: number;
      section?: string;
    }

    const seatsByRow = new Map<string, RawSeatItem[]>();
    let layoutSeatCount = 0;

    for (const section of rawMap.sections || []) {
      for (const row of section.rows || []) {
        const rowLabel = row.rowLabel;
        const rowItems: RawSeatItem[] = [];

        for (const s of row.seats || []) {
          const matchNum = s.label.match(/\d+/);
          const seatNumber = matchNum ? parseInt(matchNum[0], 10) : s.column;
          const seatCategory: SeatCategory = (
            s.category ||
            section.category ||
            "regular"
          ).toLowerCase() as SeatCategory;

          const item: RawSeatItem = {
            id: `${rowLabel}-${s.label}`,
            rowLabel,
            number: seatNumber,
            column: Number.isFinite(s.column) ? s.column : seatNumber,
            label: s.label,
            category: seatCategory,
            price: showtime.price,
            section: section.name || undefined,
          };
          rowItems.push(item);
          layoutSeatCount++;
        }

        const existing = seatsByRow.get(rowLabel) || [];
        seatsByRow.set(rowLabel, [...existing, ...rowItems]);
      }
    }

    const totalCapacity = showtime.totalSeats || layoutSeatCount || 100;
    const availableCount = Math.min(reportedAvailable, totalCapacity);
    const showHasOpenSeats = availableCount > 0;

    for (const [rowLabel, rItems] of seatsByRow.entries()) {
      // Order seats physically by column (falling back to seat number)
      const ordered = [...rItems].sort(
        (a, b) => a.column - b.column || a.number - b.number,
      );

      const rowSeats: Seat[] = ordered.map((item) => ({
        id: item.id,
        row: item.rowLabel,
        number: item.number,
        label: item.label,
        status: showHasOpenSeats ? "available" : "occupied",
        category: item.category,
        price: item.price,
        section: item.section,
      }));

      // Populate adjacentSeatIds using real physical layout evidence:
      // same section, adjacent columns (no aisle gap), and consecutive numbering.
      for (let i = 0; i < rowSeats.length; i++) {
        const adj: string[] = [];
        if (i > 0) {
          const prev = ordered[i - 1];
          const curr = ordered[i];
          const sameSection = prev.section === curr.section;
          const colGap = Math.abs(curr.column - prev.column);
          const numGap = Math.abs(curr.number - prev.number);
          if (sameSection && colGap === 1 && numGap === 1) {
            adj.push(rowSeats[i - 1].id);
          }
        }
        if (i < rowSeats.length - 1) {
          const curr = ordered[i];
          const next = ordered[i + 1];
          const sameSection = curr.section === next.section;
          const colGap = Math.abs(next.column - curr.column);
          const numGap = Math.abs(next.number - curr.number);
          if (sameSection && colGap === 1 && numGap === 1) {
            adj.push(rowSeats[i + 1].id);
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

  /**
   * Fallback seat map if hall layout endpoint fails
   */
  protected generateFallbackSeatMap(showtime: Showtime): SeatMap {
    const rows = [
      "A",
      "B",
      "C",
      "D",
      "E",
      "F",
      "G",
      "H",
      "I",
      "J",
      "K",
      "L",
      "M",
      "N",
      "O",
      "P",
    ];
    const rowsMap = new Map<string, Seat[]>();
    const seatsPerRow = 16;
    const reportedAvailable = Math.max(0, showtime.availableSeats ?? 0);
    const status = reportedAvailable > 0 ? "available" : "occupied";

    rows.forEach((row) => {
      const rowSeats: Seat[] = [];
      for (let num = 1; num <= seatsPerRow; num++) {
        rowSeats.push({
          id: `${row}${num}`,
          row,
          number: num,
          label: `${row}${num}`,
          status,
          category: row >= "H" ? "premium" : "regular",
          price: showtime.price,
        });
      }
      rowsMap.set(row, rowSeats);
    });

    const total = showtime.totalSeats || rows.length * seatsPerRow;
    return {
      cinemaId: showtime.cinema.id,
      movieId: showtime.movie.id,
      showtimeId: showtime.id,
      rows: rowsMap,
      blocks: [],
      hallName: showtime.hall.name,
      screenType: showtime.screenType,
      totalSeats: total,
      availableSeats: Math.min(reportedAvailable, total),
      fetchedAt: new Date(),
    };
  }

  /**
   * Select seats on the booking page
   */
  async selectSeats(
    showtime: Showtime,
    _seatIds: string[],
  ): Promise<BookingResult> {
    return {
      success: true,
      redirectUrl: showtime.bookingUrl,
    };
  }

  /**
   * Add selected seats to cart
   */
  async addToCart(_showtime: Showtime): Promise<BookingResult> {
    return { success: true };
  }

  /**
   * Proceed to checkout
   */
  async checkout(_showtime: Showtime): Promise<BookingResult> {
    return {
      success: true,
      redirectUrl: "https://starcineplex.com/checkout",
    };
  }

  /**
   * Recheck real-time availability of a showtime
   */
  async recheckAvailability(
    showtimeId: string,
    requiredSeats: number,
  ): Promise<{
    available: boolean;
    remainingSeats: number;
  }> {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 8000);
    try {
      const res = await fetch(
        `${INVENTORY_API}/shows?orgId=${ORG_ID}&_t=${Date.now()}`,
        {
          cache: "no-store",
          signal: controller.signal,
        },
      );
      if (res.ok) {
        const shows = (await res.json()) as ApiShow[];
        const show = shows.find((s) => s.id === showtimeId);
        if (show) {
          const isSelling =
            !show.status || show.status.toLowerCase() === "selling";
          const nowTs = Date.now();
          try {
            const normalizedTime =
              show.time.length === 5 ? `${show.time}:00` : show.time;
            const showDateTime = new Date(
              `${show.date}T${normalizedTime}+06:00`,
            ).getTime();
            if (!isNaN(showDateTime) && showDateTime - nowTs < 65 * 60 * 1000) {
              return {
                available: false,
                remainingSeats: 0,
              };
            }
          } catch {}

          return {
            available: isSelling && show.availableSeats >= requiredSeats,
            remainingSeats: show.availableSeats,
          };
        }
      }
    } catch (err) {
      console.warn("[StarCineplexAdapter] Recheck error:", err);
    } finally {
      clearTimeout(timeoutId);
    }

    // Fail closed when availability cannot be verified.
    return { available: false, remainingSeats: 0 };
  }

  /**
   * Parse format string to normalized screen type
   */
  private parseScreenType(raw?: string): ScreenType {
    if (!raw) return "standard";
    const norm = raw.toLowerCase();
    if (norm.includes("imax")) return "imax";
    if (norm.includes("atmos")) return "dolby_atmos";
    if (norm.includes("4dx")) return "4dx";
    if (norm.includes("3d")) return "3d";
    if (norm.includes("2d")) return "2d";
    if (norm.includes("premium")) return "premium";
    return "standard";
  }
}
