import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { AppLogService } from "../../src-electron/app/app-log-service.js";
import { StorageOperationLogService } from "../../src-electron/app/storage-operation-log-service.js";
import { ProviderRuntimeOperationCoordinator } from "../../src-electron/providers/provider-runtime-operation-coordinator.js";
import type { StorageOperationDiagnostic } from "../../src-electron/storage/storage-operation-diagnostics.js";
import type { AppLogInput } from "../../src-shared/window/app-log-types.js";

/** 相関情報をそろえた成功診断を作り、個々のケースで段階や所要時間を差し替えられるようにする。 */
function completed(
  overrides: Partial<StorageOperationDiagnostic> = {},
): StorageOperationDiagnostic {
  return {
    operation: "audit.updateProgress",
    correlationId: "correlation",
    generationId: "generation",
    requestId: "request",
    stage: "completed",
    outcome: "success",
    waitMs: 2,
    holdMs: 3,
    ...overrides,
  };
}

/** 一時パスへ実際に書き込み、必要に応じて小さい容量で世代交代を起こすロガーを作る。 */
function appLogger(
  logsPath: string,
  options: { maxBytes?: number; maxFiles?: number } = {},
): AppLogService {
  return new AppLogService({
    logsPath,
    ...options,
    runtimeInfo: {
      appVersion: "test",
      electronVersion: "test",
      chromeVersion: "test",
      nodeVersion: "test",
      platform: "test",
      arch: "test",
      isPackaged: false,
    },
  });
}

/** 保持中の全世代を JSONL として読み直し、書き込み後に残ったレコードを得る。 */
function readLogs(logsPath: string): AppLogInput[] {
  return readdirSync(logsPath).flatMap((name) =>
    readFileSync(path.join(logsPath, name), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as AppLogInput),
  );
}

/**
 * 仮想時計で集計境界をまたぎ、大量の診断を一行にまとめて空区間を出力しないことを確かめる。
 * 進捗が届くたびに診断を同期書き込みすると、Main の応答が滞る。
 */
test("通常診断は固定区間の集計に縮約する", (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const logs: AppLogInput[] = [];
  const service = new StorageOperationLogService((input) => logs.push(input));
  try {
    for (let index = 0; index < 10_000; index += 1) {
      service.record(
        completed({
          stage: "queued",
          outcome: "pending",
          waitMs: undefined,
          holdMs: undefined,
        }),
      );
      service.record(
        completed({ stage: "started", outcome: "pending", holdMs: undefined }),
      );
      service.record(completed({ holdMs: index === 9_999 ? 120 : 3 }));
    }
    t.mock.timers.tick(59_999);
    assert.equal(logs.length, 0);
    t.mock.timers.tick(1);
    assert.equal(logs.length, 1);
    assert.equal(logs[0].kind, "storage.operation.summary");
    assert.equal(logs[0].level, "warn");
    assert.deepEqual(logs[0].data, {
      eventCount: 30_000,
      operations: [
        {
          operation: "audit.updateProgress",
          queued: 10_000,
          started: 10_000,
          succeeded: 10_000,
          failed: 0,
          slow: 1,
          maxWaitMs: 2,
          maxHoldMs: 120,
        },
      ],
      overflow: {
        queued: 0,
        started: 0,
        succeeded: 0,
        failed: 0,
        slow: 0,
        maxWaitMs: 0,
        maxHoldMs: 0,
      },
      slowestWait: completed({
        stage: "started",
        outcome: "pending",
        holdMs: undefined,
      }),
      slowestHold: completed({ holdMs: 120 }),
    });
    t.mock.timers.tick(60_000);
    assert.equal(logs.length, 1);
    service.record(completed());
    t.mock.timers.tick(60_000);
    assert.equal(logs.length, 2);
    assert.equal(logs[1].level, "info");
  } finally {
    service.dispose();
  }
});

/** 操作名と相関 ID が長くても、上限超過分の件数と最遅の観測値が実ログに残ることを確かめる。 */
test("操作容量超過は有限overflowへ集計してsampleもboundedに保つ", () => {
  const logsPath = mkdtempSync(path.join(tmpdir(), "withmate-storage-log-"));
  const logger = appLogger(logsPath);
  const service = new StorageOperationLogService((input) =>
    logger.write(input),
  );
  try {
    for (let index = 0; index < 1_000; index += 1) {
      const event = completed({
        operation: `${index}-${"x".repeat(400)}`,
        correlationId: "c".repeat(400),
        generationId: "g".repeat(400),
        requestId: "r".repeat(400),
        waitMs: index,
        holdMs: index,
      });
      service.record(event);
      event.waitMs = 0;
      event.correlationId = "mutated";
    }
    service.dispose();
    const logs = readLogs(logsPath);
    assert.equal(logs.length, 1);
    const data = logs[0].data as {
      operations: Array<{ operation: string; succeeded: number }>;
      overflow: { succeeded: number; slow: number; maxWaitMs: number };
      slowestWait: StorageOperationDiagnostic;
      slowestHold: StorageOperationDiagnostic;
      truncated?: boolean;
    };
    assert.equal(data.truncated, undefined);
    assert.equal(data.operations.length, 16);
    assert.ok(
      data.operations.every(
        (entry) => entry.operation.length === 160 && entry.succeeded === 1,
      ),
    );
    assert.equal(data.overflow.succeeded, 984);
    assert.equal(data.overflow.slow, 900);
    assert.equal(data.overflow.maxWaitMs, 999);
    assert.equal(data.slowestWait.waitMs, 999);
    assert.equal(data.slowestHold.holdMs, 999);
    assert.equal(data.slowestWait.correlationId.length, 160);
    assert.equal(data.slowestWait.generationId?.length, 160);
    assert.equal(data.slowestWait.requestId?.length, 160);
  } finally {
    service.dispose();
    rmSync(logsPath, { recursive: true, force: true });
  }
});

