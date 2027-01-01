'use strict';
const $ = id => document.getElementById(id);
const auth = $('auth'), form = $('planForm');
let config, signingUp = true, night = null;

async function api(method, path, body) {
  const res = await fetch('/api/' + path, {
    method, headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body && JSON.stringify(body),
  }).catch(() => { throw Object.assign(new Error('No connection. Check your signal and try again.'), { offline: true }); });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || 'No connection.'), { status: res.status });
  return data;
}

const WARNINGS = {
  over: 'You have had more than this app will plan for. Stop drinking, switch to water, stay with friends and do not drive.',
  danger: 'Your estimated BAC is very high. Stop now and do not be alone. If someone cannot be woken or is breathing oddly, call 911.',
};

let offline = false;
function fail(e) {
  offline = Boolean(e?.offline);
  $('error').textContent = e ? e.message : '';
  $('error').hidden = !e;
  if (e) $('error').scrollIntoView({ block: 'nearest' });
  if (e && e.status === 401) show(false);
}
const run = fn => async ev => {
  if (ev) ev.preventDefault();
  fail(null);
  try { await fn(ev); } catch (e) { fail(e); }
};

const time = ms => new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });

function show(signedIn) {
  $('welcome').hidden = signedIn;
  $('app').hidden = $('tabs').hidden = !signedIn;
  document.body.classList.toggle('in', signedIn);
}

function tab(name) {
  for (const page of document.querySelectorAll('[data-page]')) page.hidden = page.dataset.page !== name;
  for (const b of $('tabs').children) b.setAttribute('aria-current', b.dataset.tab === name ? 'page' : 'false');
  scrollTo(0, 0);
}

/* A guest sees "save your night" instead of password and sign-out controls. */
let guest = false;
function account(me) {
  guest = me.guest;
  $('who').textContent = guest ? 'Playing as a guest' : me.email;
  $('upgrade').hidden = !guest;
  for (const el of [$('passwordBox'), $('logout')]) el.hidden = guest;
  $('remove').textContent = guest ? 'Delete guest data' : 'Delete account';
}

/* With a night running, the form folds away behind one button. */
function planOpen(open) {
  form.hidden = !open;
  $('replan').hidden = open || !night;
}

/* "01:00" after a "20:00" start means tomorrow; after midnight, the night began yesterday. */
function nightTimes(startText, bedText) {
  const at = text => { const [h, m] = text.split(':').map(Number); const d = new Date(); d.setHours(h, m, 0, 0); return d; };
  const start = at(startText), bed = at(bedText);
  if (bed <= start) bed.setDate(bed.getDate() + 1);
  // in the evening, "start 00:30, bed 03:00" means later tonight
  else if (bed.getTime() <= Date.now() && start.getHours() < 6 && new Date().getHours() >= 12) {
    start.setDate(start.getDate() + 1); bed.setDate(bed.getDate() + 1);
  }
  const earlierBed = new Date(bed); earlierBed.setDate(earlierBed.getDate() - 1);
  if (Date.now() < earlierBed.getTime() && Date.now() < start.getTime()) {
    start.setDate(start.getDate() - 1); bed.setDate(bed.getDate() - 1);
  }
  return { start: start.getTime(), bed: bed.getTime() };
}

function countdown() {
  const at = night?.drinks[0]?.at;
  const mins = Math.max(0, Math.round((at - Date.now()) / 60000));
  $('countdown').textContent = !at ? '' : mins < 1 ? 'now' : mins < 60 ? `in ${mins} min` : `in ${Math.floor(mins / 60)} h ${mins % 60} min`;
}

async function loadPast() {
  const { nights } = await api('GET', 'history');
  $('noPast').hidden = nights.length > 0;
  $('pastTable').hidden = $('clearPast').hidden = !nights.length;
  $('pastRows').replaceChildren(...nights.map(n => {
    const tr = document.createElement('tr');
    const date = new Date(n.start).toLocaleDateString([], { month: 'short', day: 'numeric' });
    for (const v of [date, n.planned ?? '–', n.had, n.peak.toFixed(3)])
      tr.append(Object.assign(document.createElement('td'), { textContent: v }));
    if (n.planned !== null && n.had > n.planned) tr.className = 'past-over';
    tr.title = n.setting;
    return tr;
  }));
}

/* The friend's number never leaves the phone. */
function buddy() {
  const number = $('buddy').value.replace(/[^\d+]/g, '');
  $('buddyLinks').hidden = number.length < 7;
  const link = text => `sms:${number}?&body=${encodeURIComponent(text)}`;
  $('smsCheck').href = link('I am out drinking tonight. Can you check on me later?');
  $('smsHome').href = link('I need help getting home. Can you call me or come get me?');
}

