/**
 * Seat Block Detection Algorithm
 *
 * Identifies maximal contiguous available seat blocks in a seat map.
 * This is the core algorithm that powers the "no redundant results" feature.
 */

import {
  Seat,
  SeatBlock,
  SeatMap,
  createSeatBlock,
} from "../../types/seat";
import {
  isRowAllowed,
  DEFAULT_ALLOWED_ROWS,
  normalizeRowLabel,
} from "../../utils/date";

export { isRowAllowed, DEFAULT_ALLOWED_ROWS, normalizeRowLabel };

/**
 * Configuration for block detection
 */
export interface BlockDetectionConfig {
  /** Minimum number of seats required */
  requiredSeats: number;

  /** Allowed row labels to search (e.g. ['B', 'C', 'D', 'E', 'F']) */
  allowedRows?: string[];

  /** Whether to consider seat categories (VIP, couple, etc.) */
  respectCategories?: boolean;

  /** Preferred seat categories */
  preferredCategories?: string[];

  /** Whether seats with numeric gaps should be considered contiguous */
  allowNumericGaps?: boolean;
}

/**
 * Detect all maximal contiguous blocks of available seats in a seat map
 *
 * @param seatMap - The parsed seat map
 * @param config - Detection configuration
 * @returns Array of seat blocks that meet the requirement
 */
export function detectSeatBlocks(
  seatMap: SeatMap,
  config: BlockDetectionConfig,
): SeatBlock[] {
  const allBlocks: SeatBlock[] = [];

  // Process each row
  seatMap.rows.forEach((seats, rowLabel) => {
    // If allowedRows is specified, only process matching rows (e.g. B, C, D, E, F)
    if (config.allowedRows && config.allowedRows.length > 0) {
      if (!isRowAllowed(rowLabel, config.allowedRows)) {
        return;
      }
    }

    const rowBlocks = detectRowBlocks(seats, rowLabel, config);
    allBlocks.push(...rowBlocks);
  });

  // Sort by center score (best seats first)
  allBlocks.sort((a, b) => b.centerScore - a.centerScore);

  return allBlocks;
}

/**
 * Detect blocks within a single row
 */
function detectRowBlocks(
  seats: Seat[],
  rowLabel: string,
  config: BlockDetectionConfig,
): SeatBlock[] {
  if (seats.length === 0) return [];

  // Sort seats by number
  const sortedSeats = [...seats].sort((a, b) => a.number - b.number);
  const rowBounds = {
    min: sortedSeats[0].number,
    max: sortedSeats[sortedSeats.length - 1].number,
  };

  const blocks: SeatBlock[] = [];
  let currentBlock: Seat[] = [];

  for (let i = 0; i < sortedSeats.length; i++) {
    const seat = sortedSeats[i];

    // Skip non-available seats (except if we're at the start of a potential block)
    if (!isAvailable(seat, config)) {
      // If we have a current block, finalize it
      if (currentBlock.length > 0) {
        const block = createSeatBlock(rowLabel, currentBlock, undefined, rowBounds);
        block.meetsRequirement = block.capacity >= config.requiredSeats;
        blocks.push(block);
        currentBlock = [];
      }
      continue;
    }

    // Check if this seat is contiguous with the previous one
    if (currentBlock.length > 0) {
      const prevSeat = currentBlock[currentBlock.length - 1];

      if (!isContiguous(prevSeat, seat, config)) {
        // Gap detected - finalize current block and start new one
        const block = createSeatBlock(rowLabel, currentBlock, undefined, rowBounds);
        block.meetsRequirement = block.capacity >= config.requiredSeats;
        blocks.push(block);
        currentBlock = [];
      }
    }

    currentBlock.push(seat);
  }

  // Don't forget the last block
  if (currentBlock.length > 0) {
    const block = createSeatBlock(rowLabel, currentBlock, undefined, rowBounds);
    block.meetsRequirement = block.capacity >= config.requiredSeats;
    blocks.push(block);
  }

  return blocks;
}

/**
 * Check if a seat is considered available
 */
function isAvailable(seat: Seat, config: BlockDetectionConfig): boolean {
  if (seat.status !== "available" && seat.status !== "selected") {
    return false;
  }

  // Check category preferences if enabled
  if (config.respectCategories && config.preferredCategories && seat.category) {
    if (!config.preferredCategories.includes(seat.category)) {
      return false;
    }
  }

  return true;
}

