/* Drink Timer — lbs, 12hr, male/female, BAC, speed control, saved profile, telegram (optional) */

/* -------- localStorage keys -------- */
const LS_SETTINGS = 'dt_v3_settings';
const LS_SCHEDULE = 'dt_v3_schedule';
const LS_COUNT = 'dt_v3_count';
const LS_SPEED = 'dt_v3_speed';
const LS_LOG = 'dt_v4_log'; // time of every counted drink

/* Safety limits. A plan never schedules more drinks than would reach this estimated BAC. */
const PLAN_BAC_LIMIT = 0.15;
const ALCOHOL_OZ_PER_DRINK = 0.6; // one standard drink
/* Widmark's body-water ratios (the usual published averages). */
const widmarkR = sex => sex === 'female' ? 0.55 : 0.68;
const ELIMINATION_PER_HOUR = 0.015;
const MIN_WEIGHT = 70, MAX_WEIGHT = 500; // lb; outside this the box was mistyped
const validWeight = w => parseFloat(w) >= MIN_WEIGHT && parseFloat(w) <= MAX_WEIGHT;
/* Without a usable weight, assume a small person so the estimate cannot read low. */
const bodyWeight = settings => validWeight(settings.weight) ? parseFloat(settings.weight) : 100;
const perDrink = settings => ALCOHOL_OZ_PER_DRINK * 5.14 /
  (bodyWeight(settings) * widmarkR(validWeight(settings.weight) ? settings.sex : 'female'));

const $ = id => document.getElementById(id);

/* UI elements */
const startBtn = $('startPlan');
const clearBtn = $('clearPlan');
const planSection = $('planSection');
const scheduleList = $('scheduleList');
const planSummary = $('planSummary');
const planSub = $('planSub');
const nextTimeEl = $('nextTime');
const countdownEl = $('countdown');
const drinksCountEl = $('drinksCount');
const addDrinkBtn = $('addDrink');
const undoDrinkBtn = $('undoDrink');
const resetCountBtn = $('resetCount');
const bacValEl = $('bacVal');
const bacLabelEl = $('bacLabel');

let schedule = [];     // {time:timestamp, sent:boolean}
let tickInterval = null;
let speedMultiplier = parseFloat(localStorage.getItem(LS_SPEED) || '1.0'); // <1 = faster, >1 = slower

let log = [];  // time of every counted drink, oldest first
let count = 0; // log.length

function readLog() {
  log = JSON.parse(localStorage.getItem(LS_LOG) || '[]');
  count = log.length;
}

/* Every change to the drinks goes through here. */
function setLog(times) {
  log = times.slice().sort((a, b) => a - b);
  count = log.length;
  localStorage.setItem(LS_LOG, JSON.stringify(log));
  localStorage.setItem(LS_COUNT, String(count));
  drinksCountEl.innerText = count;
}

readLog();
drinksCountEl.innerText = count;

/* load settings if any */
const saved = JSON.parse(localStorage.getItem(LS_SETTINGS) || '{}');
if (saved.weight) $('weight').value = saved.weight;
if (saved.age) $('age').value = saved.age;
if (saved.sex) $('sex').value = saved.sex;
if (saved.level) $('level').value = saved.level;
if (saved.startTime) $('startTime').value = saved.startTime;
if (saved.endTime) $('endTime').value = saved.endTime;
if (saved.tgToken) $('tgToken').value = saved.tgToken;
if (saved.tgChat) $('tgChat').value = saved.tgChat;

/* load schedule */
const savedSchedule = JSON.parse(localStorage.getItem(LS_SCHEDULE) || 'null');
if (savedSchedule) schedule = savedSchedule;
/* counts saved by the old version have no times: date them from their plan, or from now */
if (localStorage.getItem(LS_LOG) === null) {
  const old = parseInt(localStorage.getItem(LS_COUNT) || '0') || 0;
  const stale = schedule.length && Date.now() - schedule[schedule.length - 1].time > 12 * 3600 * 1000;
  const at = Math.min(schedule.length ? schedule[0].time : Date.now(), Date.now());
  setLog(stale ? [] : Array(old).fill(at));
}
/* a plan saved by the old version may be over the limit */
if (schedule.length) trimPlan(storedSettings());
/* drinks that wore off long ago belong to another night */
if (count && Date.now() - log[count - 1] > 12 * 3600 * 1000 && estimateBAC(storedSettings()) === 0) setLog([]);
if (schedule.length || count) { renderPlan(); startTick(); }

/* another tab or the installed app changed the drinks: use that, don't overwrite it */
window.addEventListener('storage', () => {
  readLog();
  schedule = JSON.parse(localStorage.getItem(LS_SCHEDULE) || '[]');
  speedMultiplier = parseFloat(localStorage.getItem(LS_SPEED) || '1.0');
  drinksCountEl.innerText = count;
});

