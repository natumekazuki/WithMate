import { randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, open, rm } from "node:fs/promises";
import { join, relative } from "node:path";
import { finished } from "node:stream/promises";
import {
  localPrCiLogLimit,
  type LocalPrCiCompletion,
  type LocalPrCiDefinition,
  type LocalPrCiRun,
} from "../../src-shared/local-pr/local-pr-ci-contract.js";
import type {
  LocalPrData,
  LocalPrInput,
  LocalPrOperation,
} from "../../src-shared/local-pr/local-pr-contract.js";
import {
  RuntimeTurnInactiveError,
  runWithoutRuntimeTurnAdmission,
} from "../platform/agent-runtime/runtime-turn-admission.js";
import {
  StorageWorkerGenerationError,
  StorageWorkerRemoteError,
} from "../storage/storage-worker-client.js";
import { resolveSavedGitDirectory } from "../repository/git-repository.js";
import { readLocalPrCiDefinition } from "./local-pr-ci-definition.js";
import {
  runLocalPrCiProcess,
  runLocalPrCiShell,
  type LocalPrCiStop,
} from "./local-pr-ci-process.js";
import { localPrVersion } from "./local-pr-diff.js";
import { LocalPrError, localPrGit, localPrGitLaunch } from "./local-pr-git.js";
import type { LocalPrRecord, LocalPrStore } from "./local-pr-store.js";
import type { SessionTarget } from "../../src-shared/session/session-target.js";

/** 共通 PR の認可を通った実行・定義・ログ・許可の操作。 */
export type LocalPrCiRequest = {
  [K in Extract<LocalPrOperation, `pr_ci_${string}`>]: {
    operation: K;
    input: LocalPrInput<K>;
  };
}[Extract<LocalPrOperation, `pr_ci_${string}`>];

/** 実行の受付から結果の保存まで Main が所有する。 */
type ActiveRun = {
  id: string;
  repositoryId: string;
  controller: AbortController;
  done: Promise<void>;
};

/** 実行拒否は、確認できない定義と、ユーザーの許可を待つ有効な定義を区別する。 */
function unavailableDefinition(definition: LocalPrCiDefinition): LocalPrError {
  const code =
    definition.state === "unconfigured"
      ? "CI_DEFINITION_UNCONFIGURED"
      : definition.state === "invalid"
        ? "CI_DEFINITION_INVALID"
        : "CI_DEFINITION_UNAVAILABLE";
  return new LocalPrError(
    code,
    definition.error ??
      "No .withmate/ci.yml is configured at the submitted head.",
  );
}

/** 書込が拒否された場合と、応答を失って状態が確定しない場合を分ける。 */
function ciWriteError(
  error: unknown,
  operation: "PERMISSION" | "ACCEPTANCE",
): Error {
  if (error instanceof RuntimeTurnInactiveError) return error;
  if (
    error instanceof StorageWorkerRemoteError &&
    error.code === "RUNTIME_TURN_INACTIVE"
  )
    return new RuntimeTurnInactiveError();
  const rejected =
    error instanceof StorageWorkerGenerationError ||
    (error instanceof StorageWorkerRemoteError && error.outcome !== "unknown");
  return new LocalPrError(
    `CI_${operation}_${rejected ? "REJECTED" : "UNKNOWN"}`,
    rejected
      ? "The CI change was not saved."
      : operation === "PERMISSION"
        ? "The permission change could not be confirmed. Reload the definition before acting again."
        : "The run was not started. Reload CI history to see whether its record was saved.",
    rejected ? "none" : "unknown",
  );
}

/** 通常の子プロセスの停止とログの締めを終えるまで、実行枠を明けない。 */
export class LocalPrCiService {
  private active: ActiveRun | undefined;
  private closing = false;

  /** 保存済み実行のログと一時チェックアウトをアプリ管理の領域に置く。 */
  constructor(
    private readonly directory: string,
    private readonly changed: () => void,
    private readonly notifyCompletion?: (
      target: SessionTarget,
      completion: LocalPrCiCompletion,
    ) => Promise<void>,
  ) {}

  /** 新規受付を止め、保存先を閉じる前に実行を中断させる。 */
  async shutdown(): Promise<void> {
    this.closing = true;
    this.active?.controller.abort("interrupted");
    await this.active?.done;
  }

