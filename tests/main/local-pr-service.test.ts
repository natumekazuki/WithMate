import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
  localPrGuiData,
  type LocalPrActor,
  type LocalPrInput,
  type LocalPrOperation,
  type LocalPrResult,
  type LocalPrVersion,
} from "../../src-shared/local-pr/local-pr-contract.js";
import type { SessionTarget } from "../../src-shared/session/session-target.js";
import {
  buildNewSession,
  getSessionIncarnationId,
} from "../../src-shared/session/session-state.js";
import { LocalPrApplication } from "../../src-electron/local-pr/local-pr-application.js";
import type {
  LocalPrCiCompletion,
  LocalPrCiRun,
} from "../../src-shared/local-pr/local-pr-ci-contract.js";
import type { LocalPrReviewNotice } from "../../src-shared/local-pr/local-pr-review-notice.js";
import type {
  SessionOperatingPolicyOperation,
  SessionOperatingPolicyRequest,
} from "../../src-shared/session/session-operating-policy.js";
import { SessionTurnQueueService } from "../../src-electron/session/session-turn-queue-service.js";
import { composeProviderInput } from "../../src-electron/providers/provider-prompt.js";
import { RuntimeTurnInactiveError } from "../../src-electron/platform/agent-runtime/runtime-turn-admission.js";
import { StorageWorkerUnknownOutcomeError } from "../../src-electron/storage/storage-worker-client.js";
import { captureSessionExecutionOptions } from "../../src-shared/session/session-execution-options.js";
import { captureSessionTurnQueueDisplay } from "../../src-shared/session/session-turn-queue.js";
import {
  openLocalPrDiscussionWindow,
  readLocalPrParticipant,
} from "../../src-electron/local-pr/local-pr-session-bridge.js";
import {
  LocalPrService,
  type LocalPrCoreOperation,
  type LocalPrChangeEvent,
  type LocalPrStore,
} from "../../src-electron/local-pr/local-pr-service.js";
import { LocalPrOverviewService } from "../../src-electron/local-pr/local-pr-overview-service.js";
import { resolveGitRepository } from "../../src-electron/repository/git-repository.js";
import { RepositoryOperationQueue } from "../../src-electron/repository/repository-operation-queue.js";
import { SessionOperatingPolicyService } from "../../src-electron/session/session-operating-policy-service.js";
import { APP_DATABASE_V6_FILENAME } from "../../src-electron/storage/database-schema-v6.js";
import { createV6StorageWorkerBundle } from "../../src-electron/storage/storage-worker-bundle.js";
import { excludeLocalPrReviewActor } from "../../src-electron/local-pr/local-pr-review.js";

const actor = {
  kind: "main",
  sessionId: "review-session",
  incarnationId: "generation",
} as const;
const gitNullDevice = process.platform === "win32" ? "NUL" : "/dev/null";

/** 許可の変更は GUI だけに開き、許可済みの実行を保存済み head と版から取り直せる。 */
test("host CI only accepts GUI repository permission and runs the submitted tree", async (t) => {
  const f = await fixture(t, {
    /** 本番と同じ保存キューから、PR 作成元の通常 Turn を起こす。 */
    notifyCiCompletion: async (target, completion) => {
      const receipt = await f.stores.queue.enqueueLocalPrCiCompletion(
        target,
        completion,
        {
          provider: session.provider,
          workspacePath: session.workspacePath,
          executionOptions: captureSessionExecutionOptions(session),
          targetSnapshot: captureSessionTurnQueueDisplay(session),
        },
      );
      queue.acceptCommittedReceipt(receipt);
    },
  });
  const { target: creator, session } = await startChatTurn(f);
  let creatorBusy = true;
  const dispatched: string[] = [];
  const queue = new SessionTurnQueueService({
    store: f.stores.queue,
    /** CI が完了した瞬間には、作成元の通常 Turn がまだ動作している。 */
    isRunInFlight: () => creatorBusy,
    /** 通常の開始だけが、宛先・入力・来歴を持って Provider の境界に進む。 */
    dispatch: async (receipt, onStarted) => {
      assert.equal(receipt.sessionId, creator.sessionId);
      assert.equal(receipt.incarnationId, creator.incarnationId);
      assert.equal(receipt.inputTurnId, null);
      assert.ok(receipt.dispatched);
      const { request, origin, attachments } = receipt.dispatched;
      assert.deepEqual(attachments, []);
      dispatched.push(
        composeProviderInput(request.userMessage, {
          origin: origin ?? null,
          originalChanged: false,
        }),
      );
      await onStarted({ turnId: "42", userMessageSeq: 1 });
      return { state: "completed" };
    },
    /** 自動の追加入力経路へ流れた場合は検出する。 */
    getCoordinationInputTurnId: async () => {
      assert.fail("CI results must not use Steer");
    },
  });
  const pr = value<"pr_create">(
    await f.service.execute(f.repository, creator, "agent", "pr_create", {
      title: "Review fixture",
      targetBranch: "refs/heads/main",
      headCommit: f.head,
      notifyOnCiCompletion: true,
    }),
  );
  const config = path.join(f.source, ".withmate", "ci.yml");
  await mkdir(path.dirname(config));
  await writeFile(config, "commands:\n  - node check.cjs\n");
  const script = path.join(f.source, "check.cjs");
  await writeFile(script, "console.log('pinned check\\n猫😀tail');\n");
  git(f.source, "add", ".");
  git(f.source, "commit", "-qm", "checks");
  const headCommit = git(f.source, "rev-parse", "HEAD");
  value<"pr_submit">(
    await f.execute("pr_submit", {
      prId: pr.id,
      expectedVersion: 1,
      headCommit,
    }),
  );
  await writeFile(script, "console.log('working copy');\n");
  await writeFile(config, "uncommitted invalid yaml\n");
  git(f.root, "sparse-checkout", "set", "--no-cone", "/base.txt");
  const target = { prId: pr.id, version: 2 };
  assert.equal(
    value<"pr_get">(await f.execute("pr_get", { prId: pr.id })).approvalRequest,
    "preparing",
  );
  const permission = await reviewedPermission(f, target, true);
  rejected(await f.execute("pr_ci_run", target), "CI_NOT_ALLOWED");
  rejected(await f.execute("pr_ci_set_permission", permission), "GUI_REQUIRED");
  value<"pr_ci_set_permission">(
    await f.execute("pr_ci_set_permission", permission, "gui"),
  );
  const accepted = value<"pr_ci_run">(
    await f.service.execute(null, { kind: "user" }, "gui", "pr_ci_run", target),
  );
  assert.equal(accepted.state, "running");
  assert.equal(accepted.headCommit, headCommit);
  const otherPage = value<"pr_ci_status">(
    await f.execute(
      "pr_ci_status",
      { ...target, offset: 20, runId: accepted.id },
      "gui",
    ),
  );
  assert.deepEqual(otherPage.runs, []);
  assert.equal(otherPage.activeRun?.id, accepted.id);
  assert.equal(otherPage.selectedRun?.id, accepted.id);
  assert.equal(otherPage.latestRun?.id, accepted.id);
  f.setMaintenance(true);
  queue.beginShutdown();
  rejected(await f.execute("pr_ci_run", target), "STORAGE_UNAVAILABLE");
  const run = await waitForCi(f, target, true);
  assert.equal(
    run.state,
    "succeeded",
    run.error ?? "Expected the submitted check to complete",
  );
  assert.equal(run.exitCode, 0);
  await f.service.stopCiForQuit();
  assert.deepEqual(f.ciNotifications, [
    {
      target: creator,
      completion: { ...target, runId: run.id, state: "succeeded" },
      savedState: "succeeded",
    },
  ]);
  await queue.waitForPending();
  assert.equal(dispatched.length, 0);
  const queued = await f.stores.queue.getReceipt(creator, run.id);
  assert.equal(queued?.state, "queued");
  assert.equal(queued?.captured.origin?.kind, "local-pr-ci");
  creatorBusy = false;
  f.setMaintenance(false);
  queue.resume();
  await queue.waitForPending();
  const delivered = await f.stores.queue.getReceipt(creator, run.id);
  assert.equal(delivered?.state, "completed");
  assert.equal(delivered?.turnId, "42");
  assert.equal(dispatched.length, 1);
  assert.match(dispatched[0], /Sender: WithMate CI/u);
  assert.ok(
    dispatched[0].endsWith(
      `\n# Local PR CI Result\n\nWithMate CI: ${JSON.stringify({ ...target, runId: run.id, state: "succeeded" })}`,
    ),
    dispatched[0],
  );
  await queue.close();
  assert.equal(
    await readFile(script, "utf8"),
    "console.log('working copy');\n",
  );
  assert.equal(await readFile(config, "utf8"), "uncommitted invalid yaml\n");
  assert.equal(git(f.root, "sparse-checkout", "list"), "/base.txt");
  await f.restart();
  assert.deepEqual(
    value<"pr_ci_status">(await f.execute("pr_ci_status", target)).runs,
    [run],
  );
  assert.deepEqual(
    value<"pr_ci_status">(
      await f.execute("pr_ci_status", { ...target, version: 1 }),
    ).runs,
    [],
  );
  const log = { ...target, runId: run.id };
  const first = value<"pr_ci_log">(
    await f.execute("pr_ci_log", { ...log, offset: 0, limit: 6 }),
  );
  const second = value<"pr_ci_log">(
    await f.execute("pr_ci_log", { ...log, offset: first.nextOffset }),
  );
  assert.equal(first.hasMore, true);
  assert.equal(second.hasMore, false);
  assert.equal((first.text + second.text).trim(), "pinned check\n猫😀tail");
  const tail = value<"pr_ci_log">(
    await f.execute(
      "pr_ci_log",
      { ...log, offset: 0, beforeOffset: null, limit: 7 },
      "gui",
    ),
  );
  assert.equal(tail.text, "tail\n");
  assert.equal(tail.nextOffset, second.nextOffset);
  const earlier = value<"pr_ci_log">(
    await f.execute(
      "pr_ci_log",
      { ...log, offset: 0, beforeOffset: tail.startOffset! },
      "gui",
    ),
  );
  assert.equal(earlier.nextOffset, tail.startOffset);
  assert.equal(earlier.text + tail.text, first.text + second.text);
  rejected(
    await f.execute("pr_ci_log", { ...log, version: 1, offset: 0 }),
    "CI_RUN_NOT_FOUND",
  );
  assert.equal(
    value<"pr_get">(await f.execute("pr_get", { prId: pr.id })).approval,
    null,
  );
  await rename(f.root, f.root + "-away");
  const offline = value<"pr_get">(await f.execute("pr_get", { prId: pr.id }));
  assert.equal(offline.repositoryId, pr.repositoryId);
  assert.equal(offline.repositoryPath, pr.repositoryPath);
  assert.equal(offline.versions.length, 2);
  assert.equal(offline.currentTargetCommit, null);
  const status = value<"pr_ci_status">(await f.execute("pr_ci_status", target));
  assert.equal(status.definition.state, "unavailable");
  assert.deepEqual(status.runs, [run]);
  assert.equal(
    value<"pr_ci_log">(await f.execute("pr_ci_log", { ...log, offset: 0 }))
      .text,
    first.text + second.text,
  );
  rejected(
    await f.execute("pr_diff", { ...target, mode: "full" }),
    "PR_REPOSITORY_UNAVAILABLE",
  );
});

/** 実際の停止要求が通常の子を止め、解除後は新しい実行だけを拒否する。 */
test("host CI persists cancellation only after the job tree has stopped", async (t) => {
  const f = await fixture(t);
  const pr = await f.create();
  const config = path.join(f.source, ".withmate", "ci.yml");
  await mkdir(path.dirname(config));
  await writeFile(config, "commands:\n  - node wait.cjs\n");
  await writeFile(
    path.join(f.source, "wait.cjs"),
    [
      "const { spawn } = require('node:child_process');",
      "const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)']);",
      "console.log('child=' + child.pid);",
    ].join("\n"),
  );
  git(f.source, "add", ".");
  git(f.source, "commit", "-qm", "long check");
  const headCommit = git(f.source, "rev-parse", "HEAD");
  value<"pr_submit">(
    await f.execute("pr_submit", {
      prId: pr.id,
      expectedVersion: 1,
      headCommit,
    }),
  );
  const target = { prId: pr.id, version: 2 };
  await setCiPermission(f, target, true);
  const accepted = value<"pr_ci_run">(await f.execute("pr_ci_run", target));
  const log = { ...target, runId: accepted.id, offset: 0 };
  let child: number | undefined;
  for (let attempt = 0; attempt < 100 && !child; attempt++) {
    const { text } = value<"pr_ci_log">(await f.execute("pr_ci_log", log));
    child = Number(/child=(\d+)/u.exec(text)?.[1]);
    if (!child) await delay(50);
  }
  assert.ok(child, "The CI shell did not start a child process");
  const spare = path.join(path.dirname(f.root), "spare.git");
  git(f.root, "clone", "--bare", f.root, spare);
  await assert.rejects(
    f.policy("repository_move", {
      repositoryId: pr.repositoryId,
      workspacePath: spare,
    }),
    { code: "SESSION_REPOSITORY_CI_ACTIVE", effect: "none" },
  );
  await setCiPermission(f, target, false);
  rejected(await f.execute("pr_ci_run", target), "CI_NOT_ALLOWED");
  assert.equal(
    value<"pr_ci_cancel">(
      await f.execute("pr_ci_cancel", { ...target, runId: accepted.id }),
    ).state,
    "stopping",
  );
  assert.equal((await waitForCi(f, target)).state, "canceled");
  assert.throws(() => process.kill(child, 0), { code: "ESRCH" });
  const saved = value<"pr_ci_log">(await f.execute("pr_ci_log", log));
  assert.match(saved.text, /child=\d+/u);
  await f.service.stopCiForQuit();
  const relocated = path.join(path.dirname(f.root), "relocated");
  await rename(f.root, relocated);
  assert.equal(
    (
      await f.policy("repository_move", {
        repositoryId: pr.repositoryId,
        workspacePath: relocated,
      })
    ).repositoryId,
    pr.repositoryId,
  );
  assert.deepEqual(
    value<"pr_ci_log">(await f.execute("pr_ci_log", log)),
    saved,
  );
  assert.deepEqual(f.ciNotifications, []);
});

/** 明示移動だけが、登録の Windows パス表記を Git の実体に合わせ直す。 */
test(
  "explicit relocation updates the saved spelling of the same Windows path",
  { skip: process.platform !== "win32" },
  async (t) => {
    const f = await fixture(t);
    const repositoryPath = f.repository.repositoryPath;
    const original = await f.stores.repository.registerRepository(
      repositoryPath.toLowerCase(),
    );
    assert.notEqual(original.repositoryPath, repositoryPath);
    assert.deepEqual(
      await f.stores.repository.findRepository(repositoryPath),
      original,
    );
    assert.deepEqual(
      await f.policy("repository_register", { workspacePath: f.root }),
      { ok: true, ...original },
    );
    const pr = await f.create();
    const moved = { repositoryId: original.repositoryId, repositoryPath };
    assert.deepEqual(
      await f.policy("repository_move", {
        repositoryId: original.repositoryId,
        workspacePath: f.root.toUpperCase(),
      }),
      { ok: true, ...moved },
    );
    await f.restart();
    assert.deepEqual(
      await f.stores.repository.readRepository(original.repositoryId),
      moved,
    );
    assert.equal(
      value<"pr_get">(await f.execute("pr_get", { prId: pr.id }))
        .repositoryPath,
      repositoryPath,
    );
  },
);

/** 同じ ID の移動では履歴と許可が残り、異なる定義や clone には実行を許さない。 */
test("explicit repository relocation keeps PR and CI history bound to the ID and blob", async (t) => {
  const f = await fixture(t);
  const pr = await f.create();
  const parent = path.dirname(f.root);
  const relocated = path.join(parent, "relocated");
  const config = path.join(f.source, ".withmate", "ci.yml");
  await mkdir(path.dirname(config));
  await writeFile(config, "commands:\n  - echo approved A\n");
  git(f.source, "add", "--", ".withmate/ci.yml");
  git(f.source, "commit", "-qm", "Definition A");
  const headA = git(f.source, "rev-parse", "HEAD");
  const a = { prId: pr.id, version: 2 };
  const original = value<"pr_submit">(
    await f.execute("pr_submit", {
      prId: pr.id,
      expectedVersion: 1,
      headCommit: headA,
    }),
  );
  const expectedApproval = {
    ...a,
    headCommit: headA,
    targetCommit: f.base,
    expectedRepositoryPath: original.repositoryPath,
  };
  await setCiPermission(f, a, true);
  const firstRun = value<"pr_ci_run">(await f.execute("pr_ci_run", a));
  assert.equal((await waitForCi(f, a)).state, "succeeded");
  for (
    let attempt = 0;
    attempt < 100 && f.service.usesRepositoryForCi(pr.repositoryId);
    attempt++
  )
    await delay(50);
  const log = { ...a, runId: firstRun.id, offset: 0 };
  const originalLog = value<"pr_ci_log">(await f.execute("pr_ci_log", log));
  assert.match(originalLog.text, /approved A/u);
  const compare = { ...a, mode: "full" as const, path: ".withmate/ci.yml" };
  const originalDiff = value<"pr_diff">(await f.execute("pr_diff", compare));
  await writeFile(config, "commands:\n  - echo unapproved B\n");
  git(f.source, "commit", "-qam", "Definition B");
  const headB = git(f.source, "rev-parse", "HEAD");
  await rename(f.root, relocated);
  const beforeMove = value<"pr_get">(
    await f.execute("pr_get", { prId: pr.id }),
  );
  assert.equal(beforeMove.currentTargetCommit, null);
  assert.deepEqual(beforeMove.versions, original.versions);
  rejected(await f.execute("pr_diff", compare), "PR_REPOSITORY_UNAVAILABLE");
  assert.deepEqual(
    value<"pr_ci_log">(await f.execute("pr_ci_log", log)),
    originalLog,
  );

  const moved = await f.policy("repository_move", {
    repositoryId: pr.repositoryId,
    workspacePath: relocated,
  });
  assert.equal(moved.repositoryId, pr.repositoryId);
  assert.notEqual(moved.repositoryPath, original.repositoryPath);
  git(relocated, "worktree", "repair", f.source);
  await f.restart();
  const afterMove = value<"pr_get">(await f.execute("pr_get", { prId: pr.id }));
  assert.equal(afterMove.repositoryPath, moved.repositoryPath);
  assert.equal(afterMove.currentTargetCommit, f.base);
  assert.deepEqual(afterMove.versions, original.versions);
  assert.deepEqual(
    value<"pr_diff">(await f.execute("pr_diff", compare)),
    originalDiff,
  );
  rejected(
    await f.execute("approve", expectedApproval, "gui"),
    "PR_APPROVAL_STALE",
  );
  const aStatus = value<"pr_ci_status">(await f.execute("pr_ci_status", a));
  assert.equal(aStatus.allowed, true);
  assert.deepEqual(
    value<"pr_ci_log">(await f.execute("pr_ci_log", log)),
    originalLog,
  );
  const acceptedAtDestination = value<"pr_ci_run">(
    await f.execute("pr_ci_run", a),
  );
  assert.notEqual(acceptedAtDestination.id, firstRun.id);
  assert.equal((await waitForCi(f, a)).state, "succeeded");

  const resubmitted = value<"pr_submit">(
    await f.execute("pr_submit", {
      prId: pr.id,
      expectedVersion: 2,
      headCommit: headB,
    }),
  );
  const b = { prId: pr.id, version: 3 };
  assert.equal(resubmitted.repositoryPath, moved.repositoryPath);
  const bStatus = value<"pr_ci_status">(await f.execute("pr_ci_status", b));
  assert.equal(bStatus.definition.state, "valid");
  assert.equal(bStatus.allowed, false);
  rejected(await f.execute("pr_ci_run", b), "CI_NOT_ALLOWED");
  assert.deepEqual(
    value<"pr_ci_status">(await f.execute("pr_ci_status", b)).runs,
    [],
  );
  const clone = path.join(parent, "separate");
  git(relocated, "clone", "--no-hardlinks", relocated, clone);
  const independent = value<"pr_create">(
    await f.execute("pr_create", {
      repositoryPath: clone,
      targetBranch: "refs/heads/main",
      headCommit: headA,
      title: "Separate clone",
    }),
  );
  assert.notEqual(independent.repositoryId, pr.repositoryId);
  const cloneTarget = { prId: independent.id, version: 1 };
  assert.equal(
    value<"pr_ci_status">(await f.execute("pr_ci_status", cloneTarget)).allowed,
    false,
  );
  rejected(await f.execute("pr_ci_run", cloneTarget), "CI_NOT_ALLOWED");
  const newApproval = value<"approve">(
    await f.execute(
      "approve",
      {
        ...b,
        headCommit: headB,
        targetCommit: f.base,
        expectedRepositoryPath: afterMove.repositoryPath,
      },
      "gui",
    ),
  );
  assert.equal(newApproval.approval?.headCommit, headB);
  assert.equal(
    value<"pr_merge">(await f.execute("pr_merge", b)).state,
    "merged",
  );
});

