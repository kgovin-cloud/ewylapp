import { initializeApp, deleteApp } from 'https://www.gstatic.com/firebasejs/12.6.0/firebase-app.js';
import {
  getAuth, initializeAuth, inMemoryPersistence, onAuthStateChanged, GoogleAuthProvider,
  signInWithPopup, signInWithRedirect, signInWithEmailAndPassword, createUserWithEmailAndPassword,
  updatePassword, signOut,
} from 'https://www.gstatic.com/firebasejs/12.6.0/firebase-auth.js';
import {
  initializeFirestore, persistentLocalCache, persistentMultipleTabManager,
  doc, collection, onSnapshot, setDoc, deleteDoc, writeBatch, getDoc,
  query, where, getDocs, arrayUnion, arrayRemove,
} from 'https://www.gstatic.com/firebasejs/12.6.0/firebase-firestore.js';
import * as config from './firebase-config.js';
import { LEARN, learnById } from './learn/index.js';

const { firebaseConfig } = config;
// Optional reCAPTCHA Enterprise site key for Firebase App Check, which protects the AI calls.
const appCheckSiteKey = config.appCheckSiteKey || '';
const SDK = 'https://www.gstatic.com/firebasejs/12.6.0/';
const AI_MODEL = 'gemini-4-hydrogen';

// Data layout in Firestore, one tree per family, stored under the uid of the parent who created it:
//   users/{uid}                       { rate, members: [parent emails], ownerEmail }
//   users/{uid}/kids/{id}             { name, emoji, birthYear, interests, goalId, username, loginUid, created }
//   users/{uid}/activities/{id}       { name, points, created }
//   users/{uid}/rewards/{id}          { name, points, icon, created }
//   users/{uid}/tx/{id}               { kidId, kind: 'earn'|'spend', points, label, note, date, created }
//   users/{uid}/themes/{id}           { text, created }   themes for AI reward ideas (parents only)
//   users/{uid}/requests/{id}         { kidId, label, points, note, date, status: 'pending'|'approved'|'declined',
//                                       created, decidedAt, txId }   tasks a kid logged, waiting for a parent
//   kidLogins/{kid's auth uid}        { ownerUid, kidId, username }   links a kid's login to their data
// Parents sign in with Google. Kids sign in with a username and password that a parent creates;
// Firebase needs an email, so the username becomes username@KID_DOMAIN behind the scenes.
const COLLS = ['kids', 'activities', 'rewards', 'tx', 'themes', 'tasks', 'sessions'];
const KID_DOMAIN = '@kids.ewylapp.web.app';
const DAY = 24 * 60 * 60 * 1000;
const PRESETS = [1, 2, 5, 10, 20, 50];

const app = document.getElementById('app');
const kidTabsEl = document.getElementById('kid-tabs');
const navEl = document.getElementById('nav');
const rateBadge = document.getElementById('rate-badge');
const syncPill = document.getElementById('sync-pill');
const toastEl = document.getElementById('toast');

// ---------- helpers

const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
const localIso = d => new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
const today = () => localIso(new Date());
const pts = n => `${n} pt${Math.abs(n) === 1 ? '' : 's'}`;
const rupees = n => '₹' + (n * db.rate).toLocaleString('en-IN');

function fmtDate(iso) {
  const now = new Date();
  if (iso === localIso(now)) return 'Today';
  if (iso === localIso(new Date(now.getTime() - DAY))) return 'Yesterday';
  const d = new Date(iso + 'T00:00');
  const opts = { weekday: 'short', day: 'numeric', month: 'short' };
  if (d.getFullYear() !== now.getFullYear()) opts.year = 'numeric';
  return d.toLocaleDateString(undefined, opts);
}

// Builds DOM nodes. Text children are always inserted as text, never as HTML.
function h(tag, attrs, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className = v;
    else if (k === 'value') el.value = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) {
    if (c == null || c === false || c === '') continue;
    el.append(c instanceof Node ? c : String(c));
  }
  return el;
}

let toastTimer;
function toast(msg, icon = '✨') {
  toastEl.textContent = `${icon} ${msg}`;
  toastEl.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toastEl.hidden = true; }, 2600);
}

// ---------- data cleaning (used for Firestore documents and backup files)

const str = v => (typeof v === 'string' ? v : v == null ? '' : String(v)).trim();
const whole = v => Math.max(1, Math.round(Math.abs(Number(v)) || 1));

// Per-kid settings for learning activities: { [activity id]: { level } }, set by a parent.
function cleanLearn(v) {
  const out = {};
  if (v && typeof v === 'object') {
    for (const [id, set] of Object.entries(v)) {
      if (set && typeof set === 'object') out[id] = { level: Math.max(0, Math.round(Number(set.level)) || 0) };
    }
  }
  return out;
}
const count = v => Math.max(0, Math.round(Number(v)) || 0);

const clean = {
  // One finished round of a learning activity (learn/), saved by the kid's device.
  sessions: x => ({
    id: str(x.id) || uid(), kidId: str(x.kidId), activity: str(x.activity), level: count(x.level),
    correct: count(x.correct), wrong: count(x.wrong), points: count(x.points), seconds: count(x.seconds),
    item: str(x.item), // daily nuggets: which item; `level` then holds the chosen answer
    date: /^\d{4}-\d{2}-\d{2}$/.test(x.date) ? x.date : today(), created: Number(x.created) || 0,
  }),
  kids: k => ({ id: str(k.id) || uid(), name: str(k.name) || '(no name)', emoji: str(k.emoji) || '🙂',
    birthYear: Number(k.birthYear) > 1900 ? Math.round(Number(k.birthYear)) : 0, interests: str(k.interests),
    goalId: str(k.goalId), username: str(k.username), loginUid: str(k.loginUid), created: Number(k.created) || 0,
    learn: cleanLearn(k.learn) }),
  themes: t => ({ id: str(t.id) || uid(), text: str(t.text) || '(empty)', created: Number(t.created) || 0 }),
  requests: r => ({
    id: str(r.id) || uid(),
    kidId: str(r.kidId),
    label: str(r.label) || '(no description)',
    points: Math.max(0, Math.round(Number(r.points)) || 0), // 0 = the kid left it for a parent to decide
    note: str(r.note),
    date: /^\d{4}-\d{2}-\d{2}$/.test(r.date) ? r.date : today(),
    status: ['approved', 'declined'].includes(r.status) ? r.status : 'pending',
    taskId: str(r.taskId),
    recordingId: str(r.recordingId),
    created: Number(r.created) || 0,
    decidedAt: Number(r.decidedAt) || 0,
  }),
  // A task a parent gives one kid. Repeating tasks stay open after each approval; others are then done.
  tasks: t => ({
    id: str(t.id) || uid(),
    kidId: str(t.kidId),
    title: str(t.title) || '(no title)',
    points: whole(t.points),
    note: str(t.note),
    due: /^\d{4}-\d{2}-\d{2}$/.test(t.due) ? t.due : '',
    repeat: t.repeat === true,
    record: t.record === true, // the kid must send a voice recording
    done: t.done === true,
    created: Number(t.created) || 0,
    doneAt: Number(t.doneAt) || 0,
  }),
  activities: a => ({ id: str(a.id) || uid(), name: str(a.name) || '(no name)', points: whole(a.points),
    created: Number(a.created) || 0 }),
  // notFor: ids of kids this reward is not suggested to. Empty means every kid, including kids added later.
  rewards: a => ({ ...clean.activities(a), icon: str(a.icon) || '🎁',
    notFor: Array.isArray(a.notFor) ? a.notFor.map(str).filter(Boolean) : [] }),
  tx: t => ({
    id: str(t.id) || uid(),
    kidId: str(t.kidId),
    kind: t.kind === 'spend' ? 'spend' : 'earn',
    points: whole(t.points),
    label: str(t.label) || '(no description)',
    note: str(t.note),
    date: /^\d{4}-\d{2}-\d{2}$/.test(t.date) ? t.date : today(),
    recordingId: str(t.recordingId),
    created: Number(t.created) || Date.now(),
  }),
};

function parseBackup(d) {
  if (!d || typeof d !== 'object' || !Array.isArray(d.kids) || !Array.isArray(d.tx)) {
    throw new Error('This is not an EWYL backup file.');
  }
  const out = { rate: Number(d.rate) > 0 ? Number(d.rate) : 10 };
  for (const c of COLLS) out[c] = (Array.isArray(d[c]) ? d[c] : []).map(clean[c]);
  return out;
}

function defaultItems() {
  const now = Date.now();
  const mk = (name, points, i, icon) => ({ id: uid(), name, points, created: now + i, ...(icon && { icon }) });
  return {
    activities: [
      mk('Homework done', 2, 0), mk('Read for 30 minutes', 2, 1), mk('Helped with chores', 1, 2),
      mk('Tidied room', 1, 3), mk('Good test result', 5, 4),
    ],
    rewards: [mk('Ice cream', 3, 0, '🍨'), mk('30 min extra screen time', 2, 1, '🎮')],
  };
}

const emptyDb = () => ({
  rate: 10, members: [], ownerEmail: '', kids: [], activities: [], rewards: [], tx: [], themes: [], tasks: [], sessions: [], requests: [],
});

// ---------- Firebase

const configured = firebaseConfig && firebaseConfig.apiKey && !firebaseConfig.apiKey.startsWith('PASTE');
let auth;
let fs;
let fbApp;
if (configured) {
  fbApp = initializeApp(firebaseConfig);
  if (appCheckSiteKey) {
    import(SDK + 'firebase-app-check.js').then(({ initializeAppCheck, ReCaptchaEnterpriseProvider }) => {
      initializeAppCheck(fbApp, { provider: new ReCaptchaEnterpriseProvider(appCheckSiteKey), isTokenAutoRefreshEnabled: true });
    }).catch(e => console.warn('App Check not started', e));
  }
  auth = getAuth(fbApp);
  // Keeps a copy on the phone: the app opens and works offline, and syncs changes later.
  fs = initializeFirestore(fbApp, {
    localCache: persistentLocalCache({ tabManager: persistentMultipleTabManager() }),
  });
}

let db = emptyDb();
let user;             // undefined = still checking, null = signed out
let role;             // 'parent' or 'kid'
let kidLink;          // for a kid: { ownerUid, kidId, username }
let ready = false;    // first snapshot of everything has arrived
let unsubs = [];
let seeded = false;
let ownerUid;         // whose data tree is shown
const pending = new Map(); // listener -> has local writes not yet on the server

const userDoc = () => doc(fs, 'users', ownerUid);
const isOwner = () => role === 'parent' && user && ownerUid === user.uid;
const isParent = () => role === 'parent';
const ownerKey = u => 'ewyl-owner-' + u.uid;
const linkKey = u => 'ewyl-kidlink-' + u.uid;
const itemRef = (c, id) => doc(collection(userDoc(), c), id);
const loginRef = loginUid => doc(fs, 'kidLogins', loginUid);
const withoutId = ({ id, ...rest }) => rest;
const isKidEmail = email => (email || '').toLowerCase().endsWith(KID_DOMAIN);

let errorShown = false;
function onSyncError(e) {
  console.error(e);
  if (e.code === 'permission-denied' && user && role === 'kid') {
    localStorage.removeItem(linkKey(user));
    alert('This login is no longer active. Ask a parent for a new one.');
    signOut(auth);
    return;
  }
  if (e.code === 'permission-denied' && user && ownerUid && role === 'parent' && !isOwner()) {
    // The family owner removed this account. Go back to this account's own data.
    localStorage.removeItem(ownerKey(user));
    alert('You no longer have access to the shared family data.');
    location.reload();
    return;
  }
  if (errorShown) return;
  errorShown = true;
  alert('Could not sync with the cloud: ' + e.message);
}

// Writes go to the local cache instantly and to the server when online,
// so these are deliberately not awaited.
const put = (c, obj) => setDoc(itemRef(c, obj.id), withoutId(obj)).catch(onSyncError);
const patch = (c, id, fields) => setDoc(itemRef(c, id), fields, { merge: true }).catch(onSyncError);
const del = (c, id) => deleteDoc(itemRef(c, id)).catch(onSyncError);
const setSettings = fields => setDoc(userDoc(), fields, { merge: true }).catch(onSyncError);

// Firestore allows up to 500 writes per batch.
function runBatch(ops) {
  const jobs = [];
  for (let i = 0; i < ops.length; i += 400) {
    const b = writeBatch(fs);
    for (const op of ops.slice(i, i + 400)) op(b);
    jobs.push(b.commit());
  }
  return Promise.all(jobs).catch(onSyncError);
}

function seedDefaults() {
  if (seeded) return;
  seeded = true;
  const items = defaultItems();
  runBatch([
    b => b.set(userDoc(), { rate: 10 }, { merge: true }),
    ...['activities', 'rewards'].flatMap(c => items[c].map(it => b => b.set(itemRef(c, it.id), withoutId(it)))),
  ]);
}

function stopSync() {
  unsubs.forEach(u => u());
  unsubs = [];
  pending.clear();
  db = emptyDb();
  ready = false;
  seeded = false;
}

// Parents get the whole family tree. A kid gets the settings, their own kid record, their own
// entries and the reward store, which is all the security rules let them read.
function startSync(owner, kidId) {
  stopSync();
  ownerUid = owner;
  const colls = kidId ? ['kids', 'rewards', 'tx', 'activities', 'tasks', 'sessions', 'requests'] : [...COLLS, 'requests'];
  const waiting = new Set(['settings', ...colls]);
  const arrived = key => {
    waiting.delete(key);
    if (!waiting.size) ready = true;
    if (ready) render();
  };
  const opts = { includeMetadataChanges: true };
  unsubs.push(onSnapshot(userDoc(), opts, snap => {
    pending.set('settings', snap.metadata.hasPendingWrites);
    if (snap.exists()) {
      const data = snap.data();
      const r = Number(data.rate);
      db.rate = r > 0 ? r : 10;
      db.members = Array.isArray(data.members) ? data.members.filter(m => typeof m === 'string') : [];
      db.ownerEmail = str(data.ownerEmail);
    } else if (!snap.metadata.fromCache && isOwner()) {
      seedDefaults(); // first sign-in ever for this account
    }
    arrived('settings');
  }, onSyncError));

  const listen = (c, ref) => unsubs.push(onSnapshot(ref, opts, snap => {
    pending.set(c, snap.metadata.hasPendingWrites);
    // Only the sync status changed: update the pill without redrawing the page.
    if (!waiting.has(c) && !snap.docChanges().length) return updateChrome();
    db[c] = snap.docs.map(d => clean[c]({ ...d.data(), id: d.id }));
    if (c === 'requests') db[c].sort((a, b) => b.created - a.created);
    else if (c === 'sessions') db[c].sort((a, b) => b.created - a.created);
    else if (c !== 'tx') db[c].sort((a, b) => a.created - b.created);
    arrived(c);
  }, onSyncError));

  if (kidId) {
    unsubs.push(onSnapshot(itemRef('kids', kidId), opts, snap => {
      pending.set('kids', snap.metadata.hasPendingWrites);
      db.kids = snap.exists() ? [clean.kids({ ...snap.data(), id: snap.id })] : [];
      arrived('kids');
    }, onSyncError));
    listen('rewards', collection(userDoc(), 'rewards'));
    listen('tx', query(collection(userDoc(), 'tx'), where('kidId', '==', kidId)));
    listen('activities', collection(userDoc(), 'activities'));
    listen('requests', query(collection(userDoc(), 'requests'), where('kidId', '==', kidId)));
    listen('tasks', query(collection(userDoc(), 'tasks'), where('kidId', '==', kidId)));
    listen('sessions', query(collection(userDoc(), 'sessions'), where('kidId', '==', kidId)));
  } else {
    for (const c of COLLS) listen(c, collection(userDoc(), c));
    // Parents only need the requests still waiting for a decision.
    listen('requests', query(collection(userDoc(), 'requests'), where('status', '==', 'pending')));
  }
}

