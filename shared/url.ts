// The agent may only ever be sent to http(s) pages. Everything else is refused, and no rule can
// allow it: file: would read local files through the browser, javascript: is arbitrary script
// execution, and chrome: / chrome-extension: are the browser's own controls.

export type UrlCheck = { ok: true; url: string } | { ok: false; error: string };

export function checkUrl(input: unknown): UrlCheck {
  if (typeof input !== 'string') return { ok: false, error: 'url must be a string' };
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    return { ok: false, error: 'Not a valid absolute URL. Include the scheme, e.g. https://example.com' };
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return { ok: false, error: `Blocked: only http and https URLs are allowed, not ${url.protocol}` };
  }
  return { ok: true, url: url.href };
}
