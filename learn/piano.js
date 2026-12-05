// Piano sight reading: a note is shown on a treble or bass staff (or the grand staff, both together),
// and the kid taps that key. Natural notes only. A note is a diatonic step number:
// octave * 7 + letter (C=0 ... B=6), so middle C (C4) is 28 and every white key is one step.

const LETTERS = 'CDEFGAB';
const SEMITONES = [0, 2, 4, 5, 7, 9, 11];
const n = s => 7 * Number(s.slice(1)) + LETTERS.indexOf(s[0]);
const T = (lo, hi) => ({ clef: 'treble', lo: n(lo), hi: n(hi) });
const B = (lo, hi) => ({ clef: 'bass', lo: n(lo), hi: n(hi) });
const MIDDLE_C = n('C4');
// A grand staff level shows treble and bass together, with one keyboard across every octave used.
const grand = parts => Object.assign(parts, { grand: true });

// Must match the level names in learn/index.js. Kids' levels are saved as indexes: add new ones at the end.
const LEVELS = [
  [T('C4', 'G4')],
  [B('C3', 'G3')],
  [T('C4', 'G4'), B('C3', 'G3')],
  [T('D4', 'G5')],
  [B('F2', 'B3')],
  [T('D4', 'G5'), B('F2', 'B3')],
  [T('C4', 'C6'), B('C2', 'C4')],
  grand([T('C4', 'C5'), B('C3', 'C4')]),
  grand([T('C4', 'G5'), B('F2', 'C4')]),
  grand([T('C4', 'C6'), B('C2', 'C4')]),
];

const BOTTOM_LINE = { treble: n('E4'), bass: n('G2') };
const noteName = d => LETTERS[d % 7] + Math.floor(d / 7);
const midi = d => 12 * (Math.floor(d / 7) + 1) + SEMITONES[d % 7];

// ---------- staff drawing (SVG)

