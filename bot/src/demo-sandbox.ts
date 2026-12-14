import {
  normalizeSeatLabel,
  type Movie,
  type Seat,
  type SeatMap,
  type Showtime,
} from "../../packages/core/src";
import type { DemoSandboxSeat, DemoSandboxState } from "./contracts";

export const DEMO_SANDBOX_SHOW_ID = "demo-drop-show-1";
export const DEMO_SANDBOX_MOVIE_ID = "demo-drop-movie-1";
export const DEMO_SANDBOX_DEFAULT_MOVIE = "Demo Blockbuster (Test Drop)";
export const DEMO_SANDBOX_ROWS = ["A", "B", "C", "D", "E", "F", "G", "H"];
export const DEMO_SANDBOX_SEATS_PER_ROW = 12;
export const DEMO_SANDBOX_DEFAULT_OCCUPIED = [
  "A1",
  "A2",
  "C5",
  "C6",
  "D10",
  "F4",
  "G7",
];

export interface DemoSandboxResetOptions {
  movieTitle?: string;
  occupiedSeats?: string[];
  date?: string;
  time?: string;
}

function todayDhaka(): string {
  return new Date(Date.now() + 6 * 3600_000).toISOString().slice(0, 10);
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function safeJsonForScript(value: unknown): string {
  return JSON.stringify(value).replace(/</g, "\\u003c");
}

function normalizeBaseUrl(raw?: string): string {
  const value = (raw || "http://127.0.0.1:4317").trim().replace(/\/+$/, "");
  return value || "http://127.0.0.1:4317";
}

export class DemoSandboxService {
  readonly showId = DEMO_SANDBOX_SHOW_ID;
  readonly movieId = DEMO_SANDBOX_MOVIE_ID;
  readonly rows = [...DEMO_SANDBOX_ROWS];
  readonly seatsPerRow = DEMO_SANDBOX_SEATS_PER_ROW;
  readonly branchName = "Star Cineplex — Bashundhara City (Demo)";
  readonly hallName = "Hall 1 · Premium (Demo)";
  readonly price = 550;

  private validSeatLabels: Set<string>;
  private baseUrl = "http://127.0.0.1:4317";
  private movieTitle = DEMO_SANDBOX_DEFAULT_MOVIE;
  private date = todayDhaka();
  private time = "19:30";
  private released = false;
  private releasedAt?: string;
  private occupiedSeats: string[] = [...DEMO_SANDBOX_DEFAULT_OCCUPIED];
  private selectedSeats: string[] = [];
  private bookedSeats: string[] = [];
  private checkoutReached = false;
  private checkoutAt?: string;
  private activeTaskId?: string;
  private listeners = new Set<() => void>();

  constructor(baseUrl?: string) {
    if (baseUrl) this.baseUrl = normalizeBaseUrl(baseUrl);
    this.validSeatLabels = new Set<string>();
    for (const row of this.rows) {
      for (let num = 1; num <= this.seatsPerRow; num++) {
        this.validSeatLabels.add(`${row}${num}`);
      }
    }
  }

  subscribe(listener: () => void): () => void {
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
        /* ignore subscriber errors */
      }
    }
  }

  setBaseUrl(url: string) {
    const normalized = normalizeBaseUrl(url);
    if (this.baseUrl !== normalized) {
      this.baseUrl = normalized;
      this.emit();
    }
  }

  getBaseUrl(): string {
    return this.baseUrl;
  }

  private normalizeSeats(raw: string[]): string[] {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const item of raw) {
      if (typeof item !== "string") continue;
      const label = normalizeSeatLabel(item);
      if (label && this.validSeatLabels.has(label) && !seen.has(label)) {
        seen.add(label);
        out.push(label);
      }
    }
    return out;
  }

  private pageUrlFor(baseUrl?: string): string {
    return `${normalizeBaseUrl(baseUrl || this.baseUrl)}/demo-cinema/shows/${encodeURIComponent(this.showId)}/seats`;
  }

  private checkoutUrlFor(baseUrl?: string): string {
    return `${normalizeBaseUrl(baseUrl || this.baseUrl)}/demo-cinema/checkout`;
  }

  private ensureCurrentDate() {
    const today = todayDhaka();
    if (this.date < today) {
      this.date = today;
    }
  }

  snapshot(baseUrl?: string): DemoSandboxState {
    this.ensureCurrentDate();
    const occupiedSet = new Set(this.occupiedSeats);
    const selectedSet = new Set(this.selectedSeats);
    const bookedSet = new Set(this.bookedSeats);
    const seats: DemoSandboxSeat[] = [];

    for (const row of this.rows) {
      for (let number = 1; number <= this.seatsPerRow; number++) {
        const label = `${row}${number}`;
        let status: DemoSandboxSeat["status"];
        if (!this.released) {
          status = "locked";
        } else if (bookedSet.has(label)) {
          status = "booked";
        } else if (selectedSet.has(label)) {
          status = "selected";
        } else if (occupiedSet.has(label)) {
          status = "occupied";
        } else {
          status = "available";
        }
        seats.push({ label, row, number, status });
      }
    }

    return {
      showId: this.showId,
      movieId: this.movieId,
      movieTitle: this.movieTitle,
      date: this.date,
      time: this.time,
      branchName: this.branchName,
      hallName: this.hallName,
      price: this.price,
      released: this.released,
      ...(this.releasedAt ? { releasedAt: this.releasedAt } : {}),
      occupiedSeats: [...this.occupiedSeats],
      selectedSeats: [...this.selectedSeats],
      bookedSeats: [...this.bookedSeats],
      checkoutReached: this.checkoutReached,
      ...(this.checkoutAt ? { checkoutAt: this.checkoutAt } : {}),
      pageUrl: this.pageUrlFor(baseUrl),
      checkoutUrl: this.checkoutUrlFor(baseUrl),
      ...(this.activeTaskId ? { activeTaskId: this.activeTaskId } : {}),
      rows: [...this.rows],
      seatsPerRow: this.seatsPerRow,
      seats,
    };
  }

  reset(opts: DemoSandboxResetOptions = {}): DemoSandboxState {
    if (typeof opts.movieTitle === "string" && opts.movieTitle.trim()) {
      this.movieTitle = opts.movieTitle.trim().slice(0, 120);
    } else if (opts.movieTitle === undefined) {
      this.movieTitle = DEMO_SANDBOX_DEFAULT_MOVIE;
    }
    if (Array.isArray(opts.occupiedSeats)) {
      this.occupiedSeats = this.normalizeSeats(opts.occupiedSeats);
    } else {
      this.occupiedSeats = [...DEMO_SANDBOX_DEFAULT_OCCUPIED];
    }
    if (typeof opts.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(opts.date)) {
      this.date = opts.date;
    } else {
      this.date = todayDhaka();
    }
    if (
      typeof opts.time === "string" &&
      /^([01]\d|2[0-3]):[0-5]\d$/.test(opts.time)
    ) {
      this.time = opts.time;
    } else {
      this.time = "19:30";
    }
    this.released = false;
    this.releasedAt = undefined;
    this.selectedSeats = [];
    this.bookedSeats = [];
    this.checkoutReached = false;
    this.checkoutAt = undefined;
    this.activeTaskId = undefined;
    this.emit();
    return this.snapshot();
  }

  setMovieTitle(title: string): DemoSandboxState {
    const trimmed = title.trim().slice(0, 120);
    if (trimmed && trimmed !== this.movieTitle) {
      this.movieTitle = trimmed;
      this.emit();
    }
    return this.snapshot();
  }

  setOccupiedSeats(seats: string[]): DemoSandboxState {
    this.occupiedSeats = this.normalizeSeats(seats);
    const occupiedSet = new Set(this.occupiedSeats);
    this.selectedSeats = this.selectedSeats.filter((s) => !occupiedSet.has(s));
    this.bookedSeats = this.bookedSeats.filter((s) => !occupiedSet.has(s));
    this.emit();
    return this.snapshot();
  }

  release(): DemoSandboxState {
    if (!this.released) {
      this.released = true;
      this.releasedAt = new Date().toISOString();
      this.emit();
    }
    return this.snapshot();
  }

  setActiveTaskId(id: string | undefined): DemoSandboxState {
    if (this.activeTaskId !== id) {
      this.activeTaskId = id;
      this.emit();
    }
    return this.snapshot();
  }

  recordSeatSelection(seats: string[]): DemoSandboxState {
    if (!this.released || this.checkoutReached) {
      return this.snapshot();
    }
    const unavailable = new Set([...this.occupiedSeats, ...this.bookedSeats]);
    const next = this.normalizeSeats(seats).filter(
      (label) => !unavailable.has(label),
    );
    const same =
      next.length === this.selectedSeats.length &&
      next.every((label, i) => label === this.selectedSeats[i]);
    if (!same) {
      this.selectedSeats = next;
      this.emit();
    }
    return this.snapshot();
  }

  recordCheckout(seats: string[]): DemoSandboxState {
    if (!this.released) {
      return this.snapshot();
    }
    const occupiedSet = new Set(this.occupiedSeats);
    const parsed = this.normalizeSeats(seats).filter(
      (label) => !occupiedSet.has(label),
    );
    const finalSeats = parsed.length > 0 ? parsed : [...this.selectedSeats];
    if (!finalSeats.length) {
      return this.snapshot();
    }
    const mergedBooked = [
      ...new Set([...this.bookedSeats, ...finalSeats]),
    ];
    this.bookedSeats = mergedBooked;
    this.selectedSeats = finalSeats;
    this.checkoutReached = true;
    this.checkoutAt = this.checkoutAt || new Date().toISOString();
    this.emit();
    return this.snapshot();
  }

  getMovie(): Movie {
    return {
      id: this.movieId,
      title: this.movieTitle,
      duration: 145,
      genres: ["Action", "Demo"],
      language: "English",
    };
  }

  getShowtime(baseUrl?: string): Showtime | undefined {
    this.ensureCurrentDate();
    if (!this.released) return undefined;
    const totalSeats = this.rows.length * this.seatsPerRow;
    const unavailableCount = new Set([
      ...this.occupiedSeats,
      ...this.bookedSeats,
    ]).size;
    return {
      id: this.showId,
      movie: this.getMovie(),
      cinema: {
        id: "demo-sandbox",
        name: this.branchName,
        location: "Local Demo Sandbox",
      },
      hall: {
        id: "demo-hall-1",
        name: this.hallName,
        screenType: "standard",
        capacity: totalSeats,
      },
      date: this.date,
      time: this.time,
      screenType: "standard",
      price: this.price,
      currency: "BDT",
      availableSeats: Math.max(0, totalSeats - unavailableCount),
      totalSeats,
      bookingUrl: this.pageUrlFor(baseUrl),
    };
  }

  getSeatMap(): SeatMap {
    const occupiedSet = new Set([...this.occupiedSeats, ...this.bookedSeats]);
    const rows = new Map<string, Seat[]>();
    let availableSeats = 0;

    for (const row of this.rows) {
      const rowSeats: Seat[] = [];
      for (let number = 1; number <= this.seatsPerRow; number++) {
        const label = `${row}${number}`;
        const isAvailable = this.released && !occupiedSet.has(label);
        if (isAvailable) availableSeats++;
        rowSeats.push({
          id: label,
          row,
          number,
          label,
          section: "Main",
          category: "premium",
          price: this.price,
          status: isAvailable ? "available" : "occupied",
        });
      }
      rows.set(row, rowSeats);
    }

    return {
      cinemaId: "demo-sandbox",
      movieId: this.movieId,
      showtimeId: this.showId,
      rows,
      blocks: [],
      hallName: this.hallName,
      screenType: "standard",
      totalSeats: this.rows.length * this.seatsPerRow,
      availableSeats,
      fetchedAt: new Date(),
    };
  }

  resolveMonitorTarget(baseUrl?: string): { url: string; show?: Showtime } {
    return {
      url: this.pageUrlFor(baseUrl),
      show: this.getShowtime(baseUrl),
    };
  }
}

