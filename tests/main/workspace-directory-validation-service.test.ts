import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import { WorkspaceDirectoryValidationService } from "../../src-electron/files/workspace-directory-validation-service.js";
import { resolveWorkspaceDirectoryValidationMessage } from "../../src-shared/window/workspace-directory-validation.js";

/** ファイルシステムを触らずに絶対パス判定、stat、access の結果と呼出順を制御できる検証用サービスを作る。 */
function createService({
  absolute = true,
  directory = true,
  statError,
  accessError,
}: {
  absolute?: boolean;
  directory?: boolean;
  statError?: unknown;
  accessError?: unknown;
} = {}) {
  const calls: string[] = [];
  return {
    calls,
    service: new WorkspaceDirectoryValidationService({
      /** 受け取ったパスを記録し、指定された絶対パス判定を返す。 */
      isAbsolute(targetPath) {
        calls.push(`absolute:${targetPath}`);
        return absolute;
      },
      /** パスの存在・種別を照会した事実を記録し、欠損時の例外も再現する。 */
      async stat(targetPath) {
        calls.push(`stat:${targetPath}`);
        if (statError) throw statError;
        return {
          /** stat に成功した対象がファイルかディレクトリかを切り替える。 */
          isDirectory: () => directory,
        };
      },
      /** アクセス確認に渡されたパスを記録し、指定時は拒否を再現する。 */
      async access(targetPath) {
        calls.push(`access:${targetPath}`);
        if (accessError) throw accessError;
      },
    }),
  };
}

