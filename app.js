{
const $ = s => document.querySelector(s);
const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const COLORS = [
  ['rot', '#e5323e'], ['blau', '#2f7fe0'], ['gelb', '#ffcf26'], ['grün', '#2f9e4f'], ['pink', '#f25fa9'],
  ['lila', '#8a4bd0'], ['türkis', '#2bb8a8'], ['weiß', '#ffffff'], ['schwarz', '#16121f'], ['grau', '#9a9aa8'],
];
const CODE_CHARS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const MAX_ANSWER = 400;

/* ---------- Speicher (überlebt Neuladen und Display-Sperre) ---------- */
const demo = window.name.startsWith('demo:') ? window.name.slice(5) : '';
const store = {
  get(k) { try { return JSON.parse(localStorage.getItem('flunker:' + demo + k)); } catch { return null; } },
  set(k, v) { try { localStorage.setItem('flunker:' + demo + k, JSON.stringify(v)); } catch { /* privater Modus */ } },
};

/* ---------- Zustand ---------- */
let code = '', isTable = false, net = null, online = false, session = 0, everOnline = false;
let me = null;                       // eigene Spieler-ID
let state = null;                    // gemeinsamer Spielstand
let players = {}, answers = {};      // Dokumente der Spieler
let skew = {};                       // Uhren-Unterschied zu den anderen Handys
let draft = { round: 0, text: '' };  // eigener Entwurf
let truth = { round: 0, text: '' };  // richtige Antwort, nur beim Vorleser
let delivered = 0;                   // Version der eigenen Antwort, die sicher angekommen ist
let editing = false, picked = null, showTexts = true, buzzed = '', heartbeat = 0;

const newer = (a, b) => !b || a.v > b.v || (a.v === b.v && String(a.by) > String(b.by));
const randomId = n => Array.from(crypto.getRandomValues(new Uint8Array(n)), b => CODE_CHARS[b % CODE_CHARS.length]).join('');
const prettyCode = c => c.slice(0, 4) + '-' + c.slice(4);
const roomUrl = table => location.href.split('#')[0] + '#' + code + (table ? '-tisch' : '');

/* ---------- Abgeleitetes ---------- */
// Sitzordnung: gespeicherte Reihenfolge, neue Leute kommen ans Ende.
function seats() {
  const active = Object.keys(players).filter(id => !players[id].left && !state?.removed?.[id]);
  const known = (state?.seats || []).filter(id => active.includes(id));
  const rest = active.filter(id => !known.includes(id)).sort((a, b) => players[a].joined - players[b].joined || (a < b ? -1 : 1));
  return [...known, ...rest];
}
const reader = () => { const s = seats(); return s.includes(state.reader) ? state.reader : s[0]; };
const nextReader = () => { const s = seats(); return s[(s.indexOf(reader()) + 1) % s.length]; };
const amReader = () => !isTable && me === reader();
const answerOf = id => { const a = answers[id]; return a && state && a.round === state.round && a.text ? a : null; };
const writers = () => seats().filter(id => id !== reader());
const nameOf = id => players[id]?.name || 'Jemand';
const myClock = () => skew[state.by] || 0;
function secondsLeft() {
  const t = state?.timer;
  if (!t) return state?.duration || 120;
  const ms = t.endsAt ? t.endsAt + myClock() - Date.now() : t.left;
  return Math.max(0, Math.ceil(ms / 1000));
}
const mmss = s => Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
const minutes = s => (s / 60).toLocaleString('de-DE') + (s === 60 ? ' Minute' : ' Minuten');

/* ---------- Senden und Empfangen ---------- */
const send = (name, body, retain) => net?.send(name, { ...body, _t: Date.now(), _f: me || 'tisch' }, retain);

function setState(patch) {
  // Läuft der Timer nach der Uhr eines anderen Handys, wird er auf die eigene umgerechnet.
  let timer = state?.timer;
  if (timer?.endsAt && state.by !== me) timer = { ...timer, endsAt: timer.endsAt + myClock() };
  state = { ...state, timer, ...patch, v: (state?.v || 0) + 1, by: me };
  save(); send('state', state); render();
}
function setPlayer(patch) {
  players[me] = { ...players[me], ...patch, v: (players[me]?.v || 0) + 1 };
  save(); send('p/' + me, players[me]); render();
}
function setAnswer(text) {
  answers[me] = { round: state.round, text, v: (answers[me]?.v || 0) + 1 };
  save(); send('a/' + me, answers[me]); render();
}
function save() { store.set('room:' + code, { me, state, players, answers, draft, truth, at: Date.now() }); }

function announce() { // eigenen Stand (erneut) verschicken
  if (state) send('state', state);
  if (me && players[me]) send('p/' + me, players[me]);
  if (me && answers[me]) send('a/' + me, answers[me]);
}

function receive(name, body, retained) {
  if (!body || typeof body !== 'object') return;
  const { _t, _f, ...doc } = body;
  if (!retained && _f !== me && typeof _t === 'number') {
    const d = Date.now() - _t;
    skew[_f] = _f in skew ? Math.min(skew[_f], d) : d;
  }
  if (name === 'hello') { if (_f !== me) setTimeout(announce, Math.random() * 400); return; }
  if (typeof doc.v !== 'number') return;
  const [kind, id] = name.split('/');
  if (kind === 'state') { if (newer(doc, state)) state = doc; else return; }
  else if (!/^[A-Z0-9]{4,16}$/.test(id || '')) return;
  else if (kind === 'p') { if (newer(doc, players[id])) players[id] = doc; else return; }
  else if (kind === 'a') {
    if (id === me && doc.v === answers[me]?.v) delivered = doc.v;
    else if (newer(doc, answers[id])) answers[id] = doc; else return;
  } else return;
  save();
  if (kind === 'p') settleColor();
  render();
}
// Zwei haben gleichzeitig dieselbe Figur gewählt: Wer später kam, bekommt eine freie.
function settleColor() {
  const mine = players[me]; if (!mine || mine.left) return;
  const first = seats().some(id => id !== me && players[id].color === mine.color && (players[id].joined < mine.joined || (players[id].joined === mine.joined && id < me)));
  if (first && seats().length <= COLORS.length) { setPlayer({ color: freeColor() }); toast(`Deine Figur war schon vergeben. Du bist jetzt ${COLORS[players[me].color][0]}.`); }
}

async function enter(c, table = false) {
  net?.close(); net = null;
  const mine = ++session;
  code = c; isTable = table; online = false; everOnline = false; skew = {}; delivered = 0; editing = false; picked = null;
  const old = store.get('room:' + c) || {};
  me = table ? null : old.me || null; state = old.state || null;
  players = old.players || {}; answers = old.answers || {};
  draft = old.draft || { round: 0, text: '' }; truth = old.truth || { round: 0, text: '' };
  store.set('last', { code, at: Date.now() });
  const hash = '#' + c + (table ? '-tisch' : '');
  if (!demo && location.hash !== hash) history.replaceState(null, '', hash);
  render();
  try {
    const n = await connectRoom(c, {
      onMessage: (...a) => mine === session && receive(...a),
      onStatus: s => { if (mine === session && s !== online) { online = s; render(); } },
      onReady: () => { if (mine !== session) return; everOnline = true; const go = () => net ? (send('hello', {}, false), announce()) : setTimeout(go, 20); go(); render(); },
    });
    if (mine !== session) n.close(); else net = n;
  } catch (e) { console.error(e); toast('Verbindung nicht möglich. Bitte Seite neu laden.'); }
}

function createRoom() {
  const c = randomId(8);
  me = null;
  enter(c);
  me = randomId(8);
  state = { v: 1, by: me, phase: 'lobby', round: 0, nr: 0, duration: store.get('duration') || 120, seats: [], removed: {}, reader: null, timer: null, list: [] };
  save(); render();
}
function leaveRoom() {
  if (me && players[me]) setPlayer({ left: true });
  setTimeout(() => { net?.close(); net = null; session++; code = ''; state = null; me = null; store.set('last', null); history.replaceState(null, '', location.href.split('#')[0]); render(); }, 250);
}

/* ---------- Spielzüge ---------- */
function shuffle(a) {
  for (let i = a.length - 1; i > 0; i--) { const j = crypto.getRandomValues(new Uint32Array(1))[0] % (i + 1); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
}
const beginRound = (readerId, extra = {}) => setState({
  phase: 'prep', round: state.round + 1, nr: state.nr + 1, reader: readerId, seats: seats(), timer: null, list: [], ...extra,
});
function collect() {
  const right = truth.round === state.round ? truth.text.trim() : '';
  if (!right) { toast('Tippe zuerst die richtige Antwort von der Karte ein.'); $('#truth')?.focus(); return; }
  const list = writers().filter(answerOf).map(id => ({ text: answerOf(id).text, who: [id], ok: false }));
  list.push({ text: right, who: [], ok: true });
  setState({ phase: 'read', timer: null, list: shuffle(list) });
  scrollTo(0, 0);
}

const actions = {
  create: createRoom,
  resume: () => enter(store.get('last').code),
  leave: () => { closeSheet(); leaveRoom(); },
  menu: () => openSheet('menu'),
  close: closeSheet,
  sheet: d => openSheet(d.v),
  minus: () => setDuration(-30), plus: () => setDuration(30),
  seat: d => {
    if (!picked) picked = d.v;
    else if (picked === d.v) picked = null;
    else {
      const s = seats(), i = s.indexOf(picked), j = s.indexOf(d.v);
      if (i >= 0 && j >= 0) { [s[i], s[j]] = [s[j], s[i]]; }
      picked = null; setState({ seats: s });
    }
    render(); refreshSheet();
  },
  first: d => setState({ reader: d.v }),
  start: () => beginRound(reader()),
  timer: () => setState({ phase: 'write', timer: { endsAt: Date.now() + state.duration * 1000 } }),
  pause: () => setState({ timer: state.timer.endsAt ? { left: secondsLeft() * 1000 } : { endsAt: Date.now() + state.timer.left } }),
  more: () => { const ms = secondsLeft() * 1000 + 30000; setState({ timer: state.timer.endsAt ? { endsAt: Date.now() + ms } : { left: ms } }); },
  collect,
  reopen: () => setState({ phase: 'write', timer: { left: 0 }, list: [] }),
  reveal: () => { setState({ phase: 'reveal' }); scrollTo(0, 0); },
  next: () => beginRound(nextReader()),
  submit: () => {
    const text = $('#answer').value.trim();
    if (!text) { toast('Da steht noch nichts.'); return; }
    editing = false; setAnswer(text);
  },
  change: () => { editing = true; render(); $('#answer')?.focus(); },
  takeover: () => { closeSheet(); setState({ reader: me }); },
  newgame: () => { closeSheet(); setState({ phase: 'lobby', round: state.round + 1, nr: 0, timer: null, list: [], seats: seats(), reader: nextReader() }); },
  remove: d => { setState({ removed: { ...state.removed, [d.v]: true } }); refreshSheet(); },
  edit: d => openSheet('edit', +d.v),
  saveedit: d => {
    const text = $('#edittext').value.trim(); if (!text) return;
    setState({ list: state.list.map((a, i) => i === +d.v ? { ...a, text } : a) }); closeSheet();
  },
  merge: d => {
    const from = +d.v, to = +d.w, a = state.list[from], b = state.list[to];
    const joined = { text: b.ok ? b.text : $('#edittext').value.trim() || a.text, who: [...a.who, ...b.who], ok: a.ok || b.ok };
    if (a.ok) joined.text = a.text;
    setState({ list: state.list.map((x, i) => i === to ? joined : x).filter((_, i) => i !== from) }); closeSheet();
    toast('Zusammengelegt. Die Buchstaben sind neu verteilt.');
  },
  toggletexts: () => { showTexts = !showTexts; render(); },
  copy: async d => { try { await navigator.clipboard.writeText(roomUrl(d.v === 'table')); toast('Link kopiert.'); } catch { toast('Kopieren geht hier nicht.'); } },
  rename: () => openSheet('rename'),
  astable: () => { closeSheet(); if (me && players[me]) setPlayer({ left: true }); setTimeout(() => enter(code, true), 200); },
};
function setDuration(d) {
  const duration = Math.min(600, Math.max(30, state.duration + d));
  store.set('duration', duration); setState({ duration }); refreshSheet();
}

/* ---------- Bausteine ---------- */
const colorOf = id => COLORS[players[id]?.color] || COLORS[9];
const pawn = (hex, cls = '') => `<svg class="pawn ${cls}" viewBox="0 0 24 34" aria-hidden="true"><path d="M12 1.500a6 6 0 0 1 4 10.500c.6 5 2.500 9.500 5 14.500v3.500a2.500 2.500 0 0 1-2.500 2.500h-13A2.500 2.500 0 0 1 3 30v-3.500C5.500 21.500 7.400 17 8 12a6 6 0 0 1 4-10.500z" fill="${hex}"/></svg>`;
const person = (id, extra = '') => `<span class="person">${pawn(colorOf(id)[1])}<b>${esc(nameOf(id))}</b>${extra}</span>`;
const btn = (act, label, cls = '', v = '') => `<button type="button" class="btn ${cls}" data-act="${act}" data-v="${esc(v)}">${label}</button>`;
function qr(url) {
  const q = qrcode(0, 'M'); q.addData(url); q.make();
  const n = q.getModuleCount(); let d = '';
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) if (q.isDark(y, x)) d += `M${x + 3} ${y + 3}h1v1h-1z`;
  return `<svg class="qr" viewBox="0 0 ${n + 6} ${n + 6}" role="img" aria-label="QR-Code zum Beitreten" shape-rendering="crispEdges"><path fill="#fff" d="M0 0h${n + 6}v${n + 6}H0z"/><path fill="#1c1348" d="${d}"/></svg>`;
}
const invite = () => `<div class="invite">${qr(roomUrl())}<div><h2>Mit der Handykamera scannen</h2><p>Oder diesen Code eintippen:</p><p class="code">${prettyCode(code)}</p>${btn('copy', 'Link kopieren', 'small')}</div></div>`;
function tableMap(interactive = true) {
  const s = seats(), n = s.length;
  if (!n) return '';
  return `<div class="table"><div class="felt"><span>Euer Tisch</span></div>${s.map((id, i) => {
    const a = (i / n) * 2 * Math.PI - Math.PI / 2;
    return `<button type="button" class="seat ${picked === id ? 'picked' : ''}" ${interactive ? '' : 'disabled'} data-act="seat" data-v="${id}" aria-pressed="${picked === id}" style="left:${(50 + 38 * Math.cos(a)).toFixed(1)}%;top:${(50 + 39 * Math.sin(a)).toFixed(1)}%">${pawn(colorOf(id)[1])}<b>${esc(nameOf(id))}</b></button>`;
  }).join('')}</div>`;
}
const duration = () => `<div class="stepper"><button type="button" data-act="minus" aria-label="30 Sekunden weniger">−</button><output>${mmss(state.duration)}<small>Minuten</small></output><button type="button" data-act="plus" aria-label="30 Sekunden mehr">+</button></div>`;
const clock = () => `<div class="clock" data-clock><svg viewBox="0 0 120 120" aria-hidden="true"><circle cx="60" cy="60" r="53"/><circle class="run" cx="60" cy="60" r="53" pathLength="100"/></svg><strong></strong><span></span></div>`;
const doneRow = () => `<ul class="done">${writers().map(id => `<li class="${answerOf(id) ? 'in' : ''}">${pawn(colorOf(id)[1])}<b>${esc(nameOf(id))}</b><i>${answerOf(id) ? 'fertig' : 'schreibt'}</i></li>`).join('')}</ul>`;
const colorPicker = (selected, self) => `<fieldset class="colors"><legend>Deine Spielfigur</legend><div>${COLORS.map(([n, hex], i) => {
  const taken = seats().some(id => id !== self && players[id].color === i);
  return `<label class="${taken ? 'taken' : ''}" title="${n}"><input type="radio" name="color" value="${i}" ${taken ? 'disabled' : ''} ${i === selected ? 'checked' : ''}><span>${pawn(hex)}</span><small>${n}</small></label>`;
}).join('')}</div></fieldset>`;
const freeColor = () => { const used = seats().map(id => players[id].color); const i = COLORS.findIndex((_, k) => !used.includes(k)); return i < 0 ? 9 : i; };

function answerList(withNames, editable) {
  return `<ol class="answers">${state.list.map((a, i) => `<li class="${withNames && a.ok ? 'ok' : ''} c${i % 3}">
    <span class="letter">${LETTERS[i]}</span><div><p>${esc(a.text)}</p>${withNames ? `<div class="who">${a.ok ? '<span class="right">Richtige Antwort</span>' : ''}${a.who.map(id => person(id)).join('')}</div>` : ''}</div>
    ${editable ? `<button type="button" class="pen" data-act="edit" data-v="${i}" aria-label="Antwort ${LETTERS[i]} bearbeiten">Ändern</button>` : ''}</li>`).join('')}</ol>`;
}

/* ---------- Bildschirme: [Schlüssel, Gerüst, Füllung der Slots] ---------- */
function screen() {
  if (!code) return home();
  if (!state) return ['wait', `<section class="center"><h1>Runde wird gesucht</h1><p data-slot="t"></p>${btn('leave', 'Zur Startseite', 'ghost')}</section>`,
    { t: everOnline ? 'Falls nichts passiert: Ist auf einem anderen Handy die Runde noch offen? Stimmt der Code?' : 'Verbindung wird aufgebaut.' }];
  if (!isTable && (!me || !players[me] || players[me].left || state.removed?.[me])) return join();
  if (state.phase === 'lobby') return isTable ? tableLobby() : lobby();
  if (!seats().length) return ['empty', '<section class="center"><h1>Noch niemand da</h1></section>', {}];
  if (isTable) return tableScreen();
  return amReader() ? readerScreen() : playerScreen();
}

function home() {
  const last = store.get('last'), fresh = last && Date.now() - last.at < 2 * 864e5;
  return ['home' + !!fresh, `<section class="home"><div class="poster"><svg class="waves" viewBox="0 0 400 300" preserveAspectRatio="xMidYMid slice" aria-hidden="true">${waves()}</svg>
    <div class="crew">${[4, 1, 2, 6, 0].map(i => pawn(COLORS[i][1])).join('')}</div></div>
    <div class="intro"><h1>Flunkerrunde</h1><p>Die Antwortzettel für euren Spieleabend, nur auf dem Handy. Brett, Karten und Chips bleiben auf dem Tisch.</p>
    ${fresh ? btn('resume', `Zurück in die Runde ${prettyCode(last.code)}`, 'main') : ''}${btn('create', 'Neue Runde eröffnen', fresh ? '' : 'main')}
    <form data-form="code"><label for="code">Oder Code eingeben</label><div class="row"><input id="code" autocomplete="off" autocapitalize="characters" spellcheck="false" maxlength="9" placeholder="ABCD-1234"><button class="btn">Beitreten</button></div></form></div></section>`, {}];
}
function waves() {
  const c = ['#f25fa9', '#3a9fe8', '#b9d92c', '#8a4bd0'];
  return Array.from({ length: 16 }, (_, i) => { const x = i * 34 - 90; return `<path d="M${x} 320C${x + 90} 230 ${x - 60} 170 ${x + 50} 100S${x + 40} 20 ${x + 120} -20" stroke="${c[i % 4]}"/>`; }).join('');
}
function join() {
  const saved = store.get('name') || '';
  return ['join', `<form class="join" data-form="join"><h1>Wer bist du?</h1><p class="lead" data-slot="who"></p>
    <label for="name">Dein Name</label><input id="name" maxlength="16" autocomplete="given-name" value="${esc(demo ? demo : saved)}" placeholder="Name">
    <div data-slot="colors"></div><button class="btn main">Mitspielen</button></form>`,
    { who: seats().length ? 'Schon dabei: ' + seats().map(nameOf).map(esc).join(', ') : 'Du bist die erste Person am Tisch.',
      colors: colorPicker(chosenColor(), null) }];
}
let wantColor = null;
function chosenColor() {
  const taken = seats().some(id => id !== me && players[id].color === wantColor);
  return wantColor === null || taken ? freeColor() : wantColor;
}

function lobby() {
  const s = seats(), r = reader();
  return ['lobby', `<div class="lobby"><section data-slot="invite" class="panel pink"></section>
    <section class="seating"><h2>Wie sitzt ihr?</h2><p data-slot="hint"></p><div data-slot="map"></div></section>
    <section class="settings"><div><h2>Wer liest zuerst vor?</h2><div data-slot="first" class="chips"></div></div>
    <div><h2>Zeit zum Schreiben</h2><div data-slot="dur"></div></div></section></div>
    <footer class="dock" data-slot="go"></footer>`, {
    invite: invite(),
    hint: s.length < 2 ? 'Sobald die anderen da sind, könnt ihr hier die Plätze ordnen.' : picked ? `Tippe an, mit wem ${esc(nameOf(picked))} den Platz tauscht.` : 'Tippe zwei Personen an, um ihre Plätze zu tauschen. Vorgelesen wird im Uhrzeigersinn.',
    map: tableMap(),
    first: s.map(id => `<button type="button" class="chip ${id === r ? 'on' : ''}" aria-pressed="${id === r}" data-act="first" data-v="${id}">${pawn(colorOf(id)[1])}${esc(nameOf(id))}</button>`).join(''),
    dur: duration(),
    go: s.length < 2 ? '<p>Warte auf Mitspieler</p>' : btn('start', `Spiel mit ${s.length} Personen starten`, 'main'),
  }];
}

function readerScreen() {
  const p = state.phase;
  if (p === 'prep' || p === 'write') {
    const missing = writers().filter(id => !answerOf(id)).length;
    return ['reader' + state.round, `<section class="work"><div data-slot="head"></div><div data-slot="clock"></div><div data-slot="ctl" class="ctl"></div>
      <div class="field"><label for="truth">Richtige Antwort von der Karte</label><textarea id="truth" rows="3" maxlength="${MAX_ANSWER}" placeholder="Siehst nur du">${esc(truth.round === state.round ? truth.text : '')}</textarea></div>
      <div data-slot="done"></div></section><footer class="dock" data-slot="go"></footer>`, {
      head: p === 'prep' ? `<h1>Du liest vor</h1><p class="lead">Zieh eine Karte und lies die Frage vor. Wenn alle sie verstanden haben, gibst du das Schreiben frei.</p>` : '',
      clock: p === 'write' ? clock() : '',
      ctl: p === 'write' ? (secondsLeft() > 0 ? btn('pause', state.timer.endsAt ? 'Pause' : 'Weiter', 'small') : '') + btn('more', '+ 30 Sekunden', 'small') : '',
      done: p === 'write' ? doneRow() : '',
      go: p === 'prep' ? btn('timer', `Timer starten (${mmss(state.duration)})`, 'main')
        : btn('collect', missing ? `Antworten ansehen (${missing} ${missing === 1 ? 'fehlt' : 'fehlen'})` : 'Alle fertig: Antworten ansehen', missing ? '' : 'main'),
    }];
  }
  if (p === 'read') return ['read' + state.round, `<section class="work"><h1>Lies vor</h1><p class="lead">Schau erst alles kurz durch. Mit „Ändern“ verbesserst du Tippfehler oder legst fast gleiche Antworten zusammen.</p><div data-slot="list"></div>${btn('reopen', 'Zurück zum Schreiben', 'ghost')}</section><footer class="dock">${btn('reveal', 'Auflösen und Namen zeigen', 'main')}</footer>`,
    { list: answerList(false, true) }];
  return revealScreen();
}
function revealScreen() {
  const mine = amReader();
  return ['reveal' + state.round + mine, `<section class="work"><h1>Aufgelöst</h1><p class="lead">2 Felder für jeden richtigen Tipp, 3 Felder für jeden Chip auf deiner erfundenen Antwort.</p><div data-slot="list"></div></section><footer class="dock" data-slot="go"></footer>`,
    { list: answerList(true, false), go: mine ? btn('next', `Nächste Runde: ${esc(nameOf(nextReader()))} liest vor`, 'main') : `<p>${nextReader() === me ? 'Als Nächstes bist du dran mit Vorlesen' : `Als Nächstes liest ${esc(nameOf(nextReader()))} vor`}</p>` }];
}
function playerScreen() {
  const p = state.phase, r = reader(), mine = answerOf(me);
  if (p === 'prep') return ['listen' + state.round, `<section class="center"><div class="big" data-slot="pawn"></div><h1 data-slot="t"></h1><p>Hör gut zu und frag nach, wenn etwas unklar ist. Gleich darfst du schreiben.</p></section>`,
    { pawn: pawn(colorOf(r)[1]), t: `${esc(nameOf(r))} liest vor` }];
  if (p === 'write' && (!mine || editing)) return ['write' + state.round, `<section class="work"><div data-slot="clock"></div>
    <div class="field"><label for="answer">Deine Antwort</label><textarea id="answer" rows="5" maxlength="${MAX_ANSWER}" placeholder="Flunker, was das Zeug hält">${esc(draft.round === state.round ? draft.text : '')}</textarea></div></section>
    <footer class="dock">${btn('submit', 'Antwort abschicken', 'main')}</footer>`, { clock: clock() }];
  if (p === 'write') return ['sent' + state.round, `<section class="work"><div data-slot="clock"></div><div class="mine"><h2 data-slot="t"></h2><p data-slot="text"></p></div>${btn('change', 'Antwort ändern', 'ghost')}<div data-slot="done"></div></section>`,
    { clock: clock(), t: delivered === mine.v ? 'Deine Antwort ist angekommen' : 'Wird übertragen', text: esc(mine.text), done: doneRow() }];
  if (p === 'read') return ['bet' + state.round, `<section class="center"><h1>Welche stimmt?</h1><p data-slot="t"></p><div class="letters" data-slot="l"></div><div data-slot="mine"></div></section>`,
    { t: `${esc(nameOf(r))} liest vor. Setz danach deinen Chip auf den Buchstaben.`, l: state.list.map((_, i) => `<span class="letter c${i % 3}">${LETTERS[i]}</span>`).join(''),
      mine: mine ? `<div class="mine"><h2>Deine Antwort</h2><p>${esc(mine.text)}</p></div>` : '' }];
  return revealScreen();
}

function tableLobby() {
  return ['tlobby', `<div class="tv"><section class="panel pink" data-slot="invite"></section><section><h1 data-slot="t"></h1><div data-slot="map"></div></section></div>`,
    { invite: invite(), t: seats().length ? 'Am Tisch' : 'Wer spielt mit?', map: tableMap(false) }];
}
function tableScreen() {
  const p = state.phase, r = reader();
  if (p === 'prep') return ['tprep', `<section class="center tv1"><div class="big" data-slot="pawn"></div><h1 data-slot="t"></h1><p>Ohren auf. Gleich wird geschrieben.</p></section>`, { pawn: pawn(colorOf(r)[1]), t: `${esc(nameOf(r))} liest vor` }];
  if (p === 'write') return ['twrite', `<section class="center tv1 huge"><div data-slot="clock"></div><div data-slot="done"></div></section>`, { clock: clock(), done: doneRow() }];
  const names = p === 'reveal';
  return ['tread' + names, `<section class="tvlist"><div class="row"><h1>${names ? 'Aufgelöst' : 'Welche stimmt?'}</h1><span data-slot="b"></span></div><div data-slot="list"></div></section>`,
    { b: names ? '' : btn('toggletexts', showTexts ? 'Texte verbergen' : 'Texte zeigen', 'small'),
      list: names || showTexts ? answerList(names, false) : `<div class="letters">${state.list.map((_, i) => `<span class="letter c${i % 3}">${LETTERS[i]}</span>`).join('')}</div>` }];
}

/* ---------- Dialoge ---------- */
let openName = '', openArg = null;
const sheets = {
  menu: () => `<h2>Runde ${prettyCode(code)}</h2><nav>${btn('sheet', 'Jemanden einladen', '', 'invite')}${btn('sheet', 'Sitzordnung und Personen', '', 'seats')}${btn('sheet', 'Zeit zum Schreiben', '', 'time')}
    ${!isTable && players[me] ? btn('rename', 'Name und Figur ändern') : ''}${state.phase !== 'lobby' && !isTable && state.phase !== 'reveal' && !amReader() ? btn('sheet', 'Vorlesen übernehmen', '', 'takeover') : ''}
    ${btn('sheet', 'Tablet auf den Tisch stellen', '', 'tablet')}${state.phase !== 'lobby' && !isTable ? btn('sheet', 'Neues Spiel', '', 'newgame') : ''}${btn('sheet', 'Runde verlassen', '', 'leave')}</nav>`,
  invite: () => invite(),
  seats: () => `<h2>Sitzordnung</h2><p>${picked ? `Tippe an, mit wem ${esc(nameOf(picked))} den Platz tauscht.` : 'Zwei Personen antippen, um sie zu tauschen.'}</p>${tableMap(!isTable)}
    ${isTable ? '' : `<ul class="people">${seats().filter(id => id !== me).map(id => `<li>${person(id)}${btn('remove', 'Entfernen', 'small', id)}</li>`).join('')}</ul>`}`,
  time: () => `<h2>Zeit zum Schreiben</h2>${isTable ? `<p>${minutes(state.duration)}</p>` : duration()}<p>Gilt ab dem nächsten Timer.</p>`,
  rename: () => `<form data-form="rename"><h2>Name und Figur</h2><label for="newname">Dein Name</label><input id="newname" maxlength="16" value="${esc(players[me].name)}">${colorPicker(players[me].color, me)}<button class="btn main">Speichern</button></form>`,
  takeover: () => `<h2>Vorlesen übernehmen?</h2><p>Du wirst in dieser Runde zum Vorleser, zum Beispiel wenn bei ${esc(nameOf(reader()))} der Akku leer ist.</p>${btn('takeover', 'Ja, ich lese vor', 'main')}`,
  tablet: () => `<h2>Tablet auf den Tisch stellen</h2><p>Scanne diesen Code mit dem Tablet. Es zeigt Timer und Antworten für alle, spielt aber nicht mit. Die Texte lassen sich dort ausblenden.</p>${qr(roomUrl(true))}${btn('copy', 'Link kopieren', '', 'table')}${isTable ? '' : btn('astable', 'Dieses Gerät als Tablet-Anzeige nutzen', 'ghost')}`,
  newgame: () => `<h2>Neues Spiel?</h2><p>Alle bleiben dabei, niemand muss neu scannen. Ihr könnt Plätze und Zeit ändern und neue Leute dazuholen.</p>${btn('newgame', 'Neues Spiel vorbereiten', 'main')}`,
  leave: () => `<h2>Runde verlassen?</h2><p>Über den QR-Code kannst du jederzeit wieder dazukommen.</p>${btn('leave', 'Verlassen', 'main')}`,
  edit: i => {
    const a = state.list[i]; if (!a) return '';
    return `<h2>Antwort ${LETTERS[i]}</h2><label for="edittext">Text zum Vorlesen</label><textarea id="edittext" rows="4" maxlength="${MAX_ANSWER}">${esc(a.text)}</textarea>${btn('saveedit', 'Speichern', 'main', i)}
      <h3>Fast gleich wie eine andere?</h3><p>Dann wird sie nur einmal vorgelesen und zählt für alle, die sie geschrieben haben.</p><div class="chips">${state.list.map((_, j) => j === i ? '' : `<button type="button" class="chip" data-act="merge" data-v="${i}" data-w="${j}">Mit ${LETTERS[j]} zusammenlegen</button>`).join('')}</div>`;
  },
};
function openSheet(name, arg = null) {
  openName = name; openArg = arg; picked = null;
  $('#sheet').innerHTML = `<button type="button" class="x" data-act="close" aria-label="Schließen">×</button><div>${sheets[name](arg)}</div>`;
  if (!$('#sheet').open) $('#sheet').showModal();
}
function refreshSheet() { if ($('#sheet').open && ['seats', 'time'].includes(openName)) $('#sheet > div').innerHTML = sheets[openName](openArg); }
function closeSheet() { if ($('#sheet').open) $('#sheet').close(); }
$('#sheet').addEventListener('close', () => { openName = ''; picked = null; render(); });
$('#sheet').addEventListener('click', e => { if (e.target === e.currentTarget) closeSheet(); });

let toastTimer;
function toast(t) { const el = $('#toast'); el.textContent = t; el.className = 'on'; clearTimeout(toastTimer); toastTimer = setTimeout(() => el.className = '', 3200); }

/* ---------- Zeichnen: Das Gerüst bleibt stehen, nur geänderte Slots werden ersetzt. So geht beim Tippen nichts verloren. ---------- */
let shownKey = '', shownSlots = {}, shownBar = '';
function render() {
  const [key, html, slots] = screen();
  const app = $('#app');
  if (key !== shownKey) { app.innerHTML = html; app.dataset.screen = key.replace(/[0-9].*/, ''); if (shownKey.startsWith('reader')) $('#toast').className = ''; shownKey = key; shownSlots = {}; scrollTo(0, 0); if (openName === 'edit' && !key.startsWith('read')) closeSheet(); }
  for (const [k, v] of Object.entries(slots)) if (shownSlots[k] !== v) { app.querySelector(`[data-slot="${k}"]`).innerHTML = v; shownSlots[k] = v; }
  document.body.classList.toggle('tablet', isTable && !!code);
  const bar = code ? `<span class="brand">${state?.nr ? 'Runde ' + state.nr : 'Flunkerrunde'}</span>${online ? '' : '<span class="off">Verbinde</span>'}${state && (isTable || players[me]) ? '<button type="button" data-act="menu">Menü</button>' : ''}` : '';
  if (bar !== shownBar) { $('#bar').innerHTML = bar; shownBar = bar; }
  tick();
  keepAwake();
}
function tick() {
  if (!state || state.phase !== 'write') return;
  const s = secondsLeft(), paused = !state.timer?.endsAt && s > 0;
  for (const el of document.querySelectorAll('[data-clock]')) {
    const max = Math.max(state.duration, s);
    el.querySelector('strong').textContent = mmss(s);
    el.querySelector('span').textContent = s === 0 ? 'Zeit ist um' : paused ? 'Pause' : 'läuft';
    el.querySelector('.run').style.strokeDashoffset = 100 - (s / max) * 100;
    el.classList.toggle('hot', s <= 15); el.classList.toggle('over', s === 0);
  }
  const id = state.round + ':' + state.timer?.endsAt;
  if (s === 0 && state.timer?.endsAt && buzzed !== id) {
    buzzed = id;
    if (Date.now() - (state.timer.endsAt + myClock()) < 5000) { gong(); try { navigator.vibrate?.([200, 100, 200]); } catch { /* egal */ } }
    render();
  }
}
setInterval(() => {
  tick();
  // Der Vorleser schickt den Stand während des Schreibens regelmäßig erneut. Das gleicht Uhren und verlorene Nachrichten aus.
  if (state?.phase === 'write' && state.by === me && online && Date.now() - heartbeat > 5000) { heartbeat = Date.now(); send('state', state); }
}, 250);

let audio;
function gong() {
  if (!audio || (!isTable && !amReader())) return;
  [523, 392].forEach((f, i) => {
    const o = audio.createOscillator(), g = audio.createGain(), t = audio.currentTime + i * 0.35;
    o.frequency.value = f; o.type = 'triangle'; g.gain.setValueAtTime(0.35, t); g.gain.exponentialRampToValueAtTime(0.001, t + 0.9);
    o.connect(g).connect(audio.destination); o.start(t); o.stop(t + 1);
  });
}
let lock = null, locking = false;
async function keepAwake() {
  const want = state && state.phase !== 'lobby' || isTable;
  if (!want || lock || locking || document.hidden || !navigator.wakeLock) return;
  locking = true;
  try { lock = await navigator.wakeLock.request('screen'); lock.addEventListener('release', () => lock = null); } catch { /* z. B. Energiesparmodus */ }
  locking = false;
}

/* ---------- Eingaben ---------- */
document.addEventListener('click', e => {
  try { audio ||= new AudioContext(); if (audio.state === 'suspended') audio.resume(); } catch { /* ohne Ton */ }
  const b = e.target.closest('[data-act]');
  if (b && !b.disabled) actions[b.dataset.act]?.(b.dataset);
});
document.addEventListener('input', e => {
  if (e.target.id === 'answer') { draft = { round: state.round, text: e.target.value }; save(); }
  if (e.target.id === 'truth') { truth = { round: state.round, text: e.target.value }; save(); }
  if (e.target.name === 'color' && e.target.closest('.join')) { wantColor = +e.target.value; }
});
document.addEventListener('submit', e => {
  e.preventDefault();
  const kind = e.target.dataset.form;
  if (kind === 'code') {
    const c = $('#code').value.toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (c.length !== 8) return toast('Der Code hat 8 Zeichen.');
    enter(c);
  } else if (kind === 'join') {
    const name = $('#name').value.trim(); if (!name) return toast('Wie heißt du?');
    if (seats().some(id => id !== me && players[id].name.toLowerCase() === name.toLowerCase())) return toast('Den Namen gibt es schon am Tisch.');
    const color = +(e.target.querySelector('[name=color]:checked')?.value ?? freeColor());
    store.set('name', name);
    if (!me || state.removed?.[me]) me = randomId(8);
    setPlayer({ name, color, joined: players[me]?.joined || Date.now(), left: false });
  } else if (kind === 'rename') {
    const name = $('#newname').value.trim(); if (!name) return;
    setPlayer({ name, color: +(e.target.querySelector('[name=color]:checked')?.value ?? players[me].color) });
    store.set('name', name); closeSheet();
  }
});
document.addEventListener('visibilitychange', () => { if (!document.hidden && net) { net.wake(); if (online) { send('hello', {}, false); announce(); } keepAwake(); } });
addEventListener('online', () => net?.wake());

function fromHash() {
  const m = location.hash.toUpperCase().match(/^#([A-Z0-9]{8})(-TISCH)?$/);
  if (m && (m[1] !== code || !!m[2] !== isTable)) enter(m[1], !!m[2]);
}
addEventListener('hashchange', fromHash);
if (demo) {
  const table = demo === 'Tablet';
  enter('DEMQDEMQ', table);
  if (demo === 'Lea' && !state) { me = randomId(8); state = { v: 1, by: me, phase: 'lobby', round: 0, nr: 0, duration: 120, seats: [], removed: {}, reader: null, timer: null, list: [] }; render(); }
} else fromHash();
if (!code) render();
}
