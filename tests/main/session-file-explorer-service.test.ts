import assert from "node:assert/strict";
import type { BigIntStats } from "node:fs";
import {
  appendFile,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";

import { listIdentityBoundDirectory } from "../../src-electron/files/identity-bound-directory-listing.js";
import { SessionFileExplorerService } from "../../src-electron/files/session-file-explorer-service.js";

// @test-value v2
// kind = "contract"
// claim = "各Session rootと明示absolute resourceのdescriptorはプレビュー実体の絶対パスを返す"
// oracle = { type = "contract", ref = "docs/design/desktop-ui.md: 中央 file preview" }
// fault = "root相対pathや別rootのpathをabsoluteFilePathとして返す"
// observable = "inspectFileが返すabsoluteFilePathとresourceの識別field"
// observation_boundary = "public-boundary"
// scope = "SessionFileExplorerService.inspectFile absolute file path"
// lifecycle = "permanent"
// impact = "プレビュー中のfileの所在を正しく確認できる"
// distinction = "型検査では判別できない複数rootの実filesystemとdescriptorの対応を確認する"
// @end-test-value
/** 各ルートと明示された絶対参照について、プレビューする実ファイルの絶対パスが記述子に入ることを確かめる。 */
test("file descriptor は各rootとabsolute resourceの絶対パスを返す", async () => {
  const temporaryPath = await mkdtemp(
    path.join(os.tmpdir(), "withmate-preview-path-"),
  );
  const workspacePath = path.join(temporaryPath, "workspace");
  const additionalPath = path.join(temporaryPath, "additional");
  const service = new SessionFileExplorerService({
    userDataPath: path.join(temporaryPath, "user-data"),
    /** 作業領域に加えて追加ディレクトリを認める会話を返し、ルート別の解決を比較できるようにする。 */
    getSessionContext: async () => ({
      workspacePath,
      parentSessionId: "session-1",
      allowedAdditionalDirectories: [additionalPath],
    }),
  });
  try {
    for (const root of await service.listRoots("session-1")) {
      await mkdir(root.displayPath, { recursive: true });
      const filePath = path.join(root.displayPath, "日本語 sample.txt");
      await writeFile(filePath, "preview");
      const request = {
        sessionId: "session-1",
        rootId: root.id,
        relativePath: "日本語 sample.txt",
      };
      const descriptor = await service.inspectFile(request);
      assert.equal(descriptor.absoluteFilePath, await realpath(filePath));
      assert.equal("rootId" in descriptor && descriptor.rootId, root.id);
      assert.equal(
        "relativePath" in descriptor && descriptor.relativePath,
        request.relativePath,
      );
    }
    const absolutePath = path.join(temporaryPath, "outside.txt");
    await writeFile(absolutePath, "outside preview");
    const descriptor = await service.inspectFile({
      sessionId: "session-1",
      absolutePath,
    });
    assert.equal(descriptor.absoluteFilePath, await realpath(absolutePath));
    assert.equal(
      "absolutePath" in descriptor && descriptor.absolutePath,
      absolutePath,
    );
  } finally {
    await rm(temporaryPath, { recursive: true, force: true });
  }
});

// @test-value v2
// kind = "security"
// claim = "tree path actionは現在のSession root内にあるroot・directory・regular fileのlexical pathだけを期待kind一致後に返す"
// oracle = { type = "contract", ref = "src-electron/files/session-file-explorer-service.ts: resolvePathActionTarget" }
// fault = "renderer指定のtraversal、stale root、symlink、kind不一致target、または空のroot pathがclipboardまたはcomposer用pathへ認可される"
// observable = "有効なroot/directory/fileの解決結果と、不正requestおよびroot変更・空root pathの拒否Error"
// observation_boundary = "public-boundary"
// scope = "SessionFileExplorerService.resolvePathActionTarget"
// lifecycle = "permanent"
// impact = "tree actionから未認可pathをclipboardまたはcomposerへ渡すことを防ぐ"
// distinction = "previewのreal path解決ではなくtree表示上のlexical pathとnode kindを検証する"
// @end-test-value
/** ツリー操作は現在のルートと選択時の種別を再確認し、別ルートや型の異なる対象を後続操作へ渡さない。 */
test("SessionFileExplorerService は tree path actionをcurrent rootとnode kindへ制限する", async () => {
  const tempDirectory = await mkdtemp(
    path.join(os.tmpdir(), "withmate-tree-path-action-"),
  );
  const workspacePath = path.join(tempDirectory, "workspace");
  const directoryPath = path.join(workspacePath, "docs");
  const filePath = path.join(directoryPath, "report.txt");
  const linkPath = path.join(workspacePath, "linked-report.txt");
  let currentWorkspacePath = workspacePath;
  try {
    await mkdir(directoryPath, { recursive: true });
    await writeFile(filePath, "report");
    await symlink(filePath, linkPath, "file");
    const service = new SessionFileExplorerService({
      userDataPath: path.join(tempDirectory, "user-data"),
      /** 要求IDが一致する場合にだけ、その時点で指定されている作業領域の権限を返す。 */
      async getSessionContext(sessionId) {
        return sessionId === "session-1"
          ? {
              workspacePath: currentWorkspacePath,
              parentSessionId: "session-1",
              allowedAdditionalDirectories: [],
            }
          : null;
      },
    });

    assert.equal(
      await service.resolvePathActionTarget({
        sessionId: "session-1",
        rootId: "workspace",
        relativePath: "",
        nodeKind: "root",
      }),
      workspacePath,
    );
    assert.equal(
      await service.resolvePathActionTarget({
        sessionId: "session-1",
        rootId: "workspace",
        relativePath: "docs",
        nodeKind: "directory",
      }),
      directoryPath,
    );
    assert.equal(
      await service.resolvePathActionTarget({
        sessionId: "session-1",
        rootId: "workspace",
        relativePath: "docs/report.txt",
        nodeKind: "file",
      }),
      filePath,
    );

    for (const request of [
      {
        sessionId: "missing",
        rootId: "workspace",
        relativePath: "docs/report.txt",
        nodeKind: "file" as const,
      },
      {
        sessionId: "session-1",
        rootId: "stale-root",
        relativePath: "docs/report.txt",
        nodeKind: "file" as const,
      },
      {
        sessionId: "session-1",
        rootId: "workspace",
        relativePath: "../outside.txt",
        nodeKind: "file" as const,
      },
      {
        sessionId: "session-1",
        rootId: "workspace",
        relativePath: filePath,
        nodeKind: "file" as const,
      },
      {
        sessionId: "session-1",
        rootId: "workspace",
        relativePath: "docs",
        nodeKind: "file" as const,
      },
      {
        sessionId: "session-1",
        rootId: "workspace",
        relativePath: "linked-report.txt",
        nodeKind: "file" as const,
      },
    ]) {
      await assert.rejects(() => service.resolvePathActionTarget(request));
    }

    const replacementWorkspacePath = path.join(
      tempDirectory,
      "replacement-workspace",
    );
    await mkdir(path.join(replacementWorkspacePath, "docs"), {
      recursive: true,
    });
    await writeFile(
      path.join(replacementWorkspacePath, "docs", "report.txt"),
      "replacement",
    );
    const rootChangeService = new SessionFileExplorerService({
      userDataPath: path.join(tempDirectory, "user-data"),
      /** 途中で差し替えた作業領域を次の参照時から返す。 */
      async getSessionContext() {
        return {
          workspacePath: currentWorkspacePath,
          parentSessionId: "session-1",
          allowedAdditionalDirectories: [],
        };
      },
      /** 実ファイルの情報を取得後に作業領域を更新し、認可前後のコンテキストを区別する。 */
      async lstatPath(targetPath) {
        const targetStats = await lstat(targetPath, { bigint: true });
        currentWorkspacePath = replacementWorkspacePath;
        return targetStats;
      },
    });
    await assert.rejects(
      () =>
        rootChangeService.resolvePathActionTarget({
          sessionId: "session-1",
          rootId: "workspace",
          relativePath: "docs/report.txt",
          nodeKind: "file",
        }),
      /root changed/,
    );

    currentWorkspacePath = "";
    await assert.rejects(
      () =>
        service.resolvePathActionTarget({
          sessionId: "session-1",
          rootId: "workspace",
          relativePath: "",
          nodeKind: "root",
        }),
      /File root path cannot be empty\./,
    );
  } finally {
    await rm(tempDirectory, { recursive: true, force: true });
  }
});

// @test-value v1
// kind = "invariant"
// claim = "未作成のSession Folder rootはpath actionで認可でき、menu表示前の解決だけではdirectoryを作成しない"
// oracle = { type = "contract", ref = "accepted behavior: root row path menu and dismiss has no external side effect" }
// failure_mode = "未作成のSession Folderを右クリックしてmenuを閉じただけでfilesystemへ空directoryを作る"
// scope = "SessionFileExplorerService.resolvePathActionTarget"
// lifecycle = "permanent"
// distinction = "directory展開時の明示的なSession Folder作成は維持し、path menuの事前認可だけをnon-mutatingにする"
// @end-test-value
/** 未作成のセッションフォルダーをツリーの操作対象として解決しても、列挙前にはディレクトリを作らない。 */
test("SessionFileExplorerService は未作成Session Folderのpath action認可でdirectoryを作らない", async () => {
  const tempDirectory = await mkdtemp(
    path.join(os.tmpdir(), "withmate-tree-session-folder-path-"),
  );
  const workspacePath = path.join(tempDirectory, "workspace");
  try {
    await mkdir(workspacePath, { recursive: true });
    const service = new SessionFileExplorerService({
      userDataPath: path.join(tempDirectory, "user-data"),
      /** まだ生成されていないセッションフォルダーを識別できる固定の親IDを返す。 */
      async getSessionContext() {
        return {
          workspacePath,
          parentSessionId: "session-1",
          allowedAdditionalDirectories: [],
        };
      },
    });
    const sessionFolder = (await service.listRoots("session-1")).find(
      (root) => root.kind === "session-folder",
    );
    assert.ok(sessionFolder);
    await assert.rejects(() => lstat(sessionFolder.displayPath), {
      code: "ENOENT",
    });

    assert.equal(
      await service.resolvePathActionTarget({
        sessionId: "session-1",
        rootId: sessionFolder.id,
        relativePath: "",
        nodeKind: "root",
      }),
      sessionFolder.displayPath,
    );
    await assert.rejects(() => lstat(sessionFolder.displayPath), {
      code: "ENOENT",
    });
  } finally {
    await rm(tempDirectory, { recursive: true, force: true });
  }
});

// @test-value v1
// kind = "security"
// claim = "tree由来のfile-object copyはlexical leafがregular fileでopened handleと同一identityの間だけoperationを開始する"
// oracle = { type = "contract", ref = "accepted behavior invariant 1 and 3: symbolic link exclusion before clipboard side effect" }
// failure_mode = "regular file rowがsymlinkへ差し替わった後もリンク先をfile objectとしてclipboardへ書く"
// scope = "SessionFileExplorerService.withAuthorizedTreeFilePath"
// lifecycle = "permanent"
// distinction = "previewとMarkdownの既存real-path copy境界を変えず、tree consumerだけlexical regular-file identityを要求する"
// @end-test-value
/** ツリーが指すファイルの種別が認可中に変わった場合、後続のファイル操作を開始しない。 */
test("SessionFileExplorerService は tree file operation前にsymlink leafを拒否する", async () => {
  const tempDirectory = await mkdtemp(
    path.join(os.tmpdir(), "withmate-tree-file-operation-"),
  );
  const workspacePath = path.join(tempDirectory, "workspace");
  const filePath = path.join(workspacePath, "report.txt");
  const archivedPath = path.join(workspacePath, "archived-report.txt");
  let operationCalls = 0;
  try {
    await mkdir(workspacePath, { recursive: true });
    await writeFile(filePath, "report");
    const service = new SessionFileExplorerService({
      userDataPath: path.join(tempDirectory, "user-data"),
      /** 追加ルートを持たない会話を使い、ツリーの作業領域に検証を限定する。 */
      async getSessionContext() {
        return {
          workspacePath,
          parentSessionId: "session-1",
          allowedAdditionalDirectories: [],
        };
      },
      /** ツリー選択後に別の実体が見える状態を合成し、開いたハンドルとの照合を検証する。 */
      async openFile(targetPath, flags) {
        await rename(targetPath, archivedPath);
        await symlink(archivedPath, targetPath, "file");
        return open(targetPath, flags);
      },
    });

    await assert.rejects(
      () =>
        service.withAuthorizedTreeFilePath(
          {
            sessionId: "session-1",
            rootId: "workspace",
            relativePath: "report.txt",
          },
          async () => {
            operationCalls += 1;
          },
        ),
      /changed during authorization/,
    );
    assert.equal(operationCalls, 0);
  } finally {
    await rm(tempDirectory, { recursive: true, force: true });
  }
});

/** リンクに対応する認可ルートが重なるときは最も具体的なものを選び、明示絶対参照や外部URLとは区別する。 */
test("SessionFileExplorerService は preview link を最も具体的な認可 root へ解決する", async () => {
  const tempDirectory = await mkdtemp(
    path.join(os.tmpdir(), "withmate-file-preview-link-"),
  );
  const workspacePath = path.join(tempDirectory, "workspace");
  const nestedAdditionalPath = path.join(workspacePath, "packages", "nested");
  const outsidePath = path.join(tempDirectory, "outside.txt");
  const outsideSiblingPath = path.join(tempDirectory, "outside-sibling.txt");
  const sessionFolderPath = path.join(
    tempDirectory,
    "user-data",
    "session-files",
    "session-1",
  );
  try {
    await mkdir(nestedAdditionalPath, { recursive: true });
    await mkdir(sessionFolderPath, { recursive: true });
    await writeFile(path.join(workspacePath, "README.md"), "workspace");
    await writeFile(path.join(workspacePath, "encoded file.md"), "encoded");
    await writeFile(path.join(nestedAdditionalPath, "index.ts"), "nested");
    await writeFile(path.join(sessionFolderPath, "artifact.txt"), "artifact");
    await writeFile(outsidePath, "outside");
    await writeFile(outsideSiblingPath, "outside sibling");
    const service = new SessionFileExplorerService({
      userDataPath: path.join(tempDirectory, "user-data"),
      /** 作業領域内にある追加ルートを許可し、親と子の両方に該当するファイルを作る。 */
      async getSessionContext() {
        return {
          workspacePath,
          parentSessionId: "session-1",
          allowedAdditionalDirectories: [nestedAdditionalPath],
        };
      },
    });
    const roots = await service.listRoots("session-1");
    const additionalRootId = roots.find(
      (root) => root.kind === "additional",
    )?.id;

    assert.deepEqual(
      await service.resolvePreviewTarget("session-1", "README.md#heading"),
      {
        type: "file",
        resource: {
          sessionId: "session-1",
          rootId: "workspace",
          relativePath: "README.md",
        },
      },
    );
    assert.deepEqual(
      await service.resolvePreviewTarget("session-1", "README.md:10:4"),
      {
        type: "file",
        resource: {
          sessionId: "session-1",
          rootId: "workspace",
          relativePath: "README.md",
        },
      },
    );
    assert.deepEqual(
      await service.resolvePreviewTarget(
        "session-1",
        pathToFileURL(path.join(workspacePath, "encoded file.md")).href,
      ),
      {
        type: "file",
        resource: {
          sessionId: "session-1",
          rootId: "workspace",
          relativePath: "encoded file.md",
        },
      },
    );
    assert.deepEqual(
      await service.resolvePreviewTarget(
        "session-1",
        pathToFileURL(path.join(nestedAdditionalPath, "index.ts")).href,
      ),
      {
        type: "file",
        resource: {
          sessionId: "session-1",
          rootId: additionalRootId,
          relativePath: "index.ts",
        },
      },
    );
    assert.deepEqual(
      await service.resolvePreviewTarget(
        "session-1",
        path.join(sessionFolderPath, "artifact.txt"),
      ),
      {
        type: "file",
        resource: {
          sessionId: "session-1",
          rootId: "session-folder",
          relativePath: "artifact.txt",
        },
      },
    );
    assert.deepEqual(
      await service.resolvePreviewTarget("session-1", outsidePath),
      {
        type: "file",
        resource: {
          sessionId: "session-1",
          absolutePath: await realpath(outsidePath),
        },
      },
    );
    assert.deepEqual(
      await service.resolvePreviewTarget("session-1", "outside-sibling.txt", {
        sessionId: "session-1",
        absolutePath: await realpath(outsidePath),
      }),
      {
        type: "file",
        resource: {
          sessionId: "session-1",
          absolutePath: await realpath(outsideSiblingPath),
        },
      },
    );
    assert.equal(
      (await service.resolvePreviewTarget("session-1", "missing.md")).type,
      "not-found",
    );
    assert.deepEqual(
      await service.resolvePreviewTarget("session-1", "packages"),
      {
        type: "directory",
        targetPath: await realpath(path.join(workspacePath, "packages")),
      },
    );
    assert.deepEqual(
      await service.resolvePreviewTarget(
        "session-1",
        "https://example.com/file.md",
      ),
      {
        type: "external-url",
        target: "https://example.com/file.md",
      },
    );
    const commitResource = {
      resourceKind: "git-commit-file" as const,
      sessionId: "session-1",
      rootId: "workspace",
      repositoryId: "git:aaaaaaaaaaaaaaaaaaaaaaaa",
      commitId: "a".repeat(40),
      relativePath: "README.md",
    };
    assert.deepEqual(
      await service.resolvePreviewTarget(
        "session-1",
        "https://example.com/from-commit",
        commitResource,
      ),
      {
        type: "external-url",
        target: "https://example.com/from-commit",
      },
    );
    assert.deepEqual(
      await service.resolvePreviewTarget(
        "session-1",
        "./next.md",
        commitResource,
      ),
      {
        type: "not-previewable",
        targetPath: "./next.md",
        message:
          "Relative links from a Git commit file preview are not available.",
      },
    );
  } finally {
    await rm(tempDirectory, { recursive: true, force: true });
  }
});

/** 明示されたルート外参照も存在確認し、存在しない対象にはプレビューできる参照を返さない。 */
test("SessionFileExplorerService は root 外 file も存在確認し missing を返す", async () => {
  const workspacePath = path.resolve("C:/workspace/project");
  const probedPaths: string[] = [];
  const service = new SessionFileExplorerService({
    userDataPath: path.resolve("C:/user-data"),
    /** 追加ルートを設定せず、明示リンクによる照会と列挙権限を分ける。 */
    async getSessionContext() {
      return {
        workspacePath,
        parentSessionId: "session-1",
        allowedAdditionalDirectories: [],
      };
    },
    /** 存在確認を試みたパスを記録し、このフィクスチャの対象を未存在として返す。 */
    async lstatPath(targetPath) {
      probedPaths.push(targetPath);
      throw Object.assign(new Error("unexpected filesystem probe"), {
        code: "ENOENT",
      });
    },
  });

  assert.deepEqual(
    await service.resolvePreviewTarget(
      "session-1",
      "file://server/share/file.txt",
    ),
    {
      type: "not-found",
      targetPath: "\\\\server\\share\\file.txt",
      message: "The local path was not found.",
    },
  );
  assert.deepEqual(probedPaths, ["\\\\server\\share\\file.txt"]);
});

// @test-value v2
// kind = "security"
// claim = "regular fileでもdirectoryでもないlocal pathはPreview対象にせず、OS openも行わない"
// oracle = { type = "contract", ref = "src-electron/files/session-file-explorer-service.ts: resolvePreviewTarget" }
// fault = "特殊objectをfileやdirectoryとして扱い、PreviewまたはOS openへ渡す"
// observable = "not-previewable結果とopen呼出回数"
// observation_boundary = "public-boundary"
// scope = "local Preview targetのfile種別制限"
// lifecycle = "permanent"
// distinction = "実filesystem種別のruntime判定はrequestの型だけでは保証できない"
// @end-test-value
/** 通常ファイルでもディレクトリでもない対象は、プレビューにもOSのオープン処理にも渡さない。 */
test("SessionFileExplorerService は regular file でも directory でもない path を Preview にしない", async () => {
  const tempDirectory = await mkdtemp(
    path.join(os.tmpdir(), "withmate-special-preview-"),
  );
  const workspacePath = path.join(tempDirectory, "workspace");
  const specialPath = path.join(tempDirectory, "special-entry");
  let openCount = 0;
  try {
    await mkdir(workspacePath, { recursive: true });
    await writeFile(specialPath, "placeholder");
    const specialRealPath = await realpath(specialPath);
    const service = new SessionFileExplorerService({
      userDataPath: path.join(tempDirectory, "user-data"),
      /** 特殊なファイル種別を返すテストの作業領域を許可する。 */
      async getSessionContext() {
        return {
          workspacePath,
          parentSessionId: "session-1",
          allowedAdditionalDirectories: [],
        };
      },
      /** 指定対象だけを特殊種別として扱い、それ以外の情報は実ファイルシステムから取得する。 */
      async statPath(targetPath) {
        if (path.resolve(targetPath) === path.resolve(specialRealPath)) {
          return {
            /** 対象がディレクトリではないことを種別判定に通知する。 */
            isDirectory: () => false,
            /** 対象を通常ファイルとして扱えないことを種別判定に通知する。 */
            isFile: () => false,
          } as BigIntStats;
        }
        return stat(targetPath, { bigint: true });
      },
      /** 種別判定をすり抜けてOS操作まで進んだ場合に検出できるよう計数する。 */
      async openResolvedPath(targetPath) {
        openCount += 1;
        return {
          status: "opened",
          targetType: "local-path",
          target: targetPath,
        };
      },
    });

    assert.deepEqual(
      await service.resolvePreviewTarget("session-1", specialPath),
      {
        type: "not-previewable",
        targetPath: specialPath,
        message: "The local path is not a file or directory.",
      },
    );
    assert.equal(openCount, 0);
  } finally {
    await rm(tempDirectory, { recursive: true, force: true });
  }
});

/** 明示した絶対参照は同じ実体で検査・読取・表示できるが、ルート相対指定との混在を拒否する。 */
test("SessionFileExplorerService は absolute preview resource を同じ実体確認で inspect / read する", async () => {
  const tempDirectory = await mkdtemp(
    path.join(os.tmpdir(), "withmate-absolute-preview-"),
  );
  const workspacePath = path.join(tempDirectory, "workspace");
  const outsidePath = path.join(tempDirectory, "outside.txt");
  const openedPaths: Array<{ targetPath: string; reveal: boolean }> = [];
  try {
    await mkdir(workspacePath, { recursive: true });
    await writeFile(outsidePath, "outside preview");
    const service = new SessionFileExplorerService({
      userDataPath: path.join(tempDirectory, "user-data"),
      /** 明示絶対参照を追加ルートへの登録とは混同しない作業領域を返す。 */
      async getSessionContext() {
        return {
          workspacePath,
          parentSessionId: "session-1",
          allowedAdditionalDirectories: [],
        };
      },
      /** 実アプリを起動せず、正規化した参照先と表示方法を記録する。 */
      async openResolvedPath(targetPath, reveal) {
        openedPaths.push({ targetPath, reveal });
        return {
          status: "opened",
          targetType: "local-path",
          target: targetPath,
        };
      },
    });
    const resource = {
      sessionId: "session-1",
      absolutePath: await realpath(outsidePath),
    };
    const descriptor = await service.inspectFile(resource);
    assert.equal(descriptor.name, "outside.txt");
    const chunk = await service.readFileChunk({
      ...resource,
      offset: 0,
      length: 1024,
      expectedRevision: descriptor.revision,
    });
    assert.equal(new TextDecoder().decode(chunk.data), "outside preview");
    await service.openFile({ ...resource, reveal: true });
    assert.deepEqual(openedPaths, [
      { targetPath: resource.absolutePath, reveal: true },
    ]);
    await assert.rejects(
      () =>
        service.inspectFile({
          ...resource,
          rootId: "workspace",
          relativePath: "outside.txt",
        }),
      /Absolute file preview resource is invalid/,
    );
  } finally {
    await rm(tempDirectory, { recursive: true, force: true });
  }
});

// @test-value v2
// kind = "security"
// claim = "root外へ向くsymlink/junctionは明示linkでcanonical file/directoryへ解決するがdirectory列挙のroot制限は維持する"
// oracle = { type = "contract", ref = "docs/design/message-rich-text.md: Link Handling" }
// fault = "junction directoryの明示openが拒否されるか、そのlink解決によってroot外directoryの列挙まで許可される"
// observable = "file/directoryのcanonical解決結果とlistDirectoryの拒否"
// observation_boundary = "public-boundary"
// scope = "SessionFileExplorerService link resolution and directory listing"
// lifecycle = "permanent"
// impact = "別Worktreeの明示openを可能にしつつエージェントとアプリの自動参照範囲を拡張しない"
// distinction = "実filesystemのsymlink/junction越しの解決と列挙を比較するため型検査では代替できない"
// @end-test-value
/** 明示リンクの実体をプレビュー用に解決できても、ルート外ディレクトリの自動列挙は許可しない。 */
test("SessionFileExplorerService は root 外への symlink link を解決し列挙は拒否する", async () => {
  const basePath = await mkdtemp(
    path.join(os.tmpdir(), "withmate-preview-link-escape-"),
  );
  const workspacePath = path.join(basePath, "workspace");
  const outsidePath = path.join(basePath, "outside");
  const junctionPath = path.join(workspacePath, "outside-link");
  const probedPaths: string[] = [];
  try {
    await mkdir(workspacePath, { recursive: true });
    await mkdir(outsidePath, { recursive: true });
    await writeFile(path.join(outsidePath, "secret.txt"), "secret");
    await symlink(
      outsidePath,
      junctionPath,
      process.platform === "win32" ? "junction" : "dir",
    );
    const service = new SessionFileExplorerService({
      userDataPath: path.join(basePath, "user-data"),
      /** ディレクトリ一覧に許可される範囲を元の作業領域に限定する。 */
      async getSessionContext() {
        return {
          workspacePath,
          parentSessionId: "session-1",
          allowedAdditionalDirectories: [],
        };
      },
      /** どの参照先について存在を調べたかを記録し、種別は実ファイルシステムから得る。 */
      async lstatPath(targetPath) {
        probedPaths.push(targetPath);
        return lstat(targetPath, { bigint: true });
      },
    });

    assert.deepEqual(
      await service.resolvePreviewTarget(
        "session-1",
        "outside-link/secret.txt",
      ),
      {
        type: "file",
        resource: {
          sessionId: "session-1",
          absolutePath: await realpath(path.join(junctionPath, "secret.txt")),
        },
      },
    );
    assert.deepEqual(
      await service.resolvePreviewTarget("session-1", "outside-link"),
      {
        type: "directory",
        targetPath: await realpath(outsidePath),
      },
    );
    await assert.rejects(
      () =>
        service.listDirectory({
          sessionId: "session-1",
          rootId: "workspace",
          relativePath: "outside-link",
        }),
      /outside the file root/,
    );
    assert.equal(
      probedPaths.includes(path.join(junctionPath, "secret.txt")),
      true,
    );
  } finally {
    await rm(basePath, { recursive: true, force: true });
  }
});

// @test-value v2
// kind = "contract"
// claim = "明示directory linkはroot内外・相対・file URL・preview基準から既存directoryへ解決し、root登録や自動openは行わない"
// oracle = { type = "contract", ref = "docs/design/message-rich-text.md: Link Handling" }
// fault = "Session外directoryを拒否する、preview基準を無視する、または解決だけでOS openやroot拡張を行う"
// observable = "canonical directory解決結果、missing/invalid結果、rootsとopen呼出数"
// observation_boundary = "public-boundary"
// scope = "SessionFileExplorerService.resolvePreviewTarget"
// lifecycle = "permanent"
// distinction = "実filesystemと登録rootを使って明示navigationと自動参照権限の分離を低コストで確認する"
// @end-test-value
/** 明示ディレクトリリンクを場所や表記に応じて解決するだけでは、ルート登録もOS操作も行わない。 */
test("SessionFileExplorerService は root 内外のdirectory linkを権限追加なしで解決する", async () => {
  const tempDirectory = await mkdtemp(
    path.join(os.tmpdir(), "withmate-directory-link-"),
  );
  const workspacePath = path.join(tempDirectory, "workspace");
  const outsidePath = path.join(tempDirectory, "別 Worktree #1 %25");
  const additionalPath = path.join(tempDirectory, "additional");
  let openCalls = 0;
  const context = {
    workspacePath,
    parentSessionId: "session-1",
    allowedAdditionalDirectories: [additionalPath],
  };
  try {
    await mkdir(path.join(workspacePath, "docs"), { recursive: true });
    await mkdir(outsidePath);
    await mkdir(additionalPath);
    await writeFile(path.join(workspacePath, "docs", "README.md"), "links");
    await writeFile(path.join(outsidePath, "README.md"), "links");
    const service = new SessionFileExplorerService({
      userDataPath: path.join(tempDirectory, "user-data"),
      /** 対象会話だけに既存のルート設定を提供し、解決前後の一覧を比較する。 */
      async getSessionContext(sessionId) {
        return sessionId === "session-1" ? context : null;
      },
      /** 対象の解決だけが依頼された手順で、実際のオープン要求が発生しないことを計数する。 */
      async openResolvedPath(targetPath) {
        openCalls += 1;
        return {
          status: "opened",
          targetType: "local-path",
          target: targetPath,
        };
      },
    });
    const roots = await service.listRoots("session-1");
    const sessionFolder = roots.find((root) => root.kind === "session-folder")!;
    await mkdir(sessionFolder.displayPath, { recursive: true });
    for (const directoryPath of [
      workspacePath,
      outsidePath,
      additionalPath,
      sessionFolder.displayPath,
    ]) {
      assert.deepEqual(
        await service.resolvePreviewTarget(
          "session-1",
          pathToFileURL(directoryPath).href,
        ),
        {
          type: "directory",
          targetPath: await realpath(directoryPath),
        },
      );
    }
    assert.deepEqual(
      await service.resolvePreviewTarget("session-1", "../additional"),
      {
        type: "directory",
        targetPath: await realpath(additionalPath),
      },
    );
    for (const baseResource of [
      {
        sessionId: "session-1",
        rootId: "workspace",
        relativePath: "docs/README.md",
      },
      {
        sessionId: "session-1",
        absolutePath: await realpath(path.join(outsidePath, "README.md")),
      },
    ]) {
      const target =
        "rootId" in baseResource ? "../../additional" : "../additional";
      assert.deepEqual(
        await service.resolvePreviewTarget("session-1", target, baseResource),
        {
          type: "directory",
          targetPath: await realpath(additionalPath),
        },
      );
    }
    assert.equal(
      (await service.resolvePreviewTarget("session-1", "../missing-directory"))
        .type,
      "not-found",
    );
    for (const target of ["", "file://%/invalid"]) {
      assert.equal(
        (await service.resolvePreviewTarget("session-1", target)).type,
        "failed",
      );
    }
    assert.equal(
      (await service.resolvePreviewTarget("missing-session", outsidePath)).type,
      "failed",
    );
    assert.equal(
      (
        await service.resolvePreviewTarget("session-1", "../additional", {
          sessionId: "other-session",
          absolutePath: path.join(outsidePath, "README.md"),
        })
      ).type,
      "failed",
    );
    assert.deepEqual(await service.listRoots("session-1"), roots);
    assert.deepEqual(context.allowedAdditionalDirectories, [additionalPath]);
    assert.equal(openCalls, 0);
  } finally {
    await rm(tempDirectory, { recursive: true, force: true });
  }
});

/** 同じ実体のルート候補は重複表示せず、各展開では隠し項目も含む直下だけを取得する。 */
test("SessionFileExplorerService は roots を重複除去し directory を展開時に直下だけ読む", async () => {
  const tempDirectory = await mkdtemp(
    path.join(os.tmpdir(), "withmate-file-explorer-"),
  );
  const workspacePath = path.join(tempDirectory, "workspace");
  const sessionFolderPath = path.join(
    tempDirectory,
    "user-data",
    "session-files",
    "session-1",
  );
  const additionalPath = path.join(tempDirectory, "additional");
  try {
    await mkdir(path.join(workspacePath, "src", "nested"), { recursive: true });
    await mkdir(sessionFolderPath, { recursive: true });
    await mkdir(additionalPath, { recursive: true });
    await writeFile(path.join(workspacePath, ".hidden"), "hidden");
    await writeFile(
      path.join(workspacePath, "src", "index.ts"),
      "export {};\n",
    );
    await writeFile(
      path.join(workspacePath, "src", "nested", "deep.ts"),
      "deep\n",
    );

    const service = new SessionFileExplorerService({
      userDataPath: path.join(tempDirectory, "user-data"),
      /** 作業領域やセッションフォルダーも重複候補に含め、同じ追加ルートを複数回入力する。 */
      async getSessionContext() {
        return {
          workspacePath,
          parentSessionId: "session-1",
          allowedAdditionalDirectories: [
            sessionFolderPath,
            workspacePath,
            additionalPath,
            additionalPath,
          ],
        };
      },
    });

    const roots = await service.listRoots("session-1");
    assert.deepEqual(
      roots.map((root) => root.kind),
      ["workspace", "session-folder", "additional"],
    );
    assert.equal(
      (await service.resolveRoot("session-1", "workspace"))?.absolutePath,
      path.resolve(workspacePath),
    );
    assert.equal(
      (await service.resolveRoot("session-1", roots[2]?.id ?? ""))
        ?.absolutePath,
      path.resolve(additionalPath),
    );
    assert.equal(
      await service.resolveRoot("session-1", "additional:stale"),
      null,
    );
    const workspaceEntries = await service.listDirectory({
      sessionId: "session-1",
      rootId: "workspace",
      relativePath: "",
    });
    assert.deepEqual(
      workspaceEntries.map((entry) => [entry.name, entry.kind]),
      [
        ["src", "directory"],
        [".hidden", "file"],
      ],
    );
    const srcEntries = await service.listDirectory({
      sessionId: "session-1",
      rootId: "workspace",
      relativePath: "src",
    });
    assert.deepEqual(
      srcEntries.map((entry) => entry.name),
      ["nested", "index.ts"],
    );
  } finally {
    await rm(tempDirectory, { recursive: true, force: true });
  }
});

/** セッションフォルダーの初回展開に伴って実ディレクトリを作り、空一覧を返すことを確かめる。 */
test("SessionFileExplorerService は未作成の Session Folder を初回展開時に空 root として作成する", async () => {
  const tempDirectory = await mkdtemp(
    path.join(os.tmpdir(), "withmate-session-folder-root-"),
  );
  const workspacePath = path.join(tempDirectory, "workspace");
  const sessionFolderPath = path.join(
    tempDirectory,
    "user-data",
    "session-files",
    "session-1",
  );
  try {
    await mkdir(workspacePath, { recursive: true });
    const service = new SessionFileExplorerService({
      userDataPath: path.join(tempDirectory, "user-data"),
      /** 展開時に生成されるフォルダーが既知の親IDに帰属するよう固定する。 */
      async getSessionContext() {
        return {
          workspacePath,
          parentSessionId: "session-1",
          allowedAdditionalDirectories: [],
        };
      },
    });

    const entries = await service.listDirectory({
      sessionId: "session-1",
      rootId: "session-folder",
      relativePath: "",
    });

    assert.deepEqual(entries, []);
    assert.deepEqual(await readdir(sessionFolderPath), []);
  } finally {
    await rm(tempDirectory, { recursive: true, force: true });
  }
});

// @test-value v2
// kind = "security"
// claim = "root外参照を拒否し、認可したfileだけをrevision固定のchunkとして読み取る"
// oracle = { type = "contract", ref = "src-electron/files/session-file-explorer-service.ts: inspectFile/readFileChunk" }
// fault = "path traversalを受け入れる、またはinspect時点のfile identityから変わった内容をchunkとして返す"
// observable = "traversalの拒否Error、file descriptorのkind/byteLength、全chunkの長さ、revision不一致の拒否Error"
// observation_boundary = "public-boundary"
// scope = "SessionFileExplorerService.inspectFile/readFileChunk"
// lifecycle = "permanent"
// impact = "root外のfileやinspect後に置換されたfileをrendererへ公開することを防ぐ"
// distinction = "path boundary、large-file chunk投影、encoding分類、read-time revisionを一連で確認する"
// @end-test-value
/** ルート外の要求を拒否し、許可されたファイルの全チャンクを検査時の版に固定して読む。 */
test("SessionFileExplorerService は root 外参照を拒否し file を revision 固定 chunk で読む", async () => {
  const tempDirectory = await mkdtemp(
    path.join(os.tmpdir(), "withmate-file-explorer-"),
  );
  const workspacePath = path.join(tempDirectory, "workspace");
  try {
    await mkdir(workspacePath, { recursive: true });
    const largeBytes = new Uint8Array(2 * 1024 * 1024 + 17).fill(65);
    await writeFile(path.join(workspacePath, "large.txt"), largeBytes);
    await writeFile(
      path.join(workspacePath, "legacy.txt"),
      Uint8Array.from([0x93, 0xfa, 0x96, 0x7b]),
    );
    await writeFile(
      path.join(workspacePath, "diagram.svg"),
      '<svg xmlns="http://www.w3.org/2000/svg"/>',
    );

    const service = new SessionFileExplorerService({
      userDataPath: path.join(tempDirectory, "user-data"),
      /** 作業領域だけを持つ会話を返し、相対参照の境界を明確にする。 */
      async getSessionContext() {
        return {
          workspacePath,
          parentSessionId: "session-1",
          allowedAdditionalDirectories: [],
        };
      },
    });

    await assert.rejects(
      () =>
        service.inspectFile({
          sessionId: "session-1",
          rootId: "workspace",
          relativePath: "../outside.txt",
        }),
      /relativePath contains an invalid segment\./,
    );
    const descriptor = await service.inspectFile({
      sessionId: "session-1",
      rootId: "workspace",
      relativePath: "large.txt",
    });
    assert.equal(descriptor.kind, "text");
    assert.equal(descriptor.byteLength, largeBytes.byteLength);

    const chunks: Uint8Array[] = [];
    let offset = 0;
    while (offset < descriptor.byteLength) {
      const chunk = await service.readFileChunk({
        sessionId: "session-1",
        rootId: "workspace",
        relativePath: "large.txt",
        offset,
        length: 1024 * 1024,
        expectedRevision: descriptor.revision,
      });
      chunks.push(new Uint8Array(chunk.data));
      offset = chunk.nextOffset;
    }
    assert.deepEqual(
      chunks.map((chunk) => chunk.byteLength),
      [1024 * 1024, 1024 * 1024, 17],
    );

    const legacyDescriptor = await service.inspectFile({
      sessionId: "session-1",
      rootId: "workspace",
      relativePath: "legacy.txt",
    });
    assert.equal(legacyDescriptor.suggestedEncoding, "shift_jis");
    const svgDescriptor = await service.inspectFile({
      sessionId: "session-1",
      rootId: "workspace",
      relativePath: "diagram.svg",
    });
    assert.equal(svgDescriptor.kind, "svg");

    await writeFile(path.join(workspacePath, "large.txt"), "changed");
    await assert.rejects(
      () =>
        service.readFileChunk({
          sessionId: "session-1",
          rootId: "workspace",
          relativePath: "large.txt",
          offset: 0,
          length: 32,
          expectedRevision: descriptor.revision,
        }),
      /The file changed while it was being read\. Reload and try again\./,
    );
  } finally {
    await rm(tempDirectory, { recursive: true, force: true });
  }
});

// @test-value v2
// kind = "security"
// claim = "chunk read後に同じfile handleのrevisionが変化した場合は内容を返さず拒否する"
// oracle = { type = "contract", ref = "src-electron/files/session-file-explorer-service.ts: readFileChunk" }
// fault = "read中に変更されたfileのbytesを、変更検出なしにchunk結果として返す"
// observable = "readFileChunkの変更検出Error"
// observation_boundary = "public-boundary"
// scope = "SessionFileExplorerService.readFileChunk"
// lifecycle = "permanent"
// impact = "rendererがstaleまたは部分的に変更されたfile内容を表示することを防ぐ"
// distinction = "descriptor取得後のpath置換ではなく、同じopen handleのread直後revision変化を確認する"
// @end-test-value
/** 読取後の同じハンドルで版の変更が見つかれば、すでに取得したバイト列を呼出元へ返さない。 */
test("SessionFileExplorerService は chunk read 後に同じ handle の revision が変わった場合も拒否する", async () => {
  const tempDirectory = await mkdtemp(
    path.join(os.tmpdir(), "withmate-file-read-race-"),
  );
  const workspacePath = path.join(tempDirectory, "workspace");
  const targetPath = path.join(workspacePath, "changing.txt");
  let mutateAfterRead = false;
  try {
    await mkdir(workspacePath, { recursive: true });
    await writeFile(targetPath, "original");
    const service = new SessionFileExplorerService({
      userDataPath: path.join(tempDirectory, "user-data"),
      /** 検査とチャンク読取の両方を、同じ会話の作業領域に結びつける。 */
      async getSessionContext() {
        return {
          workspacePath,
          parentSessionId: "session-1",
          allowedAdditionalDirectories: [],
        };
      },
      /** 読取中の変更を注入できるよう、実ファイルハンドルを包む。 */
      async openFile(filePath, flags) {
        const handle = await open(filePath, flags);
        return {
          /** 実ハンドルの版情報を返し、読取前後の変化をサービスに見せる。 */
          stat: (options) => handle.stat(options),
          /** 実際に読み取ってから条件付きで内容を更新し、同じハンドルの版変化を作る。 */
          async read(buffer, offset, length, position) {
            const result = await handle.read(buffer, offset, length, position);
            if (mutateAfterRead) {
              mutateAfterRead = false;
              await appendFile(targetPath, "!");
            }
            return result;
          },
          /** 検証後に元の実ハンドルを閉じる。 */
          close: () => handle.close(),
        };
      },
    });
    const descriptor = await service.inspectFile({
      sessionId: "session-1",
      rootId: "workspace",
      relativePath: "changing.txt",
    });

    mutateAfterRead = true;
    await assert.rejects(
      () =>
        service.readFileChunk({
          sessionId: "session-1",
          rootId: "workspace",
          relativePath: "changing.txt",
          offset: 0,
          length: descriptor.byteLength,
          expectedRevision: descriptor.revision,
        }),
      /The file changed while it was being read\. Reload and try again\./,
    );
  } finally {
    await rm(tempDirectory, { recursive: true, force: true });
  }
});

/** 拡張子が内容と一致しなくても、先頭バイトから画像とバイナリを識別することを確かめる。 */
test("SessionFileExplorerService は extension だけでなく先頭 byte から image / binary を分類する", async () => {
  const basePath = await mkdtemp(path.join(os.tmpdir(), "withmate-file-kind-"));
  const workspacePath = path.join(basePath, "workspace");
  const userDataPath = path.join(basePath, "user-data");
  await mkdir(workspacePath, { recursive: true });
  await writeFile(
    path.join(workspacePath, "image.bin"),
    Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]),
  );
  await writeFile(
    path.join(workspacePath, "control.data"),
    Uint8Array.from([0x01, 0x02, 0x03, 0x04, 0x41]),
  );
  await writeFile(
    path.join(workspacePath, "control.md"),
    Uint8Array.from([0x00, 0x01, 0x02, 0x41]),
  );
  const service = new SessionFileExplorerService({
    userDataPath,
    /** 種別を比較する一時ファイルが入った作業領域を提供する。 */
    getSessionContext: async () => ({
      workspacePath,
      parentSessionId: "session-1",
      allowedAdditionalDirectories: [],
    }),
  });
  try {
    assert.equal(
      (
        await service.inspectFile({
          sessionId: "session-1",
          rootId: "workspace",
          relativePath: "image.bin",
        })
      ).kind,
      "image",
    );
    assert.equal(
      (
        await service.inspectFile({
          sessionId: "session-1",
          rootId: "workspace",
          relativePath: "control.data",
        })
      ).kind,
      "binary",
    );
    assert.equal(
      (
        await service.inspectFile({
          sessionId: "session-1",
          rootId: "workspace",
          relativePath: "control.md",
        })
      ).kind,
      "binary",
    );
  } finally {
    await rm(basePath, { recursive: true, force: true });
  }
});

