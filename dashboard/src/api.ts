import type {
  LiveBranch,
  LiveHall,
  LiveInventory,
  LiveSeatMapLayout,
} from "../../bot/src/live-types";
import type { DemoSandboxState, ExtendedSnapshot } from "./types";

export interface LiveHallsResponse {
  status: LiveInventory["status"];
  fetchedAt?: string;
  branches: LiveBranch[];
  halls: LiveHall[];
}

export async function fetchLiveHalls(filter?: {
  locationId?: string;
  venueId?: string;
}): Promise<LiveHallsResponse> {
  const params = new URLSearchParams();
  if (filter?.locationId) params.set("locationId", filter.locationId);
  if (filter?.venueId) params.set("venueId", filter.venueId);
  const query = params.toString();
  return api<LiveHallsResponse>(`/live/halls${query ? `?${query}` : ""}`);
}

export async function fetchLiveSeatMap(ref: {
  seatMapId?: string;
  hallId?: string;
  showId?: string;
}): Promise<LiveSeatMapLayout> {
  if (ref.seatMapId) {
    return api<LiveSeatMapLayout>(
      `/live/seat-map/${encodeURIComponent(ref.seatMapId)}`,
    );
  }
  const params = new URLSearchParams();
  if (ref.hallId) params.set("hallId", ref.hallId);
  else if (ref.showId) params.set("showId", ref.showId);
  return api<LiveSeatMapLayout>(`/live/seat-map?${params.toString()}`);
}

export async function api<T = unknown>(
  path: string,
  body?: unknown,
): Promise<T> {
  const response = await fetch(
    `/api${path}`,
    body === undefined
      ? undefined
      : {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Ticket-Bot": "dashboard",
          },
          body: JSON.stringify(body),
        },
  );
  const contentType = response.headers.get("content-type") || "";
  const isJson = contentType.includes("application/json");
  let parsed: unknown;
  if (isJson) {
    try {
      parsed = await response.json();
    } catch {
      parsed = undefined;
    }
  } else {
    const text = await response.text().catch(() => "");
    if (!response.ok) {
      throw new Error(
        text.trim().slice(0, 240) ||
          `Request failed (${response.status} ${response.statusText || "Error"}).`,
      );
    }
    return text as unknown as T;
  }
  if (!response.ok) {
    const message =
      parsed &&
      typeof parsed === "object" &&
      "error" in parsed &&
      typeof (parsed as { error?: unknown }).error === "string"
        ? (parsed as { error: string }).error
        : `Request failed (${response.status} ${response.statusText || "Error"}).`;
    throw new Error(message || "The bot could not complete this action.");
  }
  return parsed as T;
}

export function subscribe(
  onSnapshot: (snapshot: ExtendedSnapshot) => void,
  onConnection: (connected: boolean) => void,
  onInventory?: (inventory: LiveInventory) => void,
  onSandbox?: (sandbox: DemoSandboxState) => void,
) {
  const stream = new EventSource("/api/events");
  stream.addEventListener("snapshot", (event) => {
    let parsed: ExtendedSnapshot;
    try {
      parsed = JSON.parse((event as MessageEvent).data) as ExtendedSnapshot;
    } catch {
      return;
    }
    onSnapshot(parsed);
    onConnection(true);
  });
  stream.onerror = () => onConnection(false);
  stream.addEventListener("inventory", (event) => {
    let parsed: LiveInventory;
    try {
      parsed = JSON.parse((event as MessageEvent).data) as LiveInventory;
    } catch {
      return;
    }
    onInventory?.(parsed);
  });
  stream.addEventListener("demo-sandbox", (event) => {
    let parsed: DemoSandboxState;
    try {
      parsed = JSON.parse((event as MessageEvent).data) as DemoSandboxState;
    } catch {
      return;
    }
    onSandbox?.(parsed);
  });
  return () => stream.close();
}
