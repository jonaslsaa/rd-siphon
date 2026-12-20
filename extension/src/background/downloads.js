// Unrestrict RD hoster links and hand them to chrome.downloads.
import '../shared/protocol.js';

const AUTH_CODES = new Set([globalThis.RDS.ERR.BAD_TOKEN, globalThis.RDS.ERR.NO_AUTH]);

/**
 * Unrestrict each link in turn and start a browser download for it.
 * Never throws. Partial failure is a success as long as `started > 0`.
 *
 * @param {string[]} links  `info.links` of a downloaded torrent
 * @param {{ unrestrict: (link: string) => Promise<{download: string}>,
 *           download?: (opts: object) => Promise<number> }} deps
 * @returns {Promise<{ total: number, started: number, failed: number,
 *                     downloadIds: number[], errors: {code: string, message: string}[] }>}
 */
export async function downloadLinks(links, { unrestrict, download = (opts) => globalThis.chrome.downloads.download(opts) } = {}) {
  const list = Array.isArray(links) ? links.filter((l) => typeof l === 'string' && l) : [];
  const result = { total: list.length, started: 0, failed: 0, downloadIds: [], errors: [] };
  let authFailure = null;

  for (const link of list) {
    if (authFailure) {
      // Signed out: every further unrestrict would fail the same way.
      result.failed++;
      result.errors.push(authFailure);
      continue;
    }
    try {
      const u = await unrestrict(link);
      const url = u?.download;
      if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) {
        throw Object.assign(new Error('Real-Debrid returned no download URL'), { code: 'DOWNLOAD_FAILED' });
      }
      const id = await download({ url, conflictAction: 'uniquify' });
      if (id === undefined || id === null) {
        throw Object.assign(new Error(globalThis.chrome?.runtime?.lastError?.message || 'The browser refused the download'), {
          code: 'DOWNLOAD_FAILED',
        });
      }
      result.started++;
      result.downloadIds.push(id);
    } catch (err) {
      const e = { code: typeof err?.code === 'string' ? err.code : 'DOWNLOAD_FAILED', message: err?.message || 'Download failed' };
      if (AUTH_CODES.has(e.code)) authFailure = e;
      result.failed++;
      result.errors.push(e);
    }
  }
  return result;
}