/**
 * Check if two seats are contiguous (adjacent)
 */
function isContiguous(
  seat1: Seat,
  seat2: Seat,
  config: BlockDetectionConfig,
): boolean {
  if (seat1.aisle || seat2.aisle || seat1.section !== seat2.section) {
    return false;
  }

  if (config.respectCategories && seat1.category !== seat2.category) {
    return false;
  }

  // If seats have explicit adjacency data, honor it strictly
  if (
    seat1.adjacentSeatIds !== undefined ||
    seat2.adjacentSeatIds !== undefined
  ) {
    const leftOk =
      seat1.adjacentSeatIds === undefined ||
      seat1.adjacentSeatIds.includes(seat2.id);
    const rightOk =
      seat2.adjacentSeatIds === undefined ||
      seat2.adjacentSeatIds.includes(seat1.id);
    return leftOk && rightOk;
  }

  // Check numeric adjacency with optional gap tolerance
  const numericGap = seat2.number - seat1.number;

  if (numericGap === 1) {
    // Consecutive numbers - adjacent
    return true;
  }

  if (config.allowNumericGaps && numericGap <= 2) {
    // Allow small gaps (handles some aisle numbering schemes)
    return true;
  }

  // Check visual coordinates only when seats are on the same horizontal band
  // and have pixel-scale coordinates with a bounded gap (avoid merging column-index maps).
  if (
    seat1.x !== undefined &&
    seat1.y !== undefined &&
    seat2.x !== undefined &&
    seat2.y !== undefined &&
    Math.abs(seat2.number - seat1.number) <= 2 &&
    Math.abs(seat2.y - seat1.y) < 15 &&
    Math.abs(seat2.x - seat1.x) >= 15
  ) {
    const distance = Math.sqrt(
      Math.pow(seat2.x - seat1.x, 2) + Math.pow(seat2.y - seat1.y, 2),
    );
    return distance < 50;
  }

  return false;
}

/**
 * Get only the blocks that meet the seat requirement
 */
export function filterBlocksByRequirement(
  blocks: SeatBlock[],
  requiredSeats: number,
): SeatBlock[] {
  return blocks.filter((block) => block.capacity >= requiredSeats);
}

/**
 * Group blocks by quality tier
 */
export function tierBlocks(blocks: SeatBlock[]): {
  excellent: SeatBlock[];
  good: SeatBlock[];
  fair: SeatBlock[];
  poor: SeatBlock[];
} {
  return {
    excellent: blocks.filter((b) => b.centerScore >= 0.8),
    good: blocks.filter((b) => b.centerScore >= 0.6 && b.centerScore < 0.8),
    fair: blocks.filter((b) => b.centerScore >= 0.4 && b.centerScore < 0.6),
    poor: blocks.filter((b) => b.centerScore < 0.4),
  };
}

/**
 * Select optimal seats within a block
 * Prefers the center of the block
 */
export function selectOptimalSeats(block: SeatBlock, count: number): Seat[] {
  if (count <= 0) return [];
  // Extract contiguous runs of strictly "available" seats so an intermediate
  // "selected" seat never splits the chosen group into non-contiguous seats.
  const runs: Seat[][] = [];
  let current: Seat[] = [];
  for (const seat of block.seats) {
    if (seat.status === "available") {
      current.push(seat);
    } else if (current.length > 0) {
      runs.push(current);
      current = [];
    }
  }
  if (current.length > 0) runs.push(current);
  if (!runs.length) return [];

  const sufficient = runs.filter((run) => run.length >= count);
  const chosenRun =
    sufficient.length > 0
      ? sufficient.sort((a, b) => b.length - a.length)[0]
      : runs.sort((a, b) => b.length - a.length)[0];

  if (chosenRun.length <= count) {
    return [...chosenRun];
  }

  // Find the center of the chosen contiguous run
  const centerIndex = Math.floor(chosenRun.length / 2);

  // Select seats centered around the middle, with boundary clamping
  let startIndex = centerIndex - Math.floor(count / 2);
  if (startIndex < 0) startIndex = 0;
  if (startIndex + count > chosenRun.length) {
    startIndex = Math.max(0, chosenRun.length - count);
  }

  return chosenRun.slice(startIndex, startIndex + count);
}

