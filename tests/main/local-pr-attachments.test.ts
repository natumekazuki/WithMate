import assert from "node:assert/strict";
import {
  link,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import {
  authorizeLocalPrImage,
  importLocalPrPickedImage,
  saveLocalPrClipboardImage,
} from "../../src-electron/local-pr/local-pr-attachments.js";
import { SessionFileExplorerService } from "../../src-electron/files/session-file-explorer-service.js";
import { formatMarkdownImageReference } from "../../src-shared/files/composer-image-reference.js";

/** クリップボード画像は Session Files と独立して保持され、先に保存されたデータを上書きしない。 */
test("PR clipboard images are stored in the PR attachment directory", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "withmate-pr-attachment-"));
  /** 検証が終わったら、テスト専用の PR 添付ルートだけを削除する。 */
  t.after(() => rm(root, { recursive: true, force: true }));
  const bytes = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const first = await saveLocalPrClipboardImage(root, {
    mimeType: "image/png",
    data: bytes.buffer,
  });
  const second = await saveLocalPrClipboardImage(root, {
    mimeType: "image/png",
    data: bytes.buffer,
  });
  assert.notEqual(first, second);
  assert.equal(path.dirname(first), path.join(root, "local-pr-attachments"));
  assert.deepEqual(await readFile(first), Buffer.from(bytes));
  await assert.rejects(() =>
    saveLocalPrClipboardImage(root, {
      mimeType: "application/octet-stream",
      data: bytes.buffer,
    }),
  );
});

/** 保存済み本文やコメントのローカル画像は、場所を問わず閲覧元Sessionなしで取得できる。 */
test("saved PR descriptions and comments can show referenced local images without a viewing Session", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "withmate-pr-crew-"));
  /** このテスト専用の共有フォルダーと画像を片付ける。 */
  t.after(() => rm(root, { recursive: true, force: true }));
  const fixtureDirectory = path.join(root, "crew-files", "author");
  const nested = path.join(fixtureDirectory, "screenshots");
  const otherCrew = path.join(root, "crew-files", "other");
  await mkdir(nested, { recursive: true });
  await mkdir(otherCrew, { recursive: true });
  const bytes = Buffer.from("89504e470d0a1a0a", "hex");
  const screenshot = path.join(nested, "before.png");
  const unlisted = path.join(nested, "unlisted.png");
  const unrelated = path.join(otherCrew, "before.png");
  for (const file of [screenshot, unlisted, unrelated])
    await writeFile(file, bytes);
  const alias = path.join(fixtureDirectory, "aliased");
  await symlink(otherCrew, alias, "junction");
  const aliased = path.join(alias, "before.png");
  const attachment = {
    description: [screenshot, unrelated, aliased]
      .map(formatMarkdownImageReference)
      .join("\n"),
  };
  const reader = new SessionFileExplorerService({
    userDataPath: root,
    /** 閲覧元のSessionに依存したら失敗させる。 */
    getSessionContext: () => assert.fail("Must not read a viewing Session"),
  });
  const target = pathToFileURL(screenshot).href;
  const directory = await authorizeLocalPrImage(root, target, attachment);
  const descriptor = await reader.inspectImage(
    { target, sessionId: "" },
    directory,
  );
  const chunk = await reader.readImageChunk(
    {
      target,
      sessionId: "",
      offset: 0,
      length: bytes.length,
      expectedRevision: descriptor.revision,
    },
    directory,
  );
  assert.deepEqual(Buffer.from(chunk.data), bytes);
  const comment = {
    ...attachment,
    comment: true,
    description: [
      "---",
      `example: ${formatMarkdownImageReference(unlisted)}`,
      "---",
      formatMarkdownImageReference(screenshot),
      "See the figure.[^figure]",
      "",
      `[^figure]: ${formatMarkdownImageReference(unrelated)}`,
      "",
      `\`${formatMarkdownImageReference(unlisted)}\``,
      `\\${formatMarkdownImageReference(unlisted)}`,
      "\`\`\`md",
      formatMarkdownImageReference(aliased),
      "\`\`\`",
      "$$",
      formatMarkdownImageReference(unlisted),
      "$$",
    ].join("\n"),
  };
  assert.equal(await authorizeLocalPrImage(root, target, comment), directory);
  const externalTarget = pathToFileURL(unrelated).href;
  for (const source of [attachment, comment]) {
    const allowed = await authorizeLocalPrImage(root, externalTarget, source);
    const external = await reader.inspectImage(
      { target: externalTarget, sessionId: "" },
      allowed,
    );
    const content = await reader.readImageChunk(
      {
        target: externalTarget,
        sessionId: "",
        offset: 0,
        length: bytes.length,
        expectedRevision: external.revision,
      },
      allowed,
    );
    assert.deepEqual(Buffer.from(content.data), bytes);
  }
  for (const example of [unlisted, aliased]) {
    await assert.rejects(
      () => authorizeLocalPrImage(root, pathToFileURL(example).href, comment),
      /not attached/,
    );
  }
  await assert.rejects(
    () => authorizeLocalPrImage(root, pathToFileURL(unlisted).href, attachment),
    /not attached/,
  );
  const invalidImage = path.join(otherCrew, "not-image.png");
  await writeFile(invalidImage, "not an image");
  const invalidTarget = pathToFileURL(invalidImage).href;
  const invalidSource = {
    description: formatMarkdownImageReference(invalidImage),
  };
  const invalidAllowed = await authorizeLocalPrImage(
    root,
    invalidTarget,
    invalidSource,
  );
  await assert.rejects(() =>
    reader.inspectImage(
      { target: invalidTarget, sessionId: "" },
      invalidAllowed,
    ),
  );
  const aliasTarget = pathToFileURL(aliased).href;
  const aliasDirectory = await authorizeLocalPrImage(
    root,
    aliasTarget,
    attachment,
  );
  assert.equal(
    (
      await reader.inspectImage(
        { target: aliasTarget, sessionId: "" },
        aliasDirectory,
      )
    ).kind,
    "image",
  );
});