/**
 * 集計が満杯でも失敗と致命的エラーを待たずに書き出し、失敗を最終集計にも数えることを確かめる。
 * 異常終了すると、次の集計時刻まで待った診断は記録に残らない。
 */
test("失敗とfatalは集計の容量とtimerに依存しない", () => {
  const logsPath = mkdtempSync(path.join(tmpdir(), "withmate-storage-log-"));
  const logger = appLogger(logsPath);
  const service = new StorageOperationLogService((input) =>
    logger.write(input),
  );
  try {
    for (let index = 0; index < 100; index += 1)
      service.record(completed({ operation: `operation-${index}` }));
    const failure = completed({
      operation: "audit.saveFailed",
      outcome: "failure",
    });
    service.record(failure);
    logger.write({
      level: "fatal",
      kind: "main.uncaught-exception",
      process: "main",
      message: "fatal",
      error: { message: "crash" },
    });
    const logs = readLogs(logsPath);
    assert.equal(logs.length, 2);
    assert.equal(logs[0].kind, "storage.operation");
    assert.equal(logs[0].level, "error");
    assert.equal(logs[0].correlationId, "correlation");
    assert.equal(logs[0].requestId, "request");
    assert.deepEqual(logs[0].data, failure);
    assert.equal(logs[1].level, "fatal");
    assert.equal(logs[1].error?.message, "crash");
    service.dispose();
    const summary = readLogs(logsPath).find(
      (entry) => entry.kind === "storage.operation.summary",
    );
    assert.equal(summary?.level, "warn");
    assert.equal(
      (summary?.data as { overflow: { failed: number } }).overflow.failed,
      1,
    );
  } finally {
    service.dispose();
    rmSync(logsPath, { recursive: true, force: true });
  }
});

/** 終了を繰り返しても残存集計は一度だけ出し、以降は失敗だけを即時記録することを確かめる。 */
test("disposeは最終集計を一度flushしてtimerを停止する", (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const logs: AppLogInput[] = [];
  const service = new StorageOperationLogService((input) => logs.push(input));
  const flush = t.mock.method(service, "flush");
  service.record(
    completed({
      stage: "queued",
      outcome: "pending",
      waitMs: undefined,
      holdMs: undefined,
    }),
  );
  service.dispose();
  service.dispose();
  assert.equal(flush.mock.callCount(), 1);
  t.mock.timers.tick(180_000);
  assert.equal(flush.mock.callCount(), 1);
  assert.equal(logs.length, 1);
  assert.equal(
    (logs[0].data as { operations: Array<{ queued: number }> }).operations[0]
      .queued,
    1,
  );
  service.record(completed({ outcome: "failure" }));
  assert.equal(logs.length, 2);
  assert.equal(logs[1].level, "error");
});

/** ログの書き込み例外を警告に隔離し、排他操作の成功値や元の例外を置き換えないことを確かめる。 */
test("diagnostic write失敗は操作結果を変えずに通知する", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const warnings = t.mock.method(console, "warn", () => undefined);
  let writes = 0;
  const service = new StorageOperationLogService(() => {
    writes += 1;
    throw new Error("disk failed");
  });
  const coordinator = new ProviderRuntimeOperationCoordinator((event) =>
    service.record(event),
  );
  try {
    assert.equal(await coordinator.runExclusive(() => 42), 42);
    const storageError = new Error("storage failed");
    await assert.rejects(
      coordinator.runExclusive(() => {
        throw storageError;
      }),
      (error) => error === storageError,
    );
    assert.equal(writes, 1);
    t.mock.timers.tick(60_000);
    assert.equal(writes, 2);
    assert.equal(warnings.mock.callCount(), 2);
    assert.match(
      String(warnings.mock.calls[0].arguments[0]),
      /log write failed/,
    );
    t.mock.timers.tick(180_000);
    assert.equal(writes, 2);
  } finally {
    service.dispose();
  }
});

/** 時計を固定したままローテーションを繰り返し、最新世代同士が同名で失われないことを確かめる。 */
test("rotationは同一時刻でも直近のsummaryと重要イベントを保持する", (t) => {
  t.mock.method(Date, "now", () => 123456);
  const logsPath = mkdtempSync(path.join(tmpdir(), "withmate-storage-log-"));
  const logger = appLogger(logsPath, { maxBytes: 1, maxFiles: 3 });
  const service = new StorageOperationLogService((input) =>
    logger.write(input),
  );
  try {
    logger.write({
      level: "info",
      kind: "old",
      process: "main",
      message: "old",
    });
    logger.write({
      level: "info",
      kind: "older",
      process: "main",
      message: "older",
    });
    service.record(completed());
    service.flush();
    service.record(completed({ outcome: "failure" }));
    service.dispose();
    logger.write({
      level: "fatal",
      kind: "main.uncaught-exception",
      process: "main",
      message: "fatal",
      error: { message: "boom" },
    });
    const logs = readLogs(logsPath);
    assert.equal(readdirSync(logsPath).length, 3);
    assert.deepEqual(
      logs.map((entry) => entry.kind).sort(),
      [
        "main.uncaught-exception",
        "storage.operation",
        "storage.operation.summary",
      ].sort(),
    );
    assert.equal(
      logs.find((entry) => entry.level === "fatal")?.error?.message,
      "boom",
    );
  } finally {
    service.dispose();
    rmSync(logsPath, { recursive: true, force: true });
  }
});
