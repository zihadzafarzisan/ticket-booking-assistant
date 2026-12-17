import { chromium, type BrowserContext, type Page } from "playwright";
import { mkdir } from "node:fs/promises";
import { eligibleBlocks } from "./discovery";
import {
  normalizeSeatLabel,
  selectExactSeats,
  selectOptimalSeats,
} from "../../packages/core/src";
import type {
  Seat,
  SeatCategory,
  SeatMap,
  Showtime,
} from "../../packages/core/src";
import type {
  BrowserStatus,
  Handoff,
  HandoffReason,
  PageRefreshResult,
  PageRefreshState,
  TaskInput,
} from "./contracts";
import type { BrowserConnection } from "./browser-connection";
import type { CredentialStore } from "./credentials";
import {
  handleCinemaLogin,
  isCinemaUrl,
  type LoginAttempt,
} from "./cinema-login";
import { isPaymentGatewayUrl, openPaymentGateway } from "./payment-handoff";

export { normalizeSeatLabel };
export type { HandoffReason, PageRefreshResult, PageRefreshState };
export type BrowserHandoff = Handoff;

export interface QueueStateUpdate {
  inQueue: boolean;
  queueStatus?: string;
  url: string;
}

export interface ReserveOptions {
  onQueueState?: (state: QueueStateUpdate) => void;
}

export interface WaitingRoomDetection {
  inQueue: boolean;
  isCaptcha: boolean;
  queueStatus?: string;
  navigating?: boolean;
}

export interface RefreshPageOptions {
  queueWaitSliceMs?: number;
}

export interface BrowserPort {
  status(): BrowserStatus;
  onDisconnect?(listener: () => void): () => void;
  onStatusChange?(listener: () => void): () => void;
  openSession(connectOnly?: boolean): Promise<void>;
  refreshPage?(
    taskId: string,
    targetUrl: string,
    input: TaskInput,
    signal: AbortSignal,
    options?: RefreshPageOptions,
  ): Promise<PageRefreshResult>;
  reserve(
    taskId: string,
    showtime: Showtime,
    input: TaskInput,
    signal: AbortSignal,
    options?: ReserveOptions,
  ): Promise<BrowserHandoff>;
  focus(
    taskId: string,
    showtime: Showtime,
    source?: TaskInput["source"],
  ): Promise<void>;
  cancel(taskId: string): Promise<void>;
  close(): Promise<void>;
}

const SEAT_DOM_SELECTOR = [
  "[data-seat-id]",
  "[data-seat-label]",
  "[data-seat]",
  "[data-seat-name]",
  "[data-seat-number]",
  '[role="gridcell"]',
  'button[aria-label*="seat" i]',
  'button[title*="seat" i]',
].join(", ");

const WAITING_ROOM_SELECTOR = [
  '[data-testid="waiting-room"]',
  '[data-testid="waiting-room-holding"]',
  '[data-testid="waiting-room-checking"]',
  '[data-testid="waiting-room-refused"]',
  '[data-testid="waiting-room-turnstile"]',
  "[data-queue-position]",
  "[data-waiting-room]",
  "#MainPart_lbUsersInLineAheadOfYou",
].join(", ");

const CHALLENGE_OR_LOGIN_SELECTOR = [
  'input[type="password"]',
  'input[autocomplete="one-time-code"]',
  'input[name*="otp" i]',
  'iframe[src*="recaptcha"]',
  'iframe[src*="hcaptcha"]',
  'iframe[src*="challenges.cloudflare.com"]',
  "[data-sitekey]",
  '[data-testid="waiting-room-turnstile"]',
  '[aria-label*="Quick check that you are a person" i]',
].join(", ");

const CAPTCHA_TEXT_PATTERN =
  /\b(verify you are human|checking if the site connection is secure|quick check that you are a person|complete the security check)\b/i;

const QUEUE_URL_PATH_PATTERN =
  /(?:^|\/)(?:queue|waiting-?room|wait-?room|virtual-?queue|lineup|lobby)(?:\/|\?|$)/i;

const QUEUE_HOST_PATTERN =
  /(?:^|\.)queue-it\.net$|^(?:queue|waitingroom|waitroom)\./i;

