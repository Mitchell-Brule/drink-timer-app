/* The night planner. Pure functions: times are epoch ms, weight is lb. */
'use strict';

const HOUR = 3600000, MIN = 60000;
const BAC_CAP = 0.08;          // no target, tolerance or setting can plan past this
const ELIMINATION = 0.015;     // BAC per hour
const ALCOHOL_OZ = 0.6;        // one standard drink
const MAX_DRINKS = { male: 7, female: 5 }; // whole-night ceiling

/* preload = drinks at home before going out; gap = fastest minutes between drinks;
   windDown = minutes between last drink and bed */
const SETTINGS = {
  house:    { name: 'House party',        preload: 1, gap: 40, windDown: 90,  out: 'Head to the party' },
  friends:  { name: 'Drinks with friends',preload: 0, gap: 45, windDown: 90,  out: 'Meet your friends' },
  dinner:   { name: 'Dinner',             preload: 0, gap: 50, windDown: 90,  out: 'Sit down' },
  clubbing: { name: 'Clubbing',           preload: 2, gap: 35, windDown: 90,  out: 'Leave for the club' },
  date:     { name: 'Date night',         preload: 0, gap: 55, windDown: 90,  out: 'Meet up' },
  wedding:  { name: 'Wedding',            preload: 0, gap: 55, windDown: 105, out: 'Reception starts' },
  pubcrawl: { name: 'Pub crawl',          preload: 1, gap: 45, windDown: 90,  out: 'First stop' },
  chill:    { name: 'Chill night in',     preload: 0, gap: 60, windDown: 120, out: 'Settle in' },
};

const ratio = sex => sex === 'female' ? 0.55 : 0.68; // Widmark body-water ratio
const perDrink = p => ALCOHOL_OZ * 5.14 / (p.weight * ratio(p.sex));

/* Estimated BAC at time `at` from drink times. Absorption is treated as instant, which reads high. */
function bacAt(profile, drinks, at) {
  let bac = 0, last = 0;
  for (const t of [...drinks].sort((a, b) => a - b)) {
    if (t > at) break;
    bac = Math.max(0, bac - ELIMINATION * (t - last) / HOUR) + perDrink(profile);
    last = t;
  }
  return bac ? Math.max(0, bac - ELIMINATION * (at - last) / HOUR) : 0;
}

/* Target 1-10 gives 0.02-0.08. Tolerance changes how it feels, not what is safe:
   it nudges the target up to 15% either way and never past the cap. */
function targetBac(target, tolerance) {
  const base = 0.02 + (target - 1) * (0.06 / 9);
  return Math.min(BAC_CAP, base * (1 + (tolerance - 5) * 0.03));
}

/* What the screen must say out loud. Logged drinks can go far past anything the plan allows. */
function warningFor(profile, had, now) {
  const bac = bacAt(profile, had, now);
  if (bac >= 0.15) return 'danger';
  if (bac >= BAC_CAP || had.length > MAX_DRINKS[profile.sex]) return 'over';
  return null;
}

function validate(input) {
  const num = (v, lo, hi, label) => {
    const n = Number(v);
    if (v === '' || v === null || !Number.isFinite(n) || n < lo || n > hi) throw new Error(`${label} must be ${lo} to ${hi}.`);
    return n;
  };
  if (Number(input.age) < 19) throw new Error('You must be 19 or older to use Drink Timer.');
  if (input.sex !== 'male' && input.sex !== 'female') throw new Error('Pick a sex (it changes the estimate).');
  if (!Object.hasOwn(SETTINGS, input.setting)) throw new Error('Pick a setting.');
  const p = {
    weight: num(input.weight, 90, 500, 'Weight (lb)'), age: num(input.age, 19, 100, 'Age'), sex: input.sex,
    tolerance: num(input.tolerance, 0, 10, 'Tolerance'), target: num(input.target, 1, 10, 'Target'),
    setting: input.setting,
    start: num(input.start, 0, 8.64e15, 'Start time'), bed: num(input.bed, 0, 8.64e15, 'Bedtime'),
  };
  if (p.bed <= p.start) throw new Error('Bedtime must be after your start time.');
  if (p.bed - p.start > 16 * HOUR) throw new Error('Start and bedtime are more than 16 hours apart.');
  return p;
}

/* Water on its own, about hourly until bed, for when there are no more drinks to plan around. */
function waterUntilBed(from, bed) {
  const times = [];
  const last = bed - 15 * MIN;
  for (let t = from + 20 * MIN; t < last - 30 * MIN; t += HOUR) times.push(Math.round(t));
  if (last > from) times.push(last);
  return times;
}

/* Plan the drinks still to come. `had` = times of drinks already taken tonight. */
function makePlan(input, had = [], now = 0, { notBefore = 0, maxNew = Infinity } = {}) {
  const p = validate(input);
  const s = SETTINGS[p.setting];
  const goal = targetBac(p.target, p.tolerance);
  const lastCall = p.bed - s.windDown * MIN;
  const from = Math.max(p.start, now, notBefore);
  const all = [...had].sort((a, b) => a - b);
  const drinks = [];
  const one = perDrink(p);
  const maxDrinks = MAX_DRINKS[p.sex];
  const leaveAt = p.start + (s.preload ? 60 * MIN : 0);

  for (let t = from; t <= lastCall && all.length < maxDrinks && drinks.length < maxNew; t += 5 * MIN) {
    const preloading = s.preload && t < leaveAt;
    if (preloading && all.length >= s.preload) continue;
    const last = all.length ? all[all.length - 1] : -Infinity;
    if (t - last < (preloading ? 30 : s.gap) * MIN) continue;
    const after = bacAt(p, all, t) + one;
    // A light person's first drink can pass a low target; allow that one only if it is under the cap.
    if (after > goal && !(all.length === 0 && after <= BAC_CAP)) continue;
    all.push(t);
    drinks.push({ at: t, preload: Boolean(preloading) });
  }

  // one glass of water halfway to the next drink, and one before bed
  const water = drinks.map((d, i) => {
    const next = drinks[i + 1] ? drinks[i + 1].at : Math.min(d.at + 60 * MIN, p.bed);
    return Math.round((d.at + next) / 2);
  });
  if (drinks.length) water.push(p.bed - 15 * MIN);
  else if (all.length) water.push(...waterUntilBed(Math.max(from, all[all.length - 1]), p.bed));

  const hours = [];
  for (let h = p.start; h < p.bed; h += HOUR) {
    const end = Math.min(h + HOUR, p.bed);
    hours.push({
      from: h, to: end,
      drinks: all.filter(t => t >= h && t < end).length,
      water: water.filter(t => t >= h && t < end).length,
      bac: Number(bacAt(p, all, end).toFixed(3)),
    });
  }

  return {
    setting: s.name, out: s.preload ? { label: s.out, at: leaveAt } : null,
    drinks, water, hours, lastCall, bed: p.bed,
    goal: Number(goal.toFixed(3)),
    bacAtBed: Number(bacAt(p, all, p.bed).toFixed(3)),
  };
}

module.exports = { makePlan, waterUntilBed, warningFor, validate, bacAt, targetBac, perDrink, SETTINGS, BAC_CAP, MAX_DRINKS };
