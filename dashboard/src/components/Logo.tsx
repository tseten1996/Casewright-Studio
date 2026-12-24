/** Keep the paths in step with web/index.html and web/favicon.svg. */
export function Logo() {
  return (
    <svg className="size-7" viewBox="0 0 32 32" fill="none" aria-hidden="true">
      <path d="M22 6H6v20h16" stroke="currentColor" strokeWidth="4" />
      <path d="m13 16 4 4 9-9" stroke="var(--color-accent-foreground)" strokeWidth="3" />
    </svg>
  );
}
