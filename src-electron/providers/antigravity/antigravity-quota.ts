import { mkdtemp, rmdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { z } from "zod";
import type {
  ProviderQuotaTelemetry,
  ProviderRateLimitWindow,
} from "../../../src-shared/session/runtime-state.js";
import {
  OwnedProviderProcessAcquisitionError,
  spawnOwnedProviderProcess,
} from "../owned-process.js";
import { antigravityEnvironment } from "./antigravity-connection.js";

const quotaBucket = z.object({
  id: z.string().min(1).max(128),
  name: z.string().min(1).max(128),
  window: z.string().min(1).max(128),
  remaining_fraction: z.number().min(0).max(1),
  reset_time: z.iso.datetime({ offset: true }).optional(),
});
const quotaResult = z.object({
  status: z.literal("SUCCESS"),
  command: z.object({
    name: z.literal("usage"),
    data: z.object({
      groups: z
        .array(
          z.object({
            name: z.string().min(1).max(128),
            buckets: z.array(z.unknown()).max(100),
          }),
        )
        .max(100),
    }),
  }),
});

/** 人向け response や消費 token を使わず、/usage の構造化データだけから契約枠を読む。 */
export function parseAntigravityQuota(
  value: unknown,
  updatedAt: string,
): ProviderQuotaTelemetry {
  const result = quotaResult.safeParse(value);
  if (!result.success)
    throw new Error("Antigravity did not return native quota data.");
  const windows = new Map<string, ProviderRateLimitWindow>();
  for (const group of result.data.command.data.groups) {
    for (const entry of group.buckets) {
      const bucket = quotaBucket.safeParse(entry);
      if (!bucket.success) continue;
      const {
        id,
        name,
        window,
        remaining_fraction: remaining,
        reset_time: reset,
      } = bucket.data;
      if (windows.has(id))
        throw new Error("Antigravity returned duplicate quota buckets.");
      const minutes =
        window === "weekly"
          ? 7 * 24 * 60
          : window === "5h"
            ? 5 * 60
            : undefined;
      windows.set(id, {
        quotaKey: id,
        label: `${group.name} · ${minutes === 300 ? "5h" : minutes ? "7d" : name}`,
        usedPercentage: (1 - remaining) * 100,
        ...(minutes ? { windowDurationMinutes: minutes } : {}),
        // Native の未開始枠が返す UNIX epoch を実在する更新時刻として表示しない。
        ...(reset && Date.parse(reset) > 0 ? { resetDate: reset } : {}),
      });
    }
  }
  if (!windows.size)
    throw new Error("Antigravity returned no usable quota buckets.");
  return {
    provider: "antigravity",
    status: "ready",
    updatedAt,
    snapshots: [],
    rateLimits: [...windows.values()],
  };
}

/** 管理対象の子で、会話を開始しない固定の /usage コマンドだけを実行する。 */
export async function readAntigravityQuota(
  executable: string,
  signal?: AbortSignal,
): Promise<ProviderQuotaTelemetry> {
  const timeout = AbortSignal.timeout(15_000);
  const stop = signal ? AbortSignal.any([signal, timeout]) : timeout;
  stop.throwIfAborted();
  const cwd = await mkdtemp(path.join(tmpdir(), "withmate-agy-usage-"));
  try {
    stop.throwIfAborted();
    const process = spawnOwnedProviderProcess({
      executable,
      arguments: [
        "--sandbox",
        "--print",
        "/usage",
        "--output-format",
        "json",
        "--print-timeout",
        "10s",
      ],
      cwd,
      env: antigravityEnvironment(),
    });
    const { child } = process;
    const output: Buffer[] = [];
    let size = 0;
    const closed = new Promise<number | null>((resolve) =>
      child.once("close", resolve),
    );
    let rejectStop!: (error: Error) => void;
    const stopFailed = new Promise<never>((_, reject) => {
      rejectStop = reject;
    });
    // 読み取り開始より先にイベントから失敗が届いても未処理にしない。
    void stopFailed.catch(() => undefined);
    let terminationFailed = false;
    /** イベントの送出元へ例外を漏らさず、取得中の Promise に停止失敗を通知する。 */
    const terminate = () => {
      try {
        process.terminate();
      } catch {
        terminationFailed = true;
        rejectStop(new Error("Antigravity quota process did not stop."));
      }
    };
    child.on("error", () => undefined);
    child.stderr.resume();
    child.stdout.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > 1024 * 1024) terminate();
      else output.push(chunk);
    });
    stop.addEventListener("abort", terminate, { once: true });
    try {
      child.stdin.end();
      if (stop.aborted) terminate();
      const code = await Promise.race([
        process.ready.then(() => closed),
        stopFailed,
      ]);
      stop.throwIfAborted();
      if (code !== 0 || size > 1024 * 1024)
        throw new Error("Antigravity quota command failed.");
      const value = JSON.parse(
        Buffer.concat(output).toString("utf8"),
      ) as unknown;
      return parseAntigravityQuota(value, new Date().toISOString());
    } finally {
      stop.removeEventListener("abort", terminate);
      terminate();
      process.release();
      // 停止失敗時は close が来るとは限らない。ハンドルは解放済み。
      if (terminationFailed) await stopFailed;
      await closed;
    }
  } catch (error) {
    if (error instanceof OwnedProviderProcessAcquisitionError) {
      error.owner.child?.on("error", () => undefined);
      try {
        error.owner.terminate();
      } catch {
        // 部分的な起動失敗でも、所有権を解放して公開用のエラーへ変換する。
      } finally {
        error.owner.release();
      }
    }
    // 起動時の例外や不正 JSON に含まれる値を公開しない。
    throw new Error("Could not fetch Antigravity quotas.");
  } finally {
    // 空であることを確認する rmdir だけを使い、想定外に作られたファイルは削除しない。
    await rmdir(cwd).catch(() => undefined);
  }
}