/** 待機中の別の移動や Workspace の差し替えを、台帳の上書きにしない。 */
test("repository relocation rechecks the source and selected Workspace after queuing", async (t) => {
  let onQueued: (() => void) | undefined;
  const queue = new (class extends RepositoryOperationQueue {
    /** Git の選択を終えて待ち合わせに入った時点を観測する。 */
    override runForPaths<T>(
      from: string,
      to: string,
      operation: () => Promise<T>,
    ) {
      const pending = super.runForPaths(from, to, operation);
      onQueued?.();
      return pending;
    }
  })();
  const f = await fixture(t, { repositoryOperations: queue });
  const pr = await f.create();
  const parent = path.dirname(f.root);
  const a = path.join(parent, "pending-a.git");
  const b = path.join(parent, "pending-b.git");
  git(f.root, "clone", "--bare", f.root, a);
  git(f.root, "clone", "--bare", f.root, b);
  const alias = path.join(parent, "pending");
  const link = process.platform === "win32" ? "junction" : "dir";
  await symlink(a, alias, link);
  const lockedPath = pr.repositoryPath;
  const releaseLink = Promise.withResolvers<void>();
  const linkQueued = Promise.withResolvers<void>();
  const lockForLink = queue.runForPath(lockedPath, () => releaseLink.promise);
  onQueued = linkQueued.resolve;
  const pendingLink = f.policy("repository_move", {
    repositoryId: pr.repositoryId,
    workspacePath: alias,
  });
  try {
    await Promise.race([
      linkQueued.promise,
      pendingLink.then(() => assert.fail("Move did not wait")),
    ]);
    await rename(alias, alias + "-previous");
    await symlink(b, alias, link);
  } finally {
    releaseLink.resolve();
    await lockForLink;
  }
  await assert.rejects(pendingLink, {
    code: "SESSION_REPOSITORY_CHANGED",
    effect: "none",
  });
  assert.deepEqual(await f.stores.repository.readRepository(pr.repositoryId), {
    repositoryId: pr.repositoryId,
    repositoryPath: lockedPath,
  });
  const releaseMoves = Promise.withResolvers<void>();
  const bothQueued = Promise.withResolvers<void>();
  const lockForMoves = queue.runForPath(lockedPath, () => releaseMoves.promise);
  let count = 0;
  onQueued = () => {
    if (++count === 2) bothQueued.resolve();
  };
  const moves = Promise.allSettled(
    [a, b].map((workspacePath) =>
      f.policy("repository_move", {
        repositoryId: pr.repositoryId,
        workspacePath,
      }),
    ),
  );
  try {
    await bothQueued.promise;
  } finally {
    releaseMoves.resolve();
    await lockForMoves;
  }
  const [first, second] = await moves;
  const winner = first.status === "fulfilled" ? first : second;
  const loser = first.status === "rejected" ? first : second;
  assert.equal(winner.status, "fulfilled");
  assert.equal(loser.status, "rejected");
  assert.equal(loser.reason.code, "SESSION_REPOSITORY_CHANGED");
  assert.deepEqual(await f.stores.repository.readRepository(pr.repositoryId), {
    repositoryId: pr.repositoryId,
    repositoryPath: winner.value.repositoryPath,
  });
});

/** チェックアウトを止めても、停止した CI の初期化ロックだけを Git で取り外す。 */
test("host CI removes only the interrupted checkout's initializing worktree", async (t) => {
  const f = await fixture(t);
  const pr = await f.create();
  const parent = path.dirname(f.root);
  const other = path.join(parent, "unrelated");
  git(f.root, "worktree", "add", "--lock", "--detach", other, "HEAD");
  const marker = path.join(parent, "checkout-ready");
  await mkdir(path.join(f.source, ".withmate"));
  await writeFile(
    path.join(f.source, ".withmate", "ci.yml"),
    "commands:\n  - echo ready\n",
  );
  await writeFile(
    path.join(f.source, ".gitattributes"),
    "checkout.txt filter=ci-fixture\n",
  );
  await writeFile(path.join(f.source, "checkout.txt"), "check\n");
  git(f.source, "add", ".");
  git(f.source, "commit", "-qm", "gate during checkout");
  git(
    f.root,
    "config",
    "filter.ci-fixture.smudge",
    `node -e "require('fs').writeFileSync(process.argv[1], 'ready'); setInterval(() => {}, 1000)" "${marker.replaceAll("\\", "/")}"`,
  );
  const target = { prId: pr.id, version: 2 };
  value<"pr_submit">(
    await f.execute("pr_submit", {
      prId: pr.id,
      expectedVersion: 1,
      headCommit: git(f.source, "rev-parse", "HEAD"),
    }),
  );
  await setCiPermission(f, target, true);
  const run = value<"pr_ci_run">(await f.execute("pr_ci_run", target));
  let ready = false;
  for (let i = 0; i < 100 && !ready; i++) {
    ready = (await readFile(marker, "utf8").catch(() => "")) === "ready";
    if (!ready) await delay(50);
  }
  assert.ok(ready, "The checkout has not reached the smudge filter");
  const entries = git(f.root, "worktree", "list", "--porcelain");
  assert.match(entries, new RegExp(run.id, "u"));
  assert.match(entries, /locked initializing/u);
  value<"pr_ci_cancel">(
    await f.execute("pr_ci_cancel", { ...target, runId: run.id }),
  );
  const canceled = await waitForCi(f, target);
  assert.equal(
    canceled.state,
    "canceled",
    canceled.error ?? "Expected cancellation during checkout",
  );
  assert.equal(canceled.error, null);
  const remaining = git(f.root, "worktree", "list", "--porcelain");
  assert.doesNotMatch(remaining, new RegExp(run.id, "u"));
  assert.match(remaining, /unrelated[\s\S]+locked/u);
});

/** コマンド失敗・時間切れ・ログ保存失敗を、成功や後続コマンドの実行にすり替えない。 */
test("host CI records command failures, timeout, and unavailable log storage", async (t) => {
  const f = await fixture(t);
  const pr = await f.create();
  const config = path.join(f.source, ".withmate", "ci.yml");
  const script = path.join(f.source, "process.cjs");
  const logs = path.join(path.dirname(f.root), "ci", "logs");
  await mkdir(path.dirname(config));
  await writeFile(
    config,
    [
      "commands:",
      "  - node process.cjs",
      '  - node -e "console.log(123456789)"',
    ].join("\n"),
  );
  await writeFile(
    script,
    "console.error('failed check'); process.exitCode = 7;\n",
  );
  git(f.source, "add", ".");
  git(f.source, "commit", "-qm", "failing check");
  value<"pr_submit">(
    await f.execute("pr_submit", {
      prId: pr.id,
      expectedVersion: 1,
      headCommit: git(f.source, "rev-parse", "HEAD"),
    }),
  );
  const failedTarget = { prId: pr.id, version: 2 };
  await setCiPermission(f, failedTarget, true);
  value<"pr_ci_run">(await f.execute("pr_ci_run", failedTarget));
  const failed = await waitForCi(f, failedTarget);
  assert.equal(failed.state, "failed");
  assert.equal(failed.exitCode, 7);
  assert.equal(
    value<"pr_ci_log">(
      await f.execute("pr_ci_log", {
        ...failedTarget,
        runId: failed.id,
        offset: 0,
      }),
    ).text.trim(),
    "failed check",
  );

  await writeFile(
    config,
    "timeoutSeconds: 2\ncommands:\n  - node process.cjs\n",
  );
  await writeFile(
    script,
    "console.log('still running'); setInterval(() => {}, 1000);\n",
  );
  git(f.source, "commit", "-qam", "timed check");
  value<"pr_submit">(
    await f.execute("pr_submit", {
      prId: pr.id,
      expectedVersion: 2,
      headCommit: git(f.source, "rev-parse", "HEAD"),
    }),
  );
  const nextTarget = { prId: pr.id, version: 3 };
  await setCiPermission(f, nextTarget, true);
  const first = value<"pr_ci_run">(await f.execute("pr_ci_run", nextTarget));
  assert.equal((await waitForCi(f, nextTarget)).state, "timed_out");
  await rename(logs, logs + "-saved");
  await writeFile(logs, "occupied");
  const retry = value<"pr_ci_run">(await f.execute("pr_ci_run", nextTarget));
  assert.notEqual(retry.id, first.id);
  const withoutLog = await waitForCi(f, nextTarget);
  assert.equal(withoutLog.state, "failed");
  assert.ok(withoutLog.error);
});

/** 画面が確認した提出版・blob・比較元を、実際のGUI操作と同じ形式で返す。 */
async function reviewedPermission(
  f: Awaited<ReturnType<typeof fixture>>,
  target: LocalPrInput<"pr_ci_permission_review">,
  allowed: boolean,
): Promise<LocalPrInput<"pr_ci_set_permission">> {
  const { headCommit, permission } = value<"pr_ci_permission_review">(
    await f.execute("pr_ci_permission_review", target, "gui"),
  );
  assert.ok(permission);
  return {
    ...target,
    headCommit,
    blobId: permission.blobId,
    previousBlobId: permission.previous?.blobId ?? null,
    allowed,
  };
}

/** 版ごとに定義を確認してから、GUI専用の操作で許可を更新する。 */
async function setCiPermission(
  f: Awaited<ReturnType<typeof fixture>>,
  target: LocalPrInput<"pr_ci_permission_review">,
  allowed: boolean,
) {
  const input = await reviewedPermission(f, target, allowed);
  assert.deepEqual(
    value<"pr_ci_set_permission">(
      await f.execute("pr_ci_set_permission", input, "gui"),
    ),
    { allowed },
  );
}

/** 複数の許可を版・PRではなくリポジトリと検証済みblobに結び付ける。 */
test("CI permissions survive A → B → A and share only the same registered repository", async (t) => {
  const f = await fixture(t);
  const pr = await f.create();
  const first = { prId: pr.id, version: 1 };
  rejected(await f.execute("pr_ci_run", first), "CI_DEFINITION_UNCONFIGURED");
  const config = path.join(f.source, ".withmate", "ci.yml");
  await mkdir(path.dirname(config));
  const textA = "commands:\n  - echo only A\n";
  const textB = "commands:\n  - echo only B\n";
  /** 異なる提出コミットに、同じ内容も含めた定義を持たせる。 */
  const submit = async (source: string, expectedVersion: number) => {
    await writeFile(config, source);
    git(f.source, "add", "--", ".withmate/ci.yml");
    git(f.source, "commit", "-qm", "CI definition " + expectedVersion);
    const headCommit = git(f.source, "rev-parse", "HEAD");
    value<"pr_submit">(
      await f.execute("pr_submit", {
        prId: pr.id,
        expectedVersion,
        headCommit,
      }),
    );
    return { prId: pr.id, version: expectedVersion + 1 };
  };
  /** 許可を変えずCLI/MCPと共通の状態を読む。 */
  const status = async (target: { prId: string; version: number }) =>
    value<"pr_ci_status">(await f.execute("pr_ci_status", target));
  const a = await submit(textA, 1);
  const firstGrant = await reviewedPermission(f, a, true);
  assert.equal(firstGrant.previousBlobId, null);
  for (const wrong of [{ headCommit: f.head }, { blobId: "f".repeat(40) }])
    rejected(
      await f.execute(
        "pr_ci_set_permission",
        { ...firstGrant, ...wrong },
        "gui",
      ),
      "CI_PERMISSION_TARGET_CHANGED",
    );
  assert.equal((await status(a)).allowed, false);
  await setCiPermission(f, a, true);
  await f.restart();
  assert.equal((await status(a)).allowed, true);
  const b = await submit(textB, 2);
  assert.equal((await status(b)).allowed, false);
  rejected(await f.execute("pr_ci_run", b), "CI_NOT_ALLOWED");
  const bReview = value<"pr_ci_permission_review">(
    await f.execute("pr_ci_permission_review", b, "gui"),
  );
  assert.deepEqual(bReview.permission?.previous, {
    blobId: firstGrant.blobId,
    source: textA,
  });
  const nextGrant = await reviewedPermission(f, b, true);
  assert.notEqual(nextGrant.blobId, firstGrant.blobId);
  rejected(
    await f.execute(
      "pr_ci_set_permission",
      { ...nextGrant, previousBlobId: null },
      "gui",
    ),
    "CI_PERMISSION_REVIEW_CHANGED",
  );
  await setCiPermission(f, b, true);
  // 許可はどちらの版でも実行を開始しない。
  assert.deepEqual((await status(a)).runs, []);
  assert.deepEqual((await status(b)).runs, []);
  const again = await submit(textA, 3);
  const repeat = await reviewedPermission(f, again, false);
  assert.equal(repeat.blobId, firstGrant.blobId);
  assert.notEqual(repeat.headCommit, firstGrant.headCommit);
  assert.equal((await status(again)).allowed, true);
  const shared = value<"pr_create">(
    await f.service.execute(null, actor, "agent", "pr_create", {
      repositoryPath: f.root,
      title: "Another worktree",
      targetBranch: "refs/heads/main",
      headCommit: repeat.headCommit,
    }),
  );
  const other = { prId: shared.id, version: 1 };
  assert.equal(shared.repositoryId, pr.repositoryId);
  assert.equal((await status(other)).allowed, true);
  const clone = path.join(path.dirname(f.root), "clone");
  git(f.root, "clone", "-q", f.root, clone);
  const separate = value<"pr_create">(
    await f.service.execute(null, actor, "agent", "pr_create", {
      repositoryPath: clone,
      title: "Independent clone",
      targetBranch: "refs/heads/main",
      headCommit: repeat.headCommit,
    }),
  );
  assert.notEqual(separate.repositoryId, pr.repositoryId);
  assert.equal(
    (await status({ prId: separate.id, version: 1 })).allowed,
    false,
  );
  await setCiPermission(f, other, false);
  assert.equal((await status(a)).allowed, false);
  assert.equal((await status(again)).allowed, false);
  assert.equal((await status(b)).allowed, true);
  assert.equal(
    (await reviewedPermission(f, a, true)).previousBlobId,
    nextGrant.blobId,
  );
  await setCiPermission(f, b, false);
  const noBaseline = await reviewedPermission(f, a, true);
  assert.equal(noBaseline.previousBlobId, null);
  const invalid = await submit("commands: []\n", 4);
  assert.equal((await status(invalid)).definition.state, "invalid");
  rejected(await f.execute("pr_ci_run", invalid), "CI_DEFINITION_INVALID");
});

/** 受付の応答が不明・期限切れなら、履歴の有無にかかわらずホストプロセスを始めない。 */
test("CI does not launch when run acceptance is unknown or expires", async (t) => {
  let mode: "unknown" | "expire" = "unknown";
  let expired = false;
  const f = await fixture(t, {
    /** 書込の直後に応答を失う経路と、書込み中に要求元が失効する経路を再現する。 */
    afterSaveCiRun: async (run) => {
      if (run.state !== "running") return;
      if (mode === "unknown") throw new StorageWorkerUnknownOutcomeError();
      expired = true;
    },
  });
  const pr = await f.create();
  await mkdir(path.join(f.source, ".withmate"));
  await writeFile(
    path.join(f.source, ".withmate", "ci.yml"),
    "commands:\n  - echo must not run\n",
  );
  git(f.source, "add", ".");
  git(f.source, "commit", "-qm", "CI fixture");
  value<"pr_submit">(
    await f.execute("pr_submit", {
      prId: pr.id,
      expectedVersion: 1,
      headCommit: git(f.source, "rev-parse", "HEAD"),
    }),
  );
  const target = { prId: pr.id, version: 2 };
  await setCiPermission(f, target, true);
  rejected(
    await f.execute("pr_ci_run", target),
    "CI_ACCEPTANCE_UNKNOWN",
    "unknown",
  );
  mode = "expire";
  rejected(
    await f.service.execute(
      null,
      actor,
      "agent",
      "pr_ci_run",
      target,
      undefined,
      () => {
        if (expired) throw new RuntimeTurnInactiveError();
      },
    ),
    "RUNTIME_TURN_INACTIVE",
  );
  const status = value<"pr_ci_status">(await f.execute("pr_ci_status", target));
  assert.deepEqual(
    status.runs.map((run) => run.state),
    ["interrupted", "interrupted"],
  );
  assert.equal(
    (await waitForCi(f, target)).error,
    "The CI request expired before execution.",
  );
  for (const run of status.runs)
    assert.equal(
      value<"pr_ci_log">(
        await f.execute("pr_ci_log", { ...target, runId: run.id, offset: 0 }),
      ).text,
      "",
    );
});

/** 保存された終端を観測するまで、実プロセスの結果を推測しない。 */
async function waitForCi(
  f: Awaited<ReturnType<typeof fixture>>,
  target: LocalPrInput<"pr_ci_status">,
  readDuringMaintenance = false,
) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const runs = readDuringMaintenance
      ? await f.stores.localPr.readCiRuns(
          (await f.stores.localPr.readLocalPr(undefined, target.prId, false))!
            .repositoryId,
          target.prId,
          target.version,
          0,
          1,
        )
      : value<"pr_ci_status">(await f.execute("pr_ci_status", target)).runs;
    if (runs[0] && !["running", "stopping"].includes(runs[0].state))
      return runs[0];
    await delay(50);
  }
  assert.fail("CI did not reach a terminal state");
}

/** 指定された fixture の内部だけで Git を実行し、ローカルの署名なしコミットを使う。 */
function git(root: string, ...args: string[]): string {
  return execFileSync(
    "git",
    ["-c", `core.hooksPath=${gitNullDevice}`, ...args],
    {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: gitNullDevice,
      },
    },
  ).trimEnd();
}

/** 成功レスポンスに型を絞り込み、予期しないエラーは失敗メッセージに残す。 */
function value<T extends LocalPrCoreOperation>(result: LocalPrResult<T>) {
  if (!result.ok) assert.fail(JSON.stringify(result));
  return result.data;
}

/** 拒否応答に安定した理由と処理の効果の両方が含まれることを確認する。 */
function rejected(
  result: LocalPrResult<LocalPrCoreOperation>,
  code: string,
  effect = "none",
) {
  assert.equal(result.ok, false, JSON.stringify(result));
  if (!result.ok)
    assert.deepEqual(
      [result.code, result.effect],
      [code, effect],
      result.message,
    );
}

