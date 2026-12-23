/* The home page's sections, rendered from assets/data.

   Each file holds one section: { sectionLabel, title, subtitle, <items> }. sectionLabel names the section in the
   navigation; title and subtitle head it. The builders below turn a file into the section's markup and touch no
   DOM, so they can be checked outside a browser. In a browser this module fetches the files (index.html preloads
   them), fills the empty <section> shells, sets up the line figures and the board picker, and resolves `ready`.
   js/board.js waits for `ready` before it lays the sections on the board. */

export const SECTIONS = [
  { id: 'services', file: 'assets/data/expertise.json', build: data => servicesHtml(data) },
  { id: 'work', file: 'assets/data/projects.json', build: data => workHtml(data) },
  { id: 'boards', file: 'assets/data/boards.json', build: data => boardsHtml(data) },
  { id: 'process', file: 'assets/data/process.json', build: data => processHtml(data) },
];

export const esc = value => String(value == null ? '' : value)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const headHtml = data => `<h2>${esc(data.title)}</h2>
    <p class="sec-sub">${esc(data.subtitle)}</p>`;

// The figures are hairline's isometric line drawings, named by `icon`.
export const figureId = item => `fig-${item.icon}`;

export function servicesHtml(data) {
  const card = item => `
      <div class="card">
        ${item.icon ? `<div class="fig" id="${esc(figureId(item))}"></div><span class="fig-read" data-for="${esc(figureId(item))}" aria-hidden="true"></span>` : ''}
        <h3>${esc(item.name)}</h3>
        <p>${esc(item.description)}</p>
        <ul>${(item.tags || []).map(t => `<li>${esc(t)}</li>`).join('')}</ul>
        ${item.note ? `<p class="note">${esc(item.note)}${item.link ? ` <a href="${esc(item.link)}">See it</a>` : ''}</p>` : ''}
        ${item.price ? `<span class="price">${esc(item.price)}</span>` : ''}
      </div>`;
  return `${headHtml(data)}
    <div class="services">${(data.items || []).map(card).join('')}
    </div>`;
}

export function workHtml(data) {
  const item = p => `
      <a class="item" href="${esc(p.link)}"><img src="${esc(p.art)}" alt="${esc(p.artAlt)}" loading="lazy" decoding="async">
        <div>${p.tag ? `<span class="tag">${esc(p.tag)}</span>` : ''}<h3>${esc(p.title)}</h3><p>${esc(p.description)}</p>
          <ul class="specs">${(p.meta || []).map(m => `<li><span>${esc(m.label)}</span><b>${esc(m.value)}</b></li>`).join('')}</ul></div></a>`;
  const all = data.projects || [], built = all.filter(p => !p.study), studies = all.filter(p => p.study), s = data.studies || {};
  return `${headHtml(data)}
    <div class="work">${built.map(item).join('')}
    </div>${studies.length ? `
    <h3 class="sub-h">${esc(s.title)}</h3>
    <p class="sec-sub">${esc(s.subtitle)}</p>
    <div class="work">${studies.map(item).join('')}
    </div>` : ''}`;
}

// The numbers under the 3D model: the chosen board's.
export const specHtml = b => `
        <p>${esc(b.description)}</p>
        <dl><div><dt>tracks</dt><dd>${esc(b.tracks)}</dd></div><div><dt>vias</dt><dd>${esc(b.vias)}</dd></div><div><dt>layers</dt><dd>${esc(b.layers)}</dd></div></dl>
        <a href="${esc(b.link)}">Read the case study</a>`;

export function boardsHtml(data) {
  const boards = data.boards || [];
  const button = (b, i) => `
        <button data-src="${esc(b.model)}" data-role="${esc(b.description)}" data-tracks="${esc(b.tracks)}" data-vias="${esc(b.vias)}" data-layers="${esc(b.layers)}" data-case="${esc(b.link)}" aria-pressed="${i === 0}">${esc(b.title)}<small>${esc(b.tag)}</small></button>`;
  return `${headHtml(data)}
    <div class="gallery">
      <div class="picker" role="group" aria-label="Choose a board">${boards.map(button).join('')}
      </div>
      <div class="stage viewer" id="viewer" role="img" aria-label="Rotatable 3D model of the selected board">
        <span class="viewer-status" role="status" aria-live="polite"></span>
      </div>
      <div class="board-spec">${boards[0] ? specHtml(boards[0]) : ''}
      </div>
    </div>`;
}

export function processHtml(data) {
  const step = s => `
      <div class="step"><h3>${esc(s.name)}</h3><p>${esc(s.description)}</p><p class="out">${esc(s.outcome)}</p></div>`;
  return `${headHtml(data)}
    <div class="steps">${(data.items || []).map(step).join('')}
    </div>`;
}

export const navHtml = files => SECTIONS.map((s, i) => (files[i] ? `<li><a href="#${s.id}">${esc(files[i].sectionLabel)}</a></li>` : '')).join('')
  + '<li><a href="#about">About</a></li>';                // in index.html, above the contact block

/* ---------------- in the browser ---------------- */

const load = url => fetch(url).then(r => (r.ok ? r.json() : null)).catch(() => null);

// Line figures that answer the pointer: https://github.com/lucasmarkes/hairline (MIT). The page works without them.
async function setUpFigures(items) {
  let figures;
  try { figures = await import('../vendor/hairline/index.js'); } catch (e) { figures = {}; }
  for (const item of items) {
    const el = document.getElementById(figureId(item));
    const read = document.querySelector(`[data-for="${figureId(item)}"]`);
    if (!el) continue;
    try {
      figures[item.icon](el, { label: item.iconLabel, theme: 'dark', intensity: 0.6, onRead: t => { read.textContent = t === 'rest' ? '' : t; } });
    } catch (e) { el.hidden = true; if (read) read.hidden = true; }
  }
}

// "Boards in 3D": choosing a board shows its numbers under the model (the model itself is js/board.js's).
// The panel's nodes stay, as js/board.js raises the panel as one of the block's modules; only their text changes.
function setUpPicker(boards) {
  const spec = document.querySelector('.board-spec');
  if (!spec) return;
  const [role, link] = [spec.querySelector('p'), spec.querySelector('a')], dd = spec.querySelectorAll('dd');
  document.querySelectorAll('.picker button').forEach((button, i) => button.addEventListener('click', () => {
    const b = boards[i];
    if (!b || !role || !link) return;
    role.textContent = b.description;
    [b.tracks, b.vias, b.layers].forEach((v, k) => { if (dd[k]) dd[k].textContent = v; });
    link.href = b.link;
  }));
}

async function render() {
  const files = await Promise.all(SECTIONS.map(s => load(s.file)));
  SECTIONS.forEach((s, i) => {
    const el = document.getElementById(s.id);
    if (el && files[i]) el.innerHTML = s.build(files[i]);
  });
  const nav = document.querySelector('nav ul');
  if (nav) nav.innerHTML = navHtml(files);
  const [expertise, , boards] = files;
  if (boards) setUpPicker(boards.boards || []);
  if (expertise) await setUpFigures(expertise.items || []);
  return files.filter(Boolean).length;                // how many files arrived
}

export const ready = typeof document === 'undefined' ? Promise.resolve(0) : render();
