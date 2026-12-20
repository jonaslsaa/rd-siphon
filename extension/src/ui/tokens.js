// Design tokens shared by the toast (shadow root) and the popup (document).
// Consumed as a constructable stylesheet so page CSP never blocks it.
(() => {
  const RDS = (globalThis.RDS ||= {});
  RDS.ui ||= {};

  RDS.ui.tokensCSS = `
:host, :root {
  color-scheme: light dark;
  --rds-font: ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", sans-serif;
  --rds-mono: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;

  --rds-bg: #ffffff;
  --rds-bg-raised: #f5f6f8;
  --rds-bg-hover: #eceef2;
  --rds-border: rgba(15, 17, 21, 0.10);
  --rds-text: #0f1115;
  --rds-text-muted: #5c6370;
  --rds-text-faint: #8b929e;

  --rds-accent: #0a9d6c;
  --rds-accent-hover: #088a5f;
  --rds-accent-text: #ffffff;
  --rds-accent-soft: rgba(10, 157, 108, 0.12);

  --rds-warn: #b45309;
  --rds-warn-soft: rgba(217, 119, 6, 0.13);
  --rds-danger: #c62838;
  --rds-danger-soft: rgba(220, 38, 56, 0.11);

  --rds-shadow: 0 1px 2px rgba(15, 17, 21, 0.06), 0 12px 32px -8px rgba(15, 17, 21, 0.22);
  --rds-radius: 14px;
  --rds-radius-sm: 9px;
  --rds-ease: cubic-bezier(0.22, 1, 0.36, 1);
  --rds-dur: 220ms;
}
@media (prefers-color-scheme: dark) {
  :host, :root {
    --rds-bg: #1b1c20;
    --rds-bg-raised: #25262b;
    --rds-bg-hover: #2f3037;
    --rds-border: rgba(255, 255, 255, 0.10);
    --rds-text: #f2f3f5;
    --rds-text-muted: #a4a9b3;
    --rds-text-faint: #747a85;

    --rds-accent: #34d399;
    --rds-accent-hover: #4be0a9;
    --rds-accent-text: #05261a;
    --rds-accent-soft: rgba(52, 211, 153, 0.14);

    --rds-warn: #fbbf24;
    --rds-warn-soft: rgba(251, 191, 36, 0.13);
    --rds-danger: #f87171;
    --rds-danger-soft: rgba(248, 113, 113, 0.13);

    --rds-shadow: 0 1px 2px rgba(0, 0, 0, 0.4), 0 16px 40px -8px rgba(0, 0, 0, 0.65);
  }
}
@media (prefers-reduced-motion: reduce) {
  :host, :root { --rds-dur: 1ms; }
}
`;
})();
