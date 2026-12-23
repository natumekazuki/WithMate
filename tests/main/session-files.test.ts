import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import {
  createSessionFilesDirectory,
  ensureSessionFilesDirectory,
  resolveSessionFilesDirectory,
} from "../../src-electron/files/session-files.js";

/** SessionFolder の新規作成と既存フォルダーの確保を分け、既存の資料を失わないことを確認する。 */
describe("session files directory", () => {
  /** 同じ Session ID の新規作成は衝突として拒否し、すでにあるファイルをそのまま残す。 */
  it("createSessionFilesDirectory は既存 SessionFolder を再利用しない", async () => {
    const userDataPath = await mkdtemp(
      path.join(os.tmpdir(), "withmate-session-files-"),
    );
    const sessionId = "launch-collision";
    const directoryPath = resolveSessionFilesDirectory(userDataPath, sessionId);
    const retainedFilePath = path.join(directoryPath, "result.txt");

    try {
      assert.equal(
        await createSessionFilesDirectory(userDataPath, sessionId),
        directoryPath,
      );
      await writeFile(retainedFilePath, "retained", "utf8");

      await assert.rejects(
        createSessionFilesDirectory(userDataPath, sessionId),
        /A SessionFolder with the same ID already exists\./,
      );
      assert.equal(await readFile(retainedFilePath, "utf8"), "retained");
    } finally {
      await rm(userDataPath, { recursive: true, force: true });
    }
  });

  /** 確保処理はフォルダーを初回に作成し、二回目は同じパスを返して保存済みファイルを維持する。 */
  it("ensureSessionFilesDirectory は未作成なら作成し、既存内容を保持する", async () => {
    const userDataPath = await mkdtemp(
      path.join(os.tmpdir(), "withmate-session-files-"),
    );
    const sessionId = "launch-existing";
    const directoryPath = resolveSessionFilesDirectory(userDataPath, sessionId);
    const retainedFilePath = path.join(directoryPath, "result.txt");

    try {
      assert.equal(
        ensureSessionFilesDirectory(userDataPath, sessionId),
        directoryPath,
      );
      assert.equal((await stat(directoryPath)).isDirectory(), true);
      await writeFile(retainedFilePath, "retained", "utf8");
      assert.equal(
        ensureSessionFilesDirectory(userDataPath, sessionId),
        directoryPath,
      );
      assert.equal(await readFile(retainedFilePath, "utf8"), "retained");
    } finally {
      await rm(userDataPath, { recursive: true, force: true });
    }
  });
});
