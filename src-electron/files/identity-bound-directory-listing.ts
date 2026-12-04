import { spawn } from "node:child_process";

import type { SessionDirectoryEntry } from "../../src-shared/file-explorer/file-explorer-contract.js";
import { physicalFsModule } from "./physical-fs.js";

const WORKER_SOURCE = String.raw`
const { lstat, readdir, stat } = require(process.argv[1]);

const STAT_CONCURRENCY = 32;

function toKind(entry) {
  if (entry.isDirectory()) return "directory";
  if (entry.isFile()) return "file";
  if (entry.isSymbolicLink()) return "symbolic-link";
  return "other";
}

(async () => {
  const directoryStats = await stat(".", { bigint: true });
  process.stdout.write(JSON.stringify({
    type: "ready",
    device: directoryStats.dev.toString(),
    inode: directoryStats.ino.toString(),
  }) + "\n");
  const delayMs = Number(process.env.WITHMATE_IDENTITY_DIRECTORY_DELAY_MS || 0);
  if (delayMs > 0) {
    await new Promise((resolve) => setTimeout(resolve, delayMs));
  }
  if (process.env.WITHMATE_IDENTITY_DIRECTORY_HANG_AFTER_READY === "1") {
    await new Promise(() => {
      setInterval(() => undefined, 1_000);
    });
  }
  const dirents = await readdir(".", { withFileTypes: true });
  const entries = new Array(dirents.length);
  let nextIndex = 0;
  let activeStats = 0;
  let maxConcurrentStats = 0;
  await Promise.all(Array.from({ length: Math.min(STAT_CONCURRENCY, dirents.length) }, async () => {
    while (nextIndex < dirents.length) {
      const index = nextIndex++;
      const entry = dirents[index];
      activeStats += 1;
      maxConcurrentStats = Math.max(maxConcurrentStats, activeStats);
      try {
        const entryStats = await lstat(entry.name);
        const kind = entryStats.isDirectory()
          ? "directory"
          : entryStats.isFile()
            ? "file"
            : entryStats.isSymbolicLink()
              ? "symbolic-link"
              : "other";
        entries[index] = {
          name: entry.name,
          kind,
          byteLength: kind === "file" ? entryStats.size : null,
          modifiedAt: entryStats.mtime.toISOString(),
        };
      } catch {
        entries[index] = {
          name: entry.name,
          kind: toKind(entry),
          byteLength: null,
          modifiedAt: null,
        };
      } finally {
        activeStats -= 1;
      }
    }
  }));
  process.stdout.write(JSON.stringify({ type: "result", entries, maxConcurrentStats }) + "\n");
})().catch((error) => {
  process.stderr.write(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
`;

/** 一覧を取得したディレクトリのデバイス・inodeと、直下の項目およびメタデータ取得時の最大並列数。 */
export type IdentityBoundDirectorySnapshot = {
  device: bigint;
  inode: bigint;
  entries: Array<
    Pick<SessionDirectoryEntry, "name" | "kind" | "byteLength" | "modifiedAt">
  >;
  maxConcurrentStats: number;
};

/** 子プロセスの期限と、起動・同一性確定・終了をテストで観測するための指定。 */
type IdentityBoundDirectoryListingOptions = {
  delayAfterReadyMs?: number;
  hangAfterReady?: boolean;
  timeoutMs?: number;
  onIdentityBound?: () => void;
  onWorkerStarted?: () => void;
  onWorkerSettled?: () => void;
};

const DEFAULT_WORKER_TIMEOUT_MS = 30_000;

/** 子プロセスの起動時点の同一性通知と、読み取り後の一覧通知を区別する。 */
type WorkerMessage =
  | { type: "ready"; device: bigint; inode: bigint }
  | {
      type: "result";
      entries: IdentityBoundDirectorySnapshot["entries"];
      maxConcurrentStats: number;
    };

/** 子プロセスの出力1行を検証し、文字列で届くデバイス番号とinodeを精度を失わず復元する。 */
function parseWorkerMessage(line: string): WorkerMessage {
  const value: unknown = JSON.parse(line);
  if (!value || typeof value !== "object" || !("type" in value)) {
    throw new Error("The directory listing response is invalid.");
  }
  if (value.type === "ready" && "device" in value && "inode" in value) {
    if (
      typeof value.device !== "string" ||
      !/^\d+$/.test(value.device) ||
      typeof value.inode !== "string" ||
      !/^\d+$/.test(value.inode)
    ) {
      throw new Error("The directory listing identity is invalid.");
    }
    return {
      type: "ready",
      device: BigInt(value.device),
      inode: BigInt(value.inode),
    };
  }
  if (
    value.type === "result" &&
    "entries" in value &&
    Array.isArray(value.entries) &&
    "maxConcurrentStats" in value &&
    typeof value.maxConcurrentStats === "number"
  ) {
    const entries = value.entries.map(
      (entry): IdentityBoundDirectorySnapshot["entries"][number] => {
        if (
          !entry ||
          typeof entry !== "object" ||
          !("name" in entry) ||
          !("kind" in entry)
        ) {
          throw new Error("The directory listing entry is invalid.");
        }
        if (
          typeof entry.name !== "string" ||
          (entry.kind !== "file" &&
            entry.kind !== "directory" &&
            entry.kind !== "symbolic-link" &&
            entry.kind !== "other") ||
          !("byteLength" in entry) ||
          (entry.byteLength !== null && typeof entry.byteLength !== "number") ||
          !("modifiedAt" in entry) ||
          (entry.modifiedAt !== null && typeof entry.modifiedAt !== "string")
        ) {
          throw new Error("The directory listing entry is invalid.");
        }
        return {
          name: entry.name,
          kind: entry.kind,
          byteLength: entry.byteLength,
          modifiedAt: entry.modifiedAt,
        };
      },
    );
    return {
      type: "result",
      entries,
      maxConcurrentStats: value.maxConcurrentStats,
    };
  }
  throw new Error("The directory listing response is invalid.");
}