const SVGNS = 'http://www.w3.org/2000/svg';
function svg(tag, attrs, text) {
  const e = document.createElementNS(SVGNS, tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  if (text) e.textContent = text;
  return e;
}

const STEP = 7;       // half the space between two staff lines
const W = 240;
const H = 170;
const BASE = 112;     // y of the bottom staff line
const NOTE_X = 150;

// Five lines and a clef with the bottom line at y = base; and the note d on them, unless d is null.
function staffOn(s, clef, base, d) {
  const lineY = k => base - k * STEP; // k = steps above the bottom line
  for (let k = 0; k <= 8; k += 2) s.append(svg('line', { x1: 6, x2: W - 6, y1: lineY(k), y2: lineY(k), class: 'staff-line' }));
  // Unicode clef symbols (𝄞 𝄢), sized and placed to sit on the staff.
  if (clef === 'treble') s.append(svg('text', { x: 10, y: lineY(-2.6), 'font-size': 92, class: 'clef' }, '\u{1D11E}'));
  else s.append(svg('text', { x: 12, y: lineY(1.2), 'font-size': 56, class: 'clef' }, '\u{1D122}'));
  if (d == null) return;

  const k = d - BOTTOM_LINE[clef];
  const y = lineY(k);
  const ledger = ky => s.append(svg('line', { x1: NOTE_X - 15, x2: NOTE_X + 15, y1: lineY(ky), y2: lineY(ky), class: 'staff-line' }));
  for (let j = -2; j >= k; j -= 2) ledger(j);
  for (let j = 10; j <= k; j += 2) ledger(j);
  s.append(svg('ellipse', { cx: NOTE_X, cy: y, rx: 8.6, ry: 6.2, transform: `rotate(-20 ${NOTE_X} ${y})`, class: 'note-head' }));
  // Notes on or above the middle line have the stem down on the left; lower notes, up on the right.
  const sx = k >= 4 ? NOTE_X - 7.9 : NOTE_X + 7.9;
  s.append(svg('line', { x1: sx, x2: sx, y1: y, y2: k >= 4 ? y + 44 : y - 44, class: 'stem' }));
}

function drawStaff(clef, d) {
  const s = svg('svg', { viewBox: `0 0 ${W} ${H}`, class: 'staff', role: 'img',
    'aria-label': `A note on the ${clef} clef` });
  staffOn(s, clef, BASE, d);
  return s;
}

// Treble above bass, joined by a line at the left, with room for two ledger lines above and below.
const G_TREBLE = 100;                // y of the treble staff's bottom line
const G_BASS = G_TREBLE + 14 * STEP; // y of the bass staff's bottom line (6 steps between the staffs)
const G_H = G_BASS + 44;

function drawGrand(clef, d) {
  const s = svg('svg', { viewBox: `0 0 ${W} ${G_H}`, class: 'staff grand', role: 'img',
    'aria-label': `A note on the grand staff, ${clef} clef` });
  staffOn(s, 'treble', G_TREBLE, clef === 'treble' ? d : null);
  staffOn(s, 'bass', G_BASS, clef === 'bass' ? d : null);
  s.append(svg('line', { x1: 6, x2: 6, y1: G_TREBLE - 8 * STEP, y2: G_BASS, class: 'staff-line' }));
  return s;
}

// ---------- keyboard

const FIT_KEYS = 15; // with more white keys than this, the keyboard scrolls sideways
const KEY_PX = 30;   // width of a white key on a scrolling keyboard

function keyboard(h, lo, hi, onKey) {
  const count = hi - lo + 1;
  const wide = count > FIT_KEYS;
  const octaves = count > 8; // label each C with its octave (C3, C4...) to help find your place
  const el = h('div', { class: 'keys' + (octaves ? ' octaves' : ''), style: wide ? `min-width:${count * KEY_PX}px` : '' });
  const whites = [];
  // On a keyboard that fits, answer on touch-down without waiting for a click. On one that scrolls,
  // wait for the click, which the browser skips when the finger was swiping the keys sideways.
  const press = wide
    ? (key, d, black) => key.addEventListener('click', () => onKey(d, black, key))
    : (key, d, black) => key.addEventListener('pointerdown', e => {
      e.preventDefault();
      onKey(d, black, key);
    });
  for (let d = lo; d <= hi; d++) {
    const key = h('button', { type: 'button', class: 'key white' + (d === MIDDLE_C ? ' middle-c' : ''),
      'aria-label': noteName(d) },
    octaves && d % 7 === 0 ? h('span', { class: 'oct' }, noteName(d)) : null,
    h('span', { class: 'key-name' }, LETTERS[d % 7]));
    press(key, d, false);
    whites.push(key);
    el.append(key);
  }
  // A black key follows C, D, F, G and A.
  for (let d = lo; d < hi; d++) {
    if (![0, 1, 3, 4, 5].includes(d % 7)) continue;
    const i = d - lo + 1;
    const key = h('button', { type: 'button', class: 'key black', 'aria-label': noteName(d) + ' sharp',
      style: `left:${(i / count) * 100}%;width:${(0.58 / count) * 100}%` });
    press(key, d, true);
    el.append(key);
  }

  const box = wide ? h('div', { class: 'keys-scroll' }, el) : el;
  const scrollTo = (key, behavior) => {
    box.scrollTo({ left: key.offsetLeft + key.offsetWidth / 2 - box.clientWidth / 2, behavior });
  };
  return {
    el: box,
    white: d => whites[d - lo],
    // Start with middle C (or the middle of the keyboard) in the centre.
    centre() {
      if (wide) scrollTo(whites[(MIDDLE_C >= lo && MIDDLE_C <= hi ? MIDDLE_C : (lo + hi) >> 1) - lo], 'auto');
    },
    // Bring a key into view if it is scrolled off, to show the right answer.
    reveal(key) {
      if (!wide) return;
      const l = key.offsetLeft;
      if (l < box.scrollLeft || l + key.offsetWidth > box.scrollLeft + box.clientWidth) scrollTo(key, 'smooth');
    },
  };
}

// ---------- the drill

export function start(el, ctx) {
  const h = ctx.h;
  const parts = LEVELS[Math.min(ctx.level, LEVELS.length - 1)];
  // One keyboard per clef, covering every note that clef uses at this level; on the grand staff,
  // one keyboard for both.
  const boardOf = clef => (parts.grand ? 'grand' : clef);
  const ranges = {};
  for (const p of parts) {
    const b = boardOf(p.clef);
    const r = ranges[b];
    ranges[b] = r ? { lo: Math.min(r.lo, p.lo), hi: Math.max(r.hi, p.hi) } : { lo: p.lo, hi: p.hi };
  }
  const clefName = h('div', { class: 'clef-name' });
  const staffBox = h('div', { class: 'staff-box' });
  const feedback = h('div', { class: 'piano-feedback', 'aria-live': 'polite' });
  const kbBox = h('div', { class: 'kb-box' + (ctx.hints ? ' names' : '') });
  el.append(clefName, staffBox, feedback, kbBox);

  const boards = {};
  let target = null;
  let shown = '';
  let locked = false;
  let timer;

  function next() {
    const p = parts[Math.floor(Math.random() * parts.length)];
    let d;
    do d = p.lo + Math.floor(Math.random() * (p.hi - p.lo + 1));
    while (target && target.clef === p.clef && d === target.d && p.hi > p.lo);
    target = { clef: p.clef, d };
    clefName.textContent = parts.grand ? 'Grand staff' : p.clef === 'treble' ? 'Treble clef' : 'Bass clef';
    staffBox.replaceChildren(parts.grand ? drawGrand(p.clef, d) : drawStaff(p.clef, d));
    const b = boardOf(p.clef);
    if (shown !== b) {
      const first = !boards[b];
      shown = b;
      boards[b] ||= keyboard(h, ranges[b].lo, ranges[b].hi, answer);
      kbBox.replaceChildren(boards[b].el);
      if (first) requestAnimationFrame(boards[b].centre);
    }
    feedback.textContent = '';
    locked = false;
  }

  function flash(key, cls, ms) {
    key.classList.add(cls);
    setTimeout(() => key.classList.remove(cls), ms);
  }

  function answer(d, black, key) {
    if (locked) return;
    locked = true;
    ctx.play(midi(d) + (black ? 1 : 0));
    if (!black && d === target.d) {
      flash(key, 'right', 250);
      ctx.right();
      timer = setTimeout(next, 150);
    } else {
      // Show the right key, and pause a moment so random tapping doesn't pay.
      const show = boards[shown].white(target.d);
      flash(key, 'wrong', 900);
      flash(show, 'show', 900);
      boards[shown].reveal(show);
      feedback.textContent = `That was ${noteName(target.d)}`;
      ctx.wrong();
      timer = setTimeout(next, 900);
    }
  }

  next();
  return () => clearTimeout(timer);
}
