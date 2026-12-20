// Fixture states for dev/popup-preview.html. Shared by the preview page (for
// the state list) and dev/popup-frame.js (which seeds the stubbed storage).
// build() runs inside the frame, after extension/src/shared/protocol.js.
(() => {
  const DAY_S = 86400;
  const MIN_MS = 60_000;

  const iso = (ms) => new Date(ms).toISOString();

  function user(now, patch) {
    return {
      username: 'quietfox',
      type: 'premium',
      premium: 142 * DAY_S + 5 * 3600,
      expiration: iso(now + 142 * DAY_S * 1000),
      fetched_at: now - 2 * MIN_MS,
      ...patch,
    };
  }

  const auth = { kind: 'oauth', access_token: 'preview-only', refresh_token: 'preview-only', client_id: 'x', client_secret: 'x', expires_at: Date.now() + 3600_000 };

  function pending(now) {
    return {
      status: 'pending',
      user_code: 'XK7QF2MR',
      verification_url: 'https://real-debrid.com/device',
      direct_verification_url: 'https://real-debrid.com/authorize?client_id=X245A4XAIBGVM&device_id=XK7QF2MR',
      device_code: 'preview',
      interval: 5,
      expires_at: now + 14 * MIN_MS + 32_000,
    };
  }

  const WAITING = [
    { name: 'Big.Buck.Bunny.2008.2160p.UHD.BluRay.x265.10bit.HDR.DTS-HD.MA.5.1-SIPHON', progress: 42.6, speed: 3_250_000, seeders: 37, status: 'downloading' },
    { name: 'ubuntu-24.04.1-desktop-amd64.iso', progress: 7.2, speed: 812_000, seeders: 112, status: 'downloading' },
    { name: 'Sintel (2010) [Open Movie] [1080p]', progress: 0, status: 'magnet_conversion', seeders: 0 },
  ];

  function jobs(now, count) {
    const out = {};
    WAITING.slice(0, count).forEach((w, i) => {
      const id = `wait-${i + 1}`;
      out[id] = {
        id,
        magnet: `magnet:?xt=urn:btih:${String(i + 1).repeat(40)}&dn=${encodeURIComponent(w.name)}`,
        hash: String(i + 1).repeat(40),
        name: w.name,
        source: 'click',
        phase: 'waiting',
        torrentId: `RD${i + 1}`,
        status: w.status,
        progress: w.progress,
        speed: w.speed,
        seeders: w.seeders,
        createdAt: now - (count - i) * 7 * MIN_MS,
        updatedAt: now,
      };
    });
    return out;
  }

  const MAGNET =
    'magnet:?xt=urn:btih:dd8255ecdc7ca55fb0bbf81323d87062db1f6d1c&dn=Big+Buck+Bunny+(2008)+1080p&tr=udp%3A%2F%2Fexplodie.org%3A6969';

  /**
   * Each state: id, label, group, and build(K, now) → { local, session, clipboard?, port?, script? }
   * where K is RDS.KEYS. port: how the fake background answers a capture.
   */
  const STATES = [
    { id: 'signed-out', group: 'Signed out', label: 'Signed out', build: () => ({}) },
    { id: 'login-pending', group: 'Signed out', label: 'Login pending (user code)', build: (K, now) => ({ session: { [K.login]: pending(now) } }) },
    {
      id: 'login-error',
      group: 'Signed out',
      label: 'Login error',
      build: (K, now) => ({
        session: { [K.login]: { ...pending(now), status: 'error', error: 'The code expired before it was approved. Connect again to get a new one.' } },
      }),
    },
    { id: 'token-error', group: 'Signed out', label: 'Private token rejected', build: () => ({ script: 'token-error' }) },

    { id: 'premium', group: 'Signed in', label: 'Premium · 0 waiting', build: (K, now) => ({ local: { [K.auth]: auth, [K.user]: user(now) } }) },
    {
      id: 'premium-expiring',
      group: 'Signed in',
      label: 'Premium · 4 days left',
      build: (K, now) => ({ local: { [K.auth]: auth, [K.user]: user(now, { username: 'nightowl_1987', premium: 4 * DAY_S + 3600 }), [K.settings]: { autoDownload: true } } }),
    },
    {
      id: 'free',
      group: 'Signed in',
      label: 'Free account',
      build: (K, now) => ({ local: { [K.auth]: auth, [K.user]: user(now, { type: 'free', premium: 0, expiration: null }) } }),
    },
    {
      id: 'expired',
      group: 'Signed in',
      label: 'Premium expired',
      build: (K, now) => ({ local: { [K.auth]: auth, [K.user]: user(now, { type: 'free', premium: 0, expiration: iso(now - 20 * DAY_S * 1000) }) } }),
    },
    {
      id: 'waiting-1',
      group: 'Waiting',
      label: '1 waiting transfer',
      build: (K, now) => ({ local: { [K.auth]: auth, [K.user]: user(now), [K.jobs]: jobs(now, 1) } }),
    },
    {
      id: 'waiting-3',
      group: 'Waiting',
      label: '3 waiting transfers',
      build: (K, now) => ({ local: { [K.auth]: auth, [K.user]: user(now), [K.jobs]: jobs(now, 3), [K.settings]: { autoDownload: true } } }),
    },

    {
      id: 'clipboard-none',
      group: 'Clipboard',
      label: 'No magnet in clipboard',
      build: (K, now) => ({ local: { [K.auth]: auth, [K.user]: user(now) }, clipboard: 'Lunch at 12:30?', script: 'clipboard' }),
    },
    {
      id: 'clipboard-cached',
      group: 'Clipboard',
      label: 'Magnet found · cached',
      build: (K, now) => ({ local: { [K.auth]: auth, [K.user]: user(now) }, clipboard: `look: ${MAGNET}`, port: 'cached', script: 'clipboard' }),
    },
    {
      id: 'clipboard-uncached',
      group: 'Clipboard',
      label: 'Magnet found · not cached',
      build: (K, now) => ({ local: { [K.auth]: auth, [K.user]: user(now), [K.jobs]: jobs(now, 1) }, clipboard: MAGNET, port: 'uncached', script: 'clipboard' }),
    },
    {
      id: 'clipboard-signed-out',
      group: 'Clipboard',
      label: 'Magnet found · signed out',
      build: () => ({ clipboard: MAGNET, script: 'clipboard' }),
    },
  ];

  globalThis.RDS_PREVIEW = { STATES, user, auth, pending };
})();
