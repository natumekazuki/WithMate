/** 既定アプリへ開く操作で許可する外部URLのスキーム。入力は小文字で受け取る。 */
export function isSupportedExternalUrlScheme(scheme: string): boolean {
  return (
    scheme === "http" ||
    scheme === "https" ||
    scheme === "mailto" ||
    scheme === "tel"
  );
}
