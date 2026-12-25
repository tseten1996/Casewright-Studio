import { useSyncExternalStore } from 'react';

declare global {
  interface Window {
    /** Defined by web/theme.js, which index.html loads first. */
    casewrightTheme: { get(): string; set(theme: string): void };
  }
}

function subscribe(onChange: () => void) {
  window.addEventListener('casewright-theme', onChange);
  return () => window.removeEventListener('casewright-theme', onChange);
}

export function ThemeToggle() {
  const light = useSyncExternalStore(subscribe, () => window.casewrightTheme.get()) === 'light';
  return (
    <button type="button" aria-pressed={light} onClick={() => window.casewrightTheme.set(light ? 'dark' : 'light')}
      className="min-h-7 pointer-coarse:min-h-11 cursor-pointer rounded-md border border-transparent px-2 text-sm font-medium whitespace-nowrap text-accent-foreground hover:text-foreground motion-safe:transition-colors aria-pressed:border-input aria-pressed:text-foreground">
      Light theme
    </button>
  );
}
