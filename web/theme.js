// A classic script, so the theme applies before the first paint. Keep it free of imports and exports.
(() => {
  const key = 'casewright-theme';
  const root = document.documentElement;
  const valid = value => value === 'dark' || value === 'light';

  function stored() {
    try {
      return localStorage.getItem(key);
    } catch {
      return null; // Storage can be blocked. The choice then lasts until the page closes.
    }
  }

  function apply(theme) {
    root.dataset.theme = theme;
    window.dispatchEvent(new Event('casewright-theme'));
  }

  window.casewrightTheme = {
    get: () => root.dataset.theme,
    set(theme) {
      if (!valid(theme)) return;
      apply(theme);
      try {
        localStorage.setItem(key, theme);
      } catch {}
    },
  };
  window.addEventListener('storage', event => {
    if (event.key === key && valid(event.newValue)) apply(event.newValue);
  });

  const saved = stored();
  apply(valid(saved) ? saved : 'dark');
})();