/** UTF-16のBOMはバイナリの兆候と見なさず、各バイト順に対応するテキスト候補を返す。 */
test("SessionFileExplorerService は BOM 付き UTF-16 text を binary にせず encoding selector へ渡す", async () => {
  const basePath = await mkdtemp(
    path.join(os.tmpdir(), "withmate-file-utf16-"),
  );
  const workspacePath = path.join(basePath, "workspace");
  await mkdir(workspacePath, { recursive: true });
  await writeFile(
    path.join(workspacePath, "little.txt"),
    Uint8Array.from([0xff, 0xfe, 0x41, 0x00]),
  );
  await writeFile(
    path.join(workspacePath, "big.txt"),
    Uint8Array.from([0xfe, 0xff, 0x00, 0x41]),
  );
  const service = new SessionFileExplorerService({
    userDataPath: path.join(basePath, "user-data"),
    /** バイト順ごとのテキストを同じルートから比較できるようにする。 */
    getSessionContext: async () => ({
      workspacePath,
      parentSessionId: "session-1",
      allowedAdditionalDirectories: [],
    }),
  });
  try {
    const little = await service.inspectFile({
      sessionId: "session-1",
      rootId: "workspace",
      relativePath: "little.txt",
    });
    assert.equal(little.kind, "text");
    assert.equal(little.suggestedEncoding, "utf-16le");
    const big = await service.inspectFile({
      sessionId: "session-1",
      rootId: "workspace",
      relativePath: "big.txt",
    });
    assert.equal(big.kind, "text");
    assert.equal(big.suggestedEncoding, "utf-16be");
  } finally {
    await rm(basePath, { recursive: true, force: true });
  }
});

