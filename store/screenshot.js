// Renders real job cards from fixtures. ?s=1|2|3 picks the scene, &theme=dark|light the palette.
const q = new URLSearchParams(location.search);
const theme = q.get('theme') || 'dark';
const sheet = new CSSStyleSheet();
const forced = RDS.ui.tokensCSS.replace(/@media \(prefers-color-scheme: dark\)/g, theme === 'dark' ? '@media all' : '@media not all');
sheet.replaceSync(forced + RDS.ui.jobCardCSS);
document.adoptedStyleSheets = [sheet];
document.documentElement.style.colorScheme = theme;

const base = { id: 'x', magnet: 'magnet:?xt=urn:btih:dd8255ecdc7ca55fb0bbf81323d87062db1f6d1c', hash: 'dd8255ecdc7ca55fb0bbf81323d87062db1f6d1c', source: 'click', torrentId: 'T', createdAt: 0, updatedAt: 0 };
const scenes = {
  1: { h: 'Click a magnet link. Get a direct download.', p: 'RD-Siphon checks your Real-Debrid account the moment you click and tells you if the file is ready.',
       jobs: [{ phase: 'probing', name: 'Big Buck Bunny' }, { phase: 'cached', name: 'Big Buck Bunny', status: 'downloaded', progress: 100, bytes: 276445467, fileCount: 3 }] },
  2: { h: 'Not cached yet? You choose.', p: 'Watch live progress, let Real-Debrid finish in the background and download automatically, or hand the link to your own torrent client.',
       jobs: [{ phase: 'uncached', name: 'Sintel (2010) 4K', status: 'downloading', progress: 37, seeders: 48, speed: 9437184, bytes: 1288490188 }, { phase: 'waiting', name: 'Cosmos Laundromat', status: 'downloading', progress: 72, seeders: 21, speed: 6291456, bytes: 2362232012, keep: true }] },
  3: { h: 'Stays out of your way.', p: 'One click to connect your account. Shift+Click always goes straight to your torrent client, and unused checks are removed from Real-Debrid.',
       jobs: [{ phase: 'done', name: 'Tears of Steel', linkCount: 1, keep: true }, { phase: 'needs_auth', name: 'Big Buck Bunny', error: { code: 'NO_AUTH', message: 'Sign in to Real-Debrid' } }] },
};
const s = scenes[q.get('s') || 1];
document.getElementById('h').textContent = s.h;
document.getElementById('p').textContent = s.p;
for (const j of s.jobs) {
  const card = RDS.ui.createJobCard({ variant: 'toast', onAction() {}, onClose() {} });
  card.update({ ...base, ...j });
  document.getElementById('cards').append(card.el);
}