/**
 * 対象を子プロセスの作業ディレクトリにし、その作業ディレクトリ自体から同一性と一覧を取得する。
 * 起動後のパスの差し替えで別の一覧を取得せず、期限切れや応答不正では結果を返さず失敗する。
 */
export function listIdentityBoundDirectory(
  targetPath: string,
  options: IdentityBoundDirectoryListingOptions = {},
): Promise<IdentityBoundDirectorySnapshot> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      ["-e", WORKER_SOURCE, physicalFsModule],
      {
        cwd: targetPath,
        env: {
          ...process.env,
          ELECTRON_RUN_AS_NODE: "1",
          WITHMATE_IDENTITY_DIRECTORY_DELAY_MS: String(
            options.delayAfterReadyMs ?? 0,
          ),
          WITHMATE_IDENTITY_DIRECTORY_HANG_AFTER_READY: options.hangAfterReady
            ? "1"
            : "0",
        },
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      },
    );
    let stdout = "";
    let stderr = "";
    let identity: Pick<
      IdentityBoundDirectorySnapshot,
      "device" | "inode"
    > | null = null;
    let entries: IdentityBoundDirectorySnapshot["entries"] | null = null;
    let maxConcurrentStats: number | null = null;
    let settled = false;
    let terminalError: Error | null = null;
    const timeoutMs = options.timeoutMs ?? DEFAULT_WORKER_TIMEOUT_MS;
    const timeout = setTimeout(() => {
      terminate(
        new Error(
          `The directory listing did not finish within ${timeoutMs} ms.`,
        ),
      );
    }, timeoutMs);

    /** 期限監視を解除し、診断コールバックの成否とは独立して呼び出しを一度だけ決着させる。 */
    const settle = (
      error: Error | null,
      snapshot?: IdentityBoundDirectorySnapshot,
    ) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timeout);
      try {
        options.onWorkerSettled?.();
      } catch {
        // テスト用の診断が Worker の決着に影響してはならない。
      }
      if (error) {
        reject(error);
      } else {
        resolve(snapshot!);
      }
    };

    /** 最初の中断理由を保持して子プロセスを終了させ、終了処理に失敗を引き継ぐ。 */
    function terminate(error: unknown) {
      if (settled || terminalError) {
        return;
      }
      terminalError = error instanceof Error ? error : new Error(String(error));
      child.kill();
    }

    /** 標準出力の完結した行だけを処理し、途中の行を次の受信まで残す。 */
    const consumeLines = () => {
      while (true) {
        const newlineIndex = stdout.indexOf("\n");
        if (newlineIndex < 0) {
          return;
        }
        const line = stdout.slice(0, newlineIndex).trim();
        stdout = stdout.slice(newlineIndex + 1);
        if (!line) {
          continue;
        }
        const message = parseWorkerMessage(line);
        if (message.type === "ready") {
          identity = { device: message.device, inode: message.inode };
          options.onIdentityBound?.();
        } else {
          entries = message.entries;
          maxConcurrentStats = message.maxConcurrentStats;
        }
      }
    };

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
      try {
        consumeLines();
      } catch (error) {
        terminate(error);
      }
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.once("spawn", () => {
      try {
        options.onWorkerStarted?.();
      } catch {
        // テスト用の診断が Worker の決着に影響してはならない。
      }
    });
    child.once("error", (error) => {
      settle(error);
    });
    child.once("close", (code) => {
      if (settled) {
        return;
      }
      try {
        consumeLines();
      } catch (error) {
        settle(error instanceof Error ? error : new Error(String(error)));
        return;
      }
      if (terminalError) {
        settle(terminalError);
        return;
      }
      if (code !== 0) {
        settle(
          new Error(
            stderr.trim() ||
              `The directory listing exited with code ${code ?? "unknown"}.`,
          ),
        );
        return;
      }
      if (!identity || !entries || maxConcurrentStats === null) {
        settle(new Error("The directory listing response ended unexpectedly."));
        return;
      }
      settle(null, { ...identity, entries, maxConcurrentStats });
    });
  });
}
