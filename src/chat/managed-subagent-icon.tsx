/** 管理下の子への入口と、管理配送の来歴で同じ分岐を示す。 */
export function ManagedSubagentIcon({ size = 16 }: { size?: number }) {
  return (
    <svg
      viewBox="0 0 16 16"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      aria-hidden="true"
    >
      <path d="M4 4.5v7m0-3.5h4.5l2.5-3.5" />
      <circle cx="4" cy="3" r="1.5" />
      <circle cx="4" cy="13" r="1.5" />
      <circle cx="12" cy="3" r="1.5" />
    </svg>
  );
}
