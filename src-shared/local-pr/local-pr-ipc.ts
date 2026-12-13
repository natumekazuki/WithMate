import { z } from "zod";
/** ローカルPRウィンドウが操作名と検証対象の引数を送るチャネル。 */
export const LOCAL_PR_EXECUTE = "withmate:local-pr:execute";
/** 確認専用ウィンドウが Main に固定された承認対象を読み、確認結果だけを返す。 */
export const LOCAL_PR_APPROVAL_REVIEW = "withmate:local-pr:approval-review";
/** 確認窓が判断への応答を受領し、閉じられることを Main に知らせる。 */
export const LOCAL_PR_APPROVAL_ACK = "withmate:local-pr:approval-ack";
/** 確認窓の初期寸法を決め、表示するためのチャネル。 */
export const LOCAL_PR_APPROVAL_LAYOUT = "withmate:local-pr:approval-layout";
/** 確認窓の初期寸法を決められなかったことを Main に伝える。 */
export const LOCAL_PR_APPROVAL_LAYOUT_FAILED =
  "withmate:local-pr:approval-layout-failed";
/** 確認専用 preload API の公開を Main が指定する引数。 */
export const LOCAL_PR_APPROVAL_WINDOW_ARG = "--withmate-local-pr-approval";
/** 確認専用 preload が信頼済みのクリックを受け取るボタン。 */
export const LOCAL_PR_APPROVAL_BUTTON_ID = "local-pr-approval-confirm";
/** 確認本文を表示するために必要な CSS pixel 単位の寸法。 */
export const localPrApprovalSize = z.strictObject({
  width: z.number().finite().positive(),
  height: z.number().finite().positive(),
});

/** 既定の PR 一覧以外に使う専用文書の種別。 */
export type LocalPrWindowMode = "comment" | "approval";
/** 確認画面に表示する、Main で照合済みの対象。 */
export type LocalPrApprovalReview = {
  title: string;
  version: number;
  repositoryPath: string;
  sourceBranch: string | null;
  targetBranch: string;
  headCommit: string;
  targetCommit: string;
  targetAdvanced: boolean;
};
/** 確認ページには表示準備、読み取りと取り消しだけを公開する。 */
export type LocalPrApprovalWindowApi = {
  /** 変更できない確認対象を Main から読む。 */
  read(): Promise<LocalPrApprovalReview>;
  /** 確認窓が使える幅と高さを CSS pixel で取得する。 */
  limits(): Promise<{ minWidth: number; maxWidth: number; maxHeight: number }>;
  /** 確認内容の寸法を CSS pixel で指定して表示する。 */
  show(size: { width: number; height: number }): Promise<void>;
  /** 表示準備の失敗を親の操作へ返す。 */
  layoutFailed(message: string): void;
  /** 承認せずに確認を閉じる。 */
  cancel(): Promise<void>;
};
/** 対象のリポジトリでPRが変わり、一覧や詳細の再取得が必要なことを伝える通知。 */
export const LOCAL_PR_CHANGED = "withmate:local-pr:changed";
/** CI の更新は差分やレビュー本文を再取得しない。 */
export const LOCAL_PR_CI_CHANGED = "withmate:local-pr:ci-changed";
/** 開いている PR 一覧に、別の入口で指定された PR を表示する。 */
export const LOCAL_PR_OPEN = "withmate:local-pr:open";
/** レビューコメントに添えるファイルをシステムの選択画面で指定するチャネル。 */
export const LOCAL_PR_PICK_ATTACHMENT = "withmate:local-pr:pick-attachment";
/** クリップボード由来の画像を添付として保存する要求チャネル。 */
export const LOCAL_PR_SAVE_CLIPBOARD_IMAGE =
  "withmate:local-pr:save-clipboard-image";
/** コメントの添付対象を開く要求チャネル。 */
export const LOCAL_PR_OPEN_ATTACHMENT = "withmate:local-pr:open-attachment";
/** 添付できる画像のMIME型に限り、バイナリ本体をArrayBufferで受け取る。 */
export const localPrClipboardImageInput = z.strictObject({
  mimeType: z.enum([
    "image/png",
    "image/jpeg",
    "image/gif",
    "image/webp",
    "image/bmp",
    "image/svg+xml",
  ]),
  data: z.instanceof(ArrayBuffer),
});
/** 添付画像の取得前に形式・サイズ等の記述子を問い合わせるチャネル。 */
export const LOCAL_PR_INSPECT_IMAGE = "withmate:local-pr:inspect-image";
/** 調査時の版に対応する添付画像の一部を取得するチャネル。 */
export const LOCAL_PR_READ_IMAGE_CHUNK = "withmate:local-pr:read-image-chunk";

/** 画像添付を識別する空でない対象を受け取る。 */
export const localPrImageInput = z.strictObject({
  target: z.string().trim().min(1).max(32768),
  prId: z.uuid().optional(),
  commentId: z.uuid().optional(),
});
/** 画像の対象に加え、取得するバイト範囲と、事前に照会した版を要求する。 */
export const localPrImageChunkInput = localPrImageInput.extend({
  offset: z.number().int().nonnegative(),
  length: z.number().int().positive(),
  expectedRevision: z.string(),
});
