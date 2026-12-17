const fileAccessDenied = "The linked file is not authorized for this window.";
const fileNotFound = "The local path was not found.";
const attachPrImage =
  "Attach the image to this Pull Request before previewing it.";
/** 解決元を渡されていない Markdown と図のローカル画像で共通の案内。 */
export const localImageSourceUnavailable =
  "Local images require an authorized file preview.";

// Electron は例外をメッセージだけで返す。表示できる既知の理由を固定し、IPC 名や診断を表示しない。
const expectedReasons = new Map<string, string>([
  [
    "File Preview navigation must use the current Preview resource as its base.",
    fileAccessDenied,
  ],
  ["HTML preview requires the main application frame.", fileAccessDenied],
  ["Preview link base does not belong to this Session.", fileAccessDenied],
  ["The preview resource is not authorized.", fileAccessDenied],
  ["The specified path is outside the file root.", fileAccessDenied],
  ["Select a local PR image attachment.", attachPrImage],
  ["The image is not attached to this Pull Request.", attachPrImage],
  [
    "The image is not stored in the Pull Request attachment directory.",
    attachPrImage,
  ],
  ["The PR attachment is not a managed image.", attachPrImage],
  ...[
    fileNotFound,
    "The session could not be found.",
    "The local path is not a file or directory.",
    "No base path is available for this relative link.",
    "The external URL could not be opened.",
    "The directory could not be opened.",
    "The file was revealed in the file manager.",
    "Relative links from a Git commit file preview are not available.",
    "Relative images from a Git commit file preview are not available.",
    "Relative PDFs from a Git commit file preview are not available.",
    "HTML preview requires a local HTML file.",
    "HTML preview requires a text .html or .htm file.",
    "HTML preview exceeds the 50 MiB size limit.",
    "HTML contents changed while they were being read.",
    "The local PDF target is not a PDF.",
    "PDF preview is unavailable.",
    "File contents changed while they were being read.",
    "The local image target is not a supported image.",
    "The file is not a supported image.",
    "Image contents changed while they were being read.",
    "Image source is unsupported or could not be loaded.",
    localImageSourceUnavailable,
  ].map((reason): [string, string] => [reason, reason]),
]);

/** Markdown のリンク操作と埋め込み読込で、既知の原因だけを案内に変換する。 */
export function markdownFileFailure(reason: unknown, fallback: string): string {
  const message =
    reason instanceof Error
      ? reason.message
      : typeof reason === "string"
        ? reason
        : "";
  const cause = message.replace(
    /^Error invoking remote method '[^'\r\n]+': (?:TypeError|Error): /u,
    "",
  );
  if (/^(?:EACCES|EPERM):/u.test(cause)) return fileAccessDenied;
  if (/^(?:ENOENT|ENOTDIR):/u.test(cause)) return fileNotFound;
  return expectedReasons.get(cause) ?? fallback;
}
