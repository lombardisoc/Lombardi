import { spawn } from "node:child_process";

export type CommandResult = { command: string; exitCode: number | null; signal: NodeJS.Signals | null; output: string; durationMs: number; timedOut: boolean };

export async function runCommand(command: string, args: string[], options: { cwd: string; env?: NodeJS.ProcessEnv; timeoutMs: number }): Promise<CommandResult> {
  const started = Date.now();
  return await new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd: options.cwd, env: options.env ?? process.env, stdio: ["ignore", "pipe", "pipe"] });
    const chunks: Buffer[] = [];
    let bytes = 0;
    let timedOut = false;
    const collect = (chunk: Buffer) => {
      if (bytes >= 120_000) return;
      chunks.push(chunk.subarray(0, 120_000 - bytes));
      bytes += chunk.length;
    };
    child.stdout.on("data", collect);
    child.stderr.on("data", collect);
    child.once("error", reject);
    const timeout = setTimeout(() => { timedOut = true; child.kill("SIGTERM"); }, options.timeoutMs);
    child.once("close", (exitCode, signal) => {
      clearTimeout(timeout);
      resolve({
        command: [command, ...args].map((value) => value.includes(" ") ? JSON.stringify(value) : value).join(" "),
        exitCode,
        signal,
        output: Buffer.concat(chunks).toString("utf8"),
        durationMs: Date.now() - started,
        timedOut,
      });
    });
  });
}
