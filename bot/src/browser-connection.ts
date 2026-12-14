import { chromium, type Browser, type BrowserContext } from "playwright";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { access, mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { resolve } from "node:path";
import { homedir } from "node:os";

const browserPath = /^\/devtools\/browser(?:\/[a-zA-Z0-9-]+)?$/;
class BrowserUnavailableError extends Error {}
class IncognitoOnlyError extends Error {}

export async function selectRegularContext(
  browser: Browser,
): Promise<BrowserContext | undefined> {
  const contexts = browser.contexts?.() || [];
  if (!contexts.length) return undefined;

  const newBrowserCdp = (
    browser as unknown as {
      newBrowserCDPSession?: () => Promise<{
        send(method: string, params?: Record<string, unknown>): Promise<unknown>;
        detach(): Promise<void>;
      }>;
    }
  ).newBrowserCDPSession;
  if (typeof newBrowserCdp !== "function") {
    return contexts[0];
  }

  let cdp:
    | {
        send(method: string, params?: Record<string, unknown>): Promise<unknown>;
        detach(): Promise<void>;
      }
    | undefined;
  let incognitoIds = new Set<string>();
  let defaultContextId: string | undefined;

  try {
    cdp = await newBrowserCdp.call(browser);
    const ctxResp = (await cdp.send("Target.getBrowserContexts")) as {
      browserContextIds?: string[];
      defaultBrowserContextId?: string;
    };
    defaultContextId = ctxResp?.defaultBrowserContextId || undefined;
    incognitoIds = new Set(
      (ctxResp?.browserContextIds || []).filter(
        (id): id is string =>
          typeof id === "string" && id.length > 0 && id !== defaultContextId,
      ),
    );
    // Query targets too so we verify browser CDP responsiveness.
    await cdp.send("Target.getTargets").catch(() => undefined);
  } catch {
    return contexts[0];
  } finally {
    await cdp?.detach().catch(() => {});
  }

  if (incognitoIds.size === 0) {
    return contexts[0];
  }

  let confirmedRegular: BrowserContext | undefined;
  let unknownCandidate: BrowserContext | undefined;
  let confirmedIncognitoCount = 0;

  for (const ctx of contexts) {
    const pages = typeof ctx.pages === "function" ? ctx.pages() : [];
    const activePage = pages.find((p) => !p.isClosed?.()) || pages[0];
    if (activePage && typeof ctx.newCDPSession === "function") {
      let pageCdp:
        | {
            send(
              method: string,
              params?: Record<string, unknown>,
            ): Promise<unknown>;
            detach(): Promise<void>;
          }
        | undefined;
      try {
        pageCdp = await ctx.newCDPSession(activePage);
        const info = (await pageCdp.send("Target.getTargetInfo")) as {
          targetInfo?: { browserContextId?: string };
        };
        const bcId = info?.targetInfo?.browserContextId;
        if (bcId && incognitoIds.has(bcId)) {
          confirmedIncognitoCount++;
          continue;
        }
        confirmedRegular = ctx;
        break;
      } catch {
        if (!unknownCandidate) unknownCandidate = ctx;
      } finally {
        await pageCdp?.detach().catch(() => {});
      }
    } else {
      const internalId = (ctx as unknown as { _browserContextId?: string })
        ._browserContextId;
      if (internalId && incognitoIds.has(internalId)) {
        confirmedIncognitoCount++;
        continue;
      }
      if (!unknownCandidate) unknownCandidate = ctx;
    }
  }

  if (confirmedRegular) return confirmedRegular;
  if (unknownCandidate) return unknownCandidate;
  if (confirmedIncognitoCount === contexts.length) {
    throw new IncognitoOnlyError(
      "Only an Incognito browser window is open. Open a regular Chrome window (not Incognito) or choose Open regular browser in Settings.",
    );
  }
  return contexts[0];
}

export function validateBrowserEndpoint(raw: unknown): string {
  let url: URL;
  try {
    url = new URL(String(raw));
  } catch {
    throw new Error(
      "Enter a local browser address such as http://127.0.0.1:9222.",
    );
  }
  if (
    !["http:", "ws:"].includes(url.protocol) ||
    !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) ||
    url.username ||
    url.password ||
    (url.protocol === "http:"
      ? url.pathname !== "/"
      : !browserPath.test(url.pathname)) ||
    url.search ||
    url.hash ||
    !url.port
  )
    throw new Error(
      "Use a loopback HTTP address or browser WebSocket with a port and no credentials. WebSocket paths must start with /devtools/browser.",
    );
  return url.protocol === "http:" ? url.origin : url.href;
}
export class BrowserConnection {
  private endpoint = "http://127.0.0.1:9222";
  private epoch = 0;
  private browser?: Browser;
  private context?: BrowserContext;
  private pending?: Promise<BrowserContext>;
  private opening?: Promise<BrowserContext>;
  private disconnectListeners = new Set<() => void>();
  private connectListeners = new Set<(context: BrowserContext) => void>();
  private autoMonitorActive = false;
  private healthChecking = false;
  private reconnectTimer?: ReturnType<typeof setTimeout>;
  private healthTimer?: ReturnType<typeof setInterval>;
  private reconnectAttempt = 0;
  private readonly reconnectDelaysMs: number[];
  private readonly healthIntervalMs: number;
  private readonly healthPingTimeoutMs: number;
  constructor(
    private directory: string,
    private launchOptions: {
      executablePath?: string;
      headless?: boolean;
      reconnectDelaysMs?: number[];
      healthIntervalMs?: number;
      healthPingTimeoutMs?: number;
    } = {},
  ) {
    this.reconnectDelaysMs = launchOptions.reconnectDelaysMs || [
      2_000, 5_000, 10_000, 30_000,
    ];
    this.healthIntervalMs = launchOptions.healthIntervalMs ?? 15_000;
    this.healthPingTimeoutMs = launchOptions.healthPingTimeoutMs ?? 5_000;
  }
  onDisconnect(listener: () => void): () => void {
    this.disconnectListeners.add(listener);
    return () => {
      this.disconnectListeners.delete(listener);
    };
  }
  onConnect(listener: (context: BrowserContext) => void): () => void {
    this.connectListeners.add(listener);
    return () => {
      this.connectListeners.delete(listener);
    };
  }
  isConnected(): boolean {
    return !!this.browser?.isConnected();
  }
  currentContext(): BrowserContext | undefined {
    return this.browser?.isConnected() ? this.context : undefined;
  }
  private emitDisconnect() {
    for (const listener of this.disconnectListeners) {
      try {
        listener();
      } catch {
        /* ignore subscriber errors */
      }
    }
  }
  private emitConnect(context: BrowserContext) {
    for (const listener of this.connectListeners) {
      try {
        listener(context);
      } catch {
        /* ignore subscriber errors */
      }
    }
  }
  private clearReconnectTimer() {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
  }
  /**
   * Probes an HTTP CDP endpoint safely without ever triggering Chrome 144+/158
   * approval dialogs (which return HTTP 404 on /json/version) or launching Chrome.
   */
  async probeHttpEndpoint(): Promise<boolean> {
    let endpoint: URL;
    try {
      endpoint = new URL(this.endpoint);
    } catch {
      return false;
    }
    if (endpoint.protocol !== "http:") return false;
    try {
      const response = await fetch(`${this.endpoint}/json/version`, {
        signal: AbortSignal.timeout(1500),
        redirect: "error",
      });
      if (response.status !== 200) return false;
      const data = (await response.json()) as {
        webSocketDebuggerUrl?: string;
      };
      if (!data.webSocketDebuggerUrl) return false;
      const socket = new URL(data.webSocketDebuggerUrl);
      return (
        socket.protocol === "ws:" &&
        ["127.0.0.1", "localhost", "[::1]"].includes(socket.hostname) &&
        !socket.username &&
        !socket.password &&
        socket.port === endpoint.port &&
        browserPath.test(socket.pathname) &&
        !socket.search &&
        !socket.hash
      );
    } catch {
      return false;
    }
  }
  async tryAutoAttach(): Promise<BrowserContext | undefined> {
    if (this.browser?.isConnected() && this.context) return this.context;
    if (this.pending || this.opening) return undefined;
    const myEpoch = this.epoch;
    const ready = await this.probeHttpEndpoint();
    if (!ready || myEpoch !== this.epoch) return undefined;
    try {
      return await this.attach();
    } catch {
      return undefined;
    }
  }
  private scheduleReconnect() {
    if (!this.autoMonitorActive || this.reconnectTimer) return;
    if (this.browser?.isConnected()) return;
    const idx = Math.min(
      this.reconnectAttempt,
      this.reconnectDelaysMs.length - 1,
    );
    const delay = this.reconnectDelaysMs[idx] ?? 30_000;
    this.reconnectAttempt++;
    const myEpoch = this.epoch;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      if (!this.autoMonitorActive || myEpoch !== this.epoch) return;
      void this.tryAutoAttach().then((ctx) => {
        if (!ctx && this.autoMonitorActive && myEpoch === this.epoch) {
          this.scheduleReconnect();
        }
      });
    }, delay);
    this.reconnectTimer.unref?.();
  }
  private async checkConnectionHealth() {
    if (!this.autoMonitorActive || this.healthChecking) return;
    this.healthChecking = true;
    try {
      const browser = this.browser;
      if (!browser) {
        if (!this.reconnectTimer && !this.pending && !this.opening) {
          await this.tryAutoAttach();
        }
        return;
      }
      if (!browser.isConnected()) {
        this.handleUnexpectedDisconnect(browser);
        return;
      }
      // Lightweight CDP keepalive ping to detect half-open dead WebSockets early.
      const newBrowserCdp = (
        browser as unknown as {
          newBrowserCDPSession?: () => Promise<{
            send(method: string): Promise<unknown>;
            detach(): Promise<void>;
          }>;
        }
      ).newBrowserCDPSession;
      if (typeof newBrowserCdp === "function") {
        let cdp:
          | { send(method: string): Promise<unknown>; detach(): Promise<void> }
          | undefined;
        let timeoutId: ReturnType<typeof setTimeout> | undefined;
        try {
          const ping = (async () => {
            cdp = await newBrowserCdp.call(browser);
            await cdp.send("Browser.getVersion");
          })();
          await Promise.race([
            ping,
            new Promise<never>((_, reject) => {
              timeoutId = setTimeout(
                () => reject(new Error("CDP health ping timed out")),
                this.healthPingTimeoutMs,
              );
              timeoutId.unref?.();
            }),
          ]);
        } catch {
          if (this.browser === browser) {
            if (browser.isConnected()) {
              await browser.close().catch(() => {});
            }
            this.handleUnexpectedDisconnect(browser);
          }
        } finally {
          if (timeoutId) clearTimeout(timeoutId);
          await cdp?.detach().catch(() => {});
        }
      }
    } finally {
      this.healthChecking = false;
    }
  }
  private handleUnexpectedDisconnect(browser: Browser) {
    if (this.browser !== browser) return;
    this.browser = undefined;
    this.context = undefined;
    this.emitDisconnect();
    if (this.autoMonitorActive) {
      this.reconnectAttempt = 0;
      this.scheduleReconnect();
    }
  }
  startAutoMonitor() {
    if (this.autoMonitorActive) return;
    this.autoMonitorActive = true;
    this.reconnectAttempt = 0;
    void this.tryAutoAttach();
    this.healthTimer = setInterval(() => {
      void this.checkConnectionHealth();
    }, this.healthIntervalMs);
    this.healthTimer.unref?.();
  }
  stopAutoMonitor() {
    this.autoMonitorActive = false;
    this.clearReconnectTimer();
    if (this.healthTimer) {
      clearInterval(this.healthTimer);
      this.healthTimer = undefined;
    }
  }
  async init() {
    try {
      this.endpoint = validateBrowserEndpoint(
        JSON.parse(
          await readFile(resolve(this.directory, "browser.json"), "utf8"),
        ).endpoint,
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  settings() {
    return { endpoint: this.endpoint };
  }
  async configure(value: unknown) {
    const endpoint = validateBrowserEndpoint(
      (value as { endpoint?: unknown })?.endpoint,
    );
    await mkdir(this.directory, { recursive: true });
    const target = resolve(this.directory, "browser.json");
    const temp = `${target}.${process.pid}.${randomUUID()}.tmp`;
    try {
      const fh = await open(temp, "w", 0o600);
      try {
        await fh.writeFile(JSON.stringify({ endpoint }), "utf8");
        await fh.sync();
      } finally {
        await fh.close();
      }
      for (let attempt = 0; attempt < 4; attempt++) {
        try {
          await rename(temp, target);
          break;
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (
            attempt === 3 ||
            (code !== "EPERM" && code !== "EBUSY" && code !== "EACCES")
          )
            throw error;
          await new Promise((done) => setTimeout(done, 40 * (attempt + 1)));
        }
      }
    } catch (error) {
      await rm(temp, { force: true }).catch(() => {});
      throw error;
    }
    this.epoch++;
    this.clearReconnectTimer();
    this.reconnectAttempt = 0;
    this.pending = undefined;
    this.opening = undefined;
    await this.disconnect();
    this.endpoint = endpoint;
    if (this.autoMonitorActive) {
      void this.tryAutoAttach();
    }
    return this.settings();
  }
  private raceSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
    if (!signal) return promise;
    if (signal.aborted) return Promise.reject(signal.reason);
    return new Promise<T>((resolvePromise, rejectPromise) => {
      const onAbort = () => rejectPromise(signal.reason);
      signal.addEventListener("abort", onAbort, { once: true });
      promise.then(
        (value) => {
          signal.removeEventListener("abort", onAbort);
          resolvePromise(value);
        },
        (error) => {
          signal.removeEventListener("abort", onAbort);
          rejectPromise(error);
        },
      );
    });
  }
  private async attach(signal?: AbortSignal): Promise<BrowserContext> {
    signal?.throwIfAborted();
    if (this.browser?.isConnected()) {
      const existing = await this.raceSignal(
        selectRegularContext(this.browser),
        signal,
      );
      if (existing) {
        this.context = existing;
        return existing;
      }
    }
    if (this.pending) return this.raceSignal(this.pending, signal);
    const myEpoch = this.epoch;
    const pending = this.attachOnce(myEpoch);
    this.pending = pending;
    try {
      return await this.raceSignal(pending, signal);
    } finally {
      if (this.pending === pending) this.pending = undefined;
    }
  }
  private async attachOnce(myEpoch: number): Promise<BrowserContext> {
    const endpoint = new URL(this.endpoint);
    let approval = endpoint.protocol === "ws:";
    let socket: URL;
    if (endpoint.protocol === "ws:") socket = endpoint;
    else {
      let version: Response;
      try {
        version = await fetch(`${this.endpoint}/json/version`, {
          signal: AbortSignal.timeout(2000),
          redirect: "error",
        });
      } catch (error) {
        const cause = (
          error as { cause?: { code?: string; errors?: { code?: string }[] } }
        ).cause;
        if (
          cause?.code === "ECONNREFUSED" ||
          (cause?.errors?.length &&
            cause.errors.every((item) => item.code === "ECONNREFUSED"))
        )
          throw new BrowserUnavailableError(
            "No browser is listening at this address.",
          );
        throw new Error(
          "The browser address did not respond. Check the address in Settings before retrying.",
        );
      }
      if (version.status === 404) {
        // Chrome 144+ approval-based debugging deliberately has no HTTP discovery.
        // Its existing profile publishes the browser path in DevToolsActivePort.
        approval = true;
        socket = new URL(
          (await this.activeSocket(endpoint)) ||
            `ws://${endpoint.host}/devtools/browser`,
        );
      } else {
        if (!version.ok)
          throw new Error(
            "The browser address is occupied by another service or debugging is unavailable. Check its port in Settings.",
          );
        try {
          const data = (await version.json()) as {
            webSocketDebuggerUrl?: string;
          };
          socket = new URL(data.webSocketDebuggerUrl || "");
        } catch {
          throw new Error(
            "The browser address is occupied by another service. Use the debugging address shown by Chrome or Edge.",
          );
        }
      }
    }
    if (
      socket.protocol !== "ws:" ||
      !["127.0.0.1", "localhost", "[::1]"].includes(socket.hostname) ||
      socket.username ||
      socket.password ||
      socket.port !== endpoint.port ||
      !browserPath.test(socket.pathname) ||
      socket.search ||
      socket.hash
    )
      throw new Error("The browser must expose a local debugging connection.");
    let browser: Browser;
    try {
      browser = await chromium.connectOverCDP(socket.href, {
        timeout: approval ? 120_000 : 5000,
      });
    } catch (error) {
      const reason = (error as Error).message
        .split("\n")[0]
        .replace(/wss?:\/\/\S+/g, "[local browser]");
      console.warn(`Browser connection failed: ${reason}`);
      throw new Error(
        approval
          ? "Chrome needs your approval. In your open Chrome window, choose Allow for remote debugging, then retry Connect existing browser. If no prompt appears, enable access at chrome://inspect/#remote-debugging and use the address shown there."
          : "The browser is running but its debugging connection failed. Check the address in Settings; no additional browser was opened.",
      );
    }
    let context: BrowserContext | undefined;
    try {
      context = await selectRegularContext(browser);
    } catch (error) {
      await browser.close().catch(() => {});
      throw error;
    }
    if (!context) {
      await browser.close().catch(() => {});
      throw new Error("The browser has no regular session to connect to.");
    }
    if (myEpoch !== this.epoch) {
      await browser.close().catch(() => {});
      throw new Error(
        "Browser settings changed while connecting. Retry with the updated address.",
      );
    }
    this.browser = browser;
    this.context = context;
    this.clearReconnectTimer();
    this.reconnectAttempt = 0;
    browser.once?.("disconnected", () => {
      this.handleUnexpectedDisconnect(browser);
    });
    this.emitConnect(context);
    return context;
  }
  private async activeSocket(endpoint: URL): Promise<string | undefined> {
    const profiles = [resolve(this.directory, "regular-browser")];
    if (process.platform === "win32" && process.env.LOCALAPPDATA)
      profiles.push(
        resolve(process.env.LOCALAPPDATA, "Google/Chrome/User Data"),
        resolve(process.env.LOCALAPPDATA, "Microsoft/Edge/User Data"),
      );
    else if (process.platform === "darwin")
      profiles.push(
        resolve(homedir(), "Library/Application Support/Google/Chrome"),
        resolve(homedir(), "Library/Application Support/Microsoft Edge"),
      );
    else if (process.platform !== "win32") {
      const config =
        process.env.XDG_CONFIG_HOME || resolve(homedir(), ".config");
      profiles.push(
        resolve(config, "google-chrome"),
        resolve(config, "chromium"),
        resolve(config, "microsoft-edge"),
      );
    }
    for (const profile of profiles) {
      try {
        const [port, path] = (
          await readFile(resolve(profile, "DevToolsActivePort"), "utf8")
        )
          .split(/\r?\n/)
          .map((value) => value.trim());
        if (port === endpoint.port && browserPath.test(path || ""))
          return `ws://${endpoint.host}${path}`;
      } catch {
        /* A missing/inaccessible profile is not permission to read other profile data. */
      }
    }
  }
  async connect(signal?: AbortSignal): Promise<BrowserContext> {
    try {
      return await this.attach(signal);
    } catch (error) {
      if (signal?.aborted) throw error;
      if (!(error instanceof BrowserUnavailableError)) throw error;
      throw new Error(
        "Cannot connect to your browser. In Settings, enable browser access or choose Open regular browser, then retry. Browsers need local debugging enabled before the bot can use their tabs.",
      );
    }
  }
  async openRegular(signal?: AbortSignal): Promise<BrowserContext> {
    signal?.throwIfAborted();
    if (this.opening) return this.raceSignal(this.opening, signal);
    const myEpoch = this.epoch;
    const opening = this.openRegularOnce(myEpoch);
    this.opening = opening;
    try {
      return await this.raceSignal(opening, signal);
    } finally {
      if (this.opening === opening) this.opening = undefined;
    }
  }
  private async openRegularOnce(myEpoch: number): Promise<BrowserContext> {
    try {
      return await this.attach();
    } catch (error) {
      if (!(error instanceof BrowserUnavailableError)) throw error;
    }
    if (myEpoch !== this.epoch) {
      throw new Error(
        "Browser settings changed while launching. Retry with the updated address.",
      );
    }
    if (new URL(this.endpoint).protocol !== "http:")
      throw new Error(
        "A browser WebSocket is for connecting to an existing browser. Use a local HTTP address to open a regular browser.",
      );
    const executable =
      this.launchOptions.executablePath || (await findBrowser());
    const profile = resolve(this.directory, "regular-browser");
    await mkdir(profile, { recursive: true });
    const args = [
      `--user-data-dir=${profile}`,
      "--profile-directory=Default",
      `--remote-debugging-port=${new URL(this.endpoint).port}`,
      "--remote-debugging-address=127.0.0.1",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-background-timer-throttling",
      "--disable-backgrounding-occluded-windows",
      "--disable-renderer-backgrounding",
      ...(this.launchOptions.headless
        ? ["--headless=new", "--no-sandbox"]
        : []),
      "about:blank",
    ];
    // Spawn browser directly with an argv array (never cmd.exe shell interpolation).
    const child = spawn(executable, args, {
      detached: true,
      stdio: "ignore",
      windowsHide: Boolean(this.launchOptions.headless),
    });
    let launchError = false;
    let exitCode: number | null | undefined;
    child.once("error", () => {
      launchError = true;
    });
    child.once("exit", (code) => {
      exitCode = code;
    });
    child.unref();
    for (let attempt = 0; attempt < 40 && !launchError; attempt++) {
      if (myEpoch !== this.epoch) {
        throw new Error(
          "Browser settings changed while launching. Retry with the updated address.",
        );
      }
      try {
        return await this.attach();
      } catch (error) {
        if (!(error instanceof BrowserUnavailableError)) throw error;
      }
      if (exitCode !== undefined) break;
      await new Promise((done) => setTimeout(done, 250));
    }
    throw new Error(
      "The regular browser exited before debugging became available. Close only the cinema profile window and retry, or connect to your existing browser in Settings.",
    );
  }
  async disconnect() {
    // A CDP-attached Browser.close disconnects Playwright; it does not close Chrome.
    this.clearReconnectTimer();
    const browser = this.browser;
    this.browser = undefined;
    this.context = undefined;
    await browser?.close().catch(() => {});
    if (browser) this.emitDisconnect();
  }
}
async function findBrowser(): Promise<string> {
  const candidates =
    process.platform === "win32"
      ? [
          resolve(
            process.env.PROGRAMFILES || "C:/Program Files",
            "Google/Chrome/Application/chrome.exe",
          ),
          resolve(
            process.env["PROGRAMFILES(X86)"] || "C:/Program Files (x86)",
            "Microsoft/Edge/Application/msedge.exe",
          ),
          resolve(
            process.env.LOCALAPPDATA || "",
            "Google/Chrome/Application/chrome.exe",
          ),
        ]
      : process.platform === "darwin"
        ? [
            "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
            "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
          ]
        : [
            "/usr/bin/google-chrome",
            "/usr/bin/chromium",
            "/usr/bin/chromium-browser",
            "/usr/bin/microsoft-edge",
          ];
  for (const candidate of candidates) {
    try {
      await access(candidate);
      return candidate;
    } catch {}
  }
  throw new Error(
    "Install Chrome or Edge, or start your browser with local debugging and connect to it in Settings.",
  );
}
