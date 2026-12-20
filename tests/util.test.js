import test from 'node:test';
import assert from 'node:assert/strict';
import '../extension/src/shared/protocol.js';
import '../extension/src/shared/util.js';

const { magnet, fmt } = globalThis.RDS;
const HEX = 'dd8255ecdc7ca55fb0bbf81323d87062db1f6d1c';

test('parse reads hash and name', () => {
  const p = magnet.parse(`magnet:?xt=urn:btih:${HEX.toUpperCase()}&dn=Big+Buck%20Bunny&tr=udp%3A%2F%2Fx`);
  assert.equal(p.hash, HEX);
  assert.equal(p.name, 'Big Buck Bunny');
});

test('parse accepts uppercase scheme, base32 and encoded magnets', () => {
  assert.equal(magnet.parse(`MAGNET:?xt=urn:btih:${HEX}`).hash, HEX);
  assert.equal(magnet.parse('magnet:?xt=urn:btih:3WBFL3G4PSSV7MF37AJSHWDQMLNR63I4').hash, HEX);
  assert.equal(magnet.parse(`magnet%3A%3Fxt%3Durn%3Abtih%3A${HEX}`).hash, HEX);
});

test('parse rejects non-magnets and magnets without btih', () => {
  assert.equal(magnet.parse('https://example.com'), null);
  assert.equal(magnet.parse('magnet:?dn=nothing'), null);
  assert.equal(magnet.parse('magnet:?xt=urn:btmh:1220' + 'a'.repeat(64)), null);
  assert.equal(magnet.parse(null), null);
});

test('find locates magnets in text and bare hashes only when alone', () => {
  assert.equal(magnet.find(`see magnet:?xt=urn:btih:${HEX}&dn=a here`).hash, HEX);
  assert.equal(magnet.find(`  ${HEX}\n`).hash, HEX);
  assert.equal(magnet.find(`Info Hash: ${HEX}`).hash, HEX);
  assert.equal(magnet.find(`commit ${HEX} fixed the bug`), null);
  assert.equal(magnet.find('hello'), null);
});

test('fmt', () => {
  assert.equal(fmt.bytes(0), '');
  assert.equal(fmt.bytes(1536), '1.50 KB');
  assert.equal(fmt.bytes(5 * 1024 ** 3), '5.00 GB');
  assert.equal(fmt.speed(2 * 1024 ** 2), '2.00 MB/s');
  assert.equal(fmt.days(86400 * 3 + 5), 3);
});
