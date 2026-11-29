import { randomUUID } from "node:crypto";
import { mkdir, open, realpath, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import {
  extractLocalMarkdownImagePaths,
  isSupportedComposerImagePath,
} from "../../src-shared/files/composer-image-reference.js";
import { findLocalPrCommentImages } from "../../src-shared/local-pr/local-pr-comment-images.js";
import { detectLocalImageResource } from "../files/session-file-explorer-service.js";
import { resolveOpenPathTarget } from "../files/open-path.js";

const imageExtensions: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/bmp": "bmp",
  "image/svg+xml": "svg",
};

/** クリップボードにしかない画像のバイト列を、どの Session の存続期間にも依存せず保存する。 */
export async function saveLocalPrClipboardImage(
  userData: string,
  input: { mimeType: string; data: ArrayBuffer },
): Promise<string> {
  if (!Object.hasOwn(imageExtensions, input.mimeType))
    throw new Error("The clipboard image type is not supported.");
  const { mimeType } = detectLocalImageResource(
    new Uint8Array(input.data, 0, Math.min(8192, input.data.byteLength)),
  );
  const target = await nextManagedImage(userData, mimeType);
  await writeFile(target, new Uint8Array(input.data), { flag: "wx" });
  return target;
}

/** 新規画像は既存の管理ディレクトリ内の未使用の UUID パスに保存する。 */
async function nextManagedImage(
  userData: string,
  mimeType: string,
): Promise<string> {
  const extension = imageExtensions[mimeType];
  if (!extension) throw new Error("The image type is not supported.");
  const directory = path.join(userData, "local-pr-attachments");
  await mkdir(directory, { recursive: true });
  const target = path.join(directory, `${randomUUID()}.${extension}`);
  await localPrManagedImageDirectory(userData, target);
  return target;
}

/** ネイティブの選択画面で利用者が選んだ画像だけを、既存の添付置き場へ取り込む。 */
export async function importLocalPrPickedImage(
  userData: string,
  target: string,
): Promise<string> {
  if (!isSupportedComposerImagePath(target)) return target;
  const handle = await open(target, "r");
  try {
    const stats = await handle.stat();
    if (!stats.isFile()) throw new Error("Select a regular image file.");
    const header = new Uint8Array(8192);
    const { bytesRead } = await handle.read(header, 0, header.length, 0);
    const { mimeType } = detectLocalImageResource(
      header.subarray(0, bytesRead),
    );
    const saved = await nextManagedImage(userData, mimeType);
    const output = await open(saved, "wx");
    try {
      await pipeline(
        handle.createReadStream({ start: 0 }),
        output.createWriteStream(),
      );
    } catch (error) {
      await output.close();
      await rm(saved, { force: true });
      throw error;
    }
    return saved;
  } finally {
    await handle.close();
  }
}

/** 保存場所と既存の UUID ファイル名が一致する画像にだけ、正規の保存場所を返す。 */
export async function localPrManagedImageDirectory(
  userData: string,
  target: string,
): Promise<string | null> {
  const directory = path.join(userData, "local-pr-attachments");
  if (
    !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.(?:png|jpg|gif|webp|bmp|svg)$/i.test(
      path.basename(target),
    ) ||
    path.relative(directory, target) !== path.basename(target)
  )
    return null;
  const expected = path.join(await realpath(userData), "local-pr-attachments");
  const actual = await realpath(directory);
  if (path.relative(expected, actual))
    throw new Error("The PR attachment directory changed.");
  return actual;
}

/** Main が発行した未保存の画像か、保存済み説明にある画像だけを読む。パスを指定しただけでは読めない。 */
export async function authorizeLocalPrImage(
  userData: string,
  target: string,
  attachment:
    | { picked: ReadonlySet<string> }
    | {
        description: string;
        comment?: boolean;
        authorCrewDirectory?: string;
        allowLegacy: () => Promise<boolean>;
      },
): Promise<string | undefined> {
  const resolved = resolveOpenPathTarget(target);
  if (resolved.type !== "local-path" || !path.isAbsolute(resolved.targetPath))
    throw new Error("Select a local PR image attachment.");
  const imagePath = resolved.targetPath;
  const candidates =
    "picked" in attachment
      ? [...attachment.picked]
      : attachment.comment
        ? findLocalPrCommentImages(
            attachment.description,
            process.platform !== "win32",
          ).map(({ path }) => path)
        : extractLocalMarkdownImagePaths(
            attachment.description,
            process.platform !== "win32",
          );
  if (
    !candidates.some(
      (item) => path.isAbsolute(item) && path.relative(item, imagePath) === "",
    )
  )
    throw new Error("The image is not attached to this Pull Request.");
  const directory = await localPrManagedImageDirectory(userData, imagePath);
  if (directory) return directory;
  if ("description" in attachment) {
    const crew = attachment.authorCrewDirectory;
    if (crew) {
      const relative = path.relative(crew, imagePath);
      if (
        relative &&
        relative !== ".." &&
        !relative.startsWith(`..${path.sep}`) &&
        !path.isAbsolute(relative) &&
        isSupportedComposerImagePath(imagePath)
      ) {
        // 期待する親ディレクトリを、画像リーダーが開いたファイルの実体と照合する。
        return path.dirname(
          path.join(
            await realpath(userData),
            path.relative(userData, crew),
            relative,
          ),
        );
      }
    }
    if (await attachment.allowLegacy()) return undefined;
  }
  throw new Error(
    "The image is not stored in the Pull Request attachment directory.",
  );
}
