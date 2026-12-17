import { useEffect, useMemo, useRef, useState } from "react";
import type {
  LiveHall,
  LiveInventory,
  LiveMovie,
  LiveSeatMapLayout,
} from "../../bot/src/live-types";
import {
  movieDateAvailability,
  availabilityLabels,
} from "../../bot/src/availability";
import { Icon } from "./icons";
import { today } from "./TaskForm";
import { getTimeSlot } from "../../packages/core/src";
import ExactSeatPicker from "./ExactSeatPicker";
import { useLiveSeatMap } from "./useLiveSeatMap";
import { SEAT_ROWS, type ExtendedTaskInput } from "./types";

function shortHallBranch(branchName: string): string {
  return branchName.replace(/^Star Cineplex\s*\(/, "").replace(/\)$/, "");
}

function sortHalls(halls: LiveHall[]): LiveHall[] {
  return [...halls].sort((a, b) => {
    const branchCmp = shortHallBranch(a.branchName).localeCompare(
      shortHallBranch(b.branchName),
    );
    if (branchCmp !== 0) return branchCmp;
    const numA = a.hallNumber ?? Number.MAX_SAFE_INTEGER;
    const numB = b.hallNumber ?? Number.MAX_SAFE_INTEGER;
    if (numA !== numB) return numA - numB;
    return a.name.localeCompare(b.name);
  });
}

function formatHallOption(hall: LiveHall): string {
  const title =
    hall.hallNumber !== undefined
      ? `Hall #${hall.hallNumber} (${hall.name})`
      : hall.name;
  const seats = hall.totalSeats > 0 ? ` · ${hall.totalSeats} seats` : "";
  const formats = hall.screenTypes.length
    ? ` · ${hall.screenTypes.map((s) => s.toUpperCase()).join("/")}`
    : "";
  return `${title} · ${shortHallBranch(hall.branchName)}${seats}${formats}`;
}

function computeSeatPrices(
  seatMap: LiveSeatMapLayout | null | undefined,
): Map<string, number> {
  const map = new Map<string, number>();
  if (!seatMap) return map;
  for (const section of seatMap.sections) {
    for (const row of section.rows) {
      for (const cell of row.cells) {
        if (cell.type !== "seat") continue;
        const label = cell.normalizedLabel || cell.label;
        const price = cell.price ?? row.price ?? section.price;
        if (label && typeof price === "number" && price > 0) {
          map.set(label, price);
        }
      }
    }
  }
  return map;
}

export interface MovieBookingChoice {
  movie: LiveMovie;
  date?: string;
  locationIds: string[];
}

const dayLabel = (date: string) =>
  new Date(`${date}T12:00:00+06:00`).toLocaleDateString("en-GB", {
    weekday: "short",
    day: "numeric",
    month: "short",
    timeZone: "Asia/Dhaka",
  });