/**
 * Fulfill the exact required seat count across available blocks.
 * If a single block has enough seats (capacity >= count), selects from it centered.
 * If no single block has enough seats, combines seats across the highest-quality
 * blocks (preferring allowed rows B, C, D, E, F) to strictly fulfill the requested count.
 */
export function fulfillRequiredSeats(
  blocks: SeatBlock[],
  count: number,
  allowedRows?: string[],
): Seat[] {
  if (!blocks || blocks.length === 0 || count <= 0) return [];

  // Filter for allowed rows if provided
  let candidateBlocks = blocks;
  if (allowedRows && allowedRows.length > 0) {
    const rowFiltered = blocks.filter((b) => isRowAllowed(b.row, allowedRows));
    if (rowFiltered.length > 0) {
      candidateBlocks = rowFiltered;
    }
  }

  // 1. Look for a single block that satisfies the entire count
  const sufficientBlocks = candidateBlocks.filter((b) => b.capacity >= count);
  if (sufficientBlocks.length > 0) {
    // Pick the block with highest centerScore
    const best = [...sufficientBlocks].sort(
      (a, b) => b.centerScore - a.centerScore,
    )[0];
    return selectOptimalSeats(best, count);
  }

  // 2. If no single block is >= count, combine seats across blocks
  // Sort blocks by capacity and centerScore descending
  const sortedBlocks = [...candidateBlocks].sort((a, b) => {
    if (b.capacity !== a.capacity) {
      return b.capacity - a.capacity;
    }
    return b.centerScore - a.centerScore;
  });

  const selectedSeats: Seat[] = [];
  const selectedSeatIds = new Set<string>();

  for (const block of sortedBlocks) {
    if (selectedSeats.length >= count) break;
    const remainingNeeded = count - selectedSeats.length;

    // Pick seats from this block (prefer center if taking partial block)
    const blockSeats = selectOptimalSeats(block, remainingNeeded);
    for (const seat of blockSeats) {
      if (!selectedSeatIds.has(seat.id)) {
        selectedSeatIds.add(seat.id);
        selectedSeats.push(seat);
        if (selectedSeats.length >= count) break;
      }
    }
  }

  // 3. Fallback: If candidateBlocks (e.g. allowedRows) did not have enough seats to reach count,
  // expand to the remaining blocks outside allowedRows to strictly fulfill the requested seats!
  if (selectedSeats.length < count && candidateBlocks !== blocks) {
    const otherBlocks = blocks
      .filter((b) => !candidateBlocks.includes(b))
      .sort((a, b) => {
        if (b.capacity !== a.capacity) {
          return b.capacity - a.capacity;
        }
        return b.centerScore - a.centerScore;
      });

    for (const block of otherBlocks) {
      if (selectedSeats.length >= count) break;
      const remainingNeeded = count - selectedSeats.length;

      const blockSeats = selectOptimalSeats(block, remainingNeeded);
      for (const seat of blockSeats) {
        if (!selectedSeatIds.has(seat.id)) {
          selectedSeatIds.add(seat.id);
          selectedSeats.push(seat);
          if (selectedSeats.length >= count) break;
        }
      }
    }
  }

  return selectedSeats;
}

/**
 * Create a composite seat block containing fulfilled seats across multiple rows or blocks
 */
export function createCompositeSeatBlock(
  seats: Seat[],
  requiredCount: number,
): SeatBlock {
  const sortedSeats = [...seats].sort((a, b) => {
    if (a.row !== b.row) return a.row.localeCompare(b.row);
    return a.number - b.number;
  });

  const uniqueRows = Array.from(new Set(sortedSeats.map((s) => s.row)));
  const rowLabel =
    uniqueRows.length === 1 ? uniqueRows[0] : uniqueRows.join(", ");

  const capacity = sortedSeats.length;
  const availableCount = sortedSeats.filter(
    (s) => s.status === "available",
  ).length;

  return {
    id: `composite-${uniqueRows.join("-")}-${capacity}`,
    row: rowLabel,
    seats: sortedSeats,
    startSeat: sortedSeats[0]?.label || "",
    endSeat: sortedSeats[sortedSeats.length - 1]?.label || "",
    capacity,
    availableCount,
    centerScore: 0.5,
    meetsRequirement: capacity >= requiredCount,
  };
}

