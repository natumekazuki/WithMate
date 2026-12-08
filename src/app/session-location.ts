import { normalizeAuxiliarySessionNavigationPayload } from "../../src-shared/window/withmate-window-types.js";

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
  return params.has("managedSubagent")
    ? null
    : params.get("auxiliarySessionId");
}

/** 親 Window の初回表示では、管理子を手動 Auxiliary として選択しない。 */
export function getManagedSubagentNavigationFromLocation() {
  const params = new URLSearchParams(getLocationSearch());
  const value = params.get("managedSubagent");
  if (!value) return null;
  try {
    return normalizeAuxiliarySessionNavigationPayload({
      parentSessionId: params.get("sessionId"),
      auxiliarySessionId: params.get("auxiliarySessionId"),
      managedSubagent: JSON.parse(value),
    });
  } catch {
    return null;
  }
}

/** 差分ウィンドウへ URL で渡されたトークンを取得し、未指定なら null を返す。 */
export function getDiffTokenFromLocation(): string | null {
  return new URLSearchParams(getLocationSearch()).get("token");
}
