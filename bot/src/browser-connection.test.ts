import { afterEach, expect, it, vi } from "vitest";
import {
  chromium,
  type Browser,
  type BrowserContext,
  type Page,
} from "playwright";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { resolve, sep } from "node:path";
import {
  BrowserConnection,
  selectRegularContext,
  validateBrowserEndpoint,
} from "./browser-connection";
import { BrowserDriver } from "./browser";

const roots: string[] = [];
const activeConnections: BrowserConnection[] = [];
async function directory() {
  await mkdir(".bot-test-data", { recursive: true });
  const path = await mkdtemp(resolve(".bot-test-data", "approval-"));
  roots.push(path);
  return path;
}
afterEach(async () => {
  for (const conn of activeConnections.splice(0)) {
    conn.stopAutoMonitor();
    await conn.disconnect().catch(() => {});
  }
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  for (const path of roots.splice(0)) {
    if (!path.startsWith(resolve(".bot-test-data") + sep))
      throw new Error("Unexpected cleanup path");
    await rm(path, { recursive: true, force: true });
  }
});
it("uses the active-port WebSocket when Chrome's approval server returns HTTP 404", async () => {
  const root = await directory();
  await mkdir(resolve(root, "regular-browser"));
  await writeFile(
    resolve(root, "regular-browser", "DevToolsActivePort"),
    "9333\n/devtools/browser/approval-fixture\n",
  );
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(null, { status: 404 })),
  );
  const context = {} as BrowserContext;
  const attach = vi.spyOn(chromium, "connectOverCDP").mockResolvedValue({
    contexts: () => [context],
    isConnected: () => true,
  } as unknown as Browser);
  const connection = new BrowserConnection(root, {
    executablePath: "must-not-launch.exe",
  });
  await connection.configure({ endpoint: "http://127.0.0.1:9333" });
  expect(await connection.openRegular()).toBe(context);
  expect(attach).toHaveBeenCalledExactlyOnceWith(
    "ws://127.0.0.1:9333/devtools/browser/approval-fixture",
    expect.objectContaining({ timeout: 120_000 }),
  );
});
it("does not launch another browser or repeatedly prompt when Chrome approval is declined", async () => {
  const root = await directory();
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(null, { status: 404 })),
  );
  const attach = vi
    .spyOn(chromium, "connectOverCDP")
    .mockRejectedValue(new Error("WebSocket approval timed out"));
  const connection = new BrowserConnection(root, {
    executablePath: "must-not-launch.exe",
  });
  await connection.configure({ endpoint: "http://127.0.0.1:9333" });
  await expect(connection.openRegular()).rejects.toThrow("Allow");
  expect(attach).toHaveBeenCalledOnce();
});
it("reports an occupied non-browser port instead of launching into it", async () => {
  const root = await directory();
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response("another service", { status: 200 })),
  );
  const connection = new BrowserConnection(root, {
    executablePath: "must-not-launch.exe",
  });
  await expect(connection.openRegular()).rejects.toThrow("another service");
});
it("accepts explicit local browser WebSockets and rejects remote or unrelated paths", () => {
  expect(
    validateBrowserEndpoint("ws://127.0.0.1:9222/devtools/browser/fixture"),
  ).toBe("ws://127.0.0.1:9222/devtools/browser/fixture");
  for (const value of [
    "ws://external.example:9222/devtools/browser/fixture",
    "ws://127.0.0.1:9222/unrelated",
    "ws://user:pass@127.0.0.1:9222/devtools/browser/fixture",
    "ws://127.0.0.1:9222/devtools/browser/fixture?token=x",
  ])
    expect(() => validateBrowserEndpoint(value)).toThrow();
});

it("selects the regular default BrowserContext and skips Incognito contexts", async () => {
  const makeContext = (browserContextId?: string) => {
    const page = { isClosed: () => false };
    return {
      pages: () => [page],
      newCDPSession: vi.fn(async () => ({
        send: vi.fn(async () => ({ targetInfo: { browserContextId } })),
        detach: vi.fn(async () => {}),
      })),
    } as unknown as BrowserContext;
  };

  const incognitoContext = makeContext("INCOG-CTX-1");
  const regularContext = makeContext(undefined);

  const browser = {
    contexts: () => [incognitoContext, regularContext],
    newBrowserCDPSession: vi.fn(async () => ({
      send: vi.fn(async (method: string) => {
        if (method === "Target.getBrowserContexts") {
          return { browserContextIds: ["INCOG-CTX-1"] };
        }
        return { targetInfos: [] };
      }),
      detach: vi.fn(async () => {}),
    })),
    isConnected: () => true,
    close: vi.fn(async () => {}),
  } as unknown as Browser;

  expect(await selectRegularContext(browser)).toBe(regularContext);
});

