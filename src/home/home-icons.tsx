/** 検索欄に添える装飾アイコン。検索欄の名前やフォーカスは入力本体が持つ。 */
export function renderHomeSearchIcon() {
  return (
    <svg viewBox="0 0 20 20" aria-hidden="true" focusable="false">
      <path
        d="M13.9 12.5l3.6 3.6-1.4 1.4-3.6-3.6a6 6 0 1 1 1.4-1.4Zm-4.9.5a4 4 0 1 0 0-8 4 4 0 0 0 0 8Z"
        fill="currentColor"
      />
    </svg>
  );
}

/** 新規作成ボタンに共通で使う、フォーカスを持たないプラス記号。 */
export function renderHomePlusIcon() {
  return (
    <svg viewBox="0 0 20 20" aria-hidden="true" focusable="false">
      <path d="M9 3h2v6h6v2h-6v6H9v-6H3V9h6V3Z" fill="currentColor" />
    </svg>
  );
}

/** Pull Requests の専用ウィンドウを開くボタンに添える装飾アイコン。 */
export function renderHomeLocalPrWindowIcon() {
  return (
    <svg viewBox="0 0 20 20" aria-hidden="true" focusable="false">
      <path
        d="M4 3.5h12A1.5 1.5 0 0 1 17.5 5v10a1.5 1.5 0 0 1-1.5 1.5H4A1.5 1.5 0 0 1 2.5 15V5A1.5 1.5 0 0 1 4 3.5Zm0 1a.5.5 0 0 0-.5.5v2h13V5a.5.5 0 0 0-.5-.5H4Zm-.5 10.5a.5.5 0 0 0 .5.5h12a.5.5 0 0 0 .5-.5V8h-13v7Zm2-5h4v1h-4v-1Zm0 2h6v1h-6v-1Z"
        fill="currentColor"
      />
    </svg>
  );
}

/** Monitor タブを表す波形アイコン。 */
export function renderHomeMonitorTabIcon() {
  return (
    <svg viewBox="0 0 20 20" aria-hidden="true" focusable="false">
      <path
        d="M2.5 10.5h3.2l2-5.5 3.1 9.5 2.1-5h4.6"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.75"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/** Mentions タブを表すアットマークアイコン。 */
export function renderHomeMentionsTabIcon() {
  return (
    <svg viewBox="0 0 20 20" aria-hidden="true" focusable="false">
      <circle
        cx="10"
        cy="10"
        r="2.8"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.65"
      />
      <path
        d="M12.8 10v1.1a2.1 2.1 0 0 0 4.2 0V10a7 7 0 1 0-2.6 5.45"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.65"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/** Recent Sessions タブを表す履歴アイコン。 */
export function renderHomeRecentSessionsTabIcon() {
  return (
    <svg viewBox="0 0 20 20" aria-hidden="true" focusable="false">
      <path
        d="M3 4v4h4M3.5 8a6.5 6.5 0 1 1 .5 5M10 6.5V10l2.5 1.5"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.65"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/** Crew タブを表す階層ノードアイコン。 */
export function renderHomeCrewTabIcon() {
  return (
    <svg viewBox="0 0 20 20" aria-hidden="true" focusable="false">
      <circle
        cx="10"
        cy="4.5"
        r="2"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
      />
      <circle
        cx="5"
        cy="15"
        r="2"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
      />
      <circle
        cx="15"
        cy="15"
        r="2"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
      />
      <path
        d="M10 6.5V10m0 0H5v3m5-3h5v3"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/** Schedules タブを表す時計アイコン。 */
export function renderHomeSchedulesTabIcon() {
  return (
    <svg viewBox="0 0 20 20" aria-hidden="true" focusable="false">
      <circle
        cx="10"
        cy="10"
        r="6.75"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.65"
      />
      <path
        d="M10 6.2V10l2.8 1.8"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.65"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/** Characters タブを表す人物アイコン。 */
export function renderHomeCharactersTabIcon() {
  return (
    <svg viewBox="0 0 20 20" aria-hidden="true" focusable="false">
      <circle
        cx="10"
        cy="6.75"
        r="3"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.65"
      />
      <path
        d="M4.25 16.25a5.75 5.75 0 0 1 11.5 0"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.65"
        strokeLinecap="round"
      />
    </svg>
  );
}

/** Previews タブを表す重なりウィンドウ・文書プレビューアイコン。 */
export function renderHomePreviewsTabIcon() {
  return (
    <svg viewBox="0 0 20 20" aria-hidden="true" focusable="false">
      <rect
        x="3.5"
        y="3.5"
        width="9.5"
        height="11.5"
        rx="1.5"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
      />
      <path
        d="M7 15v1.5h8a1.5 1.5 0 0 0 1.5-1.5V6.5H15"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path
        d="M6.2 7.5h4.1M6.2 10.5h4.1"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
    </svg>
  );
}

/** Pull Requests タブを表すブランチ統合アイコン。 */
export function renderHomePullRequestsTabIcon() {
  return (
    <svg viewBox="0 0 20 20" aria-hidden="true" focusable="false">
      <circle
        cx="6"
        cy="4.75"
        r="1.9"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
      />
      <circle
        cx="6"
        cy="15.25"
        r="1.9"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
      />
      <circle
        cx="14"
        cy="15.25"
        r="1.9"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
      />
      <path
        d="M6 6.7v6.6M14 13.3V8.2a2.5 2.5 0 0 0-2.5-2.5H9.8m0 0 1.7-1.6M9.8 5.7l1.7 1.6"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/** Restore Sessions 操作を表す復元アイコン。 */
export function renderHomeRestoreIcon() {
  return (
    <svg viewBox="0 0 20 20" aria-hidden="true" focusable="false">
      <path
        d="M4.3 8.5A6 6 0 1 1 5.6 14M4 4.7v4h4"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/** Settings ウィンドウを開く歯車アイコン。 */
export function renderHomeSettingsIcon() {
  return (
    <svg viewBox="0 0 20 20" aria-hidden="true" focusable="false">
      <circle
        cx="10"
        cy="10"
        r="2.4"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.65"
      />
      <path
        d="M10 3.2v1.6m0 10.4v1.6M3.2 10h1.6m10.4 0h1.6M5.2 5.2l1.1 1.1m7.4 7.4 1.1 1.1M14.8 5.2l-1.1 1.1m-7.4 7.4-1.1 1.1"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinecap="round"
      />
    </svg>
  );
}