/* Alerts inside the open page, for browsers that cannot or may not send notifications. */
let due = [];
const alerted = new Set();
let audio, wake;
addEventListener('pointerdown', () => { // phones only allow sound after a tap
  try { audio ||= new (window.AudioContext || window.webkitAudioContext)(); audio.resume(); } catch {}
});
function chime() {
  navigator.vibrate?.([200, 100, 200]);
  if (!audio) return;
  [0, 0.25, 0.5].forEach((at, i) => {
    const tone = audio.createOscillator(), gain = audio.createGain(), t = audio.currentTime + at;
    tone.frequency.value = [660, 880, 1100][i];
    gain.gain.setValueAtTime(0.25, t);
    gain.gain.exponentialRampToValueAtTime(0.001, t + 0.22);
    tone.connect(gain).connect(audio.destination);
    tone.start(t);
    tone.stop(t + 0.23);
  });
}
function popup(title, text) {
  $('alertTitle').textContent = title;
  $('alertText').textContent = text;
  $('alert').hidden = false;
  chime();
}
function checkDue() {
  const now = Date.now();
  const fresh = due.filter(e => e.at <= now && !alerted.has(e.key));
  if (!fresh.length) return;
  fresh.forEach(e => alerted.add(e.key));
  // nothing older than 15 minutes; a drink matters more than water
  const recent = fresh.filter(e => now - e.at < 15 * 60000);
  const event = recent.find(e => e.drink) || recent[0];
  if (event) popup(event.drink ? 'Drink time' : 'Water break',
    event.drink ? 'Planned drink is due. Skipping it is fine. Water next.' : 'Have a full glass of water.');
}
/* Stop the screen sleeping during a night, so the page stays open. */
async function stayAwake() {
  if (!night || document.hidden || (wake && !wake.released)) return;
  try { wake = await navigator.wakeLock?.request('screen'); } catch {}
}
document.addEventListener('visibilitychange', () => { checkDue(); stayAwake(); });
setInterval(checkDue, 5000);

function render(next) {
  checkDue();
  night = next;
  due = night ? [...night.drinks.map(d => ({ at: d.at, drink: true, key: 'd' + d.at })),
    ...night.water.map(t => ({ at: t, key: 'w' + t }))] : [];
  stayAwake();
  $('night').hidden = !night;
  if (!night) return planOpen(true);
  const upcoming = night.drinks[0];
  $('nightTitle').textContent = night.setting;
  $('next').textContent = upcoming ? time(upcoming.at) : 'Done';
  countdown();
  $('skip').hidden = !upcoming;
  $('warning').textContent = WARNINGS[night.warning] || '';
  $('warning').hidden = !night.warning;
  $('had').textContent = night.had.length;
  $('bac').textContent = night.bac.toFixed(3);

  const items = [
    ...night.drinks.map((d, i) => [d.at, `Drink ${night.had.length + i + 1}${d.preload ? ' (preload)' : ''}`, 'drink']),
    ...night.water.map(t => [t, 'Water', 'water']),
    [night.lastCall, 'Last call', 'mark'],
    [night.bed, `Bed (est. BAC ${night.bacAtBed.toFixed(3)})`, 'mark'],
  ];
  if (night.out) items.push([night.out.at, night.out.label, 'mark']);
  $('timeline').replaceChildren(...items.filter(i => i[0] > Date.now()).sort((a, b) => a[0] - b[0]).map(([t, label, kind]) => {
    const li = document.createElement('li');
    li.className = kind;
    li.append(Object.assign(document.createElement('span'), { textContent: label }),
      Object.assign(document.createElement('b'), { textContent: time(t) }));
    return li;
  }));
  if (!night.drinks.length) {
    const li = document.createElement('li');
    li.textContent = night.stopped ? 'Stopped for tonight. Water from here.' : 'No more drinks in the plan. Water from here.';
    $('timeline').prepend(li);
  }
  $('hours').replaceChildren(...night.hours.map(h => {
    const tr = document.createElement('tr');
    for (const v of [time(h.from), h.drinks, h.water, h.bac.toFixed(3)])
      tr.append(Object.assign(document.createElement('td'), { textContent: v }));
    return tr;
  }));
}

function fill(profile) {
  if (!profile) return;
  for (const key of ['weight', 'age', 'sex', 'tolerance', 'target', 'setting']) form.elements[key].value = profile[key];
  for (const key of ['start', 'bed']) {
    const d = new Date(profile[key]);
    form.elements[key].value = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  }
  outputs();
}
function outputs() {
  form.elements.tolOut.value = form.elements.tolerance.value;
  form.elements.tarOut.value = form.elements.target.value;
}

async function load() {
  try {
    const me = await api('GET', 'me');
    show(true);
    account(me);
    fill(me.profile);
    render(me.night);
    planOpen(!me.night);
    $('buddy').value = localStorage.getItem('dt-buddy') || '';
    buddy();
    await loadPast();
    pushState();
  } catch (e) {
    if (e.status !== 401) throw e;
    show(false);
  }
}

