// Puts the saved theme on <html> before the first paint, so a light or custom theme never
// flashes the default black one while the app modules load.
//
// Classic script loaded synchronously from <head>: no imports and no globals. It mirrors
// applyTheme() in js/settings.js (same CSS variables, same TIMER_FONTS stacks, same
// dark/light threshold, same theme-color and status bar metas); keep the two in step
// (tests/settings.test.mjs compares them). Values are validated the way the Settings
// class validates them, and anything invalid is skipped so the stylesheet default applies.
(() => {
  const SETTINGS_KEY = 'cubetimer:settings';
  const COLOR_RE = /^#[0-9a-f]{6}$/i;
  const FONT_STACKS = {
    system: 'system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif',
    mono: 'ui-monospace, "SF Mono", SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace',
    rounded: 'ui-rounded, "SF Pro Rounded", "Nunito", system-ui, sans-serif',
    serif: 'ui-serif, "New York", Georgia, "Times New Roman", serif',
    condensed: '"Avenir Next Condensed", "Roboto Condensed", "Arial Narrow", system-ui, sans-serif',
  };

  const color = (value) => (typeof value === 'string' && COLOR_RE.test(value) ? value : null);

  // Settings stores sizes as integer percentages; the CSS wants a factor.
  const scale = (value, min, max) =>
    Number.isInteger(value) && value >= min && value <= max ? String(value / 100) : null;

  const fontStack = (key) =>
    typeof key === 'string' && Object.prototype.hasOwnProperty.call(FONT_STACKS, key) ? FONT_STACKS[key] : null;

  // WCAG relative luminance, identical to luminance() in js/settings.js.
  const luminance = (hex) => {
    const n = parseInt(hex.slice(1), 16);
    const channel = (c) => {
      const s = c / 255;
      return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    };
    return 0.2126 * channel((n >> 16) & 255) + 0.7152 * channel((n >> 8) & 255) + 0.0722 * channel(n & 255);
  };

  try {
    const saved = JSON.parse(window.localStorage.getItem(SETTINGS_KEY) || 'null');
    if (!saved || typeof saved !== 'object' || Array.isArray(saved)) return;

    const root = document.documentElement;
    const set = (name, value) => {
      if (value !== null) root.style.setProperty(name, value);
    };

    const bg = color(saved.bg);
    const fg = color(saved.fg);
    set('--bg', bg);
    set('--fg', fg);
    set('--accent', color(saved.accent));
    // An empty timerColor means "same as the text color".
    set('--timer-fg', color(saved.timerColor) || fg);
    set('--ready', color(saved.readyColor));
    set('--holding', color(saved.holdColor));
    set('--inspect', color(saved.inspectColor));
    set('--font-timer', fontStack(saved.timerFont));
    set('--timer-scale', scale(saved.timerSize, 40, 250));
    set('--scramble-scale', scale(saved.scrambleSize, 50, 250));

    if (bg) {
      const scheme = luminance(bg) < 0.4 ? 'dark' : 'light';
      root.style.colorScheme = scheme;
      root.dataset.theme = scheme;
      // Browser chrome (address bar, Android status bar) follows the page background.
      const meta = document.querySelector('meta[name="theme-color"]');
      if (meta) meta.setAttribute('content', bg);
      // iOS reads this when the Home Screen app starts. Its light status bar text only
      // reads on a dark page; 'default' gives dark text, with the page below the bar.
      const statusBar = document.querySelector('meta[name="apple-mobile-web-app-status-bar-style"]');
      if (statusBar) statusBar.setAttribute('content', scheme === 'dark' ? 'black-translucent' : 'default');
    }
  } catch {
    // Storage blocked (private mode, disabled cookies) or unreadable: keep the defaults
    // from css/base.css; js/main.js applies the real settings moments later anyway.
  }
})();
