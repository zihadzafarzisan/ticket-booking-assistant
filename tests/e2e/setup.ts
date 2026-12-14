import { resolve } from "node:path";
import { LiveInventoryService } from "../../bot/src/live-inventory";
import { inventoryFixture } from "../../bot/src/testing/live-fixture";
export default async function setup() {
  process.env.BOT_EMBEDDED = "1";
  process.env.BOT_HEADLESS = "1";
  process.env.BOT_NO_NOTIFY = "1";
  const distEntry: string = "../../bot/dist/index.js";
  const { startBot } = (await import(
    distEntry
  )) as typeof import("../../bot/src/index");
  const tomorrow = new Date(Date.now() + 30 * 3600_000)
    .toISOString()
    .slice(0, 10);
  const fixture = inventoryFixture(tomorrow);
  const unannounced = {
    id: "movie-unannounced",
    title: { en: "Unannounced Film" },
    isNowShowing: true,
    isUpcoming: false,
    organizerOrgId: fixture.movies[0].organizerOrgId,
    formats: ["2D", "3D"],
    duration: 140,
    language: "en",
    genres: ["Drama"],
  };
  Object.assign(unannounced, { localReleaseDate: "2099-12-18" });
  fixture.movies.push(unannounced);
  const inventory = new LiveInventoryService(fixture.fetcher);
  await inventory.refresh();
  const bot = await startBot({
    port: 4318,
    dataDirectory: resolve(`.bot-test-data/e2e-${Date.now()}`),
    inventory,
  });
  return async () => {
    await bot.close();
  };
}
