import { randomUUID } from "node:crypto";
import {
  DEFAULT_WEIGHTS,
  createExactSeatBlock,
  getShowtimeLocationId,
  normalizeSeatLabel,
  scoreResult,
  type Seat,
  type Showtime,
} from "../../packages/core/src";
import type {
  Activity,
  BotTask,
  Candidate,
  HandoffReason,
  PageRefreshResult,
  Snapshot,
  TaskInput,
} from "./contracts";
import { validateTask } from "./contracts";
import { TaskStore } from "./store";
import type { BrowserPort } from "./browser";

export type { BrowserPort };

export interface DiscoveryPort {
  search(input: TaskInput, signal: AbortSignal): Promise<Candidate[]>;
  explainEmptyResult?(
    input: TaskInput,
    signal?: AbortSignal,
  ): Promise<{ title: string; message: string } | undefined>;
  resolveMonitorTarget?(
    input: TaskInput,
  ): { url: string; show?: Showtime } | undefined;
}
const activeStatuses = [
  "queued",
  "scheduled",
  "scanning",
  "monitoring",
  "selecting",
];
export class BotRunner {
  private tasks = new Map<string, BotTask>();
  private controllers = new Map<string, AbortController>();
  private timers = new Map<string, ReturnType<typeof setTimeout>>();
  private listeners = new Set<() => void>();
  private lastPageWarnings = new Map<string, string>();
  private lastQueueMessages = new Map<string, string>();
  private queueTargets = new Map<string, { url: string; show?: Showtime }>();
  private domGatedShows = new Map<string, Set<string>>();
  private unsubscribeBrowser?: () => void;
  private startedAt = new Date().toISOString();
  private seq = 0;
  private shuttingDown = false;
  constructor(
    private store: TaskStore,
    private discovery: DiscoveryPort,
    readonly browser: BrowserPort,
  ) {
    const subscribeBrowser =
      this.browser.onStatusChange?.bind(this.browser) ||
      this.browser.onDisconnect?.bind(this.browser);
    this.unsubscribeBrowser = subscribeBrowser?.(() => {
      if (!this.shuttingDown) this.emit();
    });
  }
  async init() {
    let pruned = false;
    for (const task of await this.store.load()) {
      task.pageRefreshCount ??= 0;
      task.pageRefreshState ??= "idle";
      task.consecutiveErrors ??= 0;
      this.tasks.set(task.id, task);
      if (task.status === "completed" || task.status === "stopped") {
        if (this.pruneInactiveResults(task)) pruned = true;
      }
      if (activeStatuses.includes(task.status)) {
        task.queueStatus = undefined;
        if (task.status === "selecting") {
          task.status = "awaiting_user";
          task.pageRefreshState = "idle";
          this.log(
            task,
            "Browser selection was interrupted. Review and retry when ready.",
            "warning",
          );
        } else if (task.input.mode === "monitor") {
          task.status = "monitoring";
          task.pageRefreshState = "idle";
          this.log(task, "Monitor restored after bot restart.");
          this.schedule(task, 1000, false);
        } else if (
          task.status === "scheduled" &&
          task.input.scheduledAt &&
          Date.parse(task.input.scheduledAt) > Date.now()
        ) {
          task.pageRefreshState = "idle";
          this.log(task, "Scheduled task restored after bot restart.");
          this.schedule(task, 1000, false);
        } else {
          task.status = "stopped";
          task.pageRefreshState = "idle";
          this.pruneInactiveResults(task);
          this.log(
            task,
            "Instant search was interrupted. Run it again when ready.",
            "warning",
          );
        }
      }
    }
    if (pruned || this.tasks.size > 0) {
      await this.persist();
    }
  }
  subscribe(listener: () => void) {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
  notifyBrowserChange() {
    if (!this.shuttingDown) this.emit();
  }
  snapshot(): Snapshot {
    return {
      tasks: structuredClone(
        [...this.tasks.values()].sort((a, b) =>
          b.createdAt.localeCompare(a.createdAt),
        ),
      ),
      browser: this.browser.status(),
      startedAt: this.startedAt,
      version: "0.2.0",
      seq: this.seq,
    };
  }
  get(id: string) {
    const task = this.tasks.get(id);
    if (!task) throw new Error("Task not found.");
    return task;
  }
  private pruneInactiveResults(task: BotTask): boolean {
    if (!task.results.length) return false;
    const withHandoff = task.results.filter((r) => Boolean(r.handoff));
    const kept = (withHandoff.length ? withHandoff : task.results.slice(0, 1)).map(
      (r) => ({
        ...r,
        seatBlock: {
          ...r.seatBlock,
          seats: [],
        },
      }),
    );
    const changed =
      kept.length !== task.results.length ||
      task.results.some((r) => r.seatBlock.seats.length > 0);
    if (changed) {
      task.results = kept;
    }
    return changed;
  }
  private emit() {
    this.seq++;
    for (const listener of this.listeners) {
      try {
        listener();
      } catch (error) {
        console.error("Runner subscriber error:", error);
      }
    }
  }
  private async persist() {
    await this.store.save([...this.tasks.values()]);
    this.emit();
  }
  private log(
    task: BotTask,
    message: string,
    level: Activity["level"] = "info",
  ) {
    task.updatedAt = new Date().toISOString();
    const latest = task.logs[0];
    if (level === "error" && latest && latest.level === "error") {
      const stripRepeat = (value: string) =>
        value.replace(/\s+\(×\d+\)$/, "");
      if (stripRepeat(latest.message) === message) {
        const match = latest.message.match(/\(×(\d+)\)$/);
        const count = (match ? Number(match[1]) : 1) + 1;
        latest.time = task.updatedAt;
        latest.message = `${message} (×${count})`;
        return;
      }
    }
    task.logs.unshift({
      id: randomUUID(),
      taskId: task.id,
      time: task.updatedAt,
      level,
      message,
    });
    task.logs = task.logs.slice(0, 100);
  }
  async create(value: unknown) {
    if (this.tasks.size >= 200)
      throw new Error("Remove old tasks before creating more (limit: 200).");
    const input = validateTask(value);
    const now = new Date().toISOString();
    const task: BotTask = {
      id: randomUUID(),
      input,
      status: "queued",
      createdAt: now,
      updatedAt: now,
      checks: 0,
      pageRefreshCount: 0,
      pageRefreshState: "idle",
      consecutiveErrors: 0,
      results: [],
      logs: [],
    };
    this.tasks.set(task.id, task);
    this.log(
      task,
      input.source === "demo"
        ? "Demo task created. No cinema booking will be made."
        : input.source === "sandbox"
          ? "Demo sandbox drop task created."
          : "Task created.",
    );
    await this.persist();
    this.schedule(task, 50);
    return structuredClone(task);
  }
  private schedule(task: BotTask, delay: number, shouldEmit = true) {
    if (this.shuttingDown) return;
    clearTimeout(this.timers.get(task.id));
    const until = task.input.scheduledAt
      ? Date.parse(task.input.scheduledAt) - Date.now()
      : 0;
    if (until > delay) {
      task.status = "scheduled";
      task.nextCheckAt = task.input.scheduledAt;
      delay = Math.min(until, 60_000);
    } else {
      task.nextCheckAt = new Date(Date.now() + delay).toISOString();
    }
    this.timers.set(
      task.id,
      setTimeout(() => {
        this.timers.delete(task.id);
        void this.check(task.id).catch((error) => {
          console.error(`Scheduled check failed for task ${task.id}:`, error);
        });
      }, delay),
    );
    if (shouldEmit) this.emit();
  }
  private nextMonitorDelay(
    task: BotTask,
    elapsedMs: number,
    useFullInterval = false,
  ): number {
    const baseMs = task.input.intervalSeconds * 1000;
    const errors = task.consecutiveErrors ?? 0;
    if (errors === 0) {
      return useFullInterval ? baseMs : Math.max(50, baseMs - elapsedMs);
    }
    const exp = Math.min(60_000, baseMs * Math.pow(2, Math.min(errors - 1, 5)));
    const jitter = 0.85 + Math.random() * 0.3;
    return Math.min(60_000, Math.max(baseMs, Math.round(exp * jitter)));
  }
  private buildDomDropCandidate(
    task: BotTask,
    target: { url: string; show?: Showtime },
    pageResult: PageRefreshResult,
  ): Candidate {
    const showtime: Showtime = target.show || {
      id: task.input.targetShowId || `dom-drop-${task.id}`,
      movie: {
        id: task.input.targetMovieId || "live-movie",
        title: task.input.movieName,
      },
      cinema: {
        id: "star-cineplex",
        name: "Star Cineplex",
        location: "Dhaka",
      },
      hall: {
        id: "live-hall",
        name: task.input.preferredHall || "Star Cineplex Hall",
        screenType: "standard",
        capacity: Math.max(task.input.requiredSeats, pageResult.availableSeatCount),
      },
      date: task.input.targetDate,
      time: task.input.preferredShowtime || "00:00",
      screenType: "standard",
      price: 0,
      currency: "BDT",
      availableSeats: Math.max(
        task.input.requiredSeats,
        pageResult.availableSeatCount,
      ),
      totalSeats: Math.max(
        task.input.requiredSeats,
        pageResult.availableSeatCount,
      ),
      bookingUrl: target.url,
    };
    const labels = pageResult.availableTargetSeats.length
      ? pageResult.availableTargetSeats.slice(0, task.input.requiredSeats)
      : [];
    const seats: Seat[] = labels.map((label, idx) => {
      const match = label.match(/^([A-Z]+)(\d+)$/);
      return {
        id: label,
        row: match?.[1] || "A",
        number: match ? Number(match[2]) : idx + 1,
        label,
        status: "available",
      };
    });
    const seatBlock = labels.length
      ? createExactSeatBlock(seats, task.input.requiredSeats)
      : {
          id: `dom-drop-${showtime.id}`,
          row: "",
          seats: [],
          startSeat: "",
          endSeat: "",
          capacity: Math.max(0, pageResult.availableSeatCount),
          availableCount: Math.max(0, pageResult.availableSeatCount),
          centerScore: 0.5,
          meetsRequirement:
            pageResult.availableSeatCount >= task.input.requiredSeats,
        };
    return {
      ...scoreResult(showtime, seatBlock, DEFAULT_WEIGHTS),
      key: `${showtime.id}:${seatBlock.id}`,
      seatLabels: labels,
      simulated: false,
    };
  }
  async check(id: string) {
    const task = this.tasks.get(id);
    if (
      !task ||
      this.shuttingDown ||
      this.controllers.has(id) ||
      task.status === "stopped" ||
      task.status === "completed" ||
      task.status === "awaiting_payment"
    )
      return;
    if (
      task.input.scheduledAt &&
      Date.parse(task.input.scheduledAt) > Date.now()
    ) {
      this.schedule(task, 1000);
      return;
    }
    clearTimeout(this.timers.get(id));
    this.timers.delete(id);
    const controller = new AbortController();
    this.controllers.set(id, controller);
    const tickStartedAt = Date.now();
    const prevWait = task.waitReason?.message;
    const wasInQueue = task.pageRefreshState === "in_queue";
    const isRepeatMonitorCheck =
      task.input.mode === "monitor" && task.checks > 0 && !task.results.length;
    task.status = "scanning";
    task.checks++;
    task.lastCheckAt = new Date(tickStartedAt).toISOString();
    task.nextCheckAt = undefined;
    task.error = undefined;
    if (!wasInQueue) {
      task.waitReason = undefined;
    }
    if (!isRepeatMonitorCheck) {
      this.log(
        task,
        `Check ${task.checks}: searching ${task.input.movieName} on ${task.input.targetDate}.`,
      );
    }
    let shouldPersist = !isRepeatMonitorCheck || task.checks % 30 === 0;
    let domGateHold = false;
    let inQueueHold = false;
    let retryableReserveMiss = false;
    const hadDropDetectedBefore = Boolean(task.dropDetectedAt);
    try {
      // Persist immediately on initial/non-repeat checks; repeat % 30 checks persist once in finally (no double write).
      if (!isRepeatMonitorCheck) {
        await this.persist();
        controller.signal.throwIfAborted();
      }

      const refreshPage = this.browser.refreshPage?.bind(this.browser);
      const canRefreshPage =
        task.input.mode === "monitor" &&
        (task.input.source === "live" || task.input.source === "sandbox") &&
        task.input.refreshBrowserPage !== false &&
        Boolean(refreshPage);

      let results: Candidate[] = [];
      let handledByQueueFastPath = false;

      // ZERO-REFRESH QUEUE FAST PATH: if the mission's watch tab is already sitting in the
      // Cineplex virtual queue, poll the open tab passively (0 reloads, 0 upstream API load)
      // until Star Cineplex admits/forwards it directly onto the seat map!
      if (wasInQueue && canRefreshPage && refreshPage) {
        const queueTarget =
          this.queueTargets.get(task.id) ||
          this.discovery.resolveMonitorTarget?.(task.input);
        if (queueTarget?.url) {
          try {
            const pageResult = await refreshPage(
              task.id,
              queueTarget.url,
              task.input,
              controller.signal,
              { queueWaitSliceMs: 1000 },
            );
            controller.signal.throwIfAborted();
            task.lastPageUrl = pageResult.url || queueTarget.url;
            if (pageResult.inQueue) {
              handledByQueueFastPath = true;
              inQueueHold = true;
              task.pageRefreshState = "in_queue";
              task.queueStatus =
                pageResult.queueStatus ||
                task.queueStatus ||
                "Holding your place in the Cineplex virtual queue without refreshing.";
              task.consecutiveErrors = 0;
              task.lastCheckLatencyMs = Math.max(0, Date.now() - tickStartedAt);
              task.status = "monitoring";
              task.waitReason = {
                title: "In Cineplex virtual queue (no refresh)",
                message: task.queueStatus,
              };
              const queueLog = `[IN QUEUE] ${task.queueStatus}`;
              if (this.lastQueueMessages.get(task.id) !== queueLog) {
                this.lastQueueMessages.set(task.id, queueLog);
                shouldPersist = true;
                this.log(task, queueLog, "info");
              }
            } else {
              // Exited virtual queue (either admitted to seat map or Turnstile/CAPTCHA appeared).
              task.queueStatus = undefined;
              this.lastQueueMessages.delete(task.id);
              this.queueTargets.delete(task.id);
              if (pageResult.dropDetected) {
                handledByQueueFastPath = true;
                shouldPersist = true;
                task.dropDetectedAt ||= new Date().toISOString();
                task.pageRefreshState = "drop_detected";
                this.lastPageWarnings.delete(task.id);
                this.log(
                  task,
                  "Admitted from Cineplex queue onto the live seat map! Acquiring seats immediately.",
                  "success",
                );
                results = [
                  this.buildDomDropCandidate(task, queueTarget, pageResult),
                ];
              } else if (pageResult.requiresUserAttention && pageResult.warning) {
                handledByQueueFastPath = true;
                domGateHold = true;
                task.pageRefreshState = "error";
                if (this.lastPageWarnings.get(task.id) !== pageResult.warning) {
                  this.lastPageWarnings.set(task.id, pageResult.warning);
                  shouldPersist = true;
                  this.log(task, pageResult.warning, "warning");
                }
              }
            }
          } catch (pageError) {
            if (controller.signal.aborted) return;
            task.queueStatus = undefined;
            this.lastQueueMessages.delete(task.id);
            this.queueTargets.delete(task.id);
            task.pageRefreshState = "error";
            const msg = `Queue check hiccup: ${cleanErrorMessage(pageError)}`;
            if (this.lastPageWarnings.get(task.id) !== msg) {
              this.lastPageWarnings.set(task.id, msg);
              shouldPersist = true;
              this.log(task, msg, "warning");
            }
          }
        } else {
          task.queueStatus = undefined;
          this.lastQueueMessages.delete(task.id);
          this.queueTargets.delete(task.id);
        }
      }

      if (!handledByQueueFastPath) {
        results = await this.discovery.search(task.input, controller.signal);
        controller.signal.throwIfAborted();
      }

      const primaryShow = results[0]?.showtime;
      const needsDomGate =
        !handledByQueueFastPath &&
        results.length > 0 &&
        canRefreshPage &&
        (Boolean(task.input.targetSeats?.length) ||
          Boolean(
            primaryShow &&
              this.domGatedShows.get(task.id)?.has(primaryShow.id),
          ));

      // Coordinate live Cineplex page monitoring alongside API poll when a show page exists.
      // When monitoring an open show for targetSeats (or after a retryable exact_seats_unavailable /
      // seat_map_not_ready miss), gate reserve() on live DOM confirmation from refreshPage().
      if (
        !handledByQueueFastPath &&
        canRefreshPage &&
        refreshPage &&
        (!results.length || needsDomGate)
      ) {
        const target =
          needsDomGate && primaryShow?.bookingUrl
            ? { url: primaryShow.bookingUrl, show: primaryShow }
            : this.discovery.resolveMonitorTarget?.(task.input);
        if (target?.url) {
          task.pageRefreshState =
            (task.pageRefreshCount ?? 0) === 0 ? "warming" : "refreshing";
          task.lastPageUrl = target.url;
          this.emit();
          try {
            const pageResult = await refreshPage(
              task.id,
              target.url,
              task.input,
              controller.signal,
            );
            controller.signal.throwIfAborted();
            if (pageResult.reloaded !== false) {
              task.pageRefreshCount = (task.pageRefreshCount ?? 0) + 1;
              task.lastPageRefreshAt = pageResult.refreshedAt;
            }
            task.lastPageUrl = pageResult.url || target.url;
            if (pageResult.inQueue) {
              inQueueHold = true;
              this.queueTargets.set(task.id, target);
              task.pageRefreshState = "in_queue";
              task.queueStatus =
                pageResult.queueStatus ||
                "Holding your place in the Cineplex virtual queue without refreshing.";
              this.lastPageWarnings.delete(task.id);
              results = [];
              const queueLog = `[IN QUEUE] ${task.queueStatus}`;
              if (this.lastQueueMessages.get(task.id) !== queueLog) {
                this.lastQueueMessages.set(task.id, queueLog);
                shouldPersist = true;
                this.log(task, queueLog, "info");
              }
            } else if (pageResult.dropDetected) {
              shouldPersist = true;
              task.queueStatus = undefined;
              this.lastQueueMessages.delete(task.id);
              this.queueTargets.delete(task.id);
              task.dropDetectedAt ||= new Date().toISOString();
              task.pageRefreshState = "drop_detected";
              this.lastPageWarnings.delete(task.id);
              if (primaryShow) {
                this.domGatedShows.get(task.id)?.delete(primaryShow.id);
              }
              this.log(
                task,
                "Ticket drop detected on the live Cineplex page! Acquiring seats immediately.",
                "success",
              );
              if (!results.length) {
                results = [this.buildDomDropCandidate(task, target, pageResult)];
              }
            } else {
              task.queueStatus = undefined;
              this.lastQueueMessages.delete(task.id);
              this.queueTargets.delete(task.id);
              if (needsDomGate) {
                if (
                  task.input.strategy === "each_location" &&
                  primaryShow &&
                  results.length > 1
                ) {
                  results = results.filter(
                    (r) => r.showtime.id !== primaryShow.id,
                  );
                } else {
                  results = [];
                }
                domGateHold = results.length === 0;
              }
              if (pageResult.warning) {
                task.pageRefreshState = pageResult.requiresUserAttention
                  ? "error"
                  : "refreshing";
                if (this.lastPageWarnings.get(task.id) !== pageResult.warning) {
                  this.lastPageWarnings.set(task.id, pageResult.warning);
                  shouldPersist = true;
                  this.log(task, pageResult.warning, "warning");
                }
              } else {
                this.lastPageWarnings.delete(task.id);
                task.pageRefreshState = "refreshing";
              }
            }
          } catch (pageError) {
            if (controller.signal.aborted) return;
            if (needsDomGate) {
              if (
                task.input.strategy === "each_location" &&
                primaryShow &&
                results.length > 1
              ) {
                results = results.filter(
                  (r) => r.showtime.id !== primaryShow.id,
                );
              } else {
                results = [];
              }
              domGateHold = results.length === 0;
            }
            task.pageRefreshState = "error";
            const msg = `Page refresh hiccup (API monitoring continues): ${cleanErrorMessage(pageError)}`;
            if (this.lastPageWarnings.get(task.id) !== msg) {
              this.lastPageWarnings.set(task.id, msg);
              shouldPersist = true;
              this.log(task, msg, "warning");
            }
          }
        }
      }

      if (inQueueHold) {
        task.consecutiveErrors = 0;
        task.lastCheckLatencyMs = Math.max(0, Date.now() - tickStartedAt);
        task.results = [];
        task.status = "monitoring";
        task.waitReason = {
          title: "In Cineplex virtual queue (no refresh)",
          message:
            task.queueStatus ||
            "Holding your place in the Cineplex virtual queue without refreshing.",
        };
      } else {
        task.consecutiveErrors = 0;
        task.lastCheckLatencyMs = Math.max(0, Date.now() - tickStartedAt);
        task.results = results;
        if (results.length) {
          shouldPersist = true;
          if (task.input.mode === "monitor" && !task.dropDetectedAt) {
            task.dropDetectedAt = new Date().toISOString();
            task.pageRefreshState = "drop_detected";
          }
          this.log(
            task,
            `${results.length} matching seat option${results.length === 1 ? "" : "s"} found.`,
            "success",
          );
          task.status = "awaiting_user";
          await this.persist();
          controller.signal.throwIfAborted();
          if (
            task.input.autoReserve &&
            (task.input.source === "live" || task.input.source === "sandbox")
          ) {
            retryableReserveMiss = await this.reserveResults(
              task,
              undefined,
              controller.signal,
              true,
            );
            controller.signal.throwIfAborted();
            if (retryableReserveMiss && !hadDropDetectedBefore) {
              task.dropDetectedAt = undefined;
            }
          } else if (task.input.source === "demo")
            this.log(
              task,
              "Demo results ready. Inspect seats in the dashboard; live browser actions are disabled.",
            );
        } else {
          task.waitReason = domGateHold
            ? {
                title: task.input.targetSeats?.length
                  ? "Waiting for target seats on live page"
                  : "Waiting for live seat map",
                message:
                  this.lastPageWarnings.get(task.id) ||
                  (task.input.targetSeats?.length
                    ? `Watching live Cineplex page for target seats (${task.input.targetSeats.join(", ")}).`
                    : "Watching live Cineplex page for available seats."),
              }
            : await this.discovery.explainEmptyResult?.(
                task.input,
                controller.signal,
              );
          controller.signal.throwIfAborted();
          task.status =
            task.input.mode === "monitor" ? "monitoring" : "awaiting_user";
          const nextMsg =
            task.waitReason?.message ||
            (task.input.mode === "monitor"
              ? "No matching seats yet. Monitoring continues."
              : "No seats match these choices. Adjust the date, rows or branches and try again.");
          if (!isRepeatMonitorCheck || nextMsg !== prevWait) {
            shouldPersist = true;
            this.log(
              task,
              nextMsg,
              task.input.mode === "monitor" ? "info" : "warning",
            );
          }
        }
      }
    } catch (error) {
      if (controller.signal.aborted) return;
      shouldPersist = true;
      task.consecutiveErrors = (task.consecutiveErrors ?? 0) + 1;
      task.lastCheckLatencyMs = Math.max(0, Date.now() - tickStartedAt);
      task.error = cleanErrorMessage(error);
      this.log(task, task.error, "error");
      task.status = task.input.mode === "monitor" ? "monitoring" : "error";
    } finally {
      if (this.controllers.get(id) === controller) this.controllers.delete(id);
      if (!controller.signal.aborted && !this.shuttingDown) {
        if (task.status === "monitoring")
          this.schedule(
            task,
            inQueueHold
              ? 50
              : this.nextMonitorDelay(
                  task,
                  Date.now() - tickStartedAt,
                  domGateHold || retryableReserveMiss,
                ),
            false,
          );
        if (shouldPersist) {
          try {
            await this.persist();
          } catch (persistError) {
            console.error(
              `Failed to persist task state for ${id}:`,
              persistError,
            );
            this.emit();
          }
        } else {
          this.emit();
        }
      }
    }
  }
  private verifyHandoff(
    task: BotTask,
    handoff: NonNullable<Candidate["handoff"]>,
  ): NonNullable<Candidate["handoff"]> {
    if (handoff.status !== "awaiting_payment") return handoff;
    const normalizedAcquired = handoff.selectedSeats.map(
      (label) => normalizeSeatLabel(label) || label.trim().toUpperCase(),
    );
    const uniqueAcquired = new Set(normalizedAcquired);
    if (
      normalizedAcquired.length !== task.input.requiredSeats ||
      uniqueAcquired.size !== task.input.requiredSeats
    ) {
      return {
        ...handoff,
        status: "awaiting_user",
        message: `Expected ${task.input.requiredSeats} unique verified seat(s), but ${uniqueAcquired.size} were reported. Review the browser before paying.`,
      };
    }
    if (task.input.exactSeatsOnly && task.input.targetSeats?.length) {
      const allowed = new Set(
        task.input.targetSeats.map(
          (label) => normalizeSeatLabel(label) || label.trim().toUpperCase(),
        ),
      );
      if (normalizedAcquired.some((label) => !allowed.has(label))) {
        return {
          ...handoff,
          status: "awaiting_user",
          message: `Selected seats (${handoff.selectedSeats.join(", ")}) did not strictly match target seats (${task.input.targetSeats.join(", ")}). Review the browser before paying.`,
        };
      }
    }
    return handoff;
  }
  private async reserveResults(
    task: BotTask,
    key: string | undefined,
    signal: AbortSignal,
    fromMonitorCheck = false,
  ) {
    if (task.input.source === "demo")
      throw new Error("Demo tasks cannot open a live booking.");
    const failoverReasons = new Set<HandoffReason>([
      "exact_seats_unavailable",
      "seat_map_not_ready",
      "seat_stolen_mid_click",
    ]);
    const targetGroups: Candidate[][] = [];
    if (key) {
      const found = task.results.find((r) => r.key === key);
      if (!found) throw new Error("Seat option not found.");
      targetGroups.push([found]);
    } else if (task.input.strategy === "each_location") {
      const byBranch = new Map<string, Candidate[]>();
      const seenShowPerBranch = new Map<string, Set<string>>();
      for (const result of task.results) {
        const branch = getShowtimeLocationId(result.showtime);
        let group = byBranch.get(branch);
        let seenShows = seenShowPerBranch.get(branch);
        if (!group || !seenShows) {
          group = [];
          seenShows = new Set<string>();
          byBranch.set(branch, group);
          seenShowPerBranch.set(branch, seenShows);
        }
        if (!seenShows.has(result.showtime.id) && group.length < 3) {
          seenShows.add(result.showtime.id);
          group.push(result);
        }
      }
      targetGroups.push(...byBranch.values());
    } else {
      const seenShows = new Set<string>();
      const bestGroup: Candidate[] = [];
      for (const result of task.results) {
        if (!seenShows.has(result.showtime.id) && bestGroup.length < 4) {
          seenShows.add(result.showtime.id);
          bestGroup.push(result);
        }
      }
      if (bestGroup.length) targetGroups.push(bestGroup);
    }
    if (!targetGroups.length)
      throw new Error("No seat option is available. Run another check.");
    signal.throwIfAborted();
    task.status = "selecting";
    task.pageRefreshState = "selecting";
    await this.persist();
    signal.throwIfAborted();

    const resolvedTargets: Candidate[] = [];
    const attemptedTargets: Candidate[] = [];
    for (const group of targetGroups) {
      let groupOutcome: Candidate | undefined;
      for (let idx = 0; idx < group.length; idx++) {
        signal.throwIfAborted();
        const result = group[idx];
        if (result.handoff?.status === "awaiting_payment") {
          groupOutcome = result;
          break;
        }
        this.log(
          task,
          idx === 0
            ? `Opening ${result.showtime.cinema.name} at ${result.showtime.time}.`
            : `Failing over to ${result.showtime.cinema.name} (${result.showtime.hall.name}) at ${result.showtime.time}.`,
        );
        await this.persist();
        signal.throwIfAborted();
        const rawHandoff = await this.browser.reserve(
          task.id,
          result.showtime,
          task.input,
          signal,
          {
            onQueueState: (queueState) => {
              if (signal.aborted) return;
              if (queueState.inQueue) {
                task.pageRefreshState = "in_queue";
                task.queueStatus =
                  queueState.queueStatus ||
                  "Holding your place in the Cineplex virtual queue without refreshing.";
                task.lastPageUrl = queueState.url || task.lastPageUrl;
                task.waitReason = {
                  title: "In Cineplex virtual queue (no refresh)",
                  message: task.queueStatus,
                };
                const queueLog = `[IN QUEUE] ${task.queueStatus}`;
                if (this.lastQueueMessages.get(task.id) !== queueLog) {
                  this.lastQueueMessages.set(task.id, queueLog);
                  this.log(task, queueLog, "info");
                  void this.persist().catch(() => {
                    this.emit();
                  });
                } else {
                  this.emit();
                }
              } else {
                const wasQueued = task.pageRefreshState === "in_queue";
                task.pageRefreshState = "selecting";
                task.queueStatus = undefined;
                task.waitReason = undefined;
                this.lastQueueMessages.delete(task.id);
                if (wasQueued) {
                  this.log(
                    task,
                    "Admitted from Cineplex virtual queue — locking selected seats immediately!",
                    "success",
                  );
                }
                this.emit();
              }
            },
          },
        );
        signal.throwIfAborted();
        task.queueStatus = undefined;
        this.lastQueueMessages.delete(task.id);
        const handoff = this.verifyHandoff(task, rawHandoff);
        result.handoff = handoff;
        attemptedTargets.push(result);
        groupOutcome = result;
        this.log(
          task,
          handoff.message,
          handoff.status === "awaiting_payment" ? "success" : "warning",
        );
        if (handoff.status === "awaiting_payment") {
          break;
        }
        const canFailover =
          idx < group.length - 1 &&
          handoff.reason !== undefined &&
          failoverReasons.has(handoff.reason);
        if (!canFailover) {
          break;
        }
      }
      if (groupOutcome) resolvedTargets.push(groupOutcome);
    }

    // If best-strategy failover succeeded on a secondary show, promote it to results[0]
    // so dashboard, notifier, and terminal monitor display the winning show/hall.
    if (
      !key &&
      task.input.strategy === "best" &&
      resolvedTargets.length === 1 &&
      resolvedTargets[0].handoff?.status === "awaiting_payment"
    ) {
      const winnerIdx = task.results.indexOf(resolvedTargets[0]);
      if (winnerIdx > 0) {
        task.results.splice(winnerIdx, 1);
        task.results.unshift(resolvedTargets[0]);
      }
    }

    if (
      fromMonitorCheck &&
      task.input.mode === "monitor" &&
      resolvedTargets.every((r) => r.handoff?.retryable === true)
    ) {
      for (const r of attemptedTargets) {
        if (
          r.handoff?.reason === "exact_seats_unavailable" ||
          r.handoff?.reason === "seat_map_not_ready"
        ) {
          let gated = this.domGatedShows.get(task.id);
          if (!gated) {
            gated = new Set<string>();
            this.domGatedShows.set(task.id, gated);
          }
          gated.add(r.showtime.id);
        }
      }
      task.status = "monitoring";
      task.pageRefreshState = "refreshing";
      task.waitReason = {
        title: "Retrying seat selection",
        message:
          resolvedTargets[0]?.handoff?.message || "Retrying seat selection.",
      };
      task.results = [];
      return true;
    }
    this.domGatedShows.delete(task.id);
    const allPaymentReady = resolvedTargets.every(
      (r) => r.handoff?.status === "awaiting_payment",
    );
    task.status = allPaymentReady ? "awaiting_payment" : "awaiting_user";
    task.pageRefreshState =
      allPaymentReady ||
      resolvedTargets.some((r) => r.handoff?.selectedSeats.length)
        ? "handoff"
        : "idle";
    return false;
  }
  async reserve(id: string, key?: string) {
    const task = this.get(id);
    if (this.controllers.has(id))
      throw new Error("This task is busy. Wait or stop it first.");
    if (task.status === "stopped" || task.status === "completed")
      throw new Error("Resume this task before reserving seats.");
    if (task.status === "awaiting_payment" && !key)
      throw new Error("Seats are already held and awaiting payment.");
    const controller = new AbortController();
    this.controllers.set(id, controller);
    try {
      await this.reserveResults(task, key, controller.signal, false);
    } catch (error) {
      if (!controller.signal.aborted) {
        task.status = "error";
        task.pageRefreshState = "error";
        task.error = cleanErrorMessage(error);
        this.log(task, task.error, "error");
      }
    } finally {
      if (this.controllers.get(id) === controller) this.controllers.delete(id);
      if (!controller.signal.aborted) {
        try {
          await this.persist();
        } catch (persistError) {
          console.error(
            `Failed to persist reservation state for ${id}:`,
            persistError,
          );
          this.emit();
        }
      }
    }
  }
  async stop(id: string) {
    const task = this.get(id);
    const shouldCancelBrowser =
      task.status === "selecting" ||
      ((task.status === "monitoring" || task.status === "scanning") &&
        ((task.pageRefreshCount ?? 0) > 0 ||
          task.pageRefreshState === "warming" ||
          task.pageRefreshState === "refreshing" ||
          task.pageRefreshState === "in_queue" ||
          task.pageRefreshState === "drop_detected" ||
          Boolean(task.lastPageUrl)));
    this.controllers.get(id)?.abort();
    clearTimeout(this.timers.get(id));
    this.timers.delete(id);
    this.lastPageWarnings.delete(id);
    this.lastQueueMessages.delete(id);
    this.queueTargets.delete(id);
    this.domGatedShows.delete(id);
    task.status = "stopped";
    task.nextCheckAt = undefined;
    task.pageRefreshState = "idle";
    task.queueStatus = undefined;
    this.pruneInactiveResults(task);
    this.log(
      task,
      "Task stopped. No further automated checks will run.",
      "warning",
    );
    if (shouldCancelBrowser) await this.browser.cancel(id);
    await this.persist();
    return task;
  }
  async resume(id: string) {
    const task = this.get(id);
    if (this.controllers.has(id))
      throw new Error(
        "The previous operation is still stopping. Try again shortly.",
      );
    task.input.scheduledAt = undefined;
    task.status = "queued";
    task.error = undefined;
    task.consecutiveErrors = 0;
    task.dropDetectedAt = undefined;
    task.pageRefreshState = "idle";
    task.queueStatus = undefined;
    this.lastPageWarnings.delete(id);
    this.lastQueueMessages.delete(id);
    this.queueTargets.delete(id);
    this.domGatedShows.delete(id);
    this.log(task, "Task resumed.");
    await this.persist();
    this.schedule(task, 50);
    return task;
  }
  async update(id: string, value: unknown) {
    const input = validateTask(value);
    const task = this.get(id);
    if (this.controllers.has(id))
      throw new Error(
        "Stop the running operation and wait for it to finish before adjusting the search.",
      );
    clearTimeout(this.timers.get(id));
    this.timers.delete(id);
    task.input = input;
    task.status = "queued";
    task.error = undefined;
    task.results = [];
    task.waitReason = undefined;
    task.nextCheckAt = undefined;
    task.consecutiveErrors = 0;
    task.dropDetectedAt = undefined;
    task.pageRefreshCount = 0;
    task.lastPageRefreshAt = undefined;
    task.lastPageUrl = undefined;
    task.pageRefreshState = "idle";
    task.queueStatus = undefined;
    this.lastPageWarnings.delete(id);
    this.lastQueueMessages.delete(id);
    this.queueTargets.delete(id);
    this.domGatedShows.delete(id);
    await this.browser.cancel(id).catch(() => {});
    this.log(task, "Search preferences updated. Checking again.");
    await this.persist();
    this.schedule(task, 50);
    return structuredClone(task);
  }
  async complete(id: string) {
    const task = this.get(id);
    if (!["awaiting_user", "awaiting_payment"].includes(task.status))
      throw new Error(
        "Only a task awaiting your attention can be marked complete.",
      );
    await this.stop(id);
    task.status = "completed";
    this.pruneInactiveResults(task);
    this.log(task, "Marked complete by you.", "success");
    await this.persist();
    return task;
  }
  async remove(id: string) {
    const task = this.get(id);
    if (activeStatuses.includes(task.status) || this.controllers.has(id))
      throw new Error("Stop the task before removing it.");
    this.tasks.delete(id);
    this.lastPageWarnings.delete(id);
    this.lastQueueMessages.delete(id);
    this.queueTargets.delete(id);
    this.domGatedShows.delete(id);
    await this.browser.cancel(id).catch(() => {});
    await this.persist();
  }
  async focus(id: string, key: string) {
    const task = this.get(id);
    const result = task.results.find((r) => r.key === key);
    if (!result || result.simulated)
      throw new Error("A live booking option is required.");
    await this.browser.focus(id, result.showtime, task.input.source);
    this.emit();
  }
  async shutdown() {
    this.shuttingDown = true;
    this.unsubscribeBrowser?.();
    this.unsubscribeBrowser = undefined;
    for (const timer of this.timers.values()) clearTimeout(timer);
    for (const controller of this.controllers.values()) controller.abort();
    await this.persist();
    await this.browser.close();
    await this.store.flush();
  }
}

function cleanErrorMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  // eslint-disable-next-line no-control-regex
  return raw.replace(/\u001b\[[0-9;]*m/g, "").trim();
}