/** 実ディレクトリにある全項目のサイズと更新時刻が、一覧のメタデータに反映されることを確かめる。 */
test("SessionFileExplorerService は identity-bound directory metadata を投影する", async () => {
  const basePath = await mkdtemp(
    path.join(os.tmpdir(), "withmate-file-stat-bound-"),
  );
  const workspacePath = path.join(basePath, "workspace");
  await mkdir(workspacePath, { recursive: true });
  await Promise.all(
    Array.from({ length: 96 }, (_, index) =>
      writeFile(path.join(workspacePath, `file-${index}.txt`), `${index}`),
    ),
  );
  const service = new SessionFileExplorerService({
    userDataPath: path.join(basePath, "user-data"),
    /** ファイルを複数用意した実ディレクトリを会話の作業領域とする。 */
    getSessionContext: async () => ({
      workspacePath,
      parentSessionId: "session-1",
      allowedAdditionalDirectories: [],
    }),
  });
  try {
    const entries = await service.listDirectory({
      sessionId: "session-1",
      rootId: "workspace",
      relativePath: "",
    });
    assert.equal(entries.length, 96);
    assert.ok(
      entries.every(
        (entry) => entry.byteLength !== null && entry.modifiedAt !== null,
      ),
    );
  } finally {
    await rm(basePath, { recursive: true, force: true });
  }
});

