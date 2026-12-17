/**
 * Props shared by the app's `BrowserRouter` (main.tsx) and the test `MemoryRouter` (test/fakes.tsx).
 *
 * `useTransitions: false` commits route changes synchronously, as react-router 6 did. v7's default
 * wraps them in `startTransition`, which let AccountMenu's post-navigation heading focus (a
 * `setTimeout` after the Settings link) land on the old page's heading before the new one rendered.
 * Guarded by routerOptions.test.tsx.
 */
export const ROUTER_OPTIONS = { useTransitions: false } as const;