/**
 * Normalize a seat label like "e-05", "E 5", "E_5", or "E5" to canonical uppercase "E5".
 * Returns null if the input is not a valid seat label.
 */
export function normalizeSeatLabel(raw: string): string | null {
  if (typeof raw !== "string") return null;
  const match = raw
    .trim()
    .toUpperCase()
    .match(/^([A-Z]{1,3})\s*[-_]?\s*0*([1-9]\d{0,2})$/);
  if (!match) return null;
  return `${match[1]}${match[2]}`;
}

/**
 * Select exact requested seats from a seat map if they are currently available.
 * - If targetSeats.length <= requiredSeats: all target seats must be available and match requiredSeats.
 * - If targetSeats.length > requiredSeats: prefers a contiguous run of requiredSeats among available
 *   target seats, falling back to user-specified priority order.
 */
export function selectExactSeats(
  seatMap: SeatMap,
  targetSeats: string[],
  requiredSeats: number,
): Seat[] {
  if (!targetSeats?.length || requiredSeats <= 0) return [];
  const normalizedTargets: string[] = [];
  const seenTargets = new Set<string>();
  for (const raw of targetSeats) {
    const label = normalizeSeatLabel(raw);
    if (label && !seenTargets.has(label)) {
      seenTargets.add(label);
      normalizedTargets.push(label);
    }
  }
  if (normalizedTargets.length < requiredSeats) return [];

  const availableByLabel = new Map<string, Seat>();
  seatMap.rows.forEach((seats) => {
    for (const seat of seats) {
      if (seat.status !== "available" && seat.status !== "selected") continue;
      const label = normalizeSeatLabel(seat.label);
      if (label && seenTargets.has(label) && !availableByLabel.has(label)) {
        availableByLabel.set(label, seat);
      }
    }
  });

  const matched = normalizedTargets
    .map((label) => availableByLabel.get(label))
    .filter((seat): seat is Seat => !!seat);

  if (normalizedTargets.length === requiredSeats) {
    return matched.length === requiredSeats ? matched : [];
  }
  if (matched.length < requiredSeats) return [];

  // Prefer a contiguous run of requiredSeats within the same row
  const byRow = new Map<string, Seat[]>();
  for (const seat of matched) {
    const rowKey = normalizeRowLabel(seat.row);
    const list = byRow.get(rowKey) || [];
    list.push(seat);
    byRow.set(rowKey, list);
  }
  for (const rowSeats of byRow.values()) {
    const sorted = [...rowSeats].sort((a, b) => a.number - b.number);
    let run: Seat[] = [];
    for (const seat of sorted) {
      const prev = run.at(-1);
      const contiguous =
        !prev ||
        (!prev.aisle &&
          !seat.aisle &&
          prev.section === seat.section &&
          seat.number === prev.number + 1 &&
          (prev.adjacentSeatIds === undefined ||
            prev.adjacentSeatIds.includes(seat.id)));
      if (!contiguous) run = [];
      run.push(seat);
      if (run.length === requiredSeats) return run;
    }
  }

  return matched.slice(0, requiredSeats);
}

/**
 * Create a high-priority seat block representing exact user-selected seats.
 */
export function createExactSeatBlock(
  seats: Seat[],
  requiredCount: number,
): SeatBlock {
  const sortedSeats = [...seats].sort((a, b) => {
    if (a.row !== b.row) return a.row.localeCompare(b.row);
    return a.number - b.number;
  });
  const uniqueRows = Array.from(
    new Set(sortedSeats.map((s) => normalizeRowLabel(s.row) || s.row)),
  );
  const rowLabel =
    uniqueRows.length === 1 ? uniqueRows[0] : uniqueRows.join(", ");
  const labels = sortedSeats.map(
    (s) => normalizeSeatLabel(s.label) || s.label.toUpperCase(),
  );
  const availableCount = sortedSeats.filter(
    (s) => s.status === "available" || s.status === "selected",
  ).length;

  return {
    id: `exact-${labels.join("-")}`,
    row: rowLabel,
    section: sortedSeats[0]?.section,
    seats: sortedSeats,
    startSeat: sortedSeats[0]?.label || "",
    endSeat: sortedSeats[sortedSeats.length - 1]?.label || "",
    capacity: sortedSeats.length,
    availableCount,
    centerScore: 1,
    meetsRequirement: availableCount >= requiredCount,
  };
}