/** 使い捨てのデータで Git、リンクされたソース worktree、実際のストレージ Worker を用意する。 */
async function fixture(
  t: TestContext,
  options: {
    conflict?: boolean;
    detachedTarget?: boolean;
    repositoryOperations?: RepositoryOperationQueue;
    beforeCreate?: (title: string) => Promise<void>;
    afterSaveCiRun?: (run: LocalPrCiRun) => Promise<void>;
    onReadLocalPr?: () => void;
    notifyCiCompletion?: (
      target: SessionTarget,
      completion: LocalPrCiCompletion,
    ) => Promise<void>;
    notifyReview?: (
      target: SessionTarget,
      notice: LocalPrReviewNotice,
      actor?: LocalPrActor,
      contactOnly?: boolean,
    ) => Promise<void>;
  } = {},
) {
  const folder = await mkdtemp(path.join(tmpdir(), "withmate-pr-"));
  const root = path.join(folder, "repo");
  const source = path.join(folder, "source");
  await mkdir(root);
  let worker: ReturnType<typeof createV6StorageWorkerBundle> | undefined;
  let activeService: LocalPrService | undefined;
  /** 一時リポジトリを削除する前に、実 SQLite を所有する Worker を閉じる。 */
  t.after(async () => {
    await activeService?.stopCiForQuit();
    await worker?.client.close();
    await rm(folder, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 50,
    });
  });
  git(root, "init", "-q", "-b", "main");
  git(root, "config", "core.autocrlf", "false");
  git(root, "config", "user.name", "Local PR Fixture");
  git(root, "config", "user.email", "local-pr@example.invalid");
  git(root, "config", "commit.gpgsign", "false");
  await writeFile(path.join(root, "base.txt"), "base\n");
  await writeFile(path.join(root, "deleted.txt"), "remove me\n");
  await writeFile(
    path.join(root, "old name.txt"),
    Array.from({ length: 15 }, (_, i) => `line ${i + 1}\n`).join(""),
  );
  git(root, "add", ".");
  git(root, "commit", "-qm", "initial");
  const base = git(root, "rev-parse", "HEAD");
  git(root, "worktree", "add", "-qb", "topic", source);
  await rename(
    path.join(source, "old name.txt"),
    path.join(source, "new name.txt"),
  );
  const text = await readFile(path.join(source, "new name.txt"), "utf8");
  await writeFile(
    path.join(source, "new name.txt"),
    text.replace("line 4\n", "changed line 4\n"),
  );
  await rm(path.join(source, "deleted.txt"));
  await writeFile(path.join(source, "[literal].txt"), "literal name\n");
  await writeFile(path.join(source, "l.txt"), "other file\n");
  if (options.conflict)
    await writeFile(path.join(source, "base.txt"), "source\n");
  git(source, "add", ".");
  git(source, "commit", "-qm", "topic");
  const head = git(source, "rev-parse", "HEAD");
  if (options.conflict) {
    await writeFile(path.join(root, "base.txt"), "target\n");
    git(root, "commit", "-qam", "target");
  }
  if (options.detachedTarget) git(root, "switch", "-qc", "parking");
  const repository = await resolveGitRepository(source);
  const changed: Array<{ id: string | undefined; path: string | undefined }> =
    [];
  const changeEvents: LocalPrChangeEvent[] = [];
  const invalidated: Array<string | undefined> = [];
  const ciNotifications: Array<{
    target: SessionTarget;
    completion: LocalPrCiCompletion;
    savedState: string | undefined;
  }> = [];
  const dbPath = path.join(folder, APP_DATABASE_V6_FILENAME);
  let overrideSave:
    | ((save: LocalPrStore["saveLocalPr"]) => LocalPrStore["saveLocalPr"])
    | undefined;
  let afterList: (() => Promise<void>) | undefined;
  let reviewReadUnavailable = false;
  let observationWriteUnavailable = false;
  let maintenance = false;
  /** 一時 DB で同じ世代の Session が見つかった場合だけ名前を返す。 */
  const readCommentAuthorTitle = async (author: SessionTarget) => {
    const session = await worker?.stores.session.getSession(author.sessionId);
    return session && getSessionIncarnationId(session) === author.incarnationId
      ? session.taskTitle
      : null;
  };
  const repositoryOperations =
    options.repositoryOperations ?? new RepositoryOperationQueue();
  const service = new LocalPrService({
    repositoryOperations,
    /** PR と同じ一時 DB で保存済みの Crew 関係を照合する。 */
    readSessionScope: (target, selection) =>
      worker!.stores.session.readSessionManagementScope(target, selection),
    ciDirectory: path.join(folder, "ci"),
    mergeWorktreeDirectory: path.join(folder, "merge-worktrees"),
    /** 再起動後もその時点の Worker を現在の実行所有者として返す。 */
    getActiveOwner: () => worker ?? null,
    /** 再起動後も同じ一時 DB の登録 ID を参照する。 */
    getRepositoryStore: () => worker?.stores.repository ?? null,
    /** 実ストアを既定とし、障害を再現するケースでは差し替えを許す。 */
    getStore: () => {
      if (maintenance) return null;
      const store = worker?.stores.localPr;
      if (!store) return null;
      if (
        !overrideSave &&
        !options.beforeCreate &&
        !options.afterSaveCiRun &&
        !options.onReadLocalPr &&
        !afterList &&
        !reviewReadUnavailable &&
        !observationWriteUnavailable
      )
        return store;
      return {
        /** 一覧のスナップショットと Git 照合の間に次の提出を確定させる。 */
        listLocalPrs: async (...args) => {
          const rows = await store.listLocalPrs(...args);
          await afterList?.();
          return rows;
        },
        /** 同じ要求の途中で保存が確定してから読み取りだけ失敗させられるようにする。 */
        listLocalPrStack: async (...args) => {
          if (reviewReadUnavailable)
            throw new Error("Review fixture is offline");
          return store.listLocalPrStack(...args);
        },
        /** 一時 DB の他の書き込みに影響させず、観測の保存拒否を再現する。 */
        saveLocalPrObservation: async (...args) =>
          observationWriteUnavailable
            ? false
            : store.saveLocalPrObservation(...args),
        readLocalPrSubmitter: store.readLocalPrSubmitter,
        readLocalPrRepositoryId: store.readLocalPrRepositoryId,
        readLocalPrDiffVersions: store.readLocalPrDiffVersions,
        readRepositoryConditions: store.readRepositoryConditions,
        saveRepositoryConditions: store.saveRepositoryConditions,
        readVersionConditions: store.readVersionConditions,
        /** コメントを含む読み取りが実 Worker に渡った回数を観測できるようにする。 */
        readLocalPr: async (...args) => {
          options.onReadLocalPr?.();
          return store.readLocalPr(...args);
        },
        /** 初版のGit参照を固定した後、台帳とPRの保存直前だけ待機できる。 */
        createLocalPr: async (...args) => {
          await options.beforeCreate?.(args[1].title);
          return store.createLocalPr(...args);
        },
        readLocalPrChatLinks: store.readLocalPrChatLinks,
        readCiPermission: store.readCiPermission,
        readLatestCiPermission: store.readLatestCiPermission,
        setCiPermission: store.setCiPermission,
        readCiRuns: store.readCiRuns,
        /** Workerの書込直後に受付応答の途切れ・失効を起こせる。 */
        saveCiRun: async (...args) => {
          await store.saveCiRun(...args);
          await options.afterSaveCiRun?.(args[3]);
        },
        saveLocalPr: overrideSave?.(store.saveLocalPr) ?? store.saveLocalPr,
      };
    },
    readCommentAuthorTitle,
    notifyReview: options.notifyReview,
    /** 通知時点に実ストアの終端を読み返し、配送に渡る値を記録する。 */
    notifyCiCompletion: async (target, completion) => {
      const saved = await worker!.stores.localPr.readCiRuns(
        (await worker!.stores.localPr.readLocalPr(
          undefined,
          completion.prId,
          false,
        ))!.repositoryId,
        completion.prId,
        completion.version,
        0,
        1,
        completion.runId,
      );
      ciNotifications.push({ target, completion, savedState: saved[0]?.state });
      await options.notifyCiCompletion?.(target, completion);
    },
    /** 変更通知が届いたリポジトリの識別子を保存する。 */
    onChanged: (id, event, prId, repositoryPath) => {
      changed.push({ id, path: repositoryPath });
      changeEvents.push(event);
      if (event.kind === "invalidated") invalidated.push(prId);
    },
  });
  activeService = service;
  const operatingPolicy = new SessionOperatingPolicyService({
    repositoryOperations,
    /** 同じ Worker と台帳で、移動と Local PR/CI を調停する。 */
    getStore: () => worker!.stores.settings,
    /** 再起動後も、その時点の Worker の台帳を使う。 */
    getRepositoryStore: () => worker!.stores.repository,
    /** 片付けの完了前は、試験用CIでも現在地を変更しない。 */
    usesRepositoryForCi: (id) => service.usesRepositoryForCi(id),
    /** 隔離環境ではProviderの利用枠を取得しない。 */
    getQuota: () => null,
  });
  /** 同じ一時 DB を新しい Worker で開き、永続化を再起動越しに確認できるようにする。 */
  const restart = async () => {
    await worker?.client.close();
    worker = createV6StorageWorkerBundle({ dbPath, userDataPath: folder });
    await worker.initialize();
  };
  await restart();
  /** 同じリポジトリと呼び出し元で、操作ごとに型付けされた要求を送る。 */
  const execute = <T extends LocalPrCoreOperation>(
    operation: T,
    input: LocalPrInput<T>,
    origin: "agent" | "gui" = "agent",
    caller: LocalPrActor = actor,
  ) => service.execute(repository, caller, origin, operation, input);
  /** 固定した topic の先端をもとに、main 向けの新しいローカル PR を起票する。 */
  const create = async (
    title = "Review fixture",
    submitter: LocalPrActor = actor,
  ) =>
    value<"pr_create">(
      await execute(
        "pr_create",
        {
          title,
          description: "Original evidence",
          headCommit: head,
          targetBranch: "refs/heads/main",
          sourceBranch: "refs/heads/topic",
        },
        "agent",
        submitter,
      ),
    );
  return {
    ciNotifications,
    /** 同じ Worker を維持したまま、保守中の新規受付だけを止める。 */
    setMaintenance: (value: boolean) => {
      maintenance = value;
    },
    root,
    source,
    base,
    head,
    repository,
    service,
    changed,
    changeEvents,
    invalidated,
    execute,
    readCommentAuthorTitle,
    create,
    restart,
    /** 実行・差分と同じ待ち合わせから登録と運用方針を操作する。 */
    policy: <T extends SessionOperatingPolicyOperation>(
      operation: T,
      request: SessionOperatingPolicyRequest<T>,
      assertCurrent: () => void = () => {},
    ) => operatingPolicy.execute(operation, request, root, assertCurrent),
    /** 現在の Worker のストアを直接参照して、受付や再起動後の保存結果を検査する。 */
    get stores() {
      return worker!.stores;
    },
    /** 指定ケースだけ実ストアを包み、障害解除時に元の経路に戻す。 */
    overrideSave: (fn: typeof overrideSave) => {
      overrideSave = fn;
    },
    /** 一回の一覧取得の直後から、以降の照合までの順番を変える。 */
    afterList: (fn: typeof afterList) => {
      afterList = fn;
    },
    /** 更新の確定後に行う次の読み取りまで、同じサービスのまま障害を持続させる。 */
    setReviewReadUnavailable: (value: boolean) => {
      reviewReadUnavailable = value;
    },
    /** 再試行で観測を保存できるように、同じ一時 DB のまま障害を解除する。 */
    setObservationWriteUnavailable: (value: boolean) => {
      observationWriteUnavailable = value;
    },
  };
}

/** 同じGit実体では初回保存を追い越さず、待機中に変わったブランチ・Workspaceを使い直す。 */
test(
  "cold PR creation and Worktree rules wait per repository and recheck Git",
  { timeout: 20000 },
  async (t) => {
    let queued: (() => void) | undefined;
    const repositoryOperations = new (class extends RepositoryOperationQueue {
      /** 実キューの待機開始を観測し、sleepなしでGitと呼び出しの順序を揃える。 */
      override runForPath<T>(
        location: string,
        operation: () => Promise<T>,
      ): Promise<T> {
        const pending = super.runForPath(location, operation);
        queued?.();
        queued = undefined;
        return pending;
      }
    })();
    const captured = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const inFlight: Promise<unknown>[] = [];
    /** 完了を待たず、要求が同じ実体へ到達したところで次の操作を始める。 */
    const enqueue = async <T>(operation: () => Promise<T>) => {
      const admission = Promise.withResolvers<void>();
      queued = admission.resolve;
      const result = operation();
      inFlight.push(result);
      await admission.promise;
      return { result };
    };
    const f = await fixture(t, {
      repositoryOperations,
      /** 後続が追い越すかを観測するため、最初のPRだけ止める。 */
      beforeCreate: async (title) => {
        if (title !== "First review") return;
        captured.resolve();
        await release.promise;
      },
    });
    const policy = new SessionOperatingPolicyService({
      repositoryOperations,
      /** PRの保存と同じ一時DBへ配置方針を保存する。 */
      getStore: () => f.stores.settings,
      /** 初回保存後のIDを同じ台帳で照合する。 */
      getRepositoryStore: () => f.stores.repository,
      /** この検証はプロバイダーの観測値を使わない。 */
      getQuota: () => null,
    });
    const rule = {
      categoryPath: "apps",
      repositoryName: "sample",
      layout: "{repository}/{branch}",
    };
    const createInput = {
      title: "Second review",
      headCommit: f.head,
      targetBranch: "refs/heads/main",
    };
    const rootRepository = await resolveGitRepository(f.root);
    const clone = path.join(path.dirname(f.root), "clone");
    git(f.root, "clone", "--quiet", "--branch", "main", f.root, clone);
    git(clone, "fetch", "--quiet", f.source, "refs/heads/topic");
    const alias = path.join(path.dirname(f.root), "alias");
    const link = process.platform === "win32" ? "junction" : "dir";
    await symlink(f.source, alias, link);
    const first = f.create("First review");
    try {
      await captured.promise;
      const { result: rules } = await enqueue(() =>
        policy.execute("set_worktree_repository", { rule }, f.root, () => {}),
      );
      const { result: second } = await enqueue(() =>
        f.service.execute(
          rootRepository,
          actor,
          "agent",
          "pr_create",
          createInput,
        ),
      );
      const { result: stale } = await enqueue(() =>
        f.service.execute(null, actor, "agent", "pr_create", {
          ...createInput,
          title: "Stale workspace",
          repositoryPath: alias,
        }),
      );
      const { result: stalePolicy } = await enqueue(() =>
        assert.rejects(
          policy.execute(
            "set_worktree_repository",
            {
              rule: { ...rule, repositoryName: "wrong-repository" },
              workspacePath: alias,
            },
            f.root,
            () => {},
          ),
          { code: "SESSION_WORKTREE_REPOSITORY_UNAVAILABLE" },
        ),
      );

      const independent = value<"pr_create">(
        await f.service.execute(null, actor, "agent", "pr_create", {
          ...createInput,
          title: "Independent clone",
          repositoryPath: clone,
        }),
      );
      assert.equal(
        await f.stores.repository.findRepository(f.repository.repositoryPath),
        null,
      );
      assert.deepEqual(
        (await f.stores.localPr.listLocalPrs(undefined, 0, 10)).map(
          ({ id }) => id,
        ),
        [independent.id],
      );
      await rename(alias, alias + "-previous");
      await symlink(clone, alias, link);
      git(f.root, "commit", "--allow-empty", "-qm", "New target while queued");
      const movedTarget = git(f.root, "rev-parse", "HEAD");
      release.resolve();

      const saved = await first;
      const following = value<"pr_create">(await second);
      assert.equal(saved.versions[0].targetCommit, f.base);
      assert.equal(following.versions[0].targetCommit, movedTarget);
      assert.equal(following.repositoryId, saved.repositoryId);
      assert.notEqual(independent.repositoryId, saved.repositoryId);
      assert.deepEqual(await rules, {
        ok: true,
        repositoryId: saved.repositoryId,
        rootPath: null,
        rule,
      });
      rejected(await stale, "REPOSITORY_CHANGED");
      await stalePolicy;
      assert.equal(
        (await f.stores.localPr.listLocalPrs(saved.repositoryId, 0, 10)).length,
        2,
      );
      assert.equal(
        (await f.stores.localPr.listLocalPrs(independent.repositoryId, 0, 10))
          .length,
        1,
      );
    } finally {
      release.resolve();
      await Promise.allSettled([first, ...inFlight]);
    }
  },
);

/** 承認者に提示した正確な先端コミットを指定する要求を組み立てる。 */
function tuple(
  prId: string,
  { version, headCommit, targetCommit }: LocalPrVersion,
) {
  return { prId, version, headCommit, targetCommit };
}

/** マージには確認した版だけを指定し、コミットは保存済みの版から解決させる。 */
function mergeTarget({ prId, version }: LocalPrInput<"approve">) {
  return { prId, version };
}

/** 実ストアに、PR操作の実行元となるMain SessionとTurnを用意する。 */
async function startChatTurn(f: Awaited<ReturnType<typeof fixture>>) {
  const session = await f.stores.session.insertSession({
    ...buildNewSession({
      id: actor.sessionId,
      taskTitle: "Chat links",
      workspaceLabel: "Fixture",
      workspacePath: f.source,
      branch: "topic",
      characterId: "fixture",
      character: "Fixture",
      characterIconPath: "",
      characterThemeColors: { main: "#6f8cff", sub: "#6fb8c7" },
      approvalMode: "never",
    }),
    messages: [{ role: "user", text: "Create a pull request." }],
  });
  const target = { ...actor, incarnationId: getSessionIncarnationId(session) };
  const turn = await f.stores.turn.createSessionTurn({
    sessionId: session.id,
    phase: "running",
    provider: session.provider,
    model: session.model,
    reasoningEffort: session.reasoningEffort,
    approvalMode: session.approvalMode,
    createdAt: new Date().toISOString(),
    userMessageSeq: 0,
    threadId: "",
    errorMessage: "",
  });
  return { target, turn, session };
}

// @test-value v2
// kind = "contract"
// claim = "確定したAgent操作だけが実行元Turnに残り、PR保存と分離しない"
// oracle = { type = "contract", ref = "src-electron/local-pr/local-pr-store.ts#LocalPrStorage" }
// fault = "失敗やGUI操作も記録する、別Turnへ出す、リンク失敗時にPR状態だけ保存する"
// observable = "実SQLite WorkerのPR詳細と実行元・別実行元でのリンク読取"
// observation_boundary = "consumer"
// scope = "実GitとSQLite Workerを通るAgent操作と会話リンクの読取"
// lifecycle = "permanent"
// impact = "会話から保存済み結果に到達できないか、誤った会話へ誘導される"
// distinction = "PR詳細の既存テストだけでは、同時保存と実行元への帰属を検査できない"
// @end-test-value
/** 実PRの保存と同時に、確定した操作だけを実行元の会話へ残す。 */
test("Local PR saves only committed agent chat links for the exact source turn", async (t) => {
  const f = await fixture(t);
  const { target, turn } = await startChatTurn(f);
  const turnId = String(turn.id);
  const request = { target, messageSeqs: [0] };
  const pr = value<"pr_create">(
    await f.service.execute(
      f.repository,
      target,
      "agent",
      "pr_create",
      {
        title: "Links in Chat",
        headCommit: f.head,
        targetBranch: "refs/heads/main",
      },
      turnId,
    ),
  );
  const edited = value<"pr_update_description">(
    await f.service.execute(
      f.repository,
      target,
      "agent",
      "pr_update_description",
      { prId: pr.id, expectedVersion: 1, description: "Revised evidence" },
      turnId,
    ),
  );
  assert.equal(edited.description, "Revised evidence");
  assert.equal(edited.latestVersion, 1);
  const comment = { prId: pr.id, version: 1, body: "Looks good." };
  value(
    await f.service.execute(
      f.repository,
      { kind: "user" },
      "gui",
      "post_comment",
      { ...comment, requestId: randomUUID() },
    ),
  );
  const close = { prId: pr.id, version: 1 };
  const rejectedClose = await f.service.execute(
    f.repository,
    target,
    "agent",
    "pr_close",
    close,
    String(turn.id + 100),
  );
  assert.equal(rejectedClose.ok, false);
  assert.equal(
    value<"pr_get">(await f.execute("pr_get", { prId: pr.id })).state,
    "open",
  );
  value(
    await f.service.execute(
      f.repository,
      target,
      "agent",
      "pr_close",
      close,
      turnId,
    ),
  );
  await f.restart();
  assert.equal(
    value<"pr_get">(await f.execute("pr_get", { prId: pr.id })).state,
    "closed",
  );
  const links = await f.stores.localPr.readLocalPrChatLinks(request);
  assert.deepEqual(
    links.map(({ prId, title, action, turnId, userMessageSeq }) => ({
      prId,
      title,
      action,
      turnId,
      userMessageSeq,
    })),
    ["created", "description_updated", "closed"].map((action) => ({
      prId: pr.id,
      title: "Links in Chat",
      action,
      turnId,
      userMessageSeq: 0,
    })),
  );
  assert.deepEqual(
    await f.stores.localPr.readLocalPrChatLinks({
      ...request,
      target: { ...target, incarnationId: "replaced" },
    }),
    [],
  );
  assert.deepEqual(
    await f.stores.localPr.readLocalPrChatLinks({
      ...request,
      messageSeqs: [],
      liveTurnId: String(turn.id + 1),
    }),
    [],
  );
});

/** 投稿者を見分けられ、過去のコメントや Session の受付は書き換わらない。 */
test("Local PR displays authors and publishes drafts and replies without Session delivery", async (t) => {
  const f = await fixture(t);
  /** PR と同じ一時 DB に、名前の異なる投稿者を保存する。 */
  const createAuthor = (id: string, taskTitle: string) =>
    f.stores.session.insertSession(
      buildNewSession({
        id,
        taskTitle,
        workspaceLabel: "Review Fixture",
        workspacePath: f.source,
        branch: "topic",
        characterId: "fixture",
        character: "Fixture",
        characterIconPath: "",
        characterThemeColors: { main: "#6f8cff", sub: "#6fb8c7" },
        approvalMode: "on-request",
      }),
    );
  const session = await createAuthor("recorded-recipient", "Review Changes");
  const recipient = {
    kind: "main",
    sessionId: session.id,
    incarnationId: getSessionIncarnationId(session),
  } as const;
  const secondSession = await createAuthor("implementer", "Implement Refresh");
  const implementer = {
    kind: "main",
    sessionId: secondSession.id,
    incarnationId: getSessionIncarnationId(secondSession),
  } as const;
  const pr = value<"pr_create">(
    await f.service.execute(f.repository, implementer, "agent", "pr_create", {
      title: "Review fixture",
      headCommit: f.head,
      targetBranch: "refs/heads/main",
      sourceBranch: "refs/heads/topic",
    }),
  );
  const draft = value<"save_draft">(
    await f.execute(
      "save_draft",
      {
        prId: pr.id,
        version: 1,
        body: "Draft review",
      },
      "gui",
    ),
  );
  const historic = {
    ...draft,
    id: "713bb51d-7b7c-4000-8999-357d8976f4b5",
    body: "Previously delivered review",
    draft: false,
    author: implementer,
    recipient: { target: recipient, title: session.taskTitle },
  };
  const record = await f.stores.localPr.readLocalPr(
    pr.repositoryId,
    pr.id,
    true,
  );
  assert.ok(record);
  assert.equal(
    await f.stores.localPr.saveLocalPr(pr.repositoryId, record.revision, {
      summary: record.summary,
      approval: null,
      comments: [historic],
    }),
    true,
  );
  const request = {
    prId: pr.id,
    version: 1,
    body: draft.body,
    draftId: draft.id,
    requestId: draft.id,
  };
  const { draftId: _draftId, ...draftCollision } = request;
  rejected(
    await f.service.execute(
      null,
      recipient,
      "agent",
      "pr_comment",
      draftCollision,
    ),
    "COMMENT_REQUEST_CONFLICT",
  );
  const posted = value<"post_comment">(
    await f.execute("post_comment", request, "gui"),
  );
  assert.equal(posted.id, draft.id);
  assert.equal(posted.draft, false);
  assert.deepEqual(
    value<"post_comment">(await f.execute("post_comment", request, "gui")),
    posted,
  );
  const review = value<"pr_comment">(
    await f.service.execute(null, recipient, "agent", "pr_comment", {
      prId: pr.id,
      version: 1,
      body: "Please cover the failed refresh.",
    }),
  );
  const replyRequest = {
    prId: pr.id,
    version: 1,
    body: "Updated",
    replyTo: review.id,
    requestId: randomUUID(),
  };
  const reply = value<"pr_comment">(
    await f.service.execute(
      null,
      implementer,
      "agent",
      "pr_comment",
      replyRequest,
    ),
  );
  assert.equal(reply.replyTo, review.id);
  await f.stores.session.setSessionTitle(
    implementer.sessionId,
    implementer.incarnationId,
    "Refactor Refresh",
  );
  await f.restart();
  assert.deepEqual(
    value<"pr_comment">(
      await f.service.execute(
        null,
        implementer,
        "agent",
        "pr_comment",
        replyRequest,
      ),
    ),
    reply,
  );
  rejected(
    await f.service.execute(
      null,
      recipient,
      "agent",
      "pr_comment",
      replyRequest,
    ),
    "COMMENT_REQUEST_CONFLICT",
  );
  rejected(
    await f.service.execute(null, implementer, "agent", "pr_comment", {
      ...replyRequest,
      replyTo: posted.id,
    }),
    "COMMENT_REQUEST_CONFLICT",
  );
  const opened: string[] = [];
  /** 投稿時の識別子に対応する現在の Session を一時ストアから読む。 */
  const readParticipant = (target: SessionTarget) =>
    readLocalPrParticipant(
      target,
      (id) => f.stores.session.getSession(id),
      async () => null,
    );
  const app = new LocalPrApplication<typeof f.repository>({
    /** 公開用の詳細を、実ストアに接続した PR サービスから読む。 */
    core: (repository, actor, origin, operation, input) =>
      f.service.execute(repository, actor, origin, operation, input),
    readParticipant,
    /** デスクトップの代わりに、正確な遷移先を記録する。 */
    openDiscussionTarget: (target, assertCurrent) =>
      openLocalPrDiscussionWindow(
        target,
        readParticipant,
        async (id) => {
          opened.push(id);
        },
        assertCurrent,
      ),
  });
  const g = value<"pr_get">(
    await app.execute(
      null,
      { kind: "user" },
      "gui",
      "pr_get",
      { prId: pr.id },
      () => {},
    ),
  );
  const author = { title: "Refactor Refresh", name: "Fixture", iconPath: "" };
  const reviewer = { title: session.taskTitle, name: "Fixture", iconPath: "" };
  assert.deepEqual(g.creator, author);
  assert.deepEqual(
    g.comments.find(({ id }) => id === historic.id),
    { ...historic, participant: author },
  );
  const stored = await f.stores.localPr.readLocalPr(
    pr.repositoryId,
    pr.id,
    true,
  );
  assert.deepEqual(
    stored?.comments.find(({ id }) => id === historic.id),
    historic,
  );
  assert.deepEqual(
    g.comments.filter(({ id }) => id === posted.id),
    [posted],
  );
  assert.deepEqual(
    g.comments.find(({ id }) => id === reply.id),
    { ...reply, senderTitle: secondSession.taskTitle, participant: author },
  );
  assert.deepEqual(
    g.comments.find(({ id }) => id === review.id),
    {
      ...review,
      senderTitle: session.taskTitle,
      participant: reviewer,
    },
  );
  /** 投稿を保存した本人以外の、GUI 利用者によるタイトル押下を実行する。 */
  const openParticipant = (commentId?: string) =>
    app.execute(
      null,
      { kind: "user" },
      "gui",
      "open_participant_session",
      { prId: pr.id, ...(commentId ? { commentId } : {}) },
      () => {},
    );
  assert.equal((await openParticipant()).ok, true);
  assert.equal((await openParticipant(review.id)).ok, true);
  assert.equal((await openParticipant(posted.id)).ok, false);
  assert.deepEqual(await f.stores.queue.listActive(recipient), []);
  assert.deepEqual(await f.stores.queue.listActive(implementer), []);
  await f.stores.session.deleteSession(implementer.sessionId);
  await createAuthor(implementer.sessionId, secondSession.taskTitle);
  assert.equal((await openParticipant(reply.id)).ok, false);
  assert.deepEqual(opened, [implementer.sessionId, recipient.sessionId]);
});

