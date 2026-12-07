import { TIME_SLOT_CONFIG, type TimeSlot } from "../../packages/core/src";
import { SEAT_CATEGORY_OPTIONS, type ExtendedTaskInput } from "./types";

export default function BookingPreferences({
  allowedRows,
  preferredTimes,
  preferredCategory,
  onRowsChange,
  onTimesChange,
  onCategoryChange,
}: {
  allowedRows: string[];
  preferredTimes: TimeSlot[];
  preferredCategory?: ExtendedTaskInput["preferredCategory"];
  onRowsChange(rows: string[]): void;
  onTimesChange(times: TimeSlot[]): void;
  onCategoryChange?(category: ExtendedTaskInput["preferredCategory"]): void;
}) {
  return (
    <>
      <section className="field" aria-label="Preferred showtimes">
        <div className="label-row">
          <span>Showtime</span>
          <button
            type="button"
            className="text-button"
            onClick={() => onTimesChange([])}
          >
            Any time
          </button>
        </div>
        <div className="slot-choices">
          {(Object.keys(TIME_SLOT_CONFIG) as TimeSlot[]).map((slot) => (
            <button
              type="button"
              key={slot}
              aria-pressed={preferredTimes.includes(slot)}
              className={`choice ${preferredTimes.includes(slot) ? "selected" : ""}`}
              onClick={() =>
                onTimesChange(
                  preferredTimes.includes(slot)
                    ? preferredTimes.filter((time) => time !== slot)
                    : [...preferredTimes, slot],
                )
              }
            >
              {TIME_SLOT_CONFIG[slot].label}
              <small>{TIME_SLOT_CONFIG[slot].desc}</small>
            </button>
          ))}
        </div>
        <small>
          {preferredTimes.length
            ? "Only selected time slots will be searched. Times are in Dhaka time."
            : "Any showtime. Times are in Dhaka time."}
        </small>
      </section>
      {onCategoryChange && (
        <label className="field">
          Hall / Seat tier
          <select
            data-testid="hall-tier-select"
            aria-label="Hall / seat tier"
            value={preferredCategory ?? "any"}
            onChange={(event) =>
              onCategoryChange(
                event.target.value as ExtendedTaskInput["preferredCategory"],
              )
            }
          >
            {SEAT_CATEGORY_OPTIONS.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
          <small>
            Filter by Star Cineplex seat or hall tier (e.g. Regular (Standard),
            Premium, VIP, Semi-Recliner), or leave on Any tier.
          </small>
        </label>
      )}
      <section className="field" aria-label="Seat rows">
        <div className="label-row">
          <span>Starting / preferred rows</span>
          <button
            type="button"
            className="text-button"
            onClick={() => onRowsChange([])}
          >
            Any row
          </button>
        </div>
        <div className="row-choices">
          {[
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
          ]
            .concat(allowedRows)
            .filter((row, index, rows) => rows.indexOf(row) === index)
            .map((row) => (
              <button
                key={row}
                type="button"
                aria-pressed={allowedRows.includes(row)}
                className={`choice ${allowedRows.includes(row) ? "selected" : ""}`}
                onClick={() =>
                  onRowsChange(
                    allowedRows.includes(row)
                      ? allowedRows.filter((value) => value !== row)
                      : [...allowedRows, row],
                  )
                }
              >
                {row}
              </button>
            ))}
        </div>
        <small>
          {allowedRows.length
            ? "Starts in your selected row(s). If not enough seats are free there, the bot checks up to 3 nearby rows behind (e.g. E → F → G → H) and won't jump across the whole hall to distant rows."
            : "Any available row. Pick starting row(s) above to start there and check up to 3 nearby rows behind (E → F → G → H) without jumping to distant rows."}
        </small>
      </section>
    </>
  );
}
