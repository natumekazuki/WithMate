/** 管理下の子への入口と管理配送の来歴をロボットで示す。 */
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
      <g strokeWidth="1.4" strokeLinecap="round">
        <rect x="2.5" y="4.5" width="11" height="9" rx="2" />
        <path d="M6 1.5h2v3M1 8v2m14-2v2M6 8v1m4-1v1m-3 2h2" />
      </g>
    </svg>
  );
}