// Finds the family this parent was added to, if any. Returns the owner's uid, or the user's own uid.
async function findFamily(u) {
  if (!u.email) return u.uid;
  const snap = await getDocs(query(collection(fs, 'users'), where('members', 'array-contains', u.email)));
  const fam = snap.docs.find(d => d.id !== u.uid);
  if (fam) return fam.id;
  // Offline with nothing cached: keep whatever was used last time on this device.
  if (snap.metadata.fromCache) return localStorage.getItem(ownerKey(u)) || u.uid;
  return u.uid;
}

async function startKid(u, seq) {
  role = 'kid';
  const cached = localStorage.getItem(linkKey(u));
  if (cached) {
    try {
      kidLink = JSON.parse(cached);
      startSync(kidLink.ownerUid, kidLink.kidId);
    } catch { kidLink = null; }
  }
  if (!kidLink) render();
  let snap;
  try {
    snap = await getDoc(loginRef(u.uid));
  } catch (e) {
    console.warn('Could not look up kid login', e);
    if (!kidLink) { alert('Could not connect. Check the internet connection and try again.'); signOut(auth); }
    return;
  }
  if (seq !== authSeq) return;
  if (!snap.exists()) {
    localStorage.removeItem(linkKey(u));
    alert('This login is no longer active. Ask a parent for a new one.');
    signOut(auth);
    return;
  }
  const link = { ownerUid: str(snap.data().ownerUid), kidId: str(snap.data().kidId), username: str(snap.data().username) };
  localStorage.setItem(linkKey(u), JSON.stringify(link));
  if (!kidLink || link.ownerUid !== kidLink.ownerUid || link.kidId !== kidLink.kidId) {
    kidLink = link;
    startSync(link.ownerUid, link.kidId);
  }
  kidLink = link;
}

async function startParent(u, seq) {
  role = 'parent';
  // Start right away with the family used last time on this device, so the app opens fast and offline.
  const cached = localStorage.getItem(ownerKey(u));
  if (cached) startSync(cached);
  else render();
  let owner;
  try {
    owner = await findFamily(u);
  } catch (e) {
    console.warn('Could not look up family', e);
    owner = cached || u.uid;
  }
  if (seq !== authSeq) return;
  localStorage.setItem(ownerKey(u), owner);
  if (owner !== cached) startSync(owner);
}

let authSeq = 0;
function onUser(u) {
  const seq = ++authSeq;
  user = u;
  role = undefined;
  kidLink = null;
  if (!u) {
    stopSync();
    ownerUid = undefined;
    render();
    return;
  }
  if (isKidEmail(u.email)) startKid(u, seq);
  else startParent(u, seq);
}

async function signInParent() {
  const provider = new GoogleAuthProvider();
  try {
    await signInWithPopup(auth, provider);
  } catch (e) {
    if (e.code === 'auth/popup-blocked' || e.code === 'auth/operation-not-supported-in-this-environment') {
      await signInWithRedirect(auth, provider);
    } else if (e.code !== 'auth/popup-closed-by-user' && e.code !== 'auth/cancelled-popup-request') {
      alert('Sign-in failed: ' + e.message);
    }
  }
}

const cleanUsername = s => str(s).toLowerCase();
const validUsername = s => /^[a-z0-9][a-z0-9._-]{2,19}$/.test(s);

function authMessage(e) {
  switch (e.code) {
    case 'auth/invalid-credential':
    case 'auth/invalid-login-credentials':
    case 'auth/wrong-password':
    case 'auth/user-not-found':
    case 'auth/invalid-email':
      return 'Wrong username or password.';
    case 'auth/too-many-requests': return 'Too many tries. Wait a few minutes and try again.';
    case 'auth/network-request-failed': return 'No internet connection.';
    case 'auth/email-already-in-use': return 'That username is taken. Pick another one.';
    case 'auth/weak-password': return 'The password must be at least 6 characters.';
    case 'auth/operation-not-allowed':
      return 'Kid logins are not turned on yet. A parent needs to enable Email/Password sign-in in the Firebase console.';
    default: return e.message;
  }
}

async function signInKid(username, password) {
  await signInWithEmailAndPassword(auth, cleanUsername(username) + KID_DOMAIN, password);
}

// Runs `fn` with a separate, throwaway Firebase Auth instance, so a parent can create or change a
// kid's login without being signed out of their own account.
async function withSideAuth(fn) {
  const side = initializeApp(firebaseConfig, 'side-' + uid());
  const sideAuth = initializeAuth(side, { persistence: inMemoryPersistence });
  try {
    return await fn(sideAuth);
  } finally {
    await signOut(sideAuth).catch(() => {});
    await deleteApp(side).catch(() => {});
  }
}

async function createKidLogin(kid, username, password) {
  const loginUid = await withSideAuth(async sideAuth => {
    const cred = await createUserWithEmailAndPassword(sideAuth, username + KID_DOMAIN, password);
    return cred.user.uid;
  });
  await setDoc(loginRef(loginUid), { ownerUid, kidId: kid.id, username });
  await setDoc(itemRef('kids', kid.id), { username, loginUid }, { merge: true });
}

async function changeKidPassword(kid, oldPassword, newPassword) {
  await withSideAuth(async sideAuth => {
    const cred = await signInWithEmailAndPassword(sideAuth, kid.username + KID_DOMAIN, oldPassword);
    await updatePassword(cred.user, newPassword);
  });
}

function removeKidLogin(kid) {
  runBatch([
    b => b.delete(loginRef(kid.loginUid)),
    b => b.set(itemRef('kids', kid.id), { username: '', loginUid: '' }, { merge: true }),
  ]);
}

// ---------- derived data

const balance = kidId => db.tx.reduce(
  (sum, t) => (t.kidId === kidId ? sum + (t.kind === 'earn' ? t.points : -t.points) : sum), 0);
const byNewest = (a, b) => b.date.localeCompare(a.date) || b.created - a.created;
const kidTx = kidId => db.tx.filter(t => t.kidId === kidId).sort(byNewest);

function totals(kidId, monthOnly) {
  const month = today().slice(0, 7);
  let earned = 0;
  let spent = 0;
  for (const t of db.tx) {
    if (t.kidId !== kidId || (monthOnly && !t.date.startsWith(month))) continue;
    if (t.kind === 'earn') earned += t.points;
    else spent += t.points;
  }
  return { earned, spent };
}

// Quick activities first, then other activities used before, newest first.
function knownActivities() {
  const seen = new Map();
  for (const a of db.activities) seen.set(a.name.toLowerCase(), { name: a.name, points: a.points });
  for (const t of db.tx.slice().sort(byNewest)) {
    if (t.kind === 'earn' && !seen.has(t.label.toLowerCase())) {
      seen.set(t.label.toLowerCase(), { name: t.label, points: t.points });
    }
  }
  return [...seen.values()];
}

let selectedKidId = localStorage.getItem('ewyl-kid') || '';
function currentKid() {
  if (role === 'kid') return db.kids[0];
  return db.kids.find(k => k.id === selectedKidId) || db.kids[0];
}
function selectKid(id) {
  selectedKidId = id;
  localStorage.setItem('ewyl-kid', id);
  render();
}

// ---------- dialogs

function field(label, input) {
  return h('label', { class: 'field' }, h('span', null, label), input);
}

// onSubmit returns (or resolves to) an error message to keep the dialog open, or nothing to close it.
function openDialog({ title, body, submit = 'Save', onSubmit, extraButtons = [] }) {
  const err = h('p', { class: 'error', hidden: true });
  const dlg = h('dialog');
  const submitBtn = h('button', { type: 'submit', class: 'btn primary' }, submit);
  const form = h('form', { method: 'dialog' },
    h('h2', null, title),
    body,
    err,
    h('div', { class: 'dlg-actions' },
      extraButtons,
      h('span', { class: 'spacer' }),
      h('button', { type: 'button', class: 'btn', onclick: () => dlg.close() }, 'Cancel'),
      submitBtn));
  form.addEventListener('submit', async e => {
    e.preventDefault();
    if (submitBtn.disabled) return;
    submitBtn.disabled = true;
    let msg;
    try {
      msg = await onSubmit();
    } catch (ex) {
      msg = authMessage(ex);
    }
    submitBtn.disabled = false;
    if (msg) {
      err.textContent = msg;
      err.hidden = false;
      return;
    }
    dlg.close();
  });
  dlg.addEventListener('close', () => dlg.remove());
  dlg.append(form);
  document.body.append(dlg);
  dlg.showModal();
  return dlg;
}

function deleteButton(question, onDelete, getDlg) {
  return h('button', {
    type: 'button',
    class: 'btn danger',
    onclick: () => {
      if (!confirm(question)) return;
      onDelete();
      getDlg().close();
    },
  }, 'Delete');
}

const passwordInput = (placeholder = 'At least 6 characters') => h('input', {
  type: 'password', minlength: 6, required: true, autocomplete: 'new-password', placeholder });

// Use (spend) points on something not in the reward list, or edit any existing entry.
function txDialog(kid, kind, existing) {
  const earn = kind === 'earn';
  const name = h('input', { required: true, maxlength: 80, autocomplete: 'off',
    placeholder: earn ? 'e.g. Finished homework' : 'e.g. Ice cream' });
  const points = h('input', { type: 'number', inputmode: 'numeric', min: 1, step: 1, required: true });
  const rs = h('span', { class: 'muted' });
  const note = h('input', { maxlength: 200, placeholder: 'Optional' });
  const date = h('input', { type: 'date', required: true, max: today() });

  name.value = existing ? existing.label : '';
  points.value = existing ? existing.points : '';
  note.value = existing ? existing.note : '';
  date.value = existing ? existing.date : today();

  const updateRs = () => {
    const p = parseInt(points.value, 10);
    rs.textContent = p > 0 ? `= ${rupees(p)}` : '';
  };
  points.addEventListener('input', updateRs);
  updateRs();

  // Points available to spend; when editing a spend, its own points are given back first.
  const available = balance(kid.id) + (existing && !earn ? existing.points : 0);

  let dlg;
  dlg = openDialog({
    title: existing ? 'Edit entry' : `${kid.name} uses points`,
    body: [
      !earn && h('p', { class: 'muted' }, `Available: ${pts(available)} (${rupees(available)})`),
      field(earn ? 'Activity' : 'Spent on', name),
      field('Points', h('div', { class: 'row' }, points, rs)),
      field('Note', note),
      field('Date', date),
    ],
    submit: existing ? 'Save' : 'Deduct',
    extraButtons: existing ? [deleteButton('Delete this entry?', () => {
      del('tx', existing.id);
      toast('Entry deleted', '🗑️');
    }, () => dlg)] : [],
    onSubmit: () => {
      const label = name.value.trim();
      const p = parseInt(points.value, 10);
      if (!label) return 'Enter a description.';
      if (!(p > 0)) return 'Points must be a whole number above 0.';
      if (!earn && p > available) return `Not enough points: ${kid.name} has ${pts(available)}.`;
      const fields = { label, points: p, note: note.value.trim(), date: date.value || today() };
      if (existing) put('tx', { ...existing, ...fields });
      else put('tx', { id: uid(), kidId: kid.id, kind, ...fields, created: Date.now() });
      toast(existing ? 'Entry saved' : `${pts(p)} used`, existing ? '✅' : '🎁');
    },
  });
}

function deleteKid(kid) {
  deleteRecordings(kid.id);
  runBatch([
    b => b.delete(itemRef('kids', kid.id)),
    ...(kid.loginUid ? [b => b.delete(loginRef(kid.loginUid))] : []),
    ...kidTx(kid.id).map(t => b => b.delete(itemRef('tx', t.id))),
    ...db.tasks.filter(t => t.kidId === kid.id).map(t => b => b.delete(itemRef('tasks', t.id))),
    ...db.sessions.filter(x => x.kidId === kid.id).map(x => b => b.delete(itemRef('sessions', x.id))),
    ...waitingFor(kid.id).map(r => b => b.delete(itemRef('requests', r.id))),
  ]);
}

function editKid(kid) {
  const name = h('input', { required: true, maxlength: 40, autocomplete: 'off' });
  const emoji = h('input', { maxlength: 8, class: 'emoji-input' });
  const thisYear = new Date().getFullYear();
  const born = h('input', { type: 'number', inputmode: 'numeric', min: thisYear - 25, max: thisYear, placeholder: 'e.g. 2016' });
  const interests = h('input', { maxlength: 200, autocomplete: 'off', placeholder: 'e.g. space, cricket, drawing, Lego' });
  name.value = kid ? kid.name : '';
  emoji.value = kid ? kid.emoji : '🙂';
  born.value = kid && kid.birthYear ? kid.birthYear : '';
  interests.value = kid ? kid.interests : '';
  let dlg;
  dlg = openDialog({
    title: kid ? 'Edit kid' : 'Add a kid',
    body: [
      field('Name', name),
      field('Emoji', emoji),
      field('Birth year (optional)', born),
      field('Interests (optional)', interests),
      h('p', { class: 'muted small' }, 'Birth year and interests help the AI suggest rewards that suit this kid.'),
    ],
    extraButtons: kid ? [deleteButton(
      `Delete ${kid.name} and all of their ${kidTx(kid.id).length} entries? This cannot be undone.`,
      () => deleteKid(kid), () => dlg)] : [],
    onSubmit: () => {
      const n = name.value.trim();
      if (!n) return 'Enter a name.';
      const e = emoji.value.trim() || '🙂';
      const y = parseInt(born.value, 10);
      if (born.value && !(y >= thisYear - 25 && y <= thisYear)) return 'Enter a birth year like 2016, or leave it empty.';
      const more = { birthYear: y || 0, interests: interests.value.trim() };
      if (kid) {
        patch('kids', kid.id, { name: n, emoji: e, ...more });
      } else {
        const id = uid();
        put('kids', { id, name: n, emoji: e, ...more, goalId: '', username: '', loginUid: '', created: Date.now() });
        selectedKidId = id;
        localStorage.setItem('ewyl-kid', id);
        toast(`${n} added. Create a login for them in Settings.`, '🎉');
      }
    },
  });
}

