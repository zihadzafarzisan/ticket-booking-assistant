import type { Movie, ScreenType, Showtime } from "../../packages/core/src";

export type TicketStatus =
  | "open"
  | "sold_out"
  | "not_open"
  | "closed"
  | "counter_only"
  | "started"
  | "unknown";
export interface LiveMovie extends Movie {
  isNowShowing: boolean;
  isUpcoming: boolean;
  formats: string[];
}
export interface LiveBranch {
  id: string;
  locationId: string;
  name: string;
  city: string;
  address: string;
  active: boolean;
}
export interface LiveShow extends Showtime {
  sourceStatus: string;
  salesChannel: string;
  startsAt?: string;
  onlineSalesOpenAt?: string;
  onlineSalesCloseAt?: string;
  availableKnown: boolean;
  priceKnown: boolean;
  hallNameResolved: boolean;
  branchActive: boolean;
  ticketStatus: TicketStatus;
}
export interface LiveSeatMapCell {
  type: "seat" | "gap";
  column: number;
  label?: string;
  normalizedLabel?: string;
  row?: string;
  number?: number;
  category?: string;
  price?: number;
  wheelchair?: boolean;
}
export interface LiveSeatMapRow {
  label: string;
  rowIndex: number;
  sectionName: string;
  category?: string;
  price?: number;
  seatCount: number;
  cells: LiveSeatMapCell[];
}
export interface LiveSeatMapSection {
  name: string;
  category?: string;
  price?: number;
  rows: LiveSeatMapRow[];
}
export interface LiveSeatMapLayout {
  seatMapId: string;
  hallId?: string;
  hallName: string;
  hallNumber?: number;
  branchName?: string;
  venueId?: string;
  locationId?: string;
  totalSeats: number;
  rowCount: number;
  columnCount: number;
  rows: string[];
  categories: string[];
  orientation: {
    reverseRowOrder: boolean;
    reverseColumnOrder: boolean;
  };
  sections: LiveSeatMapSection[];
  fetchedAt: string;
}
export interface LiveHall {
  key: string;
  id: string;
  name: string;
  hallNumber?: number;
  nameResolved: boolean;
  branchId: string;
  locationId: string;
  branchName: string;
  seatMapId?: string;
  totalSeats: number;
  rowCount: number;
  rows: string[];
  categories: string[];
  screenTypes: ScreenType[];
  scheduledShows: number;
  openShows: number;
  reportedAvailableSeats: number;
}
export interface InventoryChange {
  id: string;
  showId: string;
  movieTitle: string;
  branchName: string;
  hallName: string;
  date: string;
  time: string;
  type: "sales_opened" | "tickets_reopened";
  detectedAt: string;
}
export interface LiveInventory {
  status: "loading" | "live" | "stale" | "error";
  refreshing: boolean;
  fetchedAt?: string;
  lastAttemptAt?: string;
  nextRefreshAt?: string;
  refreshIntervalSeconds: number;
  sourceUrl: string;
  error?: string;
  warnings: string[];
  movies: LiveMovie[];
  branches: LiveBranch[];
  shows: LiveShow[];
  halls: LiveHall[];
  changes: InventoryChange[];
  counts: {
    nowShowingMovies: number;
    openShows: number;
    hallsWithOpenTickets: number;
    reportedAvailableSeats: number;
  };
}