/** 名前変更、文字どおりのメタ文字、片側の欠落、返信、GUI の下書きは、最初に固定した比較版にひも付き続ける。 */
test("Local PR persists fixed comparisons and private drafts across storage restart and Git GC", async (t) => {
  const readDetail = t.mock.fn();
  const f = await fixture(t, { onReadLocalPr: readDetail });
  const main = await resolveGitRepository(f.root);
  assert.equal(
    value<"pr_branches">(await f.execute("pr_branches", {})).repositoryId,
    null,
  );
  assert.equal(
    await f.stores.repository.findRepository(main.repositoryPath),
    null,
  );
  rejected(
    await f.execute("pr_create", {
      title: "Invalid target",
      targetBranch: "refs/heads/absent",
      headCommit: f.head,
    }),
    "BRANCH_NOT_FOUND",
  );
  assert.equal(
    await f.stores.repository.findRepository(main.repositoryPath),
    null,
  );
  assert.notEqual(f.repository.root, main.root);
  const pr = await f.create();
  const mainBranches = value<"pr_branches">(
    await f.service.execute(main, actor, "agent", "pr_branches", {}),
  );
  assert.equal(mainBranches.repositoryId, pr.repositoryId);
  assert.equal(mainBranches.repositoryPath, main.repositoryPath);
  assert.notEqual(pr.repositoryId, pr.repositoryPath);
  const request = { prId: pr.id, version: 1, mode: "full" } as const;
  const diff = value<"pr_diff">(await f.execute("pr_diff", request));
  assert.deepEqual([diff.beforeCommit, diff.afterCommit], [f.base, f.head]);
  assert.deepEqual(
    diff.files.find((file) => file.path === "new name.txt"),
    {
      path: "new name.txt",
      previousPath: "old name.txt",
      kind: "renamed",
    },
  );
  const renamed = value<"pr_diff">(
    await f.execute("pr_diff", { ...request, path: "new name.txt" }),
  );
  assert.deepEqual(renamed.files, [
    { path: "new name.txt", previousPath: "old name.txt", kind: "renamed" },
  ]);
  assert.match(renamed.patch!, /rename from old name\.txt/);
  assert.match(renamed.patch!, /rename to new name\.txt/);
  assert.match(renamed.patch!, /\+changed line 4/);
  const literal = value<"pr_diff">(
    await f.execute("pr_diff", { ...request, path: "[literal].txt" }),
  );
  assert.match(literal.patch!, /\+literal name/);
  assert.doesNotMatch(literal.patch!, /other file/);
  rejected(
    await f.execute("pr_diff", { ...request, path: ":(glob)*" }),
    "FILE_NOT_CHANGED",
  );
  rejected(
    await f.execute("pr_diff", { ...request, mode: "previous" }),
    "NO_PREVIOUS_VERSION",
  );
  const line = {
    mode: "full",
    path: "new name.txt",
    side: "before",
    startLine: 4,
    endLine: 5,
  } as const;
  const file = { ...line, startLine: null, endLine: null };
  const published = value<"pr_comment">(
    await f.execute("pr_comment", {
      prId: pr.id,
      version: 1,
      body: "rename range",
      anchor: line,
    }),
  );
  const publicBeforeDraft = value<"pr_get">(
    await f.execute("pr_get", { prId: pr.id }),
  );
  const draft = value<"save_draft">(
    await f.execute(
      "save_draft",
      { prId: pr.id, version: 1, body: "private", anchor: file },
      "gui",
    ),
  );
  assert.equal(draft.draft, true);
  assert.deepEqual(draft.anchor, file);
  rejected(
    await f.execute("pr_comment", {
      prId: pr.id,
      version: 1,
      body: "body",
      replyTo: draft.id,
    }),
    "REPLY_NOT_FOUND",
  );
  rejected(
    await f.execute("pr_comment", {
      prId: pr.id,
      version: 1,
      body: "invalid side",
      anchor: { ...file, path: "deleted.txt", side: "after" },
    }),
    "INVALID_ANCHOR",
  );
  rejected(
    await f.execute("pr_comment", {
      prId: pr.id,
      version: 1,
      body: "not shown",
      anchor: { ...line, startLine: 13, endLine: 14 },
    }),
    "INVALID_ANCHOR",
  );
  rejected(
    await f.execute("pr_comment", {
      prId: pr.id,
      version: 1,
      body: "moved reply",
      replyTo: published.id,
      anchor: file,
    }),
    "INVALID_ANCHOR",
  );

  // fixture 内でソース側の先端コミットを指す唯一のブランチを削除し、reflog と loose object を整理する。
  git(f.source, "switch", "--detach", f.base);
  git(f.root, "branch", "-D", "topic");
  git(f.root, "reflog", "expire", "--expire=now", "--all");
  git(f.root, "gc", "--prune=now");
  await f.restart();
  readDetail.mock.resetCalls();
  const fromMain = value<"pr_get">(
    await f.service.execute(main, actor, "gui", "pr_get", {
      prId: pr.id,
      reviewMode: "display",
    }),
  );
  assert.equal(readDetail.mock.callCount(), 1);
  assert.deepEqual(
    fromMain.comments.map(({ id }) => id).sort(),
    [published.id, draft.id].sort(),
  );
  readDetail.mock.resetCalls();
  const fromAgent = value<"pr_get">(await f.execute("pr_get", { prId: pr.id }));
  assert.equal(readDetail.mock.callCount(), 1);
  assert.deepEqual(fromAgent, {
    ...publicBeforeDraft,
    review: { state: "source-missing", approvalTarget: null, approved: false },
  });
  readDetail.mock.resetCalls();
  assert.deepEqual(
    value<"pr_diff">(await f.execute("pr_diff", request, "gui")),
    diff,
  );
  assert.deepEqual(
    value<"pr_diff">(
      await f.execute("pr_diff", { ...request, path: "new name.txt" }, "gui"),
    ),
    renamed,
  );
  rejected(
    await f.execute("pr_diff", { ...request, version: 2 }),
    "VERSION_NOT_FOUND",
  );
  assert.equal(readDetail.mock.callCount(), 0);
  const reply = value<"pr_comment">(
    await f.execute("pr_comment", {
      prId: pr.id,
      version: 1,
      body: "reply",
      replyTo: published.id,
    }),
  );
  assert.deepEqual(reply.anchor, line);
  rejected(
    await f.execute(
      "publish_drafts",
      { prId: pr.id, commentIds: [draft.id, published.id] },
      "gui",
    ),
    "DRAFT_NOT_FOUND",
  );
  assert.equal(
    value<"pr_get">(await f.execute("pr_get", { prId: pr.id })).comments.length,
    2,
  );
  assert.equal(
    value<"publish_drafts">(
      await f.execute(
        "publish_drafts",
        { prId: pr.id, commentIds: [draft.id] },
        "gui",
      ),
    ).comments[0].draft,
    false,
  );
  rejected(
    await f.execute(
      "discard_draft",
      { prId: pr.id, commentId: draft.id },
      "gui",
    ),
    "DRAFT_NOT_FOUND",
  );
  assert.ok(f.changed.length > 0);
  assert.ok(
    f.changed.every(
      ({ id, path }) =>
        id === pr.repositoryId &&
        (path === undefined || path === pr.repositoryPath),
    ),
  );
  assert.ok(f.changed.some(({ path }) => path === pr.repositoryPath));
});

/** マージ先が前進しても提出版と差分は不変で、承認した実際の組だけが有効になる。 */
test("Local PR follows a clean forward target without resubmitting or reusing approval", async (t) => {
  const f = await fixture(t);
  const pr = await f.create();
  const original = tuple(pr.id, pr.versions[0]);
  value(await f.execute("approve", original, "gui"));
  await writeFile(path.join(f.root, "target-only.txt"), "new target work\n");
  git(f.root, "add", ".");
  git(f.root, "commit", "-qm", "target advances");
  const advanced = {
    ...original,
    targetCommit: git(f.root, "rev-parse", "HEAD"),
  };
  const read = { prId: pr.id };
  for (const origin of ["agent", "gui"] as const) {
    const result = value<"pr_get">(await f.execute("pr_get", read, origin));
    assert.equal(result.approvalRequest, "preparing");
    assert.deepEqual(result.review, {
      state: "target-advanced",
      approvalTarget: advanced,
      approved: false,
      sourceCommit: f.head,
    });
    assert.deepEqual(result.versions, pr.versions);
  }
  const diff = value<"pr_diff">(
    await f.execute("pr_diff", { ...read, version: 1, mode: "full" }),
  );
  assert.equal(diff.beforeCommit, f.base);
  assert.equal(diff.afterCommit, f.head);
  rejected(await f.execute("approve", original, "gui"), "TARGET_CHANGED");
  rejected(
    await f.execute("pr_merge", mergeTarget(original)),
    "TARGET_CHANGED",
  );
  value(await f.execute("revoke", original, "gui"));
  const approved = value<"approve">(
    await f.execute("approve", advanced, "gui"),
  );
  assert.equal(approved.review?.approved, true);
  rejected(
    await f.execute("pr_merge", {
      ...mergeTarget(original),
      expectedTargetCommit: original.targetCommit,
    }),
    "TARGET_CHANGED",
  );
  const merged = value<"pr_merge">(
    await f.execute("pr_merge", {
      ...mergeTarget(advanced),
      expectedTargetCommit: advanced.targetCommit,
    }),
  );
  assert.equal(merged.latestVersion, 1);
  assert.deepEqual(merged.versions, pr.versions);
  assert.equal(
    git(f.root, "show", "-s", "--format=%P", "HEAD"),
    `${advanced.targetCommit} ${f.head}`,
  );
});

/** 依頼は DB の最新版にだけ保存し、実効承認や Git の照合とは独立して扱う。 */
test("Local PR requests approval once per head and target pair across restart, revoke and resubmission", async (t) => {
  const f = await fixture(t);
  const pr = await f.create();
  const next = { prId: pr.id, version: 1 };
  /** ネイティブ通知に渡される保存確定イベントだけを見る。 */
  const requests = () =>
    f.changeEvents.flatMap((event) =>
      event.kind === "approval-requested" && event.notifyUser
        ? [event.pr.latestVersion]
        : [],
    );
  /** 再起動後も公開の照会経路を通し、保存値と実効承認を確認する。 */
  const read = async () =>
    value<"pr_get">(await f.execute("pr_get", { prId: pr.id }));

  await f.restart();
  assert.equal((await read()).approvalRequest, "preparing");
  const pair = pr.review!.approvalTarget!;
  assert.equal(
    value<"approve">(await f.execute("approve", pair, "gui")).review?.approved,
    true,
  );
  assert.equal(
    value<"revoke">(await f.execute("revoke", pair, "gui")).approvalRequest,
    "preparing",
  );
  assert.deepEqual(requests(), []);

  const executions = await Promise.all([
    f.execute("pr_request_approval", next),
    f.execute("pr_request_approval", next, "gui"),
  ]);
  for (const result of executions)
    assert.deepEqual(value<"pr_request_approval">(result), next);
  assert.deepEqual(requests(), [1]);
  assert.equal(
    value<"pr_list">(await f.execute("pr_list", {})).entries[0]
      ?.approvalRequest,
    "awaiting-approval",
  );
  rejected(await f.execute("pr_merge", next), "APPROVAL_REQUIRED");
  await f.restart();
  assert.equal((await read()).approvalRequest, "awaiting-approval");
  value(await f.execute("pr_request_approval", next));
  value(await f.execute("approve", pair, "gui"));
  assert.equal(
    value<"revoke">(await f.execute("revoke", pair, "gui")).approvalRequest,
    "awaiting-approval",
  );
  value(await f.execute("approve", pair, "gui"));
  git(f.root, "commit", "--allow-empty", "-qm", "Advance target");
  const advanced = await read();
  assert.equal(advanced.review?.approved, false);
  assert.equal(advanced.approvalRequest, "awaiting-approval");
  const currentTarget = advanced.currentTargetCommit!;
  value(
    await f.execute(
      "review_prs",
      {
        entries: [{ prId: pr.id, repositoryId: pr.repositoryId }],
      },
      "gui",
    ),
  );
  assert.deepEqual(requests(), [1]);
  rejected(
    await f.execute("pr_request_approval", {
      ...next,
      expectedTargetCommit: pair.targetCommit,
    }),
    "TARGET_CHANGED",
  );
  assert.deepEqual(requests(), [1]);
  value(
    await f.execute("pr_request_approval", {
      ...next,
      expectedTargetCommit: currentTarget,
    }),
  );
  assert.deepEqual(requests(), [1, 1]);
  await f.restart();
  git(f.root, "update-ref", pr.targetBranch, pair.targetCommit, currentTarget);
  value(await f.execute("pr_request_approval", next));
  assert.deepEqual(requests(), [1, 1]);
  git(f.root, "update-ref", pr.targetBranch, currentTarget, pair.targetCommit);

  const submitted = value<"pr_submit">(
    await f.execute("pr_submit", {
      prId: pr.id,
      expectedVersion: 1,
      headCommit: f.head,
    }),
  );
  assert.equal(submitted.approval, null);
  assert.equal(submitted.approvalRequest, "preparing");
  rejected(await f.execute("pr_request_approval", next), "VERSION_CHANGED");
  assert.deepEqual(requests(), [1, 1]);

  // 依頼は Git の比較可否を変更せず、source ref が欠落していても保存できる。
  git(f.source, "switch", "--detach", f.head);
  git(f.root, "branch", "-D", "topic");
  const v2 = { ...next, version: 2 };
  value(await f.execute("pr_request_approval", v2));
  const missing = await read();
  assert.equal(missing.review?.state, "source-missing");
  assert.equal(missing.approvalRequest, "awaiting-approval");
  assert.deepEqual(requests(), [1, 1]);
  const closed = value<"pr_close">(await f.execute("pr_close", v2));
  assert.equal(closed.approvalRequest, null);
  rejected(await f.execute("pr_request_approval", v2), "PR_NOT_OPEN");
});

/** 実ストアで発行された世代を使い、通知のテストに Crew の起点または子を用意する。 */
async function saveReviewSession(
  f: Awaited<ReturnType<typeof fixture>>,
  id: string,
  parent?: Extract<SessionTarget, { kind: "main" }>,
) {
  const session = await f.stores.session.insertSession(
    buildNewSession({
      id,
      taskTitle: "Review",
      workspaceLabel: "Fixture",
      workspacePath: f.source,
      branch: "topic",
      characterId: "fixture",
      character: "Fixture",
      characterIconPath: "",
      characterThemeColors: { main: "#6f8cff", sub: "#6fb8c7" },
      approvalMode: "never",
      sessionRole: parent ? "executor" : "overall-coordinator",
      ...(parent && {
        rootSessionId: parent.sessionId,
        parentSessionId: parent.sessionId,
        createdBySessionId: parent.sessionId,
      }),
    }),
  );
  return {
    kind: "main",
    sessionId: session.id,
    incarnationId: getSessionIncarnationId(session),
  } as const;
}

/** 実ストアへの窓口変更が、将来の配送だけに作用することを確かめる。 */
test("Local PR sends future actionable review notices to the saved contact without replay or authority changes", async (t) => {
  const deliveries: {
    target: SessionTarget;
    notice: LocalPrReviewNotice;
    contactOnly?: boolean;
  }[] = [];
  const f = await fixture(t, {
    /** キュー投入の手前で、配送先と通知理由を記録する。 */
    notifyReview: async (target, notice, _actor, contactOnly) => {
      deliveries.push({ target, notice, contactOnly });
    },
  });
  const responsible = await saveReviewSession(f, "review-owner");
  const contact = await saveReviewSession(f, "alternate", responsible);
  const outsider = await saveReviewSession(f, "unrelated-crew");
  const pr = await f.create(undefined, responsible);
  const read = { prId: pr.id };
  const pair = tuple(pr.id, pr.versions[0]);
  assert.equal(pr.reviewContact, undefined);
  rejected(
    await f.execute(
      "pr_set_review_contact",
      { ...read, contact: outsider },
      "agent",
      outsider,
    ),
    "PR_FORBIDDEN",
  );
  rejected(
    await f.execute(
      "pr_set_review_contact",
      { ...read, contact: outsider },
      "agent",
      responsible,
    ),
    "SESSION_NOT_FOUND",
  );
  value(await f.execute("approve", pair, "gui"));
  assert.deepEqual(
    deliveries.map(({ target, contactOnly }) => [target, contactOnly]),
    [[responsible, false]],
  );

  value(
    await f.execute(
      "pr_set_review_contact",
      { ...read, contact },
      "agent",
      responsible,
    ),
  );
  await f.restart();
  for (const replacement of [outsider, null])
    rejected(
      await f.execute(
        "pr_set_review_contact",
        { ...read, contact: replacement },
        "agent",
        outsider,
      ),
      "PR_FORBIDDEN",
    );
  const updated = value<"pr_get">(await f.execute("pr_get", read));
  assert.deepEqual(updated.reviewContact, contact);
  assert.deepEqual(updated.createdBy, pr.createdBy);
  assert.deepEqual(updated.versions, pr.versions);
  assert.equal(updated.review?.approved, true);
  assert.equal(deliveries.length, 1);
  value(await f.execute("revoke", pair, "gui"));
  assert.deepEqual(deliveries.at(-1)?.target, contact);
  assert.equal(deliveries.at(-1)?.contactOnly, true);
  assert.deepEqual(deliveries.at(-1)?.notice.changes, ["approval-revoked"]);

  await writeFile(path.join(f.root, "deleted.txt"), "conflicting target\n");
  git(f.root, "commit", "-qam", "Advance target with conflict");
  const refresh = { entries: [{ ...read, repositoryId: pr.repositoryId }] };
  value(await f.execute("pr_get", read));
  assert.equal(deliveries.length, 2);
  value(await f.execute("review_prs", refresh, "gui"));
  const conflict = deliveries.at(-1)!;
  assert.equal(deliveries.length, 3);
  assert.deepEqual(conflict.target, contact);
  assert.equal(conflict.contactOnly, true);
  assert.equal(conflict.notice.prId, pr.id);
  assert.equal(conflict.notice.version, 1);
  assert.equal(conflict.notice.headCommit, f.head);
  assert.equal(conflict.notice.targetCommit, git(f.root, "rev-parse", "HEAD"));
  assert.deepEqual(conflict.notice.changes, [
    "target-changed",
    "merge-conflict",
  ]);
  value(
    await f.execute(
      "pr_set_review_contact",
      { ...read, contact: null },
      "agent",
      contact,
    ),
  );
  value(await f.execute("review_prs", refresh, "gui"));
  assert.equal(deliveries.length, 3);
  assert.equal(
    value<"pr_get">(await f.execute("pr_get", read)).reviewContact,
    undefined,
  );
});

/** 再 Open は提出や承認と独立し、前回の依頼履歴は再起動しても同じ版の通知判定に使う。 */
test("Local PR reopens the same closed version without restoring its approval or request", async (t) => {
  const notices: LocalPrReviewNotice[] = [];
  const f = await fixture(t, {
    /** 観測の保存と Session 宛のレビュー通知を区別する。 */
    notifyReview: async (_target, notice) => {
      notices.push(notice);
    },
  });
  const pr = await f.create();
  const request = { prId: pr.id, version: 1 };
  const diff = { ...request, mode: "full", path: "new name.txt" } as const;
  const initialDiff = value(await f.execute("pr_diff", diff));
  const comment = value<"pr_comment">(
    await f.execute("pr_comment", { ...request, body: "Review" }),
  );
  const reply = value<"pr_comment">(
    await f.execute("pr_comment", {
      ...request,
      body: "Reply",
      replyTo: comment.id,
    }),
  );
  const neverRequested = await f.create("Not requested before closing");
  const never = { prId: neverRequested.id, version: 1 };
  rejected(await f.execute("pr_reopen", request), "PR_NOT_CLOSED");
  value(await f.execute("pr_request_approval", request));
  value(await f.execute("approve", pr.review!.approvalTarget!, "gui"));
  value(await f.execute("pr_close", request));
  value(await f.execute("pr_close", never));
  await f.restart();
  git(f.root, "commit", "--allow-empty", "-qm", "Advance while closed");

  rejected(
    await f.execute("pr_reopen", { ...request, version: 2 }),
    "VERSION_CHANGED",
  );
  const beforeReopen = notices.length;
  const reopened = value<"pr_reopen">(
    await f.execute("pr_reopen", request, "gui"),
  );
  assert.equal(reopened.id, pr.id);
  assert.equal(reopened.state, "open");
  assert.equal(reopened.approval, null);
  assert.deepEqual(reopened.versions, pr.versions);
  assert.deepEqual(
    reopened.comments.map(({ id }) => id),
    [comment.id, reply.id],
  );
  assert.equal(reopened.comments[1]?.replyTo, comment.id);
  assert.deepEqual(value(await f.execute("pr_diff", diff)), initialDiff);
  const overview = new LocalPrOverviewService(() => ({
    generation: f,
    store: f.stores.localPr,
  }));
  const home = (
    await overview.listRows({
      repositoryId: pr.repositoryId,
      state: "open",
      inspect: false,
    })
  ).find(({ id }) => id === pr.id);
  const list = value<"pr_list">(await f.execute("pr_list", {}, "gui"));
  for (const row of [
    home,
    list.entries.find(({ id }) => id === pr.id),
    reopened,
  ]) {
    assert.equal(row?.approvalRequest, "preparing");
    assert.equal(row?.review?.state, "target-advanced");
    assert.equal(row?.review?.approved, false);
  }
  assert.equal(notices.length, beforeReopen);
  rejected(await f.execute("pr_merge", request), "APPROVAL_REQUIRED");

  await f.restart();
  const restored = value<"pr_get">(await f.execute("pr_get", { prId: pr.id }));
  assert.equal(restored.approvalRequest, "preparing");
  assert.deepEqual(
    restored.comments.map(({ id }) => id),
    [comment.id, reply.id],
  );
  value(await f.execute("pr_request_approval", request));
  assert.equal(
    value<"pr_get">(await f.execute("pr_get", { prId: pr.id })).approvalRequest,
    "awaiting-approval",
  );
  const v2 = value<"pr_submit">(
    await f.execute("pr_submit", {
      prId: pr.id,
      expectedVersion: 1,
      headCommit: f.head,
    }),
  );
  assert.equal(v2.approvalRequest, "preparing");
  value(await f.execute("pr_request_approval", { prId: pr.id, version: 2 }));
  value(await f.execute("approve", v2.review!.approvalTarget!, "gui"));
  value(await f.execute("pr_merge", { prId: pr.id, version: 2 }));
  rejected(
    await f.execute("pr_reopen", { prId: pr.id, version: 2 }),
    "PR_NOT_CLOSED",
  );

  // 先端への包含や比較不能を、Closed から戻す操作の条件にしない。
  f.setReviewReadUnavailable(true);
  const openedNever = value<"pr_reopen">(await f.execute("pr_reopen", never));
  assert.equal(openedNever.approvalRequest, "preparing");
  assert.equal(openedNever.review?.state, "unavailable");
  value(await f.execute("pr_request_approval", never));
  assert.equal(
    value<"pr_get">(await f.execute("pr_get", { prId: never.prId }))
      .approvalRequest,
    "awaiting-approval",
  );
  assert.deepEqual(
    f.changeEvents.flatMap((event) =>
      event.kind === "approval-requested" && event.notifyUser
        ? [[event.pr.id, event.pr.latestVersion]]
        : [],
    ),
    [
      [pr.id, 1],
      [pr.id, 1],
    ],
  );
});

