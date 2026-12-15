import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { LocalPrDesktopNotifications } from "../../src-electron/local-pr/local-pr-desktop-notifications.js";
import { LocalPrOverviewService } from "../../src-electron/local-pr/local-pr-overview-service.js";
import type { LocalPrSummary } from "../../src-electron/local-pr/local-pr-store.js";
import { APP_DATABASE_V6_FILENAME } from "../../src-electron/storage/database-schema-v6.js";
import { createV6StorageWorkerBundle } from "../../src-electron/storage/storage-worker-bundle.js";
import type {
  LocalPrVersion,
  LocalPrWindowTarget,
} from "../../src-shared/local-pr/local-pr-contract.js";

const timestamp = "2026-11-29T00:00:00.000Z";
const version: LocalPrVersion = {
  version: 1,
  headCommit: "a".repeat(40),
  targetCommit: "b".repeat(40),
  mergeBaseCommit: "c".repeat(40),
  submittedAt: timestamp,
  submittedBy: { kind: "user" },
};

/** 独立した repo の同名 PR と異なる状態を作る合成データ。 */
function summary(state: LocalPrSummary["state"]): LocalPrSummary {
  return {
    id: randomUUID(),
    title: "Review",
    description: "",
    sourceBranch: null,
    targetBranch: "refs/heads/main",
    state,
    latestVersion: 1,
    createdAt: timestamp,
    updatedAt: timestamp,
    createdBy: version.submittedBy,
    mergedCommit: state === "merged" ? version.headCommit : null,
  };
}

/** 途中で更新順が変わっても共通の全件ページを取り直し、同名 repo の内訳を漏らさない。 */
test("Home Local PR counts every common page and retries a changed page boundary", async () => {
  const folder = await mkdtemp(path.join(tmpdir(), "withmate-home-pr-"));
  const bundle = createV6StorageWorkerBundle({
    dbPath: path.join(folder, APP_DATABASE_V6_FILENAME),
    userDataPath: folder,
  });
  try {
    await bundle.initialize();
    const store = bundle.stores.localPr;
    const repoA = await store.createLocalPr(
      { repositoryPath: path.join(folder, "a", "repo", ".git") },
      summary("open"),
      version,
    );
    // 最初のページ以降にも状態別集計に必要なレコードを置く。
    for (let i = 0; i < 100; i++)
      await store.createLocalPr(repoA, summary("open"), version);
    const other = summary("merged");
    const repoB = await store.createLocalPr(
      { repositoryPath: path.join(folder, "b", "repo", ".git") },
      other,
      version,
    );
    const a = repoA.repositoryId;
    const b = repoB.repositoryId;
    let changed = false;
    const overview = new LocalPrOverviewService(() => ({
      generation: bundle,
      store: {
        /** ページの読み取り途中の変更を合成 DB に反映し、本番と同じ無効化を行う。 */
        listLocalPrs: async (repo, offset, count) => {
          const rows = await store.listLocalPrs(repo, offset, count);
          if (offset > 0 && !changed) {
            changed = true;
            assert.equal(
              await store.saveLocalPr(b, 1, {
                summary: {
                  ...other,
                  state: "closed",
                  updatedAt: "2026-11-29T01:00:00.000Z",
                },
                approval: null,
              }),
              true,
            );
            overview.invalidate();
          }
          return rows;
        },
      },
    }));
    const result = await overview.list();
    assert.deepEqual(
      result.map(({ repositoryId, label, counts }) => [
        repositoryId,
        label,
        counts,
      ]),
      [
        [a, "repo", { open: 101, merged: 0, closed: 0 }],
        [b, "repo", { open: 0, merged: 0, closed: 1 }],
      ],
    );
    assert.equal("items" in result[0]!, false);
    const aRows = await overview.listRows({
      repositoryId: a,
      state: "open",
      inspect: true,
    });
    assert.equal(new Set(aRows.map(({ id }) => id)).size, 101);
    assert.deepEqual(
      await overview.listRows({
        repositoryId: b,
        state: "open",
        inspect: true,
      }),
      [],
    );
    const bRows = await overview.listRows({
      repositoryId: b,
      state: "closed",
      inspect: false,
    });
    assert.deepEqual(
      bRows.map(({ id }) => id),
      [other.id],
    );
  } finally {
    // 作成した一時ストアのみ閉じて回収する。
    await bundle.client.close();
    await rm(folder, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 50,
    });
  }
});

/** 版で最初の依頼が確定したときだけ通知し、対象を共通画面で開く。 */
test("Local PR notifications display only the first approval request per submission", async () => {
  const opened: LocalPrWindowTarget[] = [];
  const shown: { title: string; click: () => void }[] = [];
  let generation = {};
  let enabled = true;
  /** 本番と同じ通知選択を、書き込みや OS 配信のない環境で確認する。 */
  const service = new LocalPrDesktopNotifications({
    /** OS 通知を実際には使わず、対応環境を模擬する。 */
    isSupported: () => true,
    /** 無効にした場合はネイティブ通知を生成しない。 */
    isEnabled: async () => enabled,
    /** クリック時点のストレージ世代を照合する。 */
    getGeneration: () => generation,
    /** 表示した通知だけがクリックできるテスト用ハンドルを作る。 */
    create: ({ title }) => {
      /** 登録されるクリック関数を待つための初期値。 */
      let click: () => void = () =>
        assert.fail("Click handler was not installed");
      return {
        /** OS へ送らず、表示したことだけを記録する。 */
        show: () => {
          shown.push({ title, click });
        },
        /** テスト側の表示履歴は閉じても消さない。 */
        close() {},
        /** テストのクリックを処理するリスナー。 */
        onClick(listener) {
          click = listener;
        },
        /** この試験では閉じた通知のイベントは発生させない。 */
        onClose() {},
        /** この試験では配信失敗を発生させない。 */
        onFailed() {},
      };
    },
    /** 実際の Window は生成せず、引数だけを捕捉する。 */
    open: async (target) => {
      opened.push(target);
    },
    /** 作用を模擬した環境では配送失敗がない。 */
    logWarning: (error) => assert.fail(String(error)),
  });
  const repo = path.join("fixture", "repo", ".git");
  const pr = summary("open");
  await service.notify(repo, { kind: "created", pr });
  await service.notify(repo, { kind: "updated" });
  await service.notify(repo, { kind: "invalidated" });
  await service.notify(repo, {
    kind: "submitted",
    pr: { ...pr, latestVersion: 2 },
  });
  await service.notify(repo, {
    kind: "approval-requested",
    pr,
    firstForVersion: true,
  });
  await service.notify(repo, {
    kind: "approval-requested",
    pr,
    firstForVersion: false,
  });
  await service.notify(repo, {
    kind: "approval-requested",
    pr: { ...pr, latestVersion: 2 },
    firstForVersion: true,
  });
  enabled = false;
  await service.notify(repo, {
    kind: "approval-requested",
    pr: summary("open"),
    firstForVersion: true,
  });
  assert.deepEqual(
    shown.map(({ title }) => title),
    [
      "Local Pull Request Approval Requested",
      "Local Pull Request Approval Requested",
    ],
  );
  shown[1]!.click();
  shown[1]!.click();
  generation = {};
  shown[0]!.click();
  assert.deepEqual(opened, [{ prId: pr.id }]);
  service.close();
});