function kidLoginDialog(kid) {
  const username = h('input', { required: true, maxlength: 20, autocomplete: 'off', autocapitalize: 'none',
    spellcheck: 'false', placeholder: 'e.g. ' + (cleanUsername(kid.name).replace(/[^a-z0-9]/g, '') || 'aarav') });
  const password = passwordInput();
  openDialog({
    title: `Create a login for ${kid.name}`,
    body: [
      h('p', { class: 'muted' }, `${kid.name} logs in with this username and password, and sees only their own ` +
        'points, goal and history. Write the password down: it can only be changed if you know it.'),
      field('Username', username),
      field('Password', password),
    ],
    submit: 'Create login',
    onSubmit: async () => {
      const u = cleanUsername(username.value);
      if (!validUsername(u)) return 'Use 3 to 20 letters or numbers (dots, dashes and underscores are OK).';
      if (password.value.length < 6) return 'The password must be at least 6 characters.';
      if (!navigator.onLine) return 'You need to be online to create a login.';
      await createKidLogin(kid, u, password.value);
      toast(`${kid.name} can now log in as "${u}"`, '🔑');
    },
  });
}

function changePasswordDialog(kid) {
  const oldPw = passwordInput('Current password');
  const newPw = passwordInput();
  openDialog({
    title: `Change ${kid.name}'s password`,
    body: [
      h('p', { class: 'muted' }, `Username: ${kid.username}. If the current password is forgotten, remove this ` +
        'login and create a new one with a different username.'),
      field('Current password', oldPw),
      field('New password', newPw),
    ],
    submit: 'Change password',
    onSubmit: async () => {
      if (newPw.value.length < 6) return 'The new password must be at least 6 characters.';
      if (!navigator.onLine) return 'You need to be online to change a password.';
      await changeKidPassword(kid, oldPw.value, newPw.value);
      toast('Password changed', '🔑');
    },
  });
}

// Edit an item in the quick activities list or the reward store.
// prefill: values for a new item, e.g. from an AI idea.
function editQuick(listName, item, prefill) {
  const reward = listName === 'rewards';
  const name = h('input', { required: true, maxlength: 80, autocomplete: 'off' });
  const points = h('input', { type: 'number', inputmode: 'numeric', min: 1, step: 1, required: true });
  const icon = h('input', { maxlength: 8, class: 'emoji-input' });
  const from = item || prefill;
  name.value = from ? from.name : '';
  points.value = from ? from.points : '';
  icon.value = from && from.icon ? from.icon : '🎁';
  const what = reward ? 'reward' : 'activity';
  const hidden = new Set(from && from.notFor ? from.notFor : []);
  const kidChecks = reward ? db.kids.map(k => {
    const box = h('input', { type: 'checkbox', value: k.id });
    box.checked = !hidden.has(k.id);
    return box;
  }) : [];
  let dlg;
  dlg = openDialog({
    title: item ? `Edit ${what}` : `Add ${what}`,
    body: [
      reward && field('Icon', icon),
      field('Name', name),
      field(reward ? 'Costs (points)' : 'Points', points),
      reward && db.kids.length > 0 && h('div', { class: 'field' },
        h('span', null, 'Suggest to'),
        h('div', { class: 'checks' }, db.kids.map((k, i) =>
          h('label', { class: 'check' }, kidChecks[i], `${k.emoji} ${k.name}`))),
        h('small', { class: 'muted' }, 'Kids see only the rewards suggested to them.')),
    ],
    extraButtons: item ? [deleteButton(`Delete "${item.name}"?`, () => del(listName, item.id), () => dlg)] : [],
    onSubmit: () => {
      const n = name.value.trim();
      const p = parseInt(points.value, 10);
      if (!n) return 'Enter a name.';
      if (!(p > 0)) return 'Points must be a whole number above 0.';
      const extra = reward ? {
        icon: icon.value.trim() || '🎁',
        // Keep ids of kids that may have been deleted out of the list: only the ones shown can change.
        notFor: [...[...hidden].filter(id => !db.kids.some(k => k.id === id)),
          ...kidChecks.filter(c => !c.checked).map(c => c.value)],
      } : {};
      put(listName, item ? { ...item, name: n, points: p, ...extra }
        : { id: uid(), name: n, points: p, ...extra, created: Date.now() });
    },
  });
}

// ---------- AI reward ideas (parents only; Gemini through Firebase AI Logic)

const STARTER_THEMES = [
  'Age-appropriate books', 'Educational toys and science kits', 'Art and craft supplies',
  'Treats like pizza or ice cream', 'Outings and experiences', 'Sports and outdoor play',
];

let aiPromise;
// Loads the AI SDK only when a parent first asks for ideas, so kids' phones never download it.
function getAi() {
  if (!aiPromise) {
    aiPromise = import(SDK + 'firebase-ai.js').then(({ getAI, getGenerativeModel, GoogleAIBackend, Schema }) => {
      const ai = getAI(fbApp, { backend: new GoogleAIBackend() });
      const schema = Schema.object({
        properties: {
          ideas: Schema.array({
            items: Schema.object({
              properties: {
                name: Schema.string(),
                emoji: Schema.string(),
                priceInr: Schema.integer(),
                theme: Schema.string(),
                why: Schema.string(),
              },
            }),
          }),
        },
      });
      return getGenerativeModel(ai, {
        model: AI_MODEL,
        generationConfig: { responseMimeType: 'application/json', responseSchema: schema },
      });
    });
    aiPromise.catch(() => { aiPromise = null; });
  }
  return aiPromise;
}

const ageOf = kid => (kid.birthYear ? new Date().getFullYear() - kid.birthYear : 0);

function ideasPrompt(kid, themes, interests, note) {
  const b = Math.max(0, balance(kid.id));
  const age = ageOf(kid);
  const existing = db.rewards.map(r => r.name);
  return [
    'You help parents in India choose rewards their child can buy with points earned for good habits and goals.',
    'Suggest 6 specific, wholesome, age-appropriate rewards a parent can easily buy or arrange in India.',
    age ? `The child is about ${age} years old.`
      : "The child's age is not known; suggest things that suit most children aged 6 to 12.",
    interests ? `The child is interested in: ${interests}. Prefer ideas that match these interests.` : '',
    `Themes the parent wants (spread the ideas across them): ${themes.join('; ')}.`,
    note ? `Parent's note: ${note}` : '',
    `Points: 1 point = ₹${db.rate}. The child has ${b} points (₹${b * db.rate}).`,
    'Include about half that the child can afford now and half to save up for, up to about four times their ' +
      'balance. If the balance is very small, suggest small treats and a few things to save for.',
    'priceInr is a typical current price in Indian rupees, as a whole number.',
    existing.length ? `Do not repeat these existing rewards: ${existing.join('; ')}.` : '',
    'name: short (under 40 characters) and specific, e.g. a book title or a kind of kit. emoji: exactly one ' +
      'emoji. theme: which of the themes it fits. why: one short sentence for the parent on why it suits this child.',
  ].filter(Boolean).join('\n');
}

function aiMessage(e) {
  const m = String((e && e.message) || e);
  if (!navigator.onLine) return 'No internet connection.';
  if (/app.?check/i.test(m)) return 'App Check blocked the request. See the setup notes for AI ideas.';
  if (/api.?not.?enabled|has not been used|disabled|PERMISSION_DENIED|403/i.test(m)) {
    return 'AI ideas are not turned on yet. In the Firebase console, open AI Logic and click Get started ' +
      '(choose the Gemini Developer API).';
  }
  if (/quota|429|RESOURCE_EXHAUSTED/i.test(m)) return 'Too many requests right now. Try again in a minute.';
  return 'Could not get ideas: ' + m;
}

function aiDialog(kid) {
  const themes = db.themes.length ? db.themes.map(t => t.text) : STARTER_THEMES;
  const boxes = themes.map(t => {
    const c = h('input', { type: 'checkbox', value: t });
    c.checked = true;
    return c;
  });
  const interests = h('input', { maxlength: 200, autocomplete: 'off', value: kid.interests,
    placeholder: 'e.g. dinosaurs, cricket, drawing' });
  const note = h('input', { maxlength: 200, autocomplete: 'off', placeholder: 'e.g. no sugary treats, for a birthday' });
  const results = h('div', { class: 'ideas' });
  const status = h('p', { class: 'muted small', hidden: true });
  const go = h('button', { type: 'submit', class: 'btn primary' }, '✨ Get ideas');
  const dlg = h('dialog');
  const age = ageOf(kid);

  const showIdeas = ideas => {
    results.replaceChildren(...ideas.map(idea => {
      const price = Math.max(1, Math.round(Number(idea.priceInr) || 0));
      const points = Math.max(1, Math.ceil(price / db.rate));
      const icon = Array.from(str(idea.emoji) || '🎁').slice(0, 2).join('');
      const name = str(idea.name).slice(0, 80) || 'Reward';
      const row = h('div', { class: 'idea' },
        h('span', { class: 'suggest-icon' }, icon),
        h('div', { class: 'idea-main' },
          h('b', null, name),
          h('small', null, `₹${price.toLocaleString('en-IN')} ≈ ${pts(points)}`, idea.theme && ` · ${str(idea.theme)}`),
          idea.why && h('small', { class: 'muted' }, str(idea.why))),
        h('button', {
          type: 'button',
          class: 'btn small primary',
          onclick: () => {
            // Approval: the normal reward form opens prefilled and suggested only to this kid.
            editQuick('rewards', null,
              { name, points, icon, notFor: db.kids.filter(k => k.id !== kid.id).map(k => k.id) });
            row.classList.add('added');
          },
        }, 'Add'));
      return row;
    }));
  };

  const form = h('form', {
    method: 'dialog',
    onsubmit: async e => {
      e.preventDefault();
      const chosen = boxes.filter(c => c.checked).map(c => c.value);
      if (!chosen.length) {
        status.textContent = 'Pick at least one theme.';
        status.hidden = false;
        return;
      }
      const likes = interests.value.trim();
      go.disabled = true;
      status.textContent = 'Thinking of ideas…';
      status.hidden = false;
      results.replaceChildren();
      try {
        const model = await getAi();
        const res = await model.generateContent(ideasPrompt(kid, chosen, likes, note.value.trim()));
        const data = JSON.parse(res.response.text());
        const ideas = Array.isArray(data.ideas) ? data.ideas.filter(i => i && i.name) : [];
        if (!ideas.length) throw new Error('No ideas came back. Try again.');
        showIdeas(ideas);
        status.textContent = 'Tap Add to review an idea and save it as a reward. Prices are estimates.';
        go.textContent = '✨ More ideas';
        // Remember interests typed here for next time.
        if (likes && likes !== kid.interests) patch('kids', kid.id, { interests: likes });
      } catch (ex) {
        console.error(ex);
        status.textContent = aiMessage(ex);
      }
      go.disabled = false;
    },
  },
  h('h2', null, `✨ Reward ideas for ${kid.name}`),
  h('p', { class: 'muted small' },
    age ? `Age ${age}. ` : 'Add a birth year for this kid in Settings to get age-appropriate ideas. ',
    'Nothing is added until you approve it.'),
  h('div', { class: 'field' }, h('span', null, 'Themes'),
    h('div', { class: 'checks' }, boxes.map((c, i) => h('label', { class: 'check' }, c, themes[i])))),
  field(`${kid.name}'s interests`, interests),
  field('Anything else? (optional)', note),
  status,
  results,
  h('div', { class: 'dlg-actions' },
    h('span', { class: 'spacer' }),
    h('button', { type: 'button', class: 'btn', onclick: () => dlg.close() }, 'Close'),
    go));
  dlg.addEventListener('close', () => dlg.remove());
  dlg.append(form);
  document.body.append(dlg);
  dlg.showModal();
}

function themesSection() {
  const input = h('input', { maxlength: 80, autocomplete: 'off', 'data-keep': 'theme',
    placeholder: 'e.g. Age-appropriate books' });
  const add = text => {
    const t = str(text);
    if (!t) return;
    if (db.themes.some(x => x.text.toLowerCase() === t.toLowerCase())) {
      toast('That theme is already there', 'ℹ️');
      return;
    }
    put('themes', { id: uid(), text: t, created: Date.now() });
    input.value = '';
  };
  const unused = STARTER_THEMES.filter(t => !db.themes.some(x => x.text.toLowerCase() === t.toLowerCase()));
  return h('section', { class: 'card' },
    h('h2', null, '✨ AI reward ideas'),
    h('p', { class: 'muted' }, 'On the Rewards page, "Get AI ideas" suggests gifts for a kid from these themes, ' +
      'their age and their interests (set those when you edit a kid). You approve each idea before it becomes a reward.'),
    db.themes.length ? h('div', { class: 'list' }, db.themes.map(t =>
      h('button', { class: 'list-row', onclick: () => { if (confirm(`Remove the theme "${t.text}"?`)) del('themes', t.id); } },
        t.text, h('span', { class: 'chev' }, '✕'))))
      : h('p', { class: 'muted' }, 'No themes yet, so the starter themes below are used.'),
    h('div', { class: 'add-row' }, input, h('button', { class: 'btn', onclick: () => add(input.value) }, 'Add')),
    unused.length > 0 && h('div', { class: 'chip-wrap' }, unused.map(t =>
      h('button', { type: 'button', class: 'chip', onclick: () => add(t) }, '+ ' + t))));
}

// ---------- actions

function award(kid, form) {
  const label = form.activity.value.trim();
  const p = parseInt(form.points.value, 10);
  if (!label) return toast('Enter or pick an activity', '⚠️');
  if (!(p > 0)) return toast('Points must be a whole number above 0', '⚠️');
  put('tx', {
    id: uid(), kidId: kid.id, kind: 'earn', label, points: p,
    note: form.note.value.trim(), date: form.date.value || today(), created: Date.now(),
  });
  form.activity.value = '';
  form.note.value = '';
  form.date.value = today();
  toast(`+${pts(p)} for ${kid.name} (${rupees(p)})`, '🎉');
}

function buy(kid, reward) {
  const b = balance(kid.id);
  if (b < reward.points) return toast(`${kid.name} needs ${reward.points - b} more points`, '🔒');
  if (!confirm(`${kid.name} uses ${pts(reward.points)} (${rupees(reward.points)}) on "${reward.name}"?`)) return;
  put('tx', {
    id: uid(), kidId: kid.id, kind: 'spend', label: reward.name, points: reward.points,
    note: '', date: today(), created: Date.now(),
  });
  toast(`${kid.name} got ${reward.icon} ${reward.name}!`, '🎁');
}

function setGoal(kid, reward) {
  const goalId = kid.goalId === reward.id ? '' : reward.id;
  patch('kids', kid.id, { goalId });
  toast(goalId ? `Goal set: ${reward.name}` : 'Goal cleared', '🎯');
}

