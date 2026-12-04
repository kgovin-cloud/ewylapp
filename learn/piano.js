// Piano sight reading: a note is shown on a treble or bass staff, and the kid taps that key.
// Natural notes only. A note is a diatonic step number: octave * 7 + letter (C=0 ... B=6),
// so middle C (C4) is 28 and every white key is one step.

const LETTERS = 'CDEFGAB';
const SEMITONES = [0, 2, 4, 5, 7, 9, 11];
const n = s => 7 * Number(s.slice(1)) + LETTERS.indexOf(s[0]);
const T = (lo, hi) => ({ clef: 'treble', lo: n(lo), hi: n(hi) });
const B = (lo, hi) => ({ clef: 'bass', lo: n(lo), hi: n(hi) });
const MIDDLE_C = n('C4');

// Must match the level names in learn/index.js.
const LEVELS = [
  [T('C4', 'G4')],
  [B('C3', 'G3')],
  [T('C4', 'G4'), B('C3', 'G3')],
  [T('D4', 'G5')],
  [B('F2', 'B3')],
  [T('D4', 'G5'), B('F2', 'B3')],
  [T('C4', 'C6'), B('C2', 'C4')],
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

function drawStaff(clef, d) {
  const s = svg('svg', { viewBox: `0 0 ${W} ${H}`, class: 'staff', role: 'img',
    'aria-label': `A note on the ${clef} clef` });
  const lineY = k => BASE - k * STEP; // k = steps above the bottom line
  for (let k = 0; k <= 8; k += 2) s.append(svg('line', { x1: 6, x2: W - 6, y1: lineY(k), y2: lineY(k), class: 'staff-line' }));
  // Unicode clef symbols (𝄞 𝄢), sized and placed to sit on the staff.
  if (clef === 'treble') s.append(svg('text', { x: 10, y: lineY(-2.6), 'font-size': 92, class: 'clef' }, '\u{1D11E}'));
  else s.append(svg('text', { x: 12, y: lineY(1.2), 'font-size': 56, class: 'clef' }, '\u{1D122}'));

  const k = d - BOTTOM_LINE[clef];
  const y = lineY(k);
  const ledger = ky => s.append(svg('line', { x1: NOTE_X - 15, x2: NOTE_X + 15, y1: lineY(ky), y2: lineY(ky), class: 'staff-line' }));
  for (let j = -2; j >= k; j -= 2) ledger(j);
  for (let j = 10; j <= k; j += 2) ledger(j);
  s.append(svg('ellipse', { cx: NOTE_X, cy: y, rx: 8.6, ry: 6.2, transform: `rotate(-20 ${NOTE_X} ${y})`, class: 'note-head' }));
  // Notes on or above the middle line have the stem down on the left; lower notes, up on the right.
  const sx = k >= 4 ? NOTE_X - 7.9 : NOTE_X + 7.9;
  s.append(svg('line', { x1: sx, x2: sx, y1: y, y2: k >= 4 ? y + 44 : y - 44, class: 'stem' }));
  return s;
}

// ---------- keyboard

function keyboard(h, lo, hi, onKey) {
  const el = h('div', { class: 'keys' });
  const whites = [];
  const count = hi - lo + 1;
  const press = (key, d, black) => key.addEventListener('pointerdown', e => {
    e.preventDefault(); // answer on touch-down, without waiting for a click
    onKey(d, black, key);
  });
  for (let d = lo; d <= hi; d++) {
    const key = h('button', { type: 'button', class: 'key white' + (d === MIDDLE_C ? ' middle-c' : ''),
      'aria-label': noteName(d) }, h('span', { class: 'key-name' }, LETTERS[d % 7]));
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
  return { el, white: d => whites[d - lo] };
}

// ---------- the drill

export function start(el, ctx) {
  const h = ctx.h;
  const parts = LEVELS[Math.min(ctx.level, LEVELS.length - 1)];
  // One keyboard per clef, covering every note that clef uses at this level.
  const ranges = {};
  for (const p of parts) {
    const r = ranges[p.clef];
    ranges[p.clef] = r ? { lo: Math.min(r.lo, p.lo), hi: Math.max(r.hi, p.hi) } : { lo: p.lo, hi: p.hi };
  }
  const clefName = h('div', { class: 'clef-name' });
  const staffBox = h('div', { class: 'staff-box' });
  const feedback = h('div', { class: 'piano-feedback', 'aria-live': 'polite' });
  const kbBox = h('div', { class: 'kb-box' + (ctx.hints ? ' names' : '') });
  el.append(clefName, staffBox, feedback, kbBox);

  const boards = {};
  let target = null;
  let shownClef = '';
  let locked = false;
  let timer;

  function next() {
    const p = parts[Math.floor(Math.random() * parts.length)];
    let d;
    do d = p.lo + Math.floor(Math.random() * (p.hi - p.lo + 1));
    while (target && target.clef === p.clef && d === target.d && p.hi > p.lo);
    target = { clef: p.clef, d };
    clefName.textContent = p.clef === 'treble' ? 'Treble clef' : 'Bass clef';
    staffBox.replaceChildren(drawStaff(p.clef, d));
    if (shownClef !== p.clef) {
      shownClef = p.clef;
      boards[p.clef] ||= keyboard(h, ranges[p.clef].lo, ranges[p.clef].hi, answer);
      kbBox.replaceChildren(boards[p.clef].el);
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
      flash(key, 'wrong', 900);
      flash(boards[shownClef].white(target.d), 'show', 900);
      feedback.textContent = `That was ${noteName(target.d)}`;
      ctx.wrong();
      timer = setTimeout(next, 900);
    }
  }

  next();
  return () => clearTimeout(timer);
}