/** 初回の依頼でも同版の再依頼でも、詳細を再表示する前に両一覧へ最新の観測を反映する。 */
test("requesting and re-requesting Local PR approval reconcile GUI approval in both lists", async (t) => {
  const notices: LocalPrReviewNotice[] = [];
  const f = await fixture(t, {
    /** 承認依頼の保存と、既存の Session 宛通知を区別する。 */
    notifyReview: async (_recipient, notice) => {
      notices.push(notice);
    },
  });
  const approved = await f.create("Still approved");
  const stale = await f.create("First request after target advance");
  const repeated = await f.create("Repeat request after target advance");
  const repeatedRequest = { prId: repeated.id, version: 1 };
  value(await f.execute("pr_request_approval", repeatedRequest, "agent"));
  for (const pr of [approved, stale, repeated])
    value(await f.execute("approve", pr.review!.approvalTarget!, "gui"));
  f.changeEvents.length = 0;
  notices.length = 0;

  const activeRequest = { prId: approved.id, version: 1 };
  value(await f.execute("pr_request_approval", activeRequest, "gui"));
  const active = value<"pr_get">(
    await f.execute("pr_get", { prId: approved.id }),
  );
  assert.equal(active.review?.approved, true);
  assert.equal(active.approvalRequest, "awaiting-approval");
  const previous = value<"pr_list">(
    await f.execute("pr_list", {}, "gui"),
  ).entries.find(({ id }) => id === repeated.id);
  assert.equal(previous?.review?.approved, true);

  git(
    f.root,
    "commit",
    "--allow-empty",
    "-qm",
    "Advance target outside WithMate",
  );
  const request = { prId: stale.id, version: 1 };
  value(await f.execute("pr_request_approval", request, "agent"));
  const beforeRetry = f.changeEvents.length;
  value(await f.execute("pr_request_approval", repeatedRequest, "agent"));
  assert.deepEqual(
    f.changeEvents
      .slice(beforeRetry)
      .flatMap((event) =>
        event.kind === "reviewed"
          ? event.entries.map(({ prId, review }) => [prId, review.state])
          : [],
      ),
    [[repeated.id, "target-advanced"]],
  );
  const overview = new LocalPrOverviewService(() => ({
    generation: f,
    store: f.stores.localPr,
  }));
  const rows = await overview.listRows({
    repositoryId: stale.repositoryId,
    state: "open",
    inspect: false,
  });
  const list = value<"pr_list">(await f.execute("pr_list", {}, "gui"));
  for (const pr of [stale, repeated]) {
    const entry = list.entries.find(({ id }) => id === pr.id);
    const detail = value<"pr_get">(
      await f.execute("pr_get", { prId: pr.id }, "gui"),
    );
    for (const row of [rows.find(({ id }) => id === pr.id), entry, detail]) {
      assert.ok(row);
      assert.equal(row.approvalRequest, "awaiting-approval");
      assert.equal(row.review?.state, "target-advanced");
      assert.equal(row.review?.approved, false);
    }
    if (pr.id === repeated.id) {
      assert.equal(entry?.updatedAt, previous?.updatedAt);
      assert.equal(detail.updatedAt, previous?.updatedAt);
    }
    assert.equal(detail.approval?.headCommit, f.head);
  }

  await f.restart();
  const eventCount = f.changeEvents.length;
  value(await f.execute("pr_request_approval", repeatedRequest, "agent"));
  value(await f.execute("pr_request_approval", request, "gui"));
  assert.equal(f.changeEvents.length, eventCount);
  assert.deepEqual(
    f.changeEvents.flatMap((event) =>
      event.kind === "approval-requested" && event.notifyUser
        ? [event.pr.id]
        : [],
    ),
    [stale.id, repeated.id],
  );
  assert.deepEqual(notices, []);
});

/** シリアル処理中や実マージの直前に Git が動いても、別の組を確定しない。 */
test("Local PR rejects refs changed after reading the approval and merge tuple", async (t) => {
  const f = await fixture(t);
  const pr = await f.create();
  const submitted = tuple(pr.id, pr.versions[0]);
  /** Service の最終照合に入る直前だけ、外部 Git 操作を再現する。 */
  const advance = () => {
    git(f.root, "commit", "--allow-empty", "-qm", "target raced");
  };
  rejected(
    await f.service.execute(
      f.repository,
      actor,
      "gui",
      "approve",
      submitted,
      undefined,
      advance,
    ),
    "TARGET_CHANGED",
  );
  const observed = value<"pr_get">(await f.execute("pr_get", { prId: pr.id }));
  assert.equal(observed.approval, null);
  assert.equal(observed.review?.state, "target-advanced");
  const approved = observed.review!.approvalTarget!;
  value(await f.execute("approve", approved, "gui"));
  let checks = 0;
  rejected(
    await f.service.execute(
      f.repository,
      actor,
      "agent",
      "pr_merge",
      { ...mergeTarget(approved), expectedTargetCommit: approved.targetCommit },
      undefined,
      () => {
        if (++checks === 2) advance();
      },
    ),
    "TARGET_CHANGED",
    "unknown",
  );
  assert.notEqual(git(f.root, "rev-parse", "HEAD"), approved.targetCommit);
  assert.equal(git(f.root, "merge-base", "HEAD", f.head), f.base);
  assert.equal(
    value<"pr_get">(await f.execute("pr_get", { prId: pr.id })).state,
    "open",
  );
  await assert.rejects(readFile(path.join(f.root, ".git", "MERGE_HEAD")), {
    code: "ENOENT",
  });
});

/** 起点が動いた場合と履歴が巻き戻った場合は、差分が不変な前進として扱わない。 */
test("Local PR distinguishes a new merge base, rewritten and missing target, and no source ref", async (t) => {
  const f = await fixture(t);
  git(f.root, "commit", "--allow-empty", "-qm", "original target");
  git(f.source, "commit", "--allow-empty", "-qm", "second source commit");
  const head = git(f.source, "rev-parse", "HEAD");
  const pr = value<"pr_create">(
    await f.execute("pr_create", {
      title: "Fixed commit without a source branch",
      headCommit: head,
      targetBranch: "refs/heads/main",
    }),
  );
  assert.equal(pr.review?.state, "reviewable");
  assert.equal(pr.versions[0].sourceCommit, undefined);
  git(f.root, "merge", "--no-ff", "--no-edit", f.head);
  /** 同じ PR を読み直し、保存された版と現在の Git の状態を比較する。 */
  const get = async () =>
    value<"pr_get">(await f.execute("pr_get", { prId: pr.id }));
  assert.equal((await get()).review?.state, "review-required");
  git(f.root, "switch", "-qc", "parking");
  git(f.root, "branch", "-f", "main", f.base);
  assert.equal((await get()).review?.state, "history-changed");
  git(f.root, "branch", "-D", "main");
  assert.equal((await get()).review?.state, "target-missing");
  assert.deepEqual((await get()).versions, pr.versions);
  await rename(
    path.join(f.root, ".git"),
    path.join(f.root, ".git-unavailable"),
  );
  const unavailable = await get();
  assert.equal(unavailable.review?.state, "unavailable");
  assert.deepEqual(unavailable.versions, pr.versions);
});

/** 競合予測は対象をチェックアウトせず、元リポジトリの index や object DB も変更しない。 */
test("Local PR rejects a predicted conflict before changing the checkout or repository", async (t) => {
  const f = await fixture(t, { conflict: true, detachedTarget: true });
  const pr = await f.create();
  const submitted = tuple(pr.id, pr.versions[0]);
  const indexPath = path.join(f.root, ".git", "index");
  const index = await readFile(indexPath);
  const refs = git(f.root, "show-ref");
  const worktrees = git(f.root, "worktree", "list", "--porcelain");
  const objects = git(f.root, "count-objects", "-v");
  const reviewed = value<"pr_get">(
    await f.execute("pr_get", { prId: pr.id }, "gui"),
  );
  assert.equal(reviewed.review?.state, "merge-conflict");
  assert.equal(reviewed.mergeAvailability?.state, "ready");
  rejected(await f.execute("approve", submitted, "gui"), "MERGE_CONFLICT");
  rejected(
    await f.execute("pr_merge", mergeTarget(submitted)),
    "MERGE_CONFLICT",
  );
  assert.deepEqual(await readFile(indexPath), index);
  assert.equal(git(f.root, "show-ref"), refs);
  assert.equal(git(f.root, "worktree", "list", "--porcelain"), worktrees);
  assert.equal(git(f.root, "count-objects", "-v"), objects);
});

/** 既に開いている子には、子自身を再取得する操作なしで親候補の変化を届ける。 */
test("Local PR refreshes children when a parent closes, reopens, or is replaced without rebinding old versions", async (t) => {
  const f = await fixture(t);
  const parent = await f.create("Parent");
  git(f.source, "switch", "-qc", "child");
  await writeFile(path.join(f.source, "child.txt"), "child change\n");
  git(f.source, "add", "child.txt");
  git(f.source, "commit", "-qm", "child change");
  const child = value<"pr_create">(
    await f.execute("pr_create", {
      title: "Child",
      headCommit: git(f.source, "rev-parse", "HEAD"),
      sourceBranch: "refs/heads/child",
      targetBranch: "refs/heads/topic",
    }),
  );
  assert.equal(child.review?.state, "parent-pending");
  /** 親自身の変更イベントではなく、子に届けられた観測だけを検証する。 */
  const childReviews = () =>
    f.changeEvents
      .flatMap((event) => (event.kind === "reviewed" ? event.entries : []))
      .filter((entry) => entry.prId === child.id)
      .map(({ review }) => review);
  /** 子は開いたまま、親候補だけを別の操作で閉じる。 */
  const close = async (prId: string) =>
    value(await f.execute("pr_close", { prId, version: 1 }));
  await close(parent.id);
  assert.equal(childReviews().at(-1)?.state, "reviewable");
  value(await f.execute("pr_reopen", { prId: parent.id, version: 1 }));
  assert.equal(childReviews().at(-1)?.state, "parent-pending");
  assert.equal(childReviews().at(-1)?.parent?.prId, parent.id);
  await close(parent.id);
  const replacement = await f.create("Replacement parent");
  assert.equal(childReviews().at(-1)?.state, "parent-ambiguous");
  assert.equal(childReviews().at(-1)?.parent?.prId, replacement.id);
  rejected(
    await f.execute("approve", tuple(child.id, child.versions[0]), "gui"),
    "STACK_TARGET_REQUIRED",
  );
  const duplicate = await f.create("Other replacement");
  assert.equal(childReviews().at(-1)?.parent, undefined);
  const request = {
    prId: child.id,
    expectedVersion: 1,
    headCommit: child.versions[0].headCommit,
  };
  rejected(await f.execute("pr_submit", request), "STACK_TARGET_REQUIRED");
  await close(duplicate.id);
  assert.equal(childReviews().at(-1)?.parent?.prId, replacement.id);
  const submitted = value<"pr_submit">(await f.execute("pr_submit", request));
  assert.equal(submitted.review?.state, "parent-pending");
  assert.deepEqual(
    submitted.versions.map(({ parentPrId }) => parentPrId),
    [parent.id, replacement.id],
  );

  const unrelated = value<"pr_create">(
    await f.execute("pr_create", {
      title: "Unrelated",
      headCommit: f.head,
      targetBranch: "refs/heads/main",
    }),
  );
  await close(replacement.id);
  const approved = value<"approve">(
    await f.execute("approve", tuple(child.id, submitted.versions[1]), "gui"),
  );
  assert.equal(approved.review?.approved, true);
  const eventOffset = f.changeEvents.length;
  // Git の登録先を実際に参照できなくし、照合だけをモックで止めた場合と区別する。
  const offline = f.root + "-offline";
  await rename(f.root, offline);
  try {
    const reopened = value<"pr_reopen">(
      await f.execute("pr_reopen", { prId: replacement.id, version: 1 }),
    );
    assert.equal(reopened.state, "open");
    assert.equal(reopened.approvalRequest, "preparing");
    assert.equal(reopened.review?.state, "unavailable");
    const refreshed = f.changeEvents
      .slice(eventOffset)
      .flatMap((event) => (event.kind === "reviewed" ? event.entries : []));
    assert.deepEqual(
      refreshed.map(({ prId, review }) => [
        prId,
        review.state,
        review.approved,
      ]),
      [[child.id, "unavailable", false]],
    );
    const list = value<"pr_list">(await f.execute("pr_list", {}, "gui"));
    const childRow = list.entries.find(({ id }) => id === child.id);
    assert.equal(childRow?.review?.state, "unavailable");
    assert.equal(childRow?.review?.approved, false);
    assert.deepEqual(
      list.entries.find(({ id }) => id === unrelated.id)?.review,
      unrelated.review,
    );
    assert.deepEqual(
      value<"pr_get">(await f.execute("pr_get", { prId: child.id })).approval,
      approved.approval,
    );
  } finally {
    await rename(offline, f.root);
  }
});

/** 最新先端としての選択と、同じ画面から行う固定 head の明示提出を区別する。 */
test("Local PR does not submit a stale GUI selection as the new source head", async (t) => {
  const f = await fixture(t);
  const pr = await f.create();
  git(f.source, "commit", "--allow-empty", "-qm", "Selected source");
  const selected = git(f.source, "rev-parse", "HEAD");
  git(f.source, "commit", "--allow-empty", "-qm", "New source");
  const current = git(f.source, "rev-parse", "HEAD");
  const request = {
    prId: pr.id,
    expectedVersion: 1,
    expectedTargetCommit: f.base,
  };
  rejected(
    await f.execute(
      "pr_submit",
      { ...request, headCommit: selected, expectedSourceCommit: selected },
      "gui",
    ),
    "SOURCE_CHANGED",
  );
  assert.equal(
    value<"pr_get">(await f.execute("pr_get", { prId: pr.id })).latestVersion,
    1,
  );
  const fixed = value<"pr_submit">(
    await f.execute("pr_submit", { ...request, headCommit: f.head }, "gui"),
  );
  assert.equal(fixed.versions[1].headCommit, f.head);
  assert.equal(fixed.versions[1].sourceCommit, current);
  const refreshed = value<"pr_submit">(
    await f.execute(
      "pr_submit",
      {
        ...request,
        expectedVersion: 2,
        headCommit: current,
        expectedSourceCommit: current,
      },
      "gui",
    ),
  );
  assert.equal(refreshed.versions[2].headCommit, current);
});

/** 表示が照合不能でも、保存が確定した版・対象への通知は失わない。 */
test("Local PR delivers a saved approval once when the post-write review read is unavailable", async (t) => {
  const notices: LocalPrReviewNotice[] = [];
  const f = await fixture(t, {
    /** 再閲覧と同一対象への承認で再配送されないことを確認する。 */
    notifyReview: async (_, notice) => {
      notices.push(notice);
    },
  });
  const pr = await f.create();
  const approval = tuple(pr.id, pr.versions[0]);
  f.overrideSave((save) => async (...args) => {
    const saved = await save(...args);
    if (saved && args[2].approval) f.setReviewReadUnavailable(true);
    return saved;
  });
  const result = value<"approve">(await f.execute("approve", approval, "gui"));
  assert.equal(result.approval?.targetCommit, approval.targetCommit);
  assert.equal(result.review?.state, "unavailable");
  f.setReviewReadUnavailable(false);
  f.overrideSave(undefined);
  value(
    await f.execute("pr_get", { prId: pr.id, reviewMode: "display" }, "gui"),
  );
  value(await f.execute("approve", approval, "gui"));
  assert.deepEqual(
    notices.map(({ version, targetCommit, changes }) => ({
      version,
      targetCommit,
      changes,
    })),
    [
      {
        version: 1,
        targetCommit: approval.targetCommit,
        changes: ["approved"],
      },
    ],
  );
});

/** 購読側が観測を受け取れない保存失敗を、明示更新の失敗として伝える。 */
test("Local PR explicit list refresh reports an unsaved observation and publishes it on retry", async (t) => {
  const f = await fixture(t);
  const pr = await f.create();
  const scope = {
    entries: [{ prId: pr.id, repositoryId: pr.repositoryId }],
  };
  git(f.root, "commit", "--allow-empty", "-qm", "Advance target");
  const target = git(f.root, "rev-parse", "HEAD");
  f.changeEvents.length = 0;
  f.setObservationWriteUnavailable(true);
  rejected(
    await f.execute("review_prs", scope, "gui"),
    "REVIEW_REFRESH_FAILED",
  );
  assert.equal(f.changeEvents.length, 0);
  const agentRead = value<"pr_get">(await f.execute("pr_get", { prId: pr.id }));
  assert.equal(agentRead.review?.approvalTarget?.targetCommit, target);
  f.setObservationWriteUnavailable(false);
  const result = value<"review_prs">(
    await f.execute("review_prs", scope, "gui"),
  );
  assert.equal(result.entries[0].review.approvalTarget?.targetCommit, target);
  assert.ok(
    f.changeEvents.some(
      (event) =>
        event.kind === "reviewed" &&
        event.entries.some(
          (entry) =>
            entry.prId === pr.id &&
            entry.review.approvalTarget?.targetCommit === target,
        ),
    ),
  );
});

/** 親のブランチが消えても、子の記録上の親と本文・提出履歴・会話は変えない。 */
test("Local PR retargets a stacked child in place after the exact parent is merged", async (t) => {
  const f = await fixture(t);
  const parent = await f.create("Parent");
  git(f.source, "switch", "-qc", "child");
  await writeFile(path.join(f.source, "child.txt"), "child change\n");
  git(f.source, "add", "child.txt");
  git(f.source, "commit", "-qm", "child change");
  const input = {
    title: "Child",
    description: "![fixture](C:/fixture/evidence.png)",
    headCommit: git(f.source, "rev-parse", "HEAD"),
    sourceBranch: "refs/heads/child",
    targetBranch: "refs/heads/topic",
  };
  const child = value<"pr_create">(await f.execute("pr_create", input));
  assert.equal(child.review?.state, "parent-pending");
  assert.equal(child.review?.parent?.prId, parent.id);
  const read = { prId: child.id };
  const retarget = {
    ...read,
    expectedVersion: 1,
    headCommit: input.headCommit,
    targetBranch: parent.targetBranch,
  };
  rejected(
    await f.execute("pr_merge", { ...read, version: 1 }),
    "STACK_TARGET_REQUIRED",
  );
  const comment = value<"pr_comment">(
    await f.execute("pr_comment", {
      ...read,
      version: 1,
      body: "Review on old target",
    }),
  );
  const draft = value<"save_draft">(
    await f.execute(
      "save_draft",
      { ...read, version: 1, body: "Draft on old target" },
      "gui",
    ),
  );
  const mode = { ...read, version: 1, mode: "full" } as const;
  const oldDiff = value<"pr_diff">(await f.execute("pr_diff", mode));
  const duplicate = await f.create("Another PR on the same parent branch");
  const ambiguous = value<"pr_create">(
    await f.execute("pr_create", { ...input, title: "Ambiguous child" }),
  );
  assert.equal(ambiguous.review?.state, "parent-ambiguous");
  const { summary } = (await f.stores.localPr.readLocalPr(
    ambiguous.repositoryId,
    ambiguous.id,
    false,
  ))!;
  const v9Id = randomUUID();
  const initial = ambiguous.versions[0];
  await f.stores.localPr.createLocalPr(
    {
      repositoryId: ambiguous.repositoryId,
      repositoryPath: ambiguous.repositoryPath,
    },
    { ...summary, id: v9Id },
    {
      version: 1,
      headCommit: initial.headCommit,
      targetCommit: initial.targetCommit,
      mergeBaseCommit: initial.mergeBaseCommit,
      submittedAt: initial.submittedAt,
      submittedBy: initial.submittedBy,
    },
  );
  value(await f.execute("pr_close", { prId: duplicate.id, version: 1 }));
  const v9 = value<"pr_get">(await f.execute("pr_get", { prId: v9Id }));
  assert.equal(v9.review?.state, "parent-pending");
  assert.equal(v9.review?.parent?.prId, parent.id);
  const approved = tuple(parent.id, parent.versions[0]);
  value(await f.execute("approve", approved, "gui"));
  value(await f.execute("pr_merge", mergeTarget(approved)));
  git(f.root, "branch", "-D", "topic");
  await f.restart();
  const pending = value<"pr_get">(await f.execute("pr_get", read));
  assert.equal(pending.review?.state, "parent-merged");
  assert.equal(pending.review?.parent?.prId, parent.id);
  assert.equal(pending.targetBranch, input.targetBranch);
  git(f.source, "commit", "--allow-empty", "-qm", "Advance child source");
  const newHead = git(f.source, "rev-parse", "HEAD");
  const oldPagesRead = Promise.withResolvers<void>();
  const retargeted = Promise.withResolvers<void>();
  let pagesRead = 0;
  /** 各入口が旧版の行を読み切ってから、照合の前に付け替えと承認を確定する。 */
  const waitForRetarget = async () => {
    if (++pagesRead === 2) oldPagesRead.resolve();
    await retargeted.promise;
  };
  f.afterList(waitForRetarget);
  const overview = new LocalPrOverviewService(() => ({
    generation: f,
    store: {
      /** Home でも、同じ二つの Worker 読み取りの間に付け替えを確定させる。 */
      listLocalPrs: async (...args) => {
        const rows = await f.stores.localPr.listLocalPrs(...args);
        await waitForRetarget();
        return rows;
      },
    },
  }));
  const agentPage = f.execute("pr_list", {});
  const homeRows = overview.listRows(
    { repositoryId: child.repositoryId, state: "open", inspect: true },
    async (entries) =>
      value<"review_prs">(await f.execute("review_prs", { entries }, "gui"))
        .entries,
  );
  await oldPagesRead.promise;
  const updated = await (async () => {
    try {
      const v2 = value<"pr_submit">(
        await f.execute("pr_submit", retarget, "gui"),
      );
      rejected(
        await f.execute("pr_merge", { ...read, version: 2 }),
        "APPROVAL_REQUIRED",
      );
      value(await f.execute("approve", v2.review!.approvalTarget!, "gui"));
      return v2;
    } finally {
      f.afterList(undefined);
      retargeted.resolve();
    }
  })();
  assert.equal(updated.review?.state, "reviewable");
  assert.equal(updated.id, child.id);
  assert.equal(updated.description, child.description);
  assert.equal(updated.targetBranch, parent.targetBranch);
  assert.equal(updated.latestVersion, 2);
  assert.equal(updated.versions[1]?.headCommit, input.headCommit);
  assert.equal(updated.review?.sourceCommit, newHead);
  assert.deepEqual(updated.versions[0], child.versions[0]);
  assert.equal(updated.approval, null);
  assert.deepEqual(
    updated.comments.map(({ id }) => id),
    [comment.id, draft.id],
  );
  assert.deepEqual(value<"pr_diff">(await f.execute("pr_diff", mode)), oldDiff);
  for (const rows of [
    value<"pr_list">(await agentPage).entries,
    await homeRows,
  ]) {
    const old = rows.find(({ id }) => id === child.id)!;
    assert.equal(old.latestVersion, 1);
    assert.equal(old.targetBranch, input.targetBranch);
    assert.equal(old.review?.state, "parent-merged");
    assert.equal(old.review?.approvalTarget, null);
  }
  const fresh = value<"pr_list">(await f.execute("pr_list", {})).entries.find(
    ({ id }) => id === child.id,
  )!;
  assert.equal(fresh.latestVersion, 2);
  assert.equal(fresh.targetBranch, parent.targetBranch);
  assert.equal(fresh.review?.approved, true);
  const legacyUpdated = value<"pr_submit">(
    await f.execute("pr_submit", { ...retarget, prId: v9Id }),
  );
  assert.deepEqual(legacyUpdated.versions[0], v9.versions[0]);
  await f.restart();
  assert.deepEqual(
    value<"pr_get">(await f.execute("pr_get", { prId: v9Id })).versions.map(
      (item) => item.targetBranch,
    ),
    [input.targetBranch, parent.targetBranch],
  );
});

