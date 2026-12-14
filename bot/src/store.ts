import { copyFile, mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { dirname } from "node:path";
import type { BotTask } from "./contracts";

function parseTasksPayload(raw: string): BotTask[] {
  const value = JSON.parse(raw) as unknown;
  if (
    !value ||
    typeof value !== "object" ||
    (value as { version?: unknown }).version !== 1 ||
    !Array.isArray((value as { tasks?: unknown }).tasks)
  ) {
    throw new Error("Unsupported task store format.");
  }
  const tasks = (value as { tasks: unknown[] }).tasks;
  for (const item of tasks) {
    if (
      !item ||
      typeof item !== "object" ||
      typeof (item as { id?: unknown }).id !== "string" ||
      !(item as { id: string }).id ||
      !(item as { input?: unknown }).input ||
      typeof (item as { input?: unknown }).input !== "object" ||
      !Array.isArray((item as { results?: unknown }).results) ||
      !Array.isArray((item as { logs?: unknown }).logs)
    ) {
      throw new Error("Corrupted task record in task store.");
    }
  }
  return tasks as BotTask[];
}

export class TaskStore {
  private pending: Promise<void> = Promise.resolve();
  private lastError?: Error;
  constructor(readonly filename: string) {}
  getLastError(): Error | undefined {
    return this.lastError;
  }
  async load(): Promise<BotTask[]> {
    try {
      return parseTasksPayload(await readFile(this.filename, "utf8"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      const backup = `${this.filename}.bak`;
      try {
        const recovered = parseTasksPayload(await readFile(backup, "utf8"));
        console.warn(
          `Warning: Primary task store was unreadable (${(error as Error).message}); recovered ${recovered.length} task(s) from backup.`,
        );
        return recovered;
      } catch {
        throw new Error(
          `Could not read saved tasks: ${(error as Error).message}`,
        );
      }
    }
  }
  save(tasks: BotTask[]): Promise<void> {
    const content = JSON.stringify({ version: 1, tasks });
    const run = this.pending
      .catch(() => {})
      .then(async () => {
        await mkdir(dirname(this.filename), { recursive: true });
        const temp = `${this.filename}.${process.pid}.${randomUUID()}.tmp`;
        const backup = `${this.filename}.bak`;
        try {
          const fh = await open(temp, "w", 0o600);
          try {
            await fh.writeFile(content, "utf8");
            await fh.sync();
          } finally {
            await fh.close();
          }
          await copyFile(this.filename, backup).catch(() => {});
          for (let attempt = 0; attempt < 4; attempt++) {
            try {
              await rename(temp, this.filename);
              this.lastError = undefined;
              return;
            } catch (error) {
              const code = (error as NodeJS.ErrnoException).code;
              if (
                attempt === 3 ||
                (code !== "EPERM" && code !== "EBUSY" && code !== "EACCES")
              )
                throw error;
              await new Promise((done) =>
                setTimeout(done, 40 * (attempt + 1)),
              );
            }
          }
        } catch (error) {
          this.lastError =
            error instanceof Error ? error : new Error(String(error));
          await rm(temp, { force: true }).catch(() => {});
          throw this.lastError;
        }
      });
    this.pending = run.catch(() => {});
    return run;
  }
  flush() {
    return this.pending;
  }
}