  /** 実行が終了しても既存の片付けを終えるまでは現在地の移動を許さない。 */
  usesRepository(repositoryId: string): boolean {
    return this.active?.repositoryId === repositoryId;
  }

  /** リポジトリIDと版は保存済みPRに固定し、開始時の許可と実行後の寿命を分離する。 */
  async execute(
    request: LocalPrCiRequest,
    store: LocalPrStore,
    record: LocalPrRecord,
    guard: () => Promise<void>,
    assertOwner: () => void,
    gui: boolean,
  ): Promise<LocalPrData<LocalPrCiRequest["operation"]>> {
    const { operation, input } = request;
    const { repositoryId, repositoryPath } = record;
    const { prId } = input;
    const { version, headCommit } = localPrVersion(
      record.versions,
      input.version,
    );
    if (operation === "pr_ci_log" || operation === "pr_ci_cancel") {
      const active = this.active;
      const [stored] = await store.readCiRuns(
        repositoryId,
        prId,
        version,
        0,
        1,
        input.runId,
      );
      if (!stored)
        throw new LocalPrError(
          "CI_RUN_NOT_FOUND",
          "No CI run matches this PR version.",
        );
      await guard();
      if (operation === "pr_ci_log") {
        const result = await this.readLog(
          stored.id,
          input.offset,
          input.limit ?? localPrCiLogLimit,
          gui ? input.beforeOffset : undefined,
        );
        await guard();
        return result;
      }
      if (this.active?.id === stored.id && stored.state === "running") {
        this.active.controller.abort("canceled");
        this.changed();
      }
      return this.project(stored, active);
    }
    const resolved = await resolveSavedGitDirectory(repositoryPath)
      .then(async (root) => ({
        root,
        ...(await readLocalPrCiDefinition(root, headCommit)),
      }))
      .catch((error: unknown) => ({
        root: null,
        blobId: undefined,
        config: undefined,
        definition: {
          state: "unavailable" as const,
          source: null,
          error: String(error),
        },
      }));
    const { definition, blobId, config, root } = resolved;
    const permission =
      blobId && definition.source !== null
        ? { blobId, source: definition.source }
        : null;
    const allowed = permission
      ? await store.readCiPermission(repositoryId, permission.blobId)
      : false;
    if (operation === "pr_ci_permission_review") {
      const previous =
        permission && !allowed
          ? await store.readLatestCiPermission(repositoryId)
          : null;
      await guard();
      return {
        headCommit,
        definition,
        permission: permission
          ? { blobId: permission.blobId, allowed, previous }
          : null,
      };
    }
    if (operation === "pr_ci_set_permission") {
      if (!permission) throw unavailableDefinition(definition);
      if (input.headCommit !== headCommit || input.blobId !== permission.blobId)
        throw new LocalPrError(
          "CI_PERMISSION_TARGET_CHANGED",
          "The submitted version or CI definition no longer matches the review.",
        );
      if (input.allowed && !allowed) {
        const latest = await store.readLatestCiPermission(repositoryId);
        if (input.previousBlobId !== (latest?.blobId ?? null))
          throw new LocalPrError(
            "CI_PERMISSION_REVIEW_CHANGED",
            "The comparison definition changed. Review it again before granting permission.",
          );
      }
      await guard();
      try {
        await store.setCiPermission(repositoryId, permission, input.allowed);
      } catch (error) {
        this.changed();
        throw ciWriteError(error, "PERMISSION");
      }
      this.changed();
      return { allowed: input.allowed };
    }
    if (operation === "pr_ci_status") {
      // 完了保存と並行する読み取りでは、取得を始めた時点の所有者を使う。
      const active = this.active;
      const [runs, activeRuns, [selectedRun], newest] = await Promise.all([
        store.readCiRuns(repositoryId, prId, version, input.offset ?? 0, 21),
        gui && active
          ? store.readCiRuns(repositoryId, prId, version, 0, 1, active.id)
          : [],
        input.runId
          ? store.readCiRuns(repositoryId, prId, version, 0, 1, input.runId)
          : [],
        gui && input.offset
          ? store.readCiRuns(repositoryId, prId, version, 0, 1)
          : [],
      ]);
      await guard();
      const latest = input.offset ? newest[0] : runs[0];
      return {
        allowed,
        headCommit,
        definition,
        runs: runs.slice(0, 20).map((run) => this.project(run, active)),
        hasMore: runs.length > 20,
        ...(gui || input.runId
          ? {
              selectedRun: selectedRun
                ? this.project(selectedRun, active)
                : null,
            }
          : {}),
        ...(gui
          ? {
              activeRun:
                activeRuns[0]?.state === "running"
                  ? this.project(activeRuns[0], active)
                  : null,
              latestRun: latest
                ? { id: latest.id, state: this.project(latest, active).state }
                : null,
            }
          : {}),
      };
    }
    if (!permission || !config || !root)
      throw unavailableDefinition(definition);
    if (!allowed)
      throw new LocalPrError(
        "CI_NOT_ALLOWED",
        "CI is waiting for the user to allow this exact definition in the Local PR window.",
      );
    await guard();
    if (this.closing || this.active)
      throw new LocalPrError(
        "CI_BUSY",
        "WithMate cannot start another CI run right now.",
      );
    const run: LocalPrCiRun = {
      id: randomUUID(),
      headCommit,
      state: "running",
      startedAt: new Date().toISOString(),
      endedAt: null,
      source: permission.source,
      shell: process.platform === "win32" ? "cmd" : "sh",
      timeoutSeconds: config.timeoutSeconds,
      exitCode: null,
      error: null,
    };
    const controller = new AbortController();
    const accepted = store.saveCiRun(repositoryId, prId, version, run);
    const ready = accepted.then(async () => {
      try {
        await guard();
      } catch (cause) {
        // 永続化の待機中に要求元が失効した場合は、履歴を閉じるだけで実行しない。
        await runWithoutRuntimeTurnAdmission(async () => {
          assertOwner();
          await store.saveCiRun(repositoryId, prId, version, {
            ...run,
            state: "interrupted",
            endedAt: new Date().toISOString(),
            error: "The CI request expired before execution.",
          });
        }).catch((error: unknown) =>
          console.warn(
            "Local PR CI could not record interrupted acceptance",
            error,
          ),
        );
        throw cause;
      }
    });
    const done = ready
      .then(() =>
        runWithoutRuntimeTurnAdmission(async () => {
          this.changed();
          const result = await this.run(root, run, config.commands, controller);
          assertOwner();
          await store.saveCiRun(repositoryId, prId, version, result);
          const target = record.summary.createdBy;
          if (record.notifyOnCiCompletion && target.kind !== "user") {
            try {
              assertOwner();
              await this.notifyCompletion?.(target, {
                prId,
                version,
                runId: result.id,
                state: result.state,
              });
            } catch (error) {
              console.warn(
                "Local PR CI could not notify the PR creator",
                error,
              );
            }
          }
        }),
      )
      .catch((error: unknown) => {
        console.warn("Local PR CI could not save its execution state", error);
      })
      .finally(() => {
        this.active = undefined;
        this.changed();
      });
    this.active = { id: run.id, repositoryId, controller, done };
    try {
      await accepted;
    } catch (error) {
      throw ciWriteError(error, "ACCEPTANCE");
    }
    await ready;
    return run;
  }