export function renderDemoSeatMapHtml(state: DemoSandboxState): string {
  const title = escapeHtml(state.movieTitle);
  const branch = escapeHtml(state.branchName);
  const hall = escapeHtml(state.hallName);
  const date = escapeHtml(state.date);
  const time = escapeHtml(state.time);

  if (!state.released) {
    return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${title} — Star Cineplex Demo</title>
  <style>
    :root { color-scheme: dark; }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100vh;
      font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      background: radial-gradient(circle at top, #1b2234 0%, #0b0e14 65%);
      color: #f3f5f9;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 24px;
    }
    .card {
      width: 100%;
      max-width: 640px;
      background: rgba(19, 24, 36, 0.94);
      border: 1px solid rgba(255, 255, 255, 0.1);
      border-radius: 18px;
      padding: 32px;
      box-shadow: 0 24px 60px rgba(0, 0, 0, 0.45);
      text-align: center;
    }
    .badge {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      padding: 6px 14px;
      border-radius: 999px;
      font-size: 12px;
      font-weight: 700;
      letter-spacing: 0.08em;
      text-transform: uppercase;
      background: rgba(245, 158, 11, 0.16);
      color: #fbbf24;
      border: 1px solid rgba(245, 158, 11, 0.35);
      margin-bottom: 18px;
    }
    h1 { margin: 0 0 10px; font-size: 28px; }
    .meta { color: #9aa7bd; font-size: 14px; margin: 0 0 24px; }
    .notice {
      background: rgba(255, 255, 255, 0.04);
      border: 1px dashed rgba(255, 255, 255, 0.14);
      border-radius: 12px;
      padding: 20px;
      color: #d6deeb;
      line-height: 1.5;
    }
  </style>
</head>
<body>
  <main class="card">
    <div class="badge" data-testid="demo-release-badge">Locked · Not Released Yet</div>
    <h1>${title}</h1>
    <p class="meta">${branch} · ${hall} · ${date} at ${time}</p>
    <div class="notice" data-testid="show-not-open">
      <strong>Tickets Not Released Yet</strong><br />
      Click <em>Release Movie Tickets</em> in the Cinebot Demo Test Window to open the seat map.
    </div>
  </main>
  <script>
    try {
      const es = new EventSource("/api/events");
      es.addEventListener("demo-sandbox", (ev) => {
        try {
          const next = JSON.parse(ev.data);
          if (next && next.released) {
            es.close();
            location.reload();
          }
        } catch {}
      });
    } catch {}
  </script>
</body>
</html>`;
  }

  const clientConfig = safeJsonForScript({
    showId: state.showId,
    rows: state.rows,
    seatsPerRow: state.seatsPerRow,
    price: state.price,
    occupied: state.occupiedSeats,
    booked: state.bookedSeats,
    selected: state.checkoutReached ? [] : state.selectedSeats,
    checkoutReached: state.checkoutReached,
  });

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${title} — Select Seats (Demo)</title>
  <style>
    :root { color-scheme: dark; }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100vh;
      font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      background: radial-gradient(circle at top, #172033 0%, #0b0e14 68%);
      color: #f3f5f9;
      padding: 24px;
    }
    .shell {
      max-width: 820px;
      margin: 0 auto;
      background: rgba(17, 22, 34, 0.94);
      border: 1px solid rgba(255, 255, 255, 0.1);
      border-radius: 18px;
      padding: 28px;
      box-shadow: 0 24px 60px rgba(0, 0, 0, 0.45);
    }
    .header {
      display: flex;
      flex-wrap: wrap;
      justify-content: space-between;
      align-items: center;
      gap: 12px;
      margin-bottom: 20px;
    }
    .pill {
      display: inline-flex;
      align-items: center;
      padding: 5px 12px;
      border-radius: 999px;
      font-size: 12px;
      font-weight: 700;
      letter-spacing: 0.06em;
      text-transform: uppercase;
      background: rgba(34, 197, 94, 0.16);
      color: #4ade80;
      border: 1px solid rgba(34, 197, 94, 0.35);
    }
    h1 { margin: 0 0 6px; font-size: 24px; }
    .meta { margin: 0; color: #9aa7bd; font-size: 13px; }
    .screen {
      margin: 18px auto 22px;
      max-width: 560px;
      text-align: center;
      padding: 8px 0;
      border-top: 4px solid #38bdf8;
      border-radius: 50% 50% 0 0 / 16px 16px 0 0;
      color: #7dd3fc;
      font-size: 11px;
      letter-spacing: 0.24em;
      text-transform: uppercase;
    }
    .legend {
      display: flex;
      flex-wrap: wrap;
      justify-content: center;
      gap: 16px;
      margin-bottom: 18px;
      font-size: 12px;
      color: #b7c3d6;
    }
    .legend span { display: inline-flex; align-items: center; gap: 6px; }
    .dot { width: 12px; height: 12px; border-radius: 3px; display: inline-block; }
    .dot-avail { background: #1e293b; border: 1px solid #38bdf8; }
    .dot-sel { background: #22c55e; }
    .dot-occ { background: #334155; }
    .dot-booked { background: #a855f7; }
    #seat-map {
      display: flex;
      flex-direction: column;
      align-items: center;
      gap: 8px;
      margin-bottom: 24px;
    }
    .seat-row {
      display: flex;
      align-items: center;
      gap: 6px;
    }
    .row-tag {
      width: 22px;
      text-align: center;
      font-size: 12px;
      font-weight: 700;
      color: #94a3b8;
    }
    .seat-btn {
      width: 40px;
      height: 34px;
      border-radius: 7px;
      border: 1px solid rgba(56, 189, 248, 0.45);
      background: #172338;
      color: #e2e8f0;
      font-size: 11px;
      font-weight: 600;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      transition: transform 0.08s ease, background 0.12s ease;
    }
    .seat-btn:hover:not(:disabled) {
      background: #1f3352;
      transform: translateY(-1px);
    }
    .seat-btn.selected {
      background: #16a34a;
      border-color: #4ade80;
      color: #ffffff;
    }
    .seat-btn.seat-occupied {
      background: #28303f;
      border-color: #3b4457;
      color: #64748b;
      cursor: not-allowed;
    }
    .seat-btn.seat-booked {
      background: #581c87;
      border-color: #a855f7;
      color: #f3e8ff;
      cursor: not-allowed;
    }
    .footer {
      display: flex;
      flex-wrap: wrap;
      justify-content: space-between;
      align-items: center;
      gap: 14px;
      border-top: 1px solid rgba(255, 255, 255, 0.08);
      padding-top: 18px;
    }
    .summary { font-size: 14px; color: #cbd5e1; }
    .summary strong { color: #ffffff; }
    #proceed {
      padding: 12px 22px;
      border-radius: 10px;
      border: none;
      background: #22c55e;
      color: #052e16;
      font-size: 14px;
      font-weight: 700;
      cursor: pointer;
    }
    #proceed:disabled {
      background: #334155;
      color: #94a3b8;
      cursor: not-allowed;
    }
  </style>
</head>
<body>
  <main class="shell">
    <div class="header">
      <div>
        <h1>${title}</h1>
        <p class="meta">${branch} · ${hall} · ${date} at ${time} · BDT ${state.price}/seat</p>
      </div>
      <span class="pill" data-testid="demo-release-badge">Tickets Open · Selling</span>
    </div>
    <div class="screen">Screen</div>
    <div class="legend">
      <span><i class="dot dot-avail"></i> Available</span>
      <span><i class="dot dot-sel"></i> Selected</span>
      <span><i class="dot dot-occ"></i> Occupied</span>
      <span><i class="dot dot-booked"></i> Booked</span>
    </div>
    <div id="seat-map" data-testid="demo-cinema-seat-map"></div>
    <div class="footer">
      <div class="summary" id="selection-summary">No seats selected yet.</div>
      <button id="proceed" type="button" disabled>Proceed to checkout</button>
    </div>
  </main>
  <script>
    const cfg = ${clientConfig};
    const occupied = new Set(cfg.occupied);
    const booked = new Set(cfg.booked);
    const selected = new Set(cfg.selected);

    function syncSelectionToServer() {
      fetch("/demo-cinema/api/select", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ seats: Array.from(selected) }),
        keepalive: true,
      }).catch(() => {});
    }

    function updateFooter() {
      const btn = document.getElementById("proceed");
      const summary = document.getElementById("selection-summary");
      const list = Array.from(selected);
      btn.disabled = list.length === 0;
      if (list.length > 0) {
        summary.innerHTML = "Selected: <strong>" + list.join(", ") + "</strong> · Total BDT " + (list.length * cfg.price);
      } else if (booked.size > 0) {
        summary.innerHTML = "Booked seats: <strong>" + Array.from(booked).join(", ") + "</strong>";
      } else {
        summary.textContent = "No seats selected yet.";
      }
    }

    function render() {
      const map = document.getElementById("seat-map");
      map.innerHTML = "";
      for (const row of cfg.rows) {
        const rowEl = document.createElement("div");
        rowEl.className = "seat-row";
        const tag = document.createElement("span");
        tag.className = "row-tag";
        tag.textContent = row;
        rowEl.appendChild(tag);

        for (let num = 1; num <= cfg.seatsPerRow; num++) {
          const label = row + num;
          const btn = document.createElement("button");
          btn.type = "button";
          btn.setAttribute("role", "gridcell");
          btn.setAttribute("data-seat-label", label);
          btn.setAttribute("data-seat", label);
          btn.setAttribute("data-row", row);
          btn.setAttribute("data-seat-number", String(num));
          btn.setAttribute("data-category", "premium");
          btn.textContent = label;

          const isBooked = booked.has(label);
          const isOccupied = occupied.has(label);
          const isSelected = selected.has(label);

          if (isBooked || isOccupied) {
            const stateName = isBooked ? "booked" : "occupied";
            btn.className = "seat-btn " + (isBooked ? "seat-booked" : "seat-occupied");
            btn.disabled = true;
            btn.setAttribute("aria-disabled", "true");
            btn.setAttribute("data-status", stateName);
            btn.setAttribute("data-seat-state", stateName);
            btn.setAttribute("aria-selected", "false");
            btn.setAttribute("aria-label", "Row " + row + " seat " + label + ", " + stateName);
          } else {
            btn.className = "seat-btn seat-available" + (isSelected ? " selected" : "");
            btn.setAttribute("data-status", "available");
            btn.setAttribute("data-seat-state", isSelected ? "selected" : "available");
            btn.setAttribute("aria-selected", isSelected ? "true" : "false");
            btn.setAttribute("aria-label", "Row " + row + " seat " + label + (isSelected ? ", selected" : ", available"));
            btn.addEventListener("click", () => {
              if (selected.has(label)) {
                selected.delete(label);
              } else {
                selected.add(label);
              }
              const nowSelected = selected.has(label);
              btn.classList.toggle("selected", nowSelected);
              btn.setAttribute("aria-selected", nowSelected ? "true" : "false");
              btn.setAttribute("data-seat-state", nowSelected ? "selected" : "available");
              btn.setAttribute("aria-label", "Row " + row + " seat " + label + (nowSelected ? ", selected" : ", available"));
              updateFooter();
              syncSelectionToServer();
            });
          }
          rowEl.appendChild(btn);
        }
        map.appendChild(rowEl);
      }
      updateFooter();
    }

    document.getElementById("proceed").addEventListener("click", () => {
      const list = Array.from(selected);
      if (!list.length) return;
      location.href = "/demo-cinema/checkout?seats=" + encodeURIComponent(list.join(","));
    });

    render();
  </script>
</body>
</html>`;
}

export function renderDemoCheckoutHtml(
  state: DemoSandboxState,
  explicitSeats?: string[],
): string {
  const seats =
    explicitSeats && explicitSeats.length > 0
      ? explicitSeats
      : state.bookedSeats.length > 0
        ? state.bookedSeats
        : state.selectedSeats;
  const title = escapeHtml(state.movieTitle);
  const branch = escapeHtml(state.branchName);
  const hall = escapeHtml(state.hallName);
  const date = escapeHtml(state.date);
  const time = escapeHtml(state.time);
  const seatsText = seats.length ? escapeHtml(seats.join(", ")) : "None";
  const total = seats.length * state.price;

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Demo Checkout — ${title}</title>
  <style>
    :root { color-scheme: dark; }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100vh;
      font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      background: radial-gradient(circle at top, #13281f 0%, #0b0e14 65%);
      color: #f3f5f9;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 24px;
    }
    .card {
      width: 100%;
      max-width: 580px;
      background: rgba(17, 24, 34, 0.96);
      border: 1px solid rgba(34, 197, 94, 0.35);
      border-radius: 18px;
      padding: 32px;
      box-shadow: 0 24px 60px rgba(0, 0, 0, 0.5);
    }
    .badge {
      display: inline-flex;
      align-items: center;
      padding: 6px 14px;
      border-radius: 999px;
      font-size: 12px;
      font-weight: 700;
      letter-spacing: 0.08em;
      text-transform: uppercase;
      background: rgba(34, 197, 94, 0.16);
      color: #4ade80;
      border: 1px solid rgba(34, 197, 94, 0.4);
      margin-bottom: 16px;
    }
    h1 { margin: 0 0 8px; font-size: 26px; }
    .meta { margin: 0 0 22px; color: #9aa7bd; font-size: 14px; }
    .rows {
      border-top: 1px solid rgba(255, 255, 255, 0.08);
      border-bottom: 1px solid rgba(255, 255, 255, 0.08);
      padding: 16px 0;
      margin-bottom: 20px;
      display: grid;
      gap: 10px;
    }
    .row {
      display: flex;
      justify-content: space-between;
      font-size: 14px;
    }
    .row span { color: #9aa7bd; }
    .row strong { color: #f8fafc; }
    .seats-pill {
      color: #4ade80;
      font-weight: 700;
    }
    .note {
      background: rgba(56, 189, 248, 0.1);
      border: 1px solid rgba(56, 189, 248, 0.28);
      border-radius: 10px;
      padding: 14px;
      font-size: 13px;
      color: #bae6fd;
      margin-bottom: 20px;
    }
    .pay-btn {
      width: 100%;
      padding: 13px 18px;
      border-radius: 10px;
      border: none;
      background: #22c55e;
      color: #052e16;
      font-size: 15px;
      font-weight: 700;
      cursor: pointer;
    }
  </style>
</head>
<body>
  <main class="card">
    <div class="badge" data-testid="demo-payment-status">Demo Payment Ready</div>
    <h1>Checkout &amp; Payment</h1>
    <p class="meta">${title} · ${branch} · ${hall}</p>
    <div class="rows">
      <div class="row"><span>Showtime</span><strong>${date} at ${time}</strong></div>
      <div class="row"><span>Locked Seats</span><strong class="seats-pill" data-testid="checkout-seats">${seatsText}</strong></div>
      <div class="row"><span>Tickets</span><strong>${seats.length} × BDT ${state.price}</strong></div>
      <div class="row"><span>Total Payable</span><strong>BDT ${total}</strong></div>
    </div>
    <div class="note">
      Seats are locked and ready for payment in this local Demo Sandbox. No real ticket or charge is created.
    </div>
    <button id="pay-now" type="button" class="pay-btn" onclick="window.demoPaymentSubmitted=true;this.textContent='Demo Payment Complete';this.disabled=true;">Pay now (Demo)</button>
  </main>
</body>
</html>`;
}
