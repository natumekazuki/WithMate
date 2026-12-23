import assert from "node:assert/strict";
import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import {
  AppLogService,
  type AppLogServiceOptions,
} from "../../src-electron/app/app-log-service.js";

/** 固定のランタイム識別情報を使い、出力先やローテーション条件だけをケースごとに上書きできるログサービスを作る。 */
function createService(
  logsPath: string,
  options: Partial<AppLogServiceOptions> = {},
): AppLogService {
  return new AppLogService({
    logsPath,
    runtimeInfo: {
      appVersion: "1.0.0",
      electronVersion: "41.0.0",
      chromeVersion: "140.0.0",
      nodeVersion: "25.0.0",
      platform: "test",
      arch: "x64",
      isPackaged: false,
    },
    ...options,
  });
}

/** 書き込んだイベントを JSONL の一行から読み戻し、種類・プロセス・ランタイム情報と日時を確認する。 */
test("AppLogService は JSONL に runtime 情報付きで書き込む", () => {
  const logsPath = mkdtempSync(path.join(tmpdir(), "withmate-log-test-"));
  try {
    const service = createService(logsPath);
    service.write({
      level: "info",
      kind: "app.ready",
      process: "main",
      message: "ready",
      data: { ok: true },
    });

    const [line] = readFileSync(path.join(logsPath, "withmate.jsonl"), "utf8")
      .trim()
      .split("\n");
    const entry = JSON.parse(line);

    assert.equal(entry.kind, "app.ready");
    assert.equal(entry.level, "info");
    assert.equal(entry.process, "main");
    assert.equal(entry.appVersion, "1.0.0");
    assert.deepEqual(entry.data, { ok: true });
    assert.match(entry.timestamp, /^\d{4}-\d{2}-\d{2}T/);
  } finally {
    rmSync(logsPath, { recursive: true, force: true });
  }
});

/** 専用の障害ログはサイズ上限を超えていても、別インスタンスから元のファイルへ順に追記し、退避ファイルを作らない。 */
test("AppLogService は非ローテーションの専用ファイルへ容量超過後も継続追記する", () => {
  const logsPath = mkdtempSync(path.join(tmpdir(), "withmate-log-test-"));
  try {
    const fileName = "background-failures.jsonl";
    const logFilePath = path.join(logsPath, fileName);
    const existingLine = `${JSON.stringify({ message: "x".repeat(5 * 1024 * 1024) })}\n`;
    writeFileSync(logFilePath, existingLine, "utf8");
    const options = { fileName, rotation: false };
    const input = {
      level: "error",
      kind: "background.failed",
      process: "main",
      message: "failed",
    } as const;

    const first = createService(logsPath, options).write(input);
    const second = createService(logsPath, options).write({
      ...input,
      message: "failed again",
    });

    assert.equal(
      readFileSync(logFilePath, "utf8"),
      `${existingLine}${JSON.stringify(first)}\n${JSON.stringify(second)}\n`,
    );
    assert.deepEqual(readdirSync(logsPath), [fileName]);
  } finally {
    rmSync(logsPath, { recursive: true, force: true });
  }
});

/** 通常ログは5 MiBの境界で切り替え、現行を含む5ファイルに制限する一方、専用の障害ログは変更しない。 */
test("AppLogService は既定5MiBと5ファイルで通常ログだけをローテーションする", () => {
  const logsPath = mkdtempSync(path.join(tmpdir(), "withmate-log-test-"));
  try {
    const backgroundFilePath = path.join(logsPath, "background-failures.jsonl");
    const backgroundEntry = createService(logsPath, {
      fileName: "background-failures.jsonl",
      rotation: false,
    }).write({
      level: "error",
      kind: "background.failed",
      process: "main",
      message: "failed",
    });
    const logFilePath = path.join(logsPath, "withmate.jsonl");
    const existingLine = `${JSON.stringify({ message: "x".repeat(5 * 1024 * 1024 - 1000) })}\n`;
    writeFileSync(logFilePath, existingLine, "utf8");
    const service = createService(logsPath);
    const belowLimitEntry = service.write({
      level: "info",
      kind: "app.ready",
      process: "main",
      message: "ready",
    });
    assert.equal(
      readFileSync(logFilePath, "utf8"),
      `${existingLine}${JSON.stringify(belowLimitEntry)}\n`,
    );

    const rotatedEntry = service.write({
      level: "error",
      kind: "app.failed",
      process: "main",
      message: "x".repeat(1000),
    });
    assert.equal(
      readFileSync(logFilePath, "utf8"),
      `${JSON.stringify(rotatedEntry)}\n`,
    );
    const oversizedLine = `${JSON.stringify({ message: "x".repeat(5 * 1024 * 1024) })}\n`;
    for (let index = 0; index < 5; index += 1) {
      writeFileSync(logFilePath, oversizedLine, "utf8");
      createService(logsPath).write({
        level: "info",
        kind: "app.ready",
        process: "main",
        message: "ready",
      });
    }

    assert.equal(
      readdirSync(logsPath).filter(
        (name) =>
          name === "withmate.jsonl" || name.startsWith("withmate.jsonl."),
      ).length,
      5,
    );
    assert.equal(
      readFileSync(backgroundFilePath, "utf8"),
      `${JSON.stringify(backgroundEntry)}\n`,
    );
  } finally {
    rmSync(logsPath, { recursive: true, force: true });
  }
});

/** 循環する追加データは直列化不能として扱うが、例外のメッセージは同じログ行に残す。 */
test("AppLogService は循環 data を安全に記録する", () => {
  const logsPath = mkdtempSync(path.join(tmpdir(), "withmate-log-test-"));
  try {
    const service = createService(logsPath);
    const value: { self?: unknown } = {};
    value.self = value;

    service.write({
      level: "error",
      kind: "ipc.error",
      process: "main",
      message: "failed",
      data: value,
      error: service.errorToLogError(new Error("boom")),
    });

    const [line] = readFileSync(path.join(logsPath, "withmate.jsonl"), "utf8")
      .trim()
      .split("\n");
    const entry = JSON.parse(line);

    assert.equal(entry.data, "[unserializable]");
    assert.equal(entry.error.message, "boom");
  } finally {
    rmSync(logsPath, { recursive: true, force: true });
  }
});