$('buddy').oninput = () => { localStorage.setItem('dt-buddy', $('buddy').value); buddy(); };
$('clearPast').onclick = run(async () => {
  if (!confirm('Clear the record of past nights?')) return;
  await api('DELETE', 'history', {});
  await loadPast();
});
$('passwordForm').onsubmit = run(async () => {
  const f = $('passwordForm').elements;
  $('passwordState').textContent = '';
  await api('POST', 'password', { password: f.password.value, next: f.next.value });
  $('passwordForm').reset();
  $('passwordState').textContent = 'Password changed. Other devices were signed out.';
  await pushState(); // keep reminders on for this device
});

$('guest').onclick = run(async () => {
  if (!$('guestAdult').checked) throw new Error('Tick “I am 19 or older” first.');
  await api('POST', 'guest', { adult: true });
  await load();
});
$('upgradeForm').onsubmit = run(async () => {
  const f = $('upgradeForm').elements;
  // the server upgrades the signed-in guest, so tonight's plan is kept
  await api('POST', 'signup', { email: f.email.value, password: f.password.value, adult: true });
  $('upgradeForm').reset();
  await load();
});
$('replan').onclick = () => planOpen(true);
for (const b of $('tabs').children) b.onclick = () => tab(b.dataset.tab);

$('swap').onclick = () => {
  signingUp = !signingUp;
  fail(null);
  $('authTitle').textContent = signingUp ? 'Create your account' : 'Sign in';
  auth.querySelector('button:not([type])').textContent = signingUp ? 'Sign up' : 'Sign in';
  $('swap').textContent = signingUp ? 'I already have an account' : 'Create an account';
  $('adultRow').hidden = !signingUp;
  auth.elements.password.autocomplete = signingUp ? 'new-password' : 'current-password';
};

auth.onsubmit = run(async () => {
  const { email, password, adult } = auth.elements;
  await api('POST', signingUp ? 'signup' : 'login', { email: email.value, password: password.value, adult: adult.checked });
  password.value = '';
  await load();
});

form.oninput = outputs;
form.onsubmit = run(async () => {
  const f = form.elements;
  const body = { setting: f.setting.value, ...nightTimes(f.start.value, f.bed.value) };
  for (const key of ['weight', 'age', 'sex', 'tolerance', 'target']) body[key] = f[key].value;
  render((await api('POST', 'plan', body)).night);
  await loadPast();
  planOpen(false);
  scrollTo({ top: 0, behavior: 'smooth' });
});

for (const button of document.querySelectorAll('[data-act]'))
  button.onclick = run(async () => render((await api('POST', button.dataset.act, {})).night));

$('logout').onclick = run(async () => {
  const sub = await (await navigator.serviceWorker?.getRegistration())?.pushManager?.getSubscription();
  await api('POST', 'logout', {});
  await sub?.unsubscribe();
  location.reload();
});
$('remove').onclick = run(async () => {
  if (!confirm('Delete your account and everything in it?')) return;
  await api('DELETE', 'account', {});
  localStorage.removeItem('dt-buddy');
  location.reload();
});

const canPush = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
async function pushState() {
  if (!canPush) { $('pushState').textContent = 'Alerts work while this page is open. For lock screen reminders on iPhone, use Share → Add to Home Screen, then open it from there.'; return; }
  const sub = await (await navigator.serviceWorker.getRegistration())?.pushManager.getSubscription();
  // re-send it: this account may be new on this phone
  if (sub) await api('POST', 'subscribe', sub.toJSON()).catch(fail);
  $('pushState').textContent = sub ? 'Reminders are on for this device.' : 'Reminders are off.';
  $('remind').hidden = Boolean(sub);
}

$('notify').onclick = run(async () => {
  if (!canPush) throw new Error('This browser cannot receive reminders.');
  if (await Notification.requestPermission() !== 'granted') throw new Error('Notifications are blocked in your browser settings.');
  const reg = await navigator.serviceWorker.ready;
  const key = Uint8Array.from(atob(config.pushKey.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
  const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
  await api('POST', 'subscribe', sub.toJSON());
  await pushState();
});
$('remind').onclick = $('notify').onclick;
$('alertOk').onclick = () => { $('alert').hidden = true; };
$('testPush').onclick = run(async () => {
  const sub = canPush && await (await navigator.serviceWorker.getRegistration())?.pushManager.getSubscription();
  if (sub) await api('POST', 'test-push', {});
  else popup('Test alert', 'This is what a reminder looks like while the page is open.');
});

run(async () => {
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(console.warn);
  config = await api('GET', 'config');
  $('settings').replaceChildren(...config.settings.map((s, i) => {
    const label = document.createElement('label');
    const radio = Object.assign(document.createElement('input'), { type: 'radio', name: 'setting', value: s.id, checked: i === 0 });
    label.append(radio, Object.assign(document.createElement('span'), { textContent: s.name }));
    return label;
  }));
  await load();
})();

setInterval(countdown, 15000);
setInterval(() => { if (!$('app').hidden && night && !document.hidden) api('GET', 'me').then(me => { if (offline) fail(null); render(me.night); }).catch(fail); }, 30000);