// @test-value v2
// kind = "contract"
// claim = "並列directory列挙は全要求を処理しつつprocess全体で最大4件に制限する"
// oracle = { type = "contract", ref = "src-electron/files/session-file-explorer-service.ts: MAX_CONCURRENT_DIRECTORY_LISTINGS/listDirectoryWithAdmission" }
// fault = "待機要求を失う、または上限を超えてdirectory workerを同時実行する"
// observable = "完了したlisting呼出数と観測した最大同時数"
// observation_boundary = "public-boundary"
// scope = "directory listing admissionの実行上限"
// lifecycle = "permanent"
// distinction = "型検査やworker単体では複数要求のadmission動作を確認できない"
// @end-test-value
/** 並行したディレクトリ列挙を取りこぼさず、プロセス全体のワーカー処理を最大4件に保つ。 */
test("SessionFileExplorerService は directory listing の process 全体同時数を固定上限に収める", async () => {
  const basePath = await mkdtemp(
    path.join(os.tmpdir(), "withmate-directory-admission-"),
  );
  const workspacePath = path.join(basePath, "workspace");
  await mkdir(workspacePath, { recursive: true });
  const workspaceStats = await stat(workspacePath, { bigint: true });
  let activeListings = 0;
  let maxActiveListings = 0;
  let listingCalls = 0;
  const service = new SessionFileExplorerService({
    userDataPath: path.join(basePath, "user-data"),
    /** 同じ作業領域を参照する複数の要求をまとめて投入できるようにする。 */
    getSessionContext: async () => ({
      workspacePath,
      parentSessionId: "session-1",
      allowedAdditionalDirectories: [],
    }),
    /** 列挙を短時間保留し、並行して開始された処理の最大数を記録する。 */
    async listDirectory() {
      listingCalls += 1;
      activeListings += 1;
      maxActiveListings = Math.max(maxActiveListings, activeListings);
      await new Promise((resolve) => setTimeout(resolve, 50));
      activeListings -= 1;
      return {
        device: workspaceStats.dev,
        inode: workspaceStats.ino,
        entries: [],
        maxConcurrentStats: 0,
      };
    },
  });
  try {
    await Promise.all(
      Array.from({ length: 10 }, () =>
        service.listDirectory({
          sessionId: "session-1",
          rootId: "workspace",
          relativePath: "",
        }),
      ),
    );
    assert.equal(listingCalls, 10);
    assert.ok(maxActiveListings > 1);
    assert.ok(maxActiveListings <= 4);
  } finally {
    await rm(basePath, { recursive: true, force: true });
  }
});

