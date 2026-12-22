import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";

import { CharacterStorage } from "../../src-electron/character/character-storage.js";
import {
  APP_DATABASE_V6_FILENAME,
  ensureV6Schema,
} from "../../src-electron/storage/database-schema-v6.js";
import { UNKNOWN_CHARACTER_OWNER_ID } from "../../src-shared/character/character-owner.js";
import {
  CHARACTER_DEFINITION_MAX_CHARACTERS,
  CHARACTER_DEFINITION_SCHEMA,
} from "../../src-shared/character/character-definition.js";

/** 指定した名前で保存時の定義検証を通る最小限の Character Markdown を組み立てる。 */
function validDefinition(name: string): string {
  return `---
schema: ${CHARACTER_DEFINITION_SCHEMA}
name: "${name}"
description: ""
---

# Character Runtime Definition

## Identity
- ${name}
`;
}

/** 試験ごとに DB とユーザーデータ用の一時領域を分離し、まとめて破棄できるようにする。 */
async function createTempPaths(): Promise<{
  dbPath: string;
  userDataPath: string;
  cleanup: () => Promise<void>;
}> {
  const tmpDir = await mkdtemp(
    path.join(os.tmpdir(), "withmate-character-storage-"),
  );
  return {
    dbPath: path.join(tmpDir, "withmate-v4.db"),
    userDataPath: path.join(tmpDir, "user-data"),
    /** 試験が作成した一時ディレクトリを、ファイル解放の遅れを見込んで再試行付きで削除する。 */
    cleanup: async () => {
      await rm(tmpDir, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 50,
      });
    },
  };
}

