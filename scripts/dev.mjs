import { build, createServer } from "vite";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
process.env.BOT_EMBEDDED = "1";
await build({
  configFile: resolve(root, "bot/vite.config.ts"),
  logLevel: "warn",
});
const vite = await createServer({
  configFile: resolve(root, "dashboard/vite.config.ts"),
  server: { middlewareMode: true },
  appType: "spa",
});
try {
  const { startBot } = await import(
    pathToFileURL(resolve(root, "bot/dist/index.js")).href
  );
  const bot = await startBot({
    devHandler: (req, res) =>
      vite.middlewares(req, res, () => {
        res.statusCode = 404;
        res.end("Not found");
      }),
  });
  let closing = false;
  for (const signal of ["SIGINT", "SIGTERM"])
    process.once(signal, async () => {
      if (closing) return;
      closing = true;
      try {
        await bot.close();
      } catch (err) {
        console.error("Failed to close bot cleanly:", err);
      } finally {
        try {
          await vite.close();
        } catch (err) {
          console.error("Failed to close Vite cleanly:", err);
        }
        process.exit(0);
      }
    });
} catch (error) {
  console.error(error);
  try {
    await vite.close();
  } catch {
    // Ignore close errors during startup failure cleanup
  }
  process.exitCode = 1;
}
