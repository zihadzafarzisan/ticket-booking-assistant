import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { readFile, stat } from "node:fs/promises";
import { resolve, sep, extname } from "node:path";
import type { BotRunner } from "./runner";
import {
  SEAT_MAP_ID_PATTERN,
  SeatMapNotFoundError,
  type LiveInventoryService,
} from "./live-inventory";
import type { CredentialStore } from "./credentials";
import type { BotNotifier } from "./notifier";
import {
  renderDemoCheckoutHtml,
  renderDemoSeatMapHtml,
  type DemoSandboxService,
} from "./demo-sandbox";
import {
  validateBrowserEndpoint,
  type BrowserConnection,
} from "./browser-connection";
import {
  STAR_CINEPLEX_LOCATIONS,
  TIME_SLOT_CONFIG,
} from "../../packages/core/src";

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}
async function body(req: IncomingMessage): Promise<Record<string, unknown>> {
  if (!req.headers["content-type"]?.includes("application/json"))
    throw new HttpError(415, "Send JSON requests.");
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    totalBytes += buf.length;
    if (totalBytes > 32_768)
      throw new HttpError(413, "Request is too large.");
    chunks.push(buf);
  }
  const value = Buffer.concat(chunks).toString("utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(value || "{}");
  } catch {
    throw new HttpError(400, "Invalid JSON.");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new HttpError(400, "Request body must be a JSON object.");
  }
  return parsed as Record<string, unknown>;
}
function json(res: ServerResponse, status: number, value: unknown) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(JSON.stringify(value));
}
function html(
  res: ServerResponse,
  status: number,
  content: string,
  headOnly = false,
) {
  res.writeHead(status, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "same-origin",
  });
  res.end(headOnly ? undefined : content);
}
export interface ServerOptions {
  credentials?: CredentialStore;
  browserConnection?: BrowserConnection;
  notifier?: BotNotifier;
  inventory?: LiveInventoryService;
  demoSandbox?: DemoSandboxService;
  staticDirectory?: string;
  devHandler?: (req: IncomingMessage, res: ServerResponse) => void;
}
export function createBotServer(
  runner: BotRunner,
  options: ServerOptions = {},
) {
  const connections = new Set<{ res: ServerResponse; cleanup: () => void }>();
  let closing = false;
  const server = createServer(async (req, res) => {
    try {
      const host = req.headers.host || "";
      if (!/^(localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/.test(host))
        throw new HttpError(403, "This bot accepts local requests only.");
      if (req.headers.origin && req.headers.origin !== `http://${host}`)
        throw new HttpError(403, "Cross-origin requests are not allowed.");
      const url = new URL(req.url || "/", `http://${host}`);
      const route = url.pathname;
      if (route.startsWith("/api/")) {
        if (req.method === "GET" && route === "/api/health") {
          json(res, 200, { ok: true, service: "movie-ticket-bot" });
          return;
        }
        if (req.method === "GET" && route === "/api/config") {
          json(res, 200, {
            locations: STAR_CINEPLEX_LOCATIONS,
            timeSlots: TIME_SLOT_CONFIG,
          });
          return;
        }
        if (req.method === "GET" && route === "/api/settings") {
          if (!options.credentials || !options.browserConnection)
            throw new HttpError(503, "Browser settings are unavailable.");
          json(res, 200, {
            browser: options.browserConnection.settings(),
            credentials: options.credentials.status(),
            ...(options.notifier ? { notifier: options.notifier.status() } : {}),
          });
          return;
        }
        if (req.method === "GET" && route === "/api/state") {
          json(res, 200, runner.snapshot());
          return;
        }
        if (req.method === "GET" && route === "/api/live") {
          if (!options.inventory)
            throw new HttpError(
              503,
              "The live inventory service is unavailable.",
            );
          json(res, 200, options.inventory.snapshot());
          return;
        }
        if (req.method === "GET" && route === "/api/live/halls") {
          if (!options.inventory)
            throw new HttpError(
              503,
              "The live inventory service is unavailable.",
            );
          const snap = options.inventory.snapshot();
          const locationFilter = url.searchParams.get("locationId")?.trim();
          const venueFilter = url.searchParams.get("venueId")?.trim();
          const halls = snap.halls.filter(
            (hall) =>
              (!locationFilter || hall.locationId === locationFilter) &&
              (!venueFilter || hall.branchId === venueFilter),
          );
          json(res, 200, {
            status: snap.status,
            ...(snap.fetchedAt ? { fetchedAt: snap.fetchedAt } : {}),
            branches: snap.branches,
            halls,
          });
          return;
        }
        const seatMapMatch = route.match(/^\/api\/live\/seat-map(?:\/([^/]+))?$/);
        if (req.method === "GET" && seatMapMatch) {
          if (!options.inventory)
            throw new HttpError(
              503,
              "The live inventory service is unavailable.",
            );
          let pathId: string | undefined;
          if (seatMapMatch[1]) {
            try {
              pathId = decodeURIComponent(seatMapMatch[1]).trim();
            } catch {
              throw new HttpError(400, "Invalid seat map ID.");
            }
          }
          const querySeatMapId = url.searchParams.get("seatMapId")?.trim() || undefined;
          const queryHallId = url.searchParams.get("hallId")?.trim() || undefined;
          const queryShowId = url.searchParams.get("showId")?.trim() || undefined;
          const directId = pathId || querySeatMapId;
          if (!directId && !queryHallId && !queryShowId) {
            throw new HttpError(
              400,
              "Provide a seatMapId, hallId, or showId.",
            );
          }
          if (directId && !SEAT_MAP_ID_PATTERN.test(directId)) {
            throw new HttpError(400, "Invalid seat map ID.");
          }
          const resolvedId = directId
            ? directId
            : options.inventory.resolveSeatMapId({
                hallId: queryHallId,
                showId: queryShowId,
              });
          if (!resolvedId) {
            throw new HttpError(404, "Seat map not found for the requested hall or show.");
          }
          try {
            const layout = await options.inventory.getSeatMap(resolvedId);
            json(res, 200, layout);
          } catch (error) {
            if (error instanceof SeatMapNotFoundError) {
              throw new HttpError(404, "Seat map not found.");
            }
            if ((error as Error).message === "Invalid seat map ID.") {
              throw new HttpError(400, "Invalid seat map ID.");
            }
            throw new HttpError(
              502,
              `Could not fetch Star Cineplex seat map: ${(error as Error).message}`,
            );
          }
          return;
        }
        if (req.method === "GET" && route === "/api/demo-sandbox") {
          if (!options.demoSandbox)
            throw new HttpError(
              503,
              "The demo sandbox service is unavailable.",
            );
          json(res, 200, options.demoSandbox.snapshot());
          return;
        }
        if (req.method === "GET" && route === "/api/events") {
          if (closing) {
            res.writeHead(503, { Connection: "close" });
            res.end();
            return;
          }
          res.writeHead(200, {
            "Content-Type": "text/event-stream",
            "Cache-Control": "no-cache",
            Connection: "keep-alive",
            "X-Content-Type-Options": "nosniff",
          });
          let closed = false;
          const safeWrite = (chunk: string) => {
            if (closed || res.destroyed || res.writableEnded) return;
            try {
              res.write(chunk);
            } catch {
              cleanup();
            }
          };
          const send = () => {
            safeWrite(
              `event: snapshot\ndata: ${JSON.stringify(runner.snapshot())}\n\n`,
            );
          };
          const sendInventory = () => {
            if (options.inventory)
              safeWrite(
                `event: inventory\ndata: ${JSON.stringify(options.inventory.snapshot())}\n\n`,
              );
          };
          const sendSandbox = () => {
            if (options.demoSandbox)
              safeWrite(
                `event: demo-sandbox\ndata: ${JSON.stringify(options.demoSandbox.snapshot())}\n\n`,
              );
          };
          const unsubscribe = runner.subscribe(send);
          const unsubscribeInventory =
            options.inventory?.subscribe(sendInventory);
          const unsubscribeSandbox =
            options.demoSandbox?.subscribe(sendSandbox);
          const keepalive = setInterval(() => {
            safeWrite(": keepalive\n\n");
          }, 15_000);
          keepalive.unref?.();
          const entry = {
            res,
            cleanup: () => {},
          };
          const cleanup = () => {
            if (closed) return;
            closed = true;
            clearInterval(keepalive);
            unsubscribe();
            unsubscribeInventory?.();
            unsubscribeSandbox?.();
            connections.delete(entry);
          };
          entry.cleanup = cleanup;
          connections.add(entry);
          send();
          sendInventory();
          sendSandbox();
          res.on("close", cleanup);
          res.on("error", cleanup);
          return;
        }
        if (req.method === "POST") {
          if (req.headers["x-ticket-bot"] !== "dashboard")
            throw new HttpError(403, "A dashboard request header is required.");
          const input = await body(req);
          if (
            route === "/api/settings/credentials" ||
            route === "/api/settings/credentials/clear"
          ) {
            if (!options.credentials)
              throw new HttpError(503, "Credential storage is unavailable.");
            json(
              res,
              200,
              route.endsWith("/clear")
                ? await options.credentials.clear()
                : await options.credentials.save(input),
            );
            return;
          }
          if (route === "/api/settings/browser") {
            if (!options.browserConnection)
              throw new HttpError(503, "Browser settings are unavailable.");
            if (
              runner
                .snapshot()
                .tasks.some(
                  (task) =>
                    ["scanning", "selecting", "awaiting_payment"].includes(
                      task.status,
                    ) ||
                    (task.status === "monitoring" &&
                      task.input?.refreshBrowserPage !== false),
                )
            )
              throw new HttpError(
                409,
                "Stop active seat searches and complete open payments before changing the browser connection.",
              );
            // Validate and persist before disconnecting a working session.
            validateBrowserEndpoint(input.endpoint);
            const saved = await options.browserConnection.configure(input);
            await runner.browser.close();
            runner.notifyBrowserChange?.();
            json(res, 200, saved);
            return;
          }
          if (route === "/api/settings/notifier") {
            if (!options.notifier)
              throw new HttpError(503, "Notifier settings are unavailable.");
            json(res, 200, await options.notifier.configure(input));
            return;
          }
          if (route === "/api/settings/notifier/test") {
            if (!options.notifier)
              throw new HttpError(503, "Notifier is unavailable.");
            const result = await options.notifier.sendTest();
            json(res, 200, { ...result, status: options.notifier.status() });
            return;
          }
          if (route === "/api/live/refresh") {
            if (!options.inventory)
              throw new HttpError(
                503,
                "The live inventory service is unavailable.",
              );
            void options.inventory.refresh().catch(() => {});
            json(res, 202, { ok: true });
            return;
          }
          if (route === "/api/demo-sandbox/reset") {
            if (!options.demoSandbox)
              throw new HttpError(
                503,
                "The demo sandbox service is unavailable.",
              );
            const prevState = options.demoSandbox.snapshot();
            const toStop = new Set<string>();
            if (prevState.activeTaskId) toStop.add(prevState.activeTaskId);
            for (const task of runner.snapshot().tasks) {
              if (
                task.input.source === "sandbox" &&
                !["stopped", "completed"].includes(task.status)
              ) {
                toStop.add(task.id);
              }
            }
            for (const id of toStop) {
              try {
                await runner.stop(id);
              } catch {
                /* ignore missing task */
              }
            }
            const nextState = options.demoSandbox.reset({
              movieTitle:
                typeof input.movieTitle === "string"
                  ? input.movieTitle
                  : undefined,
              occupiedSeats: Array.isArray(input.occupiedSeats)
                ? input.occupiedSeats
                : undefined,
            });
            json(res, 200, nextState);
            return;
          }
          if (route === "/api/demo-sandbox/release") {
            if (!options.demoSandbox)
              throw new HttpError(
                503,
                "The demo sandbox service is unavailable.",
              );
            json(res, 200, options.demoSandbox.release());
            return;
          }
          if (route === "/api/demo-sandbox/start-bot") {
            if (!options.demoSandbox)
              throw new HttpError(
                503,
                "The demo sandbox service is unavailable.",
              );
            const prevState = options.demoSandbox.snapshot();
            if (prevState.activeTaskId) {
              try {
                const existing = runner.get(prevState.activeTaskId);
                if (!["stopped", "completed"].includes(existing.status)) {
                  await runner.stop(prevState.activeTaskId);
                }
              } catch {
                /* ignore missing task */
              }
            }
            if (typeof input.movieTitle === "string" && input.movieTitle.trim()) {
              options.demoSandbox.setMovieTitle(input.movieTitle);
            }
            if (Array.isArray(input.occupiedSeats)) {
              options.demoSandbox.setOccupiedSeats(input.occupiedSeats);
            }
            const state = options.demoSandbox.snapshot();
            const targetSeats = Array.isArray(input.targetSeats)
              ? input.targetSeats.filter(
                  (seat: unknown): seat is string =>
                    typeof seat === "string" && seat.trim().length > 0,
                )
              : [];
            const allowedRows = Array.isArray(input.allowedRows)
              ? input.allowedRows
              : [];
            const requiredSeats =
              input.requiredSeats !== undefined
                ? Number(input.requiredSeats)
                : targetSeats.length > 0
                  ? targetSeats.length
                  : 2;
            const intervalSeconds =
              input.intervalSeconds !== undefined
                ? Number(input.intervalSeconds)
                : 2;
            const exactSeatsOnly =
              targetSeats.length > 0 && input.exactSeatsOnly === true;
            const task = await runner.create({
              movieName: state.movieTitle,
              targetDate: state.date,
              requiredSeats,
              mode: "monitor",
              source: "sandbox",
              intervalSeconds,
              allowedRows,
              preferredTimes: [],
              locationIds: [],
              preferredCategory: "any",
              rowPreference: "center",
              strategy: "best",
              keepTogether: true,
              autoReserve: true,
              openPaymentGateway: true,
              refreshBrowserPage: true,
              targetShowId: state.showId,
              targetMovieId: state.movieId,
              ...(targetSeats.length ? { targetSeats } : {}),
              exactSeatsOnly,
            });
            const sandbox = options.demoSandbox.setActiveTaskId(task.id);
            json(res, 201, { task, sandbox });
            return;
          }
          if (route === "/api/tasks") {
            json(res, 201, await runner.create(input));
            return;
          }
          if (
            route === "/api/browser/open" ||
            route === "/api/browser/connect"
          ) {
            if (
              route === "/api/browser/open" &&
              options.browserConnection &&
              runner.browser.status().mode === "regular"
            )
              await options.browserConnection.openRegular();
            await runner.browser.openSession(route === "/api/browser/connect");
            runner.notifyBrowserChange?.();
            json(res, 200, runner.browser.status());
            return;
          }
          const match = route.match(
            /^\/api\/tasks\/([a-f0-9-]+)\/(stop|resume|check|reserve|complete|remove|focus|update)$/,
          );
          if (match) {
            const [, id, action] = match;
            runner.get(id);
            if (action === "update") {
              json(res, 200, await runner.update(id, input));
              return;
            }
            if (action === "check") {
              void runner
                .check(id)
                .catch((error) => console.error("Check:", error));
              json(res, 202, { ok: true });
              return;
            }
            if (action === "stop") {
              await runner.stop(id);
            }
            if (action === "resume") {
              await runner.resume(id);
            }
            if (action === "complete") {
              await runner.complete(id);
            }
            if (action === "remove") {
              await runner.remove(id);
            }
            if (action === "focus") {
              if (typeof input.key !== "string" || !input.key.trim())
                throw new HttpError(400, "Seat option key is required.");
              await runner.focus(id, input.key);
            }
            if (action === "reserve") {
              const task = runner.get(id);
              if (
                task.input.source === "demo" ||
                task.status === "stopped" ||
                task.status === "completed" ||
                task.status === "selecting" ||
                task.status === "scanning"
              )
                throw new HttpError(
                  409,
                  "This task cannot start a reservation right now.",
                );
              if (
                input.key !== undefined &&
                typeof input.key !== "string"
              )
                throw new HttpError(400, "Invalid seat option key.");
              const key = typeof input.key === "string" ? input.key : undefined;
              if (key && !task.results.some((r) => r.key === key))
                throw new HttpError(404, "Seat option not found.");
              void runner
                .reserve(id, key)
                .catch((error) => console.error("Reservation:", error));
              json(res, 202, { ok: true });
              return;
            }
            json(res, 200, { ok: true });
            return;
          }
        }
        throw new HttpError(404, "API route not found.");
      }
      if (route.startsWith("/demo-cinema/")) {
        if (!options.demoSandbox)
          throw new HttpError(
            503,
            "The demo sandbox service is unavailable.",
          );
        const seatsMatch = route.match(
          /^\/demo-cinema\/shows\/([^/]+)\/seats$/,
        );
        if (
          seatsMatch &&
          (req.method === "GET" || req.method === "HEAD")
        ) {
          const requestedShowId = decodeURIComponent(seatsMatch[1]);
          if (requestedShowId !== options.demoSandbox.showId)
            throw new HttpError(404, "Demo cinema show not found.");
          html(
            res,
            200,
            renderDemoSeatMapHtml(options.demoSandbox.snapshot()),
            req.method === "HEAD",
          );
          return;
        }
        if (
          route === "/demo-cinema/checkout" &&
          (req.method === "GET" || req.method === "HEAD")
        ) {
          const rawSeats = url.searchParams.get("seats") || "";
          const seats = rawSeats
            .split(",")
            .map((seat) => seat.trim())
            .filter(Boolean);
          if (seats.length > 0 && req.method === "GET") {
            options.demoSandbox.recordCheckout(seats);
          }
          const state = options.demoSandbox.snapshot();
          html(
            res,
            200,
            renderDemoCheckoutHtml(
              state,
              seats.length > 0 ? state.bookedSeats : undefined,
            ),
            req.method === "HEAD",
          );
          return;
        }
        if (req.method === "POST" && route === "/demo-cinema/api/select") {
          const input = await body(req);
          const next = options.demoSandbox.recordSeatSelection(
            Array.isArray(input.seats) ? input.seats : [],
          );
          json(res, 200, next);
          return;
        }
        if (req.method === "POST" && route === "/demo-cinema/api/checkout") {
          const input = await body(req);
          const next = options.demoSandbox.recordCheckout(
            Array.isArray(input.seats) ? input.seats : [],
          );
          json(res, 200, next);
          return;
        }
        throw new HttpError(404, "Demo cinema route not found.");
      }
      if (options.devHandler) {
        options.devHandler(req, res);
        return;
      }
      if (req.method !== "GET" && req.method !== "HEAD")
        throw new HttpError(405, "Method not allowed.");
      const root = resolve(options.staticDirectory || "dashboard/dist");
      let pathname: string;
      try {
        pathname = decodeURIComponent(route);
      } catch {
        throw new HttpError(400, "Malformed URL path.");
      }
      let file = resolve(root, `.${pathname}`);
      if (file !== root && !file.startsWith(root + sep))
        throw new HttpError(403, "Invalid path.");
      try {
        if (!(await stat(file)).isFile()) file = resolve(root, "index.html");
      } catch {
        file = resolve(root, "index.html");
      }
      let content: Buffer;
      try {
        content = await readFile(file);
      } catch (readErr) {
        if ((readErr as NodeJS.ErrnoException).code === "ENOENT")
          throw new HttpError(404, "Dashboard assets are not built.");
        throw new HttpError(500, "Unable to read static asset.");
      }
      const mime: Record<string, string> = {
        ".html": "text/html; charset=utf-8",
        ".js": "text/javascript; charset=utf-8",
        ".css": "text/css; charset=utf-8",
        ".svg": "image/svg+xml",
        ".png": "image/png",
        ".ico": "image/x-icon",
      };
      res.writeHead(200, {
        "Content-Type": mime[extname(file)] || "application/octet-stream",
        "Cache-Control": "no-cache",
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "same-origin",
      });
      res.end(req.method === "HEAD" ? undefined : content);
    } catch (error) {
      const err = error as NodeJS.ErrnoException;
      const isInternalFsOrType =
        error instanceof TypeError ||
        error instanceof RangeError ||
        Boolean(err?.code && /^(ENOENT|EACCES|EPERM|EISDIR|EMFILE|ENOSPC)$/.test(err.code));
      const status =
        error instanceof HttpError
          ? error.status
          : err?.message === "Task not found."
            ? 404
            : isInternalFsOrType
              ? 500
              : 400;
      const safeMessage =
        status >= 500
          ? "Internal server error."
          : err?.message || "Bad request.";
      if (!res.headersSent) json(res, status, { error: safeMessage });
      else res.end();
    }
  });
  const closeAllEvents = () => {
    closing = true;
    for (const entry of [...connections]) {
      entry.cleanup();
      if (!entry.res.destroyed) {
        if (!entry.res.writableEnded) {
          entry.res.end();
        }
        entry.res.destroy();
      }
    }
    connections.clear();
    server.closeIdleConnections?.();
  };
  server.on("close", closeAllEvents);
  return {
    server,
    closeEvents: closeAllEvents,
  };
}
