// Learning activities built into the app.
//
// Two kinds, both run by app.js, which does everything shared: the Learn tab, saving to `sessions`,
// streaks, each kid's level, and sending points for a parent to approve. Every new module goes in this
// folder and in the SHELL list in sw.js.
//
// kind 'daily': a "daily nugget" in the Today's nuggets card. One item a day per kid, from a module
//   exporting ITEMS. Quiz items: { id, emoji, topic, title?, text, q, choices, answer } (answer = index
//   of the right choice); answering earns points({ correct: 0 or 1 }). askFirst: show `text` only after
//   answering. With joke: true, items are
//   { id, setup, punch }, shown for fun with no points.
//
// kind 'drill' (default): a timed round. The app runs the clock and score; the module only shows
// questions. It exports start(el, ctx) and returns a function that stops it. ctx has:
//   level    0-based index into `levels`
//   right()  call for a right answer        wrong()  call for a wrong answer
//   play(m)  play MIDI note m (respects the sound setting)
//   hints    true if the kid wants beginner hints (e.g. letter names on keys)
//   h        the app's element helper: h(tag, attrs, ...children)

const nugget = (id, name, icon, collection, load) => ({
  id, kind: 'daily', name, icon, collection, load,
  askFirst: true, // the kid finds the answer themselves; `text` is shown only after they answer
  points: ({ correct }) => (correct ? 1 : 0),
});

export const LEARN = [
  nugget('facts', 'Science fact', '🔬', 'My science facts', () => import('./facts.js')),
  nugget('words', 'Word of the day', '📖', 'My words', () => import('./words.js')),
  nugget('history', 'From history', '🏛️', 'My history stories', () => import('./history.js')),
  nugget('trivia', 'Trivia', '❓', 'My trivia', () => import('./trivia.js')),
  { id: 'jokes', kind: 'daily', joke: true, name: 'Joke of the day', icon: '😂', load: () => import('./jokes.js') },
  {
    id: 'piano',
    kind: 'drill',
    name: 'Piano sight reading',
    icon: '🎹',
    blurb: 'Read the note on the staff, then tap that key on the piano.',
    seconds: 60,
    // Must match LEVELS in piano.js.
    levels: [
      'Treble clef: middle C to G',
      'Bass clef: C to G below middle C',
      'Both clefs: C positions',
      'Treble clef: whole staff',
      'Bass clef: whole staff',
      'Both clefs: whole staff',
      'Both clefs: with ledger lines',
      'Grand staff: C3 to C5, two octaves round middle C',
      'Grand staff: both whole staffs (F2 to G5)',
      'Grand staff: four octaves with ledger lines (C2 to C6)',
    ],
    hintLabel: 'Show letter names on the keys',
    hintsUpTo: 2, // hints start on for levels 0-2
    // 1 point per round; 21-30 right = 2, 31-40 = 3, and so on.
    points: ({ correct }) => (correct < 1 ? 0 : 1 + Math.max(0, Math.ceil((correct - 20) / 10))),
    pointsText: '1 point a round, 2 for more than 20 right, 3 for more than 30, and so on.',
    load: () => import('./piano.js'),
  },
];

export const learnById = id => LEARN.find(a => a.id === id);
