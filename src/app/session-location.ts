import {
  getConsumedSessionLinkUrl,
  normalizeAuxiliarySessionNavigationPayload,
} from "../../src-shared/window/withmate-window-types.js";

/** 現在のウィンドウのクエリ文字列を取り出し、ブラウザー外でも空文字列で扱えるようにする。 */
function getLocationSearch(): string {
  const browserWindow = (
    globalThis as typeof globalThis & {
      window?: { location?: { search?: string } };
    }
  ).window;
  if (!browserWindow?.location?.search) {
    return "";
  }

  return browserWindow.location.search;
}

/** ウィンドウの URL が指定する Session ID を返し、指定がなければ null とする。 */
export function getSessionIdFromLocation(): string | null {
  return new URLSearchParams(getLocationSearch()).get("sessionId");
}

/** 親 Session とは別に URL が指定した Auxiliary ID を返す。省略時は null。 */
export function getAuxiliarySessionIdFromLocation(): string | null {
  const params = new URLSearchParams(getLocationSearch());
  return params.has("managedSubagent") || params.has("linkedSession")
    ? null
    : params.get("auxiliarySessionId");
}

/** 初回表示の Session リンクと管理子は、保存世代のある移動要求として処理する。 */
export function getSessionNavigationFromLocation() {
  const params = new URLSearchParams(getLocationSearch());
  const value = params.get("managedSubagent");
  const linked = params.get("linkedSession");
  if (!value && !linked) return null;
  try {
    return normalizeAuxiliarySessionNavigationPayload({
      parentSessionId: params.get("sessionId"),
      auxiliarySessionId: params.get("auxiliarySessionId"),
      ...(value ? { managedSubagent: JSON.parse(value) } : {}),
      ...(linked ? { linkedSession: JSON.parse(linked) } : {}),
    });
  } catch {
    return null;
  }
}

/** 初回表示に取り込んだリンク情報を、通常の Window 再読み込みに引き継がない。 */
export function consumeSessionLinkFromLocation(): void {
  const { history, location } = window;
  const nextUrl = getConsumedSessionLinkUrl(location.href);
  if (nextUrl !== location.href)
    history.replaceState(history.state, "", nextUrl);
}

/** 差分ウィンドウへ URL で渡されたトークンを取得し、未指定なら null を返す。 */
export function getDiffTokenFromLocation(): string | null {
  return new URLSearchParams(getLocationSearch()).get("token");
}