/* ask notification permission early */
if ('Notification' in window && Notification.permission === 'default') {
  Notification.requestPermission().catch(()=>{});
}

/* helpers */
function nowMs(){ return Date.now(); }
function toTimestampToday(timeStr) {
  // input "HH:MM" (24hr) from <input type=time>, returns ms for today (wrap next day)
  const [h,m] = timeStr.split(':').map(Number);
  const now = new Date();
  const t = new Date(now.getFullYear(), now.getMonth(), now.getDate(), h, m, 0, 0);
  return t.getTime();
}

function format12(ts) {
  const d = new Date(ts);
  let h = d.getHours();
  const m = d.getMinutes();
  const ampm = h >= 12 ? 'PM' : 'AM';
  if (h === 0) h = 12;
  if (h > 12) h = h - 12;
  return `${h}:${String(m).padStart(2,'0')} ${ampm}`;
}

/* The planned drinks that fit: each one is kept only if having it, on top of what is already
   counted and the drinks kept before it, leaves the estimate at or under the limit.
   Drinks that came due a while ago are kept, because they are about to be counted. */
function fitUnderLimit(items, settings) {
  const one = perDrink(settings);
  const now = nowMs();
  let bac = estimateBAC(settings);
  let at = now;
  return items.filter(it => {
    const then = Math.max(at, it.time);
    const left = Math.max(0, bac - ELIMINATION_PER_HOUR * (then - at) / 3600000);
    if (it.time > now - 60000 && left + one > PLAN_BAC_LIMIT) return false;
    bac = left + one;
    at = then;
    return true;
  });
}

function storedSettings() { return JSON.parse(localStorage.getItem(LS_SETTINGS) || '{}'); }

/* Drop pending drinks that no longer fit. Returns how many went. */
function trimPlan(settings) {
  const pending = schedule.filter(s => !s.sent);
  const keep = new Set(fitUnderLimit(pending, settings));
  schedule = schedule.filter(s => s.sent || keep.has(s));
  return pending.length - keep.size;
}

/* schedule creation logic (lbs, adjusted by level & weight) */
function createSchedule(settings) {
  let start = toTimestampToday(settings.startTime);
  let end = toTimestampToday(settings.endTime);
  if (end <= start) end += 24*3600*1000;
  // After midnight, an overnight window began yesterday.
  const day = 24*3600*1000;
  if (nowMs() < start && nowMs() < end - day) { start -= day; end -= day; }
  // schedule from max(start, now) so the plan never runs past the end time
  const startNow = Math.max(start, nowMs());
  if (end <= startNow) return null;
  const totalMinutes = Math.max(1, Math.round((end - startNow)/60000));
  const hours = totalMinutes/60;

  const perHour = { light:1.0, tipsy:1.5, drunk:2.0, obliterated:3.0 }[settings.level] || 1.5;
  let drinksAllowed = Math.max(1, Math.round(perHour * hours));

  // small weight tweak: +1 per ~40 lb above 150
  const w = parseFloat(settings.weight) || 150;
  const extra = Math.floor(Math.max(0, (w - 150)/40));
  drinksAllowed += extra;
  drinksAllowed = Math.min(drinksAllowed, 40);

  const intervalMin = (totalMinutes / drinksAllowed) * speedMultiplier;
  const wanted = [];
  for (let i=0;i<drinksAllowed;i++){
    const t = startNow + Math.round(i * intervalMin * 60000);
    wanted.push({ time: t, sent: false });
  }
  // safety cap: counts body weight, sex, timing and what is already in the system
  const arr = fitUnderLimit(wanted, settings);
  return {arr, drinksAllowed: arr.length, intervalMin, totalMinutes, capped: arr.length < wanted.length};
}

/* render plan UI */
function renderPlan() {
  localStorage.setItem(LS_SCHEDULE, JSON.stringify(schedule));
  if (!schedule.length && !count) {
    planSection.classList.add('hidden');
    return;
  }
  planSection.classList.remove('hidden');
  const first = schedule[0], last = schedule[schedule.length-1];
  planSummary.innerText = first
    ? `${schedule.length} drinks • ${format12(first.time)} → ${format12(last.time)}`
    : 'No drinks planned';
  planSub.innerText = `Speed x${speedMultiplier.toFixed(2)} • Saved profile auto-filled next time.`;

  scheduleList.innerHTML = '';
  const now = nowMs();
  schedule.forEach((it, idx) => {
    const li = document.createElement('li');
    li.className = (it.time <= now ? 'past' : '') + (Math.abs(it.time - now) < 1000 ? ' now' : '');
    const timeStr = format12(it.time);
    li.innerHTML = `<div>Drink ${idx+1}</div><div>${timeStr}${it.sent ? ' ✓' : ''}</div>`;
    scheduleList.appendChild(li);
  });

  drinksCountEl.innerText = count;
  localStorage.setItem(LS_SPEED, String(speedMultiplier));
}

