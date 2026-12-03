// Site rules: what the agent may do on which site. Pure functions, used by the extension (which
// enforces them) and by the tests. Nothing here reads files or talks to Chrome.

/** From least to most permission. `ask` means "not decided yet: ask the user". */
export const LEVELS = ['block', 'ask', 'read', 'write', 'auto'] as const;
export type Level = (typeof LEVELS)[number];
export type Rules = { default: Level; sites: Record<string, Level> };

/** What applies before the user has approved anything. */
export const NO_RULES: Rules = { default: 'ask', sites: {} };

const rank = (level: Level) => LEVELS.indexOf(level);
export const atLeast = (level: Level, needed: Level) => rank(level) >= rank(needed);
const lower = (a: Level, b: Level) => (rank(a) <= rank(b) ? a : b);
const isLevel = (value: unknown): value is Level => LEVELS.includes(value as Level);

/**
 * The host of an http(s) URL in the one form rules are compared in: lower case, punycode for
 * international names, no trailing dot. Undefined for anything that is not an http(s) URL.
 */
export function hostOf(url: unknown): string | undefined {
  if (typeof url !== 'string') return undefined;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
    return parsed.hostname.replace(/\.$/, '') || undefined;
  } catch {
    return undefined;
  }
}

/** A key of `sites`, put through the same normalization as hosts. "*.example.com" covers subdomains only, not example.com itself. */
function normalizeKey(key: string): string | undefined {
  const wildcard = key.startsWith('*.');
  const name = wildcard ? key.slice(2) : key;
  if (name === '' || /[\s/\\@?#*]/.test(name)) return undefined;
  try {
    const parsed = new URL(`http://${name}/`);
    if (parsed.port !== '' || parsed.pathname !== '/' || parsed.username !== '') return undefined;
    const host = parsed.hostname.replace(/\.$/, '');
    return host === '' ? undefined : (wildcard ? '*.' : '') + host;
  } catch {
    return undefined;
  }
}

export type Parsed = { ok: true; rules: Rules } | { ok: false; error: string };

/** Reads the text of rules.json. Anything unexpected makes the whole file invalid: a rules file is no place to guess. */
export function parseRules(text: string): Parsed {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch (error) {
    return { ok: false, error: `not valid JSON (${(error as Error).message})` };
  }
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return { ok: false, error: 'must be an object with "default" and "sites"' };
  const { default: fallback = 'ask', sites = {}, ...unknown } = data as Record<string, unknown>;
  if (Object.keys(unknown).length > 0) return { ok: false, error: `unknown key ${JSON.stringify(Object.keys(unknown)[0])}` };
  // Write access always names a site: one line must not be able to open every site to writing.
  if (fallback !== 'block' && fallback !== 'ask' && fallback !== 'read') return { ok: false, error: '"default" must be block, ask or read' };
  if (typeof sites !== 'object' || sites === null || Array.isArray(sites)) return { ok: false, error: '"sites" must be an object' };

  const rules: Rules = { default: fallback, sites: {} };
  for (const [key, level] of Object.entries(sites)) {
    const site = normalizeKey(key);
    if (site === undefined) return { ok: false, error: `${JSON.stringify(key)} is not a site name (use example.com or *.example.com, without scheme, port or path)` };
    if (!isLevel(level)) return { ok: false, error: `${JSON.stringify(key)} must be one of ${LEVELS.join(', ')}` };
    // Two spellings of one site: the lower permission wins.
    const existing = rules.sites[site];
    rules.sites[site] = existing === undefined ? level : lower(existing, level);
  }
  return { ok: true, rules };
}

/** The level for a host: its own entry, else the closest "*." entry above it, else the default. */
export function levelFor(rules: Rules, host: string): Level {
  const exact = rules.sites[host];
  if (exact !== undefined) return exact;
  const labels = host.split('.');
  for (let i = 1; i < labels.length; i++) {
    const wide = rules.sites[`*.${labels.slice(i).join('.')}`];
    if (wide !== undefined) return wide;
  }
  return rules.default;
}

// ---- Comparing two sets of rules -----------------------------------------------------------------
//
// "Does this change give more permission anywhere?" has to hold for every possible host, so it is
// answered with one test host per entry: for "example.com" the host itself, for "*.example.com" a
// subdomain that no entry on either side names, and for the default a host no entry matches.
// Every host on the internet gets the same pair of levels as one of these test hosts.

type Probe = { site: string; host: string };

function probes(a: Rules, b: Rules): Probe[] {
  const keys = [...new Set([...Object.keys(a.sites), ...Object.keys(b.sites)])];
  // The made-up label must not appear in any entry, or an entry could be written to catch the
  // test host and hide a change from the comparison.
  const used = new Set(keys.flatMap((key) => key.split('.')));
  let label = 'probe';
  for (let n = 0; used.has(label); n++) label = `probe${n}`;
  return [{ site: 'default', host: label }, ...keys.map((key) => ({ site: key, host: key.startsWith('*.') ? `${label}.${key.slice(2)}` : key }))];
}

export type Raise = { site: string; from: Level; to: Level };

/** Every place where `next` gives more permission than `current`. Empty means the change only lowers or keeps. */
export function raises(current: Rules, next: Rules): Raise[] {
  return probes(current, next)
    .map(({ site, host }) => ({ site, from: levelFor(current, host), to: levelFor(next, host) }))
    .filter(({ from, to }) => rank(to) > rank(from));
}

/** Rules that give each host the lower of its two levels: what stays in force while part of a change waits for approval. */
export function meet(a: Rules, b: Rules): Rules {
  const [fallback, ...sites] = probes(a, b);
  const at = (host: string) => lower(levelFor(a, host), levelFor(b, host));
  return { default: at(fallback!.host), sites: Object.fromEntries(sites.map(({ site, host }) => [site, at(host)])) };
}

export const sameRules = (a: Rules, b: Rules) => raises(a, b).length === 0 && raises(b, a).length === 0;
