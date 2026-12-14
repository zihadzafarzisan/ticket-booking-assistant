import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const node = process.execPath;
const commands = [
  [
    resolve(root, "node_modules/typescript/bin/tsc"),
    "-p",
    resolve(root, "bot/tsconfig.json"),
    "--noEmit",
  ],
  [
    resolve(root, "node_modules/typescript/bin/tsc"),
    "-p",
    resolve(root, "dashboard/tsconfig.json"),
    "--noEmit",
  ],
  [
    resolve(root, "node_modules/vite/bin/vite.js"),
    "build",
    "--config",
    resolve(root, "bot/vite.config.ts"),
  ],
  [
    resolve(root, "node_modules/vite/bin/vite.js"),
    "build",
    "--config",
    resolve(root, "dashboard/vite.config.ts"),
  ],
];
for (const command of commands) {
  const result = spawnSync(node, command, {
    stdio: "inherit",
    cwd: root,
  });
  if (result.error) {
    console.error(result.error);
    process.exit(1);
  }
  if (result.status !== 0) process.exit(result.status || 1);
}