it("rejects attaching when only an Incognito context is open", async () => {
  const root = await directory();
  vi.stubGlobal(
    "fetch",
    vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            webSocketDebuggerUrl: "ws://127.0.0.1:9334/devtools/browser/incog",
          }),
          { status: 200 },
        ),
    ),
  );
  const incognitoPage = { isClosed: () => false };
  const incognitoContext = {
    pages: () => [incognitoPage],
    newCDPSession: vi.fn(async () => ({
      send: vi.fn(async () => ({
        targetInfo: { browserContextId: "INCOG-ONLY" },
      })),
      detach: vi.fn(async () => {}),
    })),
  } as unknown as BrowserContext;
  const close = vi.fn(async () => {});
  vi.spyOn(chromium, "connectOverCDP").mockResolvedValue({
    contexts: () => [incognitoContext],
    newBrowserCDPSession: vi.fn(async () => ({
      send: vi.fn(async (method: string) => {
        if (method === "Target.getBrowserContexts") {
          return { browserContextIds: ["INCOG-ONLY"] };
        }
        return { targetInfos: [] };
      }),
      detach: vi.fn(async () => {}),
    })),
    isConnected: () => true,
    close,
  } as unknown as Browser);

  const connection = new BrowserConnection(root, {
    executablePath: "must-not-launch.exe",
  });
  await connection.configure({ endpoint: "http://127.0.0.1:9334" });
  await expect(connection.connect()).rejects.toThrow(/Incognito/i);
  expect(close).toHaveBeenCalledOnce();
});

function createMockCdpBrowser(options?: {
  onPing?: () => Promise<unknown>;
  pages?: Page[];
}) {
  let connected = true;
  const disconnectHandlers: Array<() => void> = [];
  const pages = options?.pages ?? [];
  const context = {
    pages: () => pages,
    on: vi.fn(),
    browser: () => browser,
  } as unknown as BrowserContext;
  const browser = {
    contexts: () => [context],
    isConnected: () => connected,
    once: vi.fn((event: string, cb: () => void) => {
      if (event === "disconnected") disconnectHandlers.push(cb);
    }),
    close: vi.fn(async () => {
      connected = false;
    }),
    ...(options?.onPing
      ? {
          newBrowserCDPSession: vi.fn(async () => ({
            send: vi.fn(async (method: string) => {
              if (method === "Browser.getVersion") {
                return options.onPing!();
              }
              return { browserContextIds: [] };
            }),
            detach: vi.fn(async () => {}),
          })),
        }
      : {}),
  } as unknown as Browser;

  const triggerDisconnect = () => {
    connected = false;
    for (const cb of disconnectHandlers.splice(0)) {
      cb();
    }
  };

  return { browser, context, triggerDisconnect };
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 1500,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((done) => setTimeout(done, 10));
  }
  throw new Error("Timed out waiting for condition");
}

