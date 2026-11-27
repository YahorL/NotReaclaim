import type { McpConfig } from '../../config.js';

const ESCAPES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

/** Escape text for an HTML text node or a quoted attribute value. */
export function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ESCAPES[c]!);
}

/**
 * The `form-action` source for a redirect URI: its origin, or for a non-http(s) URI (whose
 * origin is the opaque "null") its scheme. Chrome applies `form-action` to the redirect that
 * follows the consent POST, so every redirect target must be listed.
 */
function formActionSource(uri: string): string {
  const url = new URL(uri);
  return url.origin === 'null' ? url.protocol : url.origin;
}

/** Headers for every consent/error page (and the redirects around them). */
export function pageHeaders(config: Pick<McpConfig, 'allowedRedirectUris'>): Record<string, string> {
  const sources = [...new Set(config.allowedRedirectUris.map(formActionSource))];
  return {
    'content-security-policy': `default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; form-action 'self' ${sources.join(' ')}`,
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer',
  };
}

const STYLE = `
  body { font-family: system-ui, sans-serif; background: #f6f6f8; color: #1d1d22; margin: 0; padding: 16px; }
  main { max-width: 480px; margin: 48px auto; background: #fff; border-radius: 12px; padding: 24px;
         box-shadow: 0 1px 3px rgba(0,0,0,.12); }
  h1 { font-size: 1.25rem; margin: 0 0 12px; }
  p { line-height: 1.5; }
  .actions { display: flex; gap: 12px; margin-top: 24px; }
  button { font: inherit; padding: 8px 18px; border-radius: 8px; border: 1px solid #c9c9d1; background: #fff; cursor: pointer; }
  button.primary { background: #2f5bea; border-color: #2f5bea; color: #fff; }
  @media (prefers-color-scheme: dark) {
    body { background: #16161a; color: #ececf1; }
    main { background: #212127; box-shadow: none; }
    button { background: #2a2a31; color: #ececf1; border-color: #3a3a43; }
  }`;

function page(title: string, body: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>${escapeHtml(title)}</title>
<style>${STYLE}</style>
</head>
<body>
<main>
${body}
</main>
</body>
</html>`;
}

export function renderErrorPage(message: string): string {
  return page('NotReclaim: sign-in failed', `<h1>Could not connect to NotReclaim</h1>\n<p>${escapeHtml(message)}</p>`);
}

export function renderConsentPage(v: { clientName: string; clientHost: string; email: string; tx: string; csrf: string }): string {
  return page(
    'NotReclaim: allow access?',
    `<h1>Connect to NotReclaim</h1>
<p>Allow <strong>${escapeHtml(v.clientName)}</strong> (${escapeHtml(v.clientHost)}) to use your NotReclaim account <strong>${escapeHtml(v.email)}</strong>? It will be able to read your tasks and calendar; create, edit, complete and delete tasks; pin, move and unpin task blocks; and reorder your Priorities board.</p>
<form method="post" action="/oauth/consent">
<input type="hidden" name="tx" value="${escapeHtml(v.tx)}">
<input type="hidden" name="csrf" value="${escapeHtml(v.csrf)}">
<div class="actions">
<button type="submit" name="decision" value="approve" class="primary">Approve</button>
<button type="submit" name="decision" value="deny">Deny</button>
</div>
</form>`,
  );
}