// ---------- backup files (optional extra copy; the cloud is the main store)

function exportData() {
  const data = { version: 1, exported: new Date().toISOString(), rate: db.rate };
  for (const c of COLLS) data[c] = db[c];
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = h('a', { href: url, download: `ewyl-points-backup-${today()}.json` });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

// Deletes every document for this family and optionally writes new data in its place.
// Kid logins stay only for kids that are kept with the same login.
function replaceAll(data) {
  const ops = [];
  const current = new Map(db.kids.map(k => [k.id, k]));
  if (data) {
    data.kids = data.kids.map(k => {
      const cur = current.get(k.id);
      return cur && cur.loginUid && cur.loginUid === k.loginUid ? k : { ...k, username: '', loginUid: '' };
    });
  }
  const keptLogins = new Set(data ? data.kids.map(k => k.loginUid).filter(Boolean) : []);
  for (const k of db.kids) {
    if (k.loginUid && !keptLogins.has(k.loginUid)) ops.push(b => b.delete(loginRef(k.loginUid)));
  }
  for (const c of COLLS) {
    const list = data ? data[c] || [] : [];
    const keep = new Set(list.map(x => x.id));
    for (const x of db[c]) if (!keep.has(x.id)) ops.push(b => b.delete(itemRef(c, x.id)));
    for (const x of list) ops.push(b => b.set(itemRef(c, x.id), withoutId(x)));
  }
  for (const r of db.requests) ops.push(b => b.delete(itemRef('requests', r.id)));
  ops.push(b => b.set(userDoc(), { rate: data ? data.rate : 10 }, { merge: true }));
  return runBatch(ops);
}

async function importData(file) {
  try {
    const data = parseBackup(JSON.parse(await file.text()));
    const msg = `Replace everything with this backup (${data.kids.length} kids, ` +
      `${data.tx.length} entries)? Current data will be lost.`;
    if (!confirm(msg)) return;
    replaceAll(data);
    location.hash = '#/';
  } catch (e) {
    alert('Could not read that file. ' + e.message);
  }
}

// ---------- header, kid switcher and bottom bar

function updateChrome(tab) {
  const signedIn = Boolean(user && ready);
  rateBadge.hidden = !signedIn;
  rateBadge.textContent = `1 pt = ₹${db.rate}`;

  syncPill.hidden = !signedIn;
  const offline = !navigator.onLine;
  const saving = [...pending.values()].some(Boolean);
  syncPill.className = 'pill ' + (offline ? 'off' : saving ? 'saving' : 'ok');
  syncPill.querySelector('.pill-text').textContent = offline ? 'Offline' : saving ? 'Saving' : 'Synced';
  syncPill.title = offline ? 'Changes are saved on this device and sync when you are back online.'
    : saving ? 'Sending changes to the cloud.' : 'Everything is saved to the cloud.';

  if (tab === undefined) return;
  navEl.hidden = !signedIn;
  for (const a of navEl.querySelectorAll('a')) a.classList.toggle('active', a.dataset.tab === tab);
  navEl.querySelector('[data-tab="settings"] span:last-child').textContent = role === 'kid' ? 'Me' : 'Settings';
  const waitingCount = isParent() ? db.requests.filter(r => r.status === 'pending').length : 0;
  const homeLink = navEl.querySelector('[data-tab="home"]');
  let badge = homeLink.querySelector('.badge-count');
  if (!badge) {
    badge = h('span', { class: 'badge-count' });
    homeLink.append(badge);
  }
  badge.hidden = !waitingCount;
  badge.textContent = waitingCount;
  badge.title = waitingCount + ' waiting for approval';

  const showKids = signedIn && isParent() && tab !== 'settings' && db.kids.length > 0;
  kidTabsEl.hidden = !showKids;
  if (showKids) {
    const sel = currentKid();
    kidTabsEl.replaceChildren(...db.kids.map(k => {
      const b = balance(k.id);
      return h('button', { class: 'kid-tab' + (k === sel ? ' active' : ''), onclick: () => selectKid(k.id) },
        h('span', { class: 'kid-who' }, h('span', { class: 'kid-emoji' }, k.emoji), h('span', { class: 'kid-name' }, k.name)),
        h('span', { class: 'kid-bal' }, h('b', null, pts(b)), h('small', null, rupees(b))),
        waitingFor(k.id).length > 0 && h('span', { class: 'kid-waiting', title: 'Waiting for approval' },
          '🙋 ' + waitingFor(k.id).length));
    }));
  }
}

window.addEventListener('online', () => updateChrome());
window.addEventListener('offline', () => updateChrome());

// ---------- pages

function renderMessage(...children) {
  app.append(h('div', { class: 'empty' }, children));
}

function renderSetup() {
  renderMessage(
    h('div', { class: 'empty-icon' }, '🔧'),
    h('p', null, 'Firebase is not set up yet.'),
    h('p', { class: 'muted' }, 'Paste your Firebase web app config into firebase-config.js. See README.md.'));
}

function renderSignIn() {
  const username = h('input', { name: 'username', 'data-keep': 'username', required: true, maxlength: 20,
    autocomplete: 'username', autocapitalize: 'none', spellcheck: 'false', placeholder: 'Username' });
  const password = h('input', { name: 'password', type: 'password', required: true,
    autocomplete: 'current-password', placeholder: 'Password' });
  const err = h('p', { class: 'error', hidden: true });
  const btn = h('button', { type: 'submit', class: 'btn primary wide' }, 'Log in');
  const form = h('form', {
    class: 'card login',
    onsubmit: async e => {
      e.preventDefault();
      btn.disabled = true;
      err.hidden = true;
      try {
        await signInKid(username.value, password.value);
      } catch (ex) {
        err.textContent = authMessage(ex);
        err.hidden = false;
        password.value = '';
      }
      btn.disabled = false;
    },
  }, h('h2', null, '🧒 Kids'), username, password, err, btn);

  app.append(
    h('div', { class: 'empty' },
      h('div', { class: 'empty-icon' }, '⭐'),
      h('p', null, 'Earn points for your goals, and spend them on things you want.')),
    h('section', { class: 'card login' },
      h('h2', null, '👨‍👩‍👧 Parents'),
      h('button', { class: 'btn primary wide', onclick: signInParent }, 'Sign in with Google')),
    form);
}

function renderNoKids() {
  if (role === 'kid') {
    return renderMessage(h('div', { class: 'empty-icon' }, '🤔'),
      h('p', null, 'Your profile was not found. Ask a parent to check your login.'));
  }
  renderMessage(
    h('div', { class: 'empty-icon' }, '⭐'),
    h('p', null, 'Add your kids to start tracking their points.'),
    h('button', { class: 'btn primary', onclick: () => editKid() }, 'Add a kid'));
}

function txRow(t) {
  const earn = t.kind === 'earn';
  const kid = db.kids.find(k => k.id === t.kidId);
  const canEdit = kid && isParent();
  return h(canEdit ? 'button' : 'div', { class: 'tx', onclick: canEdit ? () => txDialog(kid, t.kind, t) : null },
    h('span', { class: 'tx-icon ' + t.kind }, earn ? '⭐' : '🎁'),
    h('span', { class: 'tx-main' },
      h('span', { class: 'tx-label' }, t.label),
      t.note && h('span', { class: 'tx-note' }, t.note),
      t.recordingId && playButton(t.recordingId)),
    h('span', { class: 'tx-amt' },
      h('span', { class: 'tx-pts ' + t.kind }, (earn ? '+' : '−') + pts(t.points)),
      h('small', null, rupees(t.points))));
}

function historyList(txs) {
  if (!txs.length) return h('p', { class: 'muted center pad' }, 'Nothing here yet.');
  const out = h('div', { class: 'history' });
  let lastDate;
  for (const t of txs) {
    if (t.date !== lastDate) {
      out.append(h('h3', { class: 'day' }, fmtDate(t.date)));
      lastDate = t.date;
    }
    out.append(txRow(t));
  }
  return out;
}

function awardCard(kid) {
  const activity = h('input', { name: 'activity', 'data-keep': 'activity', maxlength: 80, autocomplete: 'off',
    list: 'known-activities', placeholder: 'Type an activity or pick one below' });
  const points = h('input', { name: 'points', 'data-keep': 'points', type: 'number', inputmode: 'numeric',
    min: 1, step: 1, value: 5, class: 'points-input' });
  const rs = h('span', { class: 'rs-preview' });
  const updateRs = () => {
    const p = parseInt(points.value, 10);
    rs.textContent = p > 0 ? '= ' + rupees(p) : '';
  };
  points.addEventListener('input', updateRs);
  const known = knownActivities();
  const pick = a => { activity.value = a.name; points.value = a.points; updateRs(); };
  const form = h('form', { class: 'card award', onsubmit: e => { e.preventDefault(); award(kid, form); } },
    h('div', { class: 'card-head' }, h('h2', null, `⭐ Award points to ${kid.name}`)),
    field('Activity or goal achieved', activity),
    h('datalist', { id: 'known-activities' }, known.map(a => h('option', { value: a.name }))),
    known.length > 0 && h('div', { class: 'chip-scroll' }, known.slice(0, 10).map(a =>
      h('button', { type: 'button', class: 'chip', onclick: () => pick(a) }, a.name, h('b', null, ` +${a.points}`)))),
    h('div', { class: 'field' },
      h('span', { class: 'field-head' }, h('span', null, 'Points'), rs),
      h('div', { class: 'points-row' }, points,
        h('div', { class: 'chip-scroll' }, PRESETS.map(p =>
          h('button', { type: 'button', class: 'chip preset', onclick: () => { points.value = p; updateRs(); } }, `${p}`))))),
    h('div', { class: 'two' },
      h('input', { name: 'note', 'data-keep': 'note', maxlength: 200, placeholder: 'Note (optional)' }),
      h('input', { name: 'date', 'data-keep': 'date', type: 'date', max: today(), value: today() })),
    h('button', { type: 'submit', class: 'btn primary wide' }, 'Award points ⭐'));
  // Match the activity to a known one as it is typed, to fill in its usual points.
  activity.addEventListener('change', () => {
    const a = known.find(x => x.name.toLowerCase() === activity.value.trim().toLowerCase());
    if (a) pick(a);
  });
  setTimeout(updateRs, 0); // after kept values are restored
  return form;
}

// ---------- tasks kids log, approved by a parent

const waitingFor = kidId => db.requests.filter(r => r.kidId === kidId && r.status === 'pending');

function approveRequest(req, points = req.points) {
  const txId = uid();
  const task = req.taskId && db.tasks.find(t => t.id === req.taskId);
  runBatch([
    b => b.set(itemRef('tx', txId), {
      kidId: req.kidId, kind: 'earn', label: req.label, points, note: req.note, date: req.date, created: Date.now(),
      ...(req.recordingId && { recordingId: req.recordingId }),
    }),
    b => b.set(itemRef('requests', req.id), { status: 'approved', points, txId, decidedAt: Date.now() }, { merge: true }),
    ...(task && !task.repeat ? [b => b.set(itemRef('tasks', task.id), { done: true, doneAt: Date.now() }, { merge: true })] : []),
  ]);
  const kid = db.kids.find(k => k.id === req.kidId);
  toast(`+${pts(points)} for ${kid ? kid.name : 'kid'}`, '✅');
}

function approveAll(list) {
  const now = Date.now();
  runBatch(list.flatMap(req => {
    const txId = uid();
    const task = req.taskId && db.tasks.find(t => t.id === req.taskId);
    return [
      b => b.set(itemRef('tx', txId), {
        kidId: req.kidId, kind: 'earn', label: req.label, points: req.points, note: req.note, date: req.date, created: now,
        ...(req.recordingId && { recordingId: req.recordingId }),
      }),
      b => b.set(itemRef('requests', req.id), { status: 'approved', points: req.points, txId, decidedAt: now }, { merge: true }),
      ...(task && !task.repeat ? [b => b.set(itemRef('tasks', task.id), { done: true, doneAt: now }, { merge: true })] : []),
    ];
  }));
  toast(`Approved ${list.length}: +${pts(list.reduce((n, r) => n + r.points, 0))}`, '✅');
}

function declineRequest(req) {
  runBatch([
    b => b.set(itemRef('requests', req.id), { status: 'declined', decidedAt: Date.now() }, { merge: true }),
    ...(req.recordingId ? [b => b.delete(itemRef('recordings', req.recordingId))] : []),
  ]);
  toast('Request declined', '👎');
}

function requestDialog(req) {
  const points = h('input', { type: 'number', inputmode: 'numeric', min: 1, step: 1, required: true,
    value: req.points || '', placeholder: 'Points', class: 'points-input' });
  const kid = db.kids.find(k => k.id === req.kidId);
  let dlg;
  dlg = openDialog({
    title: `${kid ? kid.emoji + ' ' + kid.name : 'Kid'} did a task`,
    body: [
      h('p', null, h('b', null, req.label)),
      req.note && h('p', { class: 'req-note' }, req.note),
      req.recordingId && h('p', null, playButton(req.recordingId)),
      h('p', { class: 'muted small' }, `Done: ${fmtDate(req.date)}` +
        (req.points ? `. Usual points for this: ${req.points}.` : '. Choose how many points it earns.')),
      field('Points to give', h('div', { class: 'points-row' }, points,
        h('div', { class: 'chip-scroll' }, PRESETS.map(p =>
          h('button', { type: 'button', class: 'chip preset', onclick: () => { points.value = p; } }, `${p}`))))),
    ],
    submit: 'Approve',
    extraButtons: [h('button', {
      type: 'button', class: 'btn danger', onclick: () => { declineRequest(req); dlg.close(); },
    }, 'Decline')],
    onSubmit: () => {
      const p = parseInt(points.value, 10);
      if (!(p > 0)) return 'Points must be a whole number above 0.';
      approveRequest(req, p);
    },
  });
}

// For a parent: everything any kid has finished and sent, waiting for approval. Always shown, so parents
// know where to look; the kid being viewed comes first, other kids' items are labelled with their name.
function pendingCard(kid) {
  const all = db.requests.filter(r => r.status === 'pending' && db.kids.some(k => k.id === r.kidId));
  const list = [...all.filter(r => r.kidId === kid.id), ...all.filter(r => r.kidId !== kid.id)];
  const who = r => {
    const k = db.kids.find(x => x.id === r.kidId);
    return db.kids.length > 1 && k ? `${k.emoji} ${k.name}` : '';
  };
  const ready = list.filter(r => r.points > 0);
  return h('section', { class: 'card pending' + (list.length ? '' : ' empty') },
    h('div', { class: 'card-head' },
      h('h2', null, list.length ? `🙋 Done, waiting for your approval (${list.length})` : '🙋 Waiting for approval'),
      ready.length > 1 && h('button', {
        class: 'btn small buy',
        onclick: () => {
          const total = ready.reduce((n, r) => n + r.points, 0);
          if (confirm(`Approve ${ready.length} items for ${pts(total)} in total?`)) approveAll(ready);
        },
      }, `Approve all (${ready.length})`)),
    list.length ? h('div', { class: 'req-list' }, list.map(r => h('div', { class: 'req' },
      h('button', { class: 'req-main', onclick: () => requestDialog(r), title: 'Review and choose points' },
        h('b', null, (r.taskId ? '📋 ' : '✅ ') + r.label),
        h('small', { class: 'muted' }, [who(r), fmtDate(r.date), r.note].filter(Boolean).join(' · '))),
      r.recordingId && playButton(r.recordingId),
      // With known points (a task or quick activity), one tap approves; otherwise the parent picks the points first.
      r.points > 0 && h('span', { class: 'tx-pts earn' }, '+' + pts(r.points)),
      r.points > 0
        ? h('button', { class: 'btn small buy', onclick: () => approveRequest(r) }, 'Approve')
        : h('button', { class: 'btn small buy', onclick: () => requestDialog(r) }, 'Give points'),
      h('button', {
        class: 'btn small', title: 'Decline',
        onclick: () => { if (confirm(`Decline "${r.label}"?`)) declineRequest(r); },
      }, '✕'))))
      : h('p', { class: 'muted small' },
        'Nothing to approve. When a kid finishes a task or logs something they did, it shows up here.'));
}

// ---------- tasks a parent gives a kid, each worth set points

const byDue = (a, b) => (a.due || '9999').localeCompare(b.due || '9999') || a.created - b.created;
const openTasks = kidId => db.tasks.filter(t => t.kidId === kidId && !t.done).sort(byDue);
const taskWaiting = task => db.requests.some(r => r.taskId === task.id && r.status === 'pending');
const isOverdue = t => t.due && t.due < today();
const dueText = t => !t.due ? '' : isOverdue(t) ? `⚠️ Was due ${fmtDate(t.due)}`
  : t.due === today() ? 'Due today' : `Due ${fmtDate(t.due)}`;

function taskDialog(kid, task) {
  const title = h('input', { required: true, maxlength: 80, autocomplete: 'off', list: 'task-activities',
    placeholder: 'e.g. Finish the science project' });
  const points = h('input', { type: 'number', inputmode: 'numeric', min: 1, max: 1000, step: 1, required: true,
    class: 'points-input', placeholder: 'Points' });
  const rs = h('span', { class: 'muted' });
  const updateRs = () => {
    const p = parseInt(points.value, 10);
    rs.textContent = p > 0 ? `= ${rupees(p)}` : '';
  };
  points.addEventListener('input', updateRs);
  const note = h('textarea', { maxlength: 200, rows: 2, placeholder: 'Details, like what "done" means (optional)' });
  const due = h('input', { type: 'date' });
  const repeat = h('input', { type: 'checkbox' });
  const record = h('input', { type: 'checkbox' });
  record.checked = !!(task && task.record);
  title.value = task ? task.title : '';
  points.value = task ? task.points : '';
  note.value = task ? task.note : '';
  due.value = task ? task.due : '';
  repeat.checked = !!(task && task.repeat);
  updateRs();
  title.addEventListener('change', () => {
    const a = db.activities.find(x => x.name.toLowerCase() === title.value.trim().toLowerCase());
    if (a && !points.value) { points.value = a.points; updateRs(); }
  });
  // A new task can go to several kids at once (one copy each); it starts with the kid being viewed.
  const kidChecks = task ? [] : db.kids.map(k => {
    const box = h('input', { type: 'checkbox', value: k.id });
    box.checked = k.id === kid.id;
    return box;
  });
  let dlg;
  dlg = openDialog({
    title: task ? 'Edit task' : 'Give a task',
    body: [
      field('Task', title),
      h('datalist', { id: 'task-activities' }, db.activities.map(a => h('option', { value: a.name }))),
      h('div', { class: 'field' },
        h('span', { class: 'field-head' }, h('span', null, 'Points when done'), rs),
        h('div', { class: 'points-row' }, points,
          h('div', { class: 'chip-scroll' }, PRESETS.map(p => h('button', {
            type: 'button', class: 'chip preset', onclick: () => { points.value = p; updateRs(); },
          }, `${p}`))))),
      field('Due by (optional)', due),
      h('label', { class: 'check solo' }, repeat, '🔁 Repeats: stays open after each approval (e.g. daily reading)'),
      h('label', { class: 'check solo' }, record, '🎙️ Needs a voice recording (e.g. say a full Telugu sentence)'),
      field('Details (optional)', note),
      kidChecks.length > 1 && h('div', { class: 'field' },
        h('span', null, 'For'),
        h('div', { class: 'checks' }, db.kids.map((k, i) =>
          h('label', { class: 'check' }, kidChecks[i], `${k.emoji} ${k.name}`)))),
    ],
    submit: task ? 'Save' : 'Send task 📋',
    extraButtons: task ? [deleteButton(`Delete the task "${task.title}"?`, () => {
      del('tasks', task.id);
      toast('Task deleted', '🗑️');
    }, () => dlg)] : [],
    onSubmit: () => {
      const t = title.value.trim();
      const p = parseInt(points.value, 10);
      if (!t) return 'Write what the task is.';
      if (!(p >= 1 && p <= 1000)) return 'Points must be a whole number from 1 to 1000.';
      const fields = { title: t, points: p, note: note.value.trim(), due: due.value || '', repeat: repeat.checked, record: record.checked };
      if (task) {
        put('tasks', { ...task, ...fields });
        toast('Task saved', '✅');
        return;
      }
      const ids = kidChecks.length ? kidChecks.filter(b => b.checked).map(b => b.value) : [kid.id];
      if (!ids.length) return 'Choose at least one kid.';
      const now = Date.now();
      runBatch(ids.map((id, i) => b => b.set(itemRef('tasks', uid()),
        { kidId: id, ...fields, done: false, created: now + i, doneAt: 0 })));
      toast(ids.length > 1 ? `Task sent to ${ids.length} kids` : 'Task sent', '📋');
    },
  });
}

function taskRow(t, actions) {
  return h('div', { class: 'req task' + (isOverdue(t) ? ' overdue' : '') },
    actions.main,
    h('span', { class: 'tx-pts earn' }, '+' + pts(t.points)),
    actions.end);
}

const taskText = (t, extra) => [
  h('b', null, (t.repeat ? '🔁 ' : '') + (t.record ? '🎙️ ' : '') + t.title),
  h('small', { class: 'muted' }, [dueText(t), extra, t.note].filter(Boolean).join(' · ')),
];

// For a parent: the open tasks given to this kid.
function parentTasksCard(kid) {
  const list = openTasks(kid.id);
  return h('section', { class: 'card tasks' },
    h('div', { class: 'card-head' },
      h('h2', null, `📋 ${kid.name}'s tasks`),
      h('button', { class: 'btn small buy', onclick: () => taskDialog(kid) }, '+ New task')),
    list.length ? h('div', { class: 'req-list' }, list.map(t => taskRow(t, {
      main: h('button', { class: 'req-main', onclick: () => taskDialog(kid, t), title: 'Edit or delete' },
        taskText(t, taskWaiting(t) && '🙋 Says done: approve above')),
    })))
      : h('p', { class: 'muted small' },
        `Give ${kid.name} a task worth points, like "Finish the science project". ` +
        'They mark it done and you approve it.'));
}

// For a kid: tasks from a parent, each with an "I did it!" button.
function kidTasksCard(kid) {
  const list = openTasks(kid.id);
  if (!list.length) return null;
  return h('section', { class: 'card tasks' },
    h('h2', null, '📋 Tasks for you'),
    h('div', { class: 'req-list' }, list.map(t => taskRow(t, {
      main: h('span', { class: 'req-main' }, taskText(t)),
      end: taskWaiting(t) ? h('span', { class: 'muted small nowrap' }, '⏳ Waiting')
        : h('button', { class: 'btn small buy', onclick: () => finishTaskDialog(kid, t) }, t.record ? '🎙️ Record' : 'I did it!'),
    }))));
}

function finishTaskDialog(kid, t) {
  const date = h('input', { type: 'date', required: true, max: today(), value: today() });
  const note = h('textarea', { maxlength: 200, rows: 2,
    placeholder: t.record ? 'Write what you said (optional)' : 'How did it go? (optional)' });
  const rec = t.record ? recorder() : null;
  const dlg = openDialog({
    title: t.record ? `🎙️ ${t.title}` : `Did you finish "${t.title}"?`,
    body: [
      t.note && h('p', { class: 'req-note' }, t.note),
      h('p', { class: 'muted' }, `You get ${pts(t.points)} when a parent approves it.`),
      rec && h('div', { class: 'field' }, h('span', null, 'Your recording'), rec.el),
      field('When', date),
      field(t.record ? 'Write it down too' : 'Note for your parent', note),
    ],
    submit: 'Send to a parent 🙋',
    onSubmit: async () => {
      const now = Date.now();
      const ops = [];
      let recordingId = '';
      if (rec) {
        if (rec.recording()) return 'Tap ⏹ Stop first.';
        if (!rec.state.blob) return 'Record yourself first: tap 🎙️ Record.';
        const data = await blobToDataUrl(rec.state.blob);
        if (data.length > REC_MAX_CHARS) return 'That recording is too big. Please record a shorter one.';
        recordingId = uid();
        ops.push(b => b.set(itemRef('recordings', recordingId),
          { kidId: kid.id, data, seconds: rec.state.seconds, created: now }));
      }
      ops.push(b => b.set(itemRef('requests', uid()), {
        kidId: kid.id, taskId: t.id, label: t.title, points: Math.min(t.points, 1000),
        note: note.value.trim(), date: date.value || today(), status: 'pending', created: now,
        ...(recordingId && { recordingId }),
      }));
      runBatch(ops);
      toast('Sent! A parent will check it.', '🙋');
    },
  });
  if (rec) dlg.addEventListener('close', rec.cancel);
}

// ---------- voice recordings
// Kept in Firestore as data URLs, since Cloud Storage needs the paid Blaze plan. Short, low-bitrate
// clips only: a Firestore document holds about 1 MB.

const REC_MAX_SECONDS = 60;
const REC_MAX_CHARS = 700000; // must match firestore.rules

const blobToDataUrl = blob => new Promise((resolve, reject) => {
  const r = new FileReader();
  r.onload = () => resolve(r.result);
  r.onerror = () => reject(r.error);
  r.readAsDataURL(blob);
});

function recorder() {
  const status = h('p', { class: 'rec-status muted small' }, 'Tap record, then speak clearly.');
  const player = h('audio', { controls: true, hidden: true, class: 'rec-player' });
  const btn = h('button', { type: 'button', class: 'btn rec' }, '🎙️ Record');
  const state = { blob: null, seconds: 0 };
  let mr = null;
  let stream = null;
  let timer;
  let started = 0;
  const release = () => {
    clearInterval(timer);
    if (stream) stream.getTracks().forEach(tr => tr.stop());
    stream = null;
  };
  async function start() {
    if (!navigator.mediaDevices || !window.MediaRecorder) {
      status.textContent = 'This browser cannot record sound. Try Chrome.';
      return;
    }
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch {
      status.textContent = 'Please allow the microphone, then tap record again.';
      return;
    }
    const type = ['audio/webm;codecs=opus', 'audio/mp4', 'audio/ogg;codecs=opus']
      .find(x => MediaRecorder.isTypeSupported(x));
    mr = new MediaRecorder(stream, { ...(type && { mimeType: type }), audioBitsPerSecond: 32000 });
    const chunks = [];
    mr.ondataavailable = e => { if (e.data.size) chunks.push(e.data); };
    mr.onstop = () => {
      release();
      state.blob = new Blob(chunks, { type: mr.mimeType || type || 'audio/webm' });
      state.seconds = Math.max(1, Math.round((Date.now() - started) / 1000));
      player.src = URL.createObjectURL(state.blob);
      player.hidden = false;
      btn.textContent = '🎙️ Record again';
      btn.classList.remove('on');
      status.textContent = `Recorded ${state.seconds} seconds. Listen to it, then send it or record again.`;
    };
    state.blob = null;
    player.hidden = true;
    mr.start();
    started = Date.now();
    btn.textContent = '⏹ Stop';
    btn.classList.add('on');
    const tick = () => {
      const sec = Math.floor((Date.now() - started) / 1000);
      status.textContent = `🔴 Recording… ${sec}s (up to ${REC_MAX_SECONDS}s)`;
      if (sec >= REC_MAX_SECONDS && mr.state === 'recording') mr.stop();
    };
    tick();
    timer = setInterval(tick, 250);
  }
  const recording = () => !!(mr && mr.state === 'recording');
  btn.addEventListener('click', () => (recording() ? mr.stop() : start()));
  return {
    el: h('div', { class: 'recorder' }, btn, status, player),
    state,
    recording,
    cancel: () => {
      if (recording()) { mr.onstop = null; mr.stop(); }
      release();
    },
  };
}

// Recordings load only when someone taps Listen.
const recCache = new Map();
let nowPlaying = null;
async function playRecording(id, btn) {
  if (nowPlaying && nowPlaying.id === id && !nowPlaying.audio.paused) {
    nowPlaying.audio.pause();
    return;
  }
  if (nowPlaying) nowPlaying.audio.pause();
  try {
    btn.classList.add('loading');
    let url = recCache.get(id);
    if (!url) {
      const snap = await getDoc(itemRef('recordings', id));
      if (!snap.exists()) throw new Error('Recording not found');
      url = snap.data().data;
      recCache.set(id, url);
    }
    const audio = new Audio(url);
    nowPlaying = { id, audio };
    await audio.play();
  } catch (e) {
    console.warn(e);
    toast('Could not play this recording', '⚠️');
  } finally {
    btn.classList.remove('loading');
  }
}

// A span, not a button: it sits inside rows that are buttons themselves.
function playButton(id) {
  const go = e => { e.preventDefault(); e.stopPropagation(); playRecording(id, e.currentTarget); };
  return h('span', {
    role: 'button', tabindex: 0, class: 'btn small play', title: 'Listen to the recording',
    onclick: go,
    onkeydown: e => { if (e.key === 'Enter' || e.key === ' ') go(e); },
  }, '▶ Listen');
}

async function deleteRecordings(kidId) {
  try {
    const ref = collection(userDoc(), 'recordings');
    const snap = await getDocs(kidId ? query(ref, where('kidId', '==', kidId)) : ref);
    if (snap.size) runBatch(snap.docs.map(d => b => b.delete(d.ref)));
  } catch (e) {
    onSyncError(e);
  }
}

const REQUEST_DAYS = 14;
const statusLabel = { pending: '⏳ Waiting', approved: '✅ Approved', declined: '❌ Not approved' };

// For a kid: log a finished task for a parent to approve, and see recent requests.
function logTaskCard(kid) {
  // Kids describe the work; a parent decides the points. A quick activity's usual points go along as a hint.
  const activity = h('input', { name: 'activity', 'data-keep': 'req-activity', maxlength: 80, autocomplete: 'off',
    list: 'kid-activities', placeholder: 'What did you do?' });
  const usual = () => db.activities.find(x => x.name.toLowerCase() === activity.value.trim().toLowerCase());
  const form = h('form', {
    class: 'card award',
    onsubmit: e => {
      e.preventDefault();
      const label = activity.value.trim();
      if (!label) return toast('Write what you did', '⚠️');
      const a = usual();
      put('requests', {
        id: uid(), kidId: kid.id, label, points: a ? Math.min(a.points, 1000) : 0, note: form.note.value.trim(),
        date: form.date.value || today(), status: 'pending', created: Date.now(),
      });
      activity.value = '';
      form.note.value = '';
      form.date.value = today();
      toast('Sent! A parent will check it and give you points.', '🙋');
    },
  },
  h('h2', null, '✅ I did something!'),
  h('p', { class: 'muted small' }, 'Tell a parent what you finished. They choose the points and approve it.'),
  field('What did you do?', activity),
  h('datalist', { id: 'kid-activities' }, db.activities.map(a => h('option', { value: a.name }))),
  db.activities.length > 0 && h('div', { class: 'chip-scroll' }, db.activities.map(a =>
    h('button', { type: 'button', class: 'chip', onclick: () => { activity.value = a.name; } }, a.name))),
  field('When', h('input', { name: 'date', 'data-keep': 'req-date', type: 'date', max: today(), value: today() })),
  h('textarea', { name: 'note', 'data-keep': 'req-note', maxlength: 200, rows: 2,
    placeholder: 'Tell them more: how it went, how long it took… (optional)' }),
  h('button', { type: 'submit', class: 'btn primary wide' }, 'Send to a parent 🙋'));

  const since = Date.now() - REQUEST_DAYS * DAY;
  const recent = db.requests.filter(r => r.status === 'pending' || (r.decidedAt || r.created) >= since);
  return [form, h('section', { class: 'card my-requests' },
    h('h2', null, 'My requests'),
    recent.length ? h('div', { class: 'req-list' }, recent.map(r => h('div', { class: 'req ' + r.status },
      h('span', { class: 'req-main' },
        h('b', null, r.label),
        h('small', { class: 'muted' }, `${fmtDate(r.date)} · ${statusLabel[r.status]}`)),
      r.recordingId && playButton(r.recordingId),
      r.status === 'approved' && h('span', { class: 'tx-pts earn' }, '+' + pts(r.points)),
      r.status === 'pending' && h('button', {
        class: 'btn small', title: 'Cancel this request',
        onclick: () => {
          if (!confirm(`Cancel "${r.label}"?`)) return;
          runBatch([
            b => b.delete(itemRef('requests', r.id)),
            ...(r.recordingId ? [b => b.delete(itemRef('recordings', r.recordingId))] : []),
          ]);
        },
      }, 'Cancel'))))
      : h('p', { class: 'muted' }, 'Nothing yet. Finished a task? Tell a parent above!'))];
}

const suggestedTo = (r, kid) => !r.notFor.includes(kid.id);

// What this kid can buy now with their points, and the next reward to save up for.
function suggestCard(kid, b) {
  const mine = role === 'kid';
  const list = db.rewards.filter(r => suggestedTo(r, kid));
  if (!list.length) {
    return mine ? null : h('section', { class: 'card suggest' },
      h('h2', null, `🛍️ What ${kid.name} can get`),
      h('p', { class: 'muted' }, `No rewards are suggested to ${kid.name} yet.`),
      h('a', { class: 'link', href: '#/rewards' }, 'Add rewards →'));
  }
  const affordable = list.filter(r => r.points <= b).sort((x, y) => y.points - x.points);
  const next = list.filter(r => r.points > b).sort((x, y) => x.points - y.points)[0];
  const shown = affordable.slice(0, 4);
  return h('section', { class: 'card suggest' },
    h('div', { class: 'card-head' },
      h('h2', null, mine ? '🛍️ What you can get' : `🛍️ What ${kid.name} can get`),
      h('a', { class: 'link', href: '#/rewards' }, 'All rewards →')),
    shown.length ? h('div', { class: 'suggest-list' }, shown.map(r =>
      h('div', { class: 'suggest-row' },
        h('span', { class: 'suggest-icon' }, r.icon),
        h('span', { class: 'suggest-main' },
          h('b', null, r.name),
          h('small', { class: 'muted' }, `${pts(r.points)} (${rupees(r.points)}) · ${pts(b - r.points)} left after`)),
        mine ? h('span', { class: 'small can' }, 'Ask a parent')
          : h('button', { class: 'btn small buy', onclick: () => buy(kid, r) }, 'Buy'))))
      : h('p', { class: 'muted' }, mine ? 'Not enough points for a reward yet. Keep going!'
        : `${kid.name} does not have enough points for a reward yet.`),
    affordable.length > shown.length && h('p', { class: 'muted small' },
      `…and ${affordable.length - shown.length} more.`),
    next && h('div', { class: 'next-up' },
      h('div', { class: 'goal-line' },
        h('span', null, `Next up: ${next.icon} ${next.name}`),
        h('b', null, `need ${next.points - Math.max(0, b)} more`)),
      h('div', { class: 'bar light' }, h('div', { class: 'bar-fill',
        style: `width:${Math.max(0, Math.min(100, Math.round((b / next.points) * 100)))}%` }))));
}

function renderHome() {
  const kid = currentKid();
  if (!kid) return renderNoKids();
  const b = balance(kid.id);
  const month = totals(kid.id, true);
  const goal = db.rewards.find(r => r.id === kid.goalId && (isParent() || suggestedTo(r, kid)));
  const pct = goal ? Math.max(0, Math.min(100, Math.round((b / goal.points) * 100))) : 0;
  const mine = role === 'kid';

  // Two wrappers: on phones they dissolve into one column (CSS order); on wide screens they are two columns.
  const side = h('div', { class: 'col-side' },
    mine ? [nuggetsCard(kid), learnNudge(kid), kidTasksCard(kid), logTaskCard(kid)] : [pendingCard(kid), parentTasksCard(kid), awardCard(kid)]);
  const mainCol = h('div', { class: 'col-main' });
  app.append(mainCol, side);
  mainCol.append(
    h('section', { class: 'wallet' + (b < 0 ? ' negative' : '') },
      h('div', { class: 'wallet-top' },
        h('div', null,
          h('span', { class: 'wallet-tag' }, mine ? `${kid.emoji} Hi ${kid.name}!` : `${kid.emoji} ${kid.name}'s wallet`),
          h('div', { class: 'wallet-bal' }, h('span', { class: 'big' }, b), h('span', null, b === 1 ? 'point' : 'points')),
          h('div', { class: 'wallet-rs' }, `Worth ${rupees(b)}`)),
        h('div', { class: 'wallet-month' },
          h('small', null, 'This month'),
          h('span', { class: 'up' }, `+${month.earned} earned`),
          h('span', { class: 'down' }, `−${month.spent} used`))),
      goal ? h('a', { class: 'goal', href: '#/rewards' },
        h('div', { class: 'goal-line' },
          h('span', { class: 'goal-name' }, `🎯 Goal: ${goal.icon} ${goal.name}`),
          h('b', null, `${Math.max(0, b)}/${goal.points} (${pct}%)`)),
        h('div', { class: 'bar' }, h('div', { class: 'bar-fill', style: `width:${pct}%` })),
        b >= goal.points && h('div', { class: 'goal-done' }, mine
          ? 'You have enough for your goal! Ask a parent. 🎉' : 'Enough points for this goal! 🎉'))
        : h('a', { class: 'goal goal-empty', href: '#/rewards' }, '🎯 Pick a goal in Rewards →')),
    suggestCard(kid, b),
    h('section', { class: 'card recent' },
      h('div', { class: 'card-head' },
        h('h2', null, 'Recent activity'),
        h('a', { class: 'link', href: '#/history' }, 'View all →')),
      historyList(kidTx(kid.id).slice(0, 5))));
}

function renderRewards() {
  const kid = currentKid();
  if (!kid) return renderNoKids();
  const b = balance(kid.id);
  const parent = isParent();
  // Kids see only rewards suggested to them; parents see all, with the hidden ones marked.
  const list = parent ? db.rewards : db.rewards.filter(r => suggestedTo(r, kid));

  app.append(
    h('div', { class: 'page-head' },
      h('h2', null, 'Reward store'),
      h('p', { class: 'muted' }, parent ? `${kid.name} has ` : 'You have ',
        h('b', { class: 'accent' }, `${pts(b)} (${rupees(b)})`))),
    list.length ? h('div', { class: 'rewards' }, list.map(r => {
      const can = b >= r.points;
      const isGoal = kid.goalId === r.id;
      const hiddenHere = !suggestedTo(r, kid);
      return h('div', { class: 'reward' + (isGoal ? ' is-goal' : '') + (hiddenHere ? ' hidden-for' : '') },
        h(parent ? 'button' : 'span', { class: 'reward-icon', onclick: parent ? () => editQuick('rewards', r) : null,
          title: parent ? 'Edit reward' : null }, r.icon),
        h('div', { class: 'reward-main' },
          h('div', { class: 'reward-name' }, r.name, isGoal && h('span', { class: 'goal-tag' }, 'Goal'),
            hiddenHere && h('span', { class: 'hidden-tag' }, `Hidden for ${kid.name}`)),
          h('div', { class: 'reward-cost' }, pts(r.points), h('span', { class: 'muted' }, ` (${rupees(r.points)})`)),
          can ? (!parent && h('div', { class: 'small can' }, 'You have enough! Ask a parent.'))
            : h('div', { class: 'muted small' }, `Need ${r.points - b} more`)),
        h('div', { class: 'reward-actions' },
          h('button', { class: 'icon-chip' + (isGoal ? ' on' : ''), title: isGoal ? 'Clear goal' : 'Make this the goal',
            onclick: () => setGoal(kid, r) }, '🎯'),
          parent && h('button', { class: 'btn small ' + (can ? 'buy' : 'locked'), disabled: !can,
            onclick: () => buy(kid, r) }, can ? 'Buy' : 'Locked')));
    })) : h('p', { class: 'muted center pad' }, 'No rewards yet.'),
    parent ? h('div', { class: 'row' },
      h('button', { class: 'btn', onclick: () => editQuick('rewards') }, '+ Add reward'),
      h('button', { class: 'btn ai', onclick: () => aiDialog(kid) }, '✨ Get AI ideas'),
      h('button', { class: 'btn', onclick: () => txDialog(kid, 'spend') }, 'Use points on something else'))
      : h('p', { class: 'muted small center' }, 'Tap 🎯 to choose your goal.'),
    parent && h('p', { class: 'muted small center' },
      'Tap a reward\'s icon to edit it and choose which kids it is suggested to.'));
}

let historyFilter = 'all';
let historySearch = '';

function renderHistory() {
  const kid = currentKid();
  if (!kid) return renderNoKids();
  const all = totals(kid.id, false);
  const q = historySearch.trim().toLowerCase();
  const txs = kidTx(kid.id)
    .filter(t => historyFilter === 'all' || t.kind === historyFilter)
    .filter(t => !q || t.label.toLowerCase().includes(q) || t.note.toLowerCase().includes(q));
  const tab = (key, label) => h('button', {
    class: 'seg' + (historyFilter === key ? ' active' : ''),
    onclick: () => { historyFilter = key; render(); },
  }, label);
  const sum = (cls, label, n) => h('div', { class: 'sum ' + cls },
    h('small', null, label), h('b', null, (n > 0 && cls === 'earn' ? '+' : '') + n), h('span', null, rupees(Math.abs(n))));

  app.append(
    h('div', { class: 'page-head' },
      h('h2', null, role === 'kid' ? `${kid.emoji} My history` : `${kid.emoji} ${kid.name}'s history`),
      h('p', { class: 'muted' }, isParent() ? 'Tap an entry to change or delete it.' : 'Everything earned and used.')),
    h('div', { class: 'sums' },
      sum('earn', 'Earned', all.earned), sum('spend', 'Used', -all.spent), sum('net', 'Balance', all.earned - all.spent)),
    h('div', { class: 'filters' },
      h('div', { class: 'segs' }, tab('all', 'All'), tab('earn', 'Earned'), tab('spend', 'Used')),
      h('input', { type: 'search', 'data-keep': 'search', placeholder: 'Search…', value: historySearch,
        oninput: e => { historySearch = e.target.value; render(); } })),
    h('section', { class: 'card' }, historyList(txs)));
}

function familySection() {
  if (!isOwner()) {
    return h('section', { class: 'card' },
      h('h2', null, '👨‍👩‍👧 Family'),
      h('p', { class: 'muted' }, `You are sharing the family data of ${db.ownerEmail || 'another parent'}. ` +
        'Changes you make are seen by everyone in the family.'));
  }
  const email = h('input', { type: 'email', placeholder: 'name@gmail.com', autocomplete: 'off', 'data-keep': 'email' });
  const add = () => {
    const e = email.value.trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)) return alert('Enter a valid email address.');
    if (e === (user.email || '').toLowerCase()) return alert('That is your own account.');
    if (isKidEmail(e)) return alert('That is a kid login. Kids get their logins under "Kid logins".');
    setSettings({ members: arrayUnion(e), ownerEmail: user.email || '' });
    email.value = '';
    toast(`${e} can now sign in as a parent`, '👨‍👩‍👧');
  };
  const remove = m => {
    if (!confirm(`Stop sharing with ${m}?`)) return;
    setSettings({ members: arrayRemove(m) });
  };
  return h('section', { class: 'card' },
    h('h2', null, '👨‍👩‍👧 Parents'),
    h('p', { class: 'muted' }, 'Add your partner or other family members by their Gmail address. When they sign ' +
      'in with Google, they see all the kids and can award and spend points.'),
    db.members.length ? h('div', { class: 'list' }, db.members.map(m =>
      h('button', { class: 'list-row', onclick: () => remove(m) }, m, h('span', { class: 'chev' }, '✕'))))
      : h('p', { class: 'muted' }, 'Only you so far.'),
    h('div', { class: 'add-row' }, email, h('button', { class: 'btn', onclick: add }, 'Add')));
}

