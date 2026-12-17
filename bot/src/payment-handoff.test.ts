import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";
import { isPaymentGatewayUrl, openPaymentGateway } from "./payment-handoff";
import {
  BrowserDriver,
  classifyWaitingRoom,
  detectWaitingRoom,
  sameTargetPage,
  type QueueStateUpdate,
} from "./browser";
import { validateTask } from "./contracts";
import type { Showtime } from "../../packages/core/src";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length) {
    const fn = cleanups.pop();
    if (fn) await fn().catch(() => {});
  }
});

describe("isPaymentGatewayUrl allowlist", () => {
  it("accepts all supported Star Cineplex Bangladesh HTTPS payment gateway hosts", () => {
    const allowed = [
      "https://securepay.sslcommerz.com/gwprocess/v4/gw.php?tx=1",
      "https://pay.sslcommerz.com/session/abc",
      "https://epay.sslcommerz.com/gw/order-1",
      "https://sandbox.sslcommerz.com/gwprocess/v4/gw.php",
      "https://sandbox-gw.sslcommerz.com/pay",
      "https://tokenized.pay.bka.sh/v1/payment",
      "https://checkout.pay.bka.sh/v1/checkout",
      "https://shop.bkash.com/star-cineplex/pay",
      "https://payment.mynagad.com/checkout/123",
      "https://api.mynagad.com/payment/456",
    ];
    for (const url of allowed) {
      expect(isPaymentGatewayUrl(url), url).toBe(true);
    }
  });

  it("rejects attacker domains, non-HTTPS URLs, and URLs with credentials", () => {
    const blocked = [
      "https://securepay.sslcommerz.com.attacker.example/pay",
      "https://checkout.pay.bka.sh.evil.com/pay",
      "https://payment.mynagad.com.phish.test/pay",
      "http://securepay.sslcommerz.com/gwprocess/v4/gw.php",
      "https://user:pass@securepay.sslcommerz.com/pay",
      "https://evil.example.com/checkout",
      "https://starcineplex.com/checkout",
      "not-a-url",
    ];
    for (const url of blocked) {
      expect(isPaymentGatewayUrl(url), url).toBe(false);
    }
  });
});

describe("openPaymentGateway hydration and safety", () => {
  it("waits for client-hydrated checkout gateway buttons (e.g. Pay with SSLCommerz) and never clicks generic Pay now", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cinebot-gw-hydrate-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));

    const context = await chromium.launchPersistentContext(
      join(dir, "profile"),
      { headless: true },
    );
    cleanups.push(() => context.close());

    const gatewayUrl = "https://epay.sslcommerz.com/gw/hydrated-order-1";
    await context.route("https://starcineplex.com/**", (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path === "/checkout-hydrated") {
        return route.fulfill({
          contentType: "text/html",
          body: `<!doctype html><html><body>
            <div id="root"><div role="progressbar" aria-busy="true">Loading checkout...</div></div>
            <script>
              setTimeout(() => {
                document.getElementById("root").innerHTML =
                  '<button onclick="location.href=\\'${gatewayUrl}\\'">Pay with SSLCommerz</button>';
              }, 350);
            </script>
          </body></html>`,
        });
      }
      return route.fulfill({
        contentType: "text/html",
        body: '<!doctype html><html><body><button onclick="window.charged=true">Pay now</button></body></html>',
      });
    });
    await context.route("https://epay.sslcommerz.com/**", (route) =>
      route.fulfill({
        contentType: "text/html",
        body: '<h1>SSLCommerz Gateway</h1><button onclick="window.paymentSubmitted=true">Pay now</button>',
      }),
    );

    const page = await context.newPage();
    await page.goto("https://starcineplex.com/checkout-hydrated");
    // Path must be /checkout or /payment; let's test /checkout directly
    const hydratedPage = await context.newPage();
    await context.route("https://starcineplex.com/checkout", (route) =>
      route.fulfill({
        contentType: "text/html",
        body: `<!doctype html><html><body>
          <div id="root"><div role="progressbar" aria-busy="true">Loading checkout...</div></div>
          <script>
            setTimeout(() => {
              document.getElementById("root").innerHTML =
                '<button onclick="location.href=\\'${gatewayUrl}\\'">Pay with SSLCommerz</button>';
            }, 350);
          </script>
        </body></html>`,
      }),
    );
    await hydratedPage.goto("https://starcineplex.com/checkout");
    const result = await openPaymentGateway(
      hydratedPage,
      undefined,
      { submitted: false },
      new AbortController().signal,
    );
    expect(result.ready).toBe(true);
    expect(result.page.url()).toBe(gatewayUrl);
    expect(
      await result.page.evaluate(
        () =>
          (window as unknown as { paymentSubmitted?: boolean })
            .paymentSubmitted,
      ),
    ).toBeUndefined();

    // Generic "Pay now" alone on /payment must NEVER be clicked
    await page.goto("https://starcineplex.com/payment");
    const manual = await openPaymentGateway(
      page,
      undefined,
      { submitted: false },
      new AbortController().signal,
    );
    expect(manual.ready).toBe(false);
    expect(
      await page.evaluate(
        () => (window as unknown as { charged?: boolean }).charged,
      ),
    ).toBeUndefined();
  }, 20_000);
});

