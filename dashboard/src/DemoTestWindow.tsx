import { useEffect, useMemo, useRef, useState } from "react";
import { api } from "./api";
import ExactSeatPicker from "./ExactSeatPicker";
import { Icon } from "./icons";
import {
  parseTargetSeatsInput,
  type DemoSandboxSeat,
  type DemoSandboxState,
  type ExtendedBotTask,
} from "./types";

const DEFAULT_ROWS = ["A", "B", "C", "D", "E", "F", "G", "H"];
const RUNNING_STATUSES = new Set([
  "queued",
  "scheduled",
  "scanning",
  "monitoring",
  "selecting",
]);

const formatClockTime = (iso?: string) =>
  iso
    ? new Date(iso).toLocaleTimeString("en-GB", {
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
        timeZone: "Asia/Dhaka",
      })
    : "—";

type StageKey =
  | "idle"
  | "watching"
  | "released"
  | "selecting"
  | "checkout"
  | "attention"
  | "error"
  | "stopped";

function deriveStage(
  sandbox?: DemoSandboxState,
  activeTask?: ExtendedBotTask,
): {
  key: StageKey;
  stepIndex: number;
  headline: string;
  subline: string;
} {
  const interval = activeTask?.input.intervalSeconds ?? 2;
  const checks = activeTask?.checks ?? 0;

  if (
    sandbox?.checkoutReached ||
    activeTask?.status === "awaiting_payment" ||
    activeTask?.status === "completed"
  ) {
    const seats =
      sandbox?.bookedSeats?.length
        ? sandbox.bookedSeats
        : activeTask?.results.find((r) => r.handoff?.selectedSeats?.length)
            ?.handoff?.selectedSeats ||
          sandbox?.selectedSeats ||
          [];
    return {
      key: "checkout",
      stepIndex: 4,
      headline: "Seats Locked / Checkout Ready!",
      subline: seats.length
        ? `Captured ${seats.join(", ")} automatically and reached checkout.`
        : "Seats locked automatically and checkout page is ready.",
    };
  }

  if (activeTask?.status === "error") {
    return {
      key: "error",
      stepIndex: sandbox?.released ? 3 : 1,
      headline: "Bot Encountered an Error",
      subline: activeTask.error || "Check activity logs or reset the test window.",
    };
  }

  if (activeTask?.status === "awaiting_user") {
    const handoffMessage = activeTask.results.find((r) => r.handoff)?.handoff
      ?.message;
    return {
      key: "attention",
      stepIndex: 3,
      headline: "Needs Attention",
      subline:
        handoffMessage ||
        "Target seats could not be locked automatically — inspect demo cinema.",
    };
  }

  if (
    activeTask?.status === "selecting" ||
    (sandbox?.selectedSeats && sandbox.selectedSeats.length > 0)
  ) {
    const picking = sandbox?.selectedSeats?.length
      ? sandbox.selectedSeats.join(", ")
      : activeTask?.input.targetSeats?.join(", ") || "best available seats";
    return {
      key: "selecting",
      stepIndex: 3,
      headline: "Selecting Seats…",
      subline: `Drop detected! Opening demo cinema and clicking ${picking}.`,
    };
  }

  if (sandbox?.released) {
    return {
      key: "released",
      stepIndex: 2,
      headline: "Tickets Released!",
      subline: activeTask
        ? `Drop live since ${formatClockTime(sandbox.releasedAt)} · Bot detecting on next check (Check #${checks}).`
        : "Tickets are live on the demo cinema. Start the bot to capture them automatically.",
    };
  }

  if (activeTask && RUNNING_STATUSES.has(activeTask.status)) {
    return {
      key: "watching",
      stepIndex: 1,
      headline: `Watching every ${interval}s [Check #${checks}]`,
      subline:
        checks > 0
          ? `Tickets still locked · Waiting for you to click "Release Movie Tickets".`
          : "Arming drop sniper and running initial check…",
    };
  }

  if (activeTask?.status === "stopped") {
    return {
      key: "stopped",
      stepIndex: 0,
      headline: "Bot Stopped",
      subline: `Stopped after ${checks} check${checks === 1 ? "" : "s"}. Start again or reset the window.`,
    };
  }

  return {
    key: "idle",
    stepIndex: 0,
    headline: "Not Started",
    subline:
      'Configure your seats, click "Start Bot", then trigger "Release Movie Tickets" to watch the bot capture them live.',
  };
}