function kidLoginsSection() {
  return h('section', { class: 'card' },
    h('h2', null, '🔑 Kid logins'),
    h('p', { class: 'muted' }, 'Each kid can log in on their own phone or tablet with a username and password, ' +
      'and see only their own points, goal and history.'),
    db.kids.length ? h('div', { class: 'logins' }, db.kids.map(k => h('div', { class: 'login-row' },
      h('div', { class: 'login-who' },
        h('b', null, `${k.emoji} ${k.name}`),
        h('span', { class: 'muted small' }, k.username ? `Username: ${k.username}` : 'No login yet')),
      k.username ? h('div', { class: 'row' },
        h('button', { class: 'btn small', onclick: () => changePasswordDialog(k) }, 'Password'),
        h('button', {
          class: 'btn small danger',
          onclick: () => {
            if (!confirm(`Remove ${k.name}'s login "${k.username}"? They will be signed out.`)) return;
            removeKidLogin(k);
            toast('Login removed', '🗑️');
          },
        }, 'Remove'))
        : h('button', { class: 'btn small primary', onclick: () => kidLoginDialog(k) }, 'Create login'))))
      : h('p', { class: 'muted' }, 'Add a kid first.'));
}

function accountSection() {
  const who = role === 'kid' ? `Logged in as ${kidLink ? kidLink.username : user.email.replace(KID_DOMAIN, '')}.`
    : `Signed in as ${user.email || user.displayName || 'unknown'}. Your data syncs to every phone where the ` +
      'family signs in.';
  return h('section', { class: 'card' },
    h('h2', null, '👤 Account'),
    h('p', { class: 'muted' }, who),
    h('button', { class: 'btn', onclick: () => { if (confirm('Sign out?')) signOut(auth); } }, 'Sign out'));
}