// @test-value v2
// kind = "contract"
// claim = "directory列挙の大量要求は超過分を拒否し、認可handleを最大4件に制限して終了時に全解放する"
// oracle = { type = "contract", ref = "src-electron/files/session-file-explorer-service.ts: listDirectoryWithAdmission/listDirectory" }
// fault = "待機要求を無制限に保持する、待機中もhandleを開く、終了後handleを漏らす"
// observable = "超過要求の拒否、最大同時handle数、完了後のhandle数"
// observation_boundary = "public-boundary"
// scope = "directory listing待機制限とhandle lifecycle"
// lifecycle = "permanent"
// distinction = "実行同時数だけのtestでは待機中や終了後のhandle保持を検出できない"
// @end-test-value
/** 過剰な列挙を拒否し、待機分のハンドルを早く開きすぎず、終了時にすべて解放する。 */
test("SessionFileExplorerService は directory listing の待機数と認可 handle 数を固定上限に収める", async () => {
  const basePath = await mkdtemp(
    path.join(os.tmpdir(), "withmate-directory-queue-bound-"),
  );
  const workspacePath = path.join(basePath, "workspace");
  await mkdir(workspacePath, { recursive: true });
  const workspaceStats = await stat(workspacePath, { bigint: true });
  let activeHandles = 0;
  let maxActiveHandles = 0;
  let releaseListings!: () => void;
  const listingsReleased = new Promise<void>((resolve) => {
    releaseListings = resolve;
  });
  const service = new SessionFileExplorerService({
    userDataPath: path.join(basePath, "user-data"),
    /** 同一会話・同一ディレクトリで受付の上限とハンドル解放を観測する。 */
    getSessionContext: async () => ({
      workspacePath,
      parentSessionId: "session-1",
      allowedAdditionalDirectories: [],
    }),
    /** 実ハンドルを開いた時点で個数を記録し、同時保持数を測る。 */
    async openFile(targetPath, flags) {
      const handle = await open(targetPath, flags);
      activeHandles += 1;
      maxActiveHandles = Math.max(maxActiveHandles, activeHandles);
      return {
        /** 認可に必要な情報を、実際に開いたディレクトリから返す。 */
        stat: (options) => handle.stat(options),
        /** ハンドルの読み取り契約を保ち、必要なら元の接続に委譲する。 */
        read: (buffer, offset, length, position) =>
          handle.read(buffer, offset, length, position),
        /** ハンドルを閉じる際に保持数を減らし、解放漏れを検出できるようにする。 */
        async close() {
          activeHandles -= 1;
          await handle.close();
        },
      };
    },
    /** 受付枠が埋まるまで列挙の返却を止め、待機と超過を同時に作る。 */
    async listDirectory() {
      await listingsReleased;
      return {
        device: workspaceStats.dev,
        inode: workspaceStats.ino,
        entries: [],
        maxConcurrentStats: 0,
      };
    },
  });
  try {
    const requests = Array.from({ length: 40 }, () =>
      service.listDirectory({
        sessionId: "session-1",
        rootId: "workspace",
        relativePath: "",
      }),
    );
    const settledRequests = Promise.allSettled(requests);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.ok(maxActiveHandles <= 4);
    releaseListings();
    const results = await settledRequests;
    assert.ok(results.some((result) => result.status === "rejected"));
    assert.equal(activeHandles, 0);
    assert.ok(maxActiveHandles <= 4);
  } finally {
    releaseListings();
    await rm(basePath, { recursive: true, force: true });
  }
});

