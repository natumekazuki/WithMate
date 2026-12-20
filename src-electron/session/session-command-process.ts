import { createWriteStream } from "node:fs";
import { mkdtemp, rm, rmdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { setTimeout as delay } from "node:timers/promises";
import type { SessionCommandResult } from "../../src-shared/session/session-command.js";
import {
  OwnedProviderProcessAcquisitionError,
  spawnOwnedCommandProcess,
} from "../providers/owned-process.js";
import type { SessionCommandOutcome } from "./session-command-storage.js";

/** 実シェルの起動確認と終了・停止観測をサービス側へ伝えるライフサイクルフック。 */
export type SessionCommandProcessLifecycle = {
  /** 実シェルの spawn を確認した直後に呼ぶ。 */
  onStarted?: () => void;
  /** 終了直前の短い実行も含め、実シェルが起動した事実を伝える。 */
  onActualStart?: () => void;
  /** 実シェルの終了または停止要求を観測した直後（ログ flush 完了前）に呼ぶ。 */
  onEnding?: () => void;
};

/** Windows の複数行は、cmd /c のインライン解釈に任せると先頭行だけになる。 */
export async function runSessionCommand(
  command: SessionCommandResult,
  signal: AbortSignal,
  registerPosixGroup: (pid: number) => Promise<void>,
  lifecycle?: SessionCommandProcessLifecycle,
  spawnOwned: typeof spawnOwnedCommandProcess = spawnOwnedCommandProcess,
): Promise<SessionCommandOutcome> {
  if (process.platform !== "win32" || !/[\r\n]/u.test(command.command))
    return runCommandProcess(
      command,
      signal,
      registerPosixGroup,
      undefined,
      lifecycle,
      spawnOwned,
    );
  if (signal.aborted)
    return { state: "interrupted", exitCode: null, error: null };
  let directory: string | undefined;
  let script: string | undefined;
  try {
    try {
      directory = await mkdtemp(join(tmpdir(), "withmate-command-"));
      script = join(directory, "command.cmd");
      const body = command.command.replace(/\r\n?|\n/gu, "\r\n");
      // BOM を付けず、最初の ASCII 行で後続のコマンドの文字コードを UTF-8 にする。
      await writeFile(
        script,
        `@echo off\r\n@chcp 65001 >nul\r\n${body}${body.endsWith("\r\n") ? "" : "\r\n"}`,
        { flag: "wx", mode: 0o600 },
      );
    } catch {
      return {
        state: "start_failed",
        exitCode: null,
        error: "The command script could not be prepared.",
      };
    }
    return await runCommandProcess(
      command,
      signal,
      registerPosixGroup,
      script,
      lifecycle,
      spawnOwned,
    );
  } finally {
    if (script) await rm(script, { force: true }).catch(() => undefined);
    if (directory) await rmdir(directory).catch(() => undefined);
  }
}

/** シェルとログ保存を別々に観測し、管理下の子孫を止めてから実行枠を返す。 */
async function runCommandProcess(
  command: SessionCommandResult,
  signal: AbortSignal,
  registerPosixGroup: (pid: number) => Promise<void>,
  script?: string,
  lifecycle?: SessionCommandProcessLifecycle,
  spawnOwned: typeof spawnOwnedCommandProcess = spawnOwnedCommandProcess,
): Promise<SessionCommandOutcome> {
  if (signal.aborted)
    return { state: "interrupted", exitCode: null, error: null };
  const windows = process.platform === "win32";
  // 通常の OS ユーザー環境で動かすが、WithMate や Provider、CI の制御・認証情報は子に引き渡さない。
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([name]) =>
        !/^(WITHMATE_|ELECTRON_|CODEX_|OPENAI_|AZURE_OPENAI_|ANTHROPIC_|CLAUDE_|COPILOT_|GH_|GITHUB_|OPENCODE_|GOOGLE_API_KEY$|GEMINI_|ANTIGRAVITY_|CI$|CI_|GIT_ASKPASS$|GIT_CONFIG_|NODE_OPTIONS$|NODE_CHANNEL_)/iu.test(
          name,
        ),
    ),
  );
  // パスを遅延展開や CALL の再解釈にかけず、子の cwd はそのまま保つ。
  if (script) env.WITHMATE_COMMAND_SCRIPT = script;
  let owned: ReturnType<typeof spawnOwnedCommandProcess>;
  try {
    owned = spawnOwned(
      {
        executable: windows
          ? join(process.env.SystemRoot ?? "C:\\Windows", "System32", "cmd.exe")
          : "/bin/sh",
        arguments: script
          ? ["/d", "/s", "/v:off", "/c", '""%WITHMATE_COMMAND_SCRIPT%""']
          : windows
            ? ["/d", "/s", "/c", `"${command.command}"`]
            : ["-c", command.command],
        windowsVerbatimArguments: windows,
        cwd: command.cwd,
        env,
      },
      registerPosixGroup,
    );
  } catch (error) {
    if (error instanceof OwnedProviderProcessAcquisitionError) {
      const { owner } = error;
      owner.child?.on("error", () => undefined);
      try {
        try {
          owner.terminate();
        } finally {
          owner.release();
        }
      } catch {
        return {
          state: "unknown",
          exitCode: null,
          error: "The command supervisor could not be released.",
        };
      }
    }
    return {
      state: "start_failed",
      exitCode: null,
      error: "The command process could not be acquired.",
    };
  }

  const { child } = owned;
  child.on("error", () => undefined);
  child.stdin.on("error", () => undefined);
  child.stdin.end();
  let endingNotified = false;
  /** 実シェルの終了 IPC や停止要求を観測した直後に一度だけ通知し、監督回収・ログ保存中の定期確認を抑止する。 */
  const notifyEnding = () => {
    if (endingNotified) return;
    endingNotified = true;
    lifecycle?.onEnding?.();
  };
  owned.onShellExit?.(notifyEnding);
  const closed = new Promise<void>((resolve) =>
    child.once("close", () => {
      notifyEnding();
      resolve();
    }),
  );
  const exited = new Promise<void>((resolve) =>
    child.once("exit", () => {
      notifyEnding();
      resolve();
    }),
  );
  const ready = owned.ready.then(
    () => {
      lifecycle?.onActualStart?.();
      if (!endingNotified && !signal.aborted && owned.actualExit?.() == null) {
        lifecycle?.onStarted?.();
      }
      return true;
    },
    () => {
      notifyEnding();
      return false;
    },
  );
  let wakeStop!: () => void;
  const stop = new Promise<void>((resolve) => {
    wakeStop = resolve;
  });
  let abortedBeforeExit = false;
  /** ログの保存中に届いた停止で、すでに観測した実シェルの終了を失わない。 */
  const onAbort = () => {
    abortedBeforeExit = owned.actualExit?.() == null;
    notifyEnding();
    wakeStop();
  };
  signal.addEventListener("abort", onAbort, { once: true });
  if (signal.aborted) onAbort();
  let saveFailed = false;
  /** ログが一方でも保存できなくなった場合は、片方のパイプを待ち続けず残存プロセスを止める。 */
  const save = (source: typeof child.stdout, outputPath: string) =>
    pipeline(
      source,
      createWriteStream(outputPath, { flags: "a", flush: true }),
    ).catch(() => {
      saveFailed = true;
      wakeStop();
    });
  const output = Promise.all([
    save(child.stdout, command.stdoutPath),
    save(child.stderr, command.stderrPath),
  ]);
  let stopped = false;
  try {
    await Promise.race([
      closed,
      exited,
      stop,
      ready.then((started) => (started ? closed : undefined)),
    ]);
    notifyEnding();
    if (owned.hasProcesses()) owned.terminate();
    const deadline = Date.now() + 5000;
    while (owned.hasProcesses() && Date.now() < deadline) await delay(25);
    if (!owned.hasProcesses()) {
      stopped = await Promise.race([
        closed.then(() => true as const),
        delay(Math.max(0, deadline - Date.now()), false as const, {
          ref: false,
        }),
      ]);
    }
  } catch {
    // 所有範囲の停止を確認できない場合は、次の実行を開始しない。
  } finally {
    signal.removeEventListener("abort", onAbort);
    if (!stopped) {
      child.stdout.destroy();
      child.stderr.destroy();
    }
    try {
      owned.release();
    } catch {
      stopped = false;
    }
  }
  // プロセスの停止期限に、停止が確認できた後のログの flush は含めない。
  await output;
  if (!stopped)
    return {
      state: "unknown",
      exitCode: null,
      error:
        "The command process tree or output closure could not be confirmed.",
    };
  const exitCode = owned.actualExit?.() ?? null;
  if (saveFailed)
    return {
      state: "save_failed",
      exitCode,
      error: "The command output could not be saved.",
    };
  if (abortedBeforeExit)
    return {
      state: "interrupted",
      exitCode: null,
      error: "WithMate stopped the command before it completed.",
    };
  if (!(await ready) && owned.failedToStart?.())
    return {
      state: "start_failed",
      exitCode: null,
      error: "The command shell could not start.",
    };
  if (exitCode === null)
    return {
      state: "interrupted",
      exitCode: null,
      error: "The command shell did not report an exit code.",
    };
  return { state: "completed", exitCode, error: null };
}
