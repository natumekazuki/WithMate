import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createOrVerifyV6FreshDatabase } from "../../src-electron/storage/app-database-v6-bootstrap.js";
import { createV6StorageWorkerBundle } from "../../src-electron/storage/storage-worker-bundle.js";
import {
  RuntimeTurnInactiveError,
  runWithRuntimeTurnAdmission,
} from "../../src-electron/platform/agent-runtime/runtime-turn-admission.js";
import {
  buildNewSession,
  getSessionIncarnationId,
} from "../../src-shared/session/session-state.js";

/** Worker で適用前に失効した Turn からのディレクトリ変更を拒否し、後続の有効な変更は会話を維持して保存できる。 */
test("directory mutations carry Turn admission to the storage Worker", async () => {
  const directory = await mkdtemp(join(tmpdir(), "withmate-directory-worker-"));
  const { dbPath } = await createOrVerifyV6FreshDatabase(directory);
  const options = { dbPath, userDataPath: directory };
  const initial = createV6StorageWorkerBundle(options);
  let reopened: ReturnType<typeof createV6StorageWorkerBundle> | undefined;
  try {
    await initial.initialize();
    const saved = await initial.stores.session.insertSession({
      ...buildNewSession({
        id: "main",
        taskTitle: "Main",
        workspaceLabel: "Workspace",
        workspacePath: directory,
        branch: "main",
        characterId: "unknown",
        character: "Unknown",
        characterIconPath: "",
        characterThemeColors: { main: "#123456", sub: "#234567" },
        approvalMode: "untrusted",
      }),
      messages: [{ role: "user", text: "keep conversation" }],
    });
    await initial.client.close();
    reopened = createV6StorageWorkerBundle(options);
    const state = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT);
    const incarnation = getSessionIncarnationId(saved);
    const pending = runWithRuntimeTurnAdmission({ state }, () =>
      reopened!.stores.session.setSessionAdditionalDirectories(
        saved.id,
        incarnation,
        ["C:/shared"],
      ),
    );
    Atomics.store(new Int32Array(state), 0, 1);
    await assert.rejects(pending, RuntimeTurnInactiveError);
    assert.deepEqual(
      (await reopened.stores.session.getSession(saved.id))
        ?.allowedAdditionalDirectories,
      [],
    );
    const updated =
      await reopened.stores.session.setSessionAdditionalDirectories(
        saved.id,
        incarnation,
        ["C:/shared"],
      );
    assert.deepEqual(updated.allowedAdditionalDirectories, ["C:/shared"]);
    assert.equal(
      (await reopened.stores.session.getSession(saved.id))?.messages[0]?.text,
      "keep conversation",
    );
  } finally {
    await reopened?.client.close();
    await initial.client.close();
    await rm(directory, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 50,
    });
  }
});