// @test-value v2
// kind = "contract"
// claim = "別Sessionの大量列挙要求は先に待機するSessionの要求を置換せず、その完了を維持する"
// oracle = { type = "contract", ref = "src-electron/files/session-file-explorer-service.ts: listDirectoryWithAdmission supersessionKey" }
// fault = "別Sessionからの要求で既存Sessionの待機要求を誤ってsupersedeする"
// observable = "victim要求の完了順と正常完了、noisy要求の超過拒否"
// observation_boundary = "public-boundary"
// scope = "directory admissionのSession所有境界"
// lifecycle = "permanent"
// distinction = "単一Sessionの上限制御testではSession間の要求置換を観測できない"
// @end-test-value
/** ある会話からの超過要求で、別会話の先着待機要求を破棄しないことを調べる。 */
test("SessionFileExplorerService は別 Session の待機中 directory listing を supersede しない", async () => {
  const basePath = await mkdtemp(
    path.join(os.tmpdir(), "withmate-directory-queue-owner-"),
  );
  const workspacePath = path.join(basePath, "workspace");
  await mkdir(workspacePath, { recursive: true });
  const workspaceStats = await stat(workspacePath, { bigint: true });
  let releaseListings!: () => void;
  const listingsReleased = new Promise<void>((resolve) => {
    releaseListings = resolve;
  });
  /** 同じ作業領域でも所有セッションが異なる二つの列挙サービスを組み立てる。 */
  const createService = (sessionId: string) =>
    new SessionFileExplorerService({
      userDataPath: path.join(basePath, `user-data-${sessionId}`),
      /** 要求の置換範囲を区別するため、サービスごとに異なる親IDを返す。 */
      getSessionContext: async () => ({
        workspacePath,
        parentSessionId: sessionId,
        allowedAdditionalDirectories: [],
      }),
      /** サービス間で同じ待機点を使い、別会話の要求が重なるようにする。 */
      async listDirectory() {
        await listingsReleased;
        return {
          device: workspaceStats.dev,
          inode: workspaceStats.ino,
          entries: [],
          maxConcurrentStats: 0,
        };
      },
    });
  const victimService = createService("victim");
  const noisyService = createService("noisy");
  try {
    const activeRequests = Array.from({ length: 4 }, () =>
      victimService.listDirectory({
        sessionId: "victim",
        rootId: "workspace",
        relativePath: "",
      }),
    );
    let victimSettled = false;
    const victimRequest = victimService
      .listDirectory({
        sessionId: "victim",
        rootId: "workspace",
        relativePath: "",
      })
      .finally(() => {
        victimSettled = true;
      });
    const noisyRequests = Array.from({ length: 32 }, () =>
      noisyService.listDirectory({
        sessionId: "noisy",
        rootId: "workspace",
        relativePath: "",
      }),
    );
    const noisyResults = Promise.allSettled(noisyRequests);

    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(victimSettled, false);
    releaseListings();
    const [victimResult, noisySettled] = await Promise.all([
      victimRequest,
      noisyResults,
      ...activeRequests,
    ]);
    assert.deepEqual(victimResult, []);
    assert.ok(noisySettled.some((result) => result.status === "rejected"));
  } finally {
    releaseListings();
    await rm(basePath, { recursive: true, force: true });
  }
});

// @test-value v2
// kind = "security"
// claim = "directory worker timeout後も認可handleをcloseしてresourceを解放する"
// oracle = { type = "contract", ref = "src-electron/files/session-file-explorer-service.ts: listDirectory" }
// fault = "worker timeoutを拒否Errorにせず、認可したdirectory handleをcloseしない"
// observable = "100ms timeoutの拒否ErrorとcloseCalls"
// observation_boundary = "public-boundary"
// scope = "SessionFileExplorerService.listDirectory timeout cleanup"
// lifecycle = "permanent"
// impact = "応答しないdirectory workerによるhandle leakと認可resourceの蓄積を防ぐ"
// distinction = "通常のdirectory listing成功ではなく、worker timeout後のcleanupを直接確認する"
// @end-test-value
/** 応答しないディレクトリワーカーをタイムアウトさせ、認可済みディレクトリを閉じることを確認する。 */
test("SessionFileExplorerService は directory worker timeout 後に認可 handle を close する", async () => {
  const basePath = await mkdtemp(
    path.join(os.tmpdir(), "withmate-directory-timeout-close-"),
  );
  const workspacePath = path.join(basePath, "workspace");
  await mkdir(workspacePath, { recursive: true });
  let closeCalls = 0;
  const service = new SessionFileExplorerService({
    userDataPath: path.join(basePath, "user-data"),
    /** ワーカーが停止するケースの認可対象を、実作業領域に固定する。 */
    getSessionContext: async () => ({
      workspacePath,
      parentSessionId: "session-1",
      allowedAdditionalDirectories: [],
    }),
    /** 解放を確かめられるよう、認可済みの実ハンドルに計数を追加する。 */
    async openFile(targetPath, flags) {
      const handle = await open(targetPath, flags);
      return {
        /** ワーカー処理前に必要な実ハンドルの識別情報を返す。 */
        stat: (options) => handle.stat(options),
        /** ファイルハンドルの読み取りは元実装に渡す。 */
        read: (buffer, offset, length, position) =>
          handle.read(buffer, offset, length, position),
        /** タイムアウト後のクローズを記録し、実ハンドルを閉じる。 */
        async close() {
          closeCalls += 1;
          await handle.close();
        },
      };
    },
    /** 応答期限の短い実ディレクトリ列挙経路を呼び出す。 */
    listDirectory: (targetPath) =>
      listIdentityBoundDirectory(targetPath, {
        hangAfterReady: true,
        timeoutMs: 100,
      }),
  });
  try {
    await assert.rejects(
      () =>
        service.listDirectory({
          sessionId: "session-1",
          rootId: "workspace",
          relativePath: "",
        }),
      /The directory listing did not finish within 100 ms\./,
    );
    assert.equal(closeCalls, 1);
  } finally {
    await rm(basePath, { recursive: true, force: true });
  }
});

// @test-value v2
// kind = "security"
// claim = "SessionFileExplorerServiceは認可root内のrealpathだけを既定アプリへ渡す"
// oracle = { type = "contract", ref = "src-electron/files/session-file-explorer-service.ts: open authorization" }
// fault = "root外またはsymlink経由のpathを既定アプリへ渡し、意図しないファイルを公開する"
// observable = "openPath requestと拒否結果"
// observation_boundary = "public-boundary"
// scope = "session-file-open-authorization"
// lifecycle = "permanent"
// distinction = "単純なroot内open成功では検出できないrealpath境界を確認する"
// @end-test-value
/** 作業領域内に解決できた実パスのみを、既定アプリへのオープン・表示へ渡す。 */
test("SessionFileExplorerService は認可 root 内だけを realpath 後に既定アプリへ渡す", async () => {
  const basePath = await mkdtemp(
    path.join(os.tmpdir(), "withmate-file-open-root-"),
  );
  const workspacePath = path.join(basePath, "workspace");
  const outsidePath = path.join(basePath, "outside");
  const openedPaths: string[] = [];
  await mkdir(workspacePath, { recursive: true });
  await mkdir(outsidePath, { recursive: true });
  await writeFile(path.join(workspacePath, "inside.txt"), "inside");
  await writeFile(path.join(outsidePath, "secret.txt"), "secret");
  await symlink(
    outsidePath,
    path.join(workspacePath, "outside-link"),
    process.platform === "win32" ? "junction" : "dir",
  );
  const service = new SessionFileExplorerService({
    userDataPath: path.join(basePath, "user-data"),
    /** アプリから操作してよいディレクトリを一つの作業領域に絞る。 */
    getSessionContext: async () => ({
      workspacePath,
      parentSessionId: "session-1",
      allowedAdditionalDirectories: [],
    }),
    /** OSへ委譲すべきパスと操作種別を観測し、実アプリは起動しない。 */
    async openResolvedPath(targetPath, reveal) {
      openedPaths.push(targetPath);
      return reveal
        ? {
            status: "revealed",
            targetType: "local-path",
            target: targetPath,
            message: "revealed",
          }
        : { status: "opened", targetType: "local-path", target: targetPath };
    },
  });
  try {
    const result = await service.openFile({
      sessionId: "session-1",
      rootId: "workspace",
      relativePath: "inside.txt",
    });
    assert.equal(result.status, "opened");
    assert.deepEqual(openedPaths, [
      await realpath(path.join(workspacePath, "inside.txt")),
    ]);
    await assert.rejects(
      () =>
        service.openFile({
          sessionId: "session-1",
          rootId: "workspace",
          relativePath: "outside-link/secret.txt",
        }),
      /The specified path is outside the file root\./,
    );
    assert.equal(openedPaths.length, 1);
  } finally {
    await rm(basePath, { recursive: true, force: true });
  }
});