/** 読むだけでは通知せず、明示表示とマージ確定から生じた変化は再起動をまたいでも一度だけ届ける。 */
test("Local PR reconciles visible reviews and delivers changed targets and children once", async (t) => {
  const notices: LocalPrReviewNotice[] = [];
  const f = await fixture(t, {
    /** 配送が失敗した場合も、確定したマージは取り消さない。 */
    notifyReview: async (recipient, notice) => {
      assert.deepEqual(recipient, actor);
      notices.push(notice);
      if (notice.changes.includes("merge-conflict"))
        throw new Error("Fixture delivery unavailable");
    },
  });
  const parent = await f.create("Parent");
  git(f.source, "switch", "-qc", "child");
  git(f.source, "commit", "--allow-empty", "-qm", "child");
  const child = value<"pr_create">(
    await f.execute("pr_create", {
      title: "Child",
      targetBranch: "refs/heads/topic",
      sourceBranch: "refs/heads/child",
      headCommit: git(f.source, "rev-parse", "HEAD"),
    }),
  );
  git(f.source, "switch", "-qc", "other", f.base);
  await writeFile(
    path.join(f.source, "deleted.txt"),
    "modify the deleted file\n",
  );
  git(f.source, "commit", "-qam", "other change");
  const sibling = value<"pr_create">(
    await f.execute("pr_create", {
      title: "Other",
      targetBranch: "refs/heads/main",
      sourceBranch: "refs/heads/other",
      headCommit: git(f.source, "rev-parse", "HEAD"),
    }),
  );
  git(f.root, "branch", "unrelated", f.base);
  const unrelated = value<"pr_create">(
    await f.execute("pr_create", {
      title: "Unrelated",
      targetBranch: "refs/heads/unrelated",
      headCommit: f.head,
    }),
  );
  const legacyId = randomUUID();
  const legacy = (await f.stores.localPr.readLocalPr(
    sibling.repositoryId,
    sibling.id,
    false,
  ))!;
  await f.stores.localPr.createLocalPr(
    {
      repositoryId: sibling.repositoryId,
      repositoryPath: sibling.repositoryPath,
    },
    { ...legacy.summary, id: legacyId },
    legacy.versions[0],
  );
  git(f.root, "commit", "--allow-empty", "-qm", "advance outside WithMate");
  const advancedTarget = git(f.root, "rev-parse", "HEAD");
  const list = value<"pr_list">(await f.execute("pr_list", {}));
  assert.equal(
    list.entries.find((entry) => entry.id === sibling.id)?.review?.state,
    "target-advanced",
  );
  assert.equal(
    value<"pr_get">(await f.execute("pr_get", { prId: parent.id })).review
      ?.state,
    "target-advanced",
  );
  assert.equal(notices.length, 0);
  const initialVisit = value<"pr_get">(
    await f.execute("pr_get", { prId: legacyId, reviewMode: "display" }, "gui"),
  );
  assert.equal(initialVisit.review?.state, "target-advanced");
  assert.equal(notices.length, 0);
  value(await f.execute("pr_close", { prId: legacyId, version: 1 }));
  const readVisible = {
    entries: [{ prId: sibling.id, repositoryId: sibling.repositoryId }],
  };
  f.changeEvents.length = 0;
  value(await f.execute("review_prs", readVisible, "gui"));
  assert.deepEqual(
    f.changeEvents.flatMap((event) =>
      event.kind === "reviewed" ? [event.entries.map(({ prId }) => prId)] : [],
    ),
    [[sibling.id]],
  );
  assert.equal(notices.length, 0);
  await f.restart();
  const restartedList = value<"pr_list">(await f.execute("pr_list", {}, "gui"));
  assert.equal(
    restartedList.entries.find((entry) => entry.id === sibling.id)?.review
      ?.approvalTarget?.targetCommit,
    advancedTarget,
  );
  value(await f.execute("review_prs", readVisible, "gui"));
  assert.equal(notices.length, 0);
  const effective = value<"pr_get">(
    await f.execute("pr_get", { prId: parent.id }),
  ).review!.approvalTarget!;
  value(await f.execute("approve", effective, "gui"));
  f.changeEvents.length = 0;
  const merged = value<"pr_merge">(
    await f.execute("pr_merge", mergeTarget(effective)),
  );
  assert.equal(merged.state, "merged");
  assert.deepEqual(
    f.changeEvents.map((event) =>
      event.kind === "reviewed"
        ? [event.kind, event.entries.map(({ prId }) => prId).sort()]
        : [event.kind],
    ),
    [["state"], ["reviewed", [sibling.id, child.id].sort()]],
  );
  assert.deepEqual(
    notices.filter((n) => n.prId === parent.id).map((n) => n.changes),
    [["approved", "target-changed"]],
  );
  assert.deepEqual(
    notices.filter((n) => n.prId === sibling.id).map((n) => n.changes),
    [["target-changed", "merge-conflict"]],
  );
  assert.deepEqual(
    notices.filter((n) => n.prId === child.id).map((n) => n.changes),
    [["parent-merged"]],
  );
  assert.equal(
    notices.some((n) => n.prId === unrelated.id),
    false,
  );
  value(await f.execute("review_prs", readVisible, "gui"));
  assert.equal(notices.length, 3);
  const scope = {
    entries: [sibling.id, child.id].map((prId) => ({
      prId,
      repositoryId: child.repositoryId,
    })),
  };
  const gitDirectory = path.join(f.root, ".git");
  await rename(gitDirectory, gitDirectory + ".offline");
  try {
    assert.deepEqual(
      value<"review_prs">(
        await f.execute("review_prs", scope, "gui"),
      ).entries.map(({ review }) => review.state),
      ["unavailable", "unavailable"],
    );
    await f.restart();
  } finally {
    await rename(gitDirectory + ".offline", gitDirectory);
  }
  const recovered = value<"review_prs">(
    await f.execute("review_prs", scope, "gui"),
  );
  assert.deepEqual(recovered.entries.map(({ review }) => review.state).sort(), [
    "merge-conflict",
    "parent-merged",
  ]);
  assert.equal(notices.length, 3);
  const retargeted = value<"pr_submit">(
    await f.execute("pr_submit", {
      prId: child.id,
      expectedVersion: 1,
      headCommit: child.versions[0].headCommit,
      targetBranch: parent.targetBranch,
    }),
  );
  assert.equal(retargeted.targetBranch, parent.targetBranch);
  assert.equal(notices.length, 3);
  value(await f.execute("review_prs", scope, "gui"));
  assert.equal(notices.length, 3);
});

/** 照会不能は枝の消失と区別し、コメント等を保存しても通知の比較元を欠損させない。 */
test("Local PR keeps known observations through an outage and preserves nulls through ordinary saves", async (t) => {
  const notices: LocalPrReviewNotice[] = [];
  const f = await fixture(t, {
    /** 保存された比較対象の変化だけを控える。 */
    notifyReview: async (_, notice) => {
      notices.push(notice);
    },
  });
  const pr = value<"pr_create">(
    await f.execute("pr_create", {
      title: "Notify on CI",
      targetBranch: "refs/heads/main",
      sourceBranch: "refs/heads/topic",
      headCommit: f.head,
      notifyOnCiCompletion: true,
    }),
  );
  const { repositoryId, repositoryPath } = pr;
  const recorded = (await f.stores.localPr.readLocalPr(
    repositoryId,
    pr.id,
    true,
  ))!;
  const legacy = { ...recorded.summary, id: randomUUID() };
  await f.stores.localPr.createLocalPr(
    { repositoryId, repositoryPath },
    legacy,
    recorded.versions[0],
    undefined,
    true,
  );
  value(
    await f.execute("pr_comment", {
      prId: legacy.id,
      version: 1,
      body: "Before the first inspection",
    }),
  );
  const unsaved = (await f.stores.localPr.readLocalPr(
    repositoryId,
    legacy.id,
    true,
  ))!;
  assert.equal(unsaved.observation, undefined);
  assert.equal(unsaved.notifyOnCiCompletion, true);
  /** 同じ GUI の明示表示から、状態を読み返し保存する。 */
  const display = async (prId: string) =>
    value<"pr_get">(
      await f.execute("pr_get", { prId, reviewMode: "display" }, "gui"),
    );
  assert.equal((await display(pr.id)).currentTargetCommit, f.base);
  const gitDirectory = path.join(f.root, ".git");
  await rename(gitDirectory, gitDirectory + ".offline");
  try {
    for (const id of [pr.id, legacy.id]) {
      assert.equal((await display(id)).review?.state, "unavailable");
    }
    await f.restart();
  } finally {
    await rename(gitDirectory + ".offline", gitDirectory);
  }
  await writeFile(path.join(f.root, "deleted.txt"), "conflict during outage\n");
  git(f.root, "commit", "-qam", "Advance during the outage");
  const target = git(f.root, "rev-parse", "HEAD");
  assert.equal((await display(pr.id)).review?.state, "merge-conflict");
  assert.equal((await display(legacy.id)).review?.state, "merge-conflict");
  assert.deepEqual(
    notices.map(({ prId, targetCommit, changes }) => [
      prId,
      targetCommit,
      changes,
    ]),
    [[pr.id, target, ["target-changed", "merge-conflict"]]],
  );

  git(f.root, "switch", "-qc", "parking");
  git(f.root, "branch", "-D", "main");
  assert.equal((await display(pr.id)).review?.state, "target-missing");
  value(
    await f.execute("pr_comment", {
      prId: pr.id,
      version: 1,
      body: "Target removed",
    }),
  );
  value(
    await f.execute(
      "save_draft",
      { prId: pr.id, version: 1, body: "Keep the draft" },
      "gui",
    ),
  );
  await f.restart();
  const list = localPrGuiData.pr_list.parse(
    value(await f.execute("pr_list", {}, "gui")),
  );
  assert.equal(
    list.entries.find(({ id }) => id === pr.id)?.review?.approvalTarget,
    null,
  );
  const stored = (await f.stores.localPr.readLocalPr(
    repositoryId,
    pr.id,
    true,
  ))!;
  assert.equal(stored.observation?.currentTargetCommit, null);
  assert.equal(stored.notifyOnCiCompletion, true);
  assert.deepEqual(
    stored.comments.map(({ body }) => body),
    ["Target removed", "Keep the draft"],
  );
  assert.equal((await display(pr.id)).review?.state, "target-missing");
  assert.deepEqual(
    notices.map(({ prId, targetCommit, changes }) => [
      prId,
      targetCommit,
      changes,
    ]),
    [[pr.id, target, ["target-changed", "merge-conflict"]]],
  );
});

/** 新版で選んだ対象は移動とみなさず、実際に残っていた旧承認の取消は一度通知する。 */
test("Local PR distinguishes resubmitting a comparison from later moves and explicitly revoking stale approval", async (t) => {
  const notices: LocalPrReviewNotice[] = [];
  const f = await fixture(t, {
    /** 提出担当への通常通知を記録し、再閲覧と実変更を区別する。 */
    notifyReview: async (_, notice) => {
      notices.push(notice);
    },
  });
  const pr = await f.create();
  const prId = pr.id;
  /** 外部 Git で統合先だけを前進させる。 */
  const advance = () => {
    git(f.root, "commit", "--allow-empty", "-qm", "Advance target");
    return git(f.root, "rev-parse", "HEAD");
  };
  /** GUI の明示再表示と同じ経路で観測を更新する。 */
  const inspect = async () =>
    value<"pr_get">(
      await f.execute("pr_get", { prId, reviewMode: "display" }, "gui"),
    );
  const submitted = value<"pr_submit">(
    await f.execute("pr_submit", {
      prId,
      expectedVersion: 1,
      headCommit: f.head,
      expectedTargetCommit: advance(),
    }),
  );
  assert.equal(notices.length, 0);
  const approval = submitted.review!.approvalTarget!;
  value(await f.execute("approve", approval, "gui"));
  const moved = advance();
  const stale = await inspect();
  assert.equal(stale.review?.approved, false);
  assert.equal(stale.approval?.targetCommit, approval.targetCommit);
  const canceled = value<"revoke">(await f.execute("revoke", approval, "gui"));
  assert.deepEqual(canceled.review, stale.review);
  assert.equal(canceled.approval, null);
  value(await f.execute("revoke", approval, "gui"));
  await inspect();
  let movedAfterSave: string | undefined;
  f.overrideSave((save) => {
    /** 版の保存が確定した後、最初の照合までに Git が進む。 */
    return async (...args) => {
      const saved = await save(...args);
      if (saved && args[2].version?.version === 3) movedAfterSave = advance();
      return saved;
    };
  });
  const next = value<"pr_submit">(
    await f.execute("pr_submit", {
      prId,
      expectedVersion: 2,
      headCommit: f.head,
      expectedTargetCommit: moved,
    }),
  );
  assert.equal(next.versions.at(-1)?.targetCommit, moved);
  assert.ok(movedAfterSave);
  assert.equal(next.currentTargetCommit, movedAfterSave);
  await inspect();
  assert.deepEqual(
    notices.map(({ version, targetCommit, changes }) => [
      version,
      targetCommit,
      changes,
    ]),
    [
      [2, approval.targetCommit, ["approved"]],
      [2, moved, ["approval-revoked"]],
    ],
  );
});

/** 先端移動や宛先変更だけでは通知 Turn を起動せず、観測・画面更新・複合理由・維持対象の通知だけを一度ずつ届ける。 */
test("Local PR suppresses target-changed-only notices across GUI refresh, merge follow-up, and retargeting while keeping actionable reasons", async (t) => {
  const notices: LocalPrReviewNotice[] = [];
  const f = await fixture(t, {
    /** 既定の通知を記録し、明示窓口では実配送と同じ操作元除外を通す。 */
    notifyReview: async (recipient, notice, operationActor, contactOnly) => {
      if (
        contactOnly &&
        !excludeLocalPrReviewActor([recipient], operationActor).length
      )
        return;
      notices.push(notice);
    },
  });
  const coordinator = await saveReviewSession(f, "review-parent");
  const parent = await f.create("Parent", coordinator);
  git(f.source, "switch", "-qc", "clean-child");
  await writeFile(path.join(f.source, "clean-child.txt"), "clean child\n");
  git(f.source, "add", "clean-child.txt");
  git(f.source, "commit", "-qm", "clean child");
  const cleanChild = value<"pr_create">(
    await f.execute(
      "pr_create",
      {
        title: "Clean Child",
        targetBranch: "refs/heads/topic",
        sourceBranch: "refs/heads/clean-child",
        headCommit: git(f.source, "rev-parse", "HEAD"),
      },
      "agent",
      coordinator,
    ),
  );
  value(
    await f.execute(
      "pr_set_review_contact",
      { prId: cleanChild.id, contact: coordinator },
      "agent",
      coordinator,
    ),
  );
  git(
    f.source,
    "switch",
    "-qc",
    "conflict-child",
    parent.versions[0].headCommit,
  );
  await writeFile(path.join(f.source, "base.txt"), "child conflict\n");
  git(f.source, "commit", "-qam", "conflict child");
  const conflictChild = value<"pr_create">(
    await f.execute("pr_create", {
      title: "Conflict Child",
      targetBranch: "refs/heads/topic",
      sourceBranch: "refs/heads/conflict-child",
      headCommit: git(f.source, "rev-parse", "HEAD"),
    }),
  );
  git(f.source, "switch", "-qc", "clean-sibling", f.base);
  await writeFile(path.join(f.source, "clean-sibling.txt"), "clean sibling\n");
  git(f.source, "add", "clean-sibling.txt");
  git(f.source, "commit", "-qm", "clean sibling");
  const cleanSibling = value<"pr_create">(
    await f.execute("pr_create", {
      title: "Clean Sibling",
      targetBranch: "refs/heads/main",
      sourceBranch: "refs/heads/clean-sibling",
      headCommit: git(f.source, "rev-parse", "HEAD"),
    }),
  );
  git(f.source, "switch", "-qc", "conflict-sibling", f.base);
  await writeFile(path.join(f.source, "deleted.txt"), "conflict on deleted\n");
  git(f.source, "commit", "-qam", "conflict sibling");
  const conflictSibling = value<"pr_create">(
    await f.execute("pr_create", {
      title: "Conflict Sibling",
      targetBranch: "refs/heads/main",
      sourceBranch: "refs/heads/conflict-sibling",
      headCommit: git(f.source, "rev-parse", "HEAD"),
    }),
  );
  git(f.source, "switch", "-qc", "display-only", f.base);
  await writeFile(path.join(f.source, "display-only.txt"), "display only\n");
  git(f.source, "add", "display-only.txt");
  git(f.source, "commit", "-qm", "display only");
  const displayOnly = value<"pr_create">(
    await f.execute("pr_create", {
      title: "Display Only",
      targetBranch: "refs/heads/main",
      sourceBranch: "refs/heads/display-only",
      headCommit: git(f.source, "rev-parse", "HEAD"),
    }),
  );

  // 1. GUI の一覧照合・個別表示照合は先端移動だけでも観測と画面更新を残し、通知だけを抑止する。
  await writeFile(path.join(f.root, "base.txt"), "main target edit\n");
  git(f.root, "commit", "-qam", "Advance main without touching siblings");
  const movedMain = git(f.root, "rev-parse", "HEAD");
  f.changeEvents.length = 0;
  const refreshed = value<"review_prs">(
    await f.execute(
      "review_prs",
      {
        entries: [
          { prId: cleanSibling.id, repositoryId: cleanSibling.repositoryId },
          {
            prId: conflictSibling.id,
            repositoryId: conflictSibling.repositoryId,
          },
        ],
      },
      "gui",
    ),
  );
  assert.deepEqual(
    refreshed.entries
      .map((entry) => [entry.prId, entry.review.state] as const)
      .sort(([left], [right]) => left.localeCompare(right)),
    [
      [cleanSibling.id, "target-advanced"] as const,
      [conflictSibling.id, "target-advanced"] as const,
    ].sort(([left], [right]) => left.localeCompare(right)),
  );
  assert.deepEqual(
    f.changeEvents.flatMap((event) =>
      event.kind === "reviewed"
        ? [event.entries.map(({ prId }) => prId).sort()]
        : [],
    ),
    [[cleanSibling.id, conflictSibling.id].sort()],
  );
  f.changeEvents.length = 0;
  const displayed = value<"pr_get">(
    await f.execute(
      "pr_get",
      { prId: displayOnly.id, reviewMode: "display" },
      "gui",
    ),
  );
  assert.equal(displayed.review?.state, "target-advanced");
  assert.equal(displayed.currentTargetCommit, movedMain);
  assert.deepEqual(
    f.changeEvents.flatMap((event) =>
      event.kind === "reviewed" ? [event.entries.map(({ prId }) => prId)] : [],
    ),
    [[displayOnly.id]],
  );
  assert.equal(notices.length, 0);

  // 2. 親PRの承認と統合後照合で、先端移動だけの PR は抑止しつつ複合・親マージは1回ずつ届ける。
  const parentApproval = value<"pr_get">(
    await f.execute("pr_get", { prId: parent.id }),
  ).review!.approvalTarget!;
  value(await f.execute("approve", parentApproval, "gui"));
  f.changeEvents.length = 0;
  const merged = value<"pr_merge">(
    await f.execute(
      "pr_merge",
      mergeTarget(parentApproval),
      "agent",
      coordinator,
    ),
  );
  assert.equal(merged.state, "merged");
  const reviewedIds = f.changeEvents.flatMap((event) =>
    event.kind === "reviewed" ? event.entries.map(({ prId }) => prId) : [],
  );
  assert.deepEqual(
    reviewedIds.sort(),
    [
      cleanChild.id,
      conflictChild.id,
      cleanSibling.id,
      conflictSibling.id,
      displayOnly.id,
    ].sort(),
  );
  assert.deepEqual(
    notices.filter((n) => n.prId === parent.id).map((n) => n.changes),
    [["approved", "target-changed"]],
  );
  assert.deepEqual(
    notices.filter((n) => n.prId === conflictSibling.id).map((n) => n.changes),
    [["target-changed", "merge-conflict"]],
  );
  assert.deepEqual(
    notices.filter((n) => n.prId === cleanChild.id).map((n) => n.changes),
    [["parent-merged"]],
  );
  assert.deepEqual(
    notices.filter((n) => n.prId === conflictChild.id).map((n) => n.changes),
    [["parent-merged"]],
  );
  assert.equal(
    notices.some(
      (n) => n.prId === cleanSibling.id || n.prId === displayOnly.id,
    ),
    false,
  );
  assert.equal(notices.length, 4);

  // 同一状態での再照合・再起動後でも重複通知しない。
  const allOpen = {
    entries: [
      cleanChild.id,
      conflictChild.id,
      cleanSibling.id,
      conflictSibling.id,
      displayOnly.id,
    ].map((prId) => ({ prId, repositoryId: parent.repositoryId })),
  };
  value(await f.execute("review_prs", allOpen, "gui"));
  await f.restart();
  value(await f.execute("review_prs", allOpen, "gui"));
  assert.equal(notices.length, 4);

  // 3. 宛先変更だけの retarget は抑止し、宛先変更＋競合予測では1回だけ通知する。
  const cleanRetargeted = value<"pr_submit">(
    await f.execute("pr_submit", {
      prId: cleanChild.id,
      expectedVersion: 1,
      headCommit: cleanChild.versions[0].headCommit,
      targetBranch: parent.targetBranch,
    }),
  );
  assert.equal(cleanRetargeted.review?.state, "reviewable");
  assert.equal(notices.length, 4);
  const conflictRetargeted = value<"pr_submit">(
    await f.execute("pr_submit", {
      prId: conflictChild.id,
      expectedVersion: 1,
      headCommit: conflictChild.versions[0].headCommit,
      targetBranch: parent.targetBranch,
    }),
  );
  assert.equal(conflictRetargeted.review?.state, "merge-conflict");
  assert.deepEqual(
    notices.slice(4).map(({ prId, changes }) => [prId, changes]),
    [[conflictChild.id, ["target-changed", "merge-conflict"]]],
  );
  value(await f.execute("review_prs", allOpen, "gui"));
  assert.equal(notices.length, 5);
});