/* BAC estimate, Widmark formula (approximate), drink by drink:
   each drink adds 0.6 fl oz alcohol * 5.14 / (weight lb * r), r = 0.68 (male), 0.55 (female),
   and 0.015 per hour comes off only while there is something to eliminate. */
function estimateBAC(settings) {
  const one = perDrink(settings);
  const now = nowMs();
  let bac = 0, at = 0;
  for (const t of log) {
    const then = Math.min(t, now); // the clock may have been set back
    bac = Math.max(0, bac - ELIMINATION_PER_HOUR * (then - at) / 3600000) + one;
    at = then;
  }
  return log.length ? Math.max(0, bac - ELIMINATION_PER_HOUR * (now - at) / 3600000) : 0;
}

function bacLabel(bac) {
  if (bac < 0.03) return 'Light';
  if (bac < 0.06) return 'Buzzed';
  if (bac < 0.10) return 'Tipsy';
  if (bac < 0.20) return 'Impaired';
  return 'Very intoxicated';
}

/* tick loop — check schedule every second */
function startTick() {
  if (tickInterval) clearInterval(tickInterval);
  tickInterval = setInterval(async () => {
    const now = nowMs();
    // update countdown (next)
    const next = schedule.find(s => !s.sent && s.time >= now);
    if (next) {
      const d = Math.max(0, Math.round((next.time - now)/1000));
      nextTimeEl.innerText = format12(next.time);
      countdownEl.innerText = `${Math.floor(d/60)}:${String(d%60).padStart(2,'0')}`;
    } else {
      nextTimeEl.innerText = '--:--';
      countdownEl.innerText = '--:--';
    }

    // mark due items. After the app has been closed several can be due at once:
    // count them all, but remind only once.
    const due = [];
    schedule.forEach((it, i) => {
      if (!it.sent && now >= it.time - 500) {
        it.sent = true;
        due.push(i);
      }
    });
    if (due.length) {
      setLog(log.concat(due.map(i => schedule[i].time)));
      renderPlan();

      const i = due[due.length - 1];
      const it = schedule[i];
      const message = due.length === 1
        ? `Time for drink #${i+1} — ${format12(it.time)}`
        : `${due.length} planned drinks came due while the app was closed and were counted. Press − for any you did not have.`;

      // show local notification
      showNotification('Drink Timer', message);

      // flash UI class (optional)
      document.body.classList.add('flash');
      setTimeout(()=>document.body.classList.remove('flash'), 2500);

      // send Telegram (client or via proxy)
      const settings = JSON.parse(localStorage.getItem(LS_SETTINGS) || '{}');
      const proxyUrl = settings.proxyUrl;
      const text = `Drink Timer: ${message}`;
      if (proxyUrl) {
        // recommended: proxy handles token securely
        try {
          await fetch(proxyUrl, {
            method:'POST', headers:{'content-type':'application/json'},
            body: JSON.stringify({ text })
          });
        } catch(e){ console.warn('proxy failed', e); }
      } else if (settings.tgToken && settings.tgChat) {
        // client-side send (token exposed in client) — only for quick testing
        try {
          const token = settings.tgToken.trim();
          const chat = settings.tgChat.trim();
          const url = `https://api.telegram.org/bot${token}/sendMessage?chat_id=${encodeURIComponent(chat)}&text=${encodeURIComponent(text)}`;
          await fetch(url);
        } catch(e){ console.warn('tg send failed', e); }
      }
    }

    // update BAC display
    const settings = JSON.parse(localStorage.getItem(LS_SETTINGS) || '{}');
    const bac = estimateBAC(settings);
    bacValEl.innerText = bac.toFixed(3);
    bacLabelEl.innerText = bacLabel(bac);

  }, 1000);
}

/* notification helper */
function showNotification(title, body) {
  // Android only allows notifications through the service worker; new Notification() throws there.
  const show = async () => {
    try {
      const reg = 'serviceWorker' in navigator ? await navigator.serviceWorker.getRegistration() : null;
      if (reg && reg.active) await reg.showNotification(title, { body, icon: './icon-192.png' });
      else new Notification(title, { body, icon: './icon-192.png' });
    } catch (e) { alert(body); }
  };
  if ('Notification' in window && Notification.permission === 'granted') {
    show();
  } else {
    // request and fallback
    if ('Notification' in window && Notification.permission !== 'denied') {
      Notification.requestPermission().then(p => { if (p === 'granted') show(); else alert(body); });
    } else alert(body);
  }
}

