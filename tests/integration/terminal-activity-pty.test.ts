import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { it } from "node:test";
import { resolveTerminalShell } from "../../src-electron/terminal/terminal-service.js";

/** 指定された PowerShell で端末の fixture を子プロセスとして起動し、タイムアウトと標準エラーを検査する。 */
async function checkShell(file: string, major: number) {
  const result = await promisify(execFile)(
    process.execPath,
    [
      "--import",
      "tsx",
      fileURLToPath(
        new URL("../fixtures/terminal-activity-pty.ts", import.meta.url),
      ),
      file,
      String(major),
    ],
    { timeout: 55_000, windowsHide: true },
  );
  assert.equal(result.stderr, "");
}

/** Windows 付属の PowerShell 5 の実 PTY で、コマンド操作と活動を見た終了判定を確認する。 */
it(
  "checks Windows PowerShell 5 PTY operations and activity-based close decisions",
  { skip: process.platform !== "win32", timeout: 60_000 },
  async () => {
    const shell = await resolveTerminalShell("win32", {
      SystemRoot: process.env.SystemRoot,
    });
    await checkShell(shell.file, 5);
  },
);

/** 優先選択される PowerShell 7 が利用可能なら、その実 PTY でも操作と終了判定を確認する。 */
it(
  "checks preferred PowerShell 7 PTY operations and activity-based close decisions",
  { skip: process.platform !== "win32", timeout: 60_000 },
  async (context) => {
    const shell = await resolveTerminalShell("win32");
    if (path.win32.basename(shell.file).toLowerCase() !== "pwsh.exe") {
      /** PowerShell 7 が選択できず、付属版へフォールバックした環境では、このケースだけ対象外にする。 */
      context.skip(
        "PowerShell 7 is not installed in the supported search locations.",
      );
      return;
    }
    await checkShell(shell.file, 7);
  },
);