function renderSettings() {
  if (role === 'kid') {
    const kid = currentKid();
    app.append(
      h('div', { class: 'page-head' }, h('h2', null, kid ? `${kid.emoji} ${kid.name}` : 'Me')),
      accountSection());
    return;
  }

  const listSection = (title, items, label, onEdit, onAdd, addLabel) => h('section', { class: 'card' },
    h('h2', null, title),
    items.length ? h('div', { class: 'list' }, items.map(it =>
      h('button', { class: 'list-row', onclick: () => onEdit(it) }, label(it), h('span', { class: 'chev' }, '›'))))
      : h('p', { class: 'muted' }, 'None yet.'),
    h('button', { class: 'btn', onclick: onAdd }, addLabel));

  const rate = h('input', { type: 'number', inputmode: 'decimal', min: 0.01, step: 'any', class: 'rate-input',
    value: db.rate });
  rate.addEventListener('change', () => {
    const r = Number(rate.value);
    if (r > 0) { setSettings({ rate: r }); toast(`1 point = ₹${r}`, '✅'); } else rate.value = db.rate;
  });

  const fileInput = h('input', {
    type: 'file', accept: 'application/json,.json', hidden: true,
    onchange: e => { const f = e.target.files[0]; e.target.value = ''; if (f) importData(f); },
  });

  app.append(
    h('div', { class: 'page-head' }, h('h2', null, 'Settings')),
    listSection('👦👧 Kids', db.kids, k => `${k.emoji} ${k.name}`, k => editKid(k), () => editKid(), '+ Add a kid'),
    kidLoginsSection(),
    themesSection(),
    familySection(),
    h('section', { class: 'card' },
      h('h2', null, '💰 Value of a point'),
      h('label', { class: 'row' }, '1 point = ₹', rate)),
    listSection('⭐ Quick activities', db.activities, a => `${a.name} · ${pts(a.points)}`,
      a => editQuick('activities', a), () => editQuick('activities'), '+ Add activity'),
    accountSection(),
    h('section', { class: 'card' },
      h('h2', null, '💾 Backup file'),
      h('p', { class: 'muted' }, 'Optional: download a copy of everything, or restore from one.'),
      h('div', { class: 'row' },
        h('button', { class: 'btn', onclick: exportData }, 'Download backup'),
        h('button', { class: 'btn', onclick: () => fileInput.click() }, 'Restore from file')),
      fileInput),
    h('section', { class: 'card' },
      h('h2', null, '⚠️ Erase everything'),
      h('button', {
        class: 'btn danger',
        onclick: () => {
          if (!confirm('Erase all kids, points, history and kid logins? This cannot be undone.')) return;
          replaceAll({ rate: 10, kids: [], tx: [], themes: [], ...defaultItems() });
          deleteRecordings();
          location.hash = '#/';
        },
      }, 'Erase all data')));
}