/* UI actions */
startBtn.addEventListener('click', () => {
  if (!validWeight($('weight').value)) { alert(`Enter your weight in pounds (${MIN_WEIGHT} to ${MAX_WEIGHT}).`); return; }
  const settings = saveSettings();
  if (!settings.startTime || !settings.endTime) { alert('Pick start and end times'); return; }
  speedMultiplier = 1.0; // a speed change belongs to the old plan
  // Drinks that have fully worn off belong to an earlier session.
  if (count && estimateBAC(settings) === 0) setLog([]);
  const plan = createSchedule(settings);
  if (!plan) { alert('That end time has already passed.'); return; }
  const {arr, drinksAllowed, intervalMin, capped} = plan;
  // nothing fits: keep what happened, drop the reminders still pending
  schedule = drinksAllowed ? arr : schedule.filter(s => s.sent);
  localStorage.setItem(LS_SCHEDULE, JSON.stringify(schedule));
  renderPlan();
  startTick();
  const note = capped ? ' Reduced to keep your estimated BAC within the safety limit.' : '';
  if (!drinksAllowed) {
    alert(`No drinks planned: even one more would take your estimated BAC past ${PLAN_BAC_LIMIT}. Switch to water.`);
    return;
  }
  alert(`Plan created: ${drinksAllowed} drinks — approx every ${Math.round(intervalMin)} min.${note}`);
});

clearBtn.addEventListener('click', () => {
  if (!confirm('Clear current plan?')) return;
  schedule = [];
  localStorage.removeItem(LS_SCHEDULE);
  renderPlan();
  if (!count && tickInterval) clearInterval(tickInterval);
});

addDrinkBtn.addEventListener('click', () => {
  setLog(log.concat(nowMs())); // always recorded: leaving one out would make the estimate read low
  const settings = storedSettings();
  const dropped = trimPlan(settings);
  renderPlan();
  startTick();
  const bac = estimateBAC(settings);
  if (dropped) {
    alert(`Drink recorded. Removed ${dropped} planned drink${dropped === 1 ? '' : 's'}: with this one, ${dropped === 1 ? 'it' : 'they'} would take your estimated BAC past ${PLAN_BAC_LIMIT}.`);
  } else if (bac > PLAN_BAC_LIMIT) {
    alert(`Drink recorded. Your estimated BAC is ${bac.toFixed(3)}, over the ${PLAN_BAC_LIMIT} limit. Stop drinking and switch to water.`);
  }
});
undoDrinkBtn.addEventListener('click', () => {
  setLog(log.slice(0, -1));
  renderPlan();
});
resetCountBtn.addEventListener('click', () => {
  if (!confirm('Reset drinks consumed to 0?')) return;
  setLog([]); renderPlan();
});

/* speed controls — adjust speedMultiplier and rebuild schedule from now for remaining drinks */
$('speedUp').addEventListener('click', () => adjustSpeed(0.8)); // faster
$('speedDown').addEventListener('click', () => adjustSpeed(1.25)); // slower

function adjustSpeed(factor) {
  const next = Math.max(0.4, Math.min(2.5, speedMultiplier * factor));
  const settings = storedSettings();
  // Stretch or shrink the time left before each remaining drink.
  const ratio = next / speedMultiplier;
  const now = nowMs();
  const moved = schedule.map(item => item.sent ? item
    : { ...item, time: now + Math.round(Math.max(0, item.time - now) * ratio) });
  const pending = moved.filter(s => !s.sent);
  if (factor < 1 && fitUnderLimit(pending, settings).length < pending.length) {
    alert(`Can't speed up: having the remaining drinks that soon would take your estimated BAC past ${PLAN_BAC_LIMIT}.`);
    return;
  }
  speedMultiplier = next;
  localStorage.setItem(LS_SPEED, String(speedMultiplier));
  if (!schedule.length) return;
  schedule = moved;
  trimPlan(settings);
  renderPlan();
}

/* initial render */
renderPlan();

/* save helper (stores settings) */
function saveSettings() {
  const s = {
    weight: $('weight').value,
    age: $('age').value,
    sex: $('sex').value,
    level: $('level').value,
    startTime: $('startTime').value,
    endTime: $('endTime').value,
    tgToken: $('tgToken').value,
    tgChat: $('tgChat').value,
    proxyUrl: (JSON.parse(localStorage.getItem(LS_SETTINGS) || '{}').proxyUrl) || ''
  };
  localStorage.setItem(LS_SETTINGS, JSON.stringify(s));
  return s;
}

/* expose simple console helper to set proxyUrl (if you want), e.g.:
   localStorage.setItem('dt_v3_settings', JSON.stringify({...JSON.parse(localStorage.getItem('dt_v3_settings')||'{}'), proxyUrl:'https://your-proxy/on-send'}))
*/