/** Character の永続化・画像の管理と、実行時に保存済み定義を扱う境界を確認する。 */
describe("CharacterStorage", () => {
  /** メタデータだけ変えても保存済み snapshot 全体を保ち、本文変更時は本文と内容を示すハッシュ・サイズだけが更新対象になることを確かめる。 */
  it("定義変更だけをrefreshし、同一本文ではsnapshot全体を保持する", async () => {
    const { dbPath, userDataPath, cleanup } = await createTempPaths();
    const storage = new CharacterStorage(dbPath, userDataPath);
    try {
      const character = await storage.createCharacter({
        name: "Mia",
        definitionMarkdown: validDefinition("Mia"),
      });
      const initial = await storage.refreshRuntimeSnapshot(character.id, null);
      assert.equal(initial.characterId, character.id);
      assert.equal(initial.name, character.name);
      const previous = { ...initial, snapshotAt: "2020-01-01T00:00:00.000Z" };
      await storage.updateCharacterMetadata({
        characterId: character.id,
        name: "Renamed",
        description: "new metadata",
        iconFilePath: "new-icon.png",
        theme: { main: "#123456", sub: "#654321" },
      });
      assert.deepEqual(
        await storage.refreshRuntimeSnapshot(character.id, previous),
        previous,
      );
      const changed =
        validDefinition("Changed") + "\n- refreshed instruction\n";
      await writeFile(
        path.join(storage.getCharacterDirectory(character.id), "character.md"),
        changed,
      );
      const refreshed = await storage.refreshRuntimeSnapshot(
        character.id,
        previous,
      );
      assert.deepEqual(refreshed, {
        ...previous,
        definitionMarkdown: changed,
        definitionSha256: createHash("sha256")
          .update(changed, "utf8")
          .digest("hex"),
        definitionByteSize: Buffer.byteLength(changed, "utf8"),
        snapshotAt: refreshed.snapshotAt,
      });
      assert.notEqual(refreshed.snapshotAt, previous.snapshotAt);
      assert.deepEqual(
        await storage.refreshRuntimeSnapshot(character.id, refreshed),
        refreshed,
      );
    } finally {
      storage.close();
      await cleanup();
    }
  });

  /** アーカイブ後に定義ファイルが消えても、再起動後は保存済み snapshot をそのまま返し、保存がなければ失敗することを確認する。 */
  it("archive後の再起動ではcanonicalが欠落しても保存済みsnapshotを返す", async () => {
    const { dbPath, userDataPath, cleanup } = await createTempPaths();
    let storage = new CharacterStorage(dbPath, userDataPath);
    try {
      const character = await storage.createCharacter({ name: "Mia" });
      const previous = await storage.refreshRuntimeSnapshot(character.id, null);
      await storage.archiveCharacter(character.id);
      await rm(
        path.join(storage.getCharacterDirectory(character.id), "character.md"),
      );
      storage.close();
      storage = new CharacterStorage(dbPath, userDataPath);
      assert.deepEqual(
        await storage.refreshRuntimeSnapshot(character.id, previous),
        previous,
      );
      await assert.rejects(
        storage.refreshRuntimeSnapshot(character.id, null),
        /no saved runtime snapshot/,
      );
    } finally {
      storage.close();
      await cleanup();
    }
  });

  /** 不正な定義や読込み失敗、所有者の不一致や欠落で refresh を拒否し、渡された snapshot は変更しないことを確認する。 */
  it("無効定義・読込失敗・owner不一致をrejectしsnapshotを保護する", async () => {
    const { dbPath, userDataPath, cleanup } = await createTempPaths();
    const storage = new CharacterStorage(dbPath, userDataPath);
    try {
      const character = await storage.createCharacter({ name: "Mia" });
      const previous = await storage.refreshRuntimeSnapshot(character.id, null);
      const saved = structuredClone(previous);
      const definitionPath = path.join(
        storage.getCharacterDirectory(character.id),
        "character.md",
      );
      await writeFile(definitionPath, "invalid");
      await assert.rejects(
        storage.refreshRuntimeSnapshot(character.id, previous),
        /validation failed/,
      );
      await rm(definitionPath);
      await assert.rejects(
        storage.refreshRuntimeSnapshot(character.id, previous),
        /ENOENT/,
      );
      await mkdir(definitionPath);
      await assert.rejects(
        storage.refreshRuntimeSnapshot(character.id, previous),
      );
      await assert.rejects(
        storage.refreshRuntimeSnapshot("other", previous),
        /owner does not match/,
      );
      await assert.rejects(
        storage.refreshRuntimeSnapshot("missing", null),
        /could not be found/,
      );
      await assert.rejects(
        storage.refreshRuntimeSnapshot(UNKNOWN_CHARACTER_OWNER_ID, null),
        /unresolved/,
      );
      assert.deepEqual(previous, saved);
    } finally {
      storage.close();
      await cleanup();
    }
  });

  /** 複数の Character を保存すると更新順に並び、保存した定義ファイルと再取得したメタデータが一致することを確かめる。 */
  it("複数 Character を作成し definition file / updated順のlistを保持する", async () => {
    const { dbPath, userDataPath, cleanup } = await createTempPaths();
    let storage: CharacterStorage | null = null;

    try {
      storage = new CharacterStorage(dbPath, userDataPath);
      const mia = await storage.createCharacter({
        name: "Mia",
        description: "First character",
        iconFilePath: "assets/my  icon.png",
        definitionMarkdown: validDefinition("Mia"),
        notesMarkdown: "# Character Notes\n",
      });
      const noa = await storage.createCharacter({
        name: "Noa",
        definitionMarkdown: validDefinition("Noa"),
        theme: { main: "#112233", sub: "#445566" },
      });

      assert.equal(mia.id, "mia");
      assert.equal(
        mia.iconFilePath,
        path.join(userDataPath, "assets/my  icon.png"),
      );
      assert.deepEqual(
        storage.listCharacters().map((character) => character.id),
        ["noa", "mia"],
      );

      const definitionPath = path.join(
        userDataPath,
        "characters",
        "mia",
        "character.md",
      );
      assert.match(await readFile(definitionPath, "utf8"), /name: "Mia"/);

      const detail = await storage.getCharacter("noa");
      assert.equal(detail?.theme.main, "#112233");
      assert.match(detail?.definitionMarkdown ?? "", /name: "Noa"/);
    } finally {
      storage?.close();
      await cleanup();
    }
  });

  /** 作成時に外部の画像を管理領域へバイト単位でコピーし、公開絶対パスと DB 相対パスがコピー先を指すことを確認する。 */
  it("createCharacter は外部 icon 画像を Character directory へコピーして表示可能 path を返す", async () => {
    const { dbPath, userDataPath, cleanup } = await createTempPaths();
    let storage: CharacterStorage | null = null;

    try {
      const sourceIconPath = path.join(
        path.dirname(userDataPath),
        "source-icon.jpg",
      );
      const sourceIconContent = Buffer.from([
        0xff, 0xd8, 0xff, 0x00, 0x01, 0x02,
      ]);
      await writeFile(sourceIconPath, sourceIconContent);

      storage = new CharacterStorage(dbPath, userDataPath);
      const mia = await storage.createCharacter({
        name: "Mia",
        iconFilePath: sourceIconPath,
        definitionMarkdown: validDefinition("Mia"),
      });
      const expectedIconPath = path.join(
        userDataPath,
        "characters",
        "mia",
        "icon.jpg",
      );

      assert.equal(mia.iconFilePath, expectedIconPath);
      assert.equal(
        (await storage.getCharacter(mia.id))?.iconFilePath,
        expectedIconPath,
      );
      assert.equal(
        (await readFile(expectedIconPath)).equals(sourceIconContent),
        true,
      );

      const db = new DatabaseSync(dbPath);
      try {
        const row = db
          .prepare("SELECT icon_file_path FROM characters WHERE id = ?")
          .get(mia.id) as {
          icon_file_path: string;
        };
        assert.equal(row.icon_file_path, "characters/mia/icon.jpg");
      } finally {
        db.close();
      }
    } finally {
      storage?.close();
      await cleanup();
    }
  });

  /** メタデータ更新時に外部画像を管理領域へ取り込み、名前だけの再保存でも画像の実体と DB の相対参照が残ることを確かめる。 */
  it("updateCharacterMetadata は外部 icon 画像をコピーし、icon 未変更の保存で managed relative path を維持する", async () => {
    const { dbPath, userDataPath, cleanup } = await createTempPaths();
    let storage: CharacterStorage | null = null;

    try {
      storage = new CharacterStorage(dbPath, userDataPath);
      const mia = await storage.createCharacter({
        name: "Mia",
        definitionMarkdown: validDefinition("Mia"),
      });
      const sourceIconPath = path.join(
        path.dirname(userDataPath),
        "source-icon.png",
      );
      const sourceIconContent = Buffer.from([
        0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02,
      ]);
      await writeFile(sourceIconPath, sourceIconContent);

      const updated = await storage.updateCharacterMetadata({
        characterId: mia.id,
        iconFilePath: sourceIconPath,
      });
      const expectedIconPath = path.join(
        userDataPath,
        "characters",
        "mia",
        "icon.png",
      );

      assert.equal(updated.iconFilePath, expectedIconPath);
      assert.equal(
        (await readFile(expectedIconPath)).equals(sourceIconContent),
        true,
      );

      const renamed = await storage.updateCharacterMetadata({
        characterId: mia.id,
        name: "Mia Prime",
      });

      assert.equal(renamed.iconFilePath, expectedIconPath);
      assert.equal(
        (await readFile(expectedIconPath)).equals(sourceIconContent),
        true,
      );

      const db = new DatabaseSync(dbPath);
      try {
        const row = db
          .prepare("SELECT icon_file_path FROM characters WHERE id = ?")
          .get(mia.id) as {
          icon_file_path: string;
        };
        assert.equal(row.icon_file_path, "characters/mia/icon.png");
      } finally {
        db.close();
      }
    } finally {
      storage?.close();
      await cleanup();
    }
  });

  /** 管理領域の PNG を JPEG に差し替えると古い PNG だけを削除し、公開パスと画像内容が JPEG に切り替わることを確認する。 */
  it("updateCharacterMetadata は managed icon 置換時に旧 icon ファイルを削除する", async () => {
    const { dbPath, userDataPath, cleanup } = await createTempPaths();
    let storage: CharacterStorage | null = null;

    try {
      storage = new CharacterStorage(dbPath, userDataPath);
      const mia = await storage.createCharacter({
        name: "Mia",
        definitionMarkdown: validDefinition("Mia"),
      });
      const sourcePngPath = path.join(
        path.dirname(userDataPath),
        "source-icon.png",
      );
      const sourceJpgPath = path.join(
        path.dirname(userDataPath),
        "source-icon.jpg",
      );
      const sourcePngContent = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x01]);
      const sourceJpgContent = Buffer.from([0xff, 0xd8, 0xff, 0x02]);
      await writeFile(sourcePngPath, sourcePngContent);
      await writeFile(sourceJpgPath, sourceJpgContent);

      await storage.updateCharacterMetadata({
        characterId: mia.id,
        iconFilePath: sourcePngPath,
      });
      const oldIconPath = path.join(
        userDataPath,
        "characters",
        "mia",
        "icon.png",
      );
      await access(oldIconPath);

      const updated = await storage.updateCharacterMetadata({
        characterId: mia.id,
        iconFilePath: sourceJpgPath,
      });
      const nextIconPath = path.join(
        userDataPath,
        "characters",
        "mia",
        "icon.jpg",
      );

      assert.equal(updated.iconFilePath, nextIconPath);
      assert.equal(
        (await readFile(nextIconPath)).equals(sourceJpgContent),
        true,
      );
      await assert.rejects(access(oldIconPath));
    } finally {
      storage?.close();
      await cleanup();
    }
  });

  /** 同じ管理ファイルをパスの別表記で指定し直しても、差し替えとして画像を削除しないことを確かめる。 */
  it("updateCharacterMetadata は managed icon の相対 path alias で同じファイルを削除しない", async () => {
    const { dbPath, userDataPath, cleanup } = await createTempPaths();
    let storage: CharacterStorage | null = null;

    try {
      storage = new CharacterStorage(dbPath, userDataPath);
      const mia = await storage.createCharacter({
        name: "Mia",
        definitionMarkdown: validDefinition("Mia"),
      });
      const sourceIconPath = path.join(
        path.dirname(userDataPath),
        "source-icon.png",
      );
      const sourceIconContent = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x03]);
      await writeFile(sourceIconPath, sourceIconContent);

      await storage.updateCharacterMetadata({
        characterId: mia.id,
        iconFilePath: sourceIconPath,
      });
      const managedIconPath = path.join(
        userDataPath,
        "characters",
        mia.id,
        "icon.png",
      );

      const updated = await storage.updateCharacterMetadata({
        characterId: mia.id,
        iconFilePath:
          process.platform === "win32"
            ? `CHARACTERS/${mia.id.toUpperCase()}/./ICON.PNG`
            : `characters/${mia.id}/./icon.png`,
      });

      await access(updated.iconFilePath);
      assert.equal(
        (await readFile(managedIconPath)).equals(sourceIconContent),
        true,
      );
    } finally {
      storage?.close();
      await cleanup();
    }
  });

  /** 画像が未指定なら既存値を保ち、不正な型なら他のメタデータも変えずに拒否し、空文字による解除だけが画像を消すことを確認する。 */
  it("updateCharacterMetadata は iconFilePath の未指定・解除・不正な runtime 型を区別する", async () => {
    const { dbPath, userDataPath, cleanup } = await createTempPaths();
    let storage: CharacterStorage | null = null;

    try {
      storage = new CharacterStorage(dbPath, userDataPath);
      const mia = await storage.createCharacter({
        name: "Mia",
        definitionMarkdown: validDefinition("Mia"),
      });
      const sourceIconPath = path.join(
        path.dirname(userDataPath),
        "source-icon.png",
      );
      const sourceIconContent = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x04]);
      await writeFile(sourceIconPath, sourceIconContent);
      const before = await storage.updateCharacterMetadata({
        characterId: mia.id,
        iconFilePath: sourceIconPath,
      });
      const unchanged = await storage.updateCharacterMetadata({
        characterId: mia.id,
        name: "Mia Prime",
        iconFilePath: undefined,
      });
      assert.equal(unchanged.iconFilePath, before.iconFilePath);
      assert.equal(
        (await readFile(before.iconFilePath)).equals(sourceIconContent),
        true,
      );

      await assert.rejects(
        storage.updateCharacterMetadata({
          characterId: mia.id,
          name: "Mutated",
          iconFilePath: null as unknown as string,
        }),
        /Character icon path must be a string\./,
      );

      const after = await storage.getCharacter(mia.id);
      assert.equal(after?.name, "Mia Prime");
      assert.equal(after?.iconFilePath, before.iconFilePath);
      assert.equal(
        (await readFile(before.iconFilePath)).equals(sourceIconContent),
        true,
      );

      const cleared = await storage.updateCharacterMetadata({
        characterId: mia.id,
        iconFilePath: "",
      });
      assert.equal(cleared.iconFilePath, "");
      await assert.rejects(access(before.iconFilePath));
    } finally {
      storage?.close();
      await cleanup();
    }
  });

  /** 非対応形式、URL、通常ファイルでない入力、サイズ超過を拒否し、保存行や管理ディレクトリを残さないことを確かめる。 */
  it("createCharacter は PNG / JPEG 以外、画像ではない path、大きすぎる icon を拒否する", async () => {
    const { dbPath, userDataPath, cleanup } = await createTempPaths();
    let storage: CharacterStorage | null = null;

    try {
      storage = new CharacterStorage(dbPath, userDataPath);
      const textPath = path.join(path.dirname(userDataPath), "not-image.txt");
      const gifPath = path.join(path.dirname(userDataPath), "legacy-icon.gif");
      const directoryIconPath = path.join(
        path.dirname(userDataPath),
        "directory-icon.png",
      );
      const largePngPath = path.join(
        path.dirname(userDataPath),
        "large-icon.png",
      );
      await writeFile(textPath, "not an image", "utf8");
      await writeFile(gifPath, Buffer.from("GIF89a", "ascii"));
      await mkdir(directoryIconPath);
      await writeFile(largePngPath, Buffer.alloc(10 * 1024 * 1024 + 1));

      await assert.rejects(
        storage.createCharacter({
          name: "Invalid Runtime Icon",
          iconFilePath: null as unknown as string,
          definitionMarkdown: validDefinition("Invalid Runtime Icon"),
        }),
        /Character icon path must be a string\./,
      );
      await assert.rejects(
        storage.createCharacter({
          name: "Text Icon",
          iconFilePath: textPath,
          definitionMarkdown: validDefinition("Text Icon"),
        }),
        /Character icon must be a PNG, JPG, or JPEG image file\./,
      );
      await assert.rejects(
        storage.createCharacter({
          name: "GIF Icon",
          iconFilePath: gifPath,
          definitionMarkdown: validDefinition("GIF Icon"),
        }),
        /Character icon must be a PNG, JPG, or JPEG image file\./,
      );
      await assert.rejects(
        storage.createCharacter({
          name: "Relative WebP Icon",
          iconFilePath: "assets/icon.webp",
          definitionMarkdown: validDefinition("Relative WebP Icon"),
        }),
        /Character icon must be a PNG, JPG, or JPEG image file\./,
      );
      await assert.rejects(
        storage.createCharacter({
          name: "File URL Icon",
          iconFilePath: "file:///C:/icons/icon.png",
          definitionMarkdown: validDefinition("File URL Icon"),
        }),
        /local file path/,
      );
      await assert.rejects(
        storage.createCharacter({
          name: "Directory Icon",
          iconFilePath: directoryIconPath,
          definitionMarkdown: validDefinition("Directory Icon"),
        }),
        /Character icon must be a regular file\./,
      );
      await assert.rejects(
        storage.createCharacter({
          name: "Large Icon",
          iconFilePath: largePngPath,
          definitionMarkdown: validDefinition("Large Icon"),
        }),
        /10 MiB/,
      );
      assert.equal(storage.listCharacters({ includeArchived: true }).length, 0);
      assert.deepEqual(
        await readdir(path.join(userDataPath, "characters")),
        [],
      );
    } finally {
      storage?.close();
      await cleanup();
    }
  });

  /** 既存の非対応画像は同一参照として保持しつつ、新規の非対応拡張子への差し替えは拒否することを確かめる。 */
  it("updateCharacterMetadata は既存の非対応 icon を未変更で保持できるが、新しい非対応 icon への差し替えは拒否する", async () => {
    const { dbPath, userDataPath, cleanup } = await createTempPaths();
    let storage: CharacterStorage | null = null;

    try {
      storage = new CharacterStorage(dbPath, userDataPath);
      const mia = await storage.createCharacter({
        name: "Mia",
        definitionMarkdown: validDefinition("Mia"),
      });
      const legacyIconPath = path.join(
        userDataPath,
        "characters",
        mia.id,
        "icon.webp",
      );
      await writeFile(legacyIconPath, Buffer.from("legacy webp"));

      const db = new DatabaseSync(dbPath);
      try {
        db.prepare("UPDATE characters SET icon_file_path = ? WHERE id = ?").run(
          `characters/${mia.id}/icon.webp`,
          mia.id,
        );
      } finally {
        db.close();
      }

      const differentlyFormattedWindowsPath = legacyIconPath
        .replaceAll("\\", "/")
        .replace(
          /^([A-Z]):/,
          (_match, drive: string) => `${drive.toLowerCase()}:`,
        )
        .replace("/characters/", "/CHARACTERS/")
        .replace("/icon.webp", "/ICON.WEBP");
      const updated = await storage.updateCharacterMetadata({
        characterId: mia.id,
        name: "Mia Prime",
        iconFilePath:
          process.platform === "win32"
            ? differentlyFormattedWindowsPath
            : legacyIconPath,
      });

      assert.equal(updated.name, "Mia Prime");
      assert.equal(updated.iconFilePath, legacyIconPath);
      assert.equal(await readFile(legacyIconPath, "utf8"), "legacy webp");

      const replacementPath = path.join(
        path.dirname(userDataPath),
        "replacement.gif",
      );
      await writeFile(replacementPath, Buffer.from("GIF89a", "ascii"));
      await assert.rejects(
        storage.updateCharacterMetadata({
          characterId: mia.id,
          iconFilePath: replacementPath,
        }),
        /Character icon must be a PNG, JPG, or JPEG image file\./,
      );
    } finally {
      storage?.close();
      await cleanup();
    }
  });

  /** 同一の旧 data URI は保持するが、scheme の変更や POSIX パス中の区切りの差を同一パスと見なさないことを確認する。 */
  it("既存 icon の同一参照判定は scheme と POSIX path を Windows path として正規化しない", async () => {
    const { dbPath, userDataPath, cleanup } = await createTempPaths();
    let storage: CharacterStorage | null = null;

    try {
      storage = new CharacterStorage(dbPath, userDataPath);
      const mia = await storage.createCharacter({
        name: "Mia",
        definitionMarkdown: validDefinition("Mia"),
      });
      const db = new DatabaseSync(dbPath);
      try {
        db.prepare("UPDATE characters SET icon_file_path = ? WHERE id = ?").run(
          "data:image/webp;base64,AAAA",
          mia.id,
        );
        assert.equal(
          (
            await storage.updateCharacterMetadata({
              characterId: mia.id,
              iconFilePath: "data:image/webp;base64,AAAA",
            })
          ).iconFilePath,
          "data:image/webp;base64,AAAA",
        );
        await assert.rejects(
          storage.updateCharacterMetadata({
            characterId: mia.id,
            iconFilePath: "DATA:image/webp;base64,AAAA",
          }),
          /local file path/,
        );

        db.prepare("UPDATE characters SET icon_file_path = ? WHERE id = ?").run(
          "/legacy/muse/icon.webp",
          mia.id,
        );
        await assert.rejects(
          storage.updateCharacterMetadata({
            characterId: mia.id,
            iconFilePath: "/legacy/muse\\icon.webp",
          }),
          /Character icon must be a PNG, JPG, or JPEG image file\./,
        );
      } finally {
        db.close();
      }
    } finally {
      storage?.close();
      await cleanup();
    }
  });

  /** 旧既定フラグがあるDBを更新して開き直し、定義と明示指定による起動を維持する。 */
  it("旧既定フラグを撤去したV6でCharacterStorageを開き直せる", async () => {
    const { dbPath, userDataPath, cleanup } = await createTempPaths();
    const v6Path = path.join(path.dirname(dbPath), APP_DATABASE_V6_FILENAME);
    let storage: CharacterStorage | null = null;
    let db: DatabaseSync | null = null;

    try {
      storage = new CharacterStorage(v6Path, userDataPath);
      const mia = await storage.createCharacter({
        name: "Mia",
        definitionMarkdown: validDefinition("Mia"),
      });
      const noa = await storage.createCharacter({
        name: "Noa",
        definitionMarkdown: validDefinition("Noa"),
      });

      const updatedNoa = await storage.updateCharacterMetadata({
        characterId: noa.id,
        name: "Noa Prime",
        description: "Updated",
        iconFilePath: "assets/new  icon.png",
        theme: { main: "#abcdef" },
      });
      const expectedIconPath = path.join(userDataPath, "assets/new  icon.png");
      assert.equal(updatedNoa.name, "Noa Prime");
      assert.equal(updatedNoa.description, "Updated");
      assert.equal(updatedNoa.iconFilePath, expectedIconPath);
      assert.equal(updatedNoa.theme.main, "#abcdef");

      const nextDefinition = validDefinition("Noa Prime").replace(
        "- Noa Prime",
        "- Updated persona",
      );
      assert.match(
        (
          await storage.updateCharacterDefinition({
            characterId: noa.id,
            definitionMarkdown: nextDefinition,
            notesMarkdown:
              "# Character Notes\n\n## Revision Notes\n- updated\n",
          })
        ).definitionMarkdown,
        /Updated persona/,
      );

      storage.close();
      db = new DatabaseSync(v6Path);
      db.exec(`
        ALTER TABLE characters ADD COLUMN is_default INTEGER NOT NULL DEFAULT 0 CHECK (is_default IN (0, 1));
        CREATE UNIQUE INDEX idx_v6_characters_single_default ON characters(is_default) WHERE is_default = 1;
        CREATE UNIQUE INDEX idx_characters_single_default ON characters(is_default) WHERE is_default = 1;
      `);
      db.prepare("UPDATE characters SET is_default = 1 WHERE id = ?").run(
        mia.id,
      );
      ensureV6Schema(db);
      db.prepare(
        `INSERT INTO sessions_v6 (id, title, state, provider_id, catalog_revision, model_id,
        approval_mode, character_id, character_snapshot_json, created_at, updated_at, last_active_at)
        VALUES ('main', 'Main', 'active', 'codex', 1, 'model', 'never', ?, '{}', 'now', 'now', 'now')`,
      ).run(mia.id);
      ensureV6Schema(db);
      assert.equal(
        db
          .prepare("SELECT character_id FROM sessions_v6 WHERE id = 'main'")
          .get()?.character_id,
        mia.id,
      );
      assert.equal(
        db
          .prepare(
            "SELECT name FROM pragma_table_info('characters') WHERE name = 'is_default'",
          )
          .get(),
        undefined,
      );
      storage = new CharacterStorage(v6Path, userDataPath);

      const yui = await storage.createCharacter({
        name: "Yui",
        definitionMarkdown: validDefinition("Yui"),
      });
      assert.equal(await storage.resolveLaunchCharacter({}), null);
      assert.equal(
        (await storage.resolveLaunchCharacter({ characterId: mia.id }))?.id,
        mia.id,
      );

      assert.equal((await storage.archiveCharacter(mia.id)).state, "archived");
      assert.equal(
        await storage.resolveLaunchCharacter({ characterId: mia.id }),
        null,
      );
      assert.deepEqual(
        storage.listCharacters().map((character) => character.id),
        [yui.id, noa.id],
      );
    } finally {
      db?.close();
      storage?.close();
      await cleanup();
    }
  });

  /** スキーマ違反や上限超過の定義を新規保存・更新・snapshot の該当経路で拒否し、失敗時の後片付けや既存定義の保持を確認する。 */
  it("invalid または 8,000 文字超過の character.md を保存・runtime snapshot で拒否する", async () => {
    const { dbPath, userDataPath, cleanup } = await createTempPaths();
    let storage: CharacterStorage | null = null;

    try {
      storage = new CharacterStorage(dbPath, userDataPath);
      const sourceIconPath = path.join(
        path.dirname(userDataPath),
        "broken-icon.png",
      );
      await writeFile(sourceIconPath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
      await assert.rejects(
        storage.createCharacter({
          name: "Broken",
          iconFilePath: sourceIconPath,
          definitionMarkdown: "## Missing frontmatter",
        }),
        /missing_frontmatter/,
      );
      await assert.rejects(
        access(path.join(userDataPath, "characters", "broken")),
      );

      const oversizedDefinition = `${validDefinition("Too Long")}${"あ".repeat(CHARACTER_DEFINITION_MAX_CHARACTERS)}`;
      await assert.rejects(
        storage.createCharacter({
          name: "Too Long",
          definitionMarkdown: oversizedDefinition,
        }),
        /size_limit_exceeded/,
      );
      await assert.rejects(
        access(path.join(userDataPath, "characters", "too-long")),
      );

      const mia = await storage.createCharacter({
        name: "Mia",
        definitionMarkdown: validDefinition("Mia"),
      });
      const snapshot = await storage.createRuntimeSnapshot(mia.id);

      assert.equal(snapshot?.characterId, mia.id);
      assert.equal(snapshot?.name, "Mia");
      assert.match(snapshot?.definitionSha256 ?? "", /^[0-9a-f]{64}$/);
      assert.equal(
        snapshot?.definitionByteSize,
        Buffer.byteLength(validDefinition("Mia"), "utf8"),
      );

      await writeFile(
        path.join(userDataPath, "characters", mia.id, "character.md"),
        "## Missing frontmatter",
        "utf8",
      );
      assert.equal(await storage.createRuntimeSnapshot(mia.id), null);
      await writeFile(
        path.join(userDataPath, "characters", mia.id, "character.md"),
        validDefinition("Mia"),
        "utf8",
      );

      await assert.rejects(
        storage.updateCharacterDefinition({
          characterId: mia.id,
          definitionMarkdown: oversizedDefinition,
        }),
        /size_limit_exceeded/,
      );
      assert.equal(
        (await storage.getCharacter(mia.id))?.definitionMarkdown,
        validDefinition("Mia"),
      );

      await writeFile(
        path.join(userDataPath, "characters", mia.id, "character.md"),
        oversizedDefinition,
        "utf8",
      );
      assert.equal(await storage.createRuntimeSnapshot(mia.id), null);
    } finally {
      storage?.close();
      await cleanup();
    }
  });

  /** 紛らわしい名前でも生成 ID が予約所有者 ID と衝突せず、予約 ID には snapshot を返さないことを確かめる。 */
  it("予約 owner ID は生成 Character ID と衝突せず runtime snapshot を解決しない", async () => {
    const { dbPath, userDataPath, cleanup } = await createTempPaths();
    let storage: CharacterStorage | null = null;

    try {
      storage = new CharacterStorage(dbPath, userDataPath);
      const formerlyColliding = await storage.createCharacter({
        name: "Unknown Character",
        definitionMarkdown: validDefinition("Unknown Character"),
      });

      assert.equal(formerlyColliding.id, "unknown-character");
      assert.notEqual(formerlyColliding.id, UNKNOWN_CHARACTER_OWNER_ID);
      assert.equal(
        (await storage.createRuntimeSnapshot(formerlyColliding.id))
          ?.characterId,
        formerlyColliding.id,
      );
      assert.equal(
        await storage.createRuntimeSnapshot(UNKNOWN_CHARACTER_OWNER_ID),
        null,
      );
    } finally {
      storage?.close();
      await cleanup();
    }
  });

  /** 本文の character.md がなくなると snapshot を返さない一方、カタログに保存済みの名前と有効状態は保持することを確認する。 */
  it("character.md が欠落した Character は runtime snapshot なしとして扱う", async () => {
    const { dbPath, userDataPath, cleanup } = await createTempPaths();
    let storage: CharacterStorage | null = null;

    try {
      storage = new CharacterStorage(dbPath, userDataPath);
      const mia = await storage.createCharacter({
        name: "Mia",
        definitionMarkdown: validDefinition("Mia"),
      });
      await rm(path.join(userDataPath, "characters", mia.id, "character.md"));

      assert.equal(await storage.createRuntimeSnapshot(mia.id), null);
      assert.deepEqual(
        {
          name: storage.getCharacterCatalogEntry(mia.id)?.name,
          state: storage.getCharacterCatalogEntry(mia.id)?.state,
        },
        { name: "Mia", state: "active" },
      );
    } finally {
      storage?.close();
      await cleanup();
    }
  });

  /** リセットで従来の定義ファイルは消えても、次回の保存先となるルートディレクトリは再作成されることを確認する。 */
  it("deleteCharacterRootDirectory は file body を削除して root を再作成する", async () => {
    const { dbPath, userDataPath, cleanup } = await createTempPaths();
    let storage: CharacterStorage | null = null;

    try {
      storage = new CharacterStorage(dbPath, userDataPath);
      const mia = await storage.createCharacter({
        name: "Mia",
        definitionMarkdown: validDefinition("Mia"),
      });
      const definitionPath = path.join(
        userDataPath,
        "characters",
        mia.id,
        "character.md",
      );
      await access(definitionPath);

      await storage.deleteCharacterRootDirectory();

      await assert.rejects(access(definitionPath));
      await access(path.join(userDataPath, "characters"));
    } finally {
      storage?.close();
      await cleanup();
    }
  });
});