  /** 未確定の履歴が残っていても、現在の Main が所有していなければ再実行しない。 */
  private project(
    run: LocalPrCiRun,
    active: ActiveRun | undefined,
  ): LocalPrCiRun {
    if (run.state !== "running") return run;
    if (active?.id !== run.id)
      return {
        ...run,
        state: "interrupted",
        error: "The final result was not recorded.",
      };
    return active.controller.signal.aborted
      ? { ...run, state: "stopping" }
      : run;
  }

  /** 出力は書き込み速度に合わせて読み、範囲読み取り用のファイルに逐次保存する。 */
  private async run(
    root: string,
    run: LocalPrCiRun,
    commands: string[],
    controller: AbortController,
  ): Promise<LocalPrCiRun> {
    const work = join(this.directory, "work", run.id);
    const checkout = join(work, "checkout");
    const git = ["-c", "core.longpaths=true", "worktree"];
    const timer = setTimeout(
      () => controller.abort("timed_out"),
      run.timeoutSeconds * 1000,
    );
    const signal = controller.signal;
    const stop: LocalPrCiStop = {
      signal,
      /** 記録する停止理由は Main が発行した信号に固定する。 */
      reason: () => signal.reason,
    };
    let state: LocalPrCiRun["state"] = "failed";
    let exitCode: number | null = null;
    let error: string | null = null;
    let stopped = true;
    let checkoutAttempted = false;
    try {
      signal.throwIfAborted();
      await mkdir(join(this.directory, "logs"), { recursive: true });
      const log = createWriteStream(this.logPath(run.id), { flags: "wx" });
      const saved = finished(log, { cleanup: true }).then(
        () => true,
        () => {
          controller.abort("failed");
          return false;
        },
      );
      try {
        await mkdir(work, { recursive: true });
        signal.throwIfAborted();
        const prepare = await localPrGitLaunch(root, [
          "-c",
          "core.sparseCheckout=false",
          ...git,
          "add",
          "--quiet",
          "--detach",
          checkout,
          run.headCommit,
        ]);
        const env = Object.fromEntries(
          Object.entries(prepare.env).filter(
            ([key]) => !/^(withmate_|electron_run_as_node$)/iu.test(key),
          ),
        );
        checkoutAttempted = true;
        ({ state, error, exitCode, stopped } = await runLocalPrCiProcess(
          { ...prepare, env },
          stop,
          log,
        ));
        if (state === "succeeded") {
          ({ state, error, exitCode, stopped } = await runLocalPrCiShell(
            work,
            checkout,
            commands,
            stop,
            log,
          ));
        }
      } finally {
        log.end();
        if (!(await saved))
          throw new Error("CI log could not be saved completely.");
      }
    } catch (cause) {
      state = signal.aborted ? signal.reason : "failed";
      error = signal.aborted && cause === signal.reason ? null : String(cause);
    } finally {
      clearTimeout(timer);
      if (stopped) {
        try {
          if (checkoutAttempted) {
            const registered = await localPrGit(root, [
              ...git,
              "list",
              "--porcelain",
              "-z",
            ]);
            if (
              registered
                .toString("utf8")
                .split("\0")
                .some(
                  (field) =>
                    field.startsWith("worktree ") &&
                    !relative(checkout, field.slice(9)),
                )
            )
              await localPrGit(root, [
                ...git,
                "remove",
                "--force",
                "--force",
                "--",
                checkout,
              ]);
          }
          await rm(work, { recursive: true, force: true });
        } catch (cause) {
          error ??= `Could not remove the CI worktree: ${String(cause)}`;
          if (state === "succeeded") state = "failed";
        }
      }
    }
    return {
      ...run,
      state,
      exitCode,
      error,
      endedAt: new Date().toISOString(),
    };
  }

