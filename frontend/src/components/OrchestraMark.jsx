export function OrchestraMark({ size = 13, className = 'orc-mark' }) {
  return (
    <svg className={className} width={size} height={size} viewBox="0 0 16 16" aria-hidden="true">
      <path d="M5.6 7.2C8 7 8.5 4.6 10.3 4.2M5.6 8.8C8 9 8.5 11.4 10.3 11.8" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
      <circle cx="4" cy="8" r="1.8" fill="currentColor" /><circle cx="12" cy="4" r="1.8" fill="currentColor" /><circle cx="12" cy="12" r="1.8" fill="currentColor" />
    </svg>
  );
}