// ---------- routing

let lastRoute = null;
// ---------- learning activities (the activities themselves live in learn/)

const DRILLS = LEARN.filter(a => a.kind !== 'daily');
const DAILY = LEARN.filter(a => a.kind === 'daily');
const kidLevel = (kid, act) => Math.min(act.levels.length - 1, (kid.learn[act.id] || {}).level || 0);
const kidSessions = (kidId, actId) => db.sessions.filter(x => x.kidId === kidId && (!actId || x.activity === actId));
const daysAgo = n => { const d = new Date(); d.setDate(d.getDate() - n); return localIso(d); };
const practicedToday = kidId => kidSessions(kidId).some(x => x.date === today());

// Days in a row with at least one round of any activity, counting today or, if not yet, from yesterday.
function streak(kidId) {
  const days = new Set(kidSessions(kidId).map(x => x.date));
  let i = days.has(today()) ? 0 : 1;
  let n = 0;
  while (days.has(daysAgo(i))) { n++; i++; }
  return n;
}

const hintKey = (kid, act) => `ewyl-hints-${kid.id}-${act.id}`;
const hintsOn = (kid, act) => {
  const v = localStorage.getItem(hintKey(kid, act));
  return v ? v === 'on' : kidLevel(kid, act) <= (act.hintsUpTo ?? -1);
};
const soundOn = () => localStorage.getItem('ewyl-sound') !== 'off';

let audioCtx;
function unlockAudio() {
  if (!soundOn()) return;
  try {
    audioCtx ||= new (window.AudioContext || window.webkitAudioContext)();
    audioCtx.resume();
  } catch { /* no sound on this device */ }
}
function playNote(m) {
  if (!soundOn()) return;
  try {
    audioCtx ||= new (window.AudioContext || window.webkitAudioContext)();
    if (audioCtx.state === 'suspended') audioCtx.resume();
    const t = audioCtx.currentTime;
    const osc = audioCtx.createOscillator();
    const gain = audioCtx.createGain();
    osc.type = 'triangle';
    osc.frequency.value = 440 * 2 ** ((m - 69) / 12);
    gain.gain.setValueAtTime(0.0001, t);
    gain.gain.exponentialRampToValueAtTime(0.35, t + 0.01);
    gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.9);
    osc.connect(gain).connect(audioCtx.destination);
    osc.start(t);
    osc.stop(t + 0.95);
  } catch { /* no sound on this device */ }
}

function setLevel(kid, act, level) {
  patch('kids', kid.id, { learn: { [act.id]: { level } } });
  toast(`${kid.name}: ${act.name}, level ${level + 1}`, act.icon);
}

const stat = (label, value) => h('div', { class: 'learn-stat' }, h('b', null, value), h('small', null, label));

function learnCard(kid, act) {
  const lvl = kidLevel(kid, act);
  const list = kidSessions(kid.id, act.id);
  const best = list.filter(x => x.level === lvl).reduce((m, x) => Math.max(m, x.correct), 0);
  const week = list.filter(x => x.date >= daysAgo(6)).length;
  const level = isParent()
    ? field(`Level for ${kid.name}`, h('select', { onchange: e => setLevel(kid, act, Number(e.target.value)) },
      act.levels.map((name, i) => {
        const o = h('option', { value: i }, `${i + 1}. ${name}`);
        o.selected = i === lvl;
        return o;
      })))
    : h('p', { class: 'small' }, h('b', null, `Level ${lvl + 1}: `), act.levels[lvl]);
  return h('section', { class: 'card learn-card' },
    h('div', { class: 'learn-top' },
      h('span', { class: 'learn-icon' }, act.icon),
      h('div', null, h('h2', null, act.name), h('p', { class: 'muted small' }, act.blurb))),
    h('div', { class: 'learn-stats' },
      stat('Today', list.filter(x => x.date === today()).length),
      stat('This week', week),
      stat(`Best (level ${lvl + 1})`, best)),
    level,
    h('p', { class: 'muted small' }, `${act.seconds} seconds a round. ${act.pointsText}`),
    h('a', { class: 'btn primary wide', href: `#/learn/${act.id}` }, role === 'kid' ? 'Start ▶' : 'Try it ▶'));
}

function renderLearn(id) {
  const kid = currentKid();
  if (!kid) return renderNoKids();
  const act = id && learnById(id);
  if (act) return act.kind === 'daily' ? renderCollection(kid, act) : renderDrill(kid, act);
  const mine = role === 'kid';
  const st = streak(kid.id);
  app.append(
    h('section', { class: 'card learn-head' },
      h('h2', null, mine ? '🎓 Learn and earn' : `🎓 ${kid.name}'s learning`),
      h('p', { class: 'muted small' }, st
        ? `🔥 ${st}-day streak${practicedToday(kid.id) ? '' : mine ? '. Practice today to keep it going!' : ' (not practiced yet today)'}`
        : mine ? 'Practice every day to build a 🔥 streak.' : `${kid.name} has no practice streak yet.`),
      !mine && h('p', { class: 'muted small' }, 'Rounds a kid finishes are sent to you for approval, like tasks.')),
    nuggetsCard(kid),
    collectionsCard(kid),
    DRILLS.map(a => learnCard(kid, a)),
    !mine && recentSessions(kid));
}

function recentSessions(kid) {
  const list = kidSessions(kid.id).slice(0, 10);
  if (!list.length) return null;
  return h('section', { class: 'card' },
    h('h2', null, 'Recent rounds'),
    h('div', { class: 'req-list' }, list.map(x => {
      const act = learnById(x.activity);
      return h('div', { class: 'req' },
        h('span', { class: 'req-main' },
          h('b', null, `${act ? act.icon + ' ' + act.name : x.activity}`),
          h('small', { class: 'muted' }, `${fmtDate(x.date)} · level ${x.level + 1} · ${x.correct} right, ${x.wrong} wrong`)),
        h('span', { class: 'tx-pts earn' }, '+' + pts(x.points)));
    })));
}

// Kid's Home: a nudge to practice, with their streak.
function learnNudge(kid) {
  if (!DRILLS.length) return null;
  const done = practicedToday(kid.id);
  const st = streak(kid.id);
  return h('section', { class: 'card learn-nudge' + (done ? ' done' : '') },
    h('h2', null, done ? `🔥 ${st}-day streak! Nice work today.` : st ? `🔥 Keep your ${st}-day streak going!` : '🎓 Practice time!'),
    h('p', { class: 'muted small' }, done ? 'Another round earns more points.' : 'A one-minute round earns points.'),
    h('div', { class: 'learn-go' }, DRILLS.map(a =>
      h('a', { class: 'btn primary', href: `#/learn/${a.id}` }, `${a.icon} ${a.name}`))));
}

// ---------- daily nuggets: one science fact, word, history story and joke a day

// Item lists load on first use; the page redraws when they arrive.
const learnMods = {};
function itemsOf(act) {
  const m = learnMods[act.id];
  if (m) return m.ITEMS || [];
  if (m === undefined) {
    learnMods[act.id] = null;
    act.load().then(mod => { learnMods[act.id] = mod; render(); })
      .catch(e => { console.warn('Could not load', act.id, e); delete learnMods[act.id]; });
  }
  return null;
}

