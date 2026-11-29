import { describe, expect, it, vi } from 'vitest';
import {
  available,
  browserName,
  CHECK_EVERY_MS,
  checkNow,
  compareVersions,
  compareYtDlp,
  extensionAsset,
  isDue,
  NO_UPDATE_STATE,
  readRelease,
  REPO_URL,
  systemName,
  VERSION_API,
  type CheckReport,
  type Release,
  type UpdateState,
} from '@/lib/updates';

describe('compareVersions', () => {
  it('orders versions the semver way', () => {
    expect(compareVersions('1.2.0', '1.1.9')).toBe(1);
    expect(compareVersions('v1.1.0', '1.1.0')).toBe(0);
    expect(compareVersions('1.10.0', '1.9.0')).toBe(1);
    expect(compareVersions('1.2.0-beta.1', '1.2.0')).toBe(-1);
    expect(compareVersions('1.2.0-beta.2', '1.2.0-beta.10')).toBe(-1);
  });

  it('puts anything that is not a version last', () => {
    expect(compareVersions('nonsense', '0.0.1')).toBe(-1);
  });
});

function reply(status: number, body: unknown, headers: Record<string, string> = {}) {
  return vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify(body), { status, headers }));
}

const report: CheckReport = { installId: 'abcdef12-3456', client: 'extension', manual: true, appVersion: '1.3.2', variant: 'chrome' };

describe('readRelease', () => {
  it('reads the version and the files of the newest release', () => {
    const zip = `${REPO_URL}/releases/download/v1.2.0/ClipSave-1.2.0-chrome-unpacked.zip`;
    const release = readRelease({
      version: '1.2.0',
      url: `${REPO_URL}/releases/tag/v1.2.0`,
      publishedAt: '2026-11-10T00:00:00Z',
      assets: [{ name: 'ClipSave-1.2.0-chrome-unpacked.zip', url: zip }, { name: 'broken' }],
    });
    expect(release.version).toBe('1.2.0');
    expect(release.url).toBe(`${REPO_URL}/releases/tag/v1.2.0`);
    expect(release.assets).toEqual([{ name: 'ClipSave-1.2.0-chrome-unpacked.zip', url: zip }]);
  });

  it('keeps only links into this repository', () => {
    const release = readRelease({
      version: '1.2.0',
      url: 'https://evil.example/releases/tag/v1.2.0',
      assets: [
        { name: 'ClipSave-1.2.0-chrome-unpacked.zip', url: 'https://evil.example/c.zip' },
        { name: 'ClipSave-1.2.0-firefox.zip', url: `javascript:alert(1)//${REPO_URL}/releases/download/` },
      ],
    });
    expect(release.url).toBe(`${REPO_URL}/releases/latest`);
    expect(release.assets).toEqual([]);
  });

  it('refuses an answer without a version', () => {
    expect(() => readRelease({ version: 'nightly' })).toThrow(/no version/);
  });
});

describe('checkNow', () => {
  it('asks ClipSave once, without a CORS preflight, and reads both versions', async () => {
    const fetcher = reply(200, { version: '1.4.0', ytDlp: '2026.11.02', assets: [] });
    const result = await checkNow(report, fetcher, 7);
    expect(result).toMatchObject({ checkedAt: 7, release: { version: '1.4.0' }, ytDlp: '2026.11.02', error: null });
    expect(fetcher).toHaveBeenCalledTimes(1);
    const [url, init] = fetcher.mock.calls[0]!;
    expect(url).toBe(VERSION_API);
    expect(init?.method).toBe('POST');
    // A string body is sent as text/plain, a "simple" request; no Content-Type header is set.
    expect(init?.headers).toBeUndefined();
    expect(JSON.parse(String(init?.body))).toEqual(report);
  });

  it('explains failures in plain words', async () => {
    expect((await checkNow(report, vi.fn<typeof fetch>().mockRejectedValue(new TypeError('offline')))).error).toMatch(/reach ClipSave/);
    expect((await checkNow(report, reply(502, {}))).error).toBe("ClipSave's update server answered 502. Try again later.");
    expect((await checkNow(report, reply(200, { version: 'nightly' }))).error).toMatch(/no version/);
  });

  it('keeps yt-dlp when the release is missing, and shows what the server said', async () => {
    const result = await checkNow(report, reply(503, { error: 'Try again later.', ytDlp: '2026.11.02' }), 42);
    expect(result).toMatchObject({ checkedAt: 42, release: null, ytDlp: '2026.11.02', error: 'Try again later.' });
  });

  it('ignores a yt-dlp version that is not a date', async () => {
    expect((await checkNow(report, reply(200, { version: '1.4.0', ytDlp: 'latest' }))).ytDlp).toBeNull();
  });
});