// @test-value v2
// kind = "security"
// claim = "認可したpathと異なる実体のfile handleをreadまたはopenへ渡さない"
// oracle = { type = "contract", ref = "src-electron/files/session-file-explorer-service.ts: inspectFile/openFile" }
// fault = "認可時に確認したfileとは異なるhandleの内容をreadし、既定アプリへopenする"
// observable = "inspectFile/openFileのauthorization拒否ErrorとopenResolvedPathCalls"
// observation_boundary = "public-boundary"
// scope = "SessionFileExplorerService file handle authorization"
// lifecycle = "permanent"
// impact = "path authorizationをすり抜けた別fileの読み取りや外部公開を防ぐ"
// distinction = "realpathのsymlink境界ではなく、同一pathへ異なる実体のhandleを注入した場合を確認する"
// @end-test-value
/** 認可した対象と開いたハンドルが異なる場合、読取結果もOS開放操作も許可しない。 */
test("SessionFileExplorerService は認可した path と異なる実体の handle を read / open へ渡さない", async () => {
  const basePath = await mkdtemp(
    path.join(os.tmpdir(), "withmate-file-handle-auth-"),
  );
  const workspacePath = path.join(basePath, "workspace");
  const outsidePath = path.join(basePath, "outside.txt");
  const insidePath = path.join(workspacePath, "inside.txt");
  let openResolvedPathCalls = 0;
  await mkdir(workspacePath, { recursive: true });
  await writeFile(insidePath, "inside");
  await writeFile(outsidePath, "outside");
  const service = new SessionFileExplorerService({
    userDataPath: path.join(basePath, "user-data"),
    /** 認可対象を作業領域に固定し、別実体は権限に含めない。 */
    getSessionContext: async () => ({
      workspacePath,
      parentSessionId: "session-1",
      allowedAdditionalDirectories: [],
    }),
    /** ハンドルとパスの対応が崩れた状態をスタブで返す。 */
    openFile: (_targetPath, flags) => open(outsidePath, flags),
    /** 拒否すべき要求が外部オープンに渡った場合に計数する。 */
    async openResolvedPath() {
      openResolvedPathCalls += 1;
      return { status: "opened", targetType: "local-path", target: insidePath };
    },
  });
  const request = {
    sessionId: "session-1",
    rootId: "workspace",
    relativePath: "inside.txt",
  };
  try {
    await assert.rejects(
      () => service.inspectFile(request),
      /The resource path changed during authorization\. Try again\./,
    );
    await assert.rejects(
      () => service.openFile(request),
      /The resource path changed during authorization\. Try again\./,
    );
    assert.equal(openResolvedPathCalls, 0);
  } finally {
    await rm(basePath, { recursive: true, force: true });
  }
});

/** 許可済みの操作開始後に対象が変わった場合、操作結果とは別に対象が現在の実体でないことを返す。 */
test("SessionFileExplorerService はfile operation中のpath置換をidentity不一致として返す", async () => {
  const basePath = await mkdtemp(
    path.join(os.tmpdir(), "withmate-file-operation-identity-"),
  );
  const workspacePath = path.join(basePath, "workspace");
  const targetPath = path.join(workspacePath, "target.txt");
  const archivedPath = path.join(workspacePath, "archived.txt");
  await mkdir(workspacePath, { recursive: true });
  await writeFile(targetPath, "original");
  const service = new SessionFileExplorerService({
    userDataPath: path.join(basePath, "user-data"),
    /** 実体の変更を観測する対象を、作業領域の参照として提供する。 */
    getSessionContext: async () => ({
      workspacePath,
      parentSessionId: "session-1",
      allowedAdditionalDirectories: [],
    }),
  });
  try {
    const result = await service.withAuthorizedFilePath(
      {
        sessionId: "session-1",
        rootId: "workspace",
        relativePath: "target.txt",
      },
      async (authorizedPath) => {
        assert.equal(authorizedPath, await realpath(targetPath));
        await rename(targetPath, archivedPath);
        await writeFile(targetPath, "replacement");
        return "operation-started";
      },
    );
    assert.deepEqual(result, {
      result: "operation-started",
      targetStillCurrent: false,
    });
  } finally {
    await rm(basePath, { recursive: true, force: true });
  }
});

// @test-value v2
// kind = "security"
// claim = "認可したdirectoryと異なる実体の一覧を返さない"
// oracle = { type = "contract", ref = "src-electron/files/session-file-explorer-service.ts: listDirectory" }
// fault = "認可時に確認したdirectoryとは異なるhandleをdirectory workerへ渡し、そのentriesを返す"
// observable = "listDirectoryのauthorization拒否Error"
// observation_boundary = "public-boundary"
// scope = "SessionFileExplorerService directory handle authorization"
// lifecycle = "permanent"
// impact = "別directoryのentriesをrendererへ返すpath confusionを防ぐ"
// distinction = "file handleのauthorization testとは別に、directory listingのhandle identityを確認する"
// @end-test-value
/** 列挙対象のディレクトリと開いた実体が一致しなければ、一覧を返さない。 */
test("SessionFileExplorerService は認可した directory と異なる実体の一覧を返さない", async () => {
  const basePath = await mkdtemp(
    path.join(os.tmpdir(), "withmate-directory-handle-auth-"),
  );
  const workspacePath = path.join(basePath, "workspace");
  const insideDirectory = path.join(workspacePath, "inside");
  const outsideDirectory = path.join(basePath, "outside");
  await mkdir(insideDirectory, { recursive: true });
  await mkdir(outsideDirectory, { recursive: true });
  await writeFile(path.join(insideDirectory, "inside.txt"), "inside");
  await writeFile(path.join(outsideDirectory, "secret.txt"), "outside");
  const service = new SessionFileExplorerService({
    userDataPath: path.join(basePath, "user-data"),
    /** 列挙に認めるのは会話の作業領域だけとする。 */
    getSessionContext: async () => ({
      workspacePath,
      parentSessionId: "session-1",
      allowedAdditionalDirectories: [],
    }),
    /** 列挙前の照合を検証するため、要求と異なるディレクトリのハンドルを返す。 */
    openFile: (_targetPath, flags) => open(outsideDirectory, flags),
  });
  try {
    await assert.rejects(
      () =>
        service.listDirectory({
          sessionId: "session-1",
          rootId: "workspace",
          relativePath: "inside",
        }),
      /The resource path changed during authorization\. Try again\./,
    );
  } finally {
    await rm(basePath, { recursive: true, force: true });
  }
});

// @test-value v2
// kind = "security"
// claim = "Numberで一致する大きなdevice/inodeでも、異なるfile/directory handleを認可しない"
// oracle = { type = "contract", ref = "src-electron/files/session-file-explorer-service.ts: openAuthorizedCandidate/confirmOpenedTarget" }
// fault = "identityをNumberへ丸め、隣接する別device/inodeを同一視する"
// observable = "bigint指定のstat呼出とinspectFile/listDirectoryのauthorization拒否Error"
// observation_boundary = "public-boundary"
// scope = "file/directory authorizationの整数identity精度"
// lifecycle = "permanent"
// impact = "別の実体のhandleを認可して内容を公開することを防ぐ"
// distinction = "実filesystemのinode採番に依存せず、Numberでは識別できない隣接値を各OSで確実に確認する"
// @end-test-value
/** 大きな整数の実体識別子を丸めず比較し、異なるハンドルを拒否することを検証する。 */
test("SessionFileExplorerService はNumberで一致する大きなidentityを区別する", async () => {
  const basePath = await mkdtemp(
    path.join(os.tmpdir(), "withmate-exact-identity-"),
  );
  const filePath = path.join(basePath, "document.pdf");
  await writeFile(filePath, "%PDF-1.7\nfixture");
  const first = 2n ** 53n;
  const second = first + 1n;
  assert.equal(Number(first), Number(second));
  try {
    for (const field of ["dev", "ino"] as const) {
      const identity = { dev: 1n, ino: 1n, [field]: first };
      const otherIdentity = { ...identity, [field]: second };
      const service = new SessionFileExplorerService({
        userDataPath: path.join(basePath, "data"),
        /** 正確な実体照合を確認するファイルやディレクトリに、同じルートから到達させる。 */
        getSessionContext: async () => ({
          workspacePath: basePath,
          parentSessionId: "session",
          allowedAdditionalDirectories: [],
        }),
        /** パスの識別情報を整数精度を保つ指定で取得していることを確認する。 */
        async statPath(target, options) {
          assert.deepEqual(options, { bigint: true });
          return Object.assign(await stat(target, options), identity);
        },
        /** 実ハンドルに比較用の識別情報を付けて返す。 */
        async openFile(target, flags) {
          const handle = await open(target, flags);
          return {
            /** ハンドル側でも正確な整数取得を要求し、照合で区別すべき実体情報を返す。 */
            async stat(options) {
              assert.deepEqual(options, { bigint: true });
              return Object.assign(await handle.stat(options), otherIdentity);
            },
            /** 実体の検査に使うハンドルの読み取りは既存の実装へ委ねる。 */
            read: (buffer, offset, length, position) =>
              handle.read(buffer, offset, length, position),
            /** 照合後に実ハンドルを解放できるようにする。 */
            close: () => handle.close(),
          };
        },
      });
      const request = {
        sessionId: "session",
        rootId: "workspace",
        relativePath: "document.pdf",
      };
      await assert.rejects(
        service.inspectFile(request),
        /resource path changed during authorization/,
      );
      await assert.rejects(
        service.listDirectory({ ...request, relativePath: "" }),
        /resource path changed during authorization/,
      );
    }
  } finally {
    await rm(basePath, { recursive: true, force: true });
  }
});