function hashStr(str) {
  let x = 2166136261;
  for (const c of str) x = Math.imul(x ^ c.codePointAt(0), 16777619);
  return x >>> 0;
}
// The same order every time for a given seed (mulberry32), so every device shows a kid the same item.
function seededShuffle(list, seedStr) {
  let seed = hashStr(seedStr);
  const rnd = () => {
    seed = (seed + 0x6D2B79F5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const a = [...list];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}
const dayNumber = () => Math.floor(Date.parse(today() + 'T00:00:00Z') / DAY);

// Rounds: one set of nuggets a day, and after finishing a set a kid can ask for more, up to MAX_ROUNDS.
const MAX_ROUNDS = 5;
const roundsKey = kid => `ewyl-rounds-${kid.id}-${today()}`;
const answeredToday = (kid, act) => kidSessions(kid.id, act.id).filter(x => x.date === today())
  .sort((a, b) => a.created - b.created);
function roundsToday(kid) {
  const asked = Number(localStorage.getItem(roundsKey(kid))) || 1;
  const done = Math.max(0, ...DAILY.filter(a => !a.joke).map(a => answeredToday(kid, a).length));
  return Math.min(MAX_ROUNDS, Math.max(1, asked, done));
}

// The nugget for one of today's rounds. Each kid goes through the list in their own shuffled order, never
// repeating until they have seen everything; then the one seen longest ago comes back first.
function nuggetFor(kid, act, items, round) {
  const todays = answeredToday(kid, act);
  const done = todays[round];
  const answered = done && items.find(i => i.id === done.item);
  if (answered) return { item: answered, done };
  const last = new Map();
  for (const x of kidSessions(kid.id, act.id)) last.set(x.item, Math.max(last.get(x.item) || 0, x.created));
  const order = seededShuffle(items, kid.id + '/' + act.id);
  const fresh = order.find(i => !last.has(i.id));
  return { item: fresh || [...order].sort((a, b) => last.get(a.id) - last.get(b.id))[0], done: null };
}

const triedToday = new Map();  // a parent trying the questions: nothing is saved
const revealed = new Set();    // jokes whose punchline is showing

function celebrate() {
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const box = h('div', { class: 'confetti', 'aria-hidden': 'true' });
  const bits = ['🎉', '⭐', '✨', '🌟', '🎊'];
  for (let i = 0; i < 26; i++) {
    box.append(h('span', {
      style: `left:${Math.random() * 100}%;animation-delay:${(Math.random() * 0.4).toFixed(2)}s;` +
        `animation-duration:${(1.2 + Math.random()).toFixed(2)}s`,
    }, bits[i % bits.length]));
  }
  document.body.append(box);
  setTimeout(() => box.remove(), 2800);
}

function answerNugget(kid, act, item, choice) {
  const right = choice === item.answer;
  if (right) celebrate();
  if (role !== 'kid') {
    triedToday.set(`${kid.id}/${act.id}/${item.id}`, choice);
    render();
    return;
  }
  const points = act.points({ correct: right ? 1 : 0 });
  const now = Date.now();
  runBatch([
    b => b.set(itemRef('sessions', uid()), {
      kidId: kid.id, activity: act.id, level: choice, correct: right ? 1 : 0, wrong: right ? 0 : 1,
      points, seconds: 0, item: item.id, date: today(), created: now,
    }),
    ...(points > 0 ? [b => b.set(itemRef('requests', uid()), {
      kidId: kid.id, label: `${act.icon} ${act.name}: ${right ? 'right answer' : 'answered'}`.slice(0, 80), points,
      note: ((item.title ? `${item.title}: ` : '') + item.q).slice(0, 200), date: today(), status: 'pending', created: now,
    })] : []),
  ]);
}

function nuggetBlock(kid, act, rounds) {
  const items = itemsOf(act);
  const head = h('div', { class: 'nugget-head' }, h('span', null, `${act.icon} ${act.name}`));
  if (!items) return h('div', { class: 'nugget' }, head, h('p', { class: 'muted small' }, 'Loading…'));
  if (!items.length) return null;
  const mine = role === 'kid';

  if (act.joke) {
    const order = seededShuffle(items, kid.id + '/' + act.id);
    const item = order[(dayNumber() * MAX_ROUNDS + rounds - 1) % order.length];
    const key = `${kid.id}/${item.id}/${today()}`;
    const shown = revealed.has(key);
    return h('div', { class: 'nugget joke' }, head,
      h('p', { class: 'joke-setup' }, item.setup),
      shown ? h('p', { class: 'joke-punch' }, item.punch)
        : h('button', { class: 'btn small', onclick: () => { revealed.add(key); render(); } }, 'Tell me! 😄'),
      mine && h('button', { class: 'btn small ghost', onclick: () => sendJokeDialog(kid) }, '✉️ Send a parent your own joke'));
  }

  // Show this round's nugget: the next one if not answered yet, otherwise the latest answer.
  const round = Math.min(answeredToday(kid, act).length, rounds - 1);
  const { item, done } = nuggetFor(kid, act, items, round);
  const picked = done ? done.level : triedToday.get(`${kid.id}/${act.id}/${item.id}`);
  const answered = picked !== undefined;
  const right = answered && picked === item.answer;
  head.append(answered && h('span', { class: 'nugget-done' }, right ? '✅' : '☑️'));
  const earned = answered && mine ? act.points({ correct: right ? 1 : 0 }) : 0;
  const showText = !act.askFirst || answered;
  return h('div', { class: 'nugget' + (answered ? ' answered' : '') }, head,
    h('div', { class: 'nugget-body' },
      // The item's own emoji can give the answer away (🐘 for "enormous"), so it waits until after answering.
      h('span', { class: 'nugget-emoji' }, act.askFirst && !answered ? '🤔' : item.emoji),
      h('div', null,
        item.title && h('b', { class: 'nugget-title' }, item.title),
        act.askFirst ? h('p', { class: 'nugget-q first' }, item.q) : h('p', null, item.text))),
    !act.askFirst && h('p', { class: 'nugget-q' }, item.q),
    act.askFirst && !answered && h('p', { class: 'nugget-hint' },
      '🔎 Not sure? Look it up in a book, search online or ask someone, then pick your answer. You get one try!'),
    h('div', { class: 'nugget-choices' }, item.choices.map((c, i) => h('button', {
      type: 'button',
      class: 'btn choice' + (answered && i === item.answer ? ' right' : '') + (answered && i === picked && !right ? ' wrong' : ''),
      disabled: answered,
      onclick: () => answerNugget(kid, act, item, i),
    }, c))),
    act.askFirst && showText && h('p', { class: 'nugget-explain' }, item.text),
    answered && h('p', { class: 'nugget-result' },
      right ? '🎉 Right!' : `Good try! The answer is: ${item.choices[item.answer]}.`,
      earned ? ` +${pts(earned)} sent to a parent.` : ''));
}

// For kids on Home, and for everyone on the Learn page.
function nuggetsCard(kid) {
  if (!DAILY.length) return null;
  const mine = role === 'kid';
  const rounds = roundsToday(kid);
  const quiz = DAILY.filter(a => !a.joke);
  const doneN = quiz.filter(a => answeredToday(kid, a).length >= rounds).length;
  const all = doneN === quiz.length;
  const more = () => {
    localStorage.setItem(roundsKey(kid), String(rounds + 1));
    render();
  };
  return h('section', { class: 'card nuggets' + (all ? ' all-done' : '') },
    h('div', { class: 'card-head' },
      h('h2', null, rounds > 1 ? `🌟 Today's nuggets: round ${rounds}` : "🌟 Today's nuggets"),
      quiz.length > 0 && h('span', { class: 'nugget-count' }, all ? '🏅 All done!' : `${doneN} of ${quiz.length} done`)),
    !mine && h('p', { class: 'muted small' }, `What ${kid.name} sees now. Your answers here aren't saved.`),
    DAILY.map(a => nuggetBlock(kid, a, rounds)),
    mine && all && quiz.length > 0 && (rounds < MAX_ROUNDS
      ? h('div', { class: 'nugget-more' },
        h('p', null, 'Hungry for more? 🧠'),
        h('button', { class: 'btn primary', onclick: more }, `➕ More nuggets (${MAX_ROUNDS - rounds} more today)`))
      : h('p', { class: 'nugget-more muted' }, "🏆 You did every round today! New nuggets come tomorrow.")));
}

function collectionsCard(kid) {
  const quiz = DAILY.filter(a => !a.joke);
  if (!quiz.length) return null;
  return h('section', { class: 'card' },
    h('h2', null, role === 'kid' ? '📚 My collection' : `📚 ${kid.name}'s collection`),
    h('div', { class: 'collection-links' }, quiz.map(a => {
      const n = new Set(kidSessions(kid.id, a.id).map(x => x.item)).size;
      return h('a', { class: 'btn', href: `#/learn/${a.id}` }, `${a.icon} ${a.collection || a.name} (${n})`);
    })));
}

// Everything a kid has learned from one kind of nugget, newest first.
function renderCollection(kid, act) {
  const items = itemsOf(act);
  const seen = [];
  const ids = new Set();
  for (const x of kidSessions(kid.id, act.id)) {
    if (ids.has(x.item)) continue;
    ids.add(x.item);
    const it = items && items.find(i => i.id === x.item);
    if (it) seen.push({ it, x });
  }
  app.append(h('section', { class: 'card' },
    h('div', { class: 'card-head' },
      h('h2', null, `${act.icon} ${act.collection || act.name}`),
      h('a', { class: 'link', href: '#/learn' }, '← Learn')),
    !items ? h('p', { class: 'muted' }, 'Loading…')
      : seen.length ? h('div', { class: 'collection' }, seen.map(({ it, x }) => h('div', { class: 'collected' },
        h('span', { class: 'nugget-emoji' }, it.emoji),
        h('div', null,
          it.title && h('b', { class: 'nugget-title' }, it.title),
          h('p', null, it.text),
          h('small', { class: 'muted' }, `${fmtDate(x.date)} · ${x.correct ? '✅ answered right' : 'answered'}`)))))
        : h('p', { class: 'muted' }, 'Nothing yet. Answer today\'s question on Home to start your collection!')));
}

function sendJokeDialog(kid) {
  const joke = h('textarea', { maxlength: 200, rows: 3, required: true, placeholder: 'Why did the… ?' });
  openDialog({
    title: '😂 Send a joke',
    body: [
      h('p', { class: 'muted' }, 'Make a parent laugh! They might give you points for a good one.'),
      field('Your joke', joke),
    ],
    submit: 'Send ✉️',
    onSubmit: () => {
      const text = joke.value.trim();
      if (!text) return 'Write your joke first.';
      put('requests', {
        id: uid(), kidId: kid.id, label: '😂 A joke for you', points: 0, note: text,
        date: today(), status: 'pending', created: Date.now(),
      });
      toast('Joke sent! 😂', '✉️');
    },
  });
}

// The practice screen stays the same element across redraws, so data updates don't interrupt a round.
let drill = null;
function stopDrill() {
  if (drill) drill.stop();
  drill = null;
}

function renderDrill(kid, act) {
  const route = location.hash.slice(1);
  if (drill && drill.route === route && drill.kidId === kid.id) {
    app.append(drill.el);
    return;
  }
  stopDrill();
  const el = h('section', { class: 'card drill' });
  const me = { route, kidId: kid.id, el, stop: () => {} };
  drill = me;
  app.append(el);
  const level = kidLevel(kid, act);
  const mine = role === 'kid';
  const modP = act.load();
  modP.catch(() => {}); // reported when Start is pressed

  function ready() {
    me.stop = () => {};
    const hints = h('input', { type: 'checkbox' });
    hints.checked = hintsOn(kid, act);
    hints.addEventListener('change', () => localStorage.setItem(hintKey(kid, act), hints.checked ? 'on' : 'off'));
    const sound = h('input', { type: 'checkbox' });
    sound.checked = soundOn();
    sound.addEventListener('change', () => localStorage.setItem('ewyl-sound', sound.checked ? 'on' : 'off'));
    const err = h('p', { class: 'error', hidden: true });
    el.replaceChildren(
      h('h2', null, `${act.icon} ${act.name}`),
      h('p', null, h('b', null, `Level ${level + 1}: `), act.levels[level]),
      h('p', { class: 'muted' }, `You have ${act.seconds} seconds. Get as many right as you can!`),
      h('p', { class: 'muted small' }, act.pointsText),
      !mine && h('p', { class: 'muted small' }, `Parents can try it; only ${kid.name}'s own rounds are saved.`),
      act.hintLabel && h('label', { class: 'check solo' }, hints, act.hintLabel),
      h('label', { class: 'check solo' }, sound, 'Sound'),
      err,
      h('div', { class: 'drill-actions' },
        h('a', { class: 'btn', href: '#/learn' }, 'Back'),
        h('button', {
          class: 'btn primary', onclick: async () => {
            unlockAudio(); // browsers only allow sound that starts from a tap
            try {
              run(await modP, hints.checked);
            } catch (e) {
              console.error(e);
              err.textContent = 'Could not load this activity. Check your internet connection and try again.';
              err.hidden = false;
            }
          },
        }, 'Start ▶')));
  }

  function run(mod, hints) {
    let correct = 0;
    let wrong = 0;
    const started = Date.now();
    const ms = act.seconds * 1000;
    const time = h('span', { class: 'drill-time' });
    const right = h('span', { class: 'drill-right' }, '✅ 0');
    const bad = h('span', { class: 'drill-wrong' }, '❌ 0');
    const fill = h('div', { class: 'bar-fill' });
    const area = h('div', { class: 'drill-area' });
    el.replaceChildren(
      h('div', { class: 'drill-bar' }, time, right, bad,
        h('button', { class: 'btn small', onclick: () => { if (confirm('Stop this round? It won\'t count.')) quit(); } }, 'Stop')),
      h('div', { class: 'bar' }, fill),
      area);
    const stopMod = mod.start(area, {
      level, hints, h, play: playNote,
      right: () => { correct++; right.textContent = '✅ ' + correct; },
      wrong: () => { wrong++; bad.textContent = '❌ ' + wrong; },
    }) || (() => {});
    const tick = () => {
      const left = Math.max(0, ms - (Date.now() - started));
      time.textContent = `⏱ ${Math.ceil(left / 1000)}s`;
      fill.style.width = `${(left / ms) * 100}%`;
      if (!left) finish();
    };
    const iv = setInterval(tick, 200);
    tick();
    const end = () => { clearInterval(iv); stopMod(); };
    me.stop = end;
    function quit() { end(); ready(); }
    function finish() {
      end();
      const points = act.points({ correct, wrong });
      const total = correct + wrong;
      const acc = total ? Math.round((correct / total) * 100) : 0;
      let sent = '';
      if (mine && total > 0) {
        const now = Date.now();
        const sessionId = uid();
        runBatch([
          b => b.set(itemRef('sessions', sessionId), {
            kidId: kid.id, activity: act.id, level, correct, wrong, points, seconds: act.seconds, date: today(), created: now,
          }),
          ...(points > 0 ? [b => b.set(itemRef('requests', uid()), {
            kidId: kid.id, label: `${act.icon} ${act.name}`.slice(0, 80), points,
            note: `Level ${level + 1} · ${correct} right, ${wrong} wrong`, date: today(), status: 'pending', created: now,
          })] : []),
        ]);
        sent = points > 0 ? `Sent to a parent for ${pts(points)}. 🙋` : 'Get at least one right to earn a point.';
      }
      const moveUp = acc >= 90 && correct >= 25 && level < act.levels.length - 1;
      if (correct >= 20 || moveUp) celebrate();
      el.replaceChildren(
        h('h2', null, correct >= 20 ? '🎉 Great round!' : correct >= 10 ? '👏 Well done!' : '💪 Keep practicing!'),
        h('div', { class: 'learn-stats big' }, stat('Right', correct), stat('Wrong', wrong), stat('Accuracy', acc + '%')),
        mine && h('p', { class: 'drill-points' }, points > 0 ? `+${pts(points)}` : ''),
        sent && h('p', { class: 'muted' }, sent),
        moveUp && h('p', { class: 'goal-done' }, mine
          ? `You're ready for level ${level + 2}! Ask a parent to move you up. 🚀`
          : `Ready for level ${level + 2}? You can change the level on the Learn page.`),
        h('div', { class: 'drill-actions' },
          h('a', { class: 'btn', href: '#/learn' }, 'Done'),
          h('button', { class: 'btn primary', onclick: ready }, 'Go again ▶')));
    }
  }

  ready();
}

function render() {
  const route = location.hash.slice(1) || '/';
  if (drill && drill.route !== route) stopDrill();
  const [, page, id] = route.split('/');
  if (page === 'kid') { // old links: #/kid/{id}
    if (id) selectedKidId = decodeURIComponent(id);
    location.replace('#/');
    return;
  }
  const tab = ['rewards', 'learn', 'history', 'settings'].includes(page) ? page : 'home';

  // Redraws replace the page, so keep what is being typed and where the cursor is.
  const sameRoute = route === lastRoute;
  const kept = {};
  let focus = null;
  if (sameRoute) {
    for (const el of app.querySelectorAll('[data-keep]')) kept[el.dataset.keep] = el.value;
    const a = document.activeElement;
    if (a && a.dataset && a.dataset.keep && app.contains(a)) {
      focus = { key: a.dataset.keep, start: a.selectionStart, end: a.selectionEnd };
    }
  } else {
    window.scrollTo(0, 0);
    lastRoute = route;
  }

  app.replaceChildren();
  updateChrome(tab);
  const loading = user === undefined || (user && !ready);
  // Tells the stylesheet which page this is, for the wide-screen layouts.
  app.className = !configured || loading ? 'page-message' : !user ? 'page-signin' : 'page-' + tab;
  if (!configured) return renderSetup();
  if (loading) return renderMessage(h('p', { class: 'muted' }, 'Loading…'));
  if (!user) return renderSignIn();
  if (tab === 'rewards') renderRewards();
  else if (tab === 'learn') renderLearn(id && decodeURIComponent(id));
  else if (tab === 'history') renderHistory();
  else if (tab === 'settings') renderSettings();
  else renderHome();

  for (const el of app.querySelectorAll('[data-keep]')) {
    if (el.dataset.keep in kept) el.value = kept[el.dataset.keep];
  }
  if (focus) {
    const el = app.querySelector(`[data-keep="${focus.key}"]`);
    if (el) {
      el.focus();
      try { el.setSelectionRange(focus.start, focus.end); } catch { /* not a text input */ }
    }
  }
}

window.addEventListener('hashchange', render);

if (configured) onAuthStateChanged(auth, onUser);
render();

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('sw.js').catch(e => console.warn('Service worker not registered', e));
}