/** 承認は正確なソースとターゲットにひも付き、追跡対象に未コミットの編集がある間はネイティブ Git を起動しない。 */
test("Local PR rejects stale approval, dirty or locked checkout, and merges with current approval", async (t) => {
  const f = await fixture(t);
  const pr = await f.create();
  const v1 = tuple(pr.id, pr.versions[0]);
  const oldComment = value<"pr_comment">(
    await f.execute("pr_comment", {
      prId: pr.id,
      version: 1,
      body: "First review",
    }),
  );
  rejected(await f.execute("approve", v1), "GUI_REQUIRED");
  rejected(await f.execute("revoke", v1), "GUI_REQUIRED");
  rejected(await f.execute("pr_merge", mergeTarget(v1)), "APPROVAL_REQUIRED");
  value(await f.execute("approve", v1, "gui"));
  await writeFile(path.join(f.root, "target.txt"), "target advance\n");
  git(f.root, "add", "target.txt");
  git(f.root, "commit", "-qm", "target advances");
  const target = git(f.root, "rev-parse", "HEAD");
  rejected(await f.execute("pr_merge", mergeTarget(v1)), "TARGET_CHANGED");
  const submitted = value<"pr_submit">(
    await f.execute("pr_submit", {
      prId: pr.id,
      expectedVersion: 1,
      headCommit: f.head,
      expectedTargetCommit: target,
    }),
  );
  assert.equal(submitted.latestVersion, 2);
  assert.equal(submitted.description, pr.description);
  assert.equal(
    value<"pr_get">(await f.execute("pr_get", { prId: pr.id })).description,
    pr.description,
  );
  assert.ok(
    f.changeEvents.some(
      (event) =>
        event.kind === "submitted" &&
        event.pr.id === pr.id &&
        event.pr.latestVersion === 2,
    ),
  );
  assert.equal(submitted.approval, null);
  assert.equal(submitted.versions[1].mergeBaseCommit, f.base);
  const increment = value<"pr_diff">(
    await f.execute("pr_diff", { prId: pr.id, version: 2, mode: "previous" }),
  );
  assert.deepEqual(increment, {
    repositoryId: pr.repositoryId,
    beforeCommit: f.head,
    afterCommit: f.head,
    files: [],
    patch: null,
  });
  const v2 = tuple(pr.id, submitted.versions[1]);
  rejected(
    await f.execute("pr_comment", {
      prId: pr.id,
      version: 2,
      body: "wrong version",
      replyTo: oldComment.id,
    }),
    "REPLY_NOT_FOUND",
  );
  rejected(await f.execute("approve", v1, "gui"), "VERSION_CHANGED");
  rejected(await f.execute("pr_merge", mergeTarget(v1)), "VERSION_CHANGED");
  value(await f.execute("approve", v2, "gui"));
  value(await f.execute("revoke", v2, "gui"));
  rejected(await f.execute("pr_merge", mergeTarget(v2)), "APPROVAL_REQUIRED");
  value(await f.execute("approve", v2, "gui"));

  const dirty = path.join(f.root, "base.txt");
  assert.equal(
    value<"pr_get">(await f.execute("pr_get", { prId: pr.id }, "gui"))
      .mergeAvailability?.state,
    "ready",
  );
  await writeFile(dirty, "unsaved edit\n");
  rejected(
    await f.execute("pr_merge", mergeTarget(v2)),
    "WORKTREE_DIRTY",
    "unknown",
  );
  assert.equal(
    value<"pr_get">(await f.execute("pr_get", { prId: pr.id }, "gui"))
      .mergeAvailability?.state,
    "dirty",
  );
  assert.equal(await readFile(dirty, "utf8"), "unsaved edit\n");
  git(f.root, "add", "base.txt");
  rejected(
    await f.execute("pr_merge", mergeTarget(v2)),
    "WORKTREE_DIRTY",
    "unknown",
  );
  assert.equal(git(f.root, "show", ":base.txt"), "unsaved edit");
  await writeFile(dirty, "base\n");
  git(f.root, "add", "base.txt");
  const missing = path.join(f.root, "old name.txt");
  const contents = await readFile(missing);
  const index = await readFile(path.join(f.root, ".git", "index"));
  await rm(missing);
  rejected(
    await f.execute("pr_merge", mergeTarget(v2)),
    "WORKTREE_DIRTY",
    "unknown",
  );
  await assert.rejects(readFile(missing), { code: "ENOENT" });
  assert.deepEqual(await readFile(path.join(f.root, ".git", "index")), index);
  assert.equal(git(f.root, "rev-parse", "HEAD"), target);
  await writeFile(missing, contents);
  const indexLock = path.join(f.root, ".git", "index.lock");
  await writeFile(indexLock, "another Git command");
  rejected(await f.execute("pr_merge", mergeTarget(v2)), "WORKTREE_BUSY");
  assert.equal(await readFile(indexLock, "utf8"), "another Git command");
  assert.equal(git(f.root, "rev-parse", "HEAD"), target);
  await rm(indexLock);

  // 衝突する未追跡ファイルは Git に拒否させ、無関係な未追跡の作業は維持する。
  const untracked = path.join(f.root, "l.txt");
  await writeFile(untracked, "untracked user content\n");
  rejected(
    await f.execute("pr_merge", mergeTarget(v2)),
    "GIT_FAILED",
    "unknown",
  );
  assert.equal(await readFile(untracked, "utf8"), "untracked user content\n");
  assert.equal(git(f.root, "rev-parse", "HEAD"), target);
  await rm(untracked);
  await writeFile(path.join(f.root, "scratch.txt"), "unrelated draft\n");
  // 対策がなければ、Git は明示的に要求した `ort` より先にこの戦略を試す。
  git(f.root, "config", "branch.main.mergeOptions", "-s ours");

  // ソースが進んだことを検出しても、明示した固定 head を新しい先端で置き換えない。
  await writeFile(path.join(f.source, "not-submitted.txt"), "moving branch\n");
  git(f.source, "add", "not-submitted.txt");
  git(f.source, "commit", "-qm", "not part of this PR version");
  rejected(await f.execute("pr_merge", mergeTarget(v2)), "SOURCE_CHANGED");
  const resubmitted = value<"pr_submit">(
    await f.execute("pr_submit", {
      prId: pr.id,
      expectedVersion: 2,
      headCommit: f.head,
    }),
  );
  const v3 = tuple(pr.id, resubmitted.versions[2]);
  value(await f.execute("approve", v3, "gui"));
  const merged = value<"pr_merge">(
    await f.execute("pr_merge", mergeTarget(v3)),
  );
  assert.equal(merged.state, "merged");
  assert.equal(git(f.root, "rev-parse", "HEAD"), merged.mergedCommit);
  assert.equal(
    git(f.root, "show", "-s", "--format=%P", "HEAD"),
    `${target} ${f.head}`,
  );
  assert.equal(git(f.root, "status", "--porcelain"), "?? scratch.txt");
  assert.equal(
    await readFile(path.join(f.root, "scratch.txt"), "utf8"),
    "unrelated draft\n",
  );
  assert.equal(
    await readFile(path.join(f.root, "l.txt"), "utf8"),
    "other file\n",
  );
  await assert.rejects(readFile(path.join(f.root, "not-submitted.txt")), {
    code: "ENOENT",
  });
  await f.restart();
  assert.equal(
    value<"pr_get">(await f.execute("pr_get", { prId: pr.id })).mergedCommit,
    merged.mergedCommit,
  );
});

/** 照合済みの GUI 承認があれば、Git が選んだプログラムを実行でき、使われない設定を理由に拒否しない。 */
test("Local PR uses the checkout's Git driver and filter only after approval", async (t) => {
  const f = await fixture(t, { conflict: true });
  const target = git(f.root, "rev-parse", "HEAD");
  const driverLog = path.join(f.root, "driver-ran.txt");
  const filterLog = path.join(f.root, "filter-ran.txt");
  const unusedLog = path.join(f.root, "unused-program-ran.txt");
  await writeFile(
    path.join(f.root, ".git", "info", "attributes"),
    "base.txt merge=fixture\nl.txt filter=fixture\n",
  );
  git(
    f.root,
    "config",
    "merge.fixture.driver",
    "echo driver > driver-ran.txt; cp -- %B %A",
  );
  git(f.root, "config", "filter.fixture.clean", "cat");
  git(
    f.root,
    "config",
    "filter.fixture.smudge",
    "echo filter > filter-ran.txt; cat",
  );
  git(f.root, "config", "filter.fixture.required", "true");
  git(
    f.root,
    "config",
    "merge.unused.driver",
    "echo unused > unused-program-ran.txt",
  );
  git(
    f.root,
    "config",
    "filter.unused.smudge",
    "echo unused > unused-program-ran.txt; cat",
  );
  const pr = await f.create();
  const approved = tuple(pr.id, pr.versions[0]);

  // エージェントは自ら承認できず、GUI 承認より前に選択されたプログラムを実行させることもできない。
  assert.equal(pr.review?.state, "prediction-unavailable");
  rejected(await f.execute("approve", approved, "agent"), "GUI_REQUIRED");
  rejected(
    await f.execute("pr_merge", mergeTarget(approved), "agent"),
    "APPROVAL_REQUIRED",
  );
  assert.equal(git(f.root, "rev-parse", "HEAD"), target);
  for (const file of [driverLog, filterLog, unusedLog])
    await assert.rejects(readFile(file), { code: "ENOENT" });
  value(await f.execute("approve", approved, "gui"));
  for (const file of [driverLog, filterLog])
    await assert.rejects(readFile(file), { code: "ENOENT" });

  const merged = value<"pr_merge">(
    await f.execute("pr_merge", mergeTarget(approved), "agent"),
  );
  assert.equal(merged.state, "merged");
  assert.equal(merged.mergedCommit, git(f.root, "rev-parse", "HEAD"));
  assert.equal(
    git(f.root, "show", "-s", "--format=%P", "HEAD"),
    `${target} ${f.head}`,
  );
  assert.equal(git(f.root, "show", "HEAD:base.txt"), "source");
  assert.equal(
    await readFile(path.join(f.root, "l.txt"), "utf8"),
    "other file\n",
  );
  assert.match(await readFile(driverLog, "utf8"), /^driver\r?\n$/u);
  assert.match(await readFile(filterLog, "utf8"), /^filter\r?\n$/u);
  await assert.rejects(readFile(unusedLog), { code: "ENOENT" });
  await f.restart();
  assert.equal(
    value<"pr_get">(await f.execute("pr_get", { prId: pr.id })).mergedCommit,
    merged.mergedCommit,
  );
});

/** Git がマージを開始しなくても、worktree の検査中に clean フィルターが動く場合がある。 */
test("Local PR reports possible filter effects when the target checkout is dirty", async (t) => {
  const f = await fixture(t);
  await writeFile(
    path.join(f.root, ".git", "info", "attributes"),
    "base.txt filter=fixture\n",
  );
  git(
    f.root,
    "config",
    "filter.fixture.clean",
    "echo filter-ran > deleted.txt; cat",
  );
  const pr = await f.create();
  const approved = tuple(pr.id, pr.versions[0]);
  const read = { prId: pr.id };
  assert.equal(
    value<"pr_get">(await f.execute("pr_get", read, "gui")).mergeAvailability
      ?.state,
    "ready",
  );
  await writeFile(path.join(f.root, "base.txt"), "edit\n");
  rejected(
    await f.execute("pr_merge", mergeTarget(approved)),
    "APPROVAL_REQUIRED",
  );
  assert.equal(
    await readFile(path.join(f.root, "deleted.txt"), "utf8"),
    "remove me\n",
  );

  value(await f.execute("approve", approved, "gui"));
  assert.equal(
    value<"pr_get">(await f.execute("pr_get", read, "gui")).mergeAvailability
      ?.state,
    "unavailable",
  );
  assert.equal(
    await readFile(path.join(f.root, "deleted.txt"), "utf8"),
    "remove me\n",
  );
  rejected(
    await f.execute("pr_merge", mergeTarget(approved)),
    "WORKTREE_DIRTY",
    "unknown",
  );
  assert.equal(git(f.root, "rev-parse", "HEAD"), f.base);
  assert.equal(git(f.root, "show", ":deleted.txt"), "remove me");
  assert.equal(await readFile(path.join(f.root, "base.txt"), "utf8"), "edit\n");
  assert.match(
    await readFile(path.join(f.root, "deleted.txt"), "utf8"),
    /^filter-ran\r?\n$/u,
  );
  assert.equal(
    value<"pr_get">(await f.execute("pr_get", { prId: pr.id })).state,
    "open",
  );
});

/** 未チェックアウトの対象に通常のマージを行い、既存の他のチェックアウトを変更しない。 */
test("Local PR merges an unchecked-out target without changing existing worktrees", async (t) => {
  const f = await fixture(t, { detachedTarget: true });
  const pr = await f.create();
  await writeFile(path.join(f.root, "base.txt"), "unrelated work\n");
  const approved = tuple(pr.id, pr.versions[0]);
  const worktrees = git(f.root, "worktree", "list", "--porcelain");
  assert.deepEqual(
    value<"pr_get">(await f.execute("pr_get", { prId: pr.id }, "gui"))
      .mergeAvailability,
    { state: "ready" },
  );
  assert.equal(git(f.root, "worktree", "list", "--porcelain"), worktrees);
  value(await f.execute("approve", approved, "gui"));
  const workspace = await resolveGitRepository(f.root);
  const merged = value<"pr_merge">(
    await f.service.execute(
      workspace,
      actor,
      "agent",
      "pr_merge",
      mergeTarget(approved),
    ),
  );
  assert.equal(
    git(f.root, "rev-parse", "refs/heads/main"),
    merged.mergedCommit,
  );
  assert.equal(git(f.source, "rev-parse", "HEAD"), f.head);
  assert.equal(git(f.root, "worktree", "list", "--porcelain"), worktrees);
  assert.equal(
    git(f.root, "show", "-s", "--format=%P", "main"),
    `${f.base} ${f.head}`,
  );
  assert.equal(git(f.root, "symbolic-ref", "HEAD"), "refs/heads/parking");
  assert.equal(git(f.root, "rev-parse", "HEAD"), f.base);
  assert.equal(
    await readFile(path.join(f.root, "base.txt"), "utf8"),
    "unrelated work\n",
  );
});

/** Git はブランチ名の `=` を許容する。この場合も `branch.mergeOptions` ではなく通常の戦略を使う必要がある。 */
test("Local PR applies the submitted files to a branch whose name contains equals", async (t) => {
  const f = await fixture(t);
  const branch = "release=stable";
  git(f.root, "branch", "-m", branch);
  git(f.root, "config", `branch.${branch}.mergeOptions`, "-s ours");
  const pr = value<"pr_create">(
    await f.execute("pr_create", {
      title: "Release",
      targetBranch: `refs/heads/${branch}`,
      headCommit: f.head,
    }),
  );
  const approved = tuple(pr.id, pr.versions[0]);
  value(await f.execute("approve", approved, "gui"));
  const merged = value<"pr_merge">(
    await f.execute("pr_merge", mergeTarget(approved)),
  );
  assert.equal(merged.state, "merged");
  assert.equal(
    git(f.root, "show", "-s", "--format=%P", "HEAD"),
    `${f.base} ${f.head}`,
  );
  assert.equal(
    await readFile(path.join(f.root, "l.txt"), "utf8"),
    "other file\n",
  );
  assert.equal(
    git(f.root, "config", `branch.${branch}.mergeOptions`),
    "-s ours",
  );
});

/** PR をマージ済みにせず、Git の競合をユーザーが解消できるよう残す。 */
test("Local PR reports conflicts in the newly created worktree until they are resolved or aborted", async (t) => {
  const conflictNotices: LocalPrReviewNotice[] = [];
  const f = await fixture(t, {
    conflict: true,
    detachedTarget: true,
    /** 実マージで新しく発生した競合と、既存状態の再取得を区別する。 */
    notifyReview: async (_recipient, notice) => {
      if (notice.changes.includes("merge-conflict"))
        conflictNotices.push(notice);
    },
  });
  git(f.root, "config", "merge.renormalize", "true");
  const pr = await f.create();
  const approved = tuple(pr.id, pr.versions[0]);
  value(await f.execute("approve", approved, "gui"));
  rejected(
    await f.execute("pr_merge", mergeTarget(approved)),
    "MERGE_CONFLICT",
    "unknown",
  );
  const reopened = value<"pr_get">(
    await f.execute("pr_get", { prId: pr.id }, "gui"),
  );
  assert.deepEqual(reopened.approval, {
    ...approved,
    approvedAt: reopened.approval?.approvedAt,
  });
  assert.equal(reopened.mergeAvailability?.state, "conflict");
  const checkout = reopened.mergeAvailability?.worktreePath;
  assert.ok(checkout && checkout !== f.root && checkout !== f.source);
  assert.equal(git(checkout, "rev-parse", "HEAD"), approved.targetCommit);
  assert.equal(git(checkout, "rev-parse", "MERGE_HEAD"), f.head);
  assert.match(git(checkout, "status", "--porcelain"), /UU base\.txt/u);
  assert.match(
    await readFile(path.join(checkout, "base.txt"), "utf8"),
    /<<<<<<< HEAD\ntarget\n=======\nsource\n>>>>>>>/u,
  );
  rejected(await f.execute("pr_merge", mergeTarget(approved)), "WORKTREE_BUSY");
  assert.deepEqual(
    conflictNotices.map(({ prId }) => prId),
    [pr.id],
  );
  await writeFile(path.join(checkout, "base.txt"), "resolved\n");
  git(checkout, "add", "base.txt");
  assert.equal(
    value<"pr_get">(await f.execute("pr_get", { prId: pr.id }, "gui"))
      .mergeAvailability?.state,
    "merge-in-progress",
  );
  git(checkout, "merge", "--abort");
  assert.equal(
    value<"pr_get">(await f.execute("pr_get", { prId: pr.id }, "gui"))
      .mergeAvailability?.state,
    "ready",
  );
  // rebase で HEAD が一時的に外れても同じ対象の作業を発見できる。
  assert.throws(() => git(checkout, "rebase", "topic"));
  assert.deepEqual(
    value<"pr_get">(await f.execute("pr_get", { prId: pr.id }, "gui"))
      .mergeAvailability,
    { state: "conflict", worktreePath: checkout },
  );
  git(checkout, "rebase", "--abort");
});

/** ネイティブ Git が何もしなかった場合は、必要なマージコミットを作成したことにならない。 */
test("Local PR reports that an already-included submission did not produce a merge commit", async (t) => {
  const f = await fixture(t);
  const pr = await f.create();
  const approved = tuple(pr.id, pr.versions[0]);
  value(await f.execute("approve", approved, "gui"));
  git(f.root, "merge", "--no-ff", "--no-edit", f.head);
  const target = git(f.root, "rev-parse", "HEAD");
  assert.notEqual(target, f.head);
  git(f.source, "switch", "--detach", f.head);
  git(f.root, "branch", "-D", "topic");
  rejected(
    await f.execute("pr_merge", mergeTarget(approved)),
    "ALREADY_UP_TO_DATE",
  );
  assert.equal(git(f.root, "rev-parse", "HEAD"), target);
  const current = value<"pr_get">(await f.execute("pr_get", { prId: pr.id }));
  assert.equal(current.state, "open");
  assert.equal(current.review?.state, "already-included");
  assert.equal(current.review?.approved, false);
});