const QUEUE_TEXT_PATTERNS: RegExp[] = [
  /\byou are (?:now )?in (?:the )?(?:virtual )?(?:queue|line|waiting room)\b/i,
  /\bwaiting room\b/i,
  /\bvirtual queue\b/i,
  /\bqueue position\b/i,
  /\bposition in (?:the )?(?:queue|line)\b/i,
  /\bnumber (?:of people )?(?:in line|ahead of you)\b/i,
  /\b(?:users?|people) ahead of you\b/i,
  /\bestimated wait(?:ing)? time\b/i,
  /\bwait(?:ing)? for your turn\b/i,
  /\b(?:when )?it(?:'|’)?s (?:almost )?your turn\b/i,
  /\btime until the sale opens\b/i,
  /\bkeep this page open to keep your place\b/i,
  /\bkeep this page open\.?\s+you will go to the seat map automatically\b/i,
  /\b(?:no need to|do not|don['’]t) refresh\b.*\b(?:queue|line|spot|place|position|turn|lose|draw|automatically|updates by itself)\b/i,
  /\b(?:queue|line|spot|place|position|turn|draw)\b.*\b(?:no need to|do not|don['’]t) refresh\b/i,
  /\bplease wait\b.*\b(?:queue|your turn|redirect(?:ed|ing)?|seat\s*map|booking)\b/i,
  /\bautomatically (?:redirect(?:ed|ing)?|forward(?:ed|ing)?|enter)\b.*\b(?:turn|queue|seat|booking|available)\b/i,
  /\b(?:queue|waiting)\b.*\bautomatically (?:redirect|forward)/i,
  /\bhigh (?:traffic|demand)\b.*\b(?:queue|waiting|line|redirect)\b/i,
  /\b(?:checking admission|entering (?:the )?queue|joining (?:the )?queue|verifying (?:your )?queue|holding your place)\b/i,
];

function truncateQueueStatus(raw: string, maxLen = 140): string {
  const clean = raw.replace(/\s+/g, " ").trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 1)}…`;
}

export interface WaitingRoomDomSignals {
  hasCaptcha?: boolean;
  hasSeats?: boolean;
  hasWaitingRoomTestId?: boolean;
  hasQueueSessionStorage?: boolean;
  waitingRoomKind?: "checking" | "holding" | "queue" | "refused";
  waitingRoomPosition?: string;
  waitingRoomCountdown?: string;
  waitingRoomOpensAt?: string;
  waitingRoomNotice?: string;
}

export function classifyWaitingRoom(
  rawUrl: string,
  bodyText: string,
  dom: WaitingRoomDomSignals = {},
): WaitingRoomDetection {
  const cleanBody = bodyText || "";

  // Strict safety rule: CAPTCHA / Cloudflare Turnstile is NEVER a passive queue.
  if (dom.hasCaptcha || CAPTCHA_TEXT_PATTERN.test(cleanBody)) {
    return { inQueue: false, isCaptcha: true };
  }

  // If live seats are already visible and no explicit TenantWaitingRoom overlay is mounted,
  // we are on the live seat map (not in a waiting room), even if admission tokens remain in sessionStorage.
  if (dom.hasSeats && !dom.hasWaitingRoomTestId) {
    return { inQueue: false, isCaptcha: false };
  }

  const lines = cleanBody
    .split(/\r?\n/)
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter(Boolean);

  // 1. Star Cineplex / Ki Chole exact TenantWaitingRoom in-place DOM selectors
  if (dom.hasWaitingRoomTestId) {
    const parts: string[] = [];
    if (dom.waitingRoomKind === "holding") {
      parts.push("Pre-sale holding room");
      if (dom.waitingRoomOpensAt) parts.push(dom.waitingRoomOpensAt);
      if (dom.waitingRoomCountdown) parts.push(dom.waitingRoomCountdown);
    } else if (dom.waitingRoomKind === "checking") {
      parts.push("Checking Cineplex queue admission");
    } else if (dom.waitingRoomKind === "refused") {
      parts.push(
        dom.waitingRoomNotice ||
          "Cineplex queue busy — holding tab open without refreshing",
      );
    } else {
      if (dom.waitingRoomPosition) {
        parts.push(
          /position|#|ahead/i.test(dom.waitingRoomPosition)
            ? dom.waitingRoomPosition
            : `Queue position: ${dom.waitingRoomPosition}`,
        );
      }
      const etaLine = lines.find((line) =>
        /\b(up to about \d+|estimated wait|minute|second|ahead of you)\b/i.test(
          line,
        ),
      );
      if (etaLine && !parts.some((p) => p.includes(etaLine))) {
        parts.push(etaLine);
      }
    }
    if (
      dom.waitingRoomNotice &&
      !parts.some((p) => p.includes(dom.waitingRoomNotice!))
    ) {
      parts.push(dom.waitingRoomNotice);
    }
    const queueStatus = truncateQueueStatus(
      parts.filter(Boolean).join(" · ") ||
        "In Cineplex virtual queue (holding place without refreshing)",
    );
    return { inQueue: true, isCaptcha: false, queueStatus };
  }

  // 2. Active queue/waiting-room/admission session token in window.sessionStorage
  //    while seats have not mounted yet -> NEVER reload (reloading fires /queue/<id>/leave!).
  if (dom.hasQueueSessionStorage) {
    const informative = lines.find((line) =>
      /\b(position|ahead of you|estimated wait|up to about|minute|opens at|countdown|checking admission|queue|waiting room)\b/i.test(
        line,
      ),
    );
    return {
      inQueue: true,
      isCaptcha: false,
      queueStatus: truncateQueueStatus(
        informative ||
          "Holding active Cineplex queue session (no refresh)",
      ),
    };
  }

  // 2. Generic virtual queue URL & visible-text detection
  let urlMatches = false;
  try {
    const parsed = new URL(rawUrl);
    urlMatches =
      QUEUE_HOST_PATTERN.test(parsed.hostname) ||
      QUEUE_URL_PATH_PATTERN.test(parsed.pathname);
  } catch {
    urlMatches = false;
  }

  const textMatches = QUEUE_TEXT_PATTERNS.some((pattern) =>
    pattern.test(cleanBody),
  );

  if (!urlMatches && !textMatches) {
    return { inQueue: false, isCaptcha: false };
  }

  const informative = lines.filter((line) =>
    /\b(position|ahead of you|in line|estimated wait|wait(?:ing)? time|up to about|minute|second|opens at|countdown|your turn|in (?:the )?(?:virtual )?queue|waiting room|do not refresh|don['’]t refresh)\b/i.test(
      line,
    ),
  );
  const picked: string[] = [];
  for (const line of informative) {
    if (
      !picked.some(
        (existing) => existing.includes(line) || line.includes(existing),
      )
    ) {
      picked.push(line);
      if (picked.length === 2) break;
    }
  }
  const queueStatus = truncateQueueStatus(
    picked.join(" · ") ||
      "In Cineplex virtual queue (holding place without refreshing)",
  );
  return { inQueue: true, isCaptcha: false, queueStatus };
}

export async function detectWaitingRoom(
  page: Page,
  wasInQueue = false,
): Promise<WaitingRoomDetection> {
  if (page.isClosed()) {
    return { inQueue: false, isCaptcha: false };
  }
  try {
    const url = page.url();
    const snapshot = await page.evaluate((seatSelector) => {
      const isVisible = (el: Element | null): boolean => {
        if (!el || !(el instanceof HTMLElement)) return false;
        const style = window.getComputedStyle(el);
        if (
          style.display === "none" ||
          style.visibility === "hidden" ||
          Number(style.opacity) === 0
        ) {
          return false;
        }
        const rect = el.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      };
      const textOf = (selector: string): string | undefined => {
        const el = document.querySelector(selector);
        if (!el || !isVisible(el)) return undefined;
        const t = (el.textContent || "").replace(/\s+/g, " ").trim();
        return t || undefined;
      };

      const turnstileWr = document.querySelector(
        '[data-testid="waiting-room-turnstile"]',
      );
      const turnstileInputs = Array.from(
        document.querySelectorAll<HTMLInputElement>(
          'input[name="cf-turnstile-response"]',
        ),
      );
      const hasUnresolvedTurnstile = turnstileInputs.some(
        (input) => !input.value.trim(),
      );
      const captchaEl = Array.from(
        document.querySelectorAll(
          'iframe[src*="challenges.cloudflare.com"], iframe[src*="recaptcha"], iframe[src*="hcaptcha"], [data-sitekey], [aria-label*="Quick check that you are a person" i]',
        ),
      ).find((el) => isVisible(el));
      const hasCaptcha =
        isVisible(turnstileWr) || hasUnresolvedTurnstile || Boolean(captchaEl);

      const wrMain = document.querySelector('[data-testid="waiting-room"]');
      const wrHolding = document.querySelector(
        '[data-testid="waiting-room-holding"]',
      );
      const wrChecking = document.querySelector(
        '[data-testid="waiting-room-checking"]',
      );
      const wrRefused = document.querySelector(
        '[data-testid="waiting-room-refused"]',
      );
      const wrGeneric = document.querySelector(
        "[data-queue-position], [data-waiting-room], #MainPart_lbUsersInLineAheadOfYou",
      );

      let waitingRoomKind:
        | "checking"
        | "holding"
        | "queue"
        | "refused"
        | undefined;
      if (isVisible(wrMain)) waitingRoomKind = "queue";
      else if (isVisible(wrHolding)) waitingRoomKind = "holding";
      else if (isVisible(wrChecking)) waitingRoomKind = "checking";
      else if (isVisible(wrRefused)) waitingRoomKind = "refused";
      else if (isVisible(wrGeneric)) waitingRoomKind = "queue";

      const hasSeats = Array.from(document.querySelectorAll(seatSelector)).some(
        (el) => isVisible(el),
      );

      let hasQueueSessionStorage = false;
      try {
        for (let i = 0; i < window.sessionStorage.length; i++) {
          const k = window.sessionStorage.key(i);
          if (k && /queue|waiting.?room|admission/i.test(k)) {
            const val = window.sessionStorage.getItem(k);
            if (val && val.trim().length > 0) {
              hasQueueSessionStorage = true;
              break;
            }
          }
        }
      } catch {
        // Ignore cross-origin / restricted sessionStorage access.
      }

      const waitingRoomPosition =
        textOf('[data-testid="waiting-room-position"]') ||
        textOf("[data-queue-position]") ||
        textOf("#MainPart_lbUsersInLineAheadOfYou");
      const waitingRoomCountdown = textOf(
        '[data-testid="waiting-room-countdown"]',
      );
      const waitingRoomOpensAt = textOf(
        '[data-testid="waiting-room-opens-at"]',
      );
      const waitingRoomNotice = textOf('[data-testid="waiting-room-notice"]');
      const bodyText = (document.body?.innerText || "").slice(0, 4000);

      return {
        hasCaptcha,
        hasSeats,
        hasWaitingRoomTestId: Boolean(waitingRoomKind),
        hasQueueSessionStorage,
        waitingRoomKind,
        waitingRoomPosition,
        waitingRoomCountdown,
        waitingRoomOpensAt,
        waitingRoomNotice,
        bodyText,
      };
    }, SEAT_DOM_SELECTOR);

    return classifyWaitingRoom(url, snapshot.bodyText, snapshot);
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    if (
      wasInQueue &&
      /Execution context was destroyed|Cannot find context|Frame was detached|navigation/i.test(
        msg,
      )
    ) {
      return { inQueue: true, isCaptcha: false, navigating: true };
    }
    return { inQueue: false, isCaptcha: false };
  }
}

type SettleOutcome = "seats" | "queue" | "captcha" | "navigated" | "timeout";

/**
 * In-page MutationObserver that settles in <1-3ms the exact moment a freshly
 * loaded show page mounts EITHER seats, Star Cineplex's async TenantWaitingRoom
 * (which probes GET /api/queue/<id>/active for up to ~3s), queue sessionStorage,
 * or a Turnstile/CAPTCHA challenge — closing the queue-probe reload race.
 */
async function observeInitialPageSettle(
  page: Page,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<SettleOutcome> {
  if (page.isClosed()) return "timeout";
  signal.throwIfAborted();
  const evalPromise = page
    .evaluate(
      ({ seatSelector, wrSelector, maxMs }) =>
        new Promise<"seats" | "queue" | "captcha" | "timeout">((resolve) => {
          const isVisible = (el: Element | null): boolean => {
            if (!el || !(el instanceof HTMLElement)) return false;
            const style = window.getComputedStyle(el);
            if (
              style.display === "none" ||
              style.visibility === "hidden" ||
              Number(style.opacity) === 0
            ) {
              return false;
            }
            const rect = el.getBoundingClientRect();
            return rect.width > 0 && rect.height > 0;
          };
          const hasQueueStorage = (): boolean => {
            try {
              for (let i = 0; i < window.sessionStorage.length; i++) {
                const k = window.sessionStorage.key(i);
                if (k && /queue|waiting.?room|admission/i.test(k)) {
                  const val = window.sessionStorage.getItem(k);
                  if (val && val.trim().length > 0) return true;
                }
              }
            } catch {
              /* ignore */
            }
            return false;
          };
          const check = (): "seats" | "queue" | "captcha" | undefined => {
            const turnstile = document.querySelector(
              '[data-testid="waiting-room-turnstile"]',
            );
            const captchaEl = Array.from(
              document.querySelectorAll(
                'iframe[src*="challenges.cloudflare.com"], iframe[src*="recaptcha"], iframe[src*="hcaptcha"], [data-sitekey], [aria-label*="Quick check that you are a person" i]',
              ),
            ).find((el) => isVisible(el));
            const unresolvedTurnstile = Array.from(
              document.querySelectorAll<HTMLInputElement>(
                'input[name="cf-turnstile-response"]',
              ),
            ).some((input) => !input.value.trim());
            const bodyText = (document.body?.innerText || "").slice(0, 2000);
            if (
              isVisible(turnstile) ||
              unresolvedTurnstile ||
              Boolean(captchaEl) ||
              /\b(verify you are human|quick check that you are a person|complete the security check)\b/i.test(
                bodyText,
              )
            ) {
              return "captcha";
            }
            const hasWr = Array.from(
              document.querySelectorAll(wrSelector),
            ).some((el) => isVisible(el));
            if (hasWr) return "queue";
            const hasSeats = Array.from(
              document.querySelectorAll(seatSelector),
            ).some((el) => isVisible(el));
            if (hasSeats) return "seats";
            if (
              hasQueueStorage() ||
              /\b(you are (?:now )?in (?:the )?(?:virtual )?(?:queue|line|waiting room)|waiting room|virtual queue|time until the sale opens|checking admission|entering (?:the )?queue|holding your place)\b/i.test(
                bodyText,
              )
            ) {
              return "queue";
            }
            return undefined;
          };

          const immediate = check();
          if (immediate) {
            resolve(immediate);
            return;
          }

          let done = false;
          const cancelKey = "__cinebotCancelSettle";
          const win = window as unknown as Record<string, (() => void) | undefined>;
          const finish = (
            outcome: "seats" | "queue" | "captcha" | "timeout",
          ) => {
            if (done) return;
            done = true;
            observer.disconnect();
            clearTimeout(timer);
            clearInterval(storagePoll);
            if (win[cancelKey] === cancel) delete win[cancelKey];
            resolve(outcome);
          };
          const cancel = () => finish("timeout");
          win[cancelKey]?.();
          win[cancelKey] = cancel;

          const observer = new MutationObserver(() => {
            const found = check();
            if (found) finish(found);
          });
          observer.observe(document.documentElement, {
            childList: true,
            subtree: true,
            attributes: true,
          });
          // Light 150ms fallback inside the page catches sessionStorage-only writes without DOM mutation.
          const storagePoll = window.setInterval(() => {
            const found = check();
            if (found) finish(found);
          }, 150);
          const timer = window.setTimeout(() => finish("timeout"), maxMs);
        }),
      {
        seatSelector: SEAT_DOM_SELECTOR,
        wrSelector: WAITING_ROOM_SELECTOR,
        maxMs: timeoutMs,
      },
    )
    .catch((error): SettleOutcome => {
      const msg = error instanceof Error ? error.message : String(error);
      if (
        /Execution context was destroyed|Cannot find context|Frame was detached|navigation/i.test(
          msg,
        )
      ) {
        return "navigated";
      }
      return "timeout";
    });

  return new Promise<SettleOutcome>((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    const onAbort = () => {
      if (!page.isClosed()) {
        void page
          .evaluate(() => {
            const win = window as unknown as Record<
              string,
              (() => void) | undefined
            >;
            win.__cinebotCancelSettle?.();
          })
          .catch(() => {});
      }
      reject(signal.reason);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    evalPromise.then(
      (res) => {
        signal.removeEventListener("abort", onAbort);
        resolve(res);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

type QueueSliceEvent =
  | "admitted"
  | "captcha"
  | "status"
  | "exited"
  | "navigated"
  | "tick";

/**
 * In-page MutationObserver slice for zero-refresh queue waiting.
 * Resolves in <1-3ms the exact moment seats mount & waiting-room unmounts,
 * Turnstile appears, or queue position text updates; cycles on sliceMs purely
 * to check AbortSignal and emit periodic liveness.
 */
async function observeQueueMutationSlice(
  page: Page,
  sliceMs: number,
  lastStatusFingerprint: string,
  signal: AbortSignal,
): Promise<QueueSliceEvent> {
  if (page.isClosed()) return "exited";
  signal.throwIfAborted();
  const evalPromise = page
    .evaluate(
      ({ seatSelector, wrSelector, maxMs, prevStatus }) =>
        new Promise<QueueSliceEvent>((resolve) => {
          const isVisible = (el: Element | null): boolean => {
            if (!el || !(el instanceof HTMLElement)) return false;
            const style = window.getComputedStyle(el);
            if (
              style.display === "none" ||
              style.visibility === "hidden" ||
              Number(style.opacity) === 0
            ) {
              return false;
            }
            const rect = el.getBoundingClientRect();
            return rect.width > 0 && rect.height > 0;
          };
          const textOf = (selector: string): string => {
            const el = document.querySelector(selector);
            if (!el || !isVisible(el)) return "";
            return (el.textContent || "").replace(/\s+/g, " ").trim();
          };
          const inspect = (): QueueSliceEvent | undefined => {
            const turnstile = document.querySelector(
              '[data-testid="waiting-room-turnstile"]',
            );
            const captchaEl = Array.from(
              document.querySelectorAll(
                'iframe[src*="challenges.cloudflare.com"], iframe[src*="recaptcha"], iframe[src*="hcaptcha"], [data-sitekey], [aria-label*="Quick check that you are a person" i]',
              ),
            ).find((el) => isVisible(el));
            const unresolvedTurnstile = Array.from(
              document.querySelectorAll<HTMLInputElement>(
                'input[name="cf-turnstile-response"]',
              ),
            ).some((input) => !input.value.trim());
            const bodyText = (document.body?.innerText || "").slice(0, 2000);
            if (
              isVisible(turnstile) ||
              unresolvedTurnstile ||
              Boolean(captchaEl) ||
              /\b(verify you are human|quick check that you are a person|complete the security check)\b/i.test(
                bodyText,
              )
            ) {
              return "captcha";
            }

            const hasWr = Array.from(
              document.querySelectorAll(wrSelector),
            ).some((el) => isVisible(el));
            const hasSeats = Array.from(
              document.querySelectorAll(seatSelector),
            ).some((el) => isVisible(el));

            if (hasSeats && !hasWr) {
              return "admitted";
            }

            if (hasWr) {
              const fp = [
                textOf('[data-testid="waiting-room-position"]'),
                textOf('[data-testid="waiting-room-countdown"]'),
                textOf('[data-testid="waiting-room-opens-at"]'),
                textOf('[data-testid="waiting-room-notice"]'),
              ].join("|");
              if (fp && fp !== prevStatus) {
                return "status";
              }
              return undefined;
            }

            // No waiting-room testid and no seats yet: check URL/text/sessionStorage.
            const urlQueue =
              /(?:^|\/)(?:queue|waiting-?room|wait-?room|virtual-?queue|lineup|lobby)(?:\/|\?|$)/i.test(
                window.location.pathname,
              ) ||
              /(?:^|\.)queue-it\.net$|^(?:queue|waitingroom|waitroom)\./i.test(
                window.location.hostname,
              );
            const textQueue =
              /\b(you are (?:now )?in (?:the )?(?:virtual )?(?:queue|line|waiting room)|waiting room|virtual queue|queue position|estimated wait|time until the sale opens|checking admission|holding your place)\b/i.test(
                bodyText,
              );
            let storageQueue = false;
            try {
              for (let i = 0; i < window.sessionStorage.length; i++) {
                const k = window.sessionStorage.key(i);
                if (k && /queue|waiting.?room|admission/i.test(k)) {
                  const v = window.sessionStorage.getItem(k);
                  if (v && v.trim().length > 0) {
                    storageQueue = true;
                    break;
                  }
                }
              }
            } catch {
              /* ignore */
            }
            if (!urlQueue && !textQueue && !storageQueue) {
              return "exited";
            }
            return undefined;
          };

          const immediate = inspect();
          if (immediate) {
            resolve(immediate);
            return;
          }

          let done = false;
          const cancelKey = "__cinebotCancelQueueSlice";
          const win = window as unknown as Record<string, (() => void) | undefined>;
          const finish = (ev: QueueSliceEvent) => {
            if (done) return;
            done = true;
            observer.disconnect();
            clearTimeout(timer);
            if (win[cancelKey] === cancel) delete win[cancelKey];
            resolve(ev);
          };
          const cancel = () => finish("tick");
          win[cancelKey]?.();
          win[cancelKey] = cancel;

          const observer = new MutationObserver(() => {
            const ev = inspect();
            if (ev) finish(ev);
          });
          observer.observe(document.documentElement, {
            childList: true,
            subtree: true,
            attributes: true,
          });
          const timer = window.setTimeout(() => finish("tick"), maxMs);
        }),
      {
        seatSelector: SEAT_DOM_SELECTOR,
        wrSelector: WAITING_ROOM_SELECTOR,
        maxMs: sliceMs,
        prevStatus: lastStatusFingerprint,
      },
    )
    .catch((error): QueueSliceEvent => {
      const msg = error instanceof Error ? error.message : String(error);
      if (
        /Execution context was destroyed|Cannot find context|Frame was detached|navigation/i.test(
          msg,
        )
      ) {
        return "navigated";
      }
      return "tick";
    });

  return new Promise<QueueSliceEvent>((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    const onAbort = () => {
      if (!page.isClosed()) {
        void page
          .evaluate(() => {
            const win = window as unknown as Record<
              string,
              (() => void) | undefined
            >;
            win.__cinebotCancelQueueSlice?.();
          })
          .catch(() => {});
      }
      reject(signal.reason);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    evalPromise.then(
      (res) => {
        signal.removeEventListener("abort", onAbort);
        resolve(res);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

const SEAT_CONFLICT_PATTERN =
  /\b(seat.*(booked|taken|unavailable|reserved|locked|sold)|already\s+(booked|taken|reserved|sold)|no longer available|selection\s+(expired|failed))\b/i;

const SEAT_LIMIT_PATTERN =
  /\b(max(?:imum)?\s*(?:of\s*)?\d+\s*seats?|up\s+to\s+\d+\s*seats?|seat\s+limit|limit\s+of\s+\d+\s*seats?|cannot\s+select\s+more\s+than\s+\d+)\b/i;

export function allowedBookingUrl(raw: string): string {
  const url = new URL(raw);
  const hosts = [
    "kichole.com",
    "starcineplex.com",
    "cineplexbd.com",
    "cineplex.com.bd",
  ];
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    !hosts.some(
      (host) => url.hostname === host || url.hostname.endsWith(`.${host}`),
    )
  )
    throw new Error("Unsupported cinema booking URL.");
  return url.href;
}

export function isSandboxBookingUrl(raw: string): boolean {
  try {
    const url = new URL(raw);
    return (
      url.protocol === "http:" &&
      !url.username &&
      !url.password &&
      url.hostname === "127.0.0.1" &&
      url.pathname.startsWith("/demo-cinema/")
    );
  } catch {
    return false;
  }
}

export function isSandboxCheckoutUrl(raw: string): boolean {
  if (!isSandboxBookingUrl(raw)) return false;
  try {
    return /^\/demo-cinema\/checkout(\/|\?|$)/i.test(new URL(raw).pathname);
  } catch {
    return false;
  }
}

export function allowedBookingUrlForSource(
  raw: string,
  source?: TaskInput["source"],
): string {
  if (source === "sandbox") {
    if (!isSandboxBookingUrl(raw))
      throw new Error("Unsupported demo sandbox booking URL.");
    return new URL(raw).href;
  }
  return allowedBookingUrl(raw);
}

function normalizeTargetSeats(input: TaskInput): string[] {
  const raw = input.targetSeats;
  if (!Array.isArray(raw) || !raw.length) return [];
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const label = normalizeSeatLabel(item);
    if (label && !seen.has(label)) {
      seen.add(label);
      normalized.push(label);
    }
  }
  return normalized;
}

function isCheckoutOrPaymentUrl(raw: string): boolean {
  try {
    if (isPaymentGatewayUrl(raw)) return true;
    const parsed = new URL(raw);
    return /\/(checkout|payment)(\/|\?|$)/i.test(parsed.pathname);
  } catch {
    return false;
  }
}

export function sameTargetPage(current: string, target: string): boolean {
  try {
    const a = new URL(current);
    const b = new URL(target);
    if (
      a.origin === b.origin &&
      a.pathname === b.pathname &&
      a.search === b.search
    ) {
      return true;
    }
    // Live Star Cineplex redirects kichole.com/shows/<id>/seats?tenant=star-cineplex
    // to starcineplex.com/shows/<id>/seats; treat same show across allowed cinema hosts
    // as the same target page so refreshPage() uses direct page.reload() instead of re-redirecting.
    if (isCinemaUrl(current) && isCinemaUrl(target)) {
      const currentShow = extractShowIdFromUrl(current);
      const targetShow = extractShowIdFromUrl(target);
      if (currentShow && targetShow && currentShow === targetShow) {
        return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

function extractShowIdFromUrl(raw: string): string | undefined {
  try {
    const match = new URL(raw).pathname.match(/\/shows\/([^/]+)\/seats/i);
    return match ? decodeURIComponent(match[1]) : undefined;
  } catch {
    return undefined;
  }
}

function abortableDelay(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function cleanTransientError(error: unknown): string {
  const first = (error instanceof Error ? error.message : String(error))
    .split("\n")[0]
    .trim();
  return first.slice(0, 220) || "Transient browser refresh error.";
}

type LiveSeat = ReturnType<typeof readLiveSeats>[number];

export class BrowserDriver implements BrowserPort {
  private context?: BrowserContext;
  private launching?: Promise<BrowserContext>;
  private pages = new Map<string, Page>();
  private watchPages = new Map<string, Page>();
  private paymentKeys = new Set<string>();
  private selections = new Map<string, { input: string; labels: string[] }>();
  private watchLoginAttempts = new Map<string, LoginAttempt>();
  private refreshInFlight = new Map<
    string,
    { promise: Promise<PageRefreshResult>; url: string; signal: AbortSignal }
  >();
  private bookingQueue: Promise<unknown> = Promise.resolve();
  private disconnectListeners = new Set<() => void>();
  private statusListeners = new Set<() => void>();
  private attachedPages = new WeakSet<Page>();
  private attachedContexts = new WeakSet<BrowserContext>();
  private queuedPages = new WeakSet<Page>();
  private queueAdmittedPages = new WeakSet<Page>();
  private connectionUnsubscribe?: () => void;
  private connectionConnectUnsubscribe?: () => void;
  private readonly queueWaitTimeoutMs: number;
  private readonly queuePollIntervalMs: number;

  constructor(
    private profilePath: string,
    private headless = false,
    private options: {
      connection?: BrowserConnection;
      credentials?: CredentialStore;
      queueWaitTimeoutMs?: number;
      queuePollIntervalMs?: number;
    } = {},
  ) {
    this.queueWaitTimeoutMs = options.queueWaitTimeoutMs ?? 60 * 60_000;
    this.queuePollIntervalMs = options.queuePollIntervalMs ?? 300;
    this.attachConnectionListeners();
  }

  private attachConnectionListeners() {
    this.connectionUnsubscribe?.();
    this.connectionUnsubscribe = undefined;
    this.connectionConnectUnsubscribe?.();
    this.connectionConnectUnsubscribe = undefined;
    if (this.options.connection?.onDisconnect) {
      this.connectionUnsubscribe = this.options.connection.onDisconnect(() => {
        this.handleContextDisconnected(this.context);
      });
    }
    if (this.options.connection?.onConnect) {
      this.connectionConnectUnsubscribe = this.options.connection.onConnect(
        (context) => {
          this.adoptContext(context);
        },
      );
    }
  }

  private adoptContext(context: BrowserContext) {
    const changed = this.context !== context;
    this.context = context;
    if (!this.attachedContexts.has(context)) {
      this.attachedContexts.add(context);
      context.on?.("close", () => {
        this.handleContextDisconnected(context);
      });
      context.browser?.()?.once?.("disconnected", () => {
        this.handleContextDisconnected(context);
      });
    }
    if (changed) {
      this.emitStatusChange();
    }
  }

  onDisconnect(listener: () => void): () => void {
    this.disconnectListeners.add(listener);
    return () => {
      this.disconnectListeners.delete(listener);
    };
  }

  onStatusChange(listener: () => void): () => void {
    this.statusListeners.add(listener);
    return () => {
      this.statusListeners.delete(listener);
    };
  }

  private emitStatusChange() {
    for (const listener of this.statusListeners) {
      try {
        listener();
      } catch {
        /* ignore subscriber errors */
      }
    }
  }

  private emitDisconnect() {
    for (const listener of this.disconnectListeners) {
      try {
        listener();
      } catch {
        /* ignore subscriber errors */
      }
    }
    this.emitStatusChange();
  }

  private handleContextDisconnected(context?: BrowserContext) {
    if (!context || this.context !== context) return;
    this.context = undefined;
    this.pages.clear();
    this.watchPages.clear();
    this.paymentKeys.clear();
    this.selections.clear();
    this.watchLoginAttempts.clear();
    this.emitDisconnect();
  }

  /**
   * Closes a page safely. In regular/external Chrome mode, never close the very last
   * open tab (closing the last tab exits Chrome on Windows and drops the CDP session);
   * navigate it to about:blank instead so Chrome stays alive with CDP listening.
   */
  private async safeClosePage(page: Page) {
    if (page.isClosed()) return;
    this.queuedPages.delete(page);
    this.queueAdmittedPages.delete(page);
    if (this.options.connection && this.context) {
      const openPages = this.context
        .pages()
        .filter((candidate) => !candidate.isClosed());
      if (openPages.length <= 1) {
        await page
          .goto("about:blank", { timeout: 2000, waitUntil: "commit" })
          .catch(() => {});
        return;
      }
    }
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        page.close().catch(() => {}),
        new Promise<void>((resolve) => {
          timeoutId = setTimeout(resolve, 2000);
          timeoutId.unref?.();
        }),
      ]);
    } finally {
      if (timeoutId) clearTimeout(timeoutId);
    }
  }

  private preparePage(page: Page) {
    if (this.attachedPages.has(page)) return;
    this.attachedPages.add(page);
    page.on?.("dialog", (dialog) => {
      void dialog.dismiss().catch(() => {});
    });
    page.on?.("close", () => {
      for (const [key, tracked] of this.pages) {
        if (tracked === page) {
          this.pages.delete(key);
          this.selections.delete(key);
          this.paymentKeys.delete(key);
        }
      }
      for (const [taskId, tracked] of this.watchPages) {
        if (tracked === page) {
          this.watchPages.delete(taskId);
          this.watchLoginAttempts.delete(taskId);
        }
      }
    });
  }

  status(): BrowserStatus {
    if (!this.context && this.options.connection?.isConnected()) {
      const liveContext = this.options.connection.currentContext?.();
      if (liveContext) {
        this.adoptContext(liveContext);
      }
    }
    const browserConnected = this.context?.browser?.()?.isConnected() ?? true;
    const connectionAlive = this.options.connection
      ? this.options.connection.isConnected()
      : true;
    const connected = !!this.context && browserConnected && connectionAlive;
    return {
      connected,
      pages: connected ? this.context?.pages().length || 0 : 0,
      headless: this.headless,
      mode: this.options.connection ? "regular" : "persistent",
    };
  }

  private async ensureContext(
    connectOnly = false,
    signal?: AbortSignal,
  ): Promise<BrowserContext> {
    signal?.throwIfAborted();
    if (this.context) {
      const browser = this.context.browser?.();
      if (!browser || browser.isConnected()) return this.context;
      this.handleContextDisconnected(this.context);
    }
    if (this.launching) {
      if (!signal) return this.launching;
      return new Promise<BrowserContext>((resolvePromise, rejectPromise) => {
        if (signal.aborted) {
          rejectPromise(signal.reason);
          return;
        }
        const onAbort = () => rejectPromise(signal.reason);
        signal.addEventListener("abort", onAbort, { once: true });
        this.launching!.then(
          (ctx) => {
            signal.removeEventListener("abort", onAbort);
            resolvePromise(ctx);
          },
          (err) => {
            signal.removeEventListener("abort", onAbort);
            rejectPromise(err);
          },
        );
      });
    }
    const launching = (async () => {
      await mkdir(this.profilePath, { recursive: true });
      const context = this.options.connection
        ? await (connectOnly
            ? this.options.connection.connect(signal)
            : this.options.connection.openRegular(signal))
        : await chromium.launchPersistentContext(this.profilePath, {
            headless: this.headless,
            viewport: null,
          });
      this.attachConnectionListeners();
      this.adoptContext(context);
      return context;
    })();
    this.launching = launching;
    try {
      if (!signal) return await launching;
      return await new Promise<BrowserContext>((resolvePromise, rejectPromise) => {
        if (signal.aborted) {
          rejectPromise(signal.reason);
          return;
        }
        const onAbort = () => rejectPromise(signal.reason);
        signal.addEventListener("abort", onAbort, { once: true });
        launching.then(
          (ctx) => {
            signal.removeEventListener("abort", onAbort);
            resolvePromise(ctx);
          },
          (err) => {
            signal.removeEventListener("abort", onAbort);
            rejectPromise(err);
          },
        );
      });
    } finally {
      if (this.launching === launching) this.launching = undefined;
    }
  }

  private async raiseWindow(page: Page) {
    await page.bringToFront().catch(() => {});
    if (this.headless) return;
    try {
      const cdp = await page.context().newCDPSession(page);
      const { windowId } = (await cdp.send("Browser.getWindowForTarget")) as {
        windowId: number;
      };
      await cdp
        .send("Browser.setWindowBounds", {
          windowId,
          bounds: { windowState: "normal" },
        })
        .catch(() => {});
      await cdp.detach().catch(() => {});
    } catch {}
    await page.bringToFront().catch(() => {});
  }

  async openSession(connectOnly = false) {
    const context = await this.ensureContext(connectOnly);
    let page = context.pages().find((p) => isCinemaUrl(p.url()));
    if (!page) {
      page = await context.newPage();
      this.preparePage(page);
      try {
        await page.goto("https://kichole.com/?tenant=star-cineplex", {
          waitUntil: "domcontentloaded",
          timeout: 30_000,
        });
      } catch (error) {
        await this.safeClosePage(page);
        throw error;
      }
    } else {
      this.preparePage(page);
    }
    await this.raiseWindow(page);
  }

  private isPageOwnedByOtherTask(page: Page, taskId: string): boolean {
    for (const [key, tracked] of this.pages) {
      if (tracked === page && !key.startsWith(`${taskId}:`)) return true;
    }
    for (const [ownerId, tracked] of this.watchPages) {
      if (tracked === page && ownerId !== taskId) return true;
    }
    return false;
  }

  private markPaymentPage(
    taskId: string,
    key: string,
    page: Page,
    previousPage?: Page,
  ) {
    this.preparePage(page);
    this.pages.set(key, page);
    this.paymentKeys.add(key);
    const watched = this.watchPages.get(taskId);
    if (watched && (watched === page || watched === previousPage)) {
      this.watchPages.delete(taskId);
      this.watchLoginAttempts.delete(taskId);
    }
  }

  async focus(
    taskId: string,
    show: Showtime,
    source?: TaskInput["source"],
  ) {
    const key = `${taskId}:${show.id}`;
    let existing = this.pages.get(key);
    if (!existing || existing.isClosed()) {
      for (const paymentKey of this.paymentKeys) {
        if (!paymentKey.startsWith(`${taskId}:`)) continue;
        const candidate = this.pages.get(paymentKey);
        if (candidate && !candidate.isClosed()) {
          existing = candidate;
          break;
        }
      }
    }
    if (!existing || existing.isClosed()) {
      existing = this.watchPages.get(taskId);
    }
    if (existing && !existing.isClosed()) {
      await this.raiseWindow(existing);
      return;
    }
    const targetUrl = allowedBookingUrlForSource(show.bookingUrl, source);
    const context = await this.ensureContext();
    const opened = await context.newPage();
    this.preparePage(opened);
    this.pages.set(key, opened);
    try {
      await opened.goto(targetUrl, {
        waitUntil: "domcontentloaded",
        timeout: 30_000,
      });
    } catch (error) {
      this.pages.delete(key);
      await this.safeClosePage(opened);
      throw error;
    }
    await this.raiseWindow(opened);
  }

  refreshPage(
    taskId: string,
    targetUrl: string,
    input: TaskInput,
    signal: AbortSignal,
    options?: RefreshPageOptions,
  ): Promise<PageRefreshResult> {
    signal.throwIfAborted();
    const active = this.refreshInFlight.get(taskId);
    if (active && !active.signal.aborted && active.url === targetUrl) {
      return active.promise;
    }
    const run = this.performRefreshPage(
      taskId,
      targetUrl,
      input,
      signal,
      options,
    ).finally(() => {
      if (this.refreshInFlight.get(taskId)?.promise === run)
        this.refreshInFlight.delete(taskId);
    });
    this.refreshInFlight.set(taskId, { promise: run, url: targetUrl, signal });
    return run;
  }

  private async performRefreshPage(
    taskId: string,
    targetUrl: string,
    input: TaskInput,
    signal: AbortSignal,
    options?: RefreshPageOptions,
  ): Promise<PageRefreshResult> {
    const started = Date.now();
    const url = allowedBookingUrlForSource(targetUrl, input.source);
    const targetSeats = normalizeTargetSeats(input);
    const exactOnly = input.exactSeatsOnly === true;
    const showId = extractShowIdFromUrl(url);
    const showKey = showId ? `${taskId}:${showId}` : undefined;

    signal.throwIfAborted();
    const context = await this.ensureContext(false, signal);
    signal.throwIfAborted();

    let page =
      this.watchPages.get(taskId) ||
      (showKey ? this.pages.get(showKey) : undefined);

    // Never hijack or reload a page that already reached checkout/payment.
    if (
      page &&
      !page.isClosed() &&
      ((showKey && this.paymentKeys.has(showKey)) ||
        isCheckoutOrPaymentUrl(page.url()))
    ) {
      return {
        refreshedAt: new Date().toISOString(),
        latencyMs: Date.now() - started,
        url: page.url(),
        pageReady: true,
        dropDetected: false,
        availableSeatCount: 0,
        availableTargetSeats: [],
      };
    }

    let createdNewPage = false;
    if (!page || page.isClosed()) {
      const created = await context.newPage();
      if (signal.aborted) {
        await this.safeClosePage(created);
        signal.throwIfAborted();
      }
      page = created;
      createdNewPage = true;
      this.preparePage(page);
      this.watchPages.set(taskId, page);
      if (showKey && !this.pages.has(showKey)) this.pages.set(showKey, page);
    } else {
      this.preparePage(page);
      this.watchPages.set(taskId, page);
      if (showKey && !this.pages.has(showKey)) this.pages.set(showKey, page);
    }

    try {
      signal.throwIfAborted();
      const wasInQueue = this.queuedPages.has(page);
      const previousUrl = page.url();
      let skipNavigation = wasInQueue;

      // ZERO-REFRESH QUEUE GUARD: inspect an existing tab BEFORE ever calling reload() or goto().
      // Reloading Star Cineplex's TenantWaitingRoom triggers POST /queue/<id>/leave and bumps queue number.
      if (!createdNewPage) {
        let preCheck = await detectWaitingRoom(page, wasInQueue);
        signal.throwIfAborted();
        if (preCheck.isCaptcha) {
          return {
            refreshedAt: new Date().toISOString(),
            latencyMs: Date.now() - started,
            url: page.url(),
            pageReady: false,
            dropDetected: false,
            reloaded: false,
            availableSeatCount: 0,
            availableTargetSeats: [],
            requiresUserAttention: true,
            warning:
              "Complete the cinema verification challenge in your browser without refreshing your queue tab to resume.",
          };
        }
        if (preCheck.inQueue) {
          this.queuedPages.add(page);
          // Optional fast in-page MutationObserver slice when called from runner's queue fast-path:
          // reacts in <1-3ms the exact microsecond seats mount and waiting-room unmounts!
          const sliceMs = options?.queueWaitSliceMs ?? 0;
          if (sliceMs > 0) {
            const ev = await observeQueueMutationSlice(
              page,
              sliceMs,
              preCheck.queueStatus || "",
              signal,
            );
            signal.throwIfAborted();
            if (ev === "admitted" || ev === "exited" || ev === "navigated" || ev === "captcha") {
              preCheck = await detectWaitingRoom(page, true);
              signal.throwIfAborted();
              if (preCheck.isCaptcha) {
                return {
                  refreshedAt: new Date().toISOString(),
                  latencyMs: Date.now() - started,
                  url: page.url(),
                  pageReady: false,
                  dropDetected: false,
                  reloaded: false,
                  availableSeatCount: 0,
                  availableTargetSeats: [],
                  requiresUserAttention: true,
                  warning:
                    "Complete the cinema verification challenge in your browser without refreshing your queue tab to resume.",
                };
              }
            } else if (ev === "status") {
              preCheck = await detectWaitingRoom(page, true);
              signal.throwIfAborted();
            }
          }
          if (preCheck.inQueue) {
            return {
              refreshedAt: new Date().toISOString(),
              latencyMs: Date.now() - started,
              url: page.url(),
              pageReady: false,
              dropDetected: false,
              inQueue: true,
              queueStatus: preCheck.queueStatus,
              reloaded: false,
              availableSeatCount: 0,
              availableTargetSeats: [],
            };
          }
          // Admitted during the observer slice -> fall straight through with ZERO reload!
          skipNavigation = true;
        }
      }

      const didInitialLoad =
        !skipNavigation && (createdNewPage || !sameTargetPage(previousUrl, url));

      if (!skipNavigation && !this.queuedPages.has(page)) {
        signal.throwIfAborted();
        const navPromise = sameTargetPage(page.url(), url)
          ? page.reload({ waitUntil: "domcontentloaded", timeout: 8000 })
          : page.goto(url, { waitUntil: "domcontentloaded", timeout: 10_000 });
        navPromise.catch(() => {});
        const response = await new Promise<
          Awaited<typeof navPromise> | undefined
        >((resolve, reject) => {
          if (signal.aborted) {
            reject(signal.reason);
            return;
          }
          const onAbort = () => reject(signal.reason);
          signal.addEventListener("abort", onAbort, { once: true });
          navPromise.then(
            (res) => {
              signal.removeEventListener("abort", onAbort);
              resolve(res);
            },
            (err) => {
              signal.removeEventListener("abort", onAbort);
              reject(err);
            },
          );
        });
        signal.throwIfAborted();

        if (response && response.status() >= 500) {
          return {
            refreshedAt: new Date().toISOString(),
            latencyMs: Date.now() - started,
            url: page.url(),
            pageReady: false,
            dropDetected: false,
            reloaded: true,
            availableSeatCount: 0,
            availableTargetSeats: [],
            warning: `Cineplex page returned HTTP ${response.status()}. Retrying on next tick.`,
          };
        }
      }

      let queueCheck = await detectWaitingRoom(page, wasInQueue);
      signal.throwIfAborted();
      if (queueCheck.isCaptcha) {
        return {
          refreshedAt: new Date().toISOString(),
          latencyMs: Date.now() - started,
          url: page.url(),
          pageReady: false,
          dropDetected: false,
          reloaded: !skipNavigation,
          availableSeatCount: 0,
          availableTargetSeats: [],
          requiresUserAttention: true,
          warning:
            "Complete the cinema verification challenge in your browser without refreshing your queue tab to resume.",
        };
      }
      if (queueCheck.inQueue) {
        this.queuedPages.add(page);
        return {
          refreshedAt: new Date().toISOString(),
          latencyMs: Date.now() - started,
          url: page.url(),
          pageReady: false,
          dropDetected: false,
          inQueue: true,
          queueStatus: queueCheck.queueStatus,
          reloaded: !skipNavigation,
          availableSeatCount: 0,
          availableTargetSeats: [],
        };
      }

      // Close the async /api/queue/<id>/active race: on initial page load (up to 3000ms) or
      // right after queue admission (up to 2000ms), use an in-page MutationObserver that resolves
      // in <1-3ms as soon as seats, TenantWaitingRoom, queue sessionStorage, or Turnstile appear.
      let liveSeats = await page.evaluate(readLiveSeats).catch(() => []);
      if (!liveSeats.length) {
        const isLocalSandbox =
          input.source === "sandbox" || isSandboxBookingUrl(url);
        const settleTimeoutMs = isLocalSandbox
          ? skipNavigation
            ? 300
            : 0
          : didInitialLoad
            ? 3000
            : skipNavigation
              ? 2000
              : 150;
        const settled =
          settleTimeoutMs > 0
            ? await observeInitialPageSettle(page, settleTimeoutMs, signal)
            : "timeout";
        signal.throwIfAborted();
        if (settled === "captcha" || settled === "queue" || settled === "navigated") {
          queueCheck = await detectWaitingRoom(page, wasInQueue);
          signal.throwIfAborted();
          if (queueCheck.isCaptcha) {
            return {
              refreshedAt: new Date().toISOString(),
              latencyMs: Date.now() - started,
              url: page.url(),
              pageReady: false,
              dropDetected: false,
              reloaded: !skipNavigation,
              availableSeatCount: 0,
              availableTargetSeats: [],
              requiresUserAttention: true,
              warning:
                "Complete the cinema verification challenge in your browser without refreshing your queue tab to resume.",
            };
          }
          if (queueCheck.inQueue) {
            this.queuedPages.add(page);
            return {
              refreshedAt: new Date().toISOString(),
              latencyMs: Date.now() - started,
              url: page.url(),
              pageReady: false,
              dropDetected: false,
              inQueue: true,
              queueStatus: queueCheck.queueStatus,
              reloaded: !skipNavigation,
              availableSeatCount: 0,
              availableTargetSeats: [],
            };
          }
        }
        if (settled === "seats" || settled === "navigated") {
          liveSeats = await page.evaluate(readLiveSeats).catch(() => []);
        }
      }

      if (wasInQueue && (liveSeats.length > 0 || !queueCheck.inQueue)) {
        this.queuedPages.delete(page);
        this.queueAdmittedPages.add(page);
      }

      await dismissFloatingBanners(page);
      signal.throwIfAborted();

      if (input.source !== "sandbox") {
        const attempt = this.watchLoginAttempts.get(taskId) || {
          submitted: false,
        };
        this.watchLoginAttempts.set(taskId, attempt);
        const loginMessage = await handleCinemaLogin(
          page,
          this.options.credentials?.get(),
          attempt,
          signal,
        );
        if (loginMessage) {
          return {
            refreshedAt: new Date().toISOString(),
            latencyMs: Date.now() - started,
            url: page.url(),
            pageReady: false,
            dropDetected: false,
            reloaded: !skipNavigation,
            availableSeatCount: 0,
            availableTargetSeats: [],
            requiresUserAttention: true,
            warning: loginMessage,
          };
        }
      }

      if (!liveSeats.length) {
        liveSeats = await page.evaluate(readLiveSeats).catch(() => []);
      }

      const available = liveSeats.filter((s) => s.status === "available");
      const availableSet = new Set(available.map((s) => s.label));
      const availableTargetSeats = targetSeats.filter((label) =>
        availableSet.has(label),
      );
      const seatMeta = {
        cinemaId: "star-cineplex",
        movieId: input.targetMovieId || "live-movie",
        showtimeId: showId || "live-show",
        hallName: input.preferredHall || "Star Cineplex Hall",
        screenType: "standard",
      };
      const exactSelection =
        targetSeats.length > 0
          ? selectExactLiveSeats(
              liveSeats,
              targetSeats,
              input,
              seatMeta,
              false,
            )
          : [];
      const fallbackMatch =
        exactOnly || !available.length
          ? []
          : pickFallbackSeats(
              liveSeats,
              {
                id: seatMeta.showtimeId,
                movie: { id: seatMeta.movieId, title: input.movieName },
                cinema: { id: seatMeta.cinemaId, name: "Star Cineplex", location: "Dhaka" },
                hall: {
                  id: "live-hall",
                  name: seatMeta.hallName,
                  screenType: "standard",
                  capacity: liveSeats.length,
                },
                date: input.targetDate,
                time: input.preferredShowtime || "00:00",
                screenType: "standard",
                price: 0,
                currency: "BDT",
                availableSeats: available.length,
                totalSeats: liveSeats.length,
                bookingUrl: url,
              },
              input,
              new Set(),
              targetSeats,
            );
      const dropDetected = targetSeats.length
        ? exactOnly
          ? availableTargetSeats.length >= input.requiredSeats &&
            exactSelection.length === input.requiredSeats
          : (availableTargetSeats.length >= input.requiredSeats &&
              exactSelection.length === input.requiredSeats) ||
            fallbackMatch.length === input.requiredSeats
        : fallbackMatch.length === input.requiredSeats;

      return {
        refreshedAt: new Date().toISOString(),
        latencyMs: Date.now() - started,
        url: page.url(),
        pageReady: true,
        dropDetected,
        inQueue: false,
        reloaded: !skipNavigation,
        availableSeatCount: available.length,
        availableTargetSeats,
      };
    } catch (error) {
      if (signal.aborted) throw error;
      if (page.isClosed()) {
        if (this.watchPages.get(taskId) === page) this.watchPages.delete(taskId);
        if (showKey && this.pages.get(showKey) === page) this.pages.delete(showKey);
      }
      return {
        refreshedAt: new Date().toISOString(),
        latencyMs: Date.now() - started,
        url: page.isClosed() ? url : page.url(),
        pageReady: false,
        dropDetected: false,
        availableSeatCount: 0,
        availableTargetSeats: [],
        warning: cleanTransientError(error),
      };
    }
  }

  async reserve(
    taskId: string,
    show: Showtime,
    input: TaskInput,
    signal: AbortSignal,
    options?: ReserveOptions,
  ): Promise<BrowserHandoff> {
    signal.throwIfAborted();
    // Phase 1 (parallel across missions): open/reuse this mission's own tab, navigate,
    // wait passively through any virtual queue without refreshing, and wait for initial
    // DOM hydration OUTSIDE the global booking lock so concurrent missions can sit in
    // their own queue tabs in parallel without blocking each other.
    const prepared = await this.prepareReservationPage(
      taskId,
      show,
      input,
      signal,
      options,
    );
    if (prepared.earlyHandoff) {
      return prepared.earlyHandoff;
    }
    signal.throwIfAborted();

    // Phase 2 (serialized): seat clicking, login, checkout, and window focus stay strictly ordered.
    const prev = this.bookingQueue;
    let releaseQueue!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseQueue = resolve;
    });
    this.bookingQueue = prev.catch(() => {}).then(() => gate);

    const waitForTurn = new Promise<void>((resolve, reject) => {
      if (signal.aborted) {
        reject(signal.reason);
        return;
      }
      const onAbort = () => reject(signal.reason);
      signal.addEventListener("abort", onAbort, { once: true });
      prev
        .catch(() => {})
        .then(() => {
          signal.removeEventListener("abort", onAbort);
          if (signal.aborted) reject(signal.reason);
          else resolve();
        });
    });

    return waitForTurn.then(
      () =>
        this.performReservation(
          taskId,
          show,
          input,
          signal,
          prepared.page,
          Boolean(prepared.queueAdmitted),
        ).finally(() => {
          releaseQueue();
        }),
      (err) => {
        releaseQueue();
        throw err;
      },
    );
  }

  private async waitThroughQueue(
    page: Page,
    fallbackUrl: string,
    signal: AbortSignal,
    onQueueState?: (state: QueueStateUpdate) => void,
  ): Promise<{
    page?: Page;
    queueAdmitted?: boolean;
    earlyHandoff?: BrowserHandoff;
  }> {
    this.queuedPages.add(page);
    const started = Date.now();
    let lastStatus: string | undefined;

    while (!signal.aborted) {
      if (page.isClosed()) {
        this.queuedPages.delete(page);
        onQueueState?.({ inQueue: false, url: fallbackUrl });
        return {
          earlyHandoff: {
            status: "awaiting_user",
            message:
              "The cinema queue tab was closed before admission. Retry selection when ready.",
            url: fallbackUrl,
            selectedSeats: [],
            retryable: true,
            reason: "seat_map_not_ready",
          },
        };
      }

      const state = await detectWaitingRoom(page, true);
      signal.throwIfAborted();

      if (state.isCaptcha) {
        this.queuedPages.delete(page);
        onQueueState?.({ inQueue: false, url: page.url() });
        await this.raiseWindow(page);
        return {
          earlyHandoff: {
            status: "awaiting_user",
            message:
              "Complete the cinema verification challenge (Turnstile/CAPTCHA) in your browser without refreshing your queue tab, then retry.",
            url: page.url(),
            selectedSeats: [],
            reason: "captcha_required",
          },
        };
      }

      if (state.inQueue) {
        const nextStatus =
          state.queueStatus ||
          lastStatus ||
          "In Cineplex virtual queue (holding place without refreshing)";
        if (nextStatus !== lastStatus) {
          lastStatus = nextStatus;
          onQueueState?.({
            inQueue: true,
            queueStatus: nextStatus,
            url: page.url(),
          });
        }
        const elapsed = Date.now() - started;
        if (elapsed >= this.queueWaitTimeoutMs) {
          return {
            earlyHandoff: {
              status: "awaiting_user",
              message:
                "Still waiting in the Cineplex virtual queue. Leave the browser tab open without refreshing and click Select seats once admitted.",
              url: page.url(),
              selectedSeats: [],
              reason: "seat_map_not_ready",
            },
          };
        }
        // In-page MutationObserver resolves in <1-3ms the exact instant seats mount &
        // waiting-room unmounts (or Turnstile/position updates); cycles every <=1000ms
        // purely for AbortSignal/timeout housekeeping (zero reloads!).
        const sliceMs = Math.min(
          1000,
          Math.max(50, this.queueWaitTimeoutMs - elapsed),
        );
        const ev = await observeQueueMutationSlice(
          page,
          sliceMs,
          nextStatus,
          signal,
        );
        signal.throwIfAborted();
        if (ev === "admitted") {
          this.queuedPages.delete(page);
          this.queueAdmittedPages.add(page);
          onQueueState?.({ inQueue: false, url: page.url() });
          return { page, queueAdmitted: true };
        }
        if (ev === "navigated") {
          await page
            .waitForLoadState("domcontentloaded", { timeout: 5000 })
            .catch(() => {});
          signal.throwIfAborted();
        }
        continue;
      }

      // Queue exited / forwarded to seat map -> wait briefly for SPA seat hydration with ZERO reload!
      const alreadySeats = (await page.evaluate(readLiveSeats).catch(() => []))
        .length;
      if (!alreadySeats) {
        await observeInitialPageSettle(page, 3000, signal);
        signal.throwIfAborted();
      }

      const settled = await detectWaitingRoom(page, true);
      signal.throwIfAborted();
      if (settled.isCaptcha) {
        this.queuedPages.delete(page);
        onQueueState?.({ inQueue: false, url: page.url() });
        await this.raiseWindow(page);
        return {
          earlyHandoff: {
            status: "awaiting_user",
            message:
              "Complete the cinema verification challenge (Turnstile/CAPTCHA) in your browser without refreshing your queue tab, then retry.",
            url: page.url(),
            selectedSeats: [],
            reason: "captcha_required",
          },
        };
      }
      if (settled.inQueue) {
        // Multi-stage queue hop (e.g. holding room -> live queue) -> keep holding passively!
        continue;
      }

      this.queuedPages.delete(page);
      this.queueAdmittedPages.add(page);
      onQueueState?.({ inQueue: false, url: page.url() });
      return { page, queueAdmitted: true };
    }

    signal.throwIfAborted();
    return { page, queueAdmitted: true };
  }

  private async prepareReservationPage(
    taskId: string,
    show: Showtime,
    input: TaskInput,
    signal: AbortSignal,
    options?: ReserveOptions,
  ): Promise<{
    page?: Page;
    queueAdmitted?: boolean;
    earlyHandoff?: BrowserHandoff;
  }> {
    signal.throwIfAborted();
    const targetSeats = normalizeTargetSeats(input);
    const exactOnly = input.exactSeatsOnly === true;
    const url = allowedBookingUrlForSource(show.bookingUrl, input.source);
    const context = await this.ensureContext(false, signal);
    signal.throwIfAborted();

    const key = `${taskId}:${show.id}`;
    let page = this.pages.get(key);
    const previous = this.selections.get(key);

    // Let Phase 2 handle already-open checkout / payment gateway tabs under the lock.
    if (
      page &&
      !page.isClosed() &&
      (this.paymentKeys.has(key) ||
        isPaymentGatewayUrl(page.url()) ||
        (input.openPaymentGateway &&
          previous?.input === JSON.stringify(input) &&
          isCheckoutOrPaymentUrl(page.url())))
    ) {
      return { page };
    }

    // Reuse this mission's own pre-warmed or queued watch tab if not owned elsewhere.
    let createdNewPage = false;
    const watch = this.watchPages.get(taskId);
    if (!page || page.isClosed() || this.isPageOwnedByOtherTask(page, taskId)) {
      if (
        watch &&
        !watch.isClosed() &&
        !this.isPageOwnedByOtherTask(watch, taskId) &&
        !isCheckoutOrPaymentUrl(watch.url()) &&
        (watch.url().includes(`/shows/${show.id}/seats`) ||
          sameTargetPage(watch.url(), url) ||
          this.queuedPages.has(watch) ||
          this.queueAdmittedPages.has(watch))
      ) {
        page = watch;
        this.pages.set(key, page);
      } else {
        const created = await context.newPage();
        if (signal.aborted) {
          await this.safeClosePage(created);
          signal.throwIfAborted();
        }
        page = created;
        createdNewPage = true;
        this.pages.set(key, page);
      }
    }
    const isWatchPage = !!watch && page === watch;
    this.preparePage(page);

    signal.throwIfAborted();

    // ZERO-REFRESH QUEUE GUARD: if reusing an existing tab that is in a virtual queue
    // or was just admitted from a virtual queue, NEVER call page.goto() or page.reload()!
    if (!createdNewPage) {
      const existingQueue = await detectWaitingRoom(
        page,
        this.queuedPages.has(page),
      );
      signal.throwIfAborted();
      if (existingQueue.isCaptcha) {
        await this.raiseWindow(page);
        return {
          earlyHandoff: {
            status: "awaiting_user",
            message:
              "Complete the cinema verification challenge (Turnstile/CAPTCHA) in your browser without refreshing your queue tab, then retry.",
            url: page.url(),
            selectedSeats: [],
            reason: "captcha_required",
          },
        };
      }
      if (existingQueue.inQueue) {
        return this.waitThroughQueue(page, url, signal, options?.onQueueState);
      }
    }

    const wasAdmittedFromQueue = this.queueAdmittedPages.has(page);
    const isQueuedPage = this.queuedPages.has(page);
    const onTargetShow =
      page.url().includes(`/shows/${show.id}/seats`) ||
      sameTargetPage(page.url(), url);

    if (isQueuedPage) {
      return this.waitThroughQueue(page, url, signal, options?.onQueueState);
    }

    if (!onTargetShow && !wasAdmittedFromQueue) {
      await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30_000 });
    } else if (!wasAdmittedFromQueue) {
      let seatsVisible = await page
        .locator(SEAT_DOM_SELECTOR)
        .first()
        .isVisible()
        .catch(() => false);
      if (!seatsVisible) {
        seatsVisible =
          (await page.evaluate(readLiveSeats).catch(() => [])).length > 0;
      }
      const loginVisible = await page
        .locator(CHALLENGE_OR_LOGIN_SELECTOR)
        .first()
        .isVisible()
        .catch(() => false);
      const waitingRoomVisible = await page
        .locator(WAITING_ROOM_SELECTOR)
        .first()
        .isVisible()
        .catch(() => false);
      let needsReload = !seatsVisible && !loginVisible && !waitingRoomVisible;
      if (!needsReload && isWatchPage && seatsVisible) {
        // Reload once if the warmed tab still holds a pre-reopen DOM without available target/required seats.
        const cachedSeats = await page.evaluate(readLiveSeats).catch(() => []);
        const avail = cachedSeats.filter(
          (s) => s.status === "available" || s.selected,
        );
        const availSet = new Set(avail.map((s) => s.label));
        const availTargets = targetSeats.filter((l) => availSet.has(l));
        const cachedExact =
          targetSeats.length > 0
            ? selectExactLiveSeats(
                cachedSeats,
                targetSeats,
                input,
                {
                  cinemaId: show.cinema.id,
                  movieId: show.movie.id,
                  showtimeId: show.id,
                  hallName: show.hall.name,
                  screenType: show.screenType,
                },
                true,
              )
            : [];
        const readyInDom = targetSeats.length
          ? exactOnly
            ? availTargets.length >= input.requiredSeats &&
              cachedExact.length === input.requiredSeats
            : (availTargets.length >= input.requiredSeats &&
                cachedExact.length === input.requiredSeats) ||
              avail.length >= input.requiredSeats
          : avail.length >= input.requiredSeats;
        if (!readyInDom) needsReload = true;
      }
      if (needsReload) {
        signal.throwIfAborted();
        const reloadRes = await page
          .reload({ waitUntil: "domcontentloaded", timeout: 15_000 })
          .catch((err) => {
            if (signal.aborted) throw err;
            return undefined;
          });
        if (
          input.mode === "monitor" &&
          reloadRes &&
          reloadRes.status() >= 500
        ) {
          return {
            earlyHandoff: {
              status: "awaiting_user",
              message: `Cineplex seat page returned HTTP ${reloadRes.status()}. Retrying.`,
              url: page.url(),
              selectedSeats: [],
              retryable: true,
              reason: "seat_map_not_ready",
            },
          };
        }
      }
    }
    signal.throwIfAborted();

    // Check immediately if navigation landed in a virtual queue or CAPTCHA before waiting for seats.
    let postNavQueue = await detectWaitingRoom(page, this.queuedPages.has(page));
    signal.throwIfAborted();
    if (postNavQueue.isCaptcha) {
      await this.raiseWindow(page);
      return {
        earlyHandoff: {
          status: "awaiting_user",
          message:
            "Complete the cinema verification challenge (Turnstile/CAPTCHA) in your browser without refreshing your queue tab, then retry.",
          url: page.url(),
          selectedSeats: [],
          reason: "captcha_required",
        },
      };
    }
    if (postNavQueue.inQueue) {
      return this.waitThroughQueue(page, url, signal, options?.onQueueState);
    }

    // Opportunistically wait in parallel for seats, async TenantWaitingRoom mount, or login/challenge prompt.
    const alreadySeats = (await page.evaluate(readLiveSeats).catch(() => []))
      .length;
    if (!alreadySeats) {
      await Promise.race([
        page
          .locator(SEAT_DOM_SELECTOR)
          .first()
          .waitFor({
            state: "visible",
            timeout: input.mode === "monitor" ? 2500 : 4000,
          })
          .catch(() => {}),
        page
          .locator(WAITING_ROOM_SELECTOR)
          .first()
          .waitFor({
            state: "visible",
            timeout: input.mode === "monitor" ? 2500 : 4000,
          })
          .catch(() => {}),
        page
          .locator(CHALLENGE_OR_LOGIN_SELECTOR)
          .first()
          .waitFor({ state: "visible", timeout: 2500 })
          .catch(() => {}),
      ]);
      signal.throwIfAborted();

      postNavQueue = await detectWaitingRoom(page, this.queuedPages.has(page));
      signal.throwIfAborted();
      if (postNavQueue.isCaptcha) {
        await this.raiseWindow(page);
        return {
          earlyHandoff: {
            status: "awaiting_user",
            message:
              "Complete the cinema verification challenge (Turnstile/CAPTCHA) in your browser without refreshing your queue tab, then retry.",
            url: page.url(),
            selectedSeats: [],
            reason: "captcha_required",
          },
        };
      }
      if (postNavQueue.inQueue) {
        return this.waitThroughQueue(page, url, signal, options?.onQueueState);
      }
    }
    if (wasAdmittedFromQueue) {
      this.queueAdmittedPages.delete(page);
    }
    return { page, queueAdmitted: wasAdmittedFromQueue };
  }

  private async performReservation(
    taskId: string,
    show: Showtime,
    input: TaskInput,
    signal: AbortSignal,
    preparedPage?: Page,
    queueAdmitted = false,
  ): Promise<BrowserHandoff> {
    signal.throwIfAborted();
    const targetSeats = normalizeTargetSeats(input);
    const exactOnly = input.exactSeatsOnly === true;
    const url = allowedBookingUrlForSource(show.bookingUrl, input.source);
    const context = await this.ensureContext(false, signal);
    signal.throwIfAborted();

    const key = `${taskId}:${show.id}`;
    let page =
      preparedPage && !preparedPage.isClosed()
        ? preparedPage
        : this.pages.get(key);
    const previous = this.selections.get(key);

    // Preserve an already-open individual payment gateway tab for this mission.
    if (
      page &&
      !page.isClosed() &&
      (this.paymentKeys.has(key) || isPaymentGatewayUrl(page.url())) &&
      (isPaymentGatewayUrl(page.url()) ||
        (input.source === "sandbox" && isSandboxCheckoutUrl(page.url())))
    ) {
      this.markPaymentPage(taskId, key, page);
      await this.raiseWindow(page);
      return {
        status: "awaiting_payment",
        message:
          input.source === "sandbox"
            ? "Demo seat selection was verified and the demo checkout page is open. Complete payment in your browser."
            : "Your verified seats are ready and the payment gateway is open. Complete payment in your browser.",
        url: page.url(),
        selectedSeats: previous ? [...previous.labels] : [],
      };
    }

    if (
      input.openPaymentGateway &&
      page &&
      !page.isClosed() &&
      previous?.input === JSON.stringify(input) &&
      isCheckoutOrPaymentUrl(page.url())
    ) {
      if (input.source === "sandbox" && isSandboxCheckoutUrl(page.url())) {
        this.markPaymentPage(taskId, key, page);
        await this.raiseWindow(page);
        return {
          status: "awaiting_payment",
          message:
            "Demo seat selection was verified and the demo checkout page is open. Complete payment in your browser.",
          url: page.url(),
          selectedSeats: [...previous.labels],
        };
      }
      return this.gatewayHandoff(taskId, key, page, previous.labels, signal);
    }

    if (!page || page.isClosed() || this.isPageOwnedByOtherTask(page, taskId)) {
      const created = await context.newPage();
      if (signal.aborted) {
        await this.safeClosePage(created);
        signal.throwIfAborted();
      }
      page = created;
      this.pages.set(key, page);
      this.preparePage(page);
      await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30_000 });
    } else {
      this.preparePage(page);
    }
    signal.throwIfAborted();

    const activePage = page;
    const userHandoff = async (
      message: string,
      selectedSeats: string[] = [],
      extra: { retryable?: boolean; reason?: HandoffReason } = {},
    ): Promise<BrowserHandoff> => {
      if (!extra.retryable && !activePage.isClosed()) {
        await this.raiseWindow(activePage);
      }
      return {
        status: "awaiting_user",
        message,
        url: activePage.isClosed() ? url : activePage.url(),
        selectedSeats,
        ...extra,
      };
    };

    const phase2Check = await detectWaitingRoom(page, false);
    if (phase2Check.isCaptcha)
      return userHandoff(
        "The cinema needs your attention. Complete login or the on-screen verification step without refreshing, then retry selection here.",
        [],
        { reason: "captcha_required" },
      );

    const body = await page
      .locator("body")
      .innerText({ timeout: 5000 })
      .catch(() => "");
    if (CAPTCHA_TEXT_PATTERN.test(body))
      return userHandoff(
        "The cinema needs your attention. Complete login or the on-screen step, then retry selection here.",
        [],
        { reason: "captcha_required" },
      );
    if (/contact counter|online sales.*closed/i.test(body))
      return userHandoff(
        "The cinema needs your attention. Complete login or the on-screen step, then retry selection here.",
        [],
        { reason: "seat_map_not_ready" },
      );

    const loginAttempt: LoginAttempt = { submitted: false };
    const loginMessage =
      input.source === "sandbox"
        ? undefined
        : await handleCinemaLogin(
            page,
            this.options.credentials?.get(),
            loginAttempt,
            signal,
          );
    if (loginMessage) {
      return userHandoff(loginMessage, [], {
        reason: /OTP or CAPTCHA/i.test(loginMessage)
          ? "captcha_required"
          : "login_required",
      });
    }

    let liveSeats = await page.evaluate(readLiveSeats).catch(() => []);
    if (!liveSeats.length) {
      try {
        await page.waitForSelector(SEAT_DOM_SELECTOR, {
          state: "visible",
          timeout: input.mode === "monitor" ? 6_000 : 12_000,
        });
      } catch {
        signal.throwIfAborted();
        liveSeats = await page.evaluate(readLiveSeats).catch(() => []);
        if (!liveSeats.length) {
          return userHandoff(
            "The seat map is not ready. Complete any login step in the browser, then retry selection.",
            [],
            {
              retryable: input.mode === "monitor",
              reason: "seat_map_not_ready",
            },
          );
        }
      }
      signal.throwIfAborted();
      if (!liveSeats.length) {
        liveSeats = await page.evaluate(readLiveSeats);
      }
    }
    const rowsReady = () => {
      if (!liveSeats.length) return false;
      if (targetSeats.length) {
        const present = new Set(liveSeats.map((s) => s.label));
        return targetSeats.every((label) => present.has(label));
      }
      return (
        !input.allowedRows.length ||
        liveSeats.some((seat) => input.allowedRows.includes(seat.row))
      );
    };
    const skipHydrationSleep =
      (queueAdmitted || this.queueAdmittedPages.has(page)) &&
      liveSeats.length > 0 &&
      rowsReady();

    if (!skipHydrationSleep) {
      const hydrationDeadline = Date.now() + 3000;
      const missingRowDeadline = Date.now() + 1500;
      let stableReads = 0;
      let previousCount = liveSeats.length;
      let previousAvailable = liveSeats.filter(
        (s) => s.status === "available",
      ).length;

      while (Date.now() < hydrationDeadline) {
        const ready = rowsReady();
        if (ready && liveSeats.length > 0 && stableReads >= 1) {
          break;
        }
        if (
          !ready &&
          liveSeats.length > 0 &&
          stableReads >= 2 &&
          Date.now() >= missingRowDeadline
        ) {
          break;
        }
        await abortableDelay(150, signal);
        liveSeats = await page.evaluate(readLiveSeats).catch(() => []);
        const currentAvailable = liveSeats.filter(
          (s) => s.status === "available",
        ).length;
        if (
          liveSeats.length > 0 &&
          liveSeats.length === previousCount &&
          currentAvailable === previousAvailable
        ) {
          stableReads++;
        } else {
          stableReads = 0;
          previousCount = liveSeats.length;
          previousAvailable = currentAvailable;
        }
      }
    }
    signal.throwIfAborted();

    let usingExactTarget = false;
    let selected: Seat[] = [];
    if (targetSeats.length) {
      const exactSelection = selectExactLiveSeats(
        liveSeats,
        targetSeats,
        input,
        {
          cinemaId: show.cinema.id,
          movieId: show.movie.id,
          showtimeId: show.id,
          hallName: show.hall.name,
          screenType: show.screenType,
        },
        true,
      );
      if (exactSelection.length === input.requiredSeats) {
        usingExactTarget = true;
        selected = exactSelection;
      } else if (exactOnly) {
        const byLabel = new Map(liveSeats.map((s) => [s.label, s]));
        const missing = targetSeats.filter((label) => {
          const seat = byLabel.get(label);
          return !seat || (seat.status !== "available" && !seat.selected);
        });
        return userHandoff(
          `Requested exact seats (${missing.length ? missing.join(", ") : targetSeats.join(", ")}) do not have ${input.requiredSeats} available seat(s) on the live seat map.`,
          [],
          { retryable: true, reason: "exact_seats_unavailable" },
        );
      } else {
        selected = pickFallbackSeats(
          liveSeats,
          show,
          input,
          new Set(),
          targetSeats,
        );
      }
    } else {
      selected = pickFallbackSeats(liveSeats, show, input);
    }

    const expectedSeatCount = input.requiredSeats;

    if (selected.length !== expectedSeatCount) {
      return userHandoff(
        `The live page has no matching group of ${expectedSeatCount} seats. Review the seat map or adjust this task.`,
        [],
        {
          retryable: input.mode === "monitor" || targetSeats.length > 0,
          reason: "exact_seats_unavailable",
        },
      );
    }

    let desiredLabels = new Set(selected.map((seat) => seat.label));
    const strayLabels = liveSeats
      .filter((seat) => seat.selected && !desiredLabels.has(seat.label))
      .map((seat) => seat.label);
    if (strayLabels.length > 0) {
      await dismissFloatingBanners(page);
      signal.throwIfAborted();
      const clearedStray = await rollbackSeats(page, strayLabels, signal);
      signal.throwIfAborted();
      const afterClear = await page.evaluate(readLiveSeats).catch(() => []);
      const remainingStray = afterClear.some(
        (seat) => seat.selected && !desiredLabels.has(seat.label),
      );
      if (!clearedStray || remainingStray) {
        return userHandoff(
          "Other seats are already selected on this page and could not be cleared automatically. Review or clear them in the browser, then retry selection.",
        );
      }
      liveSeats = afterClear;
    }

    await dismissFloatingBanners(page);
    signal.throwIfAborted();

    let attemptResult = await clickAndVerifySeats(
      page,
      selected,
      desiredLabels,
      signal,
    );

    // If an exact target seat was stolen mid-click (and partial seats were atomically rolled back),
    // cleanly fall back to best contiguous block when exactSeatsOnly is false.
    if (
      !attemptResult.ok &&
      !attemptResult.seatLimitExceeded &&
      attemptResult.rollbackVerified !== false &&
      usingExactTarget &&
      !exactOnly
    ) {
      signal.throwIfAborted();
      const freshSeats = await page.evaluate(readLiveSeats);
      const exclude = new Set<string>(
        attemptResult.failedLabel ? [attemptResult.failedLabel] : [],
      );
      const fallback = pickFallbackSeats(
        freshSeats,
        show,
        input,
        exclude,
        targetSeats,
      );
      const fallbackDesired = new Set(fallback.map((seat) => seat.label));
      if (
        fallback.length === input.requiredSeats &&
        !freshSeats.some(
          (seat) => seat.selected && !fallbackDesired.has(seat.label),
        )
      ) {
        selected = fallback;
        desiredLabels = fallbackDesired;
        usingExactTarget = false;
        attemptResult = await clickAndVerifySeats(
          page,
          selected,
          desiredLabels,
          signal,
        );
      }
    }

    signal.throwIfAborted();
    if (!attemptResult.ok) {
      this.selections.delete(key);
      if (attemptResult.seatLimitExceeded) {
        return userHandoff(
          "Star Cineplex allows a maximum of 10 seats per booking. Reduce seats to 10 or split into 2 simultaneous missions.",
          [],
          { retryable: false, reason: "checkout_blocked" },
        );
      }
      const reason: HandoffReason = attemptResult.stolen
        ? "seat_stolen_mid_click"
        : "exact_seats_unavailable";
      const rollbackCleared = attemptResult.rollbackVerified !== false;
      const rollbackNote = rollbackCleared
        ? "Partial selection was cleanly cleared."
        : "Partial selection could not be fully verified as cleared — check the browser tab.";
      const msg = attemptResult.stolen
        ? `Seat ${attemptResult.failedLabel || "selection"} was taken during selection. ${rollbackNote}`
        : attemptResult.changed
          ? `The final seat selection changed. ${rollbackNote}`
          : `Could not verify ${attemptResult.failedLabel || "seat selection"}. ${rollbackCleared ? "Please check the browser before continuing." : rollbackNote}`;
      return userHandoff(msg, [], {
        retryable:
          rollbackCleared && (targetSeats.length > 0 || attemptResult.stolen),
        reason,
      });
    }

    let labels = attemptResult.labels;
    signal.throwIfAborted();
    const checkout = page
      .getByRole("button", {
        name: /^(proceed to checkout|proceed to pay|proceed|continue|confirm seats?|confirm booking|book now|buy tickets?|checkout|review order|next)(\b|$)/i,
      })
      .filter({ visible: true })
      .first();

    this.selections.set(key, {
      input: JSON.stringify(input),
      labels: [...labels],
    });

    for (let checkoutAttempt = 0; checkoutAttempt < 2; checkoutAttempt++) {
      if (
        !(await checkout.count().catch(() => 0)) ||
        !(await checkout.isEnabled({ timeout: 2000 }).catch(() => false))
      ) {
        break;
      }
      signal.throwIfAborted();
      await dismissFloatingBanners(page);
      signal.throwIfAborted();
      await safeClick(checkout, page, signal);

      // Login or seat-conflict alert can appear only after seats are selected.
      await page.waitForLoadState("domcontentloaded").catch(() => {});
      await Promise.race([
        page
          .waitForURL(
            /\/(checkout|payment|login|signin|sign-in|auth)(\/|\?|$)/i,
            {
              timeout: 2000,
            },
          )
          .catch(() => {}),
        page
          .locator('input[type="password"]')
          .first()
          .waitFor({ state: "visible", timeout: 2000 })
          .catch(() => {}),
        page
          .locator('[role="alert"], [role="alertdialog"]')
          .first()
          .waitFor({ state: "visible", timeout: 2000 })
          .catch(() => {}),
      ]);
      signal.throwIfAborted();

      if (!isCheckoutOrPaymentUrl(page.url())) {
        const conflict = await detectSeatConflictAlert(page);
        if (conflict) {
          const cleared = await rollbackSeats(page, labels, signal);
          this.selections.delete(key);
          // On first checkout conflict with fallback allowed, immediately re-read live DOM
          // and retry with a fresh contiguous fallback block before handing off.
          if (checkoutAttempt === 0 && cleared && !exactOnly) {
            signal.throwIfAborted();
            const freshSeats = await page
              .evaluate(readLiveSeats)
              .catch(() => []);
            const fallback = pickFallbackSeats(
              freshSeats,
              show,
              input,
              new Set(labels),
              targetSeats,
            );
            const fallbackDesired = new Set(fallback.map((s) => s.label));
            if (
              fallback.length === expectedSeatCount &&
              !freshSeats.some(
                (s) => s.selected && !fallbackDesired.has(s.label),
              )
            ) {
              const retryClick = await clickAndVerifySeats(
                page,
                fallback,
                fallbackDesired,
                signal,
              );
              signal.throwIfAborted();
              if (retryClick.ok) {
                selected = fallback;
                desiredLabels = fallbackDesired;
                labels = retryClick.labels;
                this.selections.set(key, {
                  input: JSON.stringify(input),
                  labels: [...labels],
                });
                continue;
              }
            }
          }
          return userHandoff(
            `Checkout reported a seat conflict (${conflict}). ${
              cleared
                ? "Partial selection was cleanly cleared."
                : "Partial selection could not be fully verified as cleared — check the browser tab."
            }`,
            [],
            { retryable: cleared, reason: "checkout_blocked" },
          );
        }
      }

      const checkoutLogin =
        input.source === "sandbox" || isPaymentGatewayUrl(page.url())
          ? undefined
          : await handleCinemaLogin(
              page,
              this.options.credentials?.get(),
              loginAttempt,
              signal,
            );
      if (checkoutLogin) {
        return userHandoff(checkoutLogin, labels, {
          reason: /OTP or CAPTCHA/i.test(checkoutLogin)
            ? "captcha_required"
            : "login_required",
        });
      }

      if (
        loginAttempt.submitted &&
        !isCheckoutOrPaymentUrl(page.url())
      ) {
        const stillSelected = (await page.evaluate(readLiveSeats)).filter(
          (seat) => seat.selected,
        );
        if (
          stillSelected.length === labels.length &&
          stillSelected.every((seat) => desiredLabels.has(seat.label)) &&
          (await checkout.isVisible().catch(() => false)) &&
          (await checkout.isEnabled({ timeout: 2000 }).catch(() => false))
        ) {
          signal.throwIfAborted();
          await dismissFloatingBanners(page);
          await safeClick(checkout, page, signal);
        }
      }

      await page
        .waitForURL((u) => isCheckoutOrPaymentUrl(u.href), { timeout: 10_000 })
        .catch(() => {});
      break;
    }

    signal.throwIfAborted();
    const finalLogin =
      input.source === "sandbox" || isPaymentGatewayUrl(page.url())
        ? undefined
        : await handleCinemaLogin(
            page,
            this.options.credentials?.get(),
            loginAttempt,
            signal,
          );
    if (finalLogin) {
      return userHandoff(finalLogin, labels, {
        reason: /OTP or CAPTCHA/i.test(finalLogin)
          ? "captcha_required"
          : "login_required",
      });
    }

    if (input.source === "sandbox" && isSandboxCheckoutUrl(page.url())) {
      this.markPaymentPage(taskId, key, page);
      await this.raiseWindow(page);
      return {
        status: "awaiting_payment",
        message:
          "Demo seat selection was verified and the demo checkout page is open. Complete payment in your browser.",
        url: page.url(),
        selectedSeats: labels,
      };
    }

    if (input.openPaymentGateway)
      return this.gatewayHandoff(
        taskId,
        key,
        page,
        labels,
        signal,
        loginAttempt,
      );

    if (isCheckoutOrPaymentUrl(page.url())) {
      this.markPaymentPage(taskId, key, page);
      await this.raiseWindow(page);
      return {
        status: "awaiting_payment",
        message:
          "Seat selection was verified and the checkout page is open. Complete payment in your browser.",
        url: page.url(),
        selectedSeats: labels,
      };
    }

    const postConflict = await detectSeatConflictAlert(page);
    if (postConflict) {
      const cleared = await rollbackSeats(page, labels, signal);
      this.selections.delete(key);
      return userHandoff(
        `Checkout could not proceed (${postConflict}). ${
          cleared
            ? "Partial selection was cleanly cleared."
            : "Partial selection could not be fully verified as cleared — check the browser tab."
        }`,
        [],
        { retryable: cleared, reason: "checkout_blocked" },
      );
    }

    return userHandoff(
      "The requested seats are selected. Finish the next cinema step in the browser.",
      labels,
      { reason: "checkout_blocked" },
    );
  }

  private async gatewayHandoff(
    taskId: string,
    key: string,
    page: Page,
    labels: string[],
    signal: AbortSignal,
    attempt: LoginAttempt = { submitted: false },
  ): Promise<BrowserHandoff> {
    const result = await openPaymentGateway(
      page,
      this.options.credentials?.get(),
      attempt,
      signal,
    );
    this.preparePage(result.page);
    this.pages.set(key, result.page);
    if (result.ready) {
      this.markPaymentPage(taskId, key, result.page, page);
    } else if (isCheckoutOrPaymentUrl(result.page.url())) {
      const watched = this.watchPages.get(taskId);
      if (watched && (watched === result.page || watched === page)) {
        this.watchPages.delete(taskId);
        this.watchLoginAttempts.delete(taskId);
      }
    }
    await this.raiseWindow(result.page);
    return {
      status: result.ready ? "awaiting_payment" : "awaiting_user",
      url: result.page.url(),
      selectedSeats: [...labels],
      message: result.message,
    };
  }

  async cancel(taskId: string) {
    // Close in-progress watch/selection pages without ever closing tabs already awaiting payment.
    const watch = this.watchPages.get(taskId);
    this.watchPages.delete(taskId);
    this.watchLoginAttempts.delete(taskId);

    const paymentPages = new Set<Page>();
    for (const key of this.paymentKeys) {
      if (key.startsWith(`${taskId}:`)) {
        const tracked = this.pages.get(key);
        if (tracked) paymentPages.add(tracked);
      }
    }

    for (const [key, page] of [...this.pages]) {
      if (!key.startsWith(`${taskId}:`)) continue;
      if (
        this.paymentKeys.has(key) ||
        paymentPages.has(page) ||
        (!page.isClosed() && isCheckoutOrPaymentUrl(page.url()))
      ) {
        continue;
      }
      await this.safeClosePage(page);
      this.pages.delete(key);
      this.selections.delete(key);
    }

    if (
      watch &&
      !watch.isClosed() &&
      !paymentPages.has(watch) &&
      !isCheckoutOrPaymentUrl(watch.url())
    ) {
      await this.safeClosePage(watch);
    }
  }

  async close() {
    this.connectionUnsubscribe?.();
    this.connectionUnsubscribe = undefined;
    this.connectionConnectUnsubscribe?.();
    this.connectionConnectUnsubscribe = undefined;
    if (this.options.connection) {
      this.options.connection.stopAutoMonitor?.();
      await this.options.connection.disconnect();
    } else if (this.context) {
      let timeoutId: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          this.context.close().catch(() => {}),
          new Promise<void>((resolve) => {
            timeoutId = setTimeout(resolve, 5000);
            timeoutId.unref?.();
          }),
        ]);
      } finally {
        if (timeoutId) clearTimeout(timeoutId);
      }
    }
    this.context = undefined;
    this.pages.clear();
    this.watchPages.clear();
    this.paymentKeys.clear();
    this.selections.clear();
    this.watchLoginAttempts.clear();
  }
}

function buildLiveSeatMap(
  liveSeats: LiveSeat[],
  meta: {
    cinemaId: string;
    movieId: string;
    showtimeId: string;
    hallName: string;
    screenType: string;
  },
  options: {
    excludeLabels?: Set<string>;
    allowedRows?: string[];
    includeSelectedAsSelectable?: boolean;
  } = {},
): SeatMap {
  const excludeLabels = options.excludeLabels ?? new Set<string>();
  const rows = new Map<string, Seat[]>();
  // Separate physical arms before using the shared block detector.
  const grouped = new Map<string, LiveSeat[]>();
  for (const seat of liveSeats) {
    const list = grouped.get(seat.row) || [];
    list.push(seat);
    grouped.set(seat.row, list);
  }
  for (const [row, seats] of grouped) {
    seats.sort((a, b) => a.x - b.x);
    let arm = 0;
    let previous: LiveSeat | undefined;
    const widths = seats
      .map((s) => s.width)
      .filter((n) => n > 0)
      .sort((a, b) => a - b);
    const typical = widths[Math.floor(widths.length / 2)] || 30;
    for (const seat of seats) {
      if (
        previous &&
        (seat.x - previous.x > typical * 2.1 ||
          Math.abs(seat.number - previous.number) !== 1)
      )
        arm++;
      const group = `${row}:${arm}`;
      const status: Seat["status"] = excludeLabels.has(seat.label)
        ? "occupied"
        : options.includeSelectedAsSelectable && seat.selected
          ? "selected"
          : seat.status;
      const normalized: Seat = {
        ...seat,
        id: seat.token,
        section: group,
        status,
      };
      const list = rows.get(group) || [];
      list.push(normalized);
      rows.set(group, list);
      previous = seat;
    }
  }
  // Row keys are physical arms; filter allowed rows on seat metadata first.
  if (options.allowedRows?.length) {
    for (const [key, seats] of rows)
      if (!options.allowedRows.includes(seats[0].row)) rows.delete(key);
  }
  return {
    cinemaId: meta.cinemaId,
    movieId: meta.movieId,
    showtimeId: meta.showtimeId,
    rows,
    blocks: [],
    hallName: meta.hallName,
    screenType: meta.screenType,
    totalSeats: liveSeats.length,
    availableSeats: liveSeats.filter(
      (s) => s.status === "available" && !excludeLabels.has(s.label),
    ).length,
    fetchedAt: new Date(),
  };
}

function selectExactLiveSeats(
  liveSeats: LiveSeat[],
  targetSeats: string[],
  input: TaskInput,
  meta: {
    cinemaId: string;
    movieId: string;
    showtimeId: string;
    hallName: string;
    screenType: string;
  },
  includeSelectedAsSelectable: boolean,
): Seat[] {
  if (!targetSeats.length || targetSeats.length < input.requiredSeats) {
    return [];
  }
  const seatMap = buildLiveSeatMap(liveSeats, meta, {
    includeSelectedAsSelectable,
  });
  const picked = selectExactSeats(seatMap, targetSeats, input.requiredSeats);
  if (picked.length !== input.requiredSeats) return [];
  return picked;
}

function pickFallbackSeats(
  liveSeats: LiveSeat[],
  show: Showtime,
  input: TaskInput,
  excludeLabels: Set<string> = new Set(),
  preferredTargetLabels: string[] = [],
): Seat[] {
  const map = buildLiveSeatMap(
    liveSeats,
    {
      cinemaId: show.cinema.id,
      movieId: show.movie.id,
      showtimeId: show.id,
      hallName: show.hall.name,
      screenType: show.screenType,
    },
    {
      excludeLabels,
    },
  );
  const domHasCategories = liveSeats.some((seat) => !!seat.category);
  const blocks = eligibleBlocks(map, {
    ...input,
    targetSeats: undefined,
    exactSeatsOnly: false,
    preferredCategory: domHasCategories ? input.preferredCategory : "any",
  });
  if (!blocks.length) return [];

  if (preferredTargetLabels.length) {
    const targetSet = new Set(preferredTargetLabels);
    const targetRows = new Set(
      liveSeats.filter((s) => targetSet.has(s.label)).map((s) => s.row),
    );
    // Prefer a contiguous block containing an available requested seat (e.g. E5 -> E5, E6).
    const blockWithTarget = blocks.find((b) =>
      b.seats.some((s) => s.status === "available" && targetSet.has(s.label)),
    );
    if (blockWithTarget) {
      const avail = blockWithTarget.seats.filter(
        (s) => s.status === "available",
      );
      if (avail.length >= input.requiredSeats) {
        const idx = avail.findIndex((s) => targetSet.has(s.label));
        if (idx >= 0) {
          let start = Math.max(
            0,
            idx - Math.floor((input.requiredSeats - 1) / 2),
          );
          if (start + input.requiredSeats > avail.length) {
            start = Math.max(0, avail.length - input.requiredSeats);
          }
          return avail.slice(start, start + input.requiredSeats);
        }
      }
    }
    const blockInTargetRow = blocks.find((b) =>
      targetRows.has(b.row.split(":")[0]),
    );
    if (blockInTargetRow) {
      return selectOptimalSeats(blockInTargetRow, input.requiredSeats);
    }
  }

  return selectOptimalSeats(blocks[0], input.requiredSeats);
}

async function resolveSeatToken(
  page: Page,
  label: string,
): Promise<LiveSeat | undefined> {
  const seats = await page.evaluate(readLiveSeats);
  return seats.find((s) => s.label === label);
}

async function locateSeatElement(page: Page, token: string) {
  const selector = `[data-ticket-bot-seat="${token}"]`;
  const main = page.locator(selector);
  if ((await main.count().catch(() => 0)) > 0) return main.first();
  for (const frame of page.frames()) {
    if (frame === page.mainFrame()) continue;
    const inFrame = frame.locator(selector);
    if ((await inFrame.count().catch(() => 0)) > 0) return inFrame.first();
  }
  return main;
}

async function dispatchElementClick(
  locator: ReturnType<Page["locator"]>,
): Promise<void> {
  await locator
    .evaluate((el) => {
      if (typeof (el as HTMLElement).click === "function") {
        (el as HTMLElement).click();
      } else {
        el.dispatchEvent(
          new MouseEvent("click", { bubbles: true, cancelable: true }),
        );
      }
    })
    .catch(() => {});
}

async function inspectTaggedSeat(
  page: Page,
  token: string,
): Promise<{ found: boolean; selected: boolean; occupied: boolean }> {
  return page
    .evaluate((tok) => {
      const el = document.querySelector(`[data-ticket-bot-seat="${tok}"]`);
      if (!el || !el.isConnected) {
        return { found: false, selected: false, occupied: false };
      }
      const stateVal = (
        el.getAttribute("data-seat-state") ||
        el.getAttribute("data-seat-status") ||
        el.getAttribute("data-status") ||
        ""
      )
        .trim()
        .toLowerCase();
      const cls =
        typeof (el as HTMLElement).className === "string"
          ? (el as HTMLElement).className
          : "";
      const hasWord = (words: Set<string>) => {
        for (const t of cls.trim().split(/\s+/)) {
          if (!t) continue;
          const parts = t
            .replace(/([a-z])([A-Z])/g, "$1-$2")
            .toLowerCase()
            .split(/[-_]+/)
            .filter(Boolean);
          for (let i = 0; i < parts.length; i++) {
            if (!words.has(parts[i])) continue;
            const prev = i > 0 ? parts[i - 1] : "";
            if (prev === "not" || prev === "non" || prev === "un") continue;
            return true;
          }
        }
        return false;
      };
      const selected =
        el.getAttribute("aria-selected") === "true" ||
        el.getAttribute("aria-pressed") === "true" ||
        el.getAttribute("aria-checked") === "true" ||
        el.getAttribute("data-selected") === "true" ||
        stateVal === "selected" ||
        hasWord(new Set(["selected"]));
      const unavailableStates = new Set([
        "occupied",
        "booked",
        "sold",
        "unavailable",
        "blocked",
        "reserved",
        "locked",
        "taken",
      ]);
      const occupied =
        !selected &&
        ((el as HTMLButtonElement).disabled === true ||
          el.getAttribute("aria-disabled") === "true" ||
          unavailableStates.has(stateVal) ||
          hasWord(
            new Set([
              "occupied",
              "booked",
              "sold",
              "unavailable",
              "blocked",
              "reserved",
              "locked",
              "taken",
              "disabled",
            ]),
          ));
      return { found: true, selected, occupied };
    }, token)
    .catch(() => ({ found: false, selected: false, occupied: false }));
}

async function waitForSeatSelectionState(
  page: Page,
  label: string,
  expectedSelected: boolean,
  timeout: number,
  signal: AbortSignal,
  token?: string,
): Promise<{ matched: boolean; seat?: LiveSeat }> {
  const deadline = Date.now() + timeout;

  // Ultra-low-latency path (<1-3ms): observe the clicked seat element directly via an
  // in-page MutationObserver instead of a 40ms blind polling loop.
  if (token) {
    signal.throwIfAborted();
    const obsPromise = page
      .evaluate(
        ({ tok, expected, maxMs }) =>
          new Promise<"matched" | "occupied" | "detached" | "timeout">(
            (resolve) => {
              const unavailableStates = new Set([
                "occupied",
                "booked",
                "sold",
                "unavailable",
                "blocked",
                "reserved",
                "locked",
                "taken",
              ]);
              const unavailableClassWords = new Set([
                "occupied",
                "booked",
                "sold",
                "unavailable",
                "blocked",
                "reserved",
                "locked",
                "taken",
                "disabled",
              ]);
              const selectedClassWords = new Set(["selected"]);
              const hasWord = (cls: string, words: Set<string>) => {
                for (const t of cls.trim().split(/\s+/)) {
                  if (!t) continue;
                  const parts = t
                    .replace(/([a-z])([A-Z])/g, "$1-$2")
                    .toLowerCase()
                    .split(/[-_]+/)
                    .filter(Boolean);
                  for (let i = 0; i < parts.length; i++) {
                    if (!words.has(parts[i])) continue;
                    const prev = i > 0 ? parts[i - 1] : "";
                    if (prev === "not" || prev === "non" || prev === "un")
                      continue;
                    return true;
                  }
                }
                return false;
              };
              const evaluateEl = (
                el: Element | null,
              ): "matched" | "occupied" | "detached" | undefined => {
                if (!el || !el.isConnected) return "detached";
                const stateVal = (
                  el.getAttribute("data-seat-state") ||
                  el.getAttribute("data-seat-status") ||
                  el.getAttribute("data-status") ||
                  ""
                )
                  .trim()
                  .toLowerCase();
                const cls =
                  typeof (el as HTMLElement).className === "string"
                    ? (el as HTMLElement).className
                    : "";
                const selected =
                  el.getAttribute("aria-selected") === "true" ||
                  el.getAttribute("aria-pressed") === "true" ||
                  el.getAttribute("aria-checked") === "true" ||
                  el.getAttribute("data-selected") === "true" ||
                  stateVal === "selected" ||
                  hasWord(cls, selectedClassWords);
                if (selected === expected) return "matched";
                const occupied =
                  (el as HTMLButtonElement).disabled === true ||
                  el.getAttribute("aria-disabled") === "true" ||
                  unavailableStates.has(stateVal) ||
                  hasWord(cls, unavailableClassWords);
                if (expected && occupied) return "occupied";
                return undefined;
              };

              const el = document.querySelector(
                `[data-ticket-bot-seat="${tok}"]`,
              );
              const immediate = evaluateEl(el);
              if (immediate) {
                resolve(immediate);
                return;
              }

              let done = false;
              const finish = (
                result: "matched" | "occupied" | "detached" | "timeout",
              ) => {
                if (done) return;
                done = true;
                elObserver.disconnect();
                parentObserver?.disconnect();
                clearTimeout(timer);
                resolve(result);
              };

              const elObserver = new MutationObserver(() => {
                const res = evaluateEl(el);
                if (res) finish(res);
              });
              elObserver.observe(el!, {
                attributes: true,
                attributeFilter: [
                  "aria-selected",
                  "aria-pressed",
                  "aria-checked",
                  "data-seat-state",
                  "data-seat-status",
                  "data-status",
                  "data-selected",
                  "class",
                  "aria-disabled",
                  "disabled",
                ],
              });

              let parentObserver: MutationObserver | undefined;
              if (el!.parentElement) {
                parentObserver = new MutationObserver(() => {
                  if (!el!.isConnected) finish("detached");
                });
                parentObserver.observe(el!.parentElement, { childList: true });
              }

              const timer = window.setTimeout(() => finish("timeout"), maxMs);
            },
          ),
        {
          tok: token,
          expected: expectedSelected,
          maxMs: Math.max(50, timeout),
        },
      )
      .catch(() => "detached" as const);

    const obsResult = await new Promise<
      "matched" | "occupied" | "detached" | "timeout"
    >((resolve, reject) => {
      if (signal.aborted) {
        reject(signal.reason);
        return;
      }
      const onAbort = () => reject(signal.reason);
      signal.addEventListener("abort", onAbort, { once: true });
      obsPromise.then(
        (res) => {
          signal.removeEventListener("abort", onAbort);
          resolve(res);
        },
        (err) => {
          signal.removeEventListener("abort", onAbort);
          reject(err);
        },
      );
    });

    if (obsResult === "matched") {
      return { matched: true };
    }
    if (obsResult === "occupied") {
      const seats = await page.evaluate(readLiveSeats).catch(() => []);
      const found = seats.find((s) => s.label === label);
      return { matched: false, seat: found };
    }
    if (obsResult === "timeout") {
      const seats = await page.evaluate(readLiveSeats).catch(() => []);
      const found = seats.find((s) => s.label === label);
      return {
        matched: !!found && found.selected === expectedSelected,
        seat: found,
      };
    }
    // If detached (e.g. React replaced DOM node on click), fall through to label check.
  }

  while (Date.now() < deadline) {
    signal.throwIfAborted();
    const seats = await page.evaluate(readLiveSeats).catch(() => []);
    const found = seats.find((s) => s.label === label);
    if (!found) return { matched: false };
    if (found.selected === expectedSelected)
      return { matched: true, seat: found };
    if (expectedSelected && found.status === "occupied")
      return { matched: false, seat: found };
    await abortableDelay(25, signal);
  }
  const seats = await page.evaluate(readLiveSeats).catch(() => []);
  const found = seats.find((s) => s.label === label);
  return { matched: !!found && found.selected === expectedSelected, seat: found };
}

async function rollbackSeats(
  page: Page,
  labelsToDeselect: string[],
  signal: AbortSignal,
): Promise<boolean> {
  if (!labelsToDeselect.length) return true;
  if (page.isClosed()) return false;
  let allCleared = true;
  for (const label of [...labelsToDeselect].reverse()) {
    if (signal.aborted || page.isClosed()) return false;
    let cleared = false;
    for (let attempt = 0; attempt < 2; attempt++) {
      const seat = await resolveSeatToken(page, label);
      if (!seat || !seat.selected) {
        cleared = true;
        break;
      }
      const element = await locateSeatElement(page, seat.token);
      try {
        await element.click({ timeout: 2500 });
      } catch {
        await dismissFloatingBanners(page).catch(() => {});
        await dispatchElementClick(element);
      }
      const res = await waitForSeatSelectionState(
        page,
        label,
        false,
        800,
        signal,
        seat.token,
      ).catch(() => ({ matched: false }));
      if (res.matched) {
        cleared = true;
        break;
      }
    }
    if (!cleared) allCleared = false;
  }
  if (!allCleared || signal.aborted || page.isClosed()) return false;
  const remaining = await page.evaluate(readLiveSeats).catch(() => undefined);
  if (!remaining) return false;
  const toClear = new Set(labelsToDeselect);
  return !remaining.some((s) => toClear.has(s.label) && s.selected);
}

async function clickAndVerifySeats(
  page: Page,
  selected: Seat[],
  desiredLabels: Set<string>,
  signal: AbortSignal,
): Promise<
  | { ok: true; labels: string[] }
  | {
      ok: false;
      failedLabel?: string;
      stolen: boolean;
      seatLimitExceeded?: boolean;
      changed?: boolean;
      rollbackVerified?: boolean;
    }
> {
  const labels: string[] = [];
  const clickedByBot: string[] = [];

  for (const seat of selected) {
    signal.throwIfAborted();
    let activeToken: string | undefined;
    // Fast O(1) reuse of the already-tagged [data-ticket-bot-seat] element when still connected,
    // avoiding a full 300-seat readLiveSeats() DOM scan before every single seat click.
    if (seat.id) {
      const quick = await inspectTaggedSeat(page, seat.id);
      if (quick.found) {
        if (quick.selected) {
          labels.push(seat.label);
          continue;
        }
        if (quick.occupied) {
          const rollbackVerified = await rollbackSeats(page, clickedByBot, signal);
          return {
            ok: false,
            failedLabel: seat.label,
            stolen: true,
            rollbackVerified,
          };
        }
        activeToken = seat.id;
      }
    }
    if (!activeToken) {
      const live = await resolveSeatToken(page, seat.label);
      if (!live) {
        const rollbackVerified = await rollbackSeats(page, clickedByBot, signal);
        return {
          ok: false,
          failedLabel: seat.label,
          stolen: true,
          rollbackVerified,
        };
      }
      if (live.selected) {
        labels.push(seat.label);
        continue;
      }
      if (live.status === "occupied") {
        const rollbackVerified = await rollbackSeats(page, clickedByBot, signal);
        return {
          ok: false,
          failedLabel: seat.label,
          stolen: true,
          rollbackVerified,
        };
      }
      activeToken = live.token;
    }

    let accepted = false;
    let stolen = false;
    let seatLimitExceeded = false;
    for (let attempt = 0; attempt < 2 && !accepted; attempt++) {
      signal.throwIfAborted();
      if (attempt > 0) {
        const live = await resolveSeatToken(page, seat.label);
        if (!live || live.status === "occupied") {
          stolen = true;
          break;
        }
        if (live.selected) {
          accepted = true;
          break;
        }
        activeToken = live.token;
      }
      const element = await locateSeatElement(page, activeToken);
      try {
        await element.click({ timeout: 5000 });
      } catch (clickError) {
        signal.throwIfAborted();
        if (/intercepts pointer events/i.test((clickError as Error).message)) {
          await dismissFloatingBanners(page);
          await dispatchElementClick(element);
        } else {
          // Element may have been disabled or re-rendered mid-click; re-check live DOM.
          const live = await resolveSeatToken(page, seat.label);
          if (!live || live.status === "occupied") {
            stolen = true;
            break;
          }
          activeToken = live.token;
          continue;
        }
      }

      const check = await waitForSeatSelectionState(
        page,
        seat.label,
        true,
        1200,
        signal,
        activeToken,
      );
      if (check.matched) {
        accepted = true;
        break;
      }
      if (await detectSeatLimitAlert(page)) {
        seatLimitExceeded = true;
        break;
      }
      if (
        (check.seat && check.seat.status === "occupied") ||
        (await detectSeatConflictAlert(page))
      ) {
        stolen = true;
        break;
      }
      if (labels.length >= 10) {
        seatLimitExceeded = true;
        break;
      }
    }

    signal.throwIfAborted();
    if (!accepted) {
      const rollbackVerified = await rollbackSeats(page, clickedByBot, signal);
      return {
        ok: false,
        failedLabel: seat.label,
        stolen,
        seatLimitExceeded,
        rollbackVerified,
      };
    }
    clickedByBot.push(seat.label);
    labels.push(seat.label);
  }

  signal.throwIfAborted();
  const verified = (await page.evaluate(readLiveSeats)).filter(
    (seat) => seat.selected,
  );
  if (
    verified.length !== selected.length ||
    verified.some((seat) => !desiredLabels.has(seat.label))
  ) {
    const rollbackVerified = await rollbackSeats(page, clickedByBot, signal);
    return { ok: false, stolen: true, changed: true, rollbackVerified };
  }

  return { ok: true, labels };
}

async function safeClick(
  locator: ReturnType<Page["locator"]>,
  page: Page,
  signal: AbortSignal,
) {
  try {
    await locator.click({ timeout: 4000 });
  } catch (clickError) {
    signal.throwIfAborted();
    if (!/intercepts pointer events/i.test((clickError as Error).message))
      throw clickError;
    await dismissFloatingBanners(page);
    await locator.evaluate((el) => (el as HTMLElement).click());
  }
}

async function detectSeatConflictAlert(page: Page): Promise<string | undefined> {
  const alerts = page
    .locator('[role="alert"], [role="alertdialog"], .toast-error, .alert-danger')
    .filter({ visible: true });
  const count = await alerts.count().catch(() => 0);
  for (let i = 0; i < Math.min(count, 4); i++) {
    const text = (await alerts.nth(i).innerText().catch(() => "")).trim();
    if (text && SEAT_CONFLICT_PATTERN.test(text)) {
      return text.slice(0, 140);
    }
  }
  return undefined;
}

async function detectSeatLimitAlert(page: Page): Promise<string | undefined> {
  const alerts = page
    .locator(
      '[role="alert"], [role="alertdialog"], [role="status"], .toast, .toast-error, .alert-danger, .alert-warning, [data-sonner-toast]',
    )
    .filter({ visible: true });
  const count = await alerts.count().catch(() => 0);
  for (let i = 0; i < Math.min(count, 6); i++) {
    const text = (await alerts.nth(i).innerText().catch(() => "")).trim();
    if (text && SEAT_LIMIT_PATTERN.test(text)) {
      return text.slice(0, 160);
    }
  }
  return undefined;
}

export async function dismissFloatingBanners(page: Page) {
  const banner = page
    .locator(
      '[role="region"][aria-label*="Install" i], [role="dialog"][aria-label*="Install" i], [role="dialog"][aria-label*="cookie" i], [role="region"][aria-label*="cookie" i], [role="dialog"][aria-label*="promo" i]',
    )
    .filter({ visible: true });
  const count = await banner.count().catch(() => 0);
  for (let i = 0; i < count; i++) {
    const current = banner.nth(i);
    // Never dismiss login, OTP, or payment dialogs.
    const sensitive = await current
      .locator('input[type="password"], input[name*="otp" i], input[autocomplete="cc-number"]')
      .count()
      .catch(() => 0);
    if (sensitive) continue;
    const close = current
      .locator(
        'button[aria-label*="close" i], button[aria-label*="dismiss" i], button:has-text("Not now"), button:has-text("Later"), button:has-text("Dismiss"), button:has-text("Close"), button:has-text("Accept"), button:has-text("×")',
      )
      .filter({ visible: true })
      .first();
    if (await close.count().catch(() => 0)) {
      await close.click({ timeout: 1500 }).catch(() => {});
    }
  }
}

// Self-contained because Playwright serializes this function into the cinema page.
export function readLiveSeats() {
  const selector =
    '[data-seat-id], [data-seat-label], [data-seat], [data-seat-name], [data-seat-number], [role="gridcell"], button[aria-label*="seat" i], button[title*="seat" i]';
  const seen = new Set<string>();
  const unavailableStates = new Set([
    "occupied",
    "booked",
    "sold",
    "unavailable",
    "blocked",
    "reserved",
    "locked",
    "taken",
  ]);
  const unavailableClassWords = new Set([
    "occupied",
    "booked",
    "sold",
    "unavailable",
    "blocked",
    "reserved",
    "locked",
    "taken",
    "disabled",
  ]);
  const selectedClassWords = new Set(["selected"]);
  const nonSeatPrefixes = new Set([
    "JAN",
    "FEB",
    "MAR",
    "APR",
    "MAY",
    "JUN",
    "JUL",
    "AUG",
    "SEP",
    "OCT",
    "NOV",
    "DEC",
    "MON",
    "TUE",
    "WED",
    "THU",
    "FRI",
    "SAT",
    "SUN",
    "BDT",
    "USD",
    "EUR",
    "GBP",
    "INR",
    "TK",
    "PM",
    "AM",
  ]);
  const scanPrefix = `s${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const clearStaleTokens = (root: Document | ShadowRoot) => {
    const stale = root.querySelectorAll("[data-ticket-bot-seat]");
    for (let i = 0; i < stale.length; i++) {
      stale[i].removeAttribute("data-ticket-bot-seat");
    }
  };
  clearStaleTokens(document);
  const knownCategories = new Set([
    "regular",
    "standard",
    "premium",
    "vip",
    "lounger",
    "regular-lounger",
    "couple",
    "wheelchair",
    "semi-recliner",
    "recliner",
    "royal",
  ]);
  const hasClassKeyword = (
    classValue: string,
    keywords: Set<string>,
  ): boolean => {
    const tokens = classValue.trim().split(/\s+/);
    for (const token of tokens) {
      if (!token) continue;
      const parts = token
        .replace(/([a-z])([A-Z])/g, "$1-$2")
        .toLowerCase()
        .split(/[-_]+/)
        .filter(Boolean);
      for (let i = 0; i < parts.length; i++) {
        if (!keywords.has(parts[i])) continue;
        const prev = i > 0 ? parts[i - 1] : "";
        if (prev === "not" || prev === "non" || prev === "un") continue;
        return true;
      }
    }
    return false;
  };
  const extractPair = (
    raw: string,
    strictDirectOnly = false,
  ): [string, string] | undefined => {
    const value = raw.trim().toUpperCase();
    if (!value) return undefined;
    const validRow = (r: string) => !nonSeatPrefixes.has(r);
    const direct = value.match(/^([A-Z]{1,3})[\s_-]*0*([1-9]\d{0,2})$/);
    if (direct && validRow(direct[1])) return [direct[1], direct[2]];
    if (strictDirectOnly) return undefined;
    const row = value.match(/\bROW:?\s*([A-Z]{1,3})\b/);
    const num = value.match(
      /\bSEAT:?\s*(?:[A-Z]{1,3}[\s_-]*)?0*([1-9]\d{0,2})\b/,
    );
    if (row && num && validRow(row[1])) return [row[1], num[1]];
    const seatInline = value.match(
      /\bSEAT:?\s*([A-Z]{1,3})[\s_-]*0*([1-9]\d{0,2})\b/,
    );
    if (seatInline && validRow(seatInline[1]))
      return [seatInline[1], seatInline[2]];
    const leading = value.match(/^([A-Z]{1,3})[\s_-]*0*([1-9]\d{0,2})\b/);
    if (leading && validRow(leading[1])) return [leading[1], leading[2]];
    return undefined;
  };
  const result: Array<{
    id: string;
    token: string;
    row: string;
    number: number;
    label: string;
    status: "available" | "occupied";
    category?: Seat["category"];
    x: number;
    y: number;
    width: number;
    selected: boolean;
  }> = [];

  const parseNodes = (nodes: Element[]) => {
    for (const el of nodes) {
      const box = el.getBoundingClientRect();
      if (!box.width || !box.height) continue;
      const dataLabel = el.getAttribute("data-seat-label") || "";
      const dataSeat =
        el.getAttribute("data-seat") || el.getAttribute("data-seat-name") || "";
      const dataRow = (el.getAttribute("data-row") || "").trim().toUpperCase();
      const dataNum = (
        el.getAttribute("data-seat-number") ||
        el.getAttribute("data-col") ||
        el.getAttribute("data-number") ||
        ""
      ).trim();
      const opaqueId = (el.getAttribute("data-seat-id") || "").trim();
      const aria = el.getAttribute("aria-label") || "";
      const title = el.getAttribute("title") || "";
      const text = (el.textContent || "").trim();

      const hasExplicitSeatAttr = Boolean(
        dataLabel || dataSeat || (dataRow && dataNum) || opaqueId,
      );
      const isGenericGridcell =
        !hasExplicitSeatAttr &&
        el.getAttribute("role") === "gridcell" &&
        !/\bseat\b/i.test(`${aria} ${title}`);
      const pair =
        extractPair(dataLabel) ||
        extractPair(dataSeat) ||
        (dataRow &&
        /^[A-Z]{1,3}$/.test(dataRow) &&
        !nonSeatPrefixes.has(dataRow) &&
        /^0*[1-9]\d{0,2}$/.test(dataNum)
          ? ([dataRow, dataNum] as [string, string])
          : undefined) ||
        extractPair(aria, isGenericGridcell) ||
        extractPair(title, isGenericGridcell) ||
        extractPair(text, isGenericGridcell) ||
        extractPair(opaqueId);
      if (!pair) continue;

      const row = pair[0];
      const number = Number(pair[1]);
      const label = `${row}${number}`;
      if (seen.has(label)) continue;
      seen.add(label);

      const token = `${scanPrefix}-${result.length}`;
      el.setAttribute("data-ticket-bot-seat", token);

      const statusAttrs = [
        el.getAttribute("data-status"),
        el.getAttribute("data-seat-status"),
        el.getAttribute("data-seat-state"),
        el.getAttribute("data-state"),
      ]
        .filter((v): v is string => !!v)
        .map((v) => v.trim().toLowerCase());

      const classAttr = el.getAttribute("class") || "";

      const unavailable =
        el.hasAttribute("disabled") ||
        el.getAttribute("aria-disabled") === "true" ||
        el.getAttribute("data-seat-disabled") === "true" ||
        el.getAttribute("data-disabled") === "true" ||
        el.getAttribute("data-available") === "false" ||
        el.getAttribute("data-seat-readonly") === "true" ||
        hasClassKeyword(classAttr, unavailableClassWords) ||
        /\b(occupied|booked|sold|unavailable|blocked|reserved|locked|taken)\b/i.test(
          `${aria} ${title}`,
        ) ||
        statusAttrs.some((s) => unavailableStates.has(s));

      const selected =
        el.getAttribute("aria-selected") === "true" ||
        el.getAttribute("aria-checked") === "true" ||
        el.getAttribute("aria-pressed") === "true" ||
        el.getAttribute("data-seat-state") === "selected" ||
        el.getAttribute("data-seat-status") === "selected" ||
        el.getAttribute("data-state") === "selected" ||
        el.getAttribute("data-selected") === "true" ||
        el.getAttribute("data-seat-selected") === "true" ||
        hasClassKeyword(classAttr, selectedClassWords) ||
        (!/\b(unselected|not selected|deselected)\b/i.test(aria) &&
          /\bselected\b/i.test(aria));

      const rawCategory = (
        el.getAttribute("data-category") ||
        el.getAttribute("data-seat-category") ||
        el.getAttribute("data-tier") ||
        ""
      )
        .trim()
        .toLowerCase();
      const category = knownCategories.has(rawCategory)
        ? (rawCategory as SeatCategory)
        : undefined;

      result.push({
        id: token,
        token,
        row,
        number,
        label,
        status: unavailable ? "occupied" : "available",
        selected,
        category,
        x: box.x,
        y: box.y,
        width: box.width,
      });
    }
  };

  parseNodes(Array.from(document.querySelectorAll(selector)));

  if (!result.length) {
    const deepNodes: Element[] = [];
    const visited = new Set<Document | ShadowRoot>();
    const collectDeep = (root: Document | ShadowRoot) => {
      if (visited.has(root)) return;
      visited.add(root);
      const all = root.querySelectorAll("*");
      for (let i = 0; i < all.length; i++) {
        const node = all[i];
        const shadow = (node as HTMLElement).shadowRoot;
        if (shadow) {
          clearStaleTokens(shadow);
          deepNodes.push(...Array.from(shadow.querySelectorAll(selector)));
          collectDeep(shadow);
        }
        if (node.tagName === "IFRAME") {
          try {
            const doc = (node as HTMLIFrameElement).contentDocument;
            if (doc) {
              clearStaleTokens(doc);
              deepNodes.push(...Array.from(doc.querySelectorAll(selector)));
              collectDeep(doc);
            }
          } catch {
            /* ignore cross-origin iframe */
          }
        }
      }
    };
    collectDeep(document);
    if (deepNodes.length) parseNodes(deepNodes);
  }

  return result;
}