  /** ログは呼び出し元が渡したパスではなく実行IDから解決する。 */
  private logPath(id: string): string {
    return join(this.directory, "logs", `${id}.log`);
  }

  /** ログ全体は読み込まず、UTF-8 文字の途中を次のページへ残す。 */
  private async readLog(
    id: string,
    offset: number,
    limit: number,
    beforeOffset: number | null | undefined,
  ): Promise<LocalPrData<"pr_ci_log">> {
    const file = await open(this.logPath(id), "r").catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
        return null;
      },
    );
    if (!file)
      return beforeOffset !== undefined
        ? { text: "", startOffset: 0, nextOffset: 0, hasMore: false }
        : { text: "", nextOffset: offset, hasMore: false };
    try {
      const backwards = beforeOffset !== undefined;
      if (backwards) {
        const size = (await file.stat()).size;
        const end = Math.min(beforeOffset ?? size, size);
        offset = Math.max(0, end - limit);
        limit = end - offset;
      }
      const buffer = Buffer.alloc(limit);
      const { bytesRead } = await file.read(buffer, 0, limit, offset);
      const more = offset + bytesRead < (await file.stat()).size;
      let start = 0;
      if (backwards && offset > 0)
        while (start < bytesRead && (buffer[start] & 0xc0) === 0x80) start++;
      let end = bytesRead;
      if ((more || this.active?.id === id) && end > start) {
        let lead = end - 1;
        while (
          lead > Math.max(start, end - 4) &&
          (buffer[lead] & 0xc0) === 0x80
        )
          lead--;
        const byte = buffer[lead];
        const width =
          byte >= 0xf0 && byte <= 0xf4
            ? 4
            : byte >= 0xe0 && byte < 0xf0
              ? 3
              : byte >= 0xc2 && byte < 0xe0
                ? 2
                : 1;
        if (end - lead < width) end = lead;
      }
      return {
        text: buffer.toString("utf8", start, end),
        ...(backwards ? { startOffset: offset + start } : {}),
        nextOffset: offset + end,
        hasMore: more,
      };
    } finally {
      await file.close();
    }
  }
}
