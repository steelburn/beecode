/**
 * Same-origin URL for one file, served by the main process over `app://beecode/file`.
 *
 * The origin is the renderer's own, so the strict `default-src 'self'` CSP still holds and
 * nothing leaves the app over the network. What a path may be is decided in the main
 * process: that route refuses anything outside the roots the viewers are allowed to read.
 *
 * This lives in its own module because `media.ts` (message fences) and `fileView.ts` (the
 * document pane) both need it, and `media.ts` sits below `dom.ts`, which itself imports
 * `fileView.ts` — the two cannot import each other.
 */
export function assetUrl(path: string): string {
  const origin = typeof location === 'undefined' ? '' : location.origin;
  return `${origin}/file?path=${encodeURIComponent(path)}`;
}
