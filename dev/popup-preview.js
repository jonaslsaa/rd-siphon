// State switcher for dev/popup-preview.html. Selection lives in the URL hash.
(() => {
  const { STATES } = globalThis.RDS_PREVIEW;
  const stage = document.getElementById('stage');
  const statesEl = document.getElementById('states');

  function readHash() {
    const p = new URLSearchParams(location.hash.slice(1));
    return {
      state: STATES.some((s) => s.id === p.get('state')) ? p.get('state') : STATES[0].id,
      theme: ['system', 'light', 'dark'].includes(p.get('theme')) ? p.get('theme') : 'system',
      view: p.get('view') === 'all' ? 'all' : 'single',
    };
  }

  let sel = readHash();

  function writeHash() {
    const p = new URLSearchParams(sel);
    history.replaceState(null, '', `#${p}`);
  }

  // State buttons, grouped.
  let group = null;
  for (const s of STATES) {
    if (s.group !== group) {
      group = s.group;
      const h = document.createElement('h2');
      h.textContent = group;
      statesEl.append(h);
      const list = document.createElement('div');
      list.className = 'states';
      statesEl.append(list);
    }
    const b = document.createElement('button');
    b.type = 'button';
    b.dataset.state = s.id;
    b.textContent = s.label;
    b.addEventListener('click', () => {
      sel = { ...sel, state: s.id, view: 'single' };
      update();
    });
    statesEl.lastElementChild.append(b);
  }

  for (const id of ['theme', 'view']) {
    document.getElementById(id).addEventListener('click', (e) => {
      const v = e.target.closest('button')?.dataset.value;
      if (!v) return;
      sel = { ...sel, [id]: v };
      update();
    });
  }
  document.getElementById('reload').addEventListener('click', () => update(true));

  function frame(state) {
    const fig = document.createElement('figure');
    const cap = document.createElement('figcaption');
    cap.textContent = STATES.find((s) => s.id === state).label;
    const f = document.createElement('iframe');
    f.title = `Popup: ${cap.textContent}`;
    f.dataset.state = state;
    f.src = `popup-frame.html?state=${encodeURIComponent(state)}&theme=${sel.theme}&t=${Date.now()}`;
    fig.append(cap, f);
    return fig;
  }

  function update() {
    writeHash();
    document.documentElement.dataset.theme = sel.theme;
    for (const b of document.querySelectorAll('#theme button')) b.setAttribute('aria-pressed', String(b.dataset.value === sel.theme));
    for (const b of document.querySelectorAll('#view button')) b.setAttribute('aria-pressed', String(b.dataset.value === sel.view));
    for (const b of statesEl.querySelectorAll('button')) b.setAttribute('aria-pressed', String(sel.view === 'single' && b.dataset.state === sel.state));
    stage.replaceChildren(...(sel.view === 'all' ? STATES.map((s) => frame(s.id)) : [frame(sel.state)]));
  }

  // Frames report their content height (cross-origin under file://, so postMessage).
  window.addEventListener('message', (e) => {
    const d = e.data;
    if (!d || d.type !== 'rds-preview-size') return;
    for (const f of stage.querySelectorAll('iframe')) if (f.contentWindow === e.source) f.style.height = `${Math.max(60, d.height)}px`;
  });

  window.addEventListener('hashchange', () => {
    sel = readHash();
    update();
  });

  update();
})();
