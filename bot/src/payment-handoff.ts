import type { Page } from "playwright";
import {
  handleCinemaLogin,
  isCinemaUrl,
  type LoginAttempt,
} from "./cinema-login";
import type { CinemaCredentials } from "./credentials";

const PAYMENT_GATEWAY_HOSTS = new Set([
  "securepay.sslcommerz.com",
  "pay.sslcommerz.com",
  "epay.sslcommerz.com",
  "sandbox.sslcommerz.com",
  "sandbox-gw.sslcommerz.com",
  "tokenized.pay.bka.sh",
  "checkout.pay.bka.sh",
  "shop.bkash.com",
  "payment.mynagad.com",
  "api.mynagad.com",
]);

// Only explicit gateway-navigation controls. Never click generic "Pay now",
// "Pay", confirm a charge, fill checkout details or interact with a hosted gateway.
const GATEWAY_CONTROL_PATTERN =
  /^(?:(?:proceed|continue|go|redirect)\s+to\s+(?:secure\s+)?(?:payment(?:\s+gateway)?|pay)|open\s+(?:the\s+)?payment\s+gateway|(?:pay|proceed|continue)\s+(?:with|via)\s+(?:ssl\s*commerz|bkash|nagad))(?:\s|$)/i;

export function isPaymentGatewayUrl(raw: string): boolean {
  try {
    const url = new URL(raw);
    return (
      url.protocol === "https:" &&
      !url.username &&
      !url.password &&
      PAYMENT_GATEWAY_HOSTS.has(url.hostname.toLowerCase())
    );
  } catch {
    return false;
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

async function waitForCheckoutHydration(
  page: Page,
  controls: ReturnType<Page["getByRole"]>,
  signal: AbortSignal,
): Promise<void> {
  if (isPaymentGatewayUrl(page.url())) return;
  if ((await controls.count().catch(() => 0)) > 0) return;

  const deadline = Date.now() + 2500;
  let settledTicks = 0;

  // Race Playwright's in-page MutationObserver for gateway controls against
  // a settled-page check so hydrated buttons click in <2ms of mounting.
  const controlAppeared = controls
    .first()
    .waitFor({ state: "visible", timeout: 2500 })
    .then(() => true)
    .catch(() => false);

  const settleLoop = (async () => {
    while (Date.now() < deadline) {
      signal.throwIfAborted();
      if (isPaymentGatewayUrl(page.url())) return;
      if ((await controls.count().catch(() => 0)) > 0) return;

      const state = await page
        .evaluate(() => {
          const hasPassword = Boolean(
            document.querySelector('input[type="password"]'),
          );
          const hasInteractive = Boolean(
            document.querySelector("button, a[href], input, select"),
          );
          const hasSpinner = Boolean(
            document.querySelector(
              '[aria-busy="true"], [role="progressbar"], .spinner, .loading',
            ),
          );
          return {
            readyState: document.readyState,
            hasPassword,
            hasInteractive,
            hasSpinner,
          };
        })
        .catch(() => ({
          readyState: "loading",
          hasPassword: false,
          hasInteractive: false,
          hasSpinner: false,
        }));

      if (state.hasPassword) return;
      if (
        state.readyState === "complete" &&
        state.hasInteractive &&
        !state.hasSpinner
      ) {
        settledTicks++;
        if (settledTicks >= 2) return;
      } else {
        settledTicks = 0;
      }

      await abortableDelay(150, signal);
    }
  })();

  await Promise.race([controlAppeared, settleLoop]);
}

export async function openPaymentGateway(
  page: Page,
  credentials: CinemaCredentials | undefined,
  attempt: LoginAttempt,
  signal: AbortSignal,
): Promise<{ page: Page; ready: boolean; message: string }> {
  const visited = new Set<string>();
  for (let step = 0; step < 3; step++) {
    signal.throwIfAborted();
    if (isPaymentGatewayUrl(page.url()))
      return {
        page,
        ready: true,
        message:
          "Your verified seats are ready and the payment gateway is open. Complete payment in your browser.",
      };
    if (!isCinemaUrl(page.url()))
      return {
        page,
        ready: false,
        message:
          "The cinema redirected to an unrecognized payment website. Review the browser before continuing.",
      };
    const loginMessage = await handleCinemaLogin(
      page,
      credentials,
      attempt,
      signal,
    );
    if (loginMessage) return { page, ready: false, message: loginMessage };
    if (!/\/(checkout|payment)(\/|\?|$)/i.test(new URL(page.url()).pathname))
      break;
    const controls = page
      .getByRole("button", { name: GATEWAY_CONTROL_PATTERN })
      .or(page.getByRole("link", { name: GATEWAY_CONTROL_PATTERN }))
      .filter({ visible: true });

    await waitForCheckoutHydration(page, controls, signal);
    signal.throwIfAborted();
    if (isPaymentGatewayUrl(page.url()))
      return {
        page,
        ready: true,
        message:
          "Your verified seats are ready and the payment gateway is open. Complete payment in your browser.",
      };
    if (!isCinemaUrl(page.url()))
      return {
        page,
        ready: false,
        message:
          "The cinema redirected to an unrecognized payment website. Review the browser before continuing.",
      };
    const postHydrateLogin = await handleCinemaLogin(
      page,
      credentials,
      attempt,
      signal,
    );
    if (postHydrateLogin)
      return { page, ready: false, message: postHydrateLogin };

    const control = controls.first();
    if (
      !(await control.count().catch(() => 0)) ||
      !(await control.isEnabled({ timeout: 2000 }).catch(() => false))
    )
      break;
    const href = await control
      .getAttribute("href", { timeout: 2000 })
      .catch(() => null);
    if (href) {
      let destination: string;
      try {
        destination = new URL(href, page.url()).href;
      } catch {
        break;
      }
      if (!isCinemaUrl(destination) && !isPaymentGatewayUrl(destination)) break;
    }
    const labelText = await control
      .innerText({ timeout: 2000 })
      .catch(() => "");
    const key = `${page.url()}:${labelText}`;
    if (visited.has(key)) break;
    visited.add(key);
    const before = page.url();
    const popup = page
      .waitForEvent("popup", { timeout: 5000 })
      .then((opened) => ({ kind: "popup" as const, page: opened }))
      .catch(() => ({ kind: "none" as const }));
    const nav = page
      .waitForURL((url) => url.href !== before, { timeout: 5000 })
      .then(() => ({ kind: "nav" as const }))
      .catch(() => ({ kind: "none" as const }));
    signal.throwIfAborted();
    try {
      await control.click({ timeout: 4000 });
    } catch {
      signal.throwIfAborted();
      // Never bypass visual occlusion (terms/error/CAPTCHA modals) with synthetic DOM clicks on payment controls.
      break;
    }
    const outcome = await Promise.race([popup, nav]);
    signal.throwIfAborted();
    if (outcome.kind === "popup") {
      page = outcome.page;
      await page
        .waitForLoadState("domcontentloaded", { timeout: 10_000 })
        .catch(() => {});
    } else if (outcome.kind === "nav") {
      await page
        .waitForLoadState("domcontentloaded", { timeout: 5000 })
        .catch(() => {});
    }
    signal.throwIfAborted();
  }
  if (isPaymentGatewayUrl(page.url()))
    return {
      page,
      ready: true,
      message:
        "Your verified seats are ready and the payment gateway is open. Complete payment in your browser.",
    };
  return {
    page,
    ready: false,
    message:
      "Your seats were selected. Complete the required cinema checkout details or choose its payment-gateway option in the browser, then retry. The bot has not submitted a payment.",
  };
}
