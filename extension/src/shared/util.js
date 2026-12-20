// Magnet parsing and formatting helpers. Classic script + side-effect module,
// like protocol.js. Exposes RDS.magnet and RDS.fmt.
(() => {
  const RDS = (globalThis.RDS ||= {});

  const HEX40 = /^[a-f0-9]{40}$/i;
  const B32 = /^[a-z2-7]{32}$/i;
  const B32_ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';

  function base32ToHex(b32) {
    let bits = '';
    for (const ch of b32.toLowerCase()) {
      const v = B32_ALPHABET.indexOf(ch);
      if (v < 0) return null;
      bits += v.toString(2).padStart(5, '0');
    }
    let hex = '';
    for (let i = 0; i + 4 <= bits.length; i += 4) hex += parseInt(bits.slice(i, i + 4), 2).toString(16);
    return hex.slice(0, 40);
  }

  /** Normalise a btih value (40 hex or 32 base32) to lowercase hex, or null. */
  function normalizeHash(value) {
    if (typeof value !== 'string') return null;
    const v = value.trim();
    if (HEX40.test(v)) return v.toLowerCase();
    if (B32.test(v)) return base32ToHex(v);
    return null;
  }

  function safeDecode(s) {
    const spaced = s.replace(/\+/g, ' ');
    try {
      return decodeURIComponent(spaced);
    } catch {
      return spaced; // stray % that is not an escape
    }
  }

  const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

  /**
   * Turn a raw dn= value into display text. Sites often encode names twice
   * (%2520) or leave HTML entities in them (&#39;, &amp;), so undo both.
   */
  function cleanName(raw) {
    let s = safeDecode(raw);
    for (let i = 0; i < 2 && /%[0-9a-f]{2}/i.test(s); i++) {
      let next;
      try {
        next = decodeURIComponent(s);
      } catch {
        break;
      }
      if (next === s) break;
      s = next;
    }
    for (let i = 0; i < 2; i++) {
      const next = s.replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|[a-z]{2,6});/gi, (m, e) => {
        if (e[0] !== '#') return ENTITIES[e.toLowerCase()] ?? m;
        const code = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
        return code > 31 && code <= 0x10ffff ? String.fromCodePoint(code) : m;
      });
      if (next === s) break;
      s = next;
    }
    return s.replace(/\s+/g, ' ').trim();
  }

  /**
   * Parse a magnet URI.
   * @param {string} uri
   * @returns {{magnet:string, hash:string, name:string}|null} null unless it has a v1 btih hash
   */
  function parse(uri) {
    if (typeof uri !== 'string') return null;
    let s = uri.trim();
    if (/^magnet%3a/i.test(s)) s = safeDecode(s); // some sites double-encode
    if (!/^magnet:\?/i.test(s)) return null;
    const query = s.slice(s.indexOf('?') + 1).split('#')[0];
    let hash = null;
    let name = '';
    for (const part of query.split('&')) {
      const eq = part.indexOf('=');
      if (eq < 0) continue;
      const key = part.slice(0, eq).toLowerCase().replace(/\.\d+$/, '');
      const val = part.slice(eq + 1);
      if (key === 'xt' && !hash) {
        const m = /^urn:btih:([a-z0-9]+)$/i.exec(safeDecode(val));
        if (m) hash = normalizeHash(m[1]);
      } else if (key === 'dn' && !name) {
        name = cleanName(val);
      }
    }
    if (!hash) return null;
    return { magnet: s, hash, name };
  }

  /** Build a bare magnet URI from a hash (hex or base32). */
  function fromHash(hash, name) {
    const hex = normalizeHash(hash);
    if (!hex) return null;
    return `magnet:?xt=urn:btih:${hex}${name ? `&dn=${encodeURIComponent(name)}` : ''}`;
  }

  /**
   * Find a magnet in free text (clipboard, selection): a magnet URI anywhere in
   * it, else a bare info hash when the text is essentially just the hash.
   * @returns {{magnet:string, hash:string, name:string}|null}
   */
  function find(text) {
    if (typeof text !== 'string') return null;
    const t = text.trim();
    if (!t || t.length > 20000) return null;
    const m = /magnet(?::|%3a)\?[^\s"'<>]+/i.exec(t);
    if (m) {
      const parsed = parse(m[0]);
      if (parsed) return parsed;
    }
    // Bare hash: only when it is the whole text (optionally labelled), so commit
    // SHAs in the middle of prose are not mistaken for torrents.
    const h = /^(?:(?:info[\s_-]?hash|btih|hash)\s*[:=]?\s*)?([a-f0-9]{40}|[a-z2-7]{32})$/i.exec(t);
    if (h) {
      const magnet = fromHash(h[1]);
      if (magnet) return parse(magnet);
    }
    return null;
  }

  RDS.magnet = Object.freeze({ parse, find, fromHash, normalizeHash });

  function bytes(n) {
    if (!Number.isFinite(n) || n <= 0) return '';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let i = 0;
    let v = n;
    while (v >= 1024 && i < units.length - 1) {
      v /= 1024;
      i++;
    }
    return `${v >= 100 || i === 0 ? Math.round(v) : v.toFixed(v >= 10 ? 1 : 2)} ${units[i]}`;
  }

  function speed(n) {
    const b = bytes(n);
    return b ? `${b}/s` : '';
  }

  /** Whole days of premium left from seconds. */
  function days(seconds) {
    return Number.isFinite(seconds) && seconds > 0 ? Math.floor(seconds / 86400) : 0;
  }

  RDS.fmt = Object.freeze({ bytes, speed, days });
})();
