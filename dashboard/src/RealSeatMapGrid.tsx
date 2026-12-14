import {
  formatSeatCategory,
  type LiveSeatMapLayout,
} from "./types";

function categorySlug(category?: string): string {
  return (category || "standard")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-");
}

function shortBranchLabel(branchName?: string): string {
  if (!branchName) return "";
  return branchName.replace(/^Star Cineplex\s*\(/, "").replace(/\)$/, "");
}

export default function RealSeatMapGrid({
  seatMap,
  selectedSeats,
  onToggleSeat,
}: {
  seatMap: LiveSeatMapLayout;
  selectedSeats: string[];
  onToggleSeat: (normalizedLabel: string) => void;
}) {
  const selectedSet = new Set(selectedSeats);
  const categories = seatMap.categories.length
    ? seatMap.categories
    : [
        ...new Set(
          seatMap.sections
            .map((section) => section.category)
            .filter((value): value is string => Boolean(value)),
        ),
      ];
  const compactCells = seatMap.columnCount > 24;
  const branchLabel = shortBranchLabel(seatMap.branchName);

  return (
    <div
      className={`seat-picker-map real-seat-map ${compactCells ? "is-wide" : ""}`}
      data-testid="real-seat-map"
      data-seat-map-id={seatMap.seatMapId}
      role="group"
      aria-label={`Real seat map for ${seatMap.hallName}`}
    >
      <div className="seat-picker-header real-seat-map-header">
        <span className="seat-category-bar">
          {seatMap.hallNumber !== undefined
            ? `HALL ${seatMap.hallNumber} · `
            : ""}
          {seatMap.hallName.toUpperCase()}
          {branchLabel ? ` · ${branchLabel.toUpperCase()}` : ""}
        </span>
        <span className="seat-picker-count">
          {seatMap.totalSeats} seats · {seatMap.rowCount} rows ·{" "}
          {selectedSeats.length} selected
        </span>
      </div>

      <div className="seat-picker-screen">
        <div className="screen-trapezoid">
          <span>SCREEN THIS WAY</span>
        </div>
      </div>

      <div className="seat-picker-scroll real-seat-scroll">
        <div className="real-seat-sections">
          {seatMap.sections.map((section, sectionIndex) => {
            const cat = categorySlug(section.category);
            return (
              <div
                className={`real-seat-section cat-${cat}`}
                key={`${section.name}-${sectionIndex}`}
                data-testid={`seat-map-section-${cat}`}
              >
                <div className="real-seat-section-head">
                  <span className="real-seat-section-name">
                    <i className={`cat-dot cat-${cat}`} />
                    {section.name}
                    {section.category &&
                      section.name.toLowerCase() !==
                        formatSeatCategory(section.category).toLowerCase() && (
                        <small>{formatSeatCategory(section.category)}</small>
                      )}
                  </span>
                  {section.price !== undefined && section.price > 0 && (
                    <span className="real-seat-section-price">
                      ৳{section.price.toLocaleString()}
                    </span>
                  )}
                </div>

                <div className="real-seat-rows">
                  {section.rows.map((row) => (
                    <div
                      className="seat-picker-row real-seat-row"
                      key={`${sectionIndex}-${row.label}-${row.rowIndex}`}
                    >
                      <span
                        className="seat-picker-row-label"
                        aria-hidden="true"
                      >
                        {row.label}
                      </span>
                      <div className="seat-picker-cells real-seat-cells">
                        {row.cells.map((cell, cellIndex) => {
                          if (cell.type === "gap") {
                            return (
                              <span
                                key={`gap-${row.label}-${cell.column}-${cellIndex}`}
                                className="seat-picker-gap"
                                data-testid="seat-picker-gap"
                                aria-hidden="true"
                              />
                            );
                          }
                          const canonical =
                            cell.normalizedLabel || cell.label || "";
                          const displayLabel = cell.label || canonical;
                          const isSelected = selectedSet.has(canonical);
                          const cellCat = categorySlug(
                            cell.category || row.category || section.category,
                          );
                          const price = cell.price ?? row.price ?? section.price;
                          return (
                            <button
                              key={`${row.label}-${canonical}-${cell.column}`}
                              type="button"
                              data-testid={`seat-picker-cell-${canonical}`}
                              data-seat-label={displayLabel}
                              data-category={cellCat}
                              aria-label={`Row ${row.label} seat ${displayLabel}, ${section.name}${price ? `, ৳${price}` : ""}`}
                              aria-pressed={isSelected}
                              title={`${displayLabel} · ${section.name} (${formatSeatCategory(cell.category || row.category || section.category)})${price ? ` · ৳${price.toLocaleString()}` : ""}`}
                              className={`seat-picker-cell real-seat-cell cat-${cellCat} ${isSelected ? "selected" : ""}`}
                              onClick={() => onToggleSeat(canonical)}
                            >
                              {displayLabel}
                            </button>
                          );
                        })}
                      </div>
                      <span
                        className="seat-picker-row-label"
                        aria-hidden="true"
                      >
                        {row.label}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            );
          })}
        </div>
      </div>

      <div className="seat-picker-legend real-seat-legend">
        <span>
          <i className="selected" />
          Selected ({selectedSeats.length})
        </span>
        {categories.map((cat) => {
          const slug = categorySlug(cat);
          return (
            <span key={slug} data-testid={`seat-legend-${slug}`}>
              <i className={`cat-swatch cat-${slug}`} />
              {formatSeatCategory(cat)}
            </span>
          );
        })}
        <span>
          <i className="gap-swatch" />
          Aisle gap
        </span>
      </div>
    </div>
  );
}
