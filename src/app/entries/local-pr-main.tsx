import React from "react";
import ReactDOM from "react-dom/client";
import type { LocalPrWindowApi } from "../../../src-shared/local-pr/local-pr-contract.js";
import type { LocalPrApprovalWindowApi } from "../../../src-shared/local-pr/local-pr-ipc.js";
import { WindowErrorBoundary } from "../../ui/error-boundary.js";
import LocalPrWindowApp from "../../local-pr/LocalPrWindowApp.js";
import { LocalPrCommentWindow } from "../../local-pr/LocalPrCommentWindow.js";
import { LocalPrApprovalWindow } from "../../local-pr/LocalPrApprovalWindow.js";
import "../../styles.css";

declare global {
  /** Pull Requests 専用の preload が提供する、対象リポジトリに紐付いた API。 */
  interface Window {
    withmateLocalPr?: LocalPrWindowApi;
    /** 承認確認専用の文書だけが使う。 */
    withmateLocalPrApproval?: LocalPrApprovalWindowApi;
  }
}

const api = window.withmateLocalPr;
const params = new URLSearchParams(window.location.search);
const mode = params.get("mode");
if (mode === "approval") document.title = "Approve Pull Request";
const initialPrId = params.get("prId");
const approvalApi = window.withmateLocalPrApproval;
/** 表示前の描画失敗を確認元に返す。 */
class ApprovalErrorBoundary extends WindowErrorBoundary {
  /** 非表示の確認窓で失敗した場合も、親窓で結果を受け取れるようにする。 */
  override componentDidCatch(error: Error, info: React.ErrorInfo): void {
    super.componentDidCatch(error, info);
    approvalApi?.layoutFailed(error.message);
  }
}
const ErrorBoundary =
  mode === "approval" ? ApprovalErrorBoundary : WindowErrorBoundary;
ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <ErrorBoundary pageClassName="session-page" windowLabel="Pull Requests">
      {mode === "approval" && approvalApi ? (
        <LocalPrApprovalWindow api={approvalApi} />
      ) : api ? (
        mode === "comment" ? (
          <LocalPrCommentWindow api={api} />
        ) : (
          <LocalPrWindowApp api={api} initialPrId={initialPrId} />
        )
      ) : (
        <div className="page-shell session-page">
          <section className="panel empty-session-card" role="alert">
            <p>The Pull Requests Window Is Unavailable</p>
          </section>
        </div>
      )}
    </ErrorBoundary>
  </React.StrictMode>,
);