// @test-value v2
// kind = "security"
// claim = "認可したdirectory identityと異なるworker結果を返さない"
// oracle = { type = "contract", ref = "src-electron/files/session-file-explorer-service.ts: listDirectory" }
// fault = "workerが別directoryのdevice/inodeを返しても認可済みlistingとして受け入れる"
// observable = "listDirectoryのauthorization後identity拒否Error"
// observation_boundary = "public-boundary"
// scope = "SessionFileExplorerService directory worker identity"
// lifecycle = "permanent"
// impact = "worker resultのpath confusionで別directoryのentriesを公開することを防ぐ"
// distinction = "handleそのものの差し替えではなく、workerが返すidentity metadataの不一致を確認する"
// @end-test-value
/** ワーカーが返した一覧の実体と認可済みディレクトリが一致しなければ、項目を公開しない。 */
test("SessionFileExplorerService は認可した directory identity と異なる worker 結果を返さない", async () => {
  const basePath = await mkdtemp(
    path.join(os.tmpdir(), "withmate-directory-worker-auth-"),
  );
  const workspacePath = path.join(basePath, "workspace");
  const outsideDirectory = path.join(basePath, "outside");
  await mkdir(workspacePath, { recursive: true });
  await mkdir(outsideDirectory, { recursive: true });
  const outsideStats = await stat(outsideDirectory, { bigint: true });
  const service = new SessionFileExplorerService({
    userDataPath: path.join(basePath, "user-data"),
    /** ワーカーの結果と比較する、正規の作業領域を提供する。 */
    getSessionContext: async () => ({
      workspacePath,
      parentSessionId: "session-1",
      allowedAdditionalDirectories: [],
    }),
    /** ワーカー結果の実体が認可結果と一致しない状態を合成する。 */
    async listDirectory() {
      return {
        device: outsideStats.dev,
        inode: outsideStats.ino,
        entries: [
          {
            name: "secret.txt",
            kind: "file",
            byteLength: 6,
            modifiedAt: outsideStats.mtime.toISOString(),
          },
        ],
        maxConcurrentStats: 1,
      };
    },
  });
  try {
    await assert.rejects(
      () =>
        service.listDirectory({
          sessionId: "session-1",
          rootId: "workspace",
          relativePath: "",
        }),
      /The directory path changed after authorization\. Try again\./,
    );
  } finally {
    await rm(basePath, { recursive: true, force: true });
  }
});

// @test-value v2
// kind = "security"
// claim = "同じsize/mtimeに偽装された別fileへの置換をchunk readで検出して拒否する"
// oracle = { type = "contract", ref = "src-electron/files/session-file-explorer-service.ts: readFileChunk" }
// fault = "inspect時のfileを同じsize/mtimeの別fileへ置換してもchunk bytesを返す"
// observable = "readFileChunkのfile identity変更Error"
// observation_boundary = "public-boundary"
// scope = "SessionFileExplorerService.readFileChunk file identity"
// lifecycle = "permanent"
// impact = "mtime/sizeだけでは識別できない置換fileの内容をrendererへ渡すことを防ぐ"
// distinction = "通常のmtimeまたはsize変更ではなく、両方を維持した別inode置換を確認する"
// @end-test-value
/** サイズと更新時刻が同じでも別実体になったファイルは、検査時の版として読み取らない。 */
test("SessionFileExplorerService は同じ size と mtime の別 file へ置換された chunk read を拒否する", async () => {
  const basePath = await mkdtemp(
    path.join(os.tmpdir(), "withmate-file-identity-revision-"),
  );
  const workspacePath = path.join(basePath, "workspace");
  const targetPath = path.join(workspacePath, "replaceable.txt");
  const archivedPath = path.join(workspacePath, "original.txt");
  await mkdir(workspacePath, { recursive: true });
  await writeFile(targetPath, "same-size");
  const service = new SessionFileExplorerService({
    userDataPath: path.join(basePath, "user-data"),
    /** 版を固定して比較するファイルを、作業領域に属する参照として認可する。 */
    getSessionContext: async () => ({
      workspacePath,
      parentSessionId: "session-1",
      allowedAdditionalDirectories: [],
    }),
  });
  try {
    const descriptor = await service.inspectFile({
      sessionId: "session-1",
      rootId: "workspace",
      relativePath: "replaceable.txt",
    });
    const originalStats = await stat(targetPath);
    await rename(targetPath, archivedPath);
    await writeFile(targetPath, "same-size");
    await utimes(targetPath, originalStats.atime, originalStats.mtime);

    await assert.rejects(
      () =>
        service.readFileChunk({
          sessionId: "session-1",
          rootId: "workspace",
          relativePath: "replaceable.txt",
          offset: 0,
          length: descriptor.byteLength,
          expectedRevision: descriptor.revision,
        }),
      /The file changed while it was being read\. Reload and try again\./,
    );
  } finally {
    await rm(basePath, { recursive: true, force: true });
  }
});

// @test-value v2
// kind = "security"
// claim = "同じinode/size/mtimeを保った上書きでもctime差分をchunk readで検出して拒否する"
// oracle = { type = "contract", ref = "src-electron/files/session-file-explorer-service.ts: readFileChunk" }
// fault = "ctimeの変更を無視し、inspect時とは異なるfile内容をchunkとして返す"
// observable = "readFileChunkのrevision変更Error"
// observation_boundary = "public-boundary"
// scope = "SessionFileExplorerService.readFileChunk ctime revision"
// lifecycle = "permanent"
// impact = "同一inodeに見える上書きからstaleまたは不正なfile内容を公開することを防ぐ"
// distinction = "別inode置換とは別に、inode/size/mtimeが同じでもctimeを用いて検出する"
// @end-test-value
/** 実体識別子・サイズ・更新時刻が同じでも、状態変更時刻が違えば検査時の内容として返さない。 */
test("SessionFileExplorerService は同じ inode / size / mtime へ偽装した上書きを拒否する", async () => {
  const basePath = await mkdtemp(
    path.join(os.tmpdir(), "withmate-file-ctime-revision-"),
  );
  const workspacePath = path.join(basePath, "workspace");
  const targetPath = path.join(workspacePath, "mutable.txt");
  await mkdir(workspacePath, { recursive: true });
  await writeFile(targetPath, "original");
  const originalStats = await stat(targetPath, { bigint: true });
  const ctimeChangedStats = Object.assign(
    Object.create(Object.getPrototypeOf(originalStats)) as BigIntStats,
    originalStats,
    {
      ctimeMs: originalStats.ctimeMs + 1n,
      ctimeNs: originalStats.ctimeNs + 1_000_000n,
      ctime: new Date(Number(originalStats.ctimeMs + 1n)),
    },
  );
  let exposeChangedCtime = false;
  const service = new SessionFileExplorerService({
    userDataPath: path.join(basePath, "user-data"),
    /** 変更検出の比較元になるファイルを、会話の作業領域に置く。 */
    getSessionContext: async () => ({
      workspacePath,
      parentSessionId: "session-1",
      allowedAdditionalDirectories: [],
    }),
    /** 読取時の属性を段階的に差し替えられるよう、実ハンドルを包む。 */
    async openFile(filePath, flags) {
      const handle = await open(filePath, flags);
      let statCalls = 0;
      return {
        /** 版検査の前後で、状態変更時刻を除く属性が同じ情報を返す。 */
        async stat() {
          statCalls += 1;
          return exposeChangedCtime && statCalls > 1
            ? ctimeChangedStats
            : originalStats;
        },
        /** 内容の読み取りは、版情報を制御しているのと同じ実ハンドルへ委譲する。 */
        read: (buffer, offset, length, position) =>
          handle.read(buffer, offset, length, position),
        /** 版の検証に使った接続を閉じる。 */
        close: () => handle.close(),
      };
    },
  });
  try {
    const descriptor = await service.inspectFile({
      sessionId: "session-1",
      rootId: "workspace",
      relativePath: "mutable.txt",
    });
    assert.equal(ctimeChangedStats.dev, originalStats.dev);
    assert.equal(ctimeChangedStats.ino, originalStats.ino);
    assert.equal(ctimeChangedStats.size, originalStats.size);
    assert.equal(ctimeChangedStats.mtimeMs, originalStats.mtimeMs);
    assert.notEqual(ctimeChangedStats.ctimeMs, originalStats.ctimeMs);
    exposeChangedCtime = true;

    await assert.rejects(
      () =>
        service.readFileChunk({
          sessionId: "session-1",
          rootId: "workspace",
          relativePath: "mutable.txt",
          offset: 0,
          length: descriptor.byteLength,
          expectedRevision: descriptor.revision,
        }),
      /The file changed while it was being read\. Reload and try again\./,
    );
  } finally {
    await rm(basePath, { recursive: true, force: true });
  }
});

// @test-value v2
// kind = "security"
// claim = "inspection read中にfileが変更された場合はdescriptorを返さず拒否する"
// oracle = { type = "contract", ref = "src-electron/files/session-file-explorer-service.ts: inspectFile" }
// fault = "inspection開始後に変更されたfileのmetadataとrevisionをdescriptorとして返す"
// observable = "inspectFileのinspection変更検出Error"
// observation_boundary = "public-boundary"
// scope = "SessionFileExplorerService.inspectFile read identity"
// lifecycle = "permanent"
// impact = "rendererが変更途中のfileを有効なpreview descriptorとして扱うことを防ぐ"
// distinction = "chunk read後のrevision検出とは別に、descriptor生成中のread raceを確認する"
// @end-test-value
/** 検査のための先頭読取中に対象が変わったときは、有効な記述子を組み立てない。 */
test("SessionFileExplorerService は inspection read 中の file 変更を descriptor にしない", async () => {
  const basePath = await mkdtemp(
    path.join(os.tmpdir(), "withmate-file-inspection-race-"),
  );
  const workspacePath = path.join(basePath, "workspace");
  const targetPath = path.join(workspacePath, "changing.txt");
  await mkdir(workspacePath, { recursive: true });
  await writeFile(targetPath, "original");
  const service = new SessionFileExplorerService({
    userDataPath: path.join(basePath, "user-data"),
    /** 検査対象がある作業領域だけを許可する。 */
    getSessionContext: async () => ({
      workspacePath,
      parentSessionId: "session-1",
      allowedAdditionalDirectories: [],
    }),
    /** 検査のための読み取りに変更を差し込めるよう、実ハンドルを包む。 */
    async openFile(filePath, flags) {
      const handle = await open(filePath, flags);
      return {
        /** 取得する版情報は同じ実ハンドルの状態を参照する。 */
        stat: (options) => handle.stat(options),
        /** 検査用バイトの取得と呼出元への返却の間にファイルの変更を挟む。 */
        async read(buffer, offset, length, position) {
          const result = await handle.read(buffer, offset, length, position);
          await writeFile(targetPath, "modified content");
          return result;
        },
        /** 検査結果がエラーになった場合も実ハンドルを閉じられるようにする。 */
        close: () => handle.close(),
      };
    },
  });
  try {
    await assert.rejects(
      () =>
        service.inspectFile({
          sessionId: "session-1",
          rootId: "workspace",
          relativePath: "changing.txt",
        }),
      /The file changed during inspection\. Reload and try again\./,
    );
  } finally {
    await rm(basePath, { recursive: true, force: true });
  }
});