/** 画像は同じウィンドウで選んだ未保存添付か、保存済みの当該 PR の参照だけを Session なしで取得する。 */
test("standalone PR image preview and saved read share the managed attachment boundary", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "withmate pr image "));
  /** テストが作ったルートと、選択元・管理添付だけを片付ける。 */
  t.after(() => rm(root, { recursive: true, force: true }));
  const original = path.join(root, "from picker.png");
  const bytes = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR4nGP4DwABAQEAbmhNFAAAAABJRU5ErkJggg==",
    "base64",
  );
  await writeFile(original, bytes);
  const attached = await importLocalPrPickedImage(root, original);
  const reference = formatMarkdownImageReference(attached);
  const target = pathToFileURL(attached).href;
  const reader = new SessionFileExplorerService({
    userDataPath: root,
    /** Session を検索した場合、共通画像の読み取り経路の不備として失敗させる。 */
    getSessionContext: () => assert.fail("Must not read a Session"),
  });
  const directory = await authorizeLocalPrImage(root, target, {
    picked: new Set([attached]),
  });
  assert.equal(
    await authorizeLocalPrImage(root, target, { description: reference }),
    null,
  );
  const descriptor = await reader.inspectImage(
    { target, sessionId: "" },
    directory,
  );
  assert.equal(descriptor.mimeType, "image/png");
  await rm(original);
  const chunk = await reader.readImageChunk(
    {
      target,
      sessionId: "",
      offset: 0,
      length: bytes.length,
      expectedRevision: descriptor.revision,
    },
    directory,
  );
  assert.deepEqual(Buffer.from(chunk.data), bytes);
  await assert.rejects(
    () => authorizeLocalPrImage(root, target, { picked: new Set() }),
    /not attached/,
  );
  await assert.rejects(
    () =>
      authorizeLocalPrImage(root, target, {
        description: "Another PR",
      }),
    /not attached/,
  );
  assert.equal(
    await authorizeLocalPrImage(root, original, {
      description: formatMarkdownImageReference(original),
    }),
    null,
  );
  // 管理名を持つパスでも、他の実体へのハードリンクを許可しない。
  await link(attached, original);
  await assert.rejects(
    () => reader.inspectImage({ target, sessionId: "" }, directory),
    /not a managed image/,
  );
});