describe("individual payment gateway tabs for simultaneous missions", () => {
  it("opens 3 separate payment gateway tabs for 3 simultaneous missions (including 2 on the same show) and focuses each individually", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cinebot-3-gateways-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));

    const context = await chromium.launchPersistentContext(
      join(dir, "profile"),
      { headless: true },
    );
    cleanups.push(() => context.close());

    const gatewayUrls = [
      "https://securepay.sslcommerz.com/gwprocess/v4/gw.php?mission=1",
      "https://tokenized.pay.bka.sh/v1/payment?mission=2",
      "https://payment.mynagad.com/checkout/mission-3",
    ];
    let checkoutIndex = 0;

    await context.route("https://starcineplex.com/**", (route) => {
      const parsed = new URL(route.request().url());
      if (parsed.pathname === "/checkout") {
        const seats = parsed.searchParams.get("seats") || "";
        const gw = gatewayUrls[checkoutIndex++] || gatewayUrls[0];
        return route.fulfill({
          contentType: "text/html",
          body: `<!doctype html><html><body>
            <h1>Checkout (${seats})</h1>
            <button onclick="location.href='${gw}'">Proceed to payment</button>
          </body></html>`,
        });
      }
      return route.fulfill({
        contentType: "text/html",
        body: `<!doctype html><html><body>
          <div style="display:flex;gap:6px">
            ${[1, 2, 3, 4, 5, 6]
              .map(
                (n) =>
                  `<button type="button" data-seat-label="E${n}" aria-selected="false" style="width:32px;height:32px" onclick="this.setAttribute('aria-selected', this.getAttribute('aria-selected') === 'true' ? 'false' : 'true'); const sel = Array.from(document.querySelectorAll('[aria-selected=true]')).map(b => b.textContent); document.getElementById('proceed').disabled = sel.length === 0; document.getElementById('proceed').dataset.seats = sel.join(',');">E${n}</button>`,
              )
              .join("")}
          </div>
          <button id="proceed" disabled onclick="location.href='/checkout?seats=' + encodeURIComponent(this.dataset.seats)">Proceed to checkout</button>
        </body></html>`,
      });
    });

    for (const pattern of [
      "https://securepay.sslcommerz.com/**",
      "https://tokenized.pay.bka.sh/**",
      "https://payment.mynagad.com/**",
    ]) {
      await context.route(pattern, (route) =>
        route.fulfill({
          contentType: "text/html",
          body: `<!doctype html><html><body><h1>Hosted Payment Gateway</h1><p>${route.request().url()}</p><button onclick="window.paymentSubmitted=true">Pay now</button></body></html>`,
        }),
      );
    }

    const driver = new BrowserDriver(join(dir, "unused"), true);
    Object.assign(driver, { context });

    const makeShow = (id: string): Showtime => ({
      id,
      movie: { id: `m-${id}`, title: `Film ${id}` },
      cinema: { id: "star-cineplex", name: "Star Cineplex", location: "Dhaka" },
      hall: { id: "h1", name: "Hall 1", screenType: "standard", capacity: 6 },
      date: "2099-12-01",
      time: "19:00",
      screenType: "standard",
      price: 550,
      currency: "BDT",
      availableSeats: 6,
      totalSeats: 6,
      bookingUrl: `https://starcineplex.com/shows/${id}/seats`,
    });

    const showA = makeShow("show-shared");
    const showB = makeShow("show-shared"); // Same show as Mission 1!
    const showC = makeShow("show-other");

    const makeInput = (targetSeats: string[]) =>
      validateTask({
        movieName: "Concurrent Gateway Film",
        targetDate: "2099-12-01",
        requiredSeats: 2,
        mode: "monitor",
        source: "live",
        allowedRows: ["E"],
        targetSeats,
        exactSeatsOnly: true,
        openPaymentGateway: true,
        autoReserve: true,
      });

    const signal = new AbortController().signal;
    const [res1, res2, res3] = await Promise.all([
      driver.reserve("mission-1", showA, makeInput(["E1", "E2"]), signal),
      driver.reserve("mission-2", showB, makeInput(["E5", "E6"]), signal),
      driver.reserve("mission-3", showC, makeInput(["E3", "E4"]), signal),
    ]);

    expect(res1.status).toBe("awaiting_payment");
    expect(res2.status).toBe("awaiting_payment");
    expect(res3.status).toBe("awaiting_payment");
    expect(res1.selectedSeats).toEqual(["E1", "E2"]);
    expect(res2.selectedSeats).toEqual(["E5", "E6"]);
    expect(res3.selectedSeats).toEqual(["E3", "E4"]);

    // Each mission holds its own unique payment gateway URL
    const returnedUrls = [res1.url, res2.url, res3.url];
    expect(new Set(returnedUrls).size).toBe(3);
    for (const url of returnedUrls) {
      expect(isPaymentGatewayUrl(url)).toBe(true);
    }

    // All 3 payment gateway tabs remain simultaneously open as 3 distinct Page instances
    const openPages = context.pages().filter((p) => !p.isClosed());
    const gwPages = returnedUrls.map((url) =>
      openPages.find((p) => p.url() === url),
    );
    expect(gwPages.every(Boolean)).toBe(true);
    expect(new Set(gwPages).size).toBe(3);

    // focus(taskId, show) focuses each mission's exact individual payment gateway tab
    const spies = gwPages.map((p) => vi.spyOn(p!, "bringToFront"));
    await driver.focus("mission-1", showA, "live");
    await driver.focus("mission-2", showB, "live");
    await driver.focus("mission-3", showC, "live");
    expect(spies[0]).toHaveBeenCalledTimes(1);
    expect(spies[1]).toHaveBeenCalledTimes(1);
    expect(spies[2]).toHaveBeenCalledTimes(1);

    // Cancelling mission-1 must NOT close its already-open payment gateway tab
    await driver.cancel("mission-1");
    expect(gwPages[0]!.isClosed()).toBe(false);
    expect(gwPages[1]!.isClosed()).toBe(false);
    expect(gwPages[2]!.isClosed()).toBe(false);
  }, 30_000);
});

