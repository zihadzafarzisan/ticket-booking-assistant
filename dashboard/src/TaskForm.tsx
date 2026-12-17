import { useEffect, useMemo, useRef, useState } from "react";
import { getTimeSlot, STAR_CINEPLEX_LOCATIONS } from "../../packages/core/src";
import type {
  LiveMovie,
  LiveBranch,
  LiveShow,
  LiveInventory,
  LiveHall,
  LiveSeatMapLayout,
} from "../../bot/src/live-types";
import { Icon } from "./icons";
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

export const today = () =>
  new Date(Date.now() + 6 * 3600_000).toISOString().slice(0, 10);

export default function TaskForm({
  onClose,
  onCreate,
  busy,
  connected = true,
  initial,
  movies,
  branches,
  editing = false,
  pinnedShow,
  inventory,
}: {
  onClose: () => void;
  onCreate: (input: ExtendedTaskInput) => Promise<void>;
  busy: boolean;
  connected?: boolean;
  initial?: Partial<ExtendedTaskInput>;
  movies?: LiveMovie[];
  branches?: LiveBranch[];
  editing?: boolean;
  pinnedShow?: LiveShow;
  inventory?: LiveInventory;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const initialMode = initial?.mode ?? "monitor";
  const initialSource = initial?.source ?? "live";
  const [form, setForm] = useState<ExtendedTaskInput>({
    movieName: "",
    targetDate: today(),
    requiredSeats: 2,
    mode: initialMode,
    source: initialSource,
    intervalSeconds: 2,
    allowedRows: [],
    preferredTimes: [],
    locationIds: [
      "bashundhara",
      "sony-square",
      "sks-tower",
      "shimanto-shambhar",
    ],
    preferredCategory: "any",
    rowPreference: "center",
    strategy: "best",
    keepTogether: true,
    autoReserve: true,
    openPaymentGateway: true,
    allowRowFallback: true,
    targetSeats: [],
    exactSeatsOnly: false,
    refreshBrowserPage:
      initial?.refreshBrowserPage ??
      (initialMode === "monitor" && initialSource === "live"),
    ...initial,
    ...(initial
      ? {
          exactSeatsOnly: Boolean(
            initial.targetSeats?.length && initial.exactSeatsOnly,
          ),
        }
      : {}),
  });

  const branchChoices = branches?.length
    ? branches
        .filter((branch) => branch.active)
        .map((branch) => ({ id: branch.locationId, shortName: branch.name }))
    : STAR_CINEPLEX_LOCATIONS;

  const [error, setError] = useState("");
  const [useCustomShowtime, setUseCustomShowtime] = useState<boolean>(() =>
    Boolean(initial?.preferredShowtime && !pinnedShow),
  );

  const availableHalls = useMemo(() => {
    const all = inventory?.halls || [];
    if (!all.length) return [];
    const filtered = form.locationIds.length
      ? all.filter((hall) => form.locationIds.includes(hall.locationId))
      : all;
    return sortHalls(filtered);
  }, [inventory?.halls, form.locationIds]);

  const publishedShowtimes = useMemo(() => {
    const shows = inventory?.shows || [];
    if (!shows.length) return [];
    const branchLocMap = new Map(
      (inventory?.branches || []).map((b) => [b.id, b.locationId]),
    );
    const titleNeedle = form.movieName.trim().toLowerCase();
    return shows
      .filter((show) => {
        if (show.ticketStatus === "started") return false;
        if (form.targetDate && show.date !== form.targetDate) return false;
        if (form.targetMovieId) {
          if (show.movie.id !== form.targetMovieId) return false;
        } else if (titleNeedle) {
          if (!show.movie.title.toLowerCase().includes(titleNeedle)) return false;
        }
        if (form.locationIds.length > 0 && show.venueId) {
          const locId = branchLocMap.get(show.venueId);
          if (locId && !form.locationIds.includes(locId)) return false;
        }
        return true;
      })
      .sort((a, b) =>
        `${a.time} ${a.cinema.name} ${a.hall.name}`.localeCompare(
          `${b.time} ${b.cinema.name} ${b.hall.name}`,
        ),
      );
  }, [
    inventory?.shows,
    inventory?.branches,
    form.targetDate,
    form.targetMovieId,
    form.movieName,
    form.locationIds,
  ]);

  const [selectedHallKey, setSelectedHallKey] = useState<string>(() => {
    const all = inventory?.halls || [];
    if (pinnedShow) {
      const byShow = all.find(
        (h) => h.branchId === pinnedShow.venueId && h.id === pinnedShow.hall.id,
      );
      if (byShow) return byShow.key;
    }
    if (initial?.preferredHall) {
      const target = initial.preferredHall.trim().toLowerCase();
      const byLoc = initial.locationIds?.length
        ? all.find(
            (h) =>
              initial.locationIds!.includes(h.locationId) &&
              h.name.trim().toLowerCase() === target,
          )
        : undefined;
      const fallback = all.find(
        (h) => h.name.trim().toLowerCase() === target,
      );
      return (byLoc || fallback)?.key || "";
    }
    return "";
  });

  const selectedHall = useMemo(
    () => availableHalls.find((h) => h.key === selectedHallKey),
    [availableHalls, selectedHallKey],
  );

  // Always auto-load a real Cineplex hall seat map for preview even when "All halls (auto)" is active.
  const previewHall = useMemo(() => {
    if (selectedHall) return selectedHall;
    if (publishedShowtimes.length > 0) {
      const show = publishedShowtimes[0];
      const byShow = availableHalls.find(
        (h) => h.branchId === show.venueId && h.id === show.hall.id,
      );
      if (byShow) return byShow;
    }
    return availableHalls[0];
  }, [selectedHall, publishedShowtimes, availableHalls]);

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
      setForm((prev) =>
        prev.preferredHall ? { ...prev, preferredHall: undefined } : prev,
      );
    }
  }, [selectedHallKey, selectedHall]);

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

  const selectedShow = useMemo(() => {
    if (form.targetShowId) {
      const byId = publishedShowtimes.find((s) => s.id === form.targetShowId);
      if (byId) return byId;
    }
    if (form.preferredShowtime) {
      return publishedShowtimes.find(
        (s) =>
          s.time === form.preferredShowtime &&
          (!form.preferredHall ||
            s.hall.name.toLowerCase() === form.preferredHall.toLowerCase()),
      );
    }
    return undefined;
  }, [
    form.targetShowId,
    form.preferredShowtime,
    form.preferredHall,
    publishedShowtimes,
  ]);

  const selectedShowtimeValue = useMemo(() => {
    if (useCustomShowtime) return "__custom__";
    if (selectedShow) return `show:${selectedShow.id}`;
    if (form.preferredShowtime) return "__custom__";
    return "";
  }, [useCustomShowtime, selectedShow, form.preferredShowtime]);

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
    const seats = form.targetSeats || [];
    if (!seats.length) return 0;
    let sum = 0;
    for (const seat of seats) {
      const p =
        seatPriceMap.get(seat) ??
        (selectedShow?.priceKnown ? selectedShow.price : 0);
      sum += p;
    }
    return sum;
  }, [form.targetSeats, seatPriceMap, selectedShow]);

  const activeRows = useMemo(
    () =>
      previewHall?.rows?.length
        ? previewHall.rows
        : seatMap?.rows?.length
          ? seatMap.rows
          : [...SEAT_ROWS],
    [previewHall?.rows, seatMap?.rows],
  );

  const update = <K extends keyof ExtendedTaskInput>(
    key: K,
    value: ExtendedTaskInput[K],
  ) =>
    setForm((prev) => ({
      ...prev,
      [key]: value,
      ...(key === "movieName" ? { targetMovieId: undefined } : {}),
      ...([
        "movieName",
        "targetDate",
        "locationIds",
        "preferredHall",
        "preferredShowtime",
      ].includes(key as string)
        ? { targetShowId: undefined }
        : {}),
    }));

  const toggleLocation = (locId: string) =>
    setForm((prev) => ({
      ...prev,
      locationIds: prev.locationIds.includes(locId)
        ? prev.locationIds.filter((v) => v !== locId)
        : [...prev.locationIds, locId],
      targetShowId: undefined,
    }));

  const toggleRow = (row: string) =>
    setForm((prev) => ({
      ...prev,
      allowedRows: prev.allowedRows.includes(row)
        ? prev.allowedRows.filter((v) => v !== row)
        : [...prev.allowedRows, row],
    }));

  const handleShowtimeSelect = (nextValue: string) => {
    if (nextValue === "") {
      setUseCustomShowtime(false);
      setForm((prev) => ({
        ...prev,
        preferredShowtime: undefined,
        targetShowId: undefined,
      }));
      return;
    }
    if (nextValue === "__custom__") {
      setUseCustomShowtime(true);
      setForm((prev) => ({
        ...prev,
        targetShowId: undefined,
      }));
      return;
    }
    if (nextValue.startsWith("show:")) {
      const showId = nextValue.slice(5);
      const show = publishedShowtimes.find((s) => s.id === showId);
      if (!show) return;
      setUseCustomShowtime(false);
      const matchedHall = (inventory?.halls || []).find(
        (h) => h.branchId === show.venueId && h.id === show.hall.id,
      );
      const matchedBranch = (inventory?.branches || []).find(
        (b) => b.id === show.venueId,
      );
      if (matchedHall) {
        setSelectedHallKey(matchedHall.key);
      }
      setForm((prev) => ({
        ...prev,
        movieName: prev.movieName.trim() ? prev.movieName : show.movie.title,
        targetMovieId: prev.targetMovieId || show.movie.id,
        targetShowId: show.id,
        preferredShowtime: show.time,
        preferredHall: matchedHall?.name || show.hall.name,
        preferredTimes: [getTimeSlot(show.time)],
        ...(matchedBranch ? { locationIds: [matchedBranch.locationId] } : {}),
      }));
    }
  };

  const handleHallSelect = (nextKey: string) => {
    setSelectedHallKey(nextKey);
    const hall = availableHalls.find((h) => h.key === nextKey);
    if (!hall) {
      setForm((prev) => ({
        ...prev,
        preferredHall: undefined,
        targetShowId: undefined,
      }));
      return;
    }
    const validRows = new Set(hall.rows || []);
    setForm((prev) => {
      const nextAllowedRows =
        validRows.size > 0
          ? prev.allowedRows.filter((row) => validRows.has(row))
          : prev.allowedRows;
      const nextTargetSeats =
        validRows.size > 0 && prev.targetSeats?.length
          ? prev.targetSeats.filter((seat) => {
              const row = seat.match(/^([A-Z]+)/)?.[1];
              return row ? validRows.has(row) : false;
            })
          : prev.targetSeats;
      const nextLocationIds =
        hall.locationId &&
        (prev.locationIds.length === 0 ||
          !prev.locationIds.includes(hall.locationId))
          ? [hall.locationId]
          : prev.locationIds;
      return {
        ...prev,
        preferredHall: hall.name,
        locationIds: nextLocationIds,
        targetShowId: undefined,
        allowedRows: nextAllowedRows,
        targetSeats: nextTargetSeats,
        ...(nextTargetSeats && nextTargetSeats.length === 0
          ? { exactSeatsOnly: false }
          : {}),
      };
    });
  };

  const handleTargetSeatsChange = (seats: string[]) => {
    setForm((prev) => ({
      ...prev,
      targetSeats: seats,
      requiredSeats: seats.length > 0 ? seats.length : initial?.requiredSeats ?? 2,
      ...(seats.length === 0 ? { exactSeatsOnly: false } : {}),
    }));
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError("");
    if (!connected) {
      setError("The dashboard is disconnected from the local bot service.");
      return;
    }
    const targetSeats = form.targetSeats?.length ? form.targetSeats : undefined;
    const requiredSeats = targetSeats
      ? targetSeats.length
      : Math.max(1, Math.min(50, form.requiredSeats || 2));
    const exactSeatsOnly = Boolean(
      targetSeats && form.exactSeatsOnly && targetSeats.length >= requiredSeats,
    );
    try {
      await onCreate({
        ...form,
        requiredSeats,
        source: editing ? form.source : initial?.source ?? "live",
        mode: editing ? form.mode : initial?.mode ?? "monitor",
        intervalSeconds: form.intervalSeconds || 2,
        autoReserve: editing ? form.autoReserve : initial?.autoReserve ?? true,
        openPaymentGateway: editing
          ? form.openPaymentGateway
          : initial?.openPaymentGateway ?? true,
        allowRowFallback: editing
          ? form.allowRowFallback
          : initial?.allowRowFallback ?? true,
        keepTogether: editing
          ? form.keepTogether
          : initial?.keepTogether ?? true,
        refreshBrowserPage: editing
          ? Boolean(form.refreshBrowserPage)
          : initial?.refreshBrowserPage ?? true,
        rowPreference: form.rowPreference || "center",
        strategy: form.strategy || "best",
        preferredHall: form.preferredHall,
        preferredShowtime: form.preferredShowtime,
        targetSeats,
        exactSeatsOnly,
      });
    } catch (err) {
      setError((err as Error).message);
    }
  };

  return (
    <dialog
      ref={dialog}
      className="task-dialog"
      onCancel={onClose}
      onClick={(e) => {
        if (e.target === dialog.current) onClose();
      }}
    >
      <form onSubmit={submit}>
        <header className="dialog-head">
          <div>
            <span className="eyebrow">
              {editing ? "EDIT MISSION" : "NEW MISSION"}
            </span>
            <h2>
              {editing ? "Update your mission." : "Create a booking mission."}
            </h2>
          </div>
          <button
            type="button"
            className="icon-button"
            aria-label="Close new task"
            onClick={onClose}
          >
            <Icon name="close" />
          </button>
        </header>

        <div className="dialog-body">
          {form.targetShowId && (
            <div className="pinned-show">
              <Icon name="pin" size={15} />
              <span>
                Pinned show
                {pinnedShow && (
                  <>
                    :{" "}
                    <strong>
                      {pinnedShow.date} · {pinnedShow.time} ·{" "}
                      {shortHallBranch(pinnedShow.cinema.name)} ·{" "}
                      {pinnedShow.hall.name}
                    </strong>
                  </>
                )}
              </span>
              <button
                type="button"
                className="button secondary compact"
                onClick={() => update("targetShowId", undefined)}
              >
                Unpin show
              </button>
            </div>
          )}

          {/* 1. Movie Name */}
          <label className="field">
            Movie name
            <input
              autoFocus
              required
              maxLength={120}
              placeholder="Enter Star Cineplex movie name"
              list="live-movie-titles"
              value={form.movieName}
              onChange={(e) => update("movieName", e.target.value)}
            />
          </label>
          <datalist id="live-movie-titles">
            {movies?.map((movie) => (
              <option key={movie.id} value={movie.title} />
            ))}
          </datalist>

          {/* 2. Location */}
          <div className="field">
            <div className="label-row">
              <span>Location</span>
              <button
                type="button"
                className="text-button"
                onClick={() =>
                  update(
                    "locationIds",
                    form.locationIds.length
                      ? []
                      : branchChoices.map((l) => l.id),
                  )
                }
              >
                {form.locationIds.length ? "All locations" : "Select all"}
              </button>
            </div>
            <div className="branch-choices">
              {branchChoices.map((loc) => (
                <button
                  key={loc.id}
                  type="button"
                  aria-pressed={form.locationIds.includes(loc.id)}
                  className={`choice ${form.locationIds.includes(loc.id) ? "selected" : ""}`}
                  onClick={() => toggleLocation(loc.id)}
                >
                  <Icon name="pin" size={13} />
                  {loc.shortName}
                </button>
              ))}
            </div>
          </div>

          {/* 3 & 4. Show Date, Show Time & Prices, and Hall Number */}
          <div className="form-row">
            <label className="field">
              Show date
              <input
                aria-label="Show date"
                type="date"
                required
                min={today()}
                value={form.targetDate}
                onChange={(e) => update("targetDate", e.target.value)}
              />
            </label>
            <label className="field">
              Showtime &amp; prices
              <select
                data-testid="showtime-select"
                aria-label="Showtime"
                value={selectedShowtimeValue}
                onChange={(e) => handleShowtimeSelect(e.target.value)}
              >
                <option value="">Any showtime</option>
                {publishedShowtimes.map((show) => {
                  const showHall = (inventory?.halls || []).find(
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
                      {shortHallBranch(show.cinema.name)}
                    </option>
                  );
                })}
                <option value="__custom__">Custom showtime (HH:MM)…</option>
              </select>
              {selectedShowtimeValue === "__custom__" && (
                <input
                  type="time"
                  data-testid="custom-showtime-input"
                  aria-label="Custom showtime"
                  value={form.preferredShowtime || ""}
                  onChange={(e) =>
                    setForm((prev) => ({
                      ...prev,
                      preferredShowtime: e.target.value || undefined,
                      targetShowId: undefined,
                    }))
                  }
                />
              )}
            </label>
          </div>

          {availableHalls.length > 0 && (
            <label className="field">
              Hall number
              <select
                data-testid="hall-select"
                aria-label="Cinema hall"
                value={selectedHall?.key || ""}
                onChange={(e) => handleHallSelect(e.target.value)}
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
                    <span className="price-pill" key={`${tier.name}-${tier.price}`}>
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
                  {form.targetSeats?.length} seat
                  {form.targetSeats?.length === 1 ? "" : "s"} · Est.{" "}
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
                onClick={() => update("allowedRows", [])}
              >
                Any row
              </button>
            </div>
            <div className="row-choices" aria-label="Preferred row numbers">
              {activeRows.map((row) => (
                <button
                  key={row}
                  type="button"
                  aria-pressed={form.allowedRows.includes(row)}
                  className={`choice ${form.allowedRows.includes(row) ? "selected" : ""}`}
                  onClick={() => toggleRow(row)}
                >
                  {row}
                </button>
              ))}
            </div>
          </div>

          {/* 6. Live Star Cineplex Seat Map */}
          <ExactSeatPicker
            targetSeats={form.targetSeats || []}
            exactSeatsOnly={Boolean(form.exactSeatsOnly)}
            refreshBrowserPage={Boolean(form.refreshBrowserPage)}
            showToggles={false}
            showRefreshToggle={false}
            requiredSeats={
              form.targetSeats?.length
                ? form.targetSeats.length
                : form.requiredSeats
            }
            rows={activeRows}
            seatMap={seatMap}
            seatMapLoading={seatMapLoading}
            seatMapError={seatMapError}
            onTargetSeatsChange={handleTargetSeatsChange}
            onExactSeatsOnlyChange={() => {}}
            onRefreshBrowserPageChange={() => {}}
          />

          {error && (
            <div className="form-error" role="alert">
              {error}
            </div>
          )}
        </div>

        <footer className="dialog-footer">
          <button type="button" className="button secondary" onClick={onClose}>
            Cancel
          </button>
          <button
            className="button primary"
            data-testid="task-submit-btn"
            disabled={busy || !connected}
          >
            {busy
              ? editing
                ? "Saving…"
                : "Creating…"
              : editing
                ? "Save mission"
                : "Create mission"}
            <Icon name="arrow" size={17} />
          </button>
        </footer>
      </form>
    </dialog>
  );
}
