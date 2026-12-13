/** PR の補助操作に使うアイコン。読み上げ名は操作側で指定する。 */
export function LocalPrIcon({
  name,
}: {
  name: "add" | "more" | "comment" | "reply" | "clock";
}) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      {name === "add" && <path d="M12 5v14M5 12h14" />}
      {name === "more" && (
        <path d="M5 12h.01M12 12h.01M19 12h.01" strokeWidth="3" />
      )}
      {name === "comment" && (
        <path d="M20 15a2 2 0 0 1-2 2H9l-5 4V6a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2zm-8-7v5m-2.5-2.5h5" />
      )}
      {name === "reply" && <path d="m9 5-5 5 5 5M4 10h9a6 6 0 0 1 6 6v3" />}
      {name === "clock" && (
        <>
          <circle cx="12" cy="12" r="9" />
          <path d="M12 7v5l3 2" />
        </>
      )}
    </svg>
  );
}
