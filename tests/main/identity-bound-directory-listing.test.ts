import assert from "node:assert/strict";
import { mkdir, mkdtemp, rename, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { listIdentityBoundDirectory } from "../../src-electron/files/identity-bound-directory-listing.js";

/** 名前で指定したパスが取得中に差し替わっても、最初に束縛したディレクトリのデバイス・inode と内容だけを返す。 */
test("listIdentityBoundDirectory は path が差し替えられても bound cwd の一覧だけを返す", async () => {
  const basePath = await mkdtemp(
    path.join(os.tmpdir(), "withmate-bound-directory-"),
  );
  const targetPath = path.join(basePath, "target");
  const movedPath = path.join(basePath, "moved");
  let resolveBound!: () => void;
  const identityBound = new Promise<void>((resolve) => {
    resolveBound = resolve;
  });
  let moved = false;
  try {
    await mkdir(targetPath);
    await writeFile(path.join(targetPath, "inside.txt"), "inside");
    const originalStats = await stat(targetPath, { bigint: true });
    const listing = listIdentityBoundDirectory(targetPath, {
      delayAfterReadyMs: 300,
      onIdentityBound: resolveBound,
    });
    await identityBound;

    try {
      await rename(targetPath, movedPath);
      moved = true;
      await mkdir(targetPath);
      await writeFile(
        path.join(targetPath, "inside.txt"),
        "outside replacement",
      );
    } catch (error) {
      assert.equal(process.platform, "win32");
      assert.equal((error as NodeJS.ErrnoException).code, "EBUSY");
    }

    const snapshot = await listing;
    assert.equal(snapshot.device, originalStats.dev);
    assert.equal(snapshot.inode, originalStats.ino);
    assert.deepEqual(
      snapshot.entries.map(({ name, kind, byteLength }) => ({
        name,
        kind,
        byteLength,
      })),
      [{ name: "inside.txt", kind: "file", byteLength: 6 }],
    );
    assert.equal(snapshot.maxConcurrentStats, 1);
  } finally {
    await rm(basePath, { recursive: true, force: true });
    if (moved) {
      await rm(movedPath, { recursive: true, force: true });
    }
  }
});

/** 多数の項目のメタデータを並行取得しても、同時に実行する取得数は32を超えず、全項目の更新時刻を返す。 */
test("listIdentityBoundDirectory は entry metadata の並列取得数を制限する", async () => {
  const basePath = await mkdtemp(
    path.join(os.tmpdir(), "withmate-bound-directory-stats-"),
  );
  try {
    await Promise.all(
      Array.from({ length: 96 }, (_, index) =>
        writeFile(path.join(basePath, `file-${index}.txt`), `${index}`),
      ),
    );
    const snapshot = await listIdentityBoundDirectory(basePath);
    assert.equal(snapshot.entries.length, 96);
    assert.ok(snapshot.maxConcurrentStats > 1);
    assert.ok(snapshot.maxConcurrentStats <= 32);
    assert.ok(snapshot.entries.every((entry) => entry.modifiedAt !== null));
  } finally {
    await rm(basePath, { recursive: true, force: true });
  }
});

/** 準備後に応答しない Worker をタイムアウトで終わらせ、開始・終了を各一回だけ通知して呼び出しを拒否する。 */
test("listIdentityBoundDirectory は応答しない worker を deadline 後に終了して settle する", async () => {
  const basePath = await mkdtemp(
    path.join(os.tmpdir(), "withmate-bound-directory-timeout-"),
  );
  let started = 0;
  let settled = 0;
  const startedAt = Date.now();
  try {
    await assert.rejects(
      () =>
        listIdentityBoundDirectory(basePath, {
          hangAfterReady: true,
          timeoutMs: 100,
          /** 期限切れになるケースでも、実 Worker が開始された回数を記録する。 */
          onWorkerStarted: () => {
            started += 1;
          },
          /** 応答がなくても後片付けが完了したことを、終了通知の回数で観測する。 */
          onWorkerSettled: () => {
            settled += 1;
          },
        }),
      /The directory listing did not finish within 100 ms\./,
    );
    assert.equal(started, 1);
    assert.equal(settled, 1);
    assert.ok(Date.now() - startedAt < 5_000);
  } finally {
    await rm(basePath, { recursive: true, force: true });
  }
});