/** チェックアウト後に実際の Git エラーで ref の確定が中断した場合は、成功を報告せず、無条件のロールバックも行わない。 */
test("Local PR preserves the observed worktree and reports unknown when Git cannot commit the ref", async (t) => {
  const f = await fixture(t);
  const pr = await f.create();
  const approved = tuple(pr.id, pr.versions[0]);
  value(await f.execute("approve", approved, "gui"));
  const reflog = path.join(f.root, ".git", "logs", "refs", "heads", "main");
  await rename(reflog, reflog + ".saved");
  await mkdir(reflog);
  await writeFile(path.join(reflog, "blocker"), "occupied\n");
  f.changeEvents.length = 0;
  rejected(
    await f.execute("pr_merge", mergeTarget(approved)),
    "MERGE_EFFECT_UNKNOWN",
    "unknown",
  );
  assert.equal(git(f.root, "rev-parse", "HEAD"), f.base);
  assert.equal(git(f.root, "rev-parse", "MERGE_HEAD"), f.head);
  assert.match(git(f.root, "diff", "--cached", "--name-only"), /^l\.txt$/mu);
  assert.equal(
    await readFile(path.join(f.root, "l.txt"), "utf8"),
    "other file\n",
  );
  assert.equal(
    await readFile(path.join(reflog, "blocker"), "utf8"),
    "occupied\n",
  );
  assert.equal(
    value<"pr_get">(await f.execute("pr_get", { prId: pr.id }, "gui"))
      .mergeAvailability?.state,
    "merge-in-progress",
  );
  assert.deepEqual(f.invalidated, [pr.id]);
  assert.deepEqual(f.changeEvents, [{ kind: "invalidated" }]);
});

/** Git の ref は先に確定する。元の Turn が削除されても PR は Merged になり、残っていればリンクも保存される。 */
test("Local PR records a completed Git merge even when its source turn is deleted", async (t) => {
  for (const deleteSource of [false, true]) {
    const f = await fixture(t);
    const { target, turn } = await startChatTurn(f);
    const pr = await f.create();
    const sibling = await f.create("Open on the same target");
    const approved = tuple(pr.id, pr.versions[0]);
    value(await f.execute("approve", approved, "gui"));
    f.overrideSave((save) => {
      /** Git が終わり、PR の最終保存へ入る境界で元の Turn を終了・削除する。 */
      return async (...args) => {
        const ref = git(f.root, "rev-parse", "refs/heads/main");
        assert.notEqual(ref, f.base);
        assert.equal(args[2].summary.mergedCommit, ref);
        await f.stores.turn.updateSessionTurn(turn.id, {
          ...turn,
          phase: "canceled",
        });
        if (deleteSource) {
          await f.stores.session.deleteSession(target.sessionId);
          assert.equal(
            await f.stores.turn.getLatestSessionTurn(target.sessionId),
            null,
          );
        }
        return save(...args);
      };
    });

    const merged = value<"pr_merge">(
      await f.service.execute(
        f.repository,
        target,
        "agent",
        "pr_merge",
        mergeTarget(approved),
        String(turn.id),
      ),
    );
    const ref = git(f.root, "rev-parse", "refs/heads/main");
    assert.equal(merged.state, "merged");
    assert.equal(merged.mergedCommit, ref);
    const persisted = value<"pr_get">(
      await f.execute("pr_get", { prId: pr.id }),
    );
    assert.equal(persisted.state, "merged");
    assert.equal(persisted.mergedCommit, ref);
    const shown = value<"pr_list">(await f.execute("pr_list", {}, "gui"));
    assert.equal(
      shown.entries.find((entry) => entry.id === sibling.id)?.review?.state,
      "already-included",
    );
    const links = await f.stores.localPr.readLocalPrChatLinks({
      target,
      messageSeqs: [0],
    });
    assert.deepEqual(
      links.map(({ prId, action, turnId }) => ({ prId, action, turnId })),
      deleteSource
        ? []
        : [{ prId: pr.id, action: "merged", turnId: String(turn.id) }],
    );
  }
});

/** ref の確定後に保存が切断された場合、結果を確かめずに再試行したり、副作用のない拒否として報告したりしない。 */
test("Local PR reports an uncertain overall effect when Git succeeds but review persistence does not", async (t) => {
  const f = await fixture(t);
  const pr = await f.create();
  const approved = tuple(pr.id, pr.versions[0]);
  value(await f.execute("approve", approved, "gui"));
  f.changeEvents.length = 0;
  f.overrideSave(() => {
    /** Git の ref が更新された後で、レビュー結果の保存だけを失敗させる。 */
    return async () => {
      throw new Error("test store disconnect");
    };
  });
  rejected(
    await f.execute("pr_merge", mergeTarget(approved)),
    "MERGE_EFFECT_UNKNOWN",
    "unknown",
  );
  const branch = git(f.root, "rev-parse", "HEAD");
  assert.notEqual(branch, f.base);
  assert.equal(git(f.root, "status", "--porcelain"), "");
  f.overrideSave(undefined);
  const observed = value<"pr_get">(
    await f.execute("pr_get", { prId: pr.id }, "gui"),
  );
  assert.equal(observed.state, "open");
  assert.equal(observed.currentTargetCommit, branch);
  assert.equal(observed.review?.state, "already-included");
  assert.deepEqual(f.invalidated, [pr.id]);
  assert.deepEqual(f.changeEvents, [{ kind: "invalidated" }]);
  rejected(
    await f.execute("pr_merge", mergeTarget(approved)),
    "ALREADY_UP_TO_DATE",
  );
});

/** Open な PR なら任意の実在ローカルブランチへ宛先変更でき、履歴保持・承認取り直し・親再判定・拒否条件・新宛先への統合を満たす。 */
test("Local PR retargets any open PR to an existing local branch with history, approval reset, parent re-evaluation, guards, and merge", async (t) => {
  const notices: LocalPrReviewNotice[] = [];
  const f = await fixture(t, {
    /** 宛先変更の通知イベントだけを記録する。 */
    notifyReview: async (_, notice) => {
      notices.push(notice);
    },
  });
  git(f.root, "branch", "release", f.base);
  const releaseBase = git(f.root, "rev-parse", "refs/heads/release");
  const pr = await f.create("General retarget");
  const comment = value<"pr_comment">(
    await f.execute("pr_comment", {
      prId: pr.id,
      version: 1,
      body: "Comment before retarget",
    }),
  );
  const draft = value<"save_draft">(
    await f.execute(
      "save_draft",
      { prId: pr.id, version: 1, body: "Draft before retarget" },
      "gui",
    ),
  );
  const v1Diff = value<"pr_diff">(
    await f.execute("pr_diff", { prId: pr.id, version: 1, mode: "full" }),
  );
  const v1Approval = tuple(pr.id, pr.versions[0]);
  value(await f.execute("approve", v1Approval, "gui"));
  git(f.source, "commit", "--allow-empty", "-qm", "Unreviewed source advance");
  const advancedSource = git(f.source, "rev-parse", "HEAD");
  notices.length = 0;

  // 旧宛先と同じコミットを指す別ブランチへ、同一 head で宛先変更できる。
  const retargeted = value<"pr_submit">(
    await f.execute(
      "pr_submit",
      {
        prId: pr.id,
        expectedVersion: 1,
        headCommit: pr.versions[0].headCommit,
        targetBranch: "refs/heads/release",
        expectedTargetCommit: releaseBase,
      },
      "gui",
    ),
  );
  assert.equal(retargeted.targetBranch, "refs/heads/release");
  assert.equal(retargeted.latestVersion, 2);
  assert.equal(retargeted.versions[0].targetBranch, "refs/heads/main");
  assert.equal(retargeted.versions[1].targetBranch, "refs/heads/release");
  assert.equal(retargeted.versions[1].headCommit, pr.versions[0].headCommit);
  assert.equal(retargeted.review?.sourceCommit, advancedSource);
  assert.equal(retargeted.approval, null);
  assert.equal(retargeted.review?.approved, false);
  assert.equal(retargeted.review?.state, "reviewable");
  assert.deepEqual(
    retargeted.comments.map(({ id }) => id),
    [comment.id, draft.id],
  );
  assert.deepEqual(
    value<"pr_diff">(
      await f.execute("pr_diff", { prId: pr.id, version: 1, mode: "full" }),
    ),
    v1Diff,
  );
  rejected(
    await f.execute("pr_merge", { prId: pr.id, version: 2 }),
    "APPROVAL_REQUIRED",
  );

  // 拒否条件: 存在しないブランチ・不正な ref・シンボリック ref・古い版・先端移動・共通祖先なし。
  rejected(
    await f.execute("pr_submit", {
      prId: pr.id,
      expectedVersion: 2,
      headCommit: pr.versions[0].headCommit,
      targetBranch: "refs/heads/does-not-exist",
    }),
    "BRANCH_NOT_FOUND",
  );
  rejected(
    await f.execute("pr_submit", {
      prId: pr.id,
      expectedVersion: 2,
      headCommit: pr.versions[0].headCommit,
      targetBranch: "refs/heads/bad..ref",
    }),
    "INVALID_BRANCH",
  );
  git(f.root, "symbolic-ref", "refs/heads/sym-release", "refs/heads/release");
  rejected(
    await f.execute("pr_submit", {
      prId: pr.id,
      expectedVersion: 2,
      headCommit: pr.versions[0].headCommit,
      targetBranch: "refs/heads/sym-release",
    }),
    "INVALID_BRANCH",
  );
  rejected(
    await f.execute("pr_submit", {
      prId: pr.id,
      expectedVersion: 1,
      headCommit: pr.versions[0].headCommit,
      targetBranch: "refs/heads/main",
    }),
    "VERSION_CHANGED",
  );
  rejected(
    await f.execute("pr_submit", {
      prId: pr.id,
      expectedVersion: 2,
      headCommit: pr.versions[0].headCommit,
      targetBranch: "refs/heads/main",
      expectedTargetCommit: "0".repeat(40),
    }),
    "TARGET_CHANGED",
  );
  const orphanTree = git(f.root, "rev-parse", "HEAD^{tree}");
  const orphanCommit = git(
    f.root,
    "commit-tree",
    orphanTree,
    "-m",
    "Orphan root",
  );
  git(f.root, "branch", "orphan-branch", orphanCommit);
  rejected(
    await f.execute("pr_submit", {
      prId: pr.id,
      expectedVersion: 2,
      headCommit: pr.versions[0].headCommit,
      targetBranch: "refs/heads/orphan-branch",
    }),
    "NO_MERGE_BASE",
  );

  // 新宛先と競合する場合は承認・統合を保護し、非競合宛先へ戻して承認取り直し後に統合できる。
  git(f.source, "switch", "-qc", "conflict-target", f.base);
  await writeFile(path.join(f.source, "deleted.txt"), "conflicting target\n");
  git(f.source, "add", "deleted.txt");
  git(f.source, "commit", "-qm", "Conflict on target");
  const conflictTargetHead = git(f.source, "rev-parse", "HEAD");
  git(f.source, "switch", "-q", "topic");
  const conflicted = value<"pr_submit">(
    await f.execute("pr_submit", {
      prId: pr.id,
      expectedVersion: 2,
      headCommit: pr.versions[0].headCommit,
      targetBranch: "refs/heads/conflict-target",
      expectedTargetCommit: conflictTargetHead,
    }),
  );
  assert.equal(conflicted.review?.state, "merge-conflict");
  assert.equal(conflicted.review?.approvalTarget, null);
  assert.deepEqual(notices.at(-1)?.changes, [
    "target-changed",
    "merge-conflict",
  ]);
  rejected(
    await f.execute("approve", tuple(pr.id, conflicted.versions[2]), "gui"),
    "MERGE_CONFLICT",
  );
  rejected(
    await f.execute("pr_merge", { prId: pr.id, version: 3 }),
    "MERGE_CONFLICT",
  );

  // 現 target が消失した状態でも、別の実在ローカルブランチへ宛先変更して承認・統合できる。
  git(f.root, "branch", "-D", "conflict-target");
  const missingTarget = value<"pr_get">(
    await f.execute("pr_get", { prId: pr.id }),
  );
  assert.equal(missingTarget.review?.state, "target-missing");
  const recovered = value<"pr_submit">(
    await f.execute("pr_submit", {
      prId: pr.id,
      expectedVersion: 3,
      headCommit: pr.versions[0].headCommit,
      targetBranch: "refs/heads/release",
      expectedTargetCommit: releaseBase,
    }),
  );
  assert.equal(recovered.review?.state, "reviewable");
  const v4Approval = recovered.review!.approvalTarget!;
  value(await f.execute("approve", v4Approval, "gui"));
  const merged = value<"pr_merge">(
    await f.execute("pr_merge", mergeTarget(v4Approval)),
  );
  assert.equal(merged.state, "merged");
  assert.equal(
    git(f.root, "rev-parse", "refs/heads/release"),
    merged.mergedCommit,
  );
  assert.equal(git(f.root, "rev-parse", "refs/heads/main"), f.base);
  rejected(
    await f.execute("pr_submit", {
      prId: pr.id,
      expectedVersion: 4,
      headCommit: pr.versions[0].headCommit,
      targetBranch: "refs/heads/main",
    }),
    "PR_NOT_OPEN",
  );
});

/** 親マージ前の宛先変更でも旧親を引き継がず、新親なし・別親・曖昧・循環時の子側観測を再判定する。 */
test("Local PR re-evaluates stack parents and child observations across arbitrary retargets", async (t) => {
  const f = await fixture(t);
  git(f.root, "branch", "release", f.base);
  git(f.source, "switch", "-qc", "parent-a", f.base);
  await writeFile(path.join(f.source, "pa.txt"), "parent a\n");
  git(f.source, "add", "pa.txt");
  git(f.source, "commit", "-qm", "parent a");
  const parentAHead = git(f.source, "rev-parse", "HEAD");
  git(f.source, "switch", "-qc", "parent-b", f.base);
  await writeFile(path.join(f.source, "pb.txt"), "parent b\n");
  git(f.source, "add", "pb.txt");
  git(f.source, "commit", "-qm", "parent b");
  const parentBHead = git(f.source, "rev-parse", "HEAD");
  git(f.source, "switch", "-qc", "parent-dup", f.base);
  await writeFile(path.join(f.source, "pd.txt"), "parent dup\n");
  git(f.source, "add", "pd.txt");
  git(f.source, "commit", "-qm", "parent dup");
  const parentDupHead = git(f.source, "rev-parse", "HEAD");
  git(f.source, "switch", "-qc", "child-x", "parent-a");
  await writeFile(path.join(f.source, "cx.txt"), "child x\n");
  git(f.source, "add", "cx.txt");
  git(f.source, "commit", "-qm", "child x");
  const childXHead = git(f.source, "rev-parse", "HEAD");
  git(f.source, "switch", "-qc", "grandchild-y", "child-x");
  await writeFile(path.join(f.source, "gy.txt"), "grandchild y\n");
  git(f.source, "add", "gy.txt");
  git(f.source, "commit", "-qm", "grandchild y");
  const grandChildYHead = git(f.source, "rev-parse", "HEAD");

  const parentA = value<"pr_create">(
    await f.execute("pr_create", {
      title: "Parent A",
      sourceBranch: "refs/heads/parent-a",
      targetBranch: "refs/heads/main",
      headCommit: parentAHead,
    }),
  );
  const parentB = value<"pr_create">(
    await f.execute("pr_create", {
      title: "Parent B",
      sourceBranch: "refs/heads/parent-b",
      targetBranch: "refs/heads/main",
      headCommit: parentBHead,
    }),
  );
  for (const title of ["Dup 1", "Dup 2"]) {
    value<"pr_create">(
      await f.execute("pr_create", {
        title,
        sourceBranch: "refs/heads/parent-dup",
        targetBranch: "refs/heads/main",
        headCommit: parentDupHead,
      }),
    );
  }
  const childX = value<"pr_create">(
    await f.execute("pr_create", {
      title: "Child X",
      sourceBranch: "refs/heads/child-x",
      targetBranch: "refs/heads/parent-a",
      headCommit: childXHead,
    }),
  );
  const grandChildY = value<"pr_create">(
    await f.execute("pr_create", {
      title: "Grandchild Y",
      sourceBranch: "refs/heads/grandchild-y",
      targetBranch: "refs/heads/child-x",
      headCommit: grandChildYHead,
    }),
  );
  assert.equal(childX.review?.state, "parent-pending");
  assert.equal(childX.review?.parent?.prId, parentA.id);
  assert.equal(grandChildY.review?.state, "parent-pending");
  assert.equal(grandChildY.review?.parent?.prId, childX.id);

  // 1. 親マージ前に新親なしのブランチへ retarget: 旧親 parentA を引き継がない。
  const noParent = value<"pr_submit">(
    await f.execute("pr_submit", {
      prId: childX.id,
      expectedVersion: 1,
      headCommit: childXHead,
      targetBranch: "refs/heads/release",
    }),
  );
  assert.equal(noParent.review?.state, "reviewable");
  assert.equal(noParent.review?.parent, undefined);
  assert.equal(noParent.versions[1].parentPrId, undefined);
  // 子側 grandchildY の観測キャッシュも新しい親 targetBranch (release) へ更新される。
  const listedAfterNoParent = value<"pr_list">(
    await f.execute("pr_list", {}, "gui"),
  ).entries;
  assert.equal(
    listedAfterNoParent.find(({ id }) => id === grandChildY.id)?.review?.parent
      ?.targetBranch,
    "refs/heads/release",
  );

  // 2. 別親 parentB へ retarget: 新親が parentB になる。
  const otherParent = value<"pr_submit">(
    await f.execute("pr_submit", {
      prId: childX.id,
      expectedVersion: 2,
      headCommit: childXHead,
      targetBranch: "refs/heads/parent-b",
    }),
  );
  assert.equal(otherParent.review?.state, "parent-pending");
  assert.equal(otherParent.review?.parent?.prId, parentB.id);
  assert.equal(otherParent.versions[2].parentPrId, parentB.id);

  // 3. 複数親候補がある曖昧ブランチへ retarget: parent-ambiguous で承認・統合保護。
  const ambiguous = value<"pr_submit">(
    await f.execute("pr_submit", {
      prId: childX.id,
      expectedVersion: 3,
      headCommit: childXHead,
      targetBranch: "refs/heads/parent-dup",
    }),
  );
  assert.equal(ambiguous.review?.state, "parent-ambiguous");
  assert.equal(ambiguous.review?.approvalTarget, null);
  assert.equal(ambiguous.versions[3].parentPrId, undefined);
  rejected(
    await f.execute("approve", tuple(childX.id, ambiguous.versions[3]), "gui"),
    "STACK_TARGET_REQUIRED",
  );
  rejected(
    await f.execute("pr_merge", { prId: childX.id, version: 4 }),
    "STACK_TARGET_REQUIRED",
  );

  // 4. 循環スタックを作る retarget: 自身と子孫 (grandchildY) の両方が parent-ambiguous になる。
  const cycled = value<"pr_submit">(
    await f.execute("pr_submit", {
      prId: childX.id,
      expectedVersion: 4,
      headCommit: childXHead,
      targetBranch: "refs/heads/grandchild-y",
    }),
  );
  assert.equal(cycled.review?.state, "parent-ambiguous");
  assert.equal(cycled.review?.approvalTarget, null);
  const listedCycled = value<"pr_list">(
    await f.execute("pr_list", {}, "gui"),
  ).entries;
  assert.equal(
    listedCycled.find(({ id }) => id === grandChildY.id)?.review?.state,
    "parent-ambiguous",
  );
  rejected(
    await f.execute("pr_merge", { prId: grandChildY.id, version: 1 }),
    "STACK_TARGET_REQUIRED",
  );

  // 循環を解消すると子孫も parent-pending に復帰する。
  const uncycled = value<"pr_submit">(
    await f.execute("pr_submit", {
      prId: childX.id,
      expectedVersion: 5,
      headCommit: childXHead,
      targetBranch: "refs/heads/release",
    }),
  );
  assert.equal(uncycled.review?.state, "reviewable");
  const listedUncycled = value<"pr_list">(
    await f.execute("pr_list", {}, "gui"),
  ).entries;
  assert.equal(
    listedUncycled.find(({ id }) => id === grandChildY.id)?.review?.state,
    "parent-pending",
  );

  // 比較元 sourceBranch が消失した場合は BRANCH_NOT_FOUND で拒否される。
  git(f.source, "switch", "-q", "release");
  git(f.root, "branch", "-D", "child-x");
  rejected(
    await f.execute("pr_submit", {
      prId: childX.id,
      expectedVersion: 6,
      headCommit: childXHead,
      targetBranch: "refs/heads/main",
    }),
    "BRANCH_NOT_FOUND",
  );

  // マージ済み PR を経由して循環が発生した場合も、その下の Open 子孫の観測キャッシュを parent-ambiguous へ更新する。
  git(f.source, "switch", "-qc", "merged-parent", f.base);
  await writeFile(path.join(f.source, "mp.txt"), "merged parent\n");
  git(f.source, "add", "mp.txt");
  git(f.source, "commit", "-qm", "merged parent");
  const mergedParentHead = git(f.source, "rev-parse", "HEAD");
  git(f.source, "switch", "-qc", "merged-child", "merged-parent");
  await writeFile(path.join(f.source, "mc.txt"), "merged child\n");
  git(f.source, "add", "mc.txt");
  git(f.source, "commit", "-qm", "merged child");
  const mergedChildHead = git(f.source, "rev-parse", "HEAD");
  const mergedParent = value<"pr_create">(
    await f.execute("pr_create", {
      title: "Merged Parent",
      sourceBranch: "refs/heads/merged-parent",
      targetBranch: "refs/heads/main",
      headCommit: mergedParentHead,
    }),
  );
  const mergedChild = value<"pr_create">(
    await f.execute("pr_create", {
      title: "Child of Merged Parent",
      sourceBranch: "refs/heads/merged-child",
      targetBranch: "refs/heads/merged-parent",
      headCommit: mergedChildHead,
    }),
  );
  const mainBeforeMerge = git(f.root, "rev-parse", "refs/heads/main");
  const mpApproval = mergedParent.review!.approvalTarget!;
  value(await f.execute("approve", mpApproval, "gui"));
  value(await f.execute("pr_merge", mergeTarget(mpApproval)));
  assert.equal(
    value<"pr_list">(await f.execute("pr_list", {}, "gui")).entries.find(
      ({ id }) => id === mergedChild.id,
    )?.review?.state,
    "parent-merged",
  );
  const mainPr = value<"pr_create">(
    await f.execute("pr_create", {
      title: "Main PR",
      sourceBranch: "refs/heads/main",
      targetBranch: "refs/heads/release",
      headCommit: mainBeforeMerge,
    }),
  );
  const mainCycled = value<"pr_submit">(
    await f.execute("pr_submit", {
      prId: mainPr.id,
      expectedVersion: 1,
      headCommit: mainBeforeMerge,
      targetBranch: "refs/heads/merged-parent",
    }),
  );
  assert.equal(mainCycled.review?.state, "parent-ambiguous");
  assert.equal(
    value<"pr_list">(await f.execute("pr_list", {}, "gui")).entries.find(
      ({ id }) => id === mergedChild.id,
    )?.review?.state,
    "parent-ambiguous",
  );
});
