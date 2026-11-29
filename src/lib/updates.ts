/**
 * Finding out whether a newer ClipSave is out. Asked when the person clicks Check now, or once a day when they
 * turned automatic checks on. The answer comes from ClipSave's own site, which reads GitHub at most hourly for
 * everyone, so a check never runs into GitHub's per-network limit.
 */

export const REPO = 'sahedulislamrony/ClipSave-Extensions';
export const REPO_URL = `https://github.com/${REPO}`;
export const VERSION_API = 'https://ext.clipsave.link/api/version';

export interface ReleaseAsset {
  name: string;
  url: string;
}

export interface Release {
  version: string;
  url: string;
  publishedAt: string | null;
  assets: ReleaseAsset[];
}

const PATTERN = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/;

/**
 * Negative when a < b, positive when a > b, zero when equal, by the Semantic Versioning rules. The same
 * rules as scripts/semver.mjs, which the release scripts use. Anything that isn't a version sorts lowest.
 */
export function compareVersions(a: string, b: string): number {
  const pa = PATTERN.exec(a.replace(/^v/, ''));
  const pb = PATTERN.exec(b.replace(/^v/, ''));
  if (!pa || !pb) return pa ? 1 : pb ? -1 : 0;
  for (let i = 1; i <= 3; i++) {
    const diff = Number(pa[i]) - Number(pb[i]);
    if (diff) return Math.sign(diff);
  }
  const [preA, preB] = [pa[4], pb[4]];
  if (preA === preB) return 0;
  if (preA === undefined) return 1;
  if (preB === undefined) return -1;
  const idsA = preA.split('.');
  const idsB = preB.split('.');
  for (let i = 0; i < Math.max(idsA.length, idsB.length); i++) {
    const [x, y] = [idsA[i], idsB[i]];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const [nx, ny] = [/^\d+$/.test(x), /^\d+$/.test(y)];
    if (nx && ny && Number(x) !== Number(y)) return Math.sign(Number(x) - Number(y));
    if (nx !== ny) return nx ? -1 : 1;
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

/** The file to install this build from: the unpacked zip for Chromium, the signed add-on (else the zip) for Firefox. */
export function extensionAsset(release: Release, firefox: boolean): ReleaseAsset | null {
  const named = (suffix: string) => release.assets.find((asset) => asset.name.endsWith(suffix)) ?? null;
  return firefox ? (named('-firefox.xpi') ?? named('-firefox.zip')) : named('-chrome-unpacked.zip');
}

/** yt-dlp versions are dates, sometimes with a fourth number for a same-day fix. */
export function compareYtDlp(a: string, b: string): number {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (Number.isNaN(diff)) return 0;
    if (diff) return Math.sign(diff);
  }
  return 0;
}

/** What the last check found. Kept in extension storage so the popup and Settings both see it. */
export interface UpdateState {
  checkedAt: number | null;
  release: Release | null;
  ytDlp: string | null;
  error: string | null;
}

export const NO_UPDATE_STATE: UpdateState = { checkedAt: null, release: null, ytDlp: null, error: null };

/** Automatic checks run at most this often. */
export const CHECK_EVERY_MS = 24 * 60 * 60 * 1000;

export function isDue(state: UpdateState, now: number): boolean {
  return state.checkedAt === null || now - state.checkedAt >= CHECK_EVERY_MS;
}

export interface Installed {
  extension: string;
  /** Unknown until the helper has answered once; null when it isn't installed. */
  helper?: string | null;
  ytDlp?: string | null;
}

export interface Available {
  extension: boolean;
  helper: boolean;
  ytDlp: boolean;
  /** The newest ClipSave version, when either part is behind it. */
  version: string | null;
}

export function available(state: UpdateState, installed: Installed): Available {
  const newest = state.release?.version ?? null;
  const extension = !!newest && compareVersions(newest, installed.extension) > 0;
  const helper = !!newest && !!installed.helper && compareVersions(newest, installed.helper) > 0;
  // A full update brings the newest yt-dlp too, so it only counts on its own.
  const ytDlp = !helper && !!state.ytDlp && !!installed.ytDlp && compareYtDlp(state.ytDlp, installed.ytDlp) > 0;
  return { extension, helper, ytDlp, version: extension || helper ? newest : null };
}

/**
 * What a check tells the site, so it can count active installs: a random ID made on this install (not tied to the
 * person or the browser profile), the versions in use and the kind of browser and system. Nothing else.
 */
export interface CheckReport {
  installId: string;
  client: 'extension';
  manual: boolean;
  appVersion: string;
  variant: 'chrome' | 'firefox';
  helperVersion?: string;
  ytDlpVersion?: string;
  os?: string;
  browser?: string;
  locale?: string;
}

/** Plain names for `runtime.getPlatformInfo().os`. */
export function systemName(os: string | undefined): string | undefined {
  const names: Record<string, string> = { mac: 'macOS', win: 'Windows', linux: 'Linux', cros: 'ChromeOS', android: 'Android', openbsd: 'OpenBSD' };
  return os ? (names[os] ?? os) : undefined;
}

/** Which Chromium browser this is. Brave reports itself as Chrome in its user agent, so it's told apart by `navigator.brave`. */
export function browserName(userAgent: string, firefox: boolean, brave: boolean): string {
  if (firefox) return 'Firefox';
  if (brave) return 'Brave';
  if (/Edg\//.test(userAgent)) return 'Edge';
  if (/OPR\//.test(userAgent)) return 'Opera';
  if (/Vivaldi/.test(userAgent)) return 'Vivaldi';
  return 'Chrome';
}

const YTDLP_PATTERN = /^\d{4}\.\d{2}\.\d{2}(\.\d+)?$/;

interface Answer {
  version?: unknown;
  url?: unknown;
  publishedAt?: unknown;
  assets?: { name?: unknown; url?: unknown }[];
  ytDlp?: unknown;
  error?: unknown;
}

/** The release in the site's answer. Settings links to these, so only links into this repository's own releases are kept. */
export function readRelease(body: Answer): Release {
  const version = typeof body.version === 'string' ? body.version.replace(/^v/, '') : '';
  if (!PATTERN.test(version)) throw new Error("The update server's answer had no version in it.");
  const ours = (url: unknown, prefix: string): url is string => typeof url === 'string' && url.startsWith(prefix);
  return {
    version,
    url: ours(body.url, `${REPO_URL}/releases/`) ? body.url : `${REPO_URL}/releases/latest`,
    publishedAt: typeof body.publishedAt === 'string' ? body.publishedAt : null,
    assets: (Array.isArray(body.assets) ? body.assets : [])
      .filter((asset) => typeof asset?.name === 'string' && ours(asset.url, `${REPO_URL}/releases/download/`))
      .map((asset) => ({ name: asset.name as string, url: asset.url as string })),
  };
}

/**
 * Asks the site for the newest ClipSave and yt-dlp in one request. One missing from the answer doesn't hide the
 * other. The report goes as text/plain, which needs no CORS preflight.
 */
export async function checkNow(report: CheckReport, fetcher: typeof fetch = fetch, now = Date.now()): Promise<UpdateState> {
  const failed = (error: string, ytDlp: string | null = null): UpdateState => ({ checkedAt: now, release: null, ytDlp, error });
  let response: Response;
  try {
    response = await fetcher(VERSION_API, { method: 'POST', body: JSON.stringify(report), cache: 'no-store' });
  } catch {
    return failed("Couldn't reach ClipSave's update server. Check your internet connection and try again.");
  }
  let body: Answer = {};
  try {
    body = (await response.json()) as Answer;
  } catch {
    // Handled below as an answer without a version.
  }
  const ytDlp = typeof body.ytDlp === 'string' && YTDLP_PATTERN.test(body.ytDlp) ? body.ytDlp : null;
  if (!response.ok) {
    const said = typeof body.error === 'string' ? body.error.slice(0, 200) : null;
    return failed(said ?? `ClipSave's update server answered ${response.status}. Try again later.`, ytDlp);
  }
  try {
    return { checkedAt: now, release: readRelease(body), ytDlp, error: null };
  } catch (err) {
    return failed((err as Error).message, ytDlp);
  }
}
