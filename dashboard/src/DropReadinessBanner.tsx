import type { BrowserStatus, CredentialStatus } from "../../bot/src/contracts";
import { Icon } from "./icons";
import type { ExtendedBotTask } from "./types";

const ARMED_STATUSES = new Set(["monitoring", "queued", "scheduled"]);

export interface ReadinessWarning {
  id: "browser-disconnected" | "high-seat-count" | "credentials-missing";
  title: string;
  detail: string;
  actionLabel?: string;
  onAction?: () => void;
}

export default function DropReadinessBanner({
  tasks,
  browser,
  credentials,
  onOpenSettings,
}: {
  tasks: ExtendedBotTask[];
  browser: BrowserStatus;
  credentials?: CredentialStatus;
  onOpenSettings: () => void;
}) {
  const armedLive = tasks.filter(
    (task) =>
      task.input.source === "live" && ARMED_STATUSES.has(task.status),
  );
  if (armedLive.length === 0) return null;

  const warnings: ReadinessWarning[] = [];

  if (!browser.connected) {
    warnings.push({
      id: "browser-disconnected",
      title: "Cinema browser is not connected yet",
      detail:
        "Connect Chrome or Edge and sign in before tickets drop so seat locking starts immediately.",
      actionLabel: "Open Cinema Settings",
      onAction: onOpenSettings,
    });
  }

  const seatsByDate = new Map<
    string,
    { totalSeats: number; missionCount: number }
  >();
  for (const task of armedLive) {
    const entry = seatsByDate.get(task.input.targetDate) ?? {
      totalSeats: 0,
      missionCount: 0,
    };
    entry.totalSeats += task.input.requiredSeats;
    entry.missionCount += 1;
    seatsByDate.set(task.input.targetDate, entry);
  }

  const overloadedDates = [...seatsByDate.entries()]
    .filter(([, info]) => info.totalSeats > 10)
    .sort(([a], [b]) => a.localeCompare(b));

  if (overloadedDates.length > 0) {
    const summary = overloadedDates
      .map(([date, info]) =>
        info.missionCount > 1
          ? `${date} (${info.totalSeats} seats across ${info.missionCount} missions)`
          : `${date} (${info.totalSeats} seats)`,
      )
      .join(", ");
    warnings.push({
      id: "high-seat-count",
      title: "High seat demand on the same show date (>10 seats)",
      detail: `Armed live missions request ${summary}. Star Cineplex limits online bookings to 10 seats per order/account, and simultaneous drops queue sequentially in the browser.`,
    });
  }

  if (
    credentials !== undefined &&
    !credentials.configured &&
    armedLive.some((task) => task.input.autoReserve)
  ) {
    warnings.push({
      id: "credentials-missing",
      title: "No saved Cineplex login configured",
      detail:
        "Keep yourself signed into Star Cineplex in Chrome manually before the drop so checkout is not delayed by a login prompt.",
    });
  }

  if (warnings.length === 0) return null;

  return (
    <section
      className="readiness-banner"
      data-testid="drop-readiness-banner"
      role="note"
      aria-label="Pre-flight drop readiness warnings"
    >
      <div className="readiness-banner-head">
        <Icon name="bell" size={16} />
        <strong>Pre-flight drop readiness</strong>
        <span>
          {warnings.length} check{warnings.length === 1 ? "" : "s"} before
          tickets drop
        </span>
      </div>
      <ul className="readiness-warning-list">
        {warnings.map((warning) => (
          <li
            key={warning.id}
            className="readiness-warning-item"
            data-testid={`readiness-warning-${warning.id}`}
          >
            <div className="readiness-warning-copy">
              <strong>{warning.title}</strong>
              <p>{warning.detail}</p>
            </div>
            {warning.actionLabel && warning.onAction && (
              <button
                type="button"
                className="button secondary compact"
                data-testid="readiness-open-settings-btn"
                onClick={warning.onAction}
              >
                <Icon name="settings" size={13} />
                {warning.actionLabel}
              </button>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}