it("auto-attaches on startup and auto-reconnects with backoff after an unexpected CDP disconnect", async () => {
  const root = await directory();
  let endpointReady = true;
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => {
      if (!endpointReady) {
        return new Response(null, { status: 503 });
      }
      return new Response(
        JSON.stringify({
          webSocketDebuggerUrl: "ws://127.0.0.1:9335/devtools/browser/auto",
        }),
        { status: 200 },
      );
    }),
  );

  const first = createMockCdpBrowser();
  const second = createMockCdpBrowser();
  const attach = vi
    .spyOn(chromium, "connectOverCDP")
    .mockResolvedValueOnce(first.browser)
    .mockResolvedValueOnce(second.browser);

  const connection = new BrowserConnection(root, {
    executablePath: "must-not-launch.exe",
    reconnectDelaysMs: [15, 30],
    healthIntervalMs: 60_000,
  });
  activeConnections.push(connection);
  await connection.configure({ endpoint: "http://127.0.0.1:9335" });

  const connects: BrowserContext[] = [];
  let disconnects = 0;
  connection.onConnect((ctx) => connects.push(ctx));
  connection.onDisconnect(() => {
    disconnects++;
  });

  connection.startAutoMonitor();
  await waitForCondition(() => connection.isConnected());
  expect(attach).toHaveBeenCalledTimes(1);
  expect(connects).toEqual([first.context]);
  expect(connection.currentContext()).toBe(first.context);

  // Simulate transient unavailability during the first retry, then recovery.
  endpointReady = false;
  first.triggerDisconnect();
  expect(connection.isConnected()).toBe(false);
  expect(disconnects).toBe(1);

  await new Promise((done) => setTimeout(done, 25));
  expect(attach).toHaveBeenCalledTimes(1);

  endpointReady = true;
  await waitForCondition(() => connection.isConnected());
  expect(attach).toHaveBeenCalledTimes(2);
  expect(connects).toEqual([first.context, second.context]);
  expect(connection.currentContext()).toBe(second.context);

  // Stopping monitor prevents any further automatic reconnects.
  connection.stopAutoMonitor();
  second.triggerDisconnect();
  await new Promise((done) => setTimeout(done, 60));
  expect(connection.isConnected()).toBe(false);
  expect(attach).toHaveBeenCalledTimes(2);
});

it("never calls connectOverCDP in background auto-attach when Chrome returns 404 (approval mode) or ECONNREFUSED", async () => {
  const root = await directory();
  const attach = vi.spyOn(chromium, "connectOverCDP");

  // 1) Chrome 144+/158 approval-gated server returns 404 on /json/version.
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(null, { status: 404 })),
  );
  const connection = new BrowserConnection(root, {
    executablePath: "must-not-launch.exe",
    reconnectDelaysMs: [15],
    healthIntervalMs: 60_000,
  });
  activeConnections.push(connection);
  await connection.configure({ endpoint: "http://127.0.0.1:9336" });

  expect(await connection.probeHttpEndpoint()).toBe(false);
  expect(await connection.tryAutoAttach()).toBeUndefined();
  expect(attach).not.toHaveBeenCalled();

  // 2) No browser listening (ECONNREFUSED).
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => {
      const err = new TypeError("fetch failed") as TypeError & {
        cause?: { code: string };
      };
      err.cause = { code: "ECONNREFUSED" };
      throw err;
    }),
  );
  expect(await connection.probeHttpEndpoint()).toBe(false);
  expect(await connection.tryAutoAttach()).toBeUndefined();
  expect(attach).not.toHaveBeenCalled();
});

it("detects a dead half-open CDP WebSocket via health ping and auto-reconnects", async () => {
  const root = await directory();
  vi.stubGlobal(
    "fetch",
    vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            webSocketDebuggerUrl: "ws://127.0.0.1:9337/devtools/browser/ping",
          }),
          { status: 200 },
        ),
    ),
  );

  let pingDead = false;
  const first = createMockCdpBrowser({
    onPing: async () => {
      if (pingDead) throw new Error("Target closed");
      return { product: "Chrome/145.0" };
    },
  });
  const second = createMockCdpBrowser({
    onPing: async () => ({ product: "Chrome/145.0" }),
  });

  const attach = vi
    .spyOn(chromium, "connectOverCDP")
    .mockResolvedValueOnce(first.browser)
    .mockResolvedValueOnce(second.browser);

  const connection = new BrowserConnection(root, {
    executablePath: "must-not-launch.exe",
    reconnectDelaysMs: [15],
    healthIntervalMs: 25,
    healthPingTimeoutMs: 50,
  });
  activeConnections.push(connection);
  await connection.configure({ endpoint: "http://127.0.0.1:9337" });

  connection.startAutoMonitor();
  await waitForCondition(() => connection.currentContext() === first.context);

  // Break the CDP keepalive while browser.isConnected() still reports true.
  pingDead = true;
  await waitForCondition(() => connection.currentContext() === second.context);
  expect(attach).toHaveBeenCalledTimes(2);
  expect(first.browser.close).toHaveBeenCalled();
});

