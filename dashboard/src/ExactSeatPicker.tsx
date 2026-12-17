import { useEffect, useMemo, useState } from "react";
import { Icon } from "./icons";
import RealSeatMapGrid from "./RealSeatMapGrid";
import {
  SEAT_PICKER_COLS,
  SEAT_ROWS,
  parseTargetSeatsInput,
  type LiveSeatMapLayout,
} from "./types";

export default function ExactSeatPicker({
  targetSeats,
  exactSeatsOnly,
  refreshBrowserPage,
  showToggles = true,
  showRefreshToggle = true,
  requiredSeats,
  rows = SEAT_ROWS,
  cols = SEAT_PICKER_COLS,
  maxSeats,
  seatMap,
  seatMapLoading = false,
  seatMapError,
  onTargetSeatsChange,
  onExactSeatsOnlyChange,
  onRefreshBrowserPageChange,
}: {
  targetSeats: string[];
  exactSeatsOnly: boolean;
  refreshBrowserPage: boolean;
  showToggles?: boolean;
  showRefreshToggle?: boolean;
  requiredSeats: number;
  rows?: readonly string[];
  cols?: readonly number[];
  maxSeats?: number;
  seatMap?: LiveSeatMapLayout | null;
  seatMapLoading?: boolean;
  seatMapError?: string;
  onTargetSeatsChange(seats: string[]): void;
  onExactSeatsOnlyChange(exactOnly: boolean): void;
  onRefreshBrowserPageChange(enabled: boolean): void;
}) {
  const [text, setText] = useState(() => targetSeats.join(", "));
  const targetSeatsKey = targetSeats.join(",");
  const hasTargetSeats = targetSeats.length > 0;
  const aisleAfter = Math.floor(cols.length / 2);
  const firstRow = rows[0] || "A";
  const lastRow = rows[rows.length - 1] || "P";
  const firstCol = cols[0] ?? 1;
  const lastCol = cols[cols.length - 1] ?? 16;

  const realSeatSet = useMemo(() => {
    if (!seatMap) return null;
    const set = new Set<string>();
    for (const section of seatMap.sections) {
      for (const row of section.rows) {
        for (const cell of row.cells) {
          if (cell.type === "seat") {
            const label = cell.normalizedLabel || cell.label;
            if (label) set.add(label);
          }
        }
      }
    }
    return set;
  }, [seatMap]);

  useEffect(() => {
    setText((current) =>
      parseTargetSeatsInput(current).join(",") === targetSeatsKey
        ? current
        : targetSeatsKey
          ? targetSeatsKey.split(",").join(", ")
          : "",
    );
  }, [targetSeatsKey]);

  useEffect(() => {
    if (!hasTargetSeats && exactSeatsOnly) {
      onExactSeatsOnlyChange(false);
    }
  }, [hasTargetSeats, exactSeatsOnly, onExactSeatsOnlyChange]);

  const toggleSeat = (label: string) => {
    const isRemoving = targetSeats.includes(label);
    if (!isRemoving && maxSeats && targetSeats.length >= maxSeats) {
      return;
    }
    const next = isRemoving
      ? targetSeats.filter((seat) => seat !== label)
      : [...targetSeats, label];
    onTargetSeatsChange(next);
    if (next.length === 0 && exactSeatsOnly) {
      onExactSeatsOnlyChange(false);
    }
  };

  const handleTextChange = (raw: string) => {
    setText(raw);
    const parsedRaw = parseTargetSeatsInput(raw);
    const parsedAll = realSeatSet
      ? parsedRaw.filter((seat) => realSeatSet.has(seat))
      : rows === SEAT_ROWS && cols === SEAT_PICKER_COLS
        ? parsedRaw
        : (() => {
            const allowedSet = new Set(
              rows.flatMap((r) => cols.map((c) => `${r}${c}`)),
            );
            return parsedRaw.filter((seat) => allowedSet.has(seat));
          })();
    const parsed = maxSeats ? parsedAll.slice(0, maxSeats) : parsedAll;
    if (parsed.join(",") !== targetSeatsKey) {
      onTargetSeatsChange(parsed);
      if (parsed.length === 0 && exactSeatsOnly) {
        onExactSeatsOnlyChange(false);
      }
    }
  };

  const handleTextBlur = () => {
    setText(targetSeats.join(", "));
  };

  return (
    <section className="exact-seat-section" aria-label="Exact seat selection">
      <div className="field">
        <div className="label-row">
          <label htmlFor="target-seats-text">
            Exact target seats <span className="muted">(optional · e.g. E5, E6)</span>
          </label>
          {hasTargetSeats && (
            <button
              type="button"
              className="text-button"
              onClick={() => {
                setText("");
                onTargetSeatsChange([]);
                if (exactSeatsOnly) {
                  onExactSeatsOnlyChange(false);
                }
              }}
            >
              Clear seats
            </button>
          )}
        </div>
        <input
          id="target-seats-text"
          data-testid="target-seats-input"
          type="text"
          placeholder="Type seats like E5, E6 or pick from the map below"
          value={text}
          onChange={(e) => handleTextChange(e.target.value)}
          onBlur={handleTextBlur}
        />
        {hasTargetSeats && (
          <div className="seat-chip-list" aria-label="Selected target seats">
            {targetSeats.map((seat) => (
              <span className="seat-chip" key={seat}>
                {seat}
                <button
                  type="button"
                  aria-label={`Remove seat ${seat}`}
                  onClick={() => toggleSeat(seat)}
                >
                  <Icon name="close" size={11} />
                </button>
              </span>
            ))}
          </div>
        )}
        <small>
          {hasTargetSeats
            ? `${targetSeats.length} exact seat${targetSeats.length === 1 ? "" : "s"} locked in (${targetSeats.join(", ")}). Seat count synced automatically.`
            : "Optional — leave blank and the bot will take as many seats as you requested starting from your chosen rows (with automatic E → F → G fallback)."}
        </small>
      </div>

      {seatMapLoading && (
        <div
          className="seat-map-status"
          data-testid="seat-map-loading"
          role="status"
        >
          <Icon name="repeat" size={14} />
          <span>Loading real Star Cineplex hall seat map…</span>
        </div>
      )}
      {seatMapError && !seatMapLoading && (
        <div
          className="seat-map-status is-error"
          data-testid="seat-map-error"
          role="note"
        >
          <Icon name="bell" size={14} />
          <span>
            Could not load real hall map ({seatMapError}). Using generic layout
            below.
          </span>
        </div>
      )}

      {seatMap ? (
        <RealSeatMapGrid
          seatMap={seatMap}
          selectedSeats={targetSeats}
          onToggleSeat={toggleSeat}
        />
      ) : (
        <div
          className="seat-picker-map"
          role="group"
          aria-label="Interactive seat map"
        >
          <div className="seat-picker-header">
            <span className="seat-category-bar">
              STAR CINEPLEX HALL LAYOUT · ROWS {firstRow}–{lastRow}
            </span>
            <span className="seat-picker-count">
              {targetSeats.length} selected
            </span>
          </div>
          <div className="seat-picker-screen">
            <div className="screen-trapezoid">
              <span>SCREEN THIS WAY</span>
            </div>
          </div>
          <div className="seat-picker-scroll seat-picker-grid-wrap">
            <div className="seat-picker-grid">
              {rows.map((row) => (
                <div className="seat-picker-row" key={row}>
                  <span className="seat-picker-row-label" aria-hidden="true">
                    {row}
                  </span>
                  <div className="seat-picker-cells">
                    {cols.map((col) => {
                      const label = `${row}${col}`;
                      const selected = targetSeats.includes(label);
                      return (
                        <button
                          key={label}
                          type="button"
                          data-testid={`seat-picker-cell-${label}`}
                          aria-label={`Seat ${label}`}
                          aria-pressed={selected}
                          title={label}
                          className={`seat-picker-cell ${selected ? "selected" : ""} ${col === aisleAfter ? "aisle-after" : ""}`}
                          onClick={() => toggleSeat(label)}
                        >
                          {col}
                        </button>
                      );
                    })}
                  </div>
                  <span className="seat-picker-row-label" aria-hidden="true">
                    {row}
                  </span>
                </div>
              ))}
            </div>
          </div>
          <div className="seat-picker-legend">
            <span>
              <i className="selected" />
              Target seat ({targetSeats.length})
            </span>
            <span>
              <i />
              Tap any seat {firstRow}
              {firstCol}–{lastRow}
              {lastCol}
            </span>
            <span>
              <i className="occupied" />
              Occupied (live check)
            </span>
          </div>
        </div>
      )}

      {showToggles && (
        <div className="sniper-toggles">
          <label className={`check-row ${!hasTargetSeats ? "is-disabled" : ""}`}>
            <input
              type="checkbox"
              data-testid="exact-seats-only-toggle"
              disabled={!hasTargetSeats}
              checked={hasTargetSeats && exactSeatsOnly}
              onChange={(e) =>
                onExactSeatsOnlyChange(hasTargetSeats ? e.target.checked : false)
              }
            />
            <span>
              <strong>
                {hasTargetSeats && exactSeatsOnly
                  ? "Exact seats only (strict)"
                  : "Fallback to best available contiguous seats"}
              </strong>
              <small>
                {!hasTargetSeats
                  ? "Select at least 1 exact seat above to enable strict exact-only mode."
                  : exactSeatsOnly
                    ? "Only accept your exact selected seats. If any seat is taken mid-click, roll back cleanly and keep retrying."
                    : "Try your exact seats first; if unavailable, automatically grab available seats starting in your preferred rows (with E → F → G fallback)."}
              </small>
              {hasTargetSeats &&
                exactSeatsOnly &&
                targetSeats.length < requiredSeats && (
                  <small className="toggle-warn">
                    Select at least {requiredSeats} exact seat
                    {requiredSeats === 1 ? "" : "s"} or lower seat count.
                  </small>
                )}
            </span>
          </label>

          {showRefreshToggle && (
            <label className="check-row">
              <input
                type="checkbox"
                data-testid="refresh-browser-page-toggle"
                checked={refreshBrowserPage}
                onChange={(e) => onRefreshBrowserPageChange(e.target.checked)}
              />
              <span>
                <strong>Live Cineplex page refresh</strong>
                <small>
                  Keep a pre-warmed Cineplex tab refreshing on every check
                  alongside API checks for instant ticket-drop detection.
                </small>
              </span>
            </label>
          )}
        </div>
      )}
    </section>
  );
}
