import { useEffect, useMemo, useRef, useState } from "react";
import { getTimeSlot } from "../../packages/core/src";
import type { LiveShow } from "../../bot/src/live-types";
import { Icon } from "./icons";
import RealSeatMapGrid from "./RealSeatMapGrid";
import { useLiveSeatMap } from "./useLiveSeatMap";
import {
  formatSeatCategory,
  type ExtendedTaskInput,
  type LiveHall,
} from "./types";

export default function HallSeatMapModal({
  hall,
  show,
  onClose,
  onUseInMission,
}: {
  hall: LiveHall;
  show?: LiveShow;
  onClose: () => void;
  onUseInMission: (seed: Partial<ExtendedTaskInput>) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [selectedSeats, setSelectedSeats] = useState<string[]>([]);
  const { seatMap, loading, error } = useLiveSeatMap({
    seatMapId: hall.seatMapId,
    hallId: hall.id,
    showId: show?.id,
  });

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

  const seatPriceMap = useMemo(() => {
    const map = new Map<string, number>();
    if (!seatMap) return map;
    for (const section of seatMap.sections) {
      for (const row of section.rows) {
        for (const cell of row.cells) {
          if (cell.type === "seat") {
            const label = cell.normalizedLabel || cell.label;
            const price = cell.price ?? row.price ?? section.price;
            if (label && price !== undefined && price > 0) {
              map.set(label, price);
            }
          }
        }
      }
    }
    return map;
  }, [seatMap]);

  const estimatedTotal = useMemo(() => {
    if (!selectedSeats.length) return 0;
    let total = 0;
    for (const label of selectedSeats) {
      total += seatPriceMap.get(label) ?? show?.price ?? 0;
    }
    return total;
  }, [selectedSeats, seatPriceMap, show?.price]);

  const toggleSeat = (label: string) => {
    setSelectedSeats((prev) =>
      prev.includes(label)
        ? prev.filter((item) => item !== label)
        : prev.length < 50
          ? [...prev, label]
          : prev,
    );
  };

  const handleUseInMission = () => {
    const selectedRows = [
      ...new Set(
        selectedSeats
          .map((seat) => seat.match(/^([A-Z]+)/)?.[1])
          .filter((row): row is string => Boolean(row)),
      ),
    ];
    const isOpen = show?.ticketStatus === "open";
    const seed: Partial<ExtendedTaskInput> = {
      source: "live",
      locationIds: hall.locationId ? [hall.locationId] : [],
      preferredHall: hall.name,
      autoReserve: true,
      openPaymentGateway: true,
      intervalSeconds: 2,
      ...(selectedSeats.length > 0
        ? {
            targetSeats: selectedSeats,
            requiredSeats: selectedSeats.length,
            exactSeatsOnly: true,
            allowedRows: selectedRows,
          }
        : {
            allowedRows: [],
          }),
      ...(show
        ? {
            movieName: show.movie.title,
            targetMovieId: show.movie.id,
            targetShowId: show.id,
            targetDate: show.date,
            mode: isOpen ? "instant" : "monitor",
            refreshBrowserPage: !isOpen,
            preferredTimes: [getTimeSlot(show.time)],
          }
        : {
            mode: "monitor",
            refreshBrowserPage: true,
          }),
    };
    onClose();
    onUseInMission(seed);
  };

  const rowsList = seatMap?.rows?.length ? seatMap.rows : hall.rows;
  const rowRange =
    rowsList.length > 1
      ? `${rowsList[0]}–${rowsList[rowsList.length - 1]}`
      : rowsList[0] || "";
  const categories = seatMap?.categories?.length
    ? seatMap.categories
    : hall.categories;

  return (
    <dialog
      ref={dialog}
      className="task-dialog hall-seatmap-dialog"
      data-testid="hall-seatmap-modal"
      onCancel={onClose}
      onClick={(event) => {
        if (event.target === dialog.current) onClose();
      }}
    >
      <header className="dialog-head">
        <div>
          <span className="eyebrow">
            {hall.hallNumber !== undefined
              ? `HALL ${hall.hallNumber} · REAL SEAT MAP`
              : "REAL HALL SEAT MAP"}
          </span>
          <h2>
            {hall.name} · {hall.branchName}
          </h2>
          <p>
            {show
              ? `${show.movie.title} · ${show.date} · ${show.time} · ${show.screenType.toUpperCase()}`
              : `${seatMap?.totalSeats ?? hall.totalSeats} seats${rowRange ? ` · Rows ${rowRange}` : ""}${hall.screenTypes.length ? ` · ${hall.screenTypes.map((s) => s.toUpperCase()).join(" / ")}` : ""}`}
          </p>
        </div>
        <button
          type="button"
          className="icon-button"
          aria-label="Close hall seat map"
          onClick={onClose}
        >
          <Icon name="close" />
        </button>
      </header>

      <div className="dialog-body hall-seatmap-body">
        <div className="hall-modal-meta">
          {hall.hallNumber !== undefined && (
            <span className="hall-number-pill">Hall #{hall.hallNumber}</span>
          )}
          {categories.map((cat) => (
            <span key={cat} className="hall-meta-chip">
              {formatSeatCategory(cat)}
            </span>
          ))}
          {hall.screenTypes.map((fmt) => (
            <span key={fmt} className="hall-meta-chip format">
              {fmt.toUpperCase()}
            </span>
          ))}
          {seatMap && (
            <span className="hall-meta-chip">
              Numbering:{" "}
              {seatMap.orientation.reverseColumnOrder ? "R → L" : "L → R"}
            </span>
          )}
        </div>

        {loading && (
          <div
            className="waiting-state hall-map-loading"
            data-testid="hall-modal-loading"
          >
            <span className="radar scanning">
              <Icon name="grid" size={26} />
            </span>
            <h3>Loading real hall layout…</h3>
            <p>Fetching Star Cineplex seat map geometry and section tiers.</p>
          </div>
        )}

        {error && !loading && (
          <div className="form-error" role="alert" data-testid="hall-modal-error">
            <Icon name="bell" size={16} />
            {error}
          </div>
        )}

        {seatMap && !loading && (
          <RealSeatMapGrid
            seatMap={seatMap}
            selectedSeats={selectedSeats}
            onToggleSeat={toggleSeat}
          />
        )}

        <div className="hall-modal-selection-bar">
          <div>
            <strong>
              {selectedSeats.length > 0
                ? `${selectedSeats.length} seat${selectedSeats.length === 1 ? "" : "s"} selected`
                : "Click any seats above to target them in a mission"}
            </strong>
            {selectedSeats.length > 0 && (
              <div className="seat-chip-list">
                {selectedSeats.map((seat) => (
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
          </div>
          {selectedSeats.length > 0 && (
            <div className="hall-modal-selection-right">
              {estimatedTotal > 0 && (
                <strong>৳{estimatedTotal.toLocaleString()}</strong>
              )}
              <button
                type="button"
                className="text-button"
                onClick={() => setSelectedSeats([])}
              >
                Clear seats
              </button>
            </div>
          )}
        </div>
      </div>

      <footer className="dialog-footer">
        <button type="button" className="button secondary" onClick={onClose}>
          Close
        </button>
        <button
          type="button"
          className="button primary"
          data-testid="hall-modal-use-mission-btn"
          onClick={handleUseInMission}
        >
          <Icon name="ticket" size={16} />
          {selectedSeats.length > 0
            ? `Use ${selectedSeats.length} seat${selectedSeats.length === 1 ? "" : "s"} in New Mission`
            : "Book this hall"}
          <Icon name="arrow" size={15} />
        </button>
      </footer>
    </dialog>
  );
}