export default function MovieBooking({
  choice,
  inventory,
  connected,
  onClose,
  onCreate,
}: {
  choice: MovieBookingChoice;
  inventory: LiveInventory;
  connected: boolean;
  onClose(): void;
  onCreate(input: ExtendedTaskInput): Promise<void>;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [date, setDate] = useState(choice.date || today());
  const [locations, setLocations] = useState(choice.locationIds);
  const [allowedRows, setAllowedRows] = useState<string[]>([]);
  const [targetSeats, setTargetSeats] = useState<string[]>([]);
  const [selectedHallKey, setSelectedHallKey] = useState("");
  const [preferredShowtime, setPreferredShowtime] = useState("");
  const [useCustomShowtime, setUseCustomShowtime] = useState(false);
  const [selectedShowId, setSelectedShowId] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    const el = dialog.current;
    if (el && !el.open) {
      el.showModal();
    }
    return () => {
      if (el?.open) {
        el.close();
      }
    };
  }, []);

  const movie =
    inventory.movies.find((item) => item.id === choice.movie.id) ||
    choice.movie;

  const seatCount = targetSeats.length > 0 ? targetSeats.length : 2;

  const dateAvailability = useMemo(
    () =>
      movieDateAvailability(
        inventory.shows,
        inventory.branches,
        movie.id,
        date,
        locations,
        seatCount,
      ),
    [inventory.shows, inventory.branches, movie.id, date, locations, seatCount],
  );

  const publishedDates = useMemo(() => {
    const dates = [
      ...new Set(
        inventory.shows
          .filter((show) => show.movie.id === movie.id && show.date >= today())
          .map((show) => show.date),
      ),
    ].sort();
    return dates
      .map((day) => ({
        day,
        data: movieDateAvailability(
          inventory.shows,
          inventory.branches,
          movie.id,
          day,
          locations,
          seatCount,
        ),
      }))
      .filter((item) => item.data.shows.length > 0)
      .slice(0, 10);
  }, [inventory.shows, inventory.branches, movie.id, locations, seatCount]);

  const availableHalls = useMemo(() => {
    const all = inventory.halls || [];
    if (!all.length) return [];
    const filtered = locations.length
      ? all.filter((hall) => locations.includes(hall.locationId))
      : all;
    return sortHalls(filtered);
  }, [inventory.halls, locations]);

  const selectedHall = useMemo(
    () => availableHalls.find((h) => h.key === selectedHallKey),
    [availableHalls, selectedHallKey],
  );

  const previewHall = useMemo(() => {
    if (selectedHall) return selectedHall;
    if (dateAvailability.shows.length > 0) {
      const show = dateAvailability.shows[0];
      const byShow = availableHalls.find(
        (h) => h.branchId === show.venueId && h.id === show.hall.id,
      );
      if (byShow) return byShow;
    }
    return availableHalls[0];
  }, [selectedHall, dateAvailability.shows, availableHalls]);

  const {
    seatMap,
    loading: seatMapLoading,
    error: seatMapError,
  } = useLiveSeatMap(
    previewHall
      ? { seatMapId: previewHall.seatMapId, hallId: previewHall.id }
      : undefined,
  );

  useEffect(() => {
    if (selectedHallKey && !selectedHall) {
      setSelectedHallKey("");
    }
  }, [selectedHallKey, selectedHall]);

  const selectedShow = useMemo(
    () => dateAvailability.shows.find((s) => s.id === selectedShowId),
    [dateAvailability.shows, selectedShowId],
  );

  const seatPriceMap = useMemo(() => computeSeatPrices(seatMap), [seatMap]);

  const sectionPrices = useMemo(() => {
    if (!seatMap) return [];
    const seen = new Set<string>();
    const list: Array<{ name: string; price: number }> = [];
    for (const section of seatMap.sections) {
      if (typeof section.price === "number" && section.price > 0) {
        const key = `${section.name}:${section.price}`;
        if (!seen.has(key)) {
          seen.add(key);
          list.push({ name: section.name, price: section.price });
        }
      }
    }
    return list;
  }, [seatMap]);

  const estimatedTotal = useMemo(() => {
    if (!targetSeats.length) return 0;
    let sum = 0;
    for (const seat of targetSeats) {
      const p =
        seatPriceMap.get(seat) ??
        (selectedShow?.priceKnown ? selectedShow.price : 0);
      sum += p;
    }
    return sum;
  }, [targetSeats, seatPriceMap, selectedShow]);

  const activeRows = useMemo(
    () =>
      previewHall?.rows?.length
        ? previewHall.rows
        : seatMap?.rows?.length
          ? seatMap.rows
          : [...SEAT_ROWS],
    [previewHall?.rows, seatMap?.rows],
  );

  const handleHallSelect = (nextKey: string) => {
    setSelectedHallKey(nextKey);
    setSelectedShowId("");
    const hall = availableHalls.find((h) => h.key === nextKey);
    if (!hall) return;
    if (
      hall.locationId &&
      (!locations.length || !locations.includes(hall.locationId))
    ) {
      setLocations([hall.locationId]);
    }
    if (hall.rows?.length) {
      const validRows = new Set(hall.rows);
      setAllowedRows((prev) => prev.filter((row) => validRows.has(row)));
      setTargetSeats((prev) =>
        prev.filter((seat) => {
          const row = seat.match(/^([A-Z]+)/)?.[1];
          return row ? validRows.has(row) : false;
        }),
      );
    }
  };

  const selectBookingShow = (showId: string) => {
    const show = dateAvailability.shows.find((s) => s.id === showId);
    if (!show) return;
    setUseCustomShowtime(false);
    setPreferredShowtime(show.time);
    setSelectedShowId(show.id);
    const matchedHall = inventory.halls.find(
      (h) => h.branchId === show.venueId && h.id === show.hall.id,
    );
    if (matchedHall) {
      setSelectedHallKey(matchedHall.key);
      if (
        matchedHall.locationId &&
        (!locations.length || !locations.includes(matchedHall.locationId))
      ) {
        setLocations([matchedHall.locationId]);
      }
      if (matchedHall.rows?.length) {
        const validRows = new Set(matchedHall.rows);
        setAllowedRows((prev) => prev.filter((row) => validRows.has(row)));
        setTargetSeats((prev) =>
          prev.filter((seat) => {
            const row = seat.match(/^([A-Z]+)/)?.[1];
            return row ? validRows.has(row) : false;
          }),
        );
      }
    }
  };

  const toggleRow = (row: string) =>
    setAllowedRows((prev) =>
      prev.includes(row) ? prev.filter((r) => r !== row) : [...prev, row],
    );

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    setError("");
    if (!connected) {
      setError("The dashboard is disconnected from the local bot service.");
      return;
    }
    const finalTargetSeats = targetSeats.length ? targetSeats : undefined;
    const trimmedShowtime = preferredShowtime.trim();
    setBusy(true);
    try {
      await onCreate({
        targetMovieId: movie.id,
        movieName: movie.title,
        targetDate: date,
        requiredSeats: finalTargetSeats ? finalTargetSeats.length : 2,
        locationIds: locations,
        mode: "monitor",
        source: "live",
        autoReserve: true,
        openPaymentGateway: true,
        intervalSeconds: 2,
        allowedRows,
        preferredTimes: trimmedShowtime ? [getTimeSlot(trimmedShowtime)] : [],
        preferredCategory: "any",
        rowPreference: "center",
        strategy: "best",
        keepTogether: true,
        allowRowFallback: true,
        targetSeats: finalTargetSeats,
        exactSeatsOnly: false,
        refreshBrowserPage: true,
        ...(selectedHall ? { preferredHall: selectedHall.name } : {}),
        ...(trimmedShowtime ? { preferredShowtime: trimmedShowtime } : {}),
        ...(selectedShowId &&
        dateAvailability.shows.some((s) => s.id === selectedShowId)
          ? { targetShowId: selectedShowId }
          : {}),
      });
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <dialog
      ref={dialog}
      className="task-dialog movie-booking-dialog"
      onCancel={onClose}
      onClick={(event) => {
        if (event.target === dialog.current) onClose();
      }}
    >
      <form onSubmit={submit}>
        {/* 1. Movie Name */}
        <header className="dialog-head">
          <div>
            <span className="eyebrow">MOVIE MISSION</span>
            <h2>{movie.title}</h2>
          </div>
          <button
            type="button"
            className="icon-button"
            aria-label="Close movie booking"
            onClick={onClose}
          >
            <Icon name="close" />
          </button>
        </header>

        <div className="dialog-body">
          {/* 2. Location */}
          <section className="field">
            <div className="label-row">
              <span>Location</span>
              <button
                type="button"
                className="text-button"
                onClick={() => setLocations([])}
              >
                All locations
              </button>
            </div>
            <div className="branch-choices">
              {inventory.branches
                .filter((branch) => branch.active)
                .map((branch) => (
                  <button
                    key={branch.id}
                    type="button"
                    className={`choice ${!locations.length || locations.includes(branch.locationId) ? "selected" : ""}`}
                    aria-pressed={
                      !locations.length || locations.includes(branch.locationId)
                    }
                    onClick={() =>
                      setLocations((current) =>
                        !current.length
                          ? [branch.locationId]
                          : current.includes(branch.locationId)
                            ? current.filter((id) => id !== branch.locationId)
                            : [...current, branch.locationId],
                      )
                    }
                  >
                    <Icon name="pin" size={13} />
                    {branch.name}
                  </button>
                ))}
            </div>
          </section>

          {/* 3. Show Date + Show Time & Prices */}
          <div className="form-row">
            <label className="field">
              Show date
              <input
                aria-label="Booking date"
                type="date"
                min={today()}
                required
                value={date}
                onChange={(event) => setDate(event.target.value)}
              />
            </label>
            <label className="field">
              Showtime &amp; prices
              <select
                data-testid="showtime-select"
                aria-label="Showtime"
                value={
                  useCustomShowtime
                    ? "__custom__"
                    : selectedShowId &&
                        dateAvailability.shows.some(
                          (s) => s.id === selectedShowId,
                        )
                      ? `show:${selectedShowId}`
                      : preferredShowtime
                        ? "__custom__"
                        : ""
                }
                onChange={(event) => {
                  const val = event.target.value;
                  if (!val) {
                    setUseCustomShowtime(false);
                    setPreferredShowtime("");
                    setSelectedShowId("");
                  } else if (val === "__custom__") {
                    setUseCustomShowtime(true);
                    setSelectedShowId("");
                  } else if (val.startsWith("show:")) {
                    selectBookingShow(val.slice(5));
                  }
                }}
              >
                <option value="">Any showtime</option>
                {dateAvailability.shows.map((show) => {
                  const showHall = inventory.halls.find(
                    (h) => h.branchId === show.venueId && h.id === show.hall.id,
                  );
                  const hallLabel =
                    showHall?.hallNumber !== undefined
                      ? `Hall #${showHall.hallNumber}`
                      : show.hall.name;
                  return (
                    <option key={show.id} value={`show:${show.id}`}>
                      {show.time}
                      {show.priceKnown
                        ? ` · ৳${show.price.toLocaleString()}`
                        : ""}{" "}
                      · {hallLabel} · {show.screenType.toUpperCase()} ·{" "}
                      {inventory.branches.find((b) => b.id === show.venueId)
                        ?.name || shortHallBranch(show.cinema.name)}
                    </option>
                  );
                })}
                <option value="__custom__">Custom showtime (HH:MM)…</option>
              </select>
              {(useCustomShowtime ||
                (Boolean(preferredShowtime) && !selectedShowId)) && (
                <input
                  type="time"
                  data-testid="custom-showtime-input"
                  aria-label="Custom showtime"
                  value={preferredShowtime}
                  onChange={(event) => {
                    setPreferredShowtime(event.target.value);
                    setSelectedShowId("");
                  }}
                />
              )}
            </label>
          </div>

          {publishedDates.length > 0 && (
            <div className="booking-date-options" aria-label="Published dates">
              {publishedDates.map(({ day, data }) => (
                <button
                  key={day}
                  type="button"
                  aria-pressed={date === day}
                  className={date === day ? "selected" : ""}
                  onClick={() => setDate(day)}
                >
                  <strong>{dayLabel(day)}</strong>
                  <span>{availabilityLabels[data.state]}</span>
                </button>
              ))}
            </div>
          )}

          {dateAvailability.shows.length > 0 && (
            <section
              className="booking-show-list"
              aria-label="Shows for selected date"
            >
              {dateAvailability.shows.map((show) => {
                const matchedHall = inventory.halls.find(
                  (h) => h.branchId === show.venueId && h.id === show.hall.id,
                );
                const isCurrent =
                  selectedShowId === show.id ||
                  (!selectedShowId &&
                    Boolean(matchedHall) &&
                    selectedHall?.key === matchedHall?.key);
                return (
                  <div key={show.id}>
                    <span>
                      <strong>
                        {show.time}
                        {show.priceKnown
                          ? ` · ৳${show.price.toLocaleString()}`
                          : ""}
                      </strong>
                      <small>
                        {
                          inventory.branches.find(
                            (branch) => branch.id === show.venueId,
                          )?.name
                        }{" "}
                        ·{" "}
                        {matchedHall?.hallNumber !== undefined
                          ? `Hall #${matchedHall.hallNumber} (${show.hall.name})`
                          : show.hall.name}{" "}
                        · {show.screenType.toUpperCase()}
                      </small>
                    </span>
                    <span className="booking-show-row-right">
                      {matchedHall && (
                        <button
                          type="button"
                          className={`button secondary compact ${isCurrent ? "is-active-hall" : ""}`}
                          data-testid={`booking-show-seatmap-${show.id}`}
                          onClick={() => selectBookingShow(show.id)}
                        >
                          <Icon name="grid" size={12} />
                          {isCurrent ? "Map loaded" : "Seat map"}
                        </button>
                      )}
                    </span>
                  </div>
                );
              })}
            </section>
          )}

          {/* 4. Hall Number */}
          {availableHalls.length > 0 && (
            <label className="field">
              Hall number
              <select
                data-testid="hall-select"
                aria-label="Cinema hall"
                value={selectedHall?.key || ""}
                onChange={(event) => handleHallSelect(event.target.value)}
              >
                <option value="">All halls (auto)</option>
                {availableHalls.map((hall) => (
                  <option key={hall.key} value={hall.key}>
                    {formatHallOption(hall)}
                  </option>
                ))}
              </select>
            </label>
          )}

          {/* Prices Summary */}
          {(sectionPrices.length > 0 ||
            selectedShow?.priceKnown ||
            estimatedTotal > 0) && (
            <div
              className="mission-price-summary"
              data-testid="mission-price-summary"
            >
              <div className="mission-price-tiers">
                {sectionPrices.length > 0 ? (
                  sectionPrices.map((tier) => (
                    <span
                      className="price-pill"
                      key={`${tier.name}-${tier.price}`}
                    >
                      {tier.name}: <strong>৳{tier.price.toLocaleString()}</strong>
                    </span>
                  ))
                ) : selectedShow?.priceKnown ? (
                  <span className="price-pill">
                    Ticket price:{" "}
                    <strong>৳{selectedShow.price.toLocaleString()}</strong>
                  </span>
                ) : null}
              </div>
              {estimatedTotal > 0 && (
                <span className="mission-price-total">
                  {targetSeats.length} seat
                  {targetSeats.length === 1 ? "" : "s"} · Est.{" "}
                  <strong>৳{estimatedTotal.toLocaleString()}</strong>
                </span>
              )}
            </div>
          )}

          {/* 5. Row Numbers */}
          <div className="field">
            <div className="label-row">
              <span>Row numbers</span>
              <button
                type="button"
                className="text-button"
                onClick={() => setAllowedRows([])}
              >
                Any row
              </button>
            </div>
            <div className="row-choices" aria-label="Preferred row numbers">
              {activeRows.map((row) => (
                <button
                  key={row}
                  type="button"
                  aria-pressed={allowedRows.includes(row)}
                  className={`choice ${allowedRows.includes(row) ? "selected" : ""}`}
                  onClick={() => toggleRow(row)}
                >
                  {row}
                </button>
              ))}
            </div>
          </div>

          {/* 6. Live Star Cineplex Seat Map */}
          <ExactSeatPicker
            targetSeats={targetSeats}
            exactSeatsOnly={false}
            refreshBrowserPage
            showToggles={false}
            showRefreshToggle={false}
            requiredSeats={seatCount}
            rows={activeRows}
            seatMap={seatMap}
            seatMapLoading={seatMapLoading}
            seatMapError={seatMapError}
            onTargetSeatsChange={setTargetSeats}
            onExactSeatsOnlyChange={() => {}}
            onRefreshBrowserPageChange={() => {}}
          />

          {error && (
            <p className="form-error" role="alert">
              {error}
            </p>
          )}
        </div>

        <footer className="dialog-footer">
          <button type="button" className="button secondary" onClick={onClose}>
            Cancel
          </button>
          <button
            className="button primary"
            data-testid="booking-submit-btn"
            disabled={busy || !connected}
          >
            {busy ? "Creating…" : "Create mission"}
            <Icon name="arrow" size={17} />
          </button>
        </footer>
      </form>
    </dialog>
  );
}