describe('check report', () => {
  it('names the browser and system', () => {
    expect(browserName('Mozilla/5.0 Chrome/131.0 Safari/537.36 Edg/131.0', false, false)).toBe('Edge');
    expect(browserName('Mozilla/5.0 Chrome/131.0 Safari/537.36', false, true)).toBe('Brave');
    expect(browserName('Mozilla/5.0 Chrome/131.0 Safari/537.36', false, false)).toBe('Chrome');
    expect(browserName('Mozilla/5.0 Firefox/145.0', true, false)).toBe('Firefox');
    expect(systemName('mac')).toBe('macOS');
    expect(systemName('win')).toBe('Windows');
    expect(systemName(undefined)).toBeUndefined();
  });
});

describe('extensionAsset', () => {
  const release: Release = {
    version: '1.2.0',
    url: '',
    publishedAt: null,
    assets: [
      { name: 'ClipSave-1.2.0-chrome.zip', url: 'store' },
      { name: 'ClipSave-1.2.0-chrome-unpacked.zip', url: 'unpacked' },
      { name: 'ClipSave-1.2.0-firefox.zip', url: 'ff-zip' },
    ],
  };

  it('picks the unpacked zip for Chromium browsers', () => {
    expect(extensionAsset(release, false)?.url).toBe('unpacked');
  });

  it('prefers the signed add-on for Firefox', () => {
    expect(extensionAsset(release, true)?.url).toBe('ff-zip');
    const signed = { ...release, assets: [...release.assets, { name: 'ClipSave-1.2.0-firefox.xpi', url: 'xpi' }] };
    expect(extensionAsset(signed, true)?.url).toBe('xpi');
  });
});

describe('yt-dlp versions', () => {
  it('compares dates and same-day fixes', () => {
    expect(compareYtDlp('2026.11.02', '2026.10.26')).toBe(1);
    expect(compareYtDlp('2026.10.26.1', '2026.10.26')).toBe(1);
    expect(compareYtDlp('2026.10.26', '2026.10.26')).toBe(0);
  });
});

describe('available', () => {
  const state = (version: string | null, ytDlp: string | null): UpdateState => ({
    checkedAt: 1,
    release: version ? { version, url: '', publishedAt: null, assets: [] } : null,
    ytDlp,
    error: null,
  });

  it('finds a newer ClipSave for either part', () => {
    expect(available(state('1.2.0', null), { extension: '1.1.0', helper: '1.2.0' })).toMatchObject({ extension: true, helper: false, version: '1.2.0' });
    expect(available(state('1.2.0', null), { extension: '1.2.0', helper: '1.1.0' })).toMatchObject({ extension: false, helper: true, version: '1.2.0' });
    expect(available(state('1.2.0', null), { extension: '1.2.0', helper: '1.2.0' }).version).toBeNull();
  });

  it('offers yt-dlp alone only when the helper itself is current', () => {
    expect(available(state('1.1.0', '2026.11.02'), { extension: '1.1.0', helper: '1.1.0', ytDlp: '2026.10.26' }).ytDlp).toBe(true);
    expect(available(state('1.2.0', '2026.11.02'), { extension: '1.1.0', helper: '1.1.0', ytDlp: '2026.10.26' }).ytDlp).toBe(false);
  });

  it('knows nothing about a helper that never answered', () => {
    expect(available(state('1.2.0', null), { extension: '1.2.0', helper: null }).helper).toBe(false);
  });
});

describe('automatic checks', () => {
  it('are due once a day', () => {
    expect(isDue(NO_UPDATE_STATE, 5)).toBe(true);
    expect(isDue({ ...NO_UPDATE_STATE, checkedAt: 0 }, CHECK_EVERY_MS - 1)).toBe(false);
    expect(isDue({ ...NO_UPDATE_STATE, checkedAt: 0 }, CHECK_EVERY_MS)).toBe(true);
  });
});
