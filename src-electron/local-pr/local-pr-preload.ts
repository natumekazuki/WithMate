import { contextBridge, ipcRenderer, webUtils } from "electron";
import { exposeMarkdownOpenLink } from "../preload/markdown-open-link-api.js";
import type {
  LocalPrWindowApi,
  LocalPrWindowChange,
} from "../../src-shared/local-pr/local-pr-contract.js";
import {
  LOCAL_PR_CHANGED,
  LOCAL_PR_CI_CHANGED,
  LOCAL_PR_OPEN,
  LOCAL_PR_EXECUTE,
  LOCAL_PR_APPROVAL_REVIEW,
  LOCAL_PR_APPROVAL_ACK,
  LOCAL_PR_APPROVAL_LAYOUT,
  LOCAL_PR_APPROVAL_LAYOUT_FAILED,
  LOCAL_PR_APPROVAL_WINDOW_ARG,
  LOCAL_PR_APPROVAL_BUTTON_ID,
  LOCAL_PR_INSPECT_IMAGE,
  LOCAL_PR_PICK_ATTACHMENT,
  LOCAL_PR_READ_IMAGE_CHUNK,
  LOCAL_PR_SAVE_CLIPBOARD_IMAGE,
  LOCAL_PR_OPEN_ATTACHMENT,
  type LocalPrApprovalWindowApi,
} from "../../src-shared/local-pr/local-pr-ipc.js";

declare const document: {
  /** 実際のポインター操作やキーボード操作で発生したクリックを確認する。 */
  addEventListener(
    type: "click",
    listener: (event: { isTrusted: boolean; target: unknown }) => void,
    capture: boolean,
  ): void;
  /** 有効な承認ボタンを探す。 */
  querySelector(selector: string): object | null;
};

if (process.argv.includes(LOCAL_PR_APPROVAL_WINDOW_ARG)) {
  /** Main の応答を受け取ってから、確認窓を閉じられることを通知する。 */
  const sendDecision = async (confirmed: boolean) => {
    if (await ipcRenderer.invoke(LOCAL_PR_APPROVAL_REVIEW, confirmed))
      ipcRenderer.send(LOCAL_PR_APPROVAL_ACK);
  };
  document.addEventListener(
    "click",
    (event) => {
      // Approve は直接テキストを持つボタン。子要素へのクリックは承認に広げない。
      if (
        event.isTrusted &&
        event.target &&
        event.target ===
          document.querySelector(
            `button#${LOCAL_PR_APPROVAL_BUTTON_ID}:enabled`,
          )
      ) {
        void sendDecision(true).catch((error) => {
          console.error("Could not confirm Pull Request approval.", error);
        });
      }
    },
    true,
  );
  contextBridge.exposeInMainWorld("withmateLocalPrApproval", {
    /** Main が固定した表示対象を取得する。 */
    read: () => ipcRenderer.invoke(LOCAL_PR_APPROVAL_REVIEW),
    /** 表示前の確認窓の大きさを決める。 */
    limits: () => ipcRenderer.invoke(LOCAL_PR_APPROVAL_LAYOUT),
    /** 内容に合わせた寸法で確認窓を表示する。 */
    show: (size) => ipcRenderer.invoke(LOCAL_PR_APPROVAL_LAYOUT, size),
    /** 表示準備の失敗を親窓へ伝える。 */
    layoutFailed: (message) =>
      ipcRenderer.send(LOCAL_PR_APPROVAL_LAYOUT_FAILED, message),
    /** ページからはキャンセルだけを要求できる。 */
    cancel: () => sendDecision(false),
  } satisfies LocalPrApprovalWindowApi);
} else {
  exposeMarkdownOpenLink(LOCAL_PR_OPEN_ATTACHMENT);
  let pendingPrId: string | undefined;
  let openListener: ((prId: string) => void) | undefined;
  ipcRenderer.on(LOCAL_PR_OPEN, (_event, prId: string) => {
    if (openListener) openListener(prId);
    else pendingPrId = prId;
  });
  // 専用ウィンドウでは Session ウィンドウ向けのその他の preload 機能は不要。
  contextBridge.exposeInMainWorld("withmateLocalPr", {
    /** 専用ウィンドウの操作名と入力を、認可と実行を担う Main の IPC へ渡す。 */
    execute: (operation, input) =>
      ipcRenderer.invoke(LOCAL_PR_EXECUTE, operation, input),
    /** Main が所有するダイアログで添付候補を選ぶ。 */
    pickAttachment: () => ipcRenderer.invoke(LOCAL_PR_PICK_ATTACHMENT),
    /** クリップボードから取得した File にローカルのパスがあれば Electron から取得する。 */
    clipboardFilePath: (file) => webUtils.getPathForFile(file),
    /** パスを持たない画像のバイト列を、Main が管理する添付ファイルに保存する。 */
    saveClipboardImage: (request) =>
      ipcRenderer.invoke(LOCAL_PR_SAVE_CLIPBOARD_IMAGE, request),
    /** 添付リンクを開く処理を、認可を検証する Main へ委譲する。 */
    openAttachment: (target) =>
      ipcRenderer.invoke(LOCAL_PR_OPEN_ATTACHMENT, target),
    /** 添付画像のサイズ・種別を取得する要求を Main に送る。 */
    inspectImage: (target, prId, commentId) =>
      ipcRenderer.invoke(LOCAL_PR_INSPECT_IMAGE, { target, prId, commentId }),
    /** 大きい画像を一括で渡さず、指定された範囲の読み取りを要求する。 */
    readImageChunk: (request) =>
      ipcRenderer.invoke(LOCAL_PR_READ_IMAGE_CHUNK, request),
    /** PR の再取得通知を購読する。指定した購読だけを解除する関数を返す。 */
    subscribeChanged(listener) {
      /** 生の IPC イベントや送信元を renderer の購読側へ公開せず、変更だけを通知する。 */
      const onChanged = (_event: unknown, change: LocalPrWindowChange) =>
        listener(change);
      ipcRenderer.on(LOCAL_PR_CHANGED, onChanged);
      return () => ipcRenderer.removeListener(LOCAL_PR_CHANGED, onChanged);
    },
    /** 生の IPC イベントを渡さず、CI の再取得だけを通知する。 */
    subscribeCiChanged(listener) {
      /** リスナーに IPC イベントを渡さない。 */
      const onChanged = () => listener();
      ipcRenderer.on(LOCAL_PR_CI_CHANGED, onChanged);
      return () => ipcRenderer.removeListener(LOCAL_PR_CI_CHANGED, onChanged);
    },
    /** 読み込み直後の通知も一覧の購読が始まってから一度だけ渡す。 */
    subscribeOpen(listener) {
      openListener = listener;
      if (pendingPrId) {
        const prId = pendingPrId;
        pendingPrId = undefined;
        listener(prId);
      }
      return () => {
        if (openListener === listener) openListener = undefined;
      };
    },
  } satisfies LocalPrWindowApi);
}
