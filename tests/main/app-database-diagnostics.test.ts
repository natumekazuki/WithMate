import assert from "node:assert/strict";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { inspectAppDatabase } from "../../src-electron/storage/app-database-diagnostics.js";

/** 実際の保存先を使い、旧世代のファイルに変更がないことを確かめる。 */
test("diagnostics reports invalid V6 without inspecting the retired database", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "withmate-db-diagnostics-"));
  /** 検証用データだけを後片付けする。 */
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, "withmate.sqlite"), "invalid runtime V6");
  await writeFile(join(root, "withmate-v6.db"), "previous V6");
  await writeFile(join(root, "withmate-v4.db"), "retired data");

  const diagnostics = inspectAppDatabase(root, true);
  assert.equal(diagnostics.compatibilityMode, "unsupported");
  assert.equal(diagnostics.runtimeCompatible, false);
  assert.deepEqual(
    diagnostics.files.map(({ fileName, status }) => ({ fileName, status })),
    [{ fileName: "withmate.sqlite", status: "invalid" }],
  );
  assert.deepEqual((await readdir(root)).sort(), [
    "withmate-v4.db",
    "withmate-v6.db",
    "withmate.sqlite",
  ]);
});