describe("stale pre-selected seat auto-clear and checkout conflict fallback", () => {
  it("auto-clears stray pre-selected seats before locking targets, hands off if stray clear fails, and retries fallback on checkout conflict", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cinebot-edge-dom-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));

    const context = await chromium.launchPersistentContext(
      join(dir, "profile"),
      { headless: true },
    );
    cleanups.push(() => context.close());

    await context.route("https://starcineplex.com/**", (route) => {
      const parsed = new URL(route.request().url());
      if (parsed.pathname === "/checkout") {
        return route.fulfill({
          contentType: "text/html",
          body: `<!doctype html><html><body><h1>Checkout (${parsed.searchParams.get("seats")})</h1></body></html>`,
        });
      }
      if (parsed.pathname.includes("show-stray-clearable")) {
        return route.fulfill({
          contentType: "text/html",
          body: `<!doctype html><html><body>
            <div style="display:flex;gap:6px">
              ${[1, 2, 3, 4, 5, 6]
                .map(
                  (n) =>
                    `<button type="button" data-seat-label="E${n}" aria-selected="${n === 1 ? "true" : "false"}" style="width:32px;height:32px" onclick="this.setAttribute('aria-selected', this.getAttribute('aria-selected') === 'true' ? 'false' : 'true'); const sel = Array.from(document.querySelectorAll('[aria-selected=true]')).map(b => b.textContent); document.getElementById('proceed').disabled = sel.length === 0; document.getElementById('proceed').dataset.seats = sel.join(',');">E${n}</button>`,
                )
                .join("")}
            </div>
            <button id="proceed" data-seats="E1" onclick="location.href='/checkout?seats=' + encodeURIComponent(this.dataset.seats)">Proceed to checkout</button>
          </body></html>`,
        });
      }
      if (parsed.pathname.includes("show-stray-stuck")) {
        return route.fulfill({
          contentType: "text/html",
          body: `<!doctype html><html><body>
            <div style="display:flex;gap:6px">
              ${[1, 2, 3, 4, 5, 6]
                .map(
                  (n) =>
                    `<button type="button" data-seat-label="E${n}" aria-selected="${n === 1 ? "true" : "false"}" style="width:32px;height:32px">E${n}</button>`,
                )
                .join("")}
            </div>
            <button id="proceed">Proceed to checkout</button>
          </body></html>`,
        });
      }
      // show-checkout-conflict: first checkout with E5,E6 shows conflict alert & marks E5 occupied; retry with fallback succeeds
      return route.fulfill({
        contentType: "text/html",
        body: `<!doctype html><html><body>
          <div id="alert" role="alert" style="display:none"></div>
          <div style="display:flex;gap:6px">
            ${[1, 2, 3, 4, 5, 6]
              .map(
                (n) =>
                  `<button type="button" data-seat-label="E${n}" aria-selected="false" style="width:32px;height:32px" onclick="if (this.disabled) return; this.setAttribute('aria-selected', this.getAttribute('aria-selected') === 'true' ? 'false' : 'true'); const sel = Array.from(document.querySelectorAll('[aria-selected=true]')).map(b => b.textContent); document.getElementById('proceed').disabled = sel.length === 0; document.getElementById('proceed').dataset.seats = sel.join(',');">E${n}</button>`,
              )
              .join("")}
          </div>
          <button id="proceed" disabled onclick="const s = this.dataset.seats || ''; if (s.includes('E5')) { const a = document.getElementById('alert'); a.style.display = 'block'; a.textContent = 'Seat E5 already taken'; const b5 = document.querySelector('[data-seat-label=E5]'); b5.setAttribute('aria-selected', 'false'); b5.disabled = true; b5.setAttribute('data-status', 'occupied'); } else { location.href='/checkout?seats=' + encodeURIComponent(s); }">Proceed to checkout</button>
        </body></html>`,
      });
    });

    const driver = new BrowserDriver(join(dir, "unused"), true);
    Object.assign(driver, { context });

    const makeShow = (id: string): Showtime => ({
      id,
      movie: { id: "m1", title: "Edge Film" },
      cinema: { id: "star-cineplex", name: "Star Cineplex", location: "Dhaka" },
      hall: { id: "h1", name: "Hall 1", screenType: "standard", capacity: 6 },
      date: "2099-12-01",
      time: "19:00",
      screenType: "standard",
      price: 550,
      currency: "BDT",
      availableSeats: 6,
      totalSeats: 6,
      bookingUrl: `https://starcineplex.com/shows/${id}/seats`,
    });

    const signal = new AbortController().signal;

    // 1. Clearable stray seat E1 is automatically deselected before locking E5, E6
    const clearedRes = await driver.reserve(
      "task-stray-ok",
      makeShow("show-stray-clearable"),
      validateTask({
        movieName: "Edge Film",
        targetDate: "2099-12-01",
        requiredSeats: 2,
        source: "live",
        allowedRows: ["E"],
        targetSeats: ["E5", "E6"],
        exactSeatsOnly: true,
      }),
      signal,
    );
    expect(clearedRes.status).toBe("awaiting_payment");
    expect(clearedRes.selectedSeats).toEqual(["E5", "E6"]);
    expect(clearedRes.url).toContain("seats=E5%2CE6");

    // 2. Unclearable stray seat E1 safely hands off to awaiting_user
    const stuckRes = await driver.reserve(
      "task-stray-stuck",
      makeShow("show-stray-stuck"),
      validateTask({
        movieName: "Edge Film",
        targetDate: "2099-12-01",
        requiredSeats: 2,
        source: "live",
        allowedRows: ["E"],
        targetSeats: ["E5", "E6"],
        exactSeatsOnly: true,
      }),
      signal,
    );
    expect(stuckRes.status).toBe("awaiting_user");
    expect(stuckRes.message).toContain("could not be cleared automatically");

    // 3. Checkout seat-conflict alert triggers rollback + fresh contiguous fallback retry
    const conflictRes = await driver.reserve(
      "task-conflict-retry",
      makeShow("show-checkout-conflict"),
      validateTask({
        movieName: "Edge Film",
        targetDate: "2099-12-01",
        requiredSeats: 2,
        source: "live",
        allowedRows: ["E"],
        targetSeats: ["E5", "E6"],
        exactSeatsOnly: false,
      }),
      signal,
    );
    expect(conflictRes.status).toBe("awaiting_payment");
    expect(conflictRes.selectedSeats).toHaveLength(2);
    expect(conflictRes.selectedSeats).not.toContain("E5");
    expect(conflictRes.url).toContain("/checkout?seats=");
  }, 30_000);

  it("matches kichole.com -> starcineplex.com redirected show pages in sameTargetPage and locks live starcineplex.com descending-row DOM", async () => {
    expect(
      sameTargetPage(
        "https://starcineplex.com/shows/6dbd24d6-7b6b-47e9-81f2-3abd154e19c4/seats",
        "https://kichole.com/shows/6dbd24d6-7b6b-47e9-81f2-3abd154e19c4/seats?tenant=star-cineplex",
      ),
    ).toBe(true);
    expect(
      sameTargetPage(
        "https://starcineplex.com/shows/show-a/seats",
        "https://kichole.com/shows/show-b/seats?tenant=star-cineplex",
      ),
    ).toBe(false);
    expect(
      sameTargetPage(
        "https://evil.example/shows/show-a/seats",
        "https://kichole.com/shows/show-a/seats?tenant=star-cineplex",
      ),
    ).toBe(false);

    const dir = await mkdtemp(join(tmpdir(), "cinebot-live-dom-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));

    const context = await chromium.launchPersistentContext(
      join(dir, "profile"),
      { headless: true },
    );
    cleanups.push(() => context.close());

    // Exact live starcineplex.com DOM structure: descending left-to-right seats (A19, A18, A17 + 240px aisle + A12),
    // sold seat via aria-disabled="true" (no HTML disabled attr), Continue button rendered only once >= 1 seat selected.
    await context.route("https://starcineplex.com/**", (route) => {
      const parsed = new URL(route.request().url());
      if (parsed.pathname === "/checkout") {
        return route.fulfill({
          contentType: "text/html",
          body: `<!doctype html><html><body><h1>Checkout (${parsed.searchParams.get("seats")})</h1></body></html>`,
        });
      }
      return route.fulfill({
        contentType: "text/html",
        body: `<!doctype html><html><body>
          <div style="position:relative;height:120px">
            <button type="button" role="gridcell" aria-selected="false" aria-label="Row A seat A19, available, Lounger, ৳400" data-seat-id="A19" data-seat-state="available" data-status="available" data-category="lounger" style="position:absolute;left:211px;width:44px;height:44px"><span aria-hidden="true">A19</span></button>
            <button type="button" role="gridcell" aria-selected="false" aria-label="Row A seat A18, available, Lounger, ৳400" data-seat-id="A18" data-seat-state="available" data-status="available" data-category="lounger" style="position:absolute;left:259px;width:44px;height:44px"><span aria-hidden="true">A18</span></button>
            <button type="button" role="gridcell" aria-selected="false" aria-disabled="true" aria-label="Row A seat A17, sold, Lounger, ৳400" data-seat-id="A17" data-seat-state="sold" data-status="booked" data-category="lounger" style="position:absolute;left:307px;width:44px;height:44px"><span aria-hidden="true">A17</span></button>
            <button type="button" role="gridcell" aria-selected="false" aria-label="Row A seat A12, available, Lounger, ৳400" data-seat-id="A12" data-seat-state="available" data-status="available" data-category="lounger" style="position:absolute;left:547px;width:44px;height:44px"><span aria-hidden="true">A12</span></button>
          </div>
          <div id="bar"></div>
          <script>
            document.querySelectorAll('[data-seat-id]').forEach((btn) => {
              btn.addEventListener('click', () => {
                if (btn.getAttribute('aria-disabled') === 'true') return;
                const next = btn.getAttribute('aria-selected') !== 'true';
                btn.setAttribute('aria-selected', String(next));
                btn.setAttribute('data-seat-state', next ? 'selected' : 'available');
                const sel = Array.from(document.querySelectorAll('[aria-selected="true"]')).map((b) => b.getAttribute('data-seat-id'));
                document.getElementById('bar').innerHTML = sel.length
                  ? '<button type="button" onclick="location.href=\\'/checkout?seats=' + encodeURIComponent(sel.join(',')) + '\\'">Continue</button>'
                  : '';
              });
            });
          </script>
        </body></html>`,
      });
    });

    const driver = new BrowserDriver(join(dir, "unused"), true);
    Object.assign(driver, { context });

    const show: Showtime = {
      id: "6dbd24d6-7b6b-47e9-81f2-3abd154e19c4",
      movie: { id: "m-clayface", title: "Clayface" },
      cinema: { id: "star-cineplex", name: "Star Cineplex (SKS Tower)", location: "Dhaka" },
      hall: { id: "h1", name: "Hall 1", screenType: "standard", capacity: 264 },
      date: "2099-12-01",
      time: "11:45",
      screenType: "standard",
      price: 400,
      currency: "BDT",
      availableSeats: 3,
      totalSeats: 4,
      bookingUrl: "https://starcineplex.com/shows/6dbd24d6-7b6b-47e9-81f2-3abd154e19c4/seats",
    };

    const res = await driver.reserve(
      "task-live-dom",
      show,
      validateTask({
        movieName: "Clayface",
        targetDate: "2099-12-01",
        requiredSeats: 2,
        source: "live",
        allowedRows: ["A"],
        preferredCategory: "lounger",
      }),
      new AbortController().signal,
    );
    expect(res.status).toBe("awaiting_payment");
    expect(res.selectedSeats.sort()).toEqual(["A18", "A19"]);
    expect(res.url).toContain("/checkout?seats=");
  }, 20_000);

  it("classifies Star Cineplex TenantWaitingRoom, generic queues, CAPTCHA/Turnstile, and live seat maps accurately", () => {
    // 1. Star Cineplex TenantWaitingRoom live queue (same URL /shows/<id>/seats)
    const liveQueue = classifyWaitingRoom(
      "https://starcineplex.com/shows/show-doomsday/seats",
      "You are in the queue\nKeep this page open. You will go to the seat map automatically when it is your turn.\nUp to about 3 minutes",
      {
        hasWaitingRoomTestId: true,
        waitingRoomKind: "queue",
        waitingRoomPosition: "#42",
      },
    );
    expect(liveQueue.inQueue).toBe(true);
    expect(liveQueue.isCaptcha).toBe(false);
    expect(liveQueue.queueStatus).toContain("#42");
    expect(liveQueue.queueStatus).toContain("3 minutes");

    // 2. Star Cineplex pre-sale holding room
    const holding = classifyWaitingRoom(
      "https://starcineplex.com/shows/show-doomsday/seats",
      "Time until the sale opens\nKeep this page open to keep your place in the draw.",
      {
        hasWaitingRoomTestId: true,
        waitingRoomKind: "holding",
        waitingRoomOpensAt: "Opens at 11:00 AM",
        waitingRoomCountdown: "04:12",
      },
    );
    expect(holding.inQueue).toBe(true);
    expect(holding.isCaptcha).toBe(false);
    expect(holding.queueStatus).toContain("Pre-sale holding room");
    expect(holding.queueStatus).toContain("04:12");

    // 3. Generic URL + text queue page
    const generic = classifyWaitingRoom(
      "https://starcineplex.com/queue?show=doomsday",
      "You are in the queue — do not refresh\nEstimated wait time: 2 minutes",
    );
    expect(generic.inQueue).toBe(true);
    expect(generic.isCaptcha).toBe(false);
    expect(generic.queueStatus).toContain("Estimated wait time: 2 minutes");

    // 4. Strict safety: Turnstile / CAPTCHA inside waiting room is NEVER a passive queue
    const turnstile = classifyWaitingRoom(
      "https://starcineplex.com/shows/show-doomsday/seats",
      "You are in the queue\nVerify you are human",
      { hasCaptcha: true, hasWaitingRoomTestId: true, waitingRoomKind: "queue" },
    );
    expect(turnstile.inQueue).toBe(false);
    expect(turnstile.isCaptcha).toBe(true);

    // 5. Normal live seat map (even with a "do not refresh" checkout tip) is NOT a queue
    const seatMap = classifyWaitingRoom(
      "https://starcineplex.com/shows/show-doomsday/seats",
      "Select your seats. Do not refresh while paying.",
      { hasSeats: true },
    );
    expect(seatMap.inQueue).toBe(false);
    expect(seatMap.isCaptcha).toBe(false);
  });

  it("holds a watch tab in Star Cineplex's in-place TenantWaitingRoom with 0 reloads and instantly locks exact seats upon admission", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cinebot-inplace-queue-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));

    const context = await chromium.launchPersistentContext(
      join(dir, "profile"),
      { headless: true },
    );
    cleanups.push(() => context.close());

    let seatPageLoads = 0;
    await context.route("https://starcineplex.com/**", (route) => {
      const parsed = new URL(route.request().url());
      if (parsed.pathname === "/checkout") {
        return route.fulfill({
          contentType: "text/html",
          body: `<!doctype html><html><body><h1>Checkout (${parsed.searchParams.get("seats")})</h1></body></html>`,
        });
      }
      seatPageLoads++;
      return route.fulfill({
        contentType: "text/html",
        body: `<!doctype html><html><body>
          <div id="root">
            <div data-testid="waiting-room">
              <h1>You are in the queue</h1>
              <p>Keep this page open. You will go to the seat map automatically when it is your turn.</p>
              <div data-testid="waiting-room-position">#17</div>
              <p>Up to about 1 minute</p>
            </div>
          </div>
          <script>
            // Simulate Star Cineplex TenantWaitingRoom unmounting in-place and mounting seats after 350ms
            setTimeout(() => {
              document.getElementById('root').innerHTML =
                '<div style="display:flex;gap:8px">' +
                ['E4','E5','E6','E7'].map((id) =>
                  '<button type="button" role="gridcell" aria-selected="false" data-seat-id="' + id + '" data-seat-state="available">' + id + '</button>'
                ).join('') +
                '</div><div id="bar"></div>';
              document.querySelectorAll('[data-seat-id]').forEach((btn) => {
                btn.addEventListener('click', () => {
                  const next = btn.getAttribute('aria-selected') !== 'true';
                  btn.setAttribute('aria-selected', String(next));
                  const sel = Array.from(document.querySelectorAll('[aria-selected="true"]')).map((b) => b.getAttribute('data-seat-id'));
                  document.getElementById('bar').innerHTML = sel.length
                    ? '<button type="button" onclick="location.href=\\'/checkout?seats=' + encodeURIComponent(sel.join(',')) + '\\'">Continue</button>'
                    : '';
                });
              });
            }, 350);
          </script>
        </body></html>`,
      });
    });

    const driver = new BrowserDriver(join(dir, "unused"), true, {
      queuePollIntervalMs: 50,
    });
    Object.assign(driver, { context });

    const show: Showtime = {
      id: "show-doomsday-inplace",
      movie: { id: "m-doomsday", title: "Avengers: Doomsday" },
      cinema: { id: "star-cineplex", name: "Star Cineplex (Bashundhara City)", location: "Dhaka" },
      hall: { id: "h5", name: "Hall 5 (VIP)", screenType: "2d", capacity: 113 },
      date: "2099-12-18",
      time: "19:30",
      screenType: "2d",
      price: 900,
      currency: "BDT",
      availableSeats: 4,
      totalSeats: 113,
      bookingUrl: "https://starcineplex.com/shows/show-doomsday-inplace/seats",
    };
    const taskInput = validateTask({
      movieName: "Avengers: Doomsday",
      targetDate: "2099-12-18",
      requiredSeats: 2,
      mode: "monitor",
      source: "live",
      allowedRows: ["E"],
      targetSeats: ["E5", "E6"],
      exactSeatsOnly: true,
    });
    const signal = new AbortController().signal;

    // 1st refreshPage opens tab -> enters TenantWaitingRoom (load #1)
    const tick1 = await driver.refreshPage("task-inplace", show.bookingUrl, taskInput, signal);
    expect(tick1.inQueue).toBe(true);
    expect(tick1.dropDetected).toBe(false);
    expect(tick1.queueStatus).toContain("#17");
    expect(seatPageLoads).toBe(1);

    // 2nd refreshPage while still in queue -> MUST NOT reload (still load #1!)
    const tick2 = await driver.refreshPage("task-inplace", show.bookingUrl, taskInput, signal);
    expect(tick2.inQueue).toBe(true);
    expect(tick2.reloaded).toBe(false);
    expect(seatPageLoads).toBe(1);

    // Wait for in-place admission -> 3rd refreshPage detects live seats with ZERO reload!
    await new Promise((done) => setTimeout(done, 420));
    const tick3 = await driver.refreshPage("task-inplace", show.bookingUrl, taskInput, signal);
    expect(tick3.inQueue).toBe(false);
    expect(tick3.reloaded).toBe(false);
    expect(tick3.dropDetected).toBe(true);
    expect(tick3.availableTargetSeats).toEqual(["E5", "E6"]);
    expect(seatPageLoads).toBe(1);

    // reserve() reuses the admitted watch tab with ZERO extra reloads and locks E5, E6!
    const handoff = await driver.reserve("task-inplace", show, taskInput, signal);
    expect(handoff.status).toBe("awaiting_payment");
    expect(handoff.selectedSeats.sort()).toEqual(["E5", "E6"]);
    expect(handoff.url).toContain("/checkout?seats=");
    expect(seatPageLoads).toBe(1);
  }, 20_000);

  it("sits in redirect virtual queues in parallel across 2 missions with 0 reloads, emits queue updates, and hands off Turnstile immediately", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cinebot-parallel-queue-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));

    const context = await chromium.launchPersistentContext(
      join(dir, "profile"),
      { headless: true },
    );
    cleanups.push(() => context.close());

    const queueLoads = new Map<string, number>();
    const seatLoads = new Map<string, number>();

    await context.route("https://starcineplex.com/**", (route) => {
      const parsed = new URL(route.request().url());
      if (parsed.pathname === "/checkout") {
        return route.fulfill({
          contentType: "text/html",
          body: `<!doctype html><html><body><h1>Checkout (${parsed.searchParams.get("seats")})</h1></body></html>`,
        });
      }
      if (parsed.pathname === "/queue") {
        const showId = parsed.searchParams.get("show") || "unknown";
        queueLoads.set(showId, (queueLoads.get(showId) || 0) + 1);
        const delayMs = showId === "show-slow" ? 650 : 180;
        return route.fulfill({
          contentType: "text/html",
          body: `<!doctype html><html><body>
            <h1>You are in the queue — do not refresh</h1>
            <p>Estimated wait time: ${delayMs}ms</p>
            <script>
              setTimeout(() => {
                window.location.href = '/shows/${showId}/seats?admitted=1';
              }, ${delayMs});
            </script>
          </body></html>`,
        });
      }
      const match = parsed.pathname.match(/^\/shows\/([^/]+)\/seats/);
      if (match) {
        const showId = match[1];
        if (showId === "show-turnstile") {
          queueLoads.set(showId, (queueLoads.get(showId) || 0) + 1);
          return route.fulfill({
            contentType: "text/html",
            body: `<!doctype html><html><body>
              <div data-testid="waiting-room">
                <h1>You are in the queue</h1>
                <div data-testid="waiting-room-turnstile" style="width:300px;height:65px">Turnstile challenge</div>
              </div>
            </body></html>`,
          });
        }
        if (parsed.searchParams.get("admitted") !== "1") {
          return route.fulfill({
            status: 200,
            contentType: "text/html",
            body: `<!doctype html><html><head><script>window.location.replace('/queue?show=${showId}');</script></head><body>Redirecting to queue...</body></html>`,
          });
        }
        seatLoads.set(showId, (seatLoads.get(showId) || 0) + 1);
        return route.fulfill({
          contentType: "text/html",
          body: `<!doctype html><html><body>
            <div style="display:flex;gap:8px">
              <button type="button" role="gridcell" aria-selected="false" data-seat-id="E5" data-seat-state="available">E5</button>
              <button type="button" role="gridcell" aria-selected="false" data-seat-id="E6" data-seat-state="available">E6</button>
            </div>
            <div id="bar"></div>
            <script>
              document.querySelectorAll('[data-seat-id]').forEach((btn) => {
                btn.addEventListener('click', () => {
                  const next = btn.getAttribute('aria-selected') !== 'true';
                  btn.setAttribute('aria-selected', String(next));
                  const sel = Array.from(document.querySelectorAll('[aria-selected="true"]')).map((b) => b.getAttribute('data-seat-id'));
                  document.getElementById('bar').innerHTML = sel.length
                    ? '<button type="button" onclick="location.href=\\'/checkout?seats=' + encodeURIComponent(sel.join(',')) + '\\'">Continue</button>'
                    : '';
                });
              });
            </script>
          </body></html>`,
        });
      }
      return route.fulfill({ status: 404, body: "not found" });
    });

    const driver = new BrowserDriver(join(dir, "unused"), true, {
      queuePollIntervalMs: 50,
    });
    Object.assign(driver, { context });

    const makeShow = (id: string): Showtime => ({
      id,
      movie: { id: "m-doomsday", title: "Avengers: Doomsday" },
      cinema: { id: "star-cineplex", name: "Star Cineplex", location: "Dhaka" },
      hall: { id: "h1", name: "Hall 1", screenType: "3d", capacity: 100 },
      date: "2099-12-18",
      time: "19:30",
      screenType: "3d",
      price: 700,
      currency: "BDT",
      availableSeats: 2,
      totalSeats: 100,
      bookingUrl: `https://starcineplex.com/shows/${id}/seats`,
    });
    const taskInput = validateTask({
      movieName: "Avengers: Doomsday",
      targetDate: "2099-12-18",
      requiredSeats: 2,
      source: "live",
      allowedRows: ["E"],
      targetSeats: ["E5", "E6"],
      exactSeatsOnly: true,
    });
    const signal = new AbortController().signal;

    const slowEvents: QueueStateUpdate[] = [];
    const fastEvents: QueueStateUpdate[] = [];
    const completionOrder: string[] = [];

    const [slowRes, fastRes] = await Promise.all([
      driver
        .reserve("task-slow", makeShow("show-slow"), taskInput, signal, {
          onQueueState: (e) => slowEvents.push(e),
        })
        .then((r) => {
          completionOrder.push("slow");
          return r;
        }),
      driver
        .reserve("task-fast", makeShow("show-fast"), taskInput, signal, {
          onQueueState: (e) => fastEvents.push(e),
        })
        .then((r) => {
          completionOrder.push("fast");
          return r;
        }),
    ]);

    // Fast mission MUST complete BEFORE slow mission (proving parallel queue wait outside bookingQueue!)
    expect(completionOrder).toEqual(["fast", "slow"]);
    expect(fastRes.status).toBe("awaiting_payment");
    expect(fastRes.selectedSeats.sort()).toEqual(["E5", "E6"]);
    expect(slowRes.status).toBe("awaiting_payment");
    expect(slowRes.selectedSeats.sort()).toEqual(["E5", "E6"]);

    // Exact 1 load on /queue and 1 load on /shows/.../seats (0 extra reloads!)
    expect(queueLoads.get("show-slow")).toBe(1);
    expect(queueLoads.get("show-fast")).toBe(1);
    expect(seatLoads.get("show-slow")).toBe(1);
    expect(seatLoads.get("show-fast")).toBe(1);
    expect(slowEvents.some((e) => e.inQueue)).toBe(true);
    expect(slowEvents.at(-1)?.inQueue).toBe(false);
    expect(fastEvents.some((e) => e.inQueue)).toBe(true);
    expect(fastEvents.at(-1)?.inQueue).toBe(false);

    // Waiting-room Turnstile triggers immediate captcha_required handoff with 0 reloads
    const turnstileRes = await driver.reserve(
      "task-turnstile",
      makeShow("show-turnstile"),
      taskInput,
      signal,
    );
    expect(turnstileRes.status).toBe("awaiting_user");
    expect(turnstileRes.reason).toBe("captcha_required");
    expect(queueLoads.get("show-turnstile")).toBe(1);
  }, 20_000);

  it("never reloads a slow-mounting TenantWaitingRoom (600ms async probe) and reacts via MutationObserver to lock seats and forward to SSLCommerz", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cinebot-slow-wr-fast-lock-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));

    const context = await chromium.launchPersistentContext(
      join(dir, "profile"),
      { headless: true },
    );
    cleanups.push(() => context.close());

    let seatPageLoads = 0;
    let measuredAdmitToClickMs: number | undefined;
    await context.route("https://securepay.sslcommerz.com/**", (route) =>
      route.fulfill({
        contentType: "text/html",
        body: "<!doctype html><html><body><h1>SSLCommerz Hosted Gateway</h1></body></html>",
      }),
    );

    await context.route("https://starcineplex.com/**", (route) => {
      const parsed = new URL(route.request().url());
      if (parsed.pathname === "/checkout") {
        const ms = Number(parsed.searchParams.get("ms"));
        if (Number.isFinite(ms) && ms >= 0) measuredAdmitToClickMs = ms;
        return route.fulfill({
          contentType: "text/html",
          body: `<!doctype html><html><body>
            <h1>Checkout (${parsed.searchParams.get("seats")})</h1>
            <button type="button" onclick="location.href='https://securepay.sslcommerz.com/gwprocess/v4/gw.php?tx=fast'">Pay with SSLCommerz</button>
          </body></html>`,
        });
      }
      seatPageLoads++;
      return route.fulfill({
        contentType: "text/html",
        body: `<!doctype html><html><body>
          <div id="root"><p>Loading showtime...</p></div>
          <script>
            // Simulate Star Cineplex GET /api/queue/<id>/active taking 600ms before mounting TenantWaitingRoom
            setTimeout(() => {
              document.getElementById('root').innerHTML =
                '<div data-testid="waiting-room">' +
                '<h1>You are in the queue</h1>' +
                '<div data-testid="waiting-room-position">#9</div>' +
                '<p>Keep this page open. You will go to the seat map automatically when it is your turn.</p>' +
                '</div>';
              // Admit into live seat map 350ms after queue mounts
              setTimeout(() => {
                window.__admittedAt = performance.now();
                document.getElementById('root').innerHTML =
                  '<div style="display:flex;gap:8px">' +
                  ['E4','E5','E6','E7'].map((id) =>
                    '<button type="button" role="gridcell" aria-selected="false" data-seat-id="' + id + '" data-seat-state="available">' + id + '</button>'
                  ).join('') +
                  '</div><div id="bar"></div>';
                document.querySelectorAll('[data-seat-id]').forEach((btn) => {
                  btn.addEventListener('click', () => {
                    if (!window.__firstSeatClickAt) {
                      window.__firstSeatClickAt = performance.now();
                      window.sessionStorage.setItem('admitToClickMs', String(Math.round((window.__firstSeatClickAt - window.__admittedAt) * 10) / 10));
                    }
                    const next = btn.getAttribute('aria-selected') !== 'true';
                    btn.setAttribute('aria-selected', String(next));
                    btn.setAttribute('data-seat-state', next ? 'selected' : 'available');
                    const sel = Array.from(document.querySelectorAll('[aria-selected="true"]')).map((b) => b.getAttribute('data-seat-id'));
                    document.getElementById('bar').innerHTML = sel.length
                      ? '<button type="button" onclick="location.href=\\'/checkout?seats=' + encodeURIComponent(sel.join(',')) + '&ms=' + encodeURIComponent(window.sessionStorage.getItem('admitToClickMs') || '') + '\\'">Continue</button>'
                      : '';
                  });
                });
              }, 350);
            }, 600);
          </script>
        </body></html>`,
      });
    });

    const driver = new BrowserDriver(join(dir, "unused"), true);
    Object.assign(driver, { context });

    const show: Showtime = {
      id: "show-slow-wr",
      movie: { id: "m-doomsday", title: "Avengers: Doomsday" },
      cinema: { id: "star-cineplex", name: "Star Cineplex (Bashundhara City)", location: "Dhaka" },
      hall: { id: "h5", name: "Hall 5 (VIP)", screenType: "2d", capacity: 113 },
      date: "2099-12-18",
      time: "19:30",
      screenType: "2d",
      price: 900,
      currency: "BDT",
      availableSeats: 4,
      totalSeats: 113,
      bookingUrl: "https://starcineplex.com/shows/show-slow-wr/seats",
    };
    const taskInput = validateTask({
      movieName: "Avengers: Doomsday",
      targetDate: "2099-12-18",
      requiredSeats: 2,
      mode: "monitor",
      source: "live",
      allowedRows: ["E"],
      targetSeats: ["E5", "E6"],
      exactSeatsOnly: true,
      openPaymentGateway: true,
    });
    const signal = new AbortController().signal;

    // 1. Initial watch load waits up to 3s via in-page MutationObserver -> catches 600ms TenantWaitingRoom on load #1!
    const tick1 = await driver.refreshPage("task-slow-wr", show.bookingUrl, taskInput, signal);
    expect(tick1.inQueue).toBe(true);
    expect(tick1.queueStatus).toContain("#9");
    expect(seatPageLoads).toBe(1);

    // 2. Subsequent refreshPage while still in queue MUST NOT reload (still load #1!)
    const tick2 = await driver.refreshPage("task-slow-wr", show.bookingUrl, taskInput, signal);
    expect(tick2.inQueue).toBe(true);
    expect(tick2.reloaded).toBe(false);
    expect(seatPageLoads).toBe(1);

    // 3. reserve() reuses the queued watch tab (0 reloads!), sits in waitThroughQueue's in-page
    //    MutationObserver, wakes immediately on admission (0 hydration sleep), locks E5+E6, and forwards to SSLCommerz!
    const queueUpdates: QueueStateUpdate[] = [];
    const handoff = await driver.reserve("task-slow-wr", show, taskInput, signal, {
      onQueueState: (u) => queueUpdates.push(u),
    });
    expect(handoff.status).toBe("awaiting_payment");
    expect(handoff.selectedSeats.sort()).toEqual(["E5", "E6"]);
    expect(handoff.url).toContain("https://securepay.sslcommerz.com/");
    expect(seatPageLoads).toBe(1);
    expect(measuredAdmitToClickMs).toBeDefined();
    expect(measuredAdmitToClickMs!).toBeLessThan(250);
    console.info(
      `[perf] queue-admission -> first-seat-click latency: ${measuredAdmitToClickMs}ms`,
    );
    expect(queueUpdates.some((u) => u.inQueue)).toBe(true);
    expect(queueUpdates.at(-1)?.inQueue).toBe(false);
  }, 20_000);

  it("treats sessionStorage queueSessionToken as an active queue (0 reloads) until seats mount", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cinebot-session-storage-queue-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));

    const context = await chromium.launchPersistentContext(
      join(dir, "profile"),
      { headless: true },
    );
    cleanups.push(() => context.close());

    let loads = 0;
    await context.route("https://starcineplex.com/**", (route) => {
      loads++;
      return route.fulfill({
        contentType: "text/html",
        body: `<!doctype html><html><body>
          <div id="root"><p>Connecting...</p></div>
          <script>
            window.sessionStorage.setItem("queueSessionToken", "tok-1");
          </script>
        </body></html>`,
      });
    });

    const driver = new BrowserDriver(join(dir, "unused"), true);
    Object.assign(driver, { context });
    const taskInput = validateTask({
      movieName: "Avengers: Doomsday",
      targetDate: "2099-12-18",
      requiredSeats: 2,
      mode: "monitor",
      source: "live",
      allowedRows: ["E"],
      targetSeats: ["E5", "E6"],
    });
    const signal = new AbortController().signal;
    const url = "https://starcineplex.com/shows/show-storage/seats";

    // Tick 1 opens page -> sessionStorage queueSessionToken detected -> inQueue: true
    const t1 = await driver.refreshPage("task-storage", url, taskInput, signal);
    expect(t1.inQueue).toBe(true);
    expect(loads).toBe(1);

    // Tick 2 MUST NOT reload while queueSessionToken is present and seats haven't mounted
    const t2 = await driver.refreshPage("task-storage", url, taskInput, signal);
    expect(t2.inQueue).toBe(true);
    expect(t2.reloaded).toBe(false);
    expect(loads).toBe(1);

    // Once seats mount on the page, detectWaitingRoom returns inQueue: false even with admission token still in sessionStorage
    const page = context.pages().find((p) => p.url().includes("show-storage"))!;
    await page.evaluate(() => {
      window.sessionStorage.setItem("waitingRoomAdmissionToken", "admit-1");
      document.getElementById("root")!.innerHTML =
        '<button type="button" role="gridcell" data-seat-id="E5" data-seat-state="available">E5</button>' +
        '<button type="button" role="gridcell" data-seat-id="E6" data-seat-state="available">E6</button>';
    });
    const detected = await detectWaitingRoom(page, true);
    expect(detected.inQueue).toBe(false);
    expect(detected.isCaptcha).toBe(false);

    const t3 = await driver.refreshPage("task-storage", url, taskInput, signal);
    expect(t3.inQueue).toBe(false);
    expect(t3.reloaded).toBe(false);
    expect(t3.dropDetected).toBe(true);
    expect(loads).toBe(1);
  }, 20_000);
});
