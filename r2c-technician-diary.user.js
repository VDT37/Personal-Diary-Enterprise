// ==UserScript==
// @name         R2C Technician Diary
// @namespace    r2c-technician-diary
// @version      0.2.9
// @description  Read-only diary of technicians' free time, shown over the R2C Workshop Loading page.
// @match        https://r2clive.com/R2C.Portal/WorkshopLoading*
// @match        https://www.r2clive.com/R2C.Portal/WorkshopLoading*
// @match        https://r2clive.com/r2c.portal/workshoploading*
// @match        https://www.r2clive.com/r2c.portal/workshoploading*
// @grant        none
// @run-at       document-idle
// @noframes
// ==/UserScript==

/*
  Read-only by design. The only requests this script makes are GET calls to
  GetWorkshops and GetSchedule, the same calls the Workshop Loading board makes
  when you change the date. It never allocates, saves or posts anything.
  Everything it stores lives in this browser's localStorage under "r2cDiary.v2.".
*/

(function () {
  'use strict';

  const DEFAULTS = {
    workshops: [
      { code: 'FER-FLM-RNE-L', auto: false }, // Roger: read when picked
      { code: 'FER-EXE-JJA-H-L-TW', auto: true }, // Joel
      { code: 'FER-EXE-MGR-H', auto: true }, // Michael Griffiths
      { code: 'EFER - Exeter 24h', auto: true }, // many technicians
    ],
    personWorkshop: 'FER-EXE-JJA-H-L-TW',
    teamWorkshop: 'EFER - Exeter 24h', // first workshop in the team grid
    technicianHint: 'Joel',
    minGapMinutes: 60,
    autoMonths: 2,
    maxMonthsAhead: 6,
    delayMs: 350,
    preset: 'next2m',
  };
  const STORE = 'r2cDiary.v2.';
  const CACHE_FMT = 4; // 3: tasks carry the absence code (v0.2.2); 4: board allocated/available hours kept (v0.2.4)
  const OLD_STORE = 'r2cDiary.v1.';
  const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
  const MON3 = MONTHS.map((m) => m.slice(0, 3));
  const DOW3 = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const DAY_MS = 86400000;
  const PRESETS = [
    ['thisweek', 'This week'], ['nextweek', 'Next week'], ['next2w', 'Next 2 weeks'],
    ['thismonth', 'This month'], ['nextmonth', 'Next month'], ['next2m', 'Next 2 months'], ['custom', 'Custom dates'],
  ];

  // ------------------------------------------------------------------
  // Pure helpers (unit tested in tests/core.test.cjs)
  // ------------------------------------------------------------------
  const pad = (n) => String(n).padStart(2, '0');
  const startOfDay = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate());
  const addDays = (d, n) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
  const dayKey = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const fromDayKey = (k) => { const [y, m, d] = k.split('-').map(Number); return new Date(y, m - 1, d); };
  const sameDay = (a, b) => dayKey(a) === dayKey(b);
  const mondayOf = (d) => addDays(startOfDay(d), -((d.getDay() + 6) % 7));

  function addMonths(d, n) {
    const target = new Date(d.getFullYear(), d.getMonth() + n, 1);
    const last = new Date(target.getFullYear(), target.getMonth() + 1, 0).getDate();
    return new Date(target.getFullYear(), target.getMonth(), Math.min(d.getDate(), last));
  }

  // Accepts the date formats an ASP.NET MVC app commonly emits.
  function parseDate(v) {
    if (v === null || v === undefined || v === '') return null;
    if (v instanceof Date) return isNaN(v) ? null : new Date(v.getTime());
    if (typeof v === 'number') return new Date(v);
    const s = String(v).trim();
    let m = /^\/Date\((-?\d+)(?:[+-]\d{4})?\)\/$/.exec(s);
    if (m) return new Date(Number(m[1]));
    m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?)?(Z|[+-]\d{2}:?\d{2})?$/.exec(s);
    if (m) {
      if (m[7]) { const d = new Date(s); return isNaN(d) ? null : d; }
      return new Date(+m[1], +m[2] - 1, +m[3], +(m[4] || 0), +(m[5] || 0), +(m[6] || 0));
    }
    m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/.exec(s);
    if (m) return new Date(+m[3], +m[2] - 1, +m[1], +(m[4] || 0), +(m[5] || 0), +(m[6] || 0));
    m = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(s);
    if (m) return new Date(1970, 0, 1, +m[1], +m[2], +(m[3] || 0));
    const d = new Date(s);
    return isNaN(d) ? null : d;
  }

  // Keep the clock time of `dt` but put it on calendar day `day`.
  const rebase = (dt, day) => new Date(day.getFullYear(), day.getMonth(), day.getDate(), dt.getHours(), dt.getMinutes(), dt.getSeconds());
  const plusDays = (dt, n) => new Date(dt.getFullYear(), dt.getMonth(), dt.getDate() + n, dt.getHours(), dt.getMinutes(), dt.getSeconds());

  function mergeIntervals(list) {
    const sorted = list.filter((x) => x.end > x.start).sort((a, b) => a.start - b.start);
    const out = [];
    for (const iv of sorted) {
      const last = out[out.length - 1];
      if (last && iv.start <= last.end) {
        if (iv.end > last.end) last.end = iv.end;
        last.labels.push(...iv.labels);
      } else {
        out.push({ start: iv.start, end: iv.end, labels: [...iv.labels] });
      }
    }
    return out;
  }

  // Absences use the board's own rule (wsl.vm.taskIsAbsence): task code HOL, SICK or TVL.
  // The task-type icon (holiday-icon, sick-icon, travel-icon) is a fallback.
  function absenceKind(k) {
    const code = String(k.code || '').trim().toUpperCase();
    if (code === 'HOL' || code === 'SICK' || code === 'TVL') return code;
    const icon = String(k.taskTypeIconUrl || '').toLowerCase();
    if (icon.includes('holiday')) return 'HOL';
    if (icon.includes('sick')) return 'SICK';
    if (icon.includes('travel')) return 'TVL';
    return null;
  }

  // Holiday and sickness inside the window [from, to) (the shift), merged, as
  // [{ label, start, end, minutes }]. An absence with unreadable times is taken to cover the window.
  // Travel (TVL) is not included: it only blocks its own time, like a job.
  // Shown as a neutral "Off" (data minimisation: the diary only needs "unavailable", not the reason).
  // The day is Off only when they cover every minute of the shift (v0.2.7; before, 6 h or 75% closed the day).
  const DAY_OFF = { HOL: 'Off', SICK: 'Off' };
  function absencesInWindow(tech, from, to) {
    const parts = [];
    for (const k of tech.t || []) {
      const label = DAY_OFF[k[4]];
      if (!label) continue;
      const ks = parseDate(k[0]);
      const ke = parseDate(k[1]);
      if (!ks || !ke) { parts.push({ start: from, end: to, labels: [label] }); continue; }
      const cs = ks < from ? from : ks;
      const ce = ke > to ? to : ke;
      if (ce > cs) parts.push({ start: cs, end: ce, labels: [label] });
    }
    return mergeIntervals(parts).map((m) => ({ label: m.labels[0], start: m.start, end: m.end, minutes: Math.round((m.end - m.start) / 60000) }));
  }

  // Gaps inside the shift [s, e) that sit between two holiday or sickness blocks, e.g. one block
  // ending 10:30 and the next starting 12:00. R2C places an absence where it is dropped on the lane
  // (1 h, then stretched, at most 30 h a block), so blocks put back to back rarely meet exactly.
  // The gap still counts as available; it is only flagged so the booking can be checked (v0.2.9).
  function holidayGaps(tech, s, e) {
    const blocks = [];
    for (const k of tech.t || []) {
      if (!DAY_OFF[k[4]]) continue;
      const ks = parseDate(k[0]);
      const ke = parseDate(k[1]);
      if (ks && ke && ke > ks) blocks.push({ start: ks, end: ke, labels: [] });
    }
    const merged = mergeIntervals(blocks);
    const out = [];
    for (let i = 1; i < merged.length; i += 1) {
      const gs = merged[i - 1].end > s ? merged[i - 1].end : s;
      const ge = merged[i].start < e ? merged[i].start : e;
      if (ge > gs) out.push({ start: gs, end: ge, minutes: Math.round((ge - gs) / 60000) });
    }
    return out;
  }

  // A VOR placeholder marks a technician as available for vehicle-off-road work. It is not a job:
  // it neither blocks time nor counts as allocated. The board shows task references as
  // "vehicle / second identifier" (live: "VOR1 / VOR1", "AB12CDE / 506333"), so only the part
  // before the first "/" is checked: "VOR", "VOR1", "VOR 2" match. A real job on a vehicle that is
  // off road has the vehicle's own registration there, so it is not matched.
  const isVorPlaceholder = (ref) => /^VOR\s*\d*$/i.test(String(ref || '').split('/')[0].trim());

  // Reduce one technician from a GetSchedule response to what the diary needs.
  // Tasks are stored as [start, end, reference, status, absence, code] to keep the browser cache small.
  // alloc and avail are the board's own allocatedHours and availableHours (the hours badge), kept for comparison.
  function compactTechnician(t, day) {
    const opening = (t.openingTimes || []).find((o) => { const d = parseDate(o.date); return d && sameDay(d, day); });
    return {
      id: t.id,
      name: t.name || [t.firstName, t.lastName].filter(Boolean).join(' ') || `Technician ${t.id}`,
      first: t.firstName || '',
      active: t.active !== false,
      wsOpen: t.workshopIsOpen,
      hours: typeof t.technicianHours === 'number' ? t.technicianHours : null,
      alloc: typeof t.allocatedHours === 'number' ? t.allocatedHours : null,
      avail: typeof t.availableHours === 'number' ? t.availableHours : null,
      openOnDate: opening ? opening.isOpen !== false : null,
      ss: t.technicianStartTime || null,
      se: t.technicianEndTime || null,
      t: (t.tasks || []).map(compactTask),
    };
  }
  function compactTask(k) {
    return [k.start || null, k.end || null, k.assetIdentifier || k.jobRef || k.code || '', k.status ?? null, absenceKind(k), k.code || ''];
  }

  // Shift start and end placed on `day`. A shift that ends at or before its start
  // ends the next day (night shift); it belongs to the day it starts.
  function shiftBounds(s, e, day, issues) {
    if (!sameDay(s, day)) { s = rebase(s, day); issues.push('shift start moved onto this date'); }
    const next = addDays(startOfDay(day), 1);
    if (!sameDay(e, day) && !sameDay(e, next)) { e = rebase(e, day); issues.push('shift end moved onto this date'); }
    if (e <= s && sameDay(e, day)) { e = plusDays(e, 1); issues.push('overnight shift, ends the next day'); }
    if (e - s > DAY_MS) { e = rebase(e, day); if (e <= s) e = plusDays(e, 1); issues.push('shift longer than 24 h, end moved'); }
    return { s, e };
  }

  // Available hours for one technician on one day, the board's own sum (wsl availableHours):
  //   available = scheduled hours - allocated hours.
  // Scheduled hours are the board's technicianHours for that day (the shift length when it is missing).
  // Allocated hours are every task inside the shift: jobs, travel, holiday and sickness, counted in full
  // even when tasks overlap (parallel lanes), VOR placeholders left out. The shift start and end only
  // place the tasks on the day and give the gaps on the timeline, which are listed for information.
  // Off: holiday or sickness alone uses up the scheduled hours. Overbooked: allocated above scheduled.
  // Today, hours that have already passed cannot be used: today's figure is capped at the free timeline after now.
  // tech: output of compactTechnician. opts: { now: Date, minMinutes: number } (minMinutes filters the listed gaps only).
  function freeWindowsForDay(tech, day, opts) {
    const minMinutes = opts && opts.minMinutes != null ? opts.minMinutes : DEFAULTS.minGapMinutes;
    const now = opts && opts.now ? opts.now : null;
    const res = {
      status: 'open', reason: '', shiftStart: null, shiftEnd: null, shiftMinutes: 0, scheduledMinutes: 0, busy: [], free: [], freeMinutes: 0,
      absences: [], issues: [], absenceMinutes: 0, workingMinutes: 0, vorTasks: 0, allocatedMinutes: 0, totalAllocatedMinutes: 0,
      availableMinutes: 0, capacityMinutes: 0, gapMinutes: 0, todayCapped: false, fullyAllocated: false, overbooked: false, overbookedMinutes: 0,
      holidayGaps: [],
    };
    const closed = (reason) => Object.assign(res, { status: 'closed', reason });

    if (now && startOfDay(day) < startOfDay(now)) return closed('Past');
    if (!tech.active) return closed('Inactive');
    if (tech.wsOpen === false || tech.openOnDate === false) return closed('Closed');

    const ps = parseDate(tech.ss);
    const pe = parseDate(tech.se);
    const bounds = ps && pe ? shiftBounds(ps, pe, day, res.issues) : null;
    if (!bounds || bounds.e <= bounds.s) {
      // Nothing can be placed without shift times: holiday or sickness that day means Off.
      if (absencesInWindow(tech, startOfDay(day), addDays(startOfDay(day), 1)).length) return closed('Off');
      if (tech.hours === 0) return closed('No hours');
      if (!bounds) { res.issues.push('shift times missing or unreadable'); return closed('No shift times'); }
      return closed('No shift');
    }
    const { s, e } = bounds;
    res.shiftStart = s;
    res.shiftEnd = e;
    res.shiftMinutes = Math.round((e - s) / 60000);
    const hasHours = typeof tech.hours === 'number' && tech.hours > 0;
    res.scheduledMinutes = hasHours ? Math.round(tech.hours * 60) : res.shiftMinutes;
    if (typeof tech.hours !== 'number') res.issues.push('scheduled hours missing, shift length used');

    const absences = absencesInWindow(tech, s, e);
    res.absences = absences;
    res.absenceMinutes = absences.reduce((acc, a) => acc + a.minutes, 0);
    if (absences.length && res.absenceMinutes >= res.scheduledMinutes) return closed(absences[0].label);
    if (tech.hours === 0) return closed('No hours');
    res.holidayGaps = holidayGaps(tech, s, e);

    const busy = [];
    let jobs = 0;
    for (const [a, z, ref, , abs] of tech.t || []) {
      if (isVorPlaceholder(ref)) { res.vorTasks += 1; continue; }
      const ks = parseDate(a);
      const ke = parseDate(z);
      if (!ks || !ke) { res.issues.push(`task ${ref || '?'} has unreadable times`); continue; }
      const cs = ks < s ? s : ks;
      const ce = ke > e ? e : ke;
      if (ce > cs) {
        busy.push({ start: cs, end: ce, labels: [ref || 'task'] });
        if (!DAY_OFF[abs]) jobs += (ce - cs) / 60000; // holiday and sickness are counted once, merged, above
      }
    }
    res.busy = mergeIntervals(busy);
    res.allocatedMinutes = Math.round(jobs);
    res.totalAllocatedMinutes = res.allocatedMinutes + res.absenceMinutes;
    res.workingMinutes = res.scheduledMinutes - res.absenceMinutes;
    res.availableMinutes = res.scheduledMinutes - res.totalAllocatedMinutes;
    res.capacityMinutes = Math.max(0, res.availableMinutes);
    res.overbookedMinutes = Math.max(0, -res.availableMinutes);

    // Gaps on the timeline (from now, today).
    let cursor = s;
    if (now && now > cursor) cursor = now;
    const gaps = [];
    for (const b of res.busy) {
      if (b.end <= cursor) continue;
      if (b.start > cursor) gaps.push({ start: cursor, end: b.start });
      if (b.end > cursor) cursor = b.end;
    }
    if (cursor < e) gaps.push({ start: cursor, end: e });
    const all = gaps.map((g) => ({ start: g.start, end: g.end, minutes: Math.round((g.end - g.start) / 60000) }));
    const windows = all.filter((g) => g.minutes >= minMinutes);
    res.gapMinutes = windows.reduce((acc, g) => acc + g.minutes, 0);

    if (res.overbookedMinutes > 0) {
      res.overbooked = true;
      return res;
    }
    let free = res.capacityMinutes;
    if (now && now > s) {
      const left = all.reduce((acc, g) => acc + g.minutes, 0);
      if (left < free) { free = left; res.todayCapped = true; }
    }
    res.freeMinutes = free;
    if (res.capacityMinutes === 0) res.fullyAllocated = true;
    if (free > 0) res.free = windows;
    return res;
  }

  function datesBetween(from, to) {
    const out = [];
    for (let d = startOfDay(from); d <= to; d = addDays(d, 1)) out.push(d);
    return out;
  }

  // Calendar days from `today` (inclusive) up to `months` later (exclusive).
  const buildDates = (today, months) => datesBetween(startOfDay(today), addDays(addMonths(startOfDay(today), months), -1));

  function presetRange(name, today) {
    const t = startOfDay(today);
    switch (name) {
      case 'thisweek': return { from: t, to: addDays(mondayOf(t), 6) };
      case 'nextweek': { const m = addDays(mondayOf(t), 7); return { from: m, to: addDays(m, 6) }; }
      case 'next2w': return { from: t, to: addDays(t, 13) };
      case 'thismonth': return { from: t, to: new Date(t.getFullYear(), t.getMonth() + 1, 0) };
      case 'nextmonth': return { from: new Date(t.getFullYear(), t.getMonth() + 1, 1), to: new Date(t.getFullYear(), t.getMonth() + 2, 0) };
      default: return { from: t, to: addDays(addMonths(t, 2), -1) };
    }
  }

  // Future dates only, at most `maxMonths` ahead, and never ending before it starts.
  function clampPeriod(from, to, today, maxMonths) {
    const t = startOfDay(today);
    const max = addDays(addMonths(t, maxMonths), -1);
    let f = from ? startOfDay(from) : t;
    let z = to ? startOfDay(to) : f;
    const notes = [];
    if (f < t) { f = t; notes.push('The start was moved to today (past dates are not shown).'); }
    if (f > max) { f = max; notes.push(`The start was limited to ${maxMonths} months ahead.`); }
    if (z > max) { z = max; notes.push(`The end was limited to ${maxMonths} months ahead.`); }
    if (z < f) { z = f; notes.push('The end was moved to the start date.'); }
    return { from: f, to: z, notes };
  }

  // The portal returns JSON strings that contain JSON; decode both layers.
  function decodeBody(text) {
    let v = JSON.parse(text);
    if (typeof v === 'string') { try { v = JSON.parse(v); } catch (_) { /* plain string */ } }
    return v;
  }

  // Same format the board sends: moment(date).format('LLL'). Fallback mirrors en-GB LLL.
  function formatTargetDate(d, moment) {
    if (typeof moment === 'function') return moment(d).format('LLL');
    return `${d.getDate()} ${MONTHS[d.getMonth()]} ${d.getFullYear()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  const fmtTime = (d) => `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  // Clock time, marked +1 when it falls on the day after `day` (night shifts).
  const fmtClock = (d, day) => (day && startOfDay(d) > startOfDay(day) ? `${fmtTime(d)} +1` : fmtTime(d));
  const fmtDay = (d) => `${DOW3[d.getDay()]} ${d.getDate()} ${MON3[d.getMonth()]}`;
  const fmtDate = (d) => `${d.getDate()} ${MON3[d.getMonth()]} ${d.getFullYear()}`;
  function fmtDuration(min) {
    const h = Math.floor(min / 60);
    const m = min % 60;
    if (!h) return `${m} min`;
    return m ? `${h} h ${m} min` : `${h} h`;
  }
  const fmtHours = (min) => String(Math.round(min / 6) / 10);

  // Overbooked status in whole hours: at least 1, and anything over 2 h is "2+".
  function overbookText(min) {
    if (min > 120) return 'Overbooked by 2+ hours';
    const h = Math.max(1, Math.round(min / 60));
    return `Overbooked by ${h} hr${h === 1 ? '' : 's'}`;
  }
  const overbookShort = (min) => (min > 120 ? 'OB2+' : `OB${Math.max(1, Math.round(min / 60))}`);

  // A Date or a moment (the board's own date objects) as local "YYYY-MM-DDTHH:mm:ss", the layout GetSchedule uses.
  function localIso(v) {
    const d = v && typeof v.toDate === 'function' ? v.toDate() : parseDate(v);
    return d && !isNaN(d) ? `${dayKey(d)}T${fmtTime(d)}:${pad(d.getSeconds())}` : null;
  }

  // The schedule the board shows, read from its Knockout view model (wsl.vm) without any request.
  // Knockout observables are functions, so every field is read through `val`. Returns null when the
  // board is not ready. Tasks come out in the compact cache layout.
  const val = (v) => (typeof v === 'function' ? v() : v);
  function readBoardModel(wsl) {
    const vm = wsl && wsl.vm;
    if (!vm || typeof vm.schedule !== 'function' || typeof vm.targetDate !== 'function') return null;
    const sched = vm.schedule();
    const td = vm.targetDate();
    if (!sched || !td) return null;
    const date = typeof td.toDate === 'function' ? td.toDate() : parseDate(td);
    if (!date || isNaN(date)) return null;
    const techs = (val(sched.technicians) || []).map((t) => ({
      id: t.id,
      alloc: typeof val(t.allocatedHours) === 'number' ? val(t.allocatedHours) : null,
      avail: typeof val(t.availableHours) === 'number' ? val(t.availableHours) : null,
      t: (val(t.tasks) || []).map((k) => compactTask({
        start: localIso(val(k.start)), end: localIso(val(k.end)), assetIdentifier: val(k.assetIdentifier), jobRef: k.jobRef,
        code: k.code, status: val(k.status), taskTypeIconUrl: val(k.taskTypeIconUrl),
      })),
    }));
    return { key: dayKey(date), ids: (val(vm.selectedWorkshopIds) || []).map(String), techs };
  }

  // Copy the board's tasks into a cached day (techs in the compact layout). Only technicians already
  // in the cached day are touched; shift times stay as read. Returns how many technicians changed.
  function mergeBoardDay(cachedTechs, board) {
    let changed = 0;
    for (const bt of board.techs) {
      const t = cachedTechs.find((x) => String(x.id) === String(bt.id));
      if (!t) continue;
      if (JSON.stringify(t.t) === JSON.stringify(bt.t) && (bt.alloc == null || t.alloc === bt.alloc)) continue;
      t.t = bt.t;
      if (bt.alloc != null) t.alloc = bt.alloc;
      if (bt.avail != null) t.avail = bt.avail;
      changed += 1;
    }
    return changed;
  }

  // readBoardModel tied to the day the board's schedule was loaded for. The board replaces its
  // schedule object on every load and edits it in place otherwise. On a date change it sets the new
  // targetDate first, then empties the old schedule and loads the new one, so for a moment the new
  // date sits next to the old day's jobs. The day of a schedule object is the target date when it is
  // first seen; a read where the two differ is skipped (null).
  function boardReader() {
    let sched = null;
    let key = null;
    return (wsl) => {
      const b = readBoardModel(wsl);
      if (!b) return null;
      const s = wsl.vm.schedule();
      if (s !== sched) { sched = s; key = b.key; }
      return key === b.key ? b : null;
    };
  }

  // Two open tabs each hold the caches in memory and save whole workshops. When the other tab saves,
  // its copy is merged day by day, keeping the newer copy of each day (ts: when the day was read from
  // the portal or copied from the board). `newer` counts days where this tab's copy was kept, so the
  // caller saves them back for the other tab.
  function mergeCache(local, incoming) {
    if (!local || !local.days) return { cache: incoming, newer: 0 };
    const days = Object.assign({}, incoming.days);
    let newer = 0;
    for (const [k, d] of Object.entries(local.days)) {
      const o = days[k];
      if (!o || (d.ts || 0) > (o.ts || 0)) { days[k] = d; newer += 1; }
    }
    return { cache: Object.assign({}, local, incoming, { days }), newer };
  }

  const Core = {
    parseDate, mergeIntervals, absenceKind, isVorPlaceholder, compactTechnician, shiftBounds, freeWindowsForDay, buildDates, datesBetween, presetRange, clampPeriod,
    decodeBody, formatTargetDate, addMonths, dayKey, fromDayKey, fmtDuration, fmtTime, fmtClock, fmtDay, fmtHours, mondayOf,
    overbookText, overbookShort, localIso, readBoardModel, mergeBoardDay, holidayGaps, boardReader, mergeCache,
  };

  if (typeof module !== 'undefined' && module.exports) { module.exports = Core; return; }

  // ------------------------------------------------------------------
  // Browser part
  // ------------------------------------------------------------------
  const pageWindow = window;
  const testCfg = pageWindow.R2C_DIARY_TEST || {};
  const delayMs = testCfg.delayMs != null ? testCfg.delayMs : DEFAULTS.delayMs;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  // Same id after a reload of this tab, so a reloaded page can take over its own lock. A new tab
  // (including one opened by "New tab", which gets a copy of this tab's sessionStorage) gets a new id.
  const tabId = (() => {
    try {
      const k = STORE + 'tab';
      const nav = performance.getEntriesByType ? performance.getEntriesByType('navigation')[0] : null;
      const keep = nav && (nav.type === 'reload' || nav.type === 'back_forward');
      const v = (keep && sessionStorage.getItem(k)) || Math.random().toString(36).slice(2);
      sessionStorage.setItem(k, v);
      return v;
    } catch (_) { return Math.random().toString(36).slice(2); }
  })();
  let unloading = false;
  const norm = (code) => String(code || '').trim().toUpperCase();

  const load = (k, fallback) => { try { const v = localStorage.getItem(STORE + k); return v ? JSON.parse(v) : fallback; } catch (_) { return fallback; } };
  function save(k, v) {
    try { localStorage.setItem(STORE + k, JSON.stringify(v)); return true; } catch (e) { console.warn('[R2C diary] could not save', k, e); return false; }
  }
  const drop = (k) => { try { localStorage.removeItem(STORE + k); } catch (_) { /* ignore */ } };

  // The Phase 1 cache used another layout; remove it.
  try { for (const k of Object.keys(localStorage)) if (k.startsWith(OLD_STORE)) localStorage.removeItem(k); } catch (_) { /* ignore */ }

  const settings = Object.assign({
    workshops: DEFAULTS.workshops.map((w) => Object.assign({}, w)),
    view: 'person',
    personWorkshop: DEFAULTS.personWorkshop,
    techId: null,
    teamWorkshops: null, // set by the rev 3 update below
    preset: DEFAULTS.preset,
    from: null,
    to: null,
    minGapMinutes: DEFAULTS.minGapMinutes,
    onlyFree: true,
    diagnostics: false,
    open: false,
    manage: false,
  }, load('settings', {}));
  const persist = () => save('settings', settings);
  // One-time updates to settings already saved in the browser (new installs get the same result).
  // rev 2 (v0.2.6, 15 Dec 2026): every saved workshop reads automatically except FER-FLM-RNE-L.
  if (!(settings.rev >= 2)) {
    for (const w of settings.workshops) w.auto = norm(w.code) !== norm('FER-FLM-RNE-L');
    settings.rev = 2;
    persist();
  }
  // rev 3 (v0.2.7): the team grid can show several workshops; start from the one it showed.
  if (!(settings.rev >= 3)) {
    settings.teamWorkshops = [settings.teamWorkshop || DEFAULTS.teamWorkshop].filter(Boolean);
    delete settings.teamWorkshop;
    settings.rev = 3;
    persist();
  }
  const savedCodes = () => settings.workshops.map((w) => w.code);
  const isSaved = (code) => settings.workshops.some((w) => norm(w.code) === norm(code));
  function fixSelections() {
    if (!isSaved(settings.personWorkshop)) { settings.personWorkshop = savedCodes()[0] || ''; settings.techId = null; }
    const team = (Array.isArray(settings.teamWorkshops) ? settings.teamWorkshops : []).filter(isSaved);
    // keep the order of the saved list
    settings.teamWorkshops = savedCodes().filter((c) => team.some((x) => norm(x) === norm(c)));
    if (!settings.teamWorkshops.length && savedCodes().length) settings.teamWorkshops = [savedCodes()[0]];
  }
  fixSelections();

  // Full-page mode: the diary in its own tab (opened by "New tab"), with the board hidden.
  const TAB_NAME = 'r2c-technician-diary';
  let fullPage = window.name === TAB_NAME;

  const state = {
    queue: [], // [{ code, key }]
    running: false,
    paused: false, // set by Stop; cleared by Start reading, Refresh or a page reload
    abort: null, // AbortController of the request in flight
    current: null,
    counts: {}, // norm(code) -> { done, total }
    error: '',
    wsErrors: {}, // norm(code) -> message
    storageWarning: '',
    waitingForTab: false,
    directory: load('directory', null), // { day, list: [{ id, name }] }
    dirError: '',
    selected: null, // team grid cell: { code, id, key }
    boardAt: null, // when a change on the board was last copied into the diary
  };

  // ---------- cache ----------
  const caches = {};
  const cacheKey = (code) => 'cache.' + norm(code);
  function getCache(code) {
    const k = norm(code);
    if (!caches[k]) {
      const c = load(cacheKey(code), null) || { code, id: null, name: null, readAt: null, days: {}, errors: {}, fmt: CACHE_FMT };
      // Days saved by an older version lack the absence code: keep showing them, but read them again.
      if (c.fmt !== CACHE_FMT) { for (const d of Object.values(c.days)) d.at = 'old-format'; c.fmt = CACHE_FMT; }
      caches[k] = c;
    }
    return caches[k];
  }
  function pruneCache(c) {
    const t = dayKey(new Date());
    for (const k of Object.keys(c.days)) if (k < t) delete c.days[k];
    for (const k of Object.keys(c.errors || {})) if (k < t) delete c.errors[k];
  }
  function saveCache(code) {
    const c = getCache(code);
    pruneCache(c);
    if (save(cacheKey(code), c)) return;
    // Storage full: drop days beyond the automatic window in every workshop, then retry.
    const horizon = dayKey(addDays(addMonths(startOfDay(new Date()), DEFAULTS.autoMonths), -1));
    for (const w of settings.workshops) {
      const o = getCache(w.code);
      for (const k of Object.keys(o.days)) if (k > horizon) delete o.days[k];
      if (norm(w.code) !== norm(code)) save(cacheKey(w.code), o);
    }
    if (!save(cacheKey(code), c)) state.storageWarning = 'Browser storage is full, so some days will be read again later. A shorter period or fewer saved workshops helps.';
  }
  const dirty = new Set();
  let flushTimer = null;
  function markDirty(code) {
    dirty.add(norm(code));
    if (!flushTimer) flushTimer = setTimeout(flushNow, 2500);
  }
  function flushNow() {
    clearTimeout(flushTimer);
    flushTimer = null;
    for (const k of dirty) { const w = settings.workshops.find((x) => norm(x.code) === k); if (w) saveCache(w.code); }
    dirty.clear();
  }

  const todayKey = () => dayKey(new Date());
  const isFresh = (code, k) => { const d = getCache(code).days[k]; return !!d && d.at === todayKey(); };
  const horizonKeys = () => buildDates(new Date(), DEFAULTS.autoMonths).map(dayKey);
  const isQueued = (code, k) => (state.current && norm(state.current.code) === norm(code) && state.current.key === k) || state.queue.some((q) => norm(q.code) === norm(code) && q.key === k);

  // Another tab may hold the fetch lock; when it saves, show its results here.
  // The saved workshop list is kept in step too, so two open tabs do not overwrite each other's edits.
  window.addEventListener('storage', (ev) => {
    if (ev.key === STORE + 'settings' && ev.newValue) {
      try {
        const other = JSON.parse(ev.newValue);
        if (Array.isArray(other.workshops)) { settings.workshops = other.workshops; fixSelections(); scheduleRender(true); }
      } catch (_) { /* ignore */ }
      return;
    }
    if (ev.key === STORE + 'stop' && ev.newValue) { if (state.running || state.queue.length) stopReading(true); return; }
    if (!ev.key || !ev.key.startsWith(STORE + 'cache.') || !ev.newValue) return;
    const k = ev.key.slice((STORE + 'cache.').length);
    try {
      const m = mergeCache(caches[k], JSON.parse(ev.newValue));
      caches[k] = m.cache;
      if (m.newer) markDirty(k);
      scheduleRender(true);
    } catch (_) { /* ignore */ }
  });

  // ---------- follow the board (no requests) ----------
  // When you allocate, move, resize or remove a job, the board changes its own view model in place
  // and does not reload. The diary listens to that model through Knockout, the board's own library
  // (a computed that only reads): every change is copied at once into the cached day the board shows,
  // and saved straight away so the diary tab updates. Before v0.2.9 a check every 2 s could miss a
  // removal followed quickly by a date change. The 2 s check stays as a fallback when Knockout is not
  // reachable. Other tabs pick the change up through the storage event above. The diary's own tab
  // hides its board, so it does not follow it.
  const readBoard = boardReader();
  const boardQueue = new Map(); // day key -> latest snapshot, applied in order
  let boardTimer = null;
  let boardSig = '';
  let boardHook = null;
  function queueBoard(b) {
    boardQueue.delete(b.key);
    boardQueue.set(b.key, b);
    if (!boardTimer) boardTimer = setTimeout(applyBoard, 0);
  }
  function applyBoard() {
    boardTimer = null;
    const list = [...boardQueue.values()];
    boardQueue.clear();
    let changed = 0;
    for (const b of list) {
      const sig = JSON.stringify(b);
      if (sig === boardSig) continue;
      boardSig = sig;
      if (b.key < todayKey()) continue;
      const ids = new Set(b.ids);
      for (const w of settings.workshops) {
        const c = getCache(w.code);
        const dd = c.days[b.key];
        if (!dd || (ids.size && c.id != null && !ids.has(String(c.id)))) continue;
        const n = mergeBoardDay(dd.techs, b);
        if (n) { dd.board = new Date().toISOString(); dd.ts = Date.now(); markDirty(w.code); changed += n; }
      }
    }
    if (changed) { flushNow(); state.boardAt = new Date(); scheduleRender(true); }
  }
  function hookBoard() {
    if (boardHook) return;
    const ko = pageWindow.ko;
    const wsl = pageWindow.wsl;
    if (!ko || typeof ko.computed !== 'function' || !wsl || !wsl.vm || typeof wsl.vm.schedule !== 'function') return;
    // Runs inside the board's own updates, so it must never throw or write to the board.
    boardHook = ko.computed(() => {
      try { const b = readBoard(pageWindow.wsl); if (b) queueBoard(b); } catch (_) { /* leave the board alone */ }
    });
  }
  function watchBoard() {
    hookBoard();
    if (document.hidden) return;
    let b = null;
    try { b = readBoard(pageWindow.wsl); } catch (_) { return; }
    if (b) queueBoard(b);
  }
  if (!fullPage) setInterval(watchBoard, testCfg.boardMs || 2000);

  // ---------- portal requests ----------
  class FatalError extends Error {}

  async function getJSON(method, params, signal) {
    // Mirror the board: serviceBase = window.location.href + '/'
    const base = location.href.split('#')[0].split('?')[0] + '/';
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      if (Array.isArray(v)) v.forEach((x) => qs.append(k, x)); else qs.append(k, v);
    }
    const r = await fetch(`${base}${method}?${qs}`, {
      method: 'GET',
      credentials: 'same-origin',
      signal,
      headers: { Accept: 'application/json, text/javascript, */*; q=0.01', 'X-Requested-With': 'XMLHttpRequest' },
    });
    if (r.redirected && /login/i.test(r.url)) throw new FatalError('Signed out. Sign in to the portal and press Refresh.');
    if (r.status === 401 || r.status === 403) throw new FatalError(`Access refused (HTTP ${r.status}). Sign in again and press Refresh.`);
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const text = await r.text();
    if (/^\s*</.test(text)) throw new FatalError('The portal returned a web page instead of data (signed out or blocked). Reload the page and try again.');
    return decodeBody(text);
  }

  async function loadDirectory(force) {
    const dir = state.directory;
    if (!force && dir && dir.day === todayKey() && dir.list.length) return dir;
    const list = await getJSON('GetWorkshops', { targetDate: formatTargetDate(startOfDay(new Date()), pageWindow.moment) });
    state.directory = {
      day: todayKey(),
      list: (Array.isArray(list) ? list : []).map((w) => ({ id: w.id, name: String(w.name || '').trim() })).filter((w) => w.name),
    };
    save('directory', state.directory);
    return state.directory;
  }
  const findInDirectory = (code) => (state.directory ? state.directory.list.find((w) => norm(w.name) === norm(code)) || null : null);

  // ---------- fetch queue (one request at a time, across all workshops) ----------
  function enqueue(code, keys, priority) {
    if (!code || !isSaved(code) || state.paused) return;
    const n = norm(code);
    const inFlight = (k) => state.current && norm(state.current.code) === n && state.current.key === k;
    const wanted = keys.filter((k) => !isFresh(code, k) && !inFlight(k));
    if (!wanted.length) return;
    const c = state.counts[n] || (state.counts[n] = { done: 0, total: 0 });
    if (priority) {
      const set = new Set(wanted);
      const before = state.queue.length;
      state.queue = state.queue.filter((q) => !(norm(q.code) === n && set.has(q.key)));
      c.total -= before - state.queue.length;
      state.queue = wanted.map((key) => ({ code, key })).concat(state.queue);
      c.total += wanted.length;
    } else {
      for (const key of wanted) {
        if (isQueued(code, key)) continue;
        state.queue.push({ code, key });
        c.total += 1;
      }
    }
    pump();
  }

  const LOCK_MS = 20000;
  const lockHeldByOther = () => { const l = load('lock', null); return !!l && l.tab !== tabId && Date.now() - l.at < LOCK_MS; };
  const heartbeat = () => { if (!unloading) save('lock', { tab: tabId, at: Date.now() }); };
  function releaseLock() { const l = load('lock', null); if (l && l.tab === tabId) drop('lock'); }
  async function waitForLock() {
    while (lockHeldByOther() && !state.paused) {
      state.waitingForTab = true;
      scheduleRender(true);
      await sleep(5000);
    }
    state.waitingForTab = false;
    heartbeat();
  }

  async function pump() {
    if (state.running) return;
    state.running = true;
    state.error = '';
    scheduleRender(true);
    try {
      while (state.queue.length && !unloading && !state.paused) {
        await waitForLock();
        if (state.paused) break;
        const item = state.queue.shift();
        if (!item) break;
        const n = norm(item.code);
        const counts = state.counts[n] || (state.counts[n] = { done: 0, total: 1 });
        const finish = () => { counts.done += 1; if (!state.queue.some((q) => norm(q.code) === n)) delete state.counts[n]; };
        if (isFresh(item.code, item.key) || !isSaved(item.code)) { finish(); continue; }
        state.current = item;
        if (!findInDirectory(item.code)) await loadDirectory(false);
        let ws = findInDirectory(item.code);
        if (!ws) { await loadDirectory(true); ws = findInDirectory(item.code); }
        if (!ws) {
          state.wsErrors[n] = `Workshop "${item.code}" was not found in your workshop list. Check the name under Workshops.`;
          state.queue = state.queue.filter((q) => norm(q.code) !== n);
          delete state.counts[n];
          state.current = null;
          scheduleRender(true);
          continue;
        }
        delete state.wsErrors[n];
        scheduleRender(true);
        const d = fromDayKey(item.key);
        if (state.paused) break;
        try {
          state.abort = new AbortController();
          const askedAt = Date.now();
          const data = await getJSON('GetSchedule', { selectedWorkshopIds: [ws.id], targetDate: formatTargetDate(d, pageWindow.moment) }, state.abort.signal);
          if (state.paused) break; // stopped while the answer was on its way: keep nothing half-done
          // Taken after the wait: another tab's save may have replaced the cache object meanwhile.
          const c = getCache(item.code);
          c.id = ws.id;
          c.name = ws.name;
          c.readAt = new Date().toISOString();
          const old = c.days[item.key];
          // A change copied from the board after this request was sent is newer than the answer: keep it.
          if (old && old.board && (old.ts || 0) > askedAt) old.at = todayKey();
          else c.days[item.key] = { at: todayKey(), ts: askedAt, techs: ((data && data.technicians) || []).map((t) => compactTechnician(t, d)) };
          delete c.errors[item.key];
        } catch (e) {
          if (e instanceof FatalError) throw e;
          if (state.paused || (e && e.name === 'AbortError')) break;
          getCache(item.code).errors[item.key] = e.message;
        }
        finish();
        state.current = null;
        markDirty(item.code);
        heartbeat();
        scheduleRender(true);
        if (state.queue.length) await sleep(delayMs);
      }
    } catch (e) {
      state.error = e.message || String(e);
      state.queue = [];
      state.counts = {};
      console.warn('[R2C diary]', e);
    } finally {
      state.running = false;
      state.current = null;
      state.abort = null;
      flushNow();
      releaseLock();
      scheduleRender();
    }
  }

  // Stop: cancel the request in flight and everything queued. Days already read stay cached.
  // Nothing is read again until Start reading (or a page reload).
  function stopReading(fromOtherTab) {
    if (!fromOtherTab) save('stop', { at: Date.now(), tab: tabId });
    state.paused = true;
    state.queue = [];
    state.counts = {};
    if (state.abort) state.abort.abort();
    flushNow();
    render();
  }

  // Auto workshops: the next two months, starting with the one on screen.
  function queueAutoWorkshops() {
    const viewed = new Set(viewedWorkshops().map(norm));
    const autos = settings.workshops.filter((w) => w.auto)
      .sort((a, b) => viewed.has(norm(b.code)) - viewed.has(norm(a.code)));
    for (const w of autos) enqueue(w.code, horizonKeys(), false);
  }

  function startReading() {
    state.paused = false;
    state.error = '';
    ensureView();
    queueAutoWorkshops();
    render();
  }

  // ---------- what is on screen ----------
  const viewedWorkshops = () => (settings.view === 'team' ? settings.teamWorkshops : [settings.personWorkshop]).filter(Boolean);
  const viewedWorkshop = () => viewedWorkshops()[0] || '';

  function currentPeriod() {
    const today = new Date();
    const raw = settings.preset === 'custom' && settings.from && settings.to
      ? { from: fromDayKey(settings.from), to: fromDayKey(settings.to) }
      : presetRange(settings.preset, today);
    return clampPeriod(raw.from, raw.to, today, DEFAULTS.maxMonthsAhead);
  }
  const periodKeys = () => { const p = currentPeriod(); return datesBetween(p.from, p.to).map(dayKey); };

  function dropQueued(keep) {
    const removed = state.queue.filter((q) => !keep(q));
    if (!removed.length) return;
    state.queue = state.queue.filter(keep);
    for (const q of removed) {
      const n = norm(q.code);
      const c = state.counts[n];
      if (c) { c.total -= 1; if (!state.queue.some((x) => norm(x.code) === n) && !(state.current && norm(state.current.code) === n)) delete state.counts[n]; }
    }
  }

  // Read the selected period first, then the rest of the 2-month window, for the workshops on screen
  // (in the order shown). Queued days beyond the 2-month window that the new view no longer needs are dropped.
  function ensureView() {
    const codes = viewedWorkshops();
    if (!codes.length) return;
    const shown = new Set(codes.map(norm));
    const hz = new Set(horizonKeys());
    const pk = new Set(periodKeys());
    dropQueued((q) => hz.has(q.key) || (shown.has(norm(q.code)) && pk.has(q.key)));
    // priority reads go to the front of the queue, so add them last workshop first
    for (const code of [...codes].reverse()) enqueue(code, periodKeys(), true);
    for (const code of codes) enqueue(code, horizonKeys(), false);
  }

  function refreshView() {
    state.error = '';
    state.paused = false;
    const codes = viewedWorkshops();
    for (const code of codes) {
      const c = getCache(code);
      for (const k of periodKeys()) if (c.days[k]) c.days[k].at = 'stale';
    }
    for (const code of [...codes].reverse()) enqueue(code, periodKeys(), true);
  }

  function refreshAll() {
    state.paused = false;
    for (const w of settings.workshops) {
      const c = getCache(w.code);
      for (const k of horizonKeys()) if (c.days[k]) c.days[k].at = 'stale';
      enqueue(w.code, horizonKeys(), viewedWorkshops().some((x) => norm(x) === norm(w.code)));
    }
  }

  function techList(code, keys) {
    const c = getCache(code);
    const map = new Map();
    const dayKeys = (keys && keys.some((k) => c.days[k]) ? keys : Object.keys(c.days)).filter((k) => c.days[k]).sort();
    for (const k of dayKeys) for (const t of c.days[k].techs) map.set(String(t.id), t);
    return [...map.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  function pickTech(code) {
    const list = techList(code);
    if (!list.length) return null;
    const saved = list.find((t) => String(t.id) === String(settings.techId));
    if (saved) return saved;
    const hint = DEFAULTS.technicianHint.toLowerCase();
    return list.find((t) => (t.first || t.name).toLowerCase().startsWith(hint)) || list[0];
  }

  function dayInfo(code, k, techId, now) {
    const c = getCache(code);
    const dd = c.days[k];
    if (!dd) {
      if (c.errors && c.errors[k]) return { kind: 'error', msg: c.errors[k] };
      return { kind: isQueued(code, k) ? 'queued' : 'missing' };
    }
    const stale = dd.at !== todayKey();
    const t = dd.techs.find((x) => String(x.id) === String(techId));
    if (!t) return { kind: 'absent', stale };
    const r = freeWindowsForDay(t, fromDayKey(k), { now, minMinutes: settings.minGapMinutes });
    return { kind: 'ok', stale, t, r };
  }

  function rawLines(code, k, info) {
    const lines = [];
    const c = getCache(code);
    if (c.errors && c.errors[k]) lines.push(`read error: ${c.errors[k]}`);
    if (c.days[k] && c.days[k].at !== todayKey()) lines.push(`read on an earlier day (${c.days[k].at}), updating`);
    if (c.days[k] && c.days[k].board) lines.push(`jobs updated from the board at ${fmtTime(new Date(c.days[k].board))}`);
    if (info.t) {
      const t = info.t;
      lines.push(`shift: ${t.ss} -> ${t.se} | workshopIsOpen=${t.wsOpen} openOnDate=${t.openOnDate} hours=${t.hours}`);
      lines.push(`board hours badge: allocatedHours=${t.alloc ?? '?'} availableHours=${t.avail ?? '?'}`);
      for (const [a, z, ref, st, abs, code] of t.t) {
        const tag = isVorPlaceholder(ref) ? ' [VOR placeholder, not counted]' : abs ? ` [absence ${abs}]` : '';
        lines.push(`task ${ref || '?'}${code ? ' code=' + code : ''}${tag}: ${a} -> ${z}${st != null ? ' status=' + st : ''}`);
      }
    }
    if (info.r && info.r.status === 'open') {
      const r = info.r;
      lines.push(`diary: scheduled ${fmtDuration(r.scheduledMinutes)} (technicianHours=${info.t ? info.t.hours : '?'}; shift start to end ${fmtDuration(r.shiftMinutes)}), `
        + `off ${fmtDuration(r.absenceMinutes)}, jobs ${fmtDuration(r.allocatedMinutes)} (counted in full; VOR placeholders left out: ${r.vorTasks}), `
        + `available ${r.availableMinutes < 0 ? '-' : ''}${fmtDuration(Math.abs(r.availableMinutes))}${r.todayCapped ? `, still ahead today ${fmtDuration(r.freeMinutes)}` : ''}, gaps listed ${fmtDuration(r.gapMinutes)}`);
    }
    if (info.r && info.r.holidayGaps && info.r.holidayGaps.length) lines.push(`diary: gap between two Off blocks (counted as available, check the booking): ${gapsText(info.r, fromDayKey(k))}`);
    if (info.r) for (const i of info.r.issues) lines.push(`note: ${i}`);
    return lines.join('\n') || 'nothing recorded';
  }

  // ---------- UI (inside a shadow root so the portal's CSS cannot clash) ----------
  const host = document.createElement('div');
  host.id = 'r2c-diary-host';
  document.body.appendChild(host);
  const root = host.attachShadow({ mode: 'open' });

  const css = `
    :host { all: initial; }
    * { box-sizing: border-box; font-family: "Segoe UI", Arial, sans-serif; }
    .fab { text-decoration: none; display: inline-block; position: fixed; right: 18px; bottom: 18px; z-index: 2147483000; background: #17abea; color: #fff; border: 0; border-radius: 22px; padding: 10px 16px; font-size: 14px; font-weight: 600; cursor: pointer; box-shadow: 0 3px 12px rgba(0,0,0,.25); }
    .fab:hover { background: #1299d3; }
    .fab .badge { font-weight: 400; opacity: .9; margin-left: 6px; }
    .panel { position: fixed; top: 0; right: 0; bottom: 0; width: 460px; max-width: 100vw; z-index: 2147483001; background: #fff; color: #1f2933; box-shadow: -6px 0 24px rgba(15,30,45,.22); display: flex; flex-direction: column; font-size: 13px; }
    .panel.wide { width: min(1280px, 98vw); }
    .panel.full { left: 0; width: 100vw; max-width: none; box-shadow: none; }
    .panel.full.person > :not(header) { width: min(940px, 100%); align-self: center; }
    header { background: linear-gradient(90deg, #1f2d3d, #2b4a66); color: #fff; padding: 10px 16px; display: flex; align-items: center; gap: 10px; flex: 0 0 auto; }
    header h2 { margin: 0; font-size: 16px; font-weight: 600; letter-spacing: .01em; }
    header .sub { font-size: 11px; opacity: .7; }
    header .grow { flex: 1; }
    header .hbtn { text-decoration: none; background: rgba(255,255,255,.12); color: #fff; border: 1px solid rgba(255,255,255,.28); border-radius: 14px; padding: 4px 12px; font-size: 12px; cursor: pointer; }
    header .hbtn:hover { background: rgba(255,255,255,.24); }
    header .x { background: transparent; color: #fff; border: 0; font-size: 20px; line-height: 1; cursor: pointer; padding: 0 2px; }
    .tabs { display: flex; align-items: center; padding: 10px 16px 4px; gap: 8px; }
    .seg { display: inline-flex; background: #eaf0f5; border-radius: 16px; padding: 2px; }
    .seg .tab { background: transparent; border: 0; color: #2b3a4a; padding: 5px 14px; font-size: 12px; cursor: pointer; border-radius: 14px; }
    .seg .tab.on { background: #fff; color: #0b6e99; font-weight: 600; box-shadow: 0 1px 3px rgba(0,0,0,.15); }
    .tabs .spacer { flex: 1; }
    .linkbtn { background: none; border: 0; color: #0b7fb0; cursor: pointer; font-size: 12px; text-decoration: underline; padding: 0 0 0 10px; }
    .controls { padding: 8px 16px 10px; border-bottom: 1px solid #e6eaee; display: flex; flex-wrap: wrap; gap: 8px 10px; align-items: flex-end; }
    .controls label { display: flex; flex-direction: column; gap: 3px; font-size: 11px; color: #5b6772; flex: 1 1 120px; min-width: 0; }
    .controls label.full { flex: 1 1 100%; }
    .panel.wide .controls label.full { flex: 2 1 260px; }
    .controls input, .controls select { font-size: 13px; padding: 4px 6px; border: 1px solid #c3ccd4; border-radius: 4px; width: 100%; background: #fff; }
    .controls .checks { flex: 1 1 100%; display: flex; gap: 14px; font-size: 12px; color: #444; }
    .controls .checks label { flex-direction: row; align-items: center; gap: 5px; flex: 0 0 auto; font-size: 12px; color: #444; }
    .controls .checks input { width: auto; }
    .wschips { flex: 1 1 100%; display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
    .wschips .lbl { font-size: 11px; color: #5b6772; margin-right: 2px; }
    .wschip { border: 1px solid #c7d6e2; background: #fff; color: #2b3a4a; border-radius: 14px; padding: 3px 11px; font-size: 12px; cursor: pointer; }
    .wschip:hover { border-color: #17abea; }
    .wschip.on { background: #17abea; border-color: #17abea; color: #fff; }
    .wschip.on::before { content: '\\2713  '; }
    .manage { padding: 8px 16px; border-bottom: 1px solid #e6eaee; background: #fafbfc; font-size: 12px; }
    .manage .ws { display: flex; align-items: center; gap: 8px; padding: 3px 0; }
    .manage .ws .nm { font-weight: 600; flex: 0 1 auto; }
    .manage .ws .meta { color: #777; flex: 1; }
    .manage .ws label { display: flex; align-items: center; gap: 4px; }
    .manage .ws .rm { background: none; border: 0; color: #a33; cursor: pointer; font-size: 15px; }
    .manage .add { display: flex; gap: 6px; margin-top: 6px; }
    .manage .add input { flex: 1; font-size: 13px; padding: 4px 6px; border: 1px solid #bbb; border-radius: 3px; }
    .manage .hint { color: #777; margin-top: 6px; }
    .btn { background: #17abea; color: #fff; border: 0; border-radius: 4px; padding: 5px 11px; cursor: pointer; font-size: 12px; white-space: nowrap; }
    .btn:hover { background: #1299d3; }
    .btn[disabled] { background: #9ccfe6; cursor: default; }
    .btn.stop { background: #c0392b; }
    .btn.ghost { background: #fff; color: #0b7fb0; border: 1px solid #9ccfe6; }
    .status { padding: 7px 16px; border-bottom: 1px solid #e6eaee; display: flex; justify-content: space-between; align-items: center; gap: 8px; color: #5b6772; font-size: 12px; }
    .msg { margin: 8px 16px 0; padding: 7px 9px; border-radius: 4px; font-size: 12px; }
    .msg.error { background: #fdecea; color: #8a1c12; }
    .msg.info { background: #fff8e1; color: #6b5200; }
    .summary { padding: 9px 16px; font-size: 13px; background: #f3f8fb; border-bottom: 1px solid #e6eaee; }
    .list { overflow-y: auto; flex: 1; padding: 0 0 20px; }
    .week { padding: 10px 16px 3px; font-size: 11px; text-transform: uppercase; letter-spacing: .05em; color: #7a8794; display: flex; justify-content: space-between; }
    .day { padding: 7px 16px; border-bottom: 1px solid #f0f2f4; }
    .day .d { font-weight: 600; display: flex; justify-content: space-between; }
    .day .d .tot { font-weight: 600; color: #1d7a34; }
    .day.none .d, .day.closed .d, .day.none .d .tot, .day.closed .d .tot { color: #9aa4ad; font-weight: 400; }
    .day.over .d .tot { color: #9b1c14; font-weight: 600; }
    .day.stale .d span:first-child::after { content: ' (earlier read)'; color: #b08900; font-weight: 400; font-size: 11px; }
    .chips { margin-top: 5px; display: flex; flex-wrap: wrap; gap: 5px; }
    .chip { background: #e6f6ea; color: #1d5e2c; border: 1px solid #b9e2c3; border-radius: 11px; padding: 2px 9px; font-size: 12px; }
    details { margin-top: 4px; font-size: 11px; color: #666; }
    details pre { white-space: pre-wrap; margin: 4px 0 0; font-family: Consolas, monospace; font-size: 11px; }
    .empty { padding: 20px 16px; color: #7a8794; }
    .grid-wrap { overflow: auto; flex: 1; position: relative; }
    table.grid { border-collapse: separate; border-spacing: 0; font-size: 12px; }
    .grid th, .grid td { border-right: 1px solid #edf0f3; border-bottom: 1px solid #edf0f3; text-align: center; padding: 0 2px; min-width: 38px; height: 28px; }
    .grid thead th { position: sticky; background: #f7f9fb; z-index: 2; color: #4a5866; }
    .grid thead tr.months th { top: 0; height: 26px; font-size: 12px; font-weight: 700; color: #1f2d3d; background: #e8f1f8; letter-spacing: .02em; text-align: left; padding: 0 8px; border-left: 2px solid #b9d3e6; white-space: nowrap; }
    .grid thead tr.months th .ml { position: sticky; left: 198px; }
    .grid thead tr.days th { top: 26px; height: 34px; font-size: 12px; line-height: 1.1; font-weight: 600; }
    .grid thead tr.days th .dow { display: block; font-weight: 400; color: #7a8794; font-size: 10px; }
    .grid thead th.we { background: #eef1f4; }
    .grid thead th.today { color: #0b6e99; box-shadow: inset 0 -3px 0 #17abea; }
    .grid .m1 { border-left: 2px solid #b9d3e6; }
    .grid .name { position: sticky; left: 0; background: #fff; text-align: left; width: 190px; min-width: 190px; max-width: 190px; padding: 0 10px; z-index: 1; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .grid thead th.name { top: 0; z-index: 3; background: #f7f9fb; vertical-align: bottom; padding-bottom: 7px; font-weight: 600; font-size: 12px; border-left: 0; }
    .grid thead th.tot { top: 0; z-index: 2; border-left: 0; text-align: center; font-size: 11px; }
    .grid tbody tr:hover td.name { background: #f3f8fb; }
    .grid tr.grp td { background: #f3f7fa; text-align: left; font-weight: 600; color: #1f2d3d; height: 30px; border-top: 1px solid #dbe5ec; padding: 0; }
    .grid tr.grp td .gl { position: sticky; left: 0; display: inline-block; padding: 0 10px; border-left: 4px solid #17abea; line-height: 22px; }
    .grid tr.grp td .gm { font-weight: 400; color: #6b7885; margin-left: 8px; }
    .grid td.c { cursor: pointer; }
    .grid td.we { background: #fafbfc; }
    .grid td.f0 { color: #b8c0c8; }
    .grid td.f1 { background: #e6f6ea; color: #1d5e2c; }
    .grid td.f2 { background: #bfe8c9; color: #134a21; }
    .grid td.f3 { background: #86d19a; color: #0a2e13; font-weight: 600; }
    .grid td.closed, .grid td.absent { color: #c9d0d6; }
    .grid td.off { color: #8a5a00; background: #fff1d6; font-weight: 600; }
    .grid td.over { color: #9b1c14; background: #fde3e1; font-weight: 700; font-size: 11px; }
    .grid td.partoff { box-shadow: inset 4px 0 0 #f0a020; }
    .grid td.hgap { background-image: linear-gradient(225deg, #d93025 0 7px, transparent 7px); }
    .flagnote { margin-top: 3px; font-size: 11px; color: #b3261e; font-weight: 600; }
    .absnote { margin-top: 3px; font-size: 11px; color: #8a5a00; }
    .overnote { margin-top: 3px; font-size: 11px; color: #9b1c14; }
    .hrsnote { margin-top: 3px; font-size: 11px; color: #6b7885; }
    .chips .chiplbl { font-size: 11px; color: #7a8794; align-self: center; }
    .grid td.pending { color: #aab3bb; }
    .grid td.err { color: #b3261e; }
    .grid td.stale { font-style: italic; }
    .grid td.sel { outline: 2px solid #17abea; outline-offset: -2px; }
    .grid .tot { font-weight: 600; background: #f3f8fb; }
    .grid tfoot td { position: sticky; bottom: 0; background: #f3f8fb; font-weight: 600; z-index: 1; border-top: 1px solid #dbe5ec; }
    .grid tfoot td.name { z-index: 2; }
    .detail { border-top: 1px solid #dfe5ea; padding: 9px 16px; background: #fbfcfd; max-height: 34%; overflow-y: auto; }
    .detail .who { font-weight: 600; display: flex; justify-content: space-between; align-items: center; gap: 8px; }
    .legend { padding: 6px 16px; font-size: 11px; color: #6b7885; border-top: 1px solid #edf0f3; display: flex; flex-wrap: wrap; gap: 4px 16px; }
    .legend .sw { display: inline-block; width: 12px; height: 12px; border-radius: 2px; vertical-align: -2px; margin-right: 1px; border: 1px solid rgba(0,0,0,.06); }
    .legend .sw.f1 { background: #e6f6ea; } .legend .sw.f2 { background: #bfe8c9; } .legend .sw.f3 { background: #86d19a; }
    .legend .sw.off { background: #fff1d6; } .legend .sw.over { background: #fde3e1; }
    .legend .sw.partoff { background: #fff; box-shadow: inset 4px 0 0 #f0a020; }
    .legend .sw.hgap { background: #fff linear-gradient(225deg, #d93025 0 7px, transparent 7px); }
  `;

  function h(tag, props, ...children) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(props || {})) {
      if (k === 'class') el.className = v;
      else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else if (v === true) el.setAttribute(k, '');
      else if (v !== false && v != null) el.setAttribute(k, v);
    }
    for (const c of children.flat()) if (c != null && c !== false) el.append(c.nodeType ? c : document.createTextNode(String(c)));
    return el;
  }

  // ---------- render scheduling ----------
  let renderTimer = null;
  let lastRender = 0;
  const isEditing = () => { const a = root.activeElement; return !!a && /^(INPUT|SELECT)$/.test(a.tagName); };
  const badgeText = () => (state.paused ? '(stopped)' : state.running ? '(updating)' : '');
  // Stop while reading; Start reading after a stop; Refresh otherwise.
  function actionButton() {
    if (state.running && !state.paused) {
      return h('button', { class: 'btn stop act', onclick: () => stopReading(), title: 'Stop reading. Days already read are kept.' }, 'Stop');
    }
    if (state.paused) {
      return h('button', { class: 'btn act', disabled: !viewedWorkshop(), onclick: () => startReading(), title: 'Read what this view needs, then carry on with the Auto workshops' }, 'Start reading');
    }
    return h('button', { class: 'btn act', disabled: !viewedWorkshop(), onclick: () => refreshView(), title: 'Read the selected period again for the workshops shown' }, 'Refresh');
  }
  function updateStatusOnly() {
    const el = root.querySelector('.status-text');
    if (el) el.textContent = statusText();
    const badge = root.querySelector('.fab .badge');
    if (badge) badge.textContent = badgeText();
    const act = root.querySelector('.status .act');
    if (act) {
      const next = actionButton();
      if (next.textContent !== act.textContent) act.replaceWith(next);
    }
  }
  // soft: background progress; throttled, and never while you are using a control.
  function scheduleRender(soft) {
    if (!soft) { clearTimeout(renderTimer); renderTimer = null; render(); return; }
    updateStatusOnly();
    if (renderTimer) return;
    renderTimer = setTimeout(function tick() {
      if (isEditing()) { renderTimer = setTimeout(tick, 1500); return; }
      renderTimer = null;
      render();
    }, Math.max(0, 1200 - (Date.now() - lastRender)));
  }
  const change = (fn) => () => { fn(); persist(); render(); };

  function statusText() {
    if (state.paused) {
      return state.running
        ? 'Stopping...'
        : 'Reading stopped. Days already read are kept. Change the period or workshop, then press Start reading.';
    }
    if (state.waitingForTab) return 'Another R2C tab is updating the diary; this tab shows its results.';
    if (state.running) {
      const n = state.current ? norm(state.current.code) : Object.keys(state.counts)[0];
      const w = n && settings.workshops.find((x) => norm(x.code) === n);
      const c = n && state.counts[n];
      if (w && c) return `Reading ${getCache(w.code).name || w.code}: ${Math.min(c.done + 1, c.total)} of ${c.total} days`;
      return 'Updating';
    }
    const codes = viewedWorkshops();
    if (!codes.length) return 'No saved workshops. Add one under Workshops.';
    const parts = codes.map((code) => {
      const c = getCache(code);
      if (!c.readAt) return `${c.name || code}: not read yet`;
      const f = new Date(c.readAt);
      return `${c.name || code}: ${codes.length === 1 ? 'last read' : 'read'} ${sameDay(f, new Date()) ? 'today' : fmtDay(f)} ${fmtTime(f)}`;
    });
    const board = state.boardAt ? `. Board change copied in at ${fmtTime(state.boardAt)}` : '';
    return parts.join('; ') + board;
  }

  // ---------- render ----------
  function render() {
    lastRender = Date.now();
    const oldList = root.querySelector('.list, .grid-wrap');
    const keep = oldList ? [oldList.className, oldList.scrollTop, oldList.scrollLeft] : null;
    root.innerHTML = '';
    root.append(h('style', {}, css));

    // On the board the diary is only a button: a link that opens the diary's own tab, or brings it forward.
    if (!fullPage) {
      root.append(h('a', { class: 'fab', href: location.href.split('#')[0], target: TAB_NAME, title: 'Open the technician diary in its own tab' },
        'Diary', h('span', { class: 'badge' }, badgeText())));
      return;
    }

    const now = new Date();
    const period = currentPeriod();
    const team = settings.view === 'team';
    const panel = h('div', { class: 'panel full' + (team ? ' wide' : ' person') });

    panel.append(h('header', {}, h('h2', {}, 'Technician diary'), h('span', { class: 'sub' }, 'read-only')));

    panel.append(h('div', { class: 'tabs' },
      h('div', { class: 'seg' },
        h('button', { class: 'tab' + (team ? '' : ' on'), onclick: () => { settings.view = 'person'; persist(); render(); ensureView(); } }, 'One technician'),
        h('button', { class: 'tab' + (team ? ' on' : ''), onclick: () => { settings.view = 'team'; persist(); render(); ensureView(); } }, 'Team grid')),
      h('span', { class: 'spacer' }),
      h('button', { class: 'linkbtn', onclick: () => { settings.manage = !settings.manage; persist(); render(); if (settings.manage) primeDirectory(); } }, settings.manage ? 'Hide workshops' : 'Workshops')));

    panel.append(controlsBox(period, team));
    if (settings.manage) panel.append(manageBox());

    panel.append(h('div', { class: 'status' }, h('span', { class: 'status-text' }, statusText()), actionButton()));

    if (state.error) panel.append(h('div', { class: 'msg error' }, state.error));
    for (const code of viewedWorkshops()) {
      const wsErr = state.wsErrors[norm(code)];
      if (wsErr) panel.append(h('div', { class: 'msg error' }, wsErr));
    }
    if (state.storageWarning) panel.append(h('div', { class: 'msg info' }, state.storageWarning));
    for (const n of period.notes) panel.append(h('div', { class: 'msg info' }, n));

    const body = team ? teamView(now, period) : personView(now, period);
    for (const node of body) panel.append(node);
    root.append(panel);

    if (keep) {
      const el = root.querySelector('.list, .grid-wrap');
      if (el && el.className === keep[0]) { el.scrollTop = keep[1]; el.scrollLeft = keep[2]; }
    }
  }

  // ---------- own tab ----------
  // The Diary button is a link to this same Workshop Loading page with target TAB_NAME: a plain link,
  // so pop-up blockers do not stop it, and a second click goes to the same tab instead of a new one.
  // A page whose window name is TAB_NAME shows the diary full page and hides the board (the board
  // still loads its own data once there). The name survives reloads of that tab.
  const HIDE_BOARD_CSS = 'body > *:not(#r2c-diary-host) { display: none !important; } html, body { overflow: hidden !important; }';
  function enterFullPage() {
    const style = document.createElement('style');
    style.textContent = HIDE_BOARD_CSS;
    (document.head || document.documentElement).append(style);
    document.title = 'Technician diary';
  }

  function controlsBox(period, team) {
    const box = h('div', { class: 'controls' });
    if (team) {
      // One or more workshops in the grid; at least one stays selected.
      box.append(h('div', { class: 'wschips' }, h('span', { class: 'lbl' }, 'Workshops in the grid'),
        settings.workshops.map((w) => {
          const on = settings.teamWorkshops.some((x) => norm(x) === norm(w.code));
          return h('button', {
            class: 'wschip' + (on ? ' on' : ''),
            title: on ? (settings.teamWorkshops.length === 1 ? 'At least one workshop stays in the grid' : 'Remove from the grid') : 'Add to the grid',
            onclick: () => {
              if (on && settings.teamWorkshops.length === 1) return;
              settings.teamWorkshops = on ? settings.teamWorkshops.filter((x) => norm(x) !== norm(w.code)) : settings.teamWorkshops.concat(w.code);
              fixSelections();
              state.selected = null;
              persist(); render(); ensureView();
            },
          }, getCache(w.code).name || w.code);
        })));
    } else {
      const current = pickTech(settings.personWorkshop);
      const sel = h('select', {
        onchange: (ev) => {
          const [kind, code, id] = ev.target.value.split('|');
          settings.personWorkshop = code;
          settings.techId = kind === 't' ? id : null;
          persist(); render(); ensureView();
        },
      });
      for (const w of settings.workshops) {
        const techs = techList(w.code);
        const label = getCache(w.code).name || w.code;
        const group = h('optgroup', { label });
        if (!techs.length) {
          const loading = state.counts[norm(w.code)];
          group.append(h('option', { value: `w|${w.code}|`, selected: norm(w.code) === norm(settings.personWorkshop) },
            loading ? `${label} (reading...)` : `${label} (pick to read it)`));
        }
        for (const t of techs) {
          group.append(h('option', {
            value: `t|${w.code}|${t.id}`,
            selected: norm(w.code) === norm(settings.personWorkshop) && current && String(t.id) === String(current.id),
          }, t.name));
        }
        sel.append(group);
      }
      box.append(h('label', { class: 'full' }, 'Technician', sel));
    }

    const today = startOfDay(new Date());
    const maxDay = addDays(addMonths(today, DEFAULTS.maxMonthsAhead), -1);
    box.append(h('label', {}, 'Period',
      h('select', {
        onchange: (ev) => {
          settings.preset = ev.target.value;
          if (settings.preset === 'custom') { settings.from = dayKey(period.from); settings.to = dayKey(period.to); }
          persist(); render(); ensureView();
        },
      }, PRESETS.map(([v, t]) => h('option', { value: v, selected: v === settings.preset }, t)))));
    const dateInput = (which, value) => h('input', {
      type: 'date', value: dayKey(value), min: dayKey(today), max: dayKey(maxDay),
      onchange: (ev) => {
        if (!ev.target.value) return;
        settings.preset = 'custom';
        settings.from = which === 'from' ? ev.target.value : dayKey(period.from);
        settings.to = which === 'to' ? ev.target.value : dayKey(period.to);
        persist(); render(); ensureView();
      },
    });
    box.append(h('label', {}, 'From', dateInput('from', period.from)));
    box.append(h('label', {}, 'To', dateInput('to', period.to)));
    box.append(h('label', { title: 'Only filters the gaps listed under each day; the available hours do not depend on it' }, 'Shortest gap listed',
      h('select', { onchange: (ev) => { settings.minGapMinutes = Number(ev.target.value); persist(); render(); } },
        [30, 60, 90, 120, 180, 240].map((m) => h('option', { value: m, selected: m === settings.minGapMinutes }, fmtDuration(m))))));
    box.append(h('div', { class: 'checks' },
      team ? null : h('label', {}, h('input', { type: 'checkbox', checked: settings.onlyFree, onchange: (ev) => { settings.onlyFree = ev.target.checked; persist(); render(); } }), 'Only days with free time'),
      h('label', {}, h('input', { type: 'checkbox', checked: settings.diagnostics, onchange: (ev) => { settings.diagnostics = ev.target.checked; persist(); render(); } }), 'Show raw times')));
    return box;
  }

  async function primeDirectory() {
    if (state.directory && state.directory.day === todayKey()) return;
    try { await loadDirectory(false); state.dirError = ''; } catch (e) { state.dirError = e.message || String(e); }
    if (settings.manage) render();
  }

  function manageBox() {
    const box = h('div', { class: 'manage' });
    for (const w of settings.workshops) {
      const c = getCache(w.code);
      const n = norm(w.code);
      const techCount = techList(w.code).length;
      let meta = 'not read yet';
      if (state.wsErrors[n]) meta = 'not found in your workshop list';
      else if (state.counts[n]) meta = 'reading...';
      else if (c.readAt) { const f = new Date(c.readAt); meta = `${techCount} technician${techCount === 1 ? '' : 's'}, read ${sameDay(f, new Date()) ? 'today' : fmtDay(f)} ${fmtTime(f)}`; }
      box.append(h('div', { class: 'ws' },
        h('span', { class: 'nm' }, c.name || w.code),
        h('span', { class: 'meta' }, meta),
        h('label', { title: 'Read the next 2 months in the background on the first page open each day' },
          h('input', { type: 'checkbox', checked: !!w.auto, onchange: (ev) => { w.auto = ev.target.checked; persist(); if (w.auto) enqueue(w.code, horizonKeys(), false); render(); } }), 'Auto'),
        h('button', {
          class: 'rm', title: 'Remove this workshop from the diary',
          onclick: () => {
            settings.workshops = settings.workshops.filter((x) => norm(x.code) !== n);
            state.queue = state.queue.filter((q) => norm(q.code) !== n);
            delete state.counts[n];
            delete caches[n];
            drop(cacheKey(w.code));
            fixSelections(); persist(); render();
          },
        }, '×')));
    }
    const listId = 'r2c-diary-ws-list';
    const input = h('input', { list: listId, placeholder: 'Type a workshop name from your list', spellcheck: 'false' });
    const msg = h('div', { class: 'hint' });
    const add = async () => {
      const v = input.value.trim();
      if (!v) return;
      if (isSaved(v)) { msg.textContent = 'That workshop is already saved.'; return; }
      try { await loadDirectory(false); } catch (e) { msg.textContent = e.message || String(e); return; }
      const found = findInDirectory(v);
      if (!found) { msg.textContent = `"${v}" is not in your workshop list. Pick a name from the suggestions.`; return; }
      settings.workshops.push({ code: found.name, auto: false });
      persist(); render();
    };
    box.append(h('div', { class: 'add' }, input, h('button', { class: 'btn', onclick: add }, 'Add'),
      h('datalist', { id: listId }, (state.directory ? state.directory.list : []).map((w) => h('option', { value: w.name })))));
    box.append(msg);
    if (state.dirError) box.append(h('div', { class: 'hint' }, `Could not load your workshop list: ${state.dirError}`));
    box.append(h('div', { class: 'hint' }, 'Auto workshops are read in the background on the first page open each day. The others are read the first time you pick them that day.'),
      h('div', { class: 'hint' }, h('button', { class: 'btn ghost', disabled: state.running, onclick: () => refreshAll() }, 'Read all saved workshops again now')));
    return box;
  }

  // Part-day holiday or sickness on an open day, e.g. "Off 08:00 to 12:00".
  const absenceText = (r, day) => r.absences.map((a) => `${a.label} ${fmtClock(a.start, day)} to ${fmtClock(a.end, day)}`).join(', ');
  const absenceNote = (r, day) => (r && r.status === 'open' && r.absences && r.absences.length ? h('div', { class: 'absnote' }, absenceText(r, day)) : null);
  // A gap between two Off blocks (holidayGaps): counted as available, flagged so the booking can be checked.
  const hasHolidayGap = (r) => !!(r && r.status === 'open' && r.holidayGaps && r.holidayGaps.length);
  const gapsText = (r, day) => r.holidayGaps.map((g) => `${fmtClock(g.start, day)} to ${fmtClock(g.end, day)}`).join(', ');
  const holidayGapNote = (r, day) => (hasHolidayGap(r) ? h('div', { class: 'flagnote' },
    `Check the holiday booking: ${fmtDuration(r.holidayGaps.reduce((acc, g) => acc + g.minutes, 0))} between two Off blocks (${gapsText(r, day)}) is counted as available.`) : null);
  // The sum behind the number: "8 h 30 min scheduled - 4 h off - 2 h of jobs = 2 h 30 min available".
  function hoursText(r) {
    const parts = [`${fmtDuration(r.scheduledMinutes)} scheduled`];
    if (r.absenceMinutes) parts.push(`${fmtDuration(r.absenceMinutes)} off`);
    parts.push(`${fmtDuration(r.allocatedMinutes)} of jobs`);
    const result = r.availableMinutes < 0 ? `${fmtDuration(-r.availableMinutes)} over` : `${fmtDuration(r.availableMinutes)} available`;
    return `${parts.join(' \u2212 ')} = ${result}` + (r.todayCapped ? `; ${fmtDuration(r.freeMinutes)} of it is still ahead today` : '');
  }
  const hoursNote = (r) => (r && r.status === 'open' ? h('div', { class: r.overbooked ? 'overnote' : 'hrsnote' }, hoursText(r)) : null);
  const gapChips = (r, day) => (r && r.free.length ? h('div', { class: 'chips' }, h('span', { class: 'chiplbl' }, 'Gaps:'),
    r.free.map((g) => h('span', { class: 'chip' }, `${fmtClock(g.start, day)} to ${fmtClock(g.end, day)} (${fmtDuration(g.minutes)})`))) : null);
  const dayLabel = (r) => (r.overbooked ? overbookText(r.overbookedMinutes)
    : r.freeMinutes > 0 ? `${fmtDuration(r.freeMinutes)} available`
      : r.todayCapped ? 'No time left today' : 'Fully allocated');

  function personView(now, period) {
    const code = settings.personWorkshop;
    if (!code) return [h('div', { class: 'empty' }, 'Add a workshop under Workshops.')];
    const tech = pickTech(code);
    if (!tech) {
      const busy = state.counts[norm(code)];
      return [h('div', { class: 'empty' }, busy ? 'Reading this workshop. The first read takes about half a minute.' : `No technicians read yet for this workshop. Press ${state.paused ? 'Start reading' : 'Refresh'}.`)];
    }
    const keys = datesBetween(period.from, period.to).map(dayKey);
    const rows = [];
    let freeDays = 0;
    let minutes = 0;
    let unread = 0;
    let stale = 0;
    let over = 0;
    let flagged = 0;
    for (const k of keys) {
      const info = dayInfo(code, k, tech.id, now);
      if (info.kind === 'ok') { if (info.r.freeMinutes > 0) freeDays += 1; minutes += info.r.freeMinutes; if (info.r.overbooked) over += 1; if (hasHolidayGap(info.r)) flagged += 1; }
      if (info.kind === 'queued' || info.kind === 'missing' || info.kind === 'error') unread += 1;
      if (info.stale) stale += 1;
      rows.push({ k, day: fromDayKey(k), info });
    }
    const notes = [];
    if (unread) notes.push(`${unread} day${unread === 1 ? '' : 's'} not read yet`);
    if (stale) notes.push(`${stale} from an earlier read`);
    if (over) notes.push(`${over} day${over === 1 ? '' : 's'} overbooked`);
    if (flagged) notes.push(`${flagged} day${flagged === 1 ? '' : 's'} with a gap between two Off blocks to check`);
    const summary = h('div', { class: 'summary' },
      `${tech.name}, ${fmtDate(period.from)} to ${fmtDate(period.to)}: ${fmtDuration(minutes)} available in total, on ${freeDays} day${freeDays === 1 ? '' : 's'}.`
      + (notes.length ? ` (${notes.join(', ')}.)` : ''));

    const list = h('div', { class: 'list' });
    let week = null;
    let weekNode = null;
    let weekMinutes = 0;
    const flushWeek = () => { if (weekNode) weekNode.lastChild.textContent = weekMinutes ? `${fmtDuration(weekMinutes)} available` : 'nothing available'; };
    for (const { k, day, info } of rows) {
      const wk = dayKey(mondayOf(day));
      if (wk !== week) {
        flushWeek();
        week = wk;
        weekMinutes = 0;
        weekNode = h('div', { class: 'week' }, h('span', {}, `Week of ${fmtDay(mondayOf(day))}`), h('span', {}, ''));
        list.append(weekNode);
      }
      const r = info.r;
      if (r) weekMinutes += r.freeMinutes;
      const hasFree = r && r.freeMinutes > 0;
      if (settings.onlyFree && !hasFree && !settings.diagnostics && info.kind !== 'queued' && info.kind !== 'missing') continue;
      let label = '';
      let cls = 'day';
      if (info.kind === 'queued') { label = 'Reading...'; cls += ' none'; }
      else if (info.kind === 'missing') { label = 'Not read yet'; cls += ' none'; }
      else if (info.kind === 'error') { label = 'Could not read this day'; cls += ' closed'; }
      else if (info.kind === 'absent') { label = 'Not on the schedule'; cls += ' closed'; }
      else if (r.status === 'closed') { label = r.reason; cls += ' closed'; }
      else { label = dayLabel(r); cls += r.overbooked ? ' over' : hasFree ? '' : ' none'; }
      if (info.stale) cls += ' stale';
      const node = h('div', { class: cls },
        h('div', { class: 'd' }, h('span', {}, fmtDay(day)), h('span', { class: 'tot' }, label)),
        gapChips(r, day), absenceNote(r, day), holidayGapNote(r, day), hoursNote(r));
      if (settings.diagnostics) node.append(h('details', {}, h('summary', {}, 'Raw times'), h('pre', {}, rawLines(code, k, info))));
      list.append(node);
    }
    flushWeek();
    return [summary, list];
  }

  // One cell of the team grid: { node, free, over, flag }.
  function gridCell(code, t, k, day, now) {
    const info = dayInfo(code, k, t.id, now);
    const we = day.getDay() === 0 || day.getDay() === 6;
    let text = '';
    let cls = 'c' + (we ? ' we' : '') + (day.getDate() === 1 ? ' m1' : '');
    let title = `${t.name}, ${fmtDay(day)}`;
    let free = 0;
    let over = false;
    let flag = false;
    if (info.kind === 'queued' || info.kind === 'missing') { text = '\u2026'; cls += ' pending'; title += ': not read yet'; }
    else if (info.kind === 'error') { text = '!'; cls += ' err'; title += `: could not read (${info.msg})`; }
    else if (info.kind === 'absent') { text = ''; cls += ' absent'; title += ': not on the schedule'; }
    else if (info.r.reason === 'Off') { text = 'Off'; cls += ' off'; title += ': Off all shift'; }
    else if (info.r.status === 'closed') { text = '\u2013'; cls += ' closed'; title += `: ${info.r.reason}`; }
    else {
      const r = info.r;
      free = r.freeMinutes;
      if (r.overbooked) {
        over = true;
        text = overbookShort(r.overbookedMinutes);
        cls += ' over';
        title += `: ${overbookText(r.overbookedMinutes)}; ${hoursText(r)}`;
      } else {
        const ratio = r.scheduledMinutes ? r.freeMinutes / r.scheduledMinutes : 0;
        text = r.freeMinutes ? fmtHours(r.freeMinutes) : '0';
        cls += r.freeMinutes === 0 ? ' f0' : ratio >= 0.95 ? ' f3' : ratio >= 0.5 ? ' f2' : ' f1';
        title += `: ${dayLabel(r)}; ${hoursText(r)}`;
        if (r.free.length) title += `; gaps ${r.free.map((g) => `${fmtClock(g.start, day)} to ${fmtClock(g.end, day)}`).join(', ')}`;
      }
      if (r.absences.length) { cls += ' partoff'; title += `; ${absenceText(r, day)}`; }
      if (hasHolidayGap(r)) { flag = true; cls += ' hgap'; title += `; check the holiday booking: gap between two Off blocks ${gapsText(r, day)}`; }
    }
    if (info.stale) { cls += ' stale'; title += ' (earlier read)'; }
    const sel = state.selected && norm(state.selected.code) === norm(code) && String(state.selected.id) === String(t.id) && state.selected.key === k;
    if (sel) cls += ' sel';
    const node = h('td', { class: cls, title, onclick: () => { state.selected = { code, id: t.id, key: k }; render(); } }, text);
    return { node, free, over, flag };
  }

  function teamView(now, period) {
    const codes = settings.teamWorkshops.filter(isSaved);
    if (!codes.length) return [h('div', { class: 'empty' }, 'Add a workshop under Workshops.')];
    const days = datesBetween(period.from, period.to);
    const keys = days.map(dayKey);
    const groups = codes.map((code) => ({ code, name: getCache(code).name || code, techs: techList(code, keys) }));
    const count = groups.reduce((acc, g) => acc + g.techs.length, 0);
    if (!count) {
      const busy = codes.some((c) => state.counts[norm(c)]);
      return [h('div', { class: 'empty' }, busy ? 'Reading. The first read takes about half a minute per workshop.' : `No technicians read yet for ${codes.length === 1 ? 'this workshop' : 'these workshops'}. Press ${state.paused ? 'Start reading' : 'Refresh'}.`)];
    }
    const multi = groups.length > 1;
    const todayK = todayKey();

    // Header: one cell per month spanning its days, then a row of weekday and date.
    const monthRow = h('tr', { class: 'months' }, h('th', { class: 'name', rowspan: 2 }, `${count} technician${count === 1 ? '' : 's'}`));
    for (let i = 0; i < days.length;) {
      let j = i;
      while (j < days.length && days[j].getMonth() === days[i].getMonth() && days[j].getFullYear() === days[i].getFullYear()) j += 1;
      const full = `${MONTHS[days[i].getMonth()]} ${days[i].getFullYear()}`;
      monthRow.append(h('th', { class: 'month', colspan: j - i, title: full }, h('span', { class: 'ml' }, j - i >= 3 ? full : MON3[days[i].getMonth()])));
      i = j;
    }
    monthRow.append(h('th', { class: 'tot', rowspan: 2 }, 'Available', h('br'), 'hours'));
    const dayRow = h('tr', { class: 'days' });
    for (const d of days) {
      const cls = [d.getDay() === 0 || d.getDay() === 6 ? 'we' : '', dayKey(d) === todayK ? 'today' : '', d.getDate() === 1 ? 'm1' : ''].filter(Boolean).join(' ');
      dayRow.append(h('th', { class: cls, title: fmtDay(d) }, h('span', { class: 'dow' }, DOW3[d.getDay()].slice(0, 2)), String(d.getDate())));
    }

    const body = h('tbody');
    const dayTotals = keys.map(() => 0);
    let grand = 0;
    let overCells = 0;
    let flagCells = 0;
    for (const g of groups) {
      let meta = null;
      if (multi) {
        meta = h('span', { class: 'gm' });
        body.append(h('tr', { class: 'grp' }, h('td', { colspan: days.length + 2 }, h('span', { class: 'gl' }, g.name, meta))));
      }
      let groupTotal = 0;
      for (const t of g.techs) {
        const row = h('tr', {}, h('td', { class: 'name', title: multi ? `${t.name} (${g.name})` : t.name }, t.name));
        let total = 0;
        keys.forEach((k, i) => {
          const cell = gridCell(g.code, t, k, days[i], now);
          total += cell.free;
          dayTotals[i] += cell.free;
          if (cell.over) overCells += 1;
          if (cell.flag) flagCells += 1;
          row.append(cell.node);
        });
        groupTotal += total;
        row.append(h('td', { class: 'tot' }, fmtHours(total)));
        body.append(row);
      }
      grand += groupTotal;
      if (meta) {
        const reading = state.counts[norm(g.code)];
        meta.textContent = g.techs.length
          ? `${g.techs.length} technician${g.techs.length === 1 ? '' : 's'}, ${fmtHours(groupTotal)} available hours`
          : reading ? 'reading...' : 'not read yet';
      }
    }
    const foot = h('tr', {}, h('td', { class: 'name' }, multi ? 'Available hours, all shown' : 'Team available hours'));
    dayTotals.forEach((m, i) => foot.append(h('td', { class: days[i].getDate() === 1 ? 'm1' : '' }, m ? fmtHours(m) : '')));
    foot.append(h('td', { class: 'tot' }, fmtHours(grand)));

    const wrap = h('div', { class: 'grid-wrap' }, h('table', { class: 'grid' }, h('thead', {}, monthRow, dayRow), body, h('tfoot', {}, foot)));
    const label = multi ? `${groups.length} workshops` : groups[0].name;
    const out = [h('div', { class: 'summary' },
      `${label}, ${fmtDate(period.from)} to ${fmtDate(period.to)}: ${fmtHours(grand)} available hours across ${count} technician${count === 1 ? '' : 's'}.`
      + (overCells ? ` ${overCells} overbooked day${overCells === 1 ? '' : 's'}.` : '')
      + (flagCells ? ` ${flagCells} day${flagCells === 1 ? '' : 's'} with a gap between two Off blocks (red corner): check the holiday booking.` : '')), wrap];

    const s = state.selected;
    const sg = s && groups.find((g) => norm(g.code) === norm(s.code));
    if (sg && keys.includes(s.key)) {
      const t = sg.techs.find((x) => String(x.id) === String(s.id));
      if (t) {
        const day = fromDayKey(s.key);
        const info = dayInfo(sg.code, s.key, t.id, now);
        const r = info.r;
        let what = 'Not read yet';
        if (info.kind === 'error') what = 'Could not read this day';
        else if (info.kind === 'absent') what = 'Not on the schedule this day';
        else if (r && r.status === 'closed') what = r.reason === 'Off' ? 'Off all shift' : r.reason;
        else if (r) what = dayLabel(r);
        const detail = h('div', { class: 'detail' },
          h('div', { class: 'who' }, h('span', {}, `${t.name}${multi ? ` (${sg.name})` : ''}, ${fmtDay(day)}: ${what}`),
            h('button', { class: 'btn ghost', onclick: () => { settings.view = 'person'; settings.personWorkshop = sg.code; settings.techId = String(t.id); persist(); render(); ensureView(); } }, `Open ${t.first || t.name}'s diary`)),
          gapChips(r, day), absenceNote(r, day), holidayGapNote(r, day), hoursNote(r),
          settings.diagnostics ? h('details', { open: true }, h('summary', {}, 'Raw times'), h('pre', {}, rawLines(sg.code, s.key, info))) : null);
        out.push(detail);
      }
    }
    const sw = (cls) => h('i', { class: 'sw ' + cls });
    out.push(h('div', { class: 'legend' },
      h('span', {}, sw('f1'), sw('f2'), sw('f3'), ' available hours: scheduled hours minus allocated hours (jobs, holiday, sickness); darker means more of the day is free'),
      h('span', {}, sw('off'), ' Off: holiday or sickness uses up the scheduled hours'),
      h('span', {}, sw('partoff'), ' part-day holiday or sickness (the number is what is left)'),
      h('span', {}, sw('hgap'), ' gap between two Off blocks: counted as available, check the holiday booking'),
      h('span', {}, sw('over'), ' OB1, OB2, OB2+: overbooked by about that many hours'),
      h('span', {}, 'VOR placeholders are not jobs. \u2013 closed, \u2026 not read yet, italic: earlier read. Click a cell for the times.')));
    return out;
  }

  window.addEventListener('beforeunload', () => flushNow());
  window.addEventListener('pagehide', () => { unloading = true; flushNow(); releaseLock(); });
  window.addEventListener('pageshow', (ev) => { if (ev.persisted) { unloading = false; pump(); } });

  if (fullPage) enterFullPage();
  render();

  // Daily auto refresh: auto workshops read the next two months in the background,
  // starting with the one on screen. Other workshops are read when you pick them.
  setTimeout(() => {
    queueAutoWorkshops();
    if (fullPage) ensureView();
  }, testCfg.startDelayMs != null ? testCfg.startDelayMs : 3000);
})();