/** Workspace の候補を検証する際のパスの扱いと、利用できない理由の区分を確認する。 */
describe("WorkspaceDirectoryValidationService", () => {
  /** 実 Electron で検証した ASAR を、掃除が実サイズの通常ファイルとして削除することを確かめる。 */
  it(
    "Windows Electron では Workspace 検証後の ASAR を掃除できる",
    { skip: process.platform !== "win32" },
    async (t) => {
      const electron = path.join(
        path.dirname(createRequire(import.meta.url).resolve("electron")),
        "dist",
        "electron.exe",
      );
      try {
        await stat(electron);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        /** 検査のためだけに Electron 本体をダウンロードしない。 */
        t.skip("Electron のバイナリが未取得（npx install-electron）");
        return;
      }
      const root = await mkdtemp(path.join(os.tmpdir(), "withmate-asar-"));
      try {
        const folder = path.join(root, "session-files", "saved");
        await mkdir(folder, { recursive: true });
        const archive = path.join(folder, "workspace-candidate.asar");
        await writeFile(
          archive,
          // Chromium Pickle で符号化した空のアーカイブのヘッダー。
          Buffer.from(
            "0400000014000000100000000c0000007b2266696c6573223a7b7d7d",
            "hex",
          ),
        );
        const files = new URL("../../src-electron/files/", import.meta.url)
          .href;
        const script = `
          import assert from "node:assert/strict";
          import { execFileSync } from "node:child_process";
          const [files, node, root, archive, sizeArg] = process.argv.slice(1);
          const size = Number(sizeArg);
          const { WorkspaceDirectoryValidationService } = await import(files + "workspace-directory-validation-service.ts");
          assert.deepEqual(await new WorkspaceDirectoryValidationService().validate(archive),
            { valid: false, reason: "not-directory" });
          const { SessionFolderCleanupService } = await import(files + "session-folder-cleanup-service.ts");
          const { physicalFs } = await import(files + "physical-fs.ts");
          const identity = {};
          const cleanup = new SessionFolderCleanupService({
            fs: physicalFs, userDataPath: root,
            readState: async () => ({ identity, sessions: [{
              id: "saved", incarnationId: "saved", updatedAt: new Date(2026, 4, 12).toISOString(),
              workspacePath: "", status: "saved", runState: "idle",
            }] }),
            assertCurrent: value => assert.equal(value, identity),
            isRunning: () => false,
          });
          const scan = await cleanup.scan({ fromDate: "", toDate: "", minimumFileSizeMiB: 0 });
          assert.deepEqual([scan.totalFileCount, scan.totalBytes, scan.matchedFileCount, scan.matchedBytes],
            [1, size, 1, size]);
          const result = await cleanup.run(scan.scanId);
          assert.deepEqual([result.deletedFileCount, result.deletedBytes, result.deletedDirectoryCount, result.issues],
            [1, size, 0, []]);
          execFileSync(node, ["-e",
            'require("node:assert/strict").throws(() => require("node:fs").statSync(process.argv[1]), { code: "ENOENT" })',
            archive], { windowsHide: true, stdio: "pipe", timeout: 10000 });
        `;
        execFileSync(
          electron,
          [
            "--import",
            "tsx",
            "--input-type=module",
            "-e",
            script,
            files,
            process.execPath,
            root,
            archive,
            String((await stat(archive)).size),
          ],
          {
            env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
            windowsHide: true,
            timeout: 30000,
          },
        );
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  /** 空白や末尾区切りを含む絶対パスを変更せず、種別とアクセスを順に確認して有効と判定することを確かめる。 */
  it("入力文字列を変更せず absolute directory の利用可能性を確認する", async () => {
    const { service, calls } = createService();
    const targetPath = "C:\\work space\\repo\\";

    assert.deepEqual(await service.validate(targetPath), { valid: true });
    assert.deepEqual(calls, [
      `absolute:${targetPath}`,
      `stat:${targetPath}`,
      `access:${targetPath}`,
    ]);
  });

  /** 相対パス、存在しないパス、ファイル、アクセス不能なディレクトリを、それぞれ異なる理由で拒否することを確認する。 */
  it("relative path、missing、file、unavailable を区別する", async () => {
    assert.deepEqual(
      await createService({ absolute: false }).service.validate("repo"),
      {
        valid: false,
        reason: "not-absolute",
      },
    );
    assert.deepEqual(
      await createService({
        statError: Object.assign(new Error("missing"), { code: "ENOENT" }),
      }).service.validate("C:\\missing"),
      { valid: false, reason: "missing" },
    );
    assert.deepEqual(
      await createService({ directory: false }).service.validate(
        "C:\\file.txt",
      ),
      {
        valid: false,
        reason: "not-directory",
      },
    );
    assert.deepEqual(
      await createService({
        accessError: new Error("denied"),
      }).service.validate("C:\\private"),
      {
        valid: false,
        reason: "unavailable",
      },
    );
  });

  /** null は空の入力として扱い、パスやファイルシステムの照会を行わないことを確認する。 */
  it("unknown input は filesystem へ渡さない", async () => {
    const { service, calls } = createService();
    assert.deepEqual(await service.validate(null), {
      valid: false,
      reason: "empty",
    });
    assert.deepEqual(calls, []);
  });
});

/** Workspace を選べない理由を案内文に変換する表示用の関数を確認する。 */
describe("workspace directory validation messages", () => {
  /** 空の入力には案内を出さず、他の拒否理由には区別できる短い英語の文言を返すことを確かめる。 */
  it("短い英語の recovery message を返し、empty では表示しない", () => {
    assert.equal(
      resolveWorkspaceDirectoryValidationMessage({
        valid: false,
        reason: "empty",
      }),
      "",
    );
    assert.equal(
      resolveWorkspaceDirectoryValidationMessage({
        valid: false,
        reason: "not-absolute",
      }),
      "Enter an absolute path.",
    );
    assert.equal(
      resolveWorkspaceDirectoryValidationMessage({
        valid: false,
        reason: "missing",
      }),
      "Path not found.",
    );
    assert.equal(
      resolveWorkspaceDirectoryValidationMessage({
        valid: false,
        reason: "not-directory",
      }),
      "Not a directory.",
    );
    assert.equal(
      resolveWorkspaceDirectoryValidationMessage({
        valid: false,
        reason: "unavailable",
      }),
      "Directory unavailable.",
    );
  });
});