function NextCheckLabel({
  nextCheckAt,
  isBotActive,
  lastCheckAt,
}: {
  nextCheckAt?: string;
  isBotActive: boolean;
  lastCheckAt?: string;
}) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!nextCheckAt || !isBotActive) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [nextCheckAt, isBotActive]);

  if (nextCheckAt && isBotActive) {
    const secs = Math.max(0, Math.ceil((Date.parse(nextCheckAt) - now) / 1000));
    return <>Next check in {secs}s</>;
  }
  if (lastCheckAt) {
    return <>Last {formatClockTime(lastCheckAt)}</>;
  }
  return <>Waiting to start</>;
}

export default function DemoTestWindow({
  sandbox,
  activeTask,
  connected,
  onSandboxUpdate,
  onRefreshState,
  onStopTask,
  onOpenTask,
  onToast,
}: {
  sandbox?: DemoSandboxState;
  activeTask?: ExtendedBotTask;
  connected: boolean;
  onSandboxUpdate: (next: DemoSandboxState) => void;
  onRefreshState: () => Promise<void>;
  onStopTask: (taskId: string) => Promise<void>;
  onOpenTask: (task: ExtendedBotTask) => void;
  onToast: (toast: { message: string; error?: boolean }) => void;
}) {
  const [movieTitle, setMovieTitle] = useState(
    () => sandbox?.movieTitle || "Dune: Messiah",
  );
  const [intervalSeconds, setIntervalSeconds] = useState(2);
  const [requiredSeats, setRequiredSeats] = useState(2);
  const [seatCountText, setSeatCountText] = useState("2");
  const [allowedRows, setAllowedRows] = useState<string[]>([]);
  const [targetSeats, setTargetSeats] = useState<string[]>([]);
  const [exactSeatsOnly, setExactSeatsOnly] = useState(false);
  const [occupiedText, setOccupiedText] = useState(
    () => sandbox?.occupiedSeats?.join(", ") || "",
  );
  const [busyAction, setBusyAction] = useState<
    "" | "start" | "release" | "reset" | "stop"
  >("");
  const [formError, setFormError] = useState("");
  const syncedInitial = useRef(false);

  useEffect(() => {
    if (!sandbox || syncedInitial.current) return;
    syncedInitial.current = true;
    setMovieTitle(sandbox.movieTitle);
    setOccupiedText(sandbox.occupiedSeats.join(", "));
  }, [sandbox]);

  const rows = sandbox?.rows?.length ? sandbox.rows : DEFAULT_ROWS;
  const seatsPerRow = sandbox?.seatsPerRow || 12;
  const pickerCols = useMemo(
    () => Array.from({ length: seatsPerRow }, (_, i) => i + 1),
    [seatsPerRow],
  );
  const isBotActive = Boolean(
    activeTask && RUNNING_STATUSES.has(activeTask.status),
  );
  const stage = deriveStage(sandbox, activeTask);

  const seatMapByRow = useMemo(() => {
    const grouped = new Map<string, DemoSandboxSeat[]>();
    for (const row of rows) {
      grouped.set(row, []);
    }
    if (sandbox?.seats?.length) {
      for (const seat of sandbox.seats) {
        const list = grouped.get(seat.row) ?? [];
        list.push(seat);
        grouped.set(seat.row, list);
      }
      for (const list of grouped.values()) {
        list.sort((a, b) => a.number - b.number);
      }
    } else {
      for (const row of rows) {
        const list: DemoSandboxSeat[] = [];
        for (let num = 1; num <= seatsPerRow; num++) {
          list.push({
            label: `${row}${num}`,
            row,
            number: num,
            status: "locked",
          });
        }
        grouped.set(row, list);
      }
    }
    return grouped;
  }, [rows, seatsPerRow, sandbox?.seats]);

  const seatCounts = useMemo(() => {
    const counts = {
      locked: 0,
      available: 0,
      occupied: 0,
      selected: 0,
      booked: 0,
    };
    const allSeats = sandbox?.seats ?? [];
    for (const seat of allSeats) {
      counts[seat.status] += 1;
    }
    return counts;
  }, [sandbox?.seats]);

  const targetSeatSet = useMemo(() => {
    const activeTargets = activeTask?.input.targetSeats?.length
      ? activeTask.input.targetSeats
      : targetSeats;
    return new Set(activeTargets);
  }, [activeTask?.input.targetSeats, targetSeats]);

  const capturedSeats = useMemo(() => {
    if (sandbox?.bookedSeats?.length) return sandbox.bookedSeats;
    const handoffSeats = activeTask?.results.find(
      (r) => r.handoff?.selectedSeats?.length,
    )?.handoff?.selectedSeats;
    if (handoffSeats?.length) return handoffSeats;
    if (sandbox?.selectedSeats?.length) return sandbox.selectedSeats;
    return [];
  }, [sandbox?.bookedSeats, sandbox?.selectedSeats, activeTask?.results]);

  const toggleRow = (row: string) => {
    setAllowedRows((prev) =>
      prev.includes(row) ? prev.filter((r) => r !== row) : [...prev, row],
    );
  };

  const handleSeatCountChange = (raw: string) => {
    setSeatCountText(raw);
    if (/^\d+$/.test(raw)) {
      const parsed = Number.parseInt(raw, 10);
      if (parsed >= 1 && parsed <= 10) {
        setRequiredSeats(parsed);
      }
    }
  };

  const handleSeatCountBlur = () => {
    const parsed = Number.parseInt(seatCountText, 10);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 10) {
      setSeatCountText(String(requiredSeats));
    } else {
      setSeatCountText(String(parsed));
      setRequiredSeats(parsed);
    }
  };

  const handleTargetSeatsChange = (seats: string[]) => {
    const capped = seats.slice(0, 10);
    setTargetSeats(capped);
    if (capped.length > 0) {
      setRequiredSeats(capped.length);
      setSeatCountText(String(capped.length));
    } else {
      setExactSeatsOnly(false);
    }
  };

  const handleExactSeatsOnlyChange = (exactOnly: boolean) => {
    const nextExact = targetSeats.length > 0 ? exactOnly : false;
    setExactSeatsOnly(nextExact);
    if (nextExact && targetSeats.length > 0 && targetSeats.length < requiredSeats) {
      setRequiredSeats(targetSeats.length);
      setSeatCountText(String(targetSeats.length));
    }
  };

  const handleStartBot = async () => {
    setFormError("");
    const cleanedTitle = movieTitle.trim() || sandbox?.movieTitle || "Dune: Messiah";
    if (exactSeatsOnly && targetSeats.length > 0 && targetSeats.length < requiredSeats) {
      setFormError(
        `Select at least ${requiredSeats} exact seats or lower the seat count.`,
      );
      return;
    }
    setBusyAction("start");
    try {
      const parsedOccupied = parseTargetSeatsInput(occupiedText);
      const currentOccupied = sandbox?.occupiedSeats ?? [];
      const occupiedChanged =
        parsedOccupied.join(",") !== currentOccupied.join(",");
      if (occupiedChanged && !sandbox?.released) {
        const updatedSandbox = await api<DemoSandboxState>("/demo-sandbox/reset", {
          movieTitle: cleanedTitle,
          occupiedSeats: parsedOccupied,
        });
        onSandboxUpdate(updatedSandbox);
      }

      const result = await api<{
        task: ExtendedBotTask;
        sandbox: DemoSandboxState;
      }>("/demo-sandbox/start-bot", {
        movieTitle: cleanedTitle,
        occupiedSeats: parsedOccupied,
        requiredSeats,
        allowedRows,
        targetSeats,
        exactSeatsOnly: targetSeats.length > 0 ? exactSeatsOnly : false,
        intervalSeconds,
      });
      onSandboxUpdate(result.sandbox);
      await onRefreshState();
      onToast({
        message: `Demo bot armed for "${cleanedTitle}" — watching every ${intervalSeconds}s.`,
      });
    } catch (error) {
      const msg = (error as Error).message || "Could not start the demo bot.";
      setFormError(msg);
      onToast({ message: msg, error: true });
    } finally {
      setBusyAction("");
    }
  };

  const handleReleaseTickets = async () => {
    setFormError("");
    setBusyAction("release");
    try {
      const next = await api<DemoSandboxState>("/demo-sandbox/release", {});
      onSandboxUpdate(next);
      await onRefreshState();
      onToast({
        message: `Tickets released for "${next.movieTitle}"! Bot will detect the drop automatically.`,
      });
    } catch (error) {
      const msg = (error as Error).message || "Could not release tickets.";
      setFormError(msg);
      onToast({ message: msg, error: true });
    } finally {
      setBusyAction("");
    }
  };

  const handleReset = async () => {
    setFormError("");
    setBusyAction("reset");
    try {
      const next = await api<DemoSandboxState>("/demo-sandbox/reset", {
        movieTitle: movieTitle.trim() || undefined,
        occupiedSeats: parseTargetSeatsInput(occupiedText),
      });
      onSandboxUpdate(next);
      setMovieTitle(next.movieTitle);
      setOccupiedText(next.occupiedSeats.join(", "));
      await onRefreshState();
      onToast({ message: "Demo Test Window reset." });
    } catch (error) {
      const msg = (error as Error).message || "Could not reset the demo window.";
      setFormError(msg);
      onToast({ message: msg, error: true });
    } finally {
      setBusyAction("");
    }
  };

  const handleStop = async () => {
    if (!activeTask) return;
    setBusyAction("stop");
    try {
      await onStopTask(activeTask.id);
      await onRefreshState();
    } finally {
      setBusyAction("");
    }
  };

  const steps = [
    { label: "Not Started" },
    {
      label:
        activeTask && activeTask.checks > 0
          ? `Watching (${activeTask.input.intervalSeconds}s · #${activeTask.checks})`
          : `Watching every ${activeTask?.input.intervalSeconds ?? intervalSeconds}s`,
    },
    { label: "Tickets Released!" },
    { label: "Selecting Seats" },
    { label: "Checkout Ready!" },
  ];

  const aisleAfter = Math.floor(seatsPerRow / 2);
  const recentLogs = activeTask?.logs?.slice(0, 10) ?? [];

  return (
    <div className="demo-test-window" data-testid="demo-test-window">
      <section className={`demo-hero-strip stage-${stage.key}`}>
        <div className="demo-hero-meta">
          <div className="demo-hero-status-line">
            <span
              className={`heartbeat-dot ${
                isBotActive || stage.key === "selecting" ? "pulsing" : ""
              } ${
                stage.key === "checkout" || stage.key === "released"
                  ? "state-handoff"
                  : stage.key === "error"
                    ? "state-error"
                    : stage.key === "watching" || stage.key === "selecting"
                      ? "state-refreshing"
                      : ""
              }`}
            />
            <span className="demo-hero-eyebrow">
              LOCAL DEMO CINEMA · {sandbox?.branchName || "Star Cineplex Demo"}{" "}
              · {sandbox?.hallName || "Hall 1 (Sandbox)"}
            </span>
          </div>
          <h2>{sandbox?.movieTitle || movieTitle || "Demo Ticket Drop"}</h2>
          <p className="demo-hero-sub">
            {sandbox
              ? `${sandbox.date} · ${sandbox.time} · ৳${sandbox.price.toLocaleString()} per seat · ${
                  sandbox.released ? "Tickets LIVE" : "Tickets locked (pre-drop)"
                }`
              : "Connecting to local demo cinema sandbox…"}
          </p>
        </div>

        <div className="demo-hero-actions">
          <button
            type="button"
            className="button primary"
            data-testid="demo-start-bot-btn"
            disabled={!connected || !!busyAction || isBotActive}
            onClick={() => void handleStartBot()}
          >
            <Icon name="bolt" size={16} />
            {busyAction === "start"
              ? "Starting Bot…"
              : isBotActive
                ? `Bot Watching (${activeTask?.input.intervalSeconds ?? intervalSeconds}s)`
                : `Start Bot (Watch ${intervalSeconds}s)`}
          </button>

          {isBotActive && activeTask && (
            <button
              type="button"
              className="button danger-outline demo-stop-btn"
              data-testid="demo-stop-bot-btn"
              disabled={!!busyAction}
              onClick={() => void handleStop()}
            >
              <Icon name="pause" size={14} />
              Stop Bot
            </button>
          )}

          <button
            type="button"
            className={`button demo-release-btn ${
              sandbox?.released ? "is-released" : ""
            }`}
            data-testid="demo-release-tickets-btn"
            disabled={!connected || !!busyAction || Boolean(sandbox?.released)}
            onClick={() => void handleReleaseTickets()}
          >
            <Icon name={sandbox?.released ? "check" : "ticket"} size={16} />
            {busyAction === "release"
              ? "Releasing…"
              : sandbox?.released
                ? "Tickets Released"
                : "Release Movie Tickets"}
          </button>

          <button
            type="button"
            className="button secondary demo-dark-secondary"
            data-testid="demo-reset-btn"
            disabled={!connected || !!busyAction}
            onClick={() => void handleReset()}
          >
            <Icon name="repeat" size={15} />
            {busyAction === "reset" ? "Resetting…" : "Reset Test Window"}
          </button>

          <a
            className={`button secondary demo-dark-secondary ${
              !sandbox?.pageUrl ? "is-disabled" : ""
            }`}
            data-testid="demo-open-cinema-link"
            href={sandbox?.pageUrl || undefined}
            aria-disabled={!sandbox?.pageUrl}
            onClick={(e) => {
              if (!sandbox?.pageUrl) e.preventDefault();
            }}
            target="_blank"
            rel="noopener noreferrer"
          >
            <Icon name="external" size={14} />
            Open Demo Cinema
          </a>
        </div>
      </section>

      {formError && (
        <div className="form-error" role="alert">
          <Icon name="bell" size={16} />
          {formError}
        </div>
      )}

      <div className="demo-columns">
        <section className="panel demo-config-panel">
          <div className="panel-heading">
            <div>
              <h2>Drop &amp; Bot Configuration</h2>
              <p>
                Configure the test movie, polling speed, rows, or exact seats
                like E5 &amp; E6.
              </p>
            </div>
            <span className="count-badge">
              {targetSeats.length > 0
                ? `${targetSeats.length} exact`
                : `${requiredSeats} seat${requiredSeats === 1 ? "" : "s"}`}
            </span>
          </div>

          <div className="demo-config-body">
            <label className="field">
              Test movie title
              <input
                data-testid="demo-movie-input"
                type="text"
                maxLength={120}
                placeholder="e.g. Dune: Messiah"
                value={movieTitle}
                onChange={(e) => setMovieTitle(e.target.value)}
              />
            </label>

            <div className="form-row">
              <label className="field">
                Check interval
                <select
                  data-testid="demo-interval-select"
                  value={intervalSeconds}
                  onChange={(e) => setIntervalSeconds(Number(e.target.value))}
                >
                  <option value={1}>1 second (Fastest)</option>
                  <option value={2}>2 seconds (Drop sniper)</option>
                  <option value={5}>5 seconds</option>
                </select>
              </label>

              <label className="field">
                Number of seats
                <input
                  data-testid="demo-seat-count-input"
                  type="number"
                  min={1}
                  max={10}
                  value={seatCountText}
                  onChange={(e) => handleSeatCountChange(e.target.value)}
                  onBlur={handleSeatCountBlur}
                />
              </label>
            </div>

            <div className="field">
              <div className="label-row">
                <label htmlFor="demo-occupied-seats">
                  Pre-occupied seats <span className="muted">(optional)</span>
                </label>
                {occupiedText.trim() && (
                  <button
                    type="button"
                    className="text-button"
                    onClick={() => setOccupiedText("")}
                  >
                    Clear occupied
                  </button>
                )}
              </div>
              <input
                id="demo-occupied-seats"
                data-testid="demo-occupied-input"
                type="text"
                placeholder="e.g. D4, D5, E1 (applied on Reset or Start Bot)"
                value={occupiedText}
                onChange={(e) => setOccupiedText(e.target.value)}
              />
              <small>
                Simulates seats already sold to other buyers before the drop.
              </small>
            </div>

            <section className="field" aria-label="Preferred rows">
              <div className="label-row">
                <span>Starting / preferred rows</span>
                <button
                  type="button"
                  className="text-button"
                  onClick={() => setAllowedRows([])}
                >
                  Any row
                </button>
              </div>
              <div className="row-choices">
                {rows.map((row) => (
                  <button
                    key={row}
                    type="button"
                    data-testid={`demo-row-${row}`}
                    aria-pressed={allowedRows.includes(row)}
                    className={`choice ${
                      allowedRows.includes(row) ? "selected" : ""
                    }`}
                    onClick={() => toggleRow(row)}
                  >
                    {row}
                  </button>
                ))}
              </div>
              <small>
                {allowedRows.length
                  ? `Starts in row${allowedRows.length === 1 ? "" : "s"} ${allowedRows.join(", ")}. If not enough seats are free there, the bot checks up to 3 nearby rows behind (e.g. E → F → G → H) and won't jump across the whole hall to distant rows.`
                  : "Any available row in the demo hall. Pick starting row(s) above to check up to 3 nearby rows behind (E → F → G → H) without jumping to distant rows."}
              </small>
            </section>

            <ExactSeatPicker
              targetSeats={targetSeats}
              exactSeatsOnly={exactSeatsOnly}
              refreshBrowserPage={false}
              showRefreshToggle={false}
              requiredSeats={requiredSeats}
              rows={rows}
              cols={pickerCols}
              maxSeats={10}
              onTargetSeatsChange={handleTargetSeatsChange}
              onExactSeatsOnlyChange={handleExactSeatsOnlyChange}
              onRefreshBrowserPageChange={() => {}}
            />
          </div>
        </section>

        <div className="demo-live-column" data-testid="demo-live-status">
          <section className={`panel demo-status-panel stage-${stage.key}`}>
            <div className="panel-heading">
              <div>
                <span className="eyebrow">REAL-TIME MISSION STAGE</span>
                <h2>{stage.headline}</h2>
                <p>{stage.subline}</p>
              </div>
              <span className={`demo-stage-pill stage-${stage.key}`}>
                {activeTask
                  ? activeTask.status.replace("_", " ").toUpperCase()
                  : sandbox?.released
                    ? "RELEASED"
                    : "STANDBY"}
              </span>
            </div>

            <ol className="demo-stepper" aria-label="Mission progress">
              {steps.map((step, index) => {
                const isDone =
                  stage.key === "checkout"
                    ? true
                    : index < stage.stepIndex;
                const isCurrent =
                  stage.key !== "checkout" && index === stage.stepIndex;
                return (
                  <li
                    key={step.label}
                    className={`demo-step ${isDone ? "done" : ""} ${
                      isCurrent ? "current" : ""
                    }`}
                  >
                    <span className="demo-step-dot">
                      {isDone ? (
                        <Icon name="check" size={11} />
                      ) : (
                        index + 1
                      )}
                    </span>
                    <span className="demo-step-label">{step.label}</span>
                  </li>
                );
              })}
            </ol>

            <div className="demo-metrics-grid">
              <div className="demo-metric-box">
                <span>CHECKS</span>
                <strong>Check #{activeTask?.checks ?? 0}</strong>
                <small>
                  <NextCheckLabel
                    nextCheckAt={activeTask?.nextCheckAt}
                    isBotActive={isBotActive}
                    lastCheckAt={activeTask?.lastCheckAt}
                  />
                </small>
              </div>
              <div className="demo-metric-box">
                <span>TICKET DROP</span>
                <strong>{sandbox?.released ? "Released" : "Locked"}</strong>
                <small>
                  {sandbox?.releasedAt
                    ? `At ${formatClockTime(sandbox.releasedAt)}`
                    : "Click Release to drop"}
                </small>
              </div>
              <div className="demo-metric-box">
                <span>CAPTURED SEATS</span>
                <strong>
                  {capturedSeats.length ? capturedSeats.join(", ") : "—"}
                </strong>
                <small>
                  {sandbox?.checkoutReached
                    ? `Checkout ${formatClockTime(sandbox.checkoutAt)}`
                    : activeTask?.input.targetSeats?.length
                      ? `Targeting ${activeTask.input.targetSeats.join(", ")}`
                      : `${requiredSeats} seat${requiredSeats === 1 ? "" : "s"} target`}
                </small>
              </div>
              <div className="demo-metric-box">
                <span>LATENCY</span>
                <strong>
                  {activeTask?.lastCheckLatencyMs !== undefined
                    ? `${Math.round(activeTask.lastCheckLatencyMs)} ms`
                    : "—"}
                </strong>
                <small>
                  {activeTask ? `Mission ${activeTask.id.slice(0, 8)}` : "No active mission"}
                </small>
              </div>
            </div>

            {(sandbox?.checkoutReached ||
              activeTask?.status === "awaiting_payment") && (
              <div className="demo-checkout-banner" role="status">
                <div>
                  <strong>
                    <Icon name="check" size={15} />
                    Seats Locked &amp; Checkout Ready
                  </strong>
                  <span>
                    {capturedSeats.length
                      ? `Locked seats ${capturedSeats.join(", ")} on the demo cinema checkout page.`
                      : "Checkout page reached automatically."}
                  </span>
                </div>
                <div className="demo-checkout-actions">
                  {sandbox?.checkoutUrl && (
                    <a
                      className="button primary compact"
                      href={sandbox.checkoutUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      Open Checkout
                      <Icon name="external" size={12} />
                    </a>
                  )}
                  {activeTask && (
                    <button
                      type="button"
                      className="button secondary compact"
                      onClick={() => onOpenTask(activeTask)}
                    >
                      Mission Details
                      <Icon name="arrow" size={12} />
                    </button>
                  )}
                </div>
              </div>
            )}
          </section>

          <section className="panel demo-seatmap-panel">
            <div className="panel-heading">
              <div>
                <h2>Live Demo Cinema Seat Map</h2>
                <p>
                  Mirrors the local demo cinema hall in real time via SSE.
                </p>
              </div>
              <span className="count-badge">
                {sandbox?.released
                  ? `${seatCounts.available} open · ${seatCounts.booked} booked`
                  : "Pre-release locked"}
              </span>
            </div>

            <div className="demo-seatmap-stage">
              <div className="seat-picker-screen">
                <div className="screen-trapezoid">
                  <span>
                    DEMO CINEMA SCREEN · {sandbox?.hallName || "HALL 1"}
                  </span>
                </div>
              </div>

              <div className="demo-seatmap-scroll">
                <div className="demo-seatmap-grid">
                  {rows.map((row) => {
                    const rowSeats = seatMapByRow.get(row) ?? [];
                    return (
                      <div className="demo-seatmap-row" key={row}>
                        <span className="demo-row-label" aria-hidden="true">
                          {row}
                        </span>
                        <div className="demo-seatmap-cells">
                          {rowSeats.map((seat) => {
                            const isTarget = targetSeatSet.has(seat.label);
                            return (
                              <span
                                key={seat.label}
                                data-testid={`demo-live-seat-${seat.label}`}
                                data-status={seat.status}
                                title={`${seat.label} · ${seat.status}${
                                  isTarget ? " (target)" : ""
                                }`}
                                className={`demo-seat status-${seat.status} ${
                                  isTarget ? "is-target" : ""
                                } ${seat.number === aisleAfter ? "aisle-after" : ""}`}
                              >
                                {seat.number}
                              </span>
                            );
                          })}
                        </div>
                        <span className="demo-row-label" aria-hidden="true">
                          {row}
                        </span>
                      </div>
                    );
                  })}
                </div>
              </div>

              <div className="demo-seat-legend">
                <span>
                  <i className="swatch locked" />
                  Locked ({seatCounts.locked})
                </span>
                <span>
                  <i className="swatch available" />
                  Available ({seatCounts.available})
                </span>
                <span>
                  <i className="swatch occupied" />
                  Occupied ({seatCounts.occupied})
                </span>
                <span>
                  <i className="swatch selected" />
                  Selected ({seatCounts.selected})
                </span>
                <span>
                  <i className="swatch booked" />
                  Booked ({seatCounts.booked})
                </span>
                {targetSeatSet.size > 0 && (
                  <span>
                    <i className="swatch target" />
                    Target ({targetSeatSet.size})
                  </span>
                )}
              </div>
            </div>
          </section>

          <section className="panel demo-logs-panel">
            <div className="panel-heading">
              <div>
                <h2>Live Bot Activity Log</h2>
                <p>Latest checks, drop detection, and automatic seat capture.</p>
              </div>
              {activeTask && (
                <button
                  type="button"
                  className="text-button"
                  onClick={() => onOpenTask(activeTask)}
                >
                  Full mission
                  <Icon name="arrow" size={14} />
                </button>
              )}
            </div>
            {recentLogs.length > 0 ? (
              <div className="log-list compact">
                {recentLogs.map((log) => (
                  <div key={log.id} className={`log-item log-${log.level}`}>
                    <span className="log-mark">
                      <Icon
                        name={
                          log.level === "success"
                            ? "check"
                            : log.level === "error"
                              ? "close"
                              : log.level === "warning"
                                ? "bell"
                                : "activity"
                        }
                        size={13}
                      />
                    </span>
                    <div>
                      <p>{log.message}</p>
                      <time>{formatClockTime(log.time)}</time>
                    </div>
                  </div>
                ))}
              </div>
            ) : (
              <div className="quiet-state demo-quiet-logs">
                <Icon name="activity" size={22} />
                <p>No bot activity yet.</p>
                <span>
                  Click &ldquo;Start Bot&rdquo; above to watch live polling and
                  automatic capture logs here.
                </span>
              </div>
            )}
          </section>
        </div>
      </div>
    </div>
  );
}
