import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { TaskStore } from "./store";
import { BotRunner } from "./runner";
import { DiscoveryService } from "./discovery";
import { BrowserDriver } from "./browser";
import { createBotServer, type ServerOptions } from "./server";
import { LiveInventoryService } from "./live-inventory";
import { LiveStarCineplexAdapter } from "./live-adapter";
import { BrowserConnection } from "./browser-connection";
import { CredentialStore } from "./credentials";
import { BotNotifier } from "./notifier";
import { TerminalMonitor, watchBotTerminal } from "./terminal-monitor";
import { DemoSandboxService } from "./demo-sandbox";

export { BotNotifier, DemoSandboxService, TerminalMonitor, watchBotTerminal };

export async function startBot(
  options: ServerOptions & {
    port?: number;
    dataDirectory?: string;
    terminalMonitor?: boolean;
  } = {},
) {
  const port = options.port ?? Number(process.env.BOT_PORT || 4317);
  if (!Number.isInteger(port) || port < 0 || port > 65535)
    throw new Error("Invalid BOT_PORT.");
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
  const data = resolve(
    options.dataDirectory ||
      process.env.BOT_DATA_DIR ||
      resolve(root, ".bot-data"),
  );
  const headless = process.env.BOT_HEADLESS === "1";
  const inventory = options.inventory || new LiveInventoryService();
  const demoSandbox = options.demoSandbox || new DemoSandboxService();
  const credentials =
    options.credentials ||
    new CredentialStore(resolve(data, "credentials.json"));
  const browserConnection =
    options.browserConnection || new BrowserConnection(data, { headless });
  let monitor: TerminalMonitor | undefined;
  const notifier =
    options.notifier ||
    new BotNotifier(resolve(data, "notifier.json"), {
      onDispatch: (result) => monitor?.printNotification(result),
    });
  try {
    await credentials.init();
  } catch (error) {
    console.warn(
      `Warning: ${(error as Error).message} Starting without saved credentials.`,
    );
  }
  try {
    await browserConnection.init();
  } catch (error) {
    console.warn(
      `Warning: Could not read saved browser settings (${(error as Error).message}). Using default endpoint.`,
    );
  }
  try {
    await notifier.init();
  } catch (error) {
    console.warn(
      `Warning: Could not read saved notifier settings (${(error as Error).message}). Using default alerts.`,
    );
  }
  const useConnection = !(headless && !options.browserConnection);
  const runner = new BotRunner(
    new TaskStore(resolve(data, "tasks.json")),
    new DiscoveryService(
      new LiveStarCineplexAdapter(inventory),
      undefined,
      demoSandbox,
      () => demoSandbox.getBaseUrl(),
    ),
    new BrowserDriver(resolve(data, "browser-profile"), headless, {
      ...(useConnection ? { connection: browserConnection } : {}),
      credentials,
    }),
  );
  await runner.init();
  if (useConnection) {
    browserConnection.startAutoMonitor();
  }
  const { server, closeEvents } = createBotServer(runner, {
    staticDirectory: resolve(root, "dashboard/dist"),
    ...options,
    inventory,
    demoSandbox,
    credentials,
    browserConnection,
    notifier,
  });
  try {
    await new Promise<void>((done, reject) => {
      server.once("error", reject);
      server.listen(port, "127.0.0.1", () => done());
    });
  } catch (error) {
    await inventory.stop();
    await runner.shutdown();
    throw error;
  }
  inventory.start();
  const address = server.address();
  const actualPort =
    typeof address === "object" && address ? address.port : port;
  const dashboardUrl = `http://127.0.0.1:${actualPort}`;
  demoSandbox.setBaseUrl(dashboardUrl);
  const enableTerminal =
    options.terminalMonitor ?? process.env.BOT_QUIET !== "1";
  let unsubscribeTerminal: (() => void) | undefined;
  notifier.handleSnapshot(runner.snapshot());
  const unsubscribeNotifier = runner.subscribe(() => {
    notifier.handleSnapshot(runner.snapshot());
  });
  if (enableTerminal) {
    monitor = new TerminalMonitor({ dashboardUrl });
    monitor.printBanner("server");
    monitor.handleSnapshot(runner.snapshot());
    unsubscribeTerminal = runner.subscribe(() => {
      monitor?.handleSnapshot(runner.snapshot());
    });
  } else {
    console.log(
      `\n  Movie Ticket Bot\n  Dashboard: ${dashboardUrl}\n  Jobs continue while this process is running.\n`,
    );
  }
  let closing = false;
  const close = async () => {
    if (closing) return;
    closing = true;
    unsubscribeNotifier();
    unsubscribeTerminal?.();
    unsubscribeTerminal = undefined;
    closeEvents();
    browserConnection.stopAutoMonitor();
    await inventory.stop();
    server.closeIdleConnections?.();
    const forceCloseTimer = setTimeout(() => {
      server.closeAllConnections?.();
    }, 2000);
    forceCloseTimer.unref?.();
    try {
      await new Promise<void>((done) => server.close(() => done()));
    } finally {
      clearTimeout(forceCloseTimer);
    }
    await runner.shutdown();
  };
  return {
    server,
    runner,
    inventory,
    notifier,
    demoSandbox,
    close,
    port: actualPort,
  };
}

function parseWatchArgs(argv: string[]) {
  const watch = argv.includes("--watch");
  const portIndex = argv.indexOf("--port");
  const portArg = portIndex >= 0 ? argv[portIndex + 1] : undefined;
  const port = Number(portArg || process.env.BOT_PORT || 4317);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid port "${portArg || process.env.BOT_PORT}".`);
  }
  return { watch, port };
}

if (process.env.BOT_EMBEDDED !== "1") {
  const { watch, port } = parseWatchArgs(process.argv.slice(2));
  if (watch) {
    watchBotTerminal(`http://127.0.0.1:${port}`).catch((error) => {
      console.error(`Terminal monitor stopped: ${(error as Error).message}`);
      process.exitCode = 1;
    });
  } else {
    startBot()
      .then(({ close }) => {
        for (const signal of ["SIGINT", "SIGTERM"] as const)
          process.once(signal, () => {
            void close()
              .then(() => process.exit(0))
              .catch((err) => {
                console.error(`Shutdown error: ${(err as Error).message}`);
                process.exit(1);
              });
          });
      })
      .catch((error) => {
        console.error(`Could not start bot: ${error.message}`);
        process.exitCode = 1;
      });
  }
}