it("never closes the last remaining tab in regular Chrome mode when cancelling a task", async () => {
  const root = await directory();
  vi.stubGlobal(
    "fetch",
    vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            webSocketDebuggerUrl: "ws://127.0.0.1:9338/devtools/browser/tabs",
          }),
          { status: 200 },
        ),
    ),
  );

  const makeMockPage = (url = "https://starcineplex.com/tickets") => {
    let closed = false;
    return {
      url: () => url,
      isClosed: () => closed,
      bringToFront: vi.fn(async () => {}),
      goto: vi.fn(async () => null),
      close: vi.fn(async () => {
        closed = true;
      }),
      on: vi.fn(),
    } as unknown as Page & {
      goto: ReturnType<typeof vi.fn>;
      close: ReturnType<typeof vi.fn>;
    };
  };

  const singlePage = makeMockPage();
  const pages: Page[] = [singlePage];
  const { browser } = createMockCdpBrowser({ pages });
  vi.spyOn(chromium, "connectOverCDP").mockResolvedValue(browser);

  const connection = new BrowserConnection(root, {
    executablePath: "must-not-launch.exe",
  });
  activeConnections.push(connection);
  await connection.configure({ endpoint: "http://127.0.0.1:9338" });
  const driver = new BrowserDriver(resolve(root, "profile"), false, {
    connection,
  });
  await driver.openSession(true);

  // Track singlePage as the task's watch page when it is the ONLY open tab.
  const driverInternals = driver as unknown as {
    watchPages: Map<string, Page>;
  };
  driverInternals.watchPages.set("task-only-tab", singlePage);

  await driver.cancel("task-only-tab");
  expect(singlePage.close).not.toHaveBeenCalled();
  expect(singlePage.goto).toHaveBeenCalledWith("about:blank", {
    timeout: 2000,
    waitUntil: "commit",
  });

  // With a second open tab present, cancelling closes the task's tab normally.
  const secondPage = makeMockPage();
  pages.push(secondPage);
  driverInternals.watchPages.set("task-second-tab", secondPage);

  await driver.cancel("task-second-tab");
  expect(secondPage.close).toHaveBeenCalledOnce();
  expect(secondPage.goto).not.toHaveBeenCalled();
});

it("keeps BrowserDriver.status().connected and onStatusChange synced across connect, disconnect, and auto-reconnect", async () => {
  const root = await directory();
  vi.stubGlobal(
    "fetch",
    vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            webSocketDebuggerUrl: "ws://127.0.0.1:9339/devtools/browser/sync",
          }),
          { status: 200 },
        ),
    ),
  );

  const page1 = { isClosed: () => false } as unknown as Page;
  const page2 = { isClosed: () => false } as unknown as Page;
  const first = createMockCdpBrowser({ pages: [page1] });
  const second = createMockCdpBrowser({ pages: [page1, page2] });

  vi.spyOn(chromium, "connectOverCDP")
    .mockResolvedValueOnce(first.browser)
    .mockResolvedValueOnce(second.browser);

  const connection = new BrowserConnection(root, {
    executablePath: "must-not-launch.exe",
    reconnectDelaysMs: [15],
    healthIntervalMs: 60_000,
  });
  activeConnections.push(connection);
  await connection.configure({ endpoint: "http://127.0.0.1:9339" });

  const driver = new BrowserDriver(resolve(root, "profile"), false, {
    connection,
  });

  const transitions: boolean[] = [];
  driver.onStatusChange(() => {
    transitions.push(driver.status().connected);
  });

  expect(driver.status().connected).toBe(false);

  // 1) Startup auto-attach flips status().connected -> true
  connection.startAutoMonitor();
  await waitForCondition(() => driver.status().connected === true);
  expect(driver.status().pages).toBe(1);

  // 2) Unexpected CDP disconnect flips status().connected -> false,
  //    then auto-reconnect flips it right back -> true with updated page count
  first.triggerDisconnect();
  expect(driver.status().connected).toBe(false);
  expect(driver.status().pages).toBe(0);

  await waitForCondition(() => driver.status().connected === true);
  expect(driver.status().pages).toBe(2);
  expect(transitions).toEqual([true, false, true]);
});
