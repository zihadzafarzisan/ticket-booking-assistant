import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { dirname } from "node:path";
import type { CredentialStatus } from "./contracts";

export interface CinemaCredentials {
  email: string;
  password: string;
}
export interface SecretProtector {
  protect(value: string): Promise<string>;
  unprotect(value: string): Promise<string>;
}
const DPAPI_TIMEOUT_MS = 10_000;

function dpapi(
  operation: "Protect" | "Unprotect",
  input: string,
): Promise<string> {
  // Secrets travel over stdin, never command-line arguments or application logs.
  const script = `Add-Type -AssemblyName System.Security; $bytes=[Convert]::FromBase64String([Console]::In.ReadToEnd()); $result=[Security.Cryptography.ProtectedData]::${operation}($bytes,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser); [Console]::Out.Write([Convert]::ToBase64String($result))`;
  return new Promise((resolve, reject) => {
    let settled = false;
    const child = spawn(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", script],
      { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] },
    );
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill();
      reject(
        new Error(
          "Windows credential protection timed out. Use session-only storage or retry.",
        ),
      );
    }, DPAPI_TIMEOUT_MS);
    let output = "";
    child.stdout.on("data", (value) => {
      output += value;
    });
    child.stderr.resume();
    child.once("error", () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(
        new Error(
          "Windows credential protection is unavailable. Use session-only storage.",
        ),
      );
    });
    child.once("exit", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code === 0) resolve(output.trim());
      else
        reject(
          new Error(
            "Windows could not protect or unlock the saved Cineplex login.",
          ),
        );
    });
    child.stdin.on("error", () => {});
    child.stdin.end(input);
  });
}
export const windowsProtector: SecretProtector = {
  protect: (value) => dpapi("Protect", Buffer.from(value).toString("base64")),
  unprotect: async (value) =>
    Buffer.from(await dpapi("Unprotect", value), "base64").toString("utf8"),
};

export function getDefaultSecretProtector(): SecretProtector | undefined {
  return process.platform === "win32" ? windowsProtector : undefined;
}

async function atomicWriteFile(filename: string, content: string) {
  await mkdir(dirname(filename), { recursive: true });
  const temp = `${filename}.${process.pid}.${randomUUID()}.tmp`;
  try {
    const fh = await open(temp, "w", 0o600);
    try {
      await fh.writeFile(content, "utf8");
      await fh.sync();
    } finally {
      await fh.close();
    }
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        await rename(temp, filename);
        return;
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
}

export class CredentialStore {
  private value?: CinemaCredentials;
  private remembered = false;
  private pending: Promise<unknown> = Promise.resolve();
  constructor(
    private filename: string,
    private protector: SecretProtector | undefined = getDefaultSecretProtector(),
  ) {}
  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.pending.catch(() => {}).then(fn);
    this.pending = run.catch(() => {});
    return run;
  }
  async init() {
    let saved: string;
    try {
      saved = await readFile(this.filename, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    if (!this.protector)
      throw new Error(
        "Saved Cineplex login requires Windows credential protection. Clear it on the original computer.",
      );
    try {
      const record = JSON.parse(saved);
      if (record.version !== 1 || typeof record.protected !== "string")
        throw new Error();
      this.value = validateCredentials(
        JSON.parse(await this.protector.unprotect(record.protected)),
      );
      this.remembered = true;
    } catch {
      throw new Error(
        "Could not unlock saved Cineplex login. Remove credentials.json and enter it again in Settings.",
      );
    }
  }
  status(): CredentialStatus {
    return {
      configured: !!this.value,
      email: this.value?.email || "",
      remembered: this.remembered,
      canRemember: !!this.protector,
    };
  }
  get(): CinemaCredentials | undefined {
    return this.value ? { ...this.value } : undefined;
  }
  save(value: unknown): Promise<CredentialStatus> {
    return this.enqueue(async () => {
      const credentials = validateCredentials(value);
      const remember = (value as Record<string, unknown>).remember === true;
      if (remember) {
        if (!this.protector)
          throw new Error(
            "Encrypted storage is available on Windows only. Use session-only storage.",
          );
        const protectedValue = await this.protector.protect(
          JSON.stringify(credentials),
        );
        await atomicWriteFile(
          this.filename,
          JSON.stringify({ version: 1, protected: protectedValue }),
        );
      } else await rm(this.filename, { force: true });
      this.value = credentials;
      this.remembered = remember;
      return this.status();
    });
  }
  clear(): Promise<CredentialStatus> {
    return this.enqueue(async () => {
      await rm(this.filename, { force: true });
      this.value = undefined;
      this.remembered = false;
      return this.status();
    });
  }
}
function validateCredentials(value: unknown): CinemaCredentials {
  const input = value as Record<string, unknown> | null;
  const email = typeof input?.email === "string" ? input.email.trim() : "";
  const password = typeof input?.password === "string" ? input.password : "";
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254)
    throw new Error("Enter a valid Cineplex email address.");
  if (!password || password.length > 1024)
    throw new Error("Enter your Cineplex password (maximum 1024 characters).");
  return { email, password };
}
