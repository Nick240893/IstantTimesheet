// ==UserScript==
// @name         IstantTimesheet
// @namespace    http://tampermonkey.net/
// @version      2026-12-29.19-08
// @description  try to take over the world!
// @author       MrDblNИ
// @match        https://main.dpp9kycckl9u1.amplifyapp.com/*
// @run-at       document-idle
// @grant        none
// ==/UserScript==

(() => {
  'use strict';

  const TURNI = {
    '0': { from: '09:00', to: '18:00', hours: null },
    '1': { from: '22:00', to: '06:00', hours: null },
    '2': { from: '06:00', to: '14:00', hours: 8 },
    '3': { from: '14:00', to: '22:00', hours: null },
  };

  const copy = (value) => structuredClone(value);
  const own = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
  const keys = ['hours', 'timeSlot', 'strHour', 'repHour', 'orHour', 'coin', 'info'];
  const zero = () => ({ hour: 0, timeSlot: [] });
  const assert = (condition, message) => { if (!condition) throw new Error(message); };

  function canonical(value) {
    if (value === undefined) return 'undefined';
    if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
    if (value && typeof value === 'object') {
      return `{${Object.keys(value).sort().map(k => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
    }
    return JSON.stringify(value);
  }
  const same = (a, b) => canonical(a) === canonical(b);

  function rowId(row) {
    const id = row?.commessa?._id;
    assert(typeof id === 'string' && id.length > 0, 'ID della commessa mancante o non riconosciuto.');
    return id;
  }

  function isRC(row) { return row?.commessa?.code === 'RC'; }
  function normalRow(row) { return !isRC(row) && row?.commessa?.type !== 'SPECIAL'; }

  function calendar(state) {
    const modal = state.timesheetModal;
    assert(modal, 'Apri il timesheet mensile.');
    assert(!['TO_APPROVE', 'RESENDED', 'APPROVED', 'VALIDATED'].includes(modal.status),
      'Questo timesheet risulta già inviato/approvato. Usa una bozza modificabile.');
    const { year: rawYear, month: rawMonth, days } = state.timesheetModalState || {};
    const year = Number(rawYear), month = Number(rawMonth);
    assert(Number.isInteger(year) && year >= 2000 && year <= 2100 && Number.isInteger(month) && month >= 1 && month <= 12,
      'Mese/anno non riconosciuti.');
    const count = new Date(year, month, 0).getDate();
    assert(Array.isArray(days) && days.length === count && days.every((n, i) => Number(n) === i + 1),
      'Il calendario non è ancora completo. Rileggi lo stato.');
    const rows = state.commesse_selezionate;
    assert(Array.isArray(rows) && rows.length > 0, 'Seleziona prima la commessa di lavoro nel sito.');
    assert(new Set(rows.map(rowId)).size === rows.length, 'Commesse duplicate: impossibile identificare una riga univoca.');
    assert(rows.filter(isRC).length <= 1, 'Sono presenti più righe RC.');
    for (const row of rows) {
      assert(Number(row.month) === month && Number(row.year) === year && row.days?.length === count,
        'Una riga non corrisponde al mese aperto. Rileggi lo stato.');
    }
    return { year, month, count, key: `${year}-${month}/${modal === true ? 'nuovo' : modal._id || 'bozza'}` };
  }

  function weekday(cal, day) { return new Date(cal.year, cal.month - 1, day, 12).getDay(); }
  // Il sito disabilita le ore ordinarie anche nelle festività infrasettimanali.
  // Usiamo la stessa classificazione sia nel piano sia nella UI delle assenze.
  function isNonWorkingDay(cal, day, blockedDays) {
    return [0, 6].includes(weekday(cal, day)) || blockedDays[day - 1] === true;
  }
  function dateLabel(cal, day) {
    return new Date(cal.year, cal.month - 1, day, 12).toLocaleDateString('it-IT',
      { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
  }
  function shortDate(cal, day) {
    return `${String(day).padStart(2, '0')}/${String(cal.month).padStart(2, '0')}/${cal.year}`;
  }

  function minutes(text) {
    const m = /^([01]\d|2[0-3]):(00|30)$/.exec(text);
    assert(m, `Orario ${text || '(vuoto)'} non valido: usa HH:00 o HH:30.`);
    return Number(m[1]) * 60 + Number(m[2]);
  }

  function parseSlots(text, previous = []) {
    assert(Array.isArray(previous), 'Fasce esistenti in formato non riconosciuto.');
    const lines = String(text || '').trim().split(/[;\n]+/).map(s => s.trim()).filter(Boolean);
    const used = new Set();
    let nextId = Math.max(0, ...previous.map(s => Number.isInteger(s.id) ? s.id : 0)) + 1;
    return lines.map(line => {
      const m = /^(\d{2}:\d{2})\s*[-–]\s*(\d{2}:\d{2})$/.exec(line);
      assert(m, `Fascia non valida: ${line}. Esempio: 09:00-18:00.`);
      const start = minutes(m[1]), end = minutes(m[2]);
      assert(end > start, 'Per questa prova usa fasce nello stesso giorno; gli attraversamenti di mezzanotte richiedono un test dedicato.');
      const old = previous.find(s => s.hourFrom === m[1] && s.hourTo === m[2] && Number.isInteger(s.id) && !used.has(s.id));
      const id = old?.id ?? nextId++;
      used.add(id);
      return { ...(old || {}), id, hourFrom: m[1], hourTo: m[2] };
    });
  }

  function duration(slots, lunch = false) {
    const gross = slots.reduce((n, s) => n + minutes(s.hourTo) - minutes(s.hourFrom), 0);
    const subtract = lunch && slots.some(s => minutes(s.hourFrom) <= 780 && minutes(s.hourTo) >= 840);
    return (gross - (subtract ? 60 : 0)) / 60;
  }

  function checkOverlap(groups) {
    const slots = groups.flatMap(([label, values]) => values.map(s => ({ ...s, label })));
    for (let i = 0; i < slots.length; i++) {
      const a = slots[i], a0 = minutes(a.hourFrom), a1 = minutes(a.hourTo);
      assert(a1 > a0, 'È presente una fascia notturna o nulla: gestiscila con il sito in questa fase.');
      for (let j = 0; j < i; j++) {
        const b = slots[j];
        assert(Math.max(a0, minutes(b.hourFrom)) >= Math.min(a1, minutes(b.hourTo)),
          `Sovrapposizione: ${a.label} ${a.hourFrom}-${a.hourTo} e ${b.label} ${b.hourFrom}-${b.hourTo}. Il popup del sito la rifiuterebbe.`);
      }
    }
  }

  function hasActivity(day) {
    return Number(day.hours || 0) !== 0 || (day.timeSlot || []).length > 0 ||
      ['strHour', 'repHour', 'orHour'].some(k => Number(day[k]?.hour || 0) !== 0 || (day[k]?.timeSlot || []).length > 0) ||
      Number(day.coin || 0) !== 0;
  }
  function hasCauseContent(day) {
    return hasActivity(day) || String(day.info || '').trim() !== '';
  }
  function pruneEmptyCausalRows(rows, baseRows) {
    const removedRows = [], next = [];
    for (const row of rows) {
      if (!normalRow(row) && row.days.every(day => !hasCauseContent(day))) {
        const index = baseRows.findIndex(original => rowId(original) === rowId(row));
        if (index >= 0) removedRows.push({ index, row: copy(baseRows[index]) });
      } else next.push(row);
    }
    return { next, removedRows };
  }

  function cleared(day) {
    return { ...day, hours: 0, timeSlot: [], strHour: zero(), repHour: zero(), orHour: zero(), coin: 0 };
  }


  function assertUnchanged(state, plan) {
    assert(calendar(state).key === plan.cal.key, 'Il mese/timesheet è cambiato. Genera una nuova anteprima.');
    assert(canonical(state.commesse_selezionate) === plan.base, 'I dati sono cambiati dopo l’anteprima. Generala di nuovo.');
  }

  function withoutUiMetadata(row) {
    return { ...row, days: row.days.map(d => {
      const { isHoliday, commissionCode, ...rest } = d;
      return rest;
    }) };
  }


  function readCurrentProvider(startFiber) {
    let ancestor = startFiber;
    const seen = new Set();
    while (ancestor?.return && !seen.has(ancestor)) { seen.add(ancestor); ancestor = ancestor.return; }
    const root = ancestor?.stateNode?.current;
    assert(root, 'Radice React corrente non trovata.');
    const stack = [root], matches = [], visited = new Set();
    while (stack.length && visited.size < 30000) {
      const node = stack.pop();
      if (!node || visited.has(node)) continue;
      visited.add(node);
      if (node.tag === 10) {
        const value = node.memoizedProps?.value;
        if (Array.isArray(value) && Array.isArray(value[0]?.commesse_selezionate) && typeof value[1] === 'function') {
          matches.push({ state: value[0], dispatch: value[1] });
        }
      }
      if (node.sibling) stack.push(node.sibling);
      if (node.child) stack.push(node.child);
    }
    assert(!stack.length && matches.length === 1, 'Context React corrente non individuato in modo univoco.');
    return matches[0];
  }

  function visibleDialog(element) {
    if (!element.getClientRects().length || element.closest('[hidden], [aria-hidden="true"], [inert]')) return false;
    const style = element.ownerDocument.defaultView.getComputedStyle(element);
    return style.display !== 'none' && !['hidden', 'collapse'].includes(style.visibility);
  }

  function panelContainer(documentRoot) {
    const monthly = [...documentRoot.querySelectorAll('[role="dialog"]')].filter(d => {
      if (!d.querySelector('form input[role="spinbutton"]') || !d.getClientRects().length) return false;
      const style = d.ownerDocument.defaultView.getComputedStyle(d);
      return style.display !== 'none' && !['hidden', 'collapse'].includes(style.visibility);
    });
    return monthly.length === 1 ? monthly[0] : documentRoot.body || documentRoot.documentElement;
  }

  function inspectionRows(state, day) {
    return state.commesse_selezionate.map((row, index) => {
      const code = row.commessa.code || '';
      const name = isRC(row) ? 'Riposo compensativo' : row.commessa.enterprise || row.commessa.name || '';
      return { id: rowId(row), label: `${index + 1} — ${code} ${name}`.trim(),
        day: row.days[day - 1], automatic: isRC(row) };
    });
  }

  function locateTimesheet(documentRoot) {
    const dialogs = [...documentRoot.querySelectorAll('[role="dialog"]')];
    const candidates = dialogs.filter(d => visibleDialog(d) && d.querySelector('form input[role="spinbutton"]'));
    assert(candidates.length === 1, 'Apri un solo dettaglio mensile e chiudi gli eventuali popup del giorno, poi premi Rileggi.');
    const dialog = candidates[0];
    assert(!dialogs.some(d => d !== dialog && visibleDialog(d)),
      'Chiudi i popup visibili del sito prima di rileggere, applicare o annullare una prova.');
    return { dialog, input: dialog.querySelector('form input[role="spinbutton"]') };
  }

  function parseCodes(text, count) {
    assert(typeof text === 'string' && text.length <= 12000, 'Testo mancante o troppo lungo. Incolla solo una riga di turni.');
    const lines = text.replace(/\r\n?/g, '\n').split('\n').filter(l => l.trim() !== '');
    assert(lines.length >= 1 && lines.length <= 2, 'Incolla una sola riga; è ammessa anche la riga di trattini Markdown.');
    function cells(line) {
      if (line.includes('|')) {
        let s = line.trim();
        if (s.startsWith('|')) s = s.slice(1);
        if (s.endsWith('|')) s = s.slice(0, -1);
        return s.split('|').map(x => x.trim());
      }
      if (line.includes('\t')) return line.split('\t').map(x => x.trim());
      return line.trim().split(/ +/);
    }
    const values = cells(lines[0]);
    if (lines.length === 2) {
      const separator = cells(lines[1]);
      assert(lines[1].includes('|') && separator.length === values.length && separator.every(x => /^:?-+:?$/.test(x)),
        'La seconda riga deve contenere solo i separatori Markdown, con lo stesso numero di colonne.');
    }
    assert(values.length === count, `Letti ${values.length} codici, ma il mese richiede ${count} giorni. Nessun riempimento o taglio automatico.`);
    return values.map((value, i) => {
      const code = value.toUpperCase();
      assert(/^(R|0|1|2|3|F|A|X)$/.test(code), `Giorno ${i + 1}: ${value ? `codice non riconosciuto «${value}»` : 'cella vuota (non equivale a 0 o Riposo)'}.`);
      return code;
    });
  }

  function interval(slot) {
    const start = minutes(slot.hourFrom), rawEnd = minutes(slot.hourTo);
    assert(start !== rawEnd, 'Fascia con inizio uguale alla fine: durata ambigua.');
    return [start, rawEnd + (rawEnd < start ? 1440 : 0)];
  }
  function shiftSlot(config, previous = []) {
    const value = { hourFrom: config.from, hourTo: config.to };
    interval(value);
    const old = previous.find(s => s.hourFrom === value.hourFrom && s.hourTo === value.hourTo);
    const id = Number.isInteger(old?.id) ? old.id : Math.max(0, ...previous.map(s => Number.isInteger(s.id) ? s.id : 0)) + 1;
    return [{ ...(old || {}), id, ...value }];
  }
  function shiftHours(slots, lunch = false) {
    const gross = slots.reduce((sum, s) => { const [a, b] = interval(s); return sum + (b - a) / 60; }, 0);
    return gross - (lunch && slots.some(s => minutes(s.hourFrom) <= 780 && minutes(s.hourTo) >= 840) ? 1 : 0);
  }
  function shift2WithExtraHour(rule) {
    return { ...rule, to: clock((minutes(rule.to) + 60) % 1440) };
  }
  function slotsWithIds(configs, previous = []) {
    assert(Array.isArray(previous), 'Fasce esistenti in formato non riconosciuto.');
    const used = new Set();
    let nextId = Math.max(0, ...previous.map(s => Number.isInteger(s.id) ? s.id : 0)) + 1;
    return configs.map(config => {
      const value = { hourFrom: config.from, hourTo: config.to };
      interval(value);
      const old = previous.find(s => s.hourFrom === value.hourFrom && s.hourTo === value.hourTo && Number.isInteger(s.id) && !used.has(s.id));
      const id = old?.id ?? nextId++;
      used.add(id);
      return { ...(old || {}), id, ...value };
    });
  }
  function clock(value) {
    if (value === 1440) return '00:00';
    return `${String(Math.floor(value / 60)).padStart(2, '0')}:${String(value % 60).padStart(2, '0')}`;
  }
  function h24Complement(busySlots, previous = []) {
    const segments = [];
    for (const slot of busySlots) {
      const [start, end] = interval(slot);
      if (end <= 1440) segments.push([start, end]);
      else { segments.push([start, 1440]); segments.push([0, end - 1440]); }
    }
    segments.sort((a, b) => a[0] - b[0]);
    const merged = [];
    for (const segment of segments) {
      const last = merged.at(-1);
      if (last && segment[0] <= last[1]) last[1] = Math.max(last[1], segment[1]);
      else merged.push(segment.slice());
    }
    const gaps = [];
    let cursor = 0;
    for (const [start, end] of merged) {
      if (start > cursor) gaps.push([cursor, start]);
      cursor = Math.max(cursor, end);
    }
    if (cursor < 1440) gaps.push([cursor, 1440]);
    const configs = gaps.flatMap(([start, end]) => start === 0 && end === 1440
      ? [{ from: '00:00', to: '12:00' }, { from: '12:00', to: '00:00' }]
      : [{ from: clock(start), to: clock(end) }]);
    return slotsWithIds(configs, previous);
  }
  function selectedDays(rule, count, position) {
    const label = `Regola ${position + 1}`;
    if (rule.dayMode === 'range') {
      const from = Number(rule.dayFrom), to = Number(rule.dayTo);
      assert(Number.isInteger(from) && Number.isInteger(to) && from >= 1 && to <= count && from <= to,
        `${label}: intervallo giorni non valido (usa valori tra 1 e ${count}).`);
      return Array.from({ length: to - from + 1 }, (_, index) => from + index);
    }
    assert(rule.dayMode === 'specific', `${label}: scegli intervallo o giorni specifici.`);
    const result = new Set();
    const tokens = String(rule.days || '').trim().split(/[\s,;]+/).filter(Boolean);
    assert(tokens.length > 0, `${label}: indica almeno un giorno.`);
    for (const token of tokens) {
      const match = /^(\d{1,2})(?:[-–](\d{1,2}))?$/.exec(token);
      assert(match, `${label}: giorno o intervallo «${token}» non valido.`);
      const from = Number(match[1]), to = Number(match[2] || match[1]);
      assert(from >= 1 && to <= count && from <= to, `${label}: «${token}» è fuori dal mese.`);
      for (let day = from; day <= to; day++) result.add(day);
    }
    return [...result].sort((a, b) => a - b);
  }
  function extraSchedule(manage, rules, cal) {
    const days = Array.from({ length: cal.count }, () => ({ STR: [], REP: [] }));
    if (!manage) return { manage: false, days };
    assert(Array.isArray(rules) && rules.length <= 50, 'Numero di regole STR/REP non valido.');
    rules.forEach((rule, position) => {
      assert(['STR', 'REP'].includes(rule.kind), `Regola ${position + 1}: tipo non valido.`);
      const coverage = rule.kind === 'REP' ? rule.coverage : 'slot';
      assert(['slot', 'h24'].includes(coverage), `Regola ${position + 1}: copertura non valida.`);
      if (coverage === 'slot') interval({ hourFrom: rule.from, hourTo: rule.to });
      for (const day of selectedDays(rule, cal.count, position)) days[day - 1][rule.kind].push({ ...rule, coverage, position });
    });
    days.forEach((day, index) => {
      const h24 = day.REP.filter(rule => rule.coverage === 'h24');
      assert(h24.length <= 1 && (!h24.length || day.REP.length === 1),
        `Giorno ${index + 1}: H24 non può essere sovrapposto ad altre regole di reperibilità.`);
    });
    return { manage: true, days };
  }
  function validHours(value) {
    assert(value !== '' && value !== null && value !== undefined, 'Indica le ore per l’assenza.');
    const n = Number(value);
    assert(Number.isFinite(n) && n > 0 && n <= 8 && Number.isInteger(n * 2), 'Le ore devono essere maggiori di 0, al massimo 8, a passi di mezz’ora.');
    return n;
  }
  function causeCatalog(state) {
    const byId = new Map();
    for (const c of state.specialCommissions || []) {
      assert(typeof c._id === 'string' && c._id, 'Catalogo causali incompleto: premi Rileggi.');
      assert(!byId.has(c._id), 'Catalogo causali ambiguo.');
      byId.set(c._id, c);
    }
    return [...byId.values()];
  }
  function vacationCause(catalog) {
    const byCode = catalog.filter(c => String(c.code || '').trim().toUpperCase() === 'FE');
    const candidates = byCode.length === 1 ? byCode : catalog.filter(c =>
      String(c.enterprise || c.name || '').trim().toLocaleLowerCase('it-IT') === 'ferie');
    assert(candidates.length === 1, 'La causale Ferie non è disponibile in modo univoco nel catalogo del sito.');
    return candidates[0];
  }
  function causeInfo(previous, cause, cal, day) {
    const name = String(cause.enterprise || cause.name || cause.code || 'Causale').trim();
    const line = `${name} il ${shortDate(cal, day)}`;
    const current = String(previous || '').trim();
    return current.split(/\r?\n/).includes(line) ? current : [current, line].filter(Boolean).join('\n');
  }
  function newCauseRow(c, cal) {
    return { commessa: c, month: cal.month, year: cal.year,
      days: Array.from({ length: cal.count }, () => ({ hours: 0, strHour: zero(), orHour: zero(), repHour: zero(),
        commessa: c.code, commissionID: c._id, info: '' })) };
  }
  function workOverlaps(row, logicalH24Days = new Set()) {
    const all = [];
    row.days.forEach((day, index) => {
      for (const [label, slots] of [['ordinarie', day.timeSlot || []], ...['strHour', 'repHour', 'orHour'].map(k => [k, day[k]?.timeSlot || []])]) {
        for (const s of slots) { const [a, b] = interval(s); all.push({ a: index * 1440 + a, b: index * 1440 + b, label, day: index + 1 }); }
      }
    });
    all.sort((a, b) => a.a - b.a);
    const errors = [];
    for (let i = 0; i < all.length; i++) for (let j = i + 1; j < all.length && all[j].a < all[i].b; j++) {
      const logicalH24Boundary = all[i].day !== all[j].day &&
        (all[i].label === 'repHour' && logicalH24Days.has(all[i].day) || all[j].label === 'repHour' && logicalH24Days.has(all[j].day));
      if (logicalH24Boundary) continue;
      errors.push(`Sovrapposizione fra giorno ${all[i].day} (${all[i].label}) e giorno ${all[j].day} (${all[j].label}).`);
    }
    return errors;
  }

  function buildMonth(state, input) {
    const cal = calendar(state), monthKey = `${cal.year}-${String(cal.month).padStart(2, '0')}`;
    assert(input.month === monthKey, `Il mese indicato non coincide con il sito (${monthKey}).`);
    const codes = parseCodes(input.text, cal.count), catalog = causeCatalog(state);
    const main = state.commesse_selezionate.find(r => rowId(r) === input.projectId);
    assert(main && normalRow(main), 'Seleziona una commessa di lavoro.');
    assert(Array.isArray(input.blockedDays) && input.blockedDays.length === cal.count && input.blockedDays.every(x => typeof x === 'boolean'),
      'Non è stato possibile verificare quali celle siano modificabili.');
    const extras = extraSchedule(Boolean(input.manageExtras), input.extraRules || [], cal);
    let rows = state.commesse_selezionate.map(r => ({ ...r, days: r.days.slice() }));
    const edits = [], createdIds = new Set(), items = [], errors = [], warnings = [];
    const config = input.shifts || TURNI;
    function ensureRow(c) {
      let row = rows.find(r => rowId(r) === c._id);
      if (!row) { row = newCauseRow(c, cal); rows.push(row); createdIds.add(c._id); }
      return row;
    }
    function setDay(row, index, after) {
      const before = row.days[index];
      const fields = keys.filter(k => own(before, k) !== own(after, k) || !same(before[k], after[k]));
      if (fields.length) edits.push({ id: rowId(row), day: index + 1, fields, before: copy(before), after: copy(after) });
      row.days[index] = after;
    }
    codes.forEach((code, index) => {
      const day = index + 1, nonWorkingDay = isNonWorkingDay(cal, day, input.blockedDays), dayExtras = extras.days[index];
      const siteHoliday = input.blockedDays[index] && ![0, 6].includes(weekday(cal, day));
      const item = { day, code, date: dateLabel(cal, day), siteHoliday, changes: [], warnings: [] };
      items.push(item);
      try {
        const absence = code === 'A' || code === 'X', vacation = code === 'F', leave = absence || vacation;
        const resolution = input.absences?.[day];
        let cause = null, absenceHours = 0, absenceSlots = [];
        if (vacation) {
          cause = vacationCause(catalog);
          absenceHours = nonWorkingDay ? 0 : 8;
          absenceSlots = nonWorkingDay ? [] : shiftSlot(TURNI['0']);
          item.shift = nonWorkingDay ? 'Ferie · solo nota' : 'Ferie · 09:00–18:00';
        } else if (absence) {
          assert(resolution, 'Scegli la causale nella sezione Assenze.');
          cause = catalog.find(c => c._id === resolution.causeId && c.code !== 'RC');
          assert(cause, 'Scegli una causale dal catalogo del sito (diversa da RC).');
          if (nonWorkingDay) {
            item.shift = `${cause.enterprise || cause.name || cause.code} · solo nota`;
          } else {
            absenceHours = validHours(resolution.hours);
            assert(['none', 'slots'].includes(resolution.slotMode), 'Conferma se l’assenza richiede una fascia.');
            if (resolution.slotMode === 'slots') {
              absenceSlots = parseSlots(resolution.slots);
              assert(absenceSlots.length > 0, 'Inserisci la fascia dell’assenza.');
              checkOverlap([['assenza', absenceSlots]]);
            }
          }
        }
        for (const other of rows) {
          if (rowId(other) === input.projectId || isRC(other) || rowId(other) === cause?._id) continue;
          if (normalRow(other)) {
            assert(!hasActivity(other.days[index]), `Dati già presenti su un'altra commessa di lavoro (${other.commessa.code}): selezionala separatamente.`);
            continue;
          }
          setDay(other, index, { ...cleared(other.days[index]), info: '' });
        }
        const work = rows.find(r => rowId(r) === input.projectId);
        let nextWork = cleared(work.days[index]);
        if (code !== 'R' && !leave) {
          const rule = config[code];
          assert(rule, `Turno ${code} non configurato.`);
          const existingRep = Number(work.days[index].repHour?.hour || 0) !== 0 || (work.days[index].repHour?.timeSlot || []).length > 0;
          const hasReperibilita = extras.manage ? dayExtras.REP.length > 0 : existingRep;
          const appliedRule = code === '2' && !nonWorkingDay && !hasReperibilita ? shift2WithExtraHour(rule) : rule;
          const slots = shiftSlot(appliedRule, nonWorkingDay ? work.days[index].strHour?.timeSlot || [] : work.days[index].timeSlot || []);
          const gross = shiftHours(slots), calculated = shiftHours(slots, true);
          const hours = nonWorkingDay ? 0 : appliedRule.hours === null || appliedRule.hours === undefined || appliedRule.hours === '' ? calculated : validHours(appliedRule.hours);
          assert(nonWorkingDay || (hours > 0 && hours <= 8), 'Durata ordinaria non valida (0–8 ore).');
          nextWork = { ...work.days[index], hours, timeSlot: nonWorkingDay ? [] : slots,
            strHour: nonWorkingDay ? { ...(work.days[index].strHour || {}), hour: gross, timeSlot: slots } : extras.manage ? zero() : copy(work.days[index].strHour || zero()),
            repHour: extras.manage ? zero() : copy(work.days[index].repHour || zero()), orHour: nonWorkingDay ? zero() : copy(work.days[index].orHour || zero()) };
          item.shift = `${appliedRule.from}–${appliedRule.to}${minutes(appliedRule.to) < minutes(appliedRule.from) ? ' (+1 giorno)' : ''}`;
          const compactShift2 = code === '2' && !nonWorkingDay && hasReperibilita && hours === 8;
          if (!nonWorkingDay && hours !== calculated && !compactShift2) item.warnings.push(`Ore indicate ${hours}, ma le fasce valgono ${calculated} secondo il sito: la sottomissione può essere rifiutata.`);
          if (!nonWorkingDay && hours < 8) item.warnings.push(`${hours} ore ordinarie: il sito richiede 8 ore totali nel giorno. Non aggiungo causali o ore mancanti.`);
          if (!extras.manage && (work.days[index].strHour?.hour && !nonWorkingDay || work.days[index].repHour?.hour || work.days[index].orHour?.hour && !nonWorkingDay)) item.warnings.push('Extra preesistenti conservati: controllare i totali e le fasce.');
          if (nonWorkingDay && gross !== 8) item.warnings.push(`Straordinari conteggiati per durata intera: ${gross} ore, senza sottrarre la pausa.`);
        }
        let rc = rows.find(isRC);
        if (code === 'R' && !nonWorkingDay && !rc) {
          const candidates = catalog.filter(c => c.code === 'RC');
          assert(candidates.length === 1, 'RC non disponibile in modo univoco nel catalogo.');
          rc = ensureRow(candidates[0]);
        }
        if (extras.manage) {
          const previousStr = work.days[index].strHour?.timeSlot || [];
          const baseStr = nextWork.strHour?.timeSlot || [];
          const strConfigs = [...baseStr.map(slot => ({ from: slot.hourFrom, to: slot.hourTo })),
            ...dayExtras.STR.map(rule => ({ from: rule.from, to: rule.to }))];
          const strSlots = slotsWithIds(strConfigs, previousStr);
          nextWork.strHour = { ...(work.days[index].strHour || {}), hour: shiftHours(strSlots), timeSlot: strSlots };
          const previousRep = work.days[index].repHour?.timeSlot || [];
          const h24 = dayExtras.REP.find(rule => rule.coverage === 'h24');
          const repSlots = h24
            ? h24Complement([...(nextWork.timeSlot || []), ...strSlots, ...(nextWork.orHour?.timeSlot || [])], previousRep)
            : slotsWithIds(dayExtras.REP.map(rule => ({ from: rule.from, to: rule.to })), previousRep);
          nextWork.repHour = { ...(work.days[index].repHour || {}), hour: shiftHours(repSlots), timeSlot: repSlots };
        }
        setDay(work, index, nextWork);
        if (rc) setDay(rc, index, { ...cleared(rc.days[index]), ...(code === 'R' && !nonWorkingDay ? { hours: 8, timeSlot: shiftSlot(TURNI['0'], rc.days[index].timeSlot || []) } : {}) });
        if (cause) {
          const row = ensureRow(cause);
          const slots = vacation && !nonWorkingDay ? shiftSlot(TURNI['0'], row.days[index].timeSlot || []) : absenceSlots;
          const after = { ...cleared(row.days[index]), hours: absenceHours, timeSlot: slots, info: '' };
          if (nonWorkingDay) after.info = causeInfo('', cause, cal, day);
          setDay(row, index, after);
        }
        const total = rows.reduce((sum, row) => sum + Number(row.days[index].hours || 0), 0);
        if (!nonWorkingDay && total !== 8 && !item.warnings.some(w => w.includes('richiede 8'))) {
          item.warnings.push(`Totale ordinarie/causali ${total} ore: il sito richiede 8 ore nel giorno. Non aggiungo ore o causali mancanti.`);
        }
        item.changes = edits.filter(e => e.day === day).map(e => ({ label: rows.find(r => rowId(r) === e.id).commessa.code, before: e.before, after: e.after }));
        item.result = `${nonWorkingDay ? 'STR' : 'Ord'} ${nonWorkingDay ? nextWork.strHour?.hour || 0 : nextWork.hours}h${rc && code === 'R' && !nonWorkingDay ? ' · RC 8h' : ''}${cause ? ` · ${cause.enterprise || cause.code} ${absenceHours}h` : ''}${extras.manage && !nonWorkingDay && nextWork.strHour?.hour ? ` · STR ${nextWork.strHour.hour}h` : ''}${extras.manage && nextWork.repHour?.hour ? ` · REP ${nextWork.repHour.hour}h` : ''}`;
        item.warnings.forEach(w => warnings.push(`Giorno ${day}: ${w}`));
      } catch (error) { item.error = error.message; errors.push(`Giorno ${day}: ${error.message}`); }
    });
    const logicalH24Days = new Set(extras.days.flatMap((day, index) => day.REP.some(rule => rule.coverage === 'h24') ? [index + 1] : []));
    try { errors.push(...workOverlaps(rows.find(r => rowId(r) === input.projectId), logicalH24Days)); } catch (e) { errors.push(`Controllo fasce esistenti: ${e.message}`); }
    const pruned = pruneEmptyCausalRows(rows, state.commesse_selezionate), keptIds = new Set(pruned.next.map(rowId));
    const finalEdits = edits.filter(edit => keptIds.has(edit.id));
    return { cal, month: monthKey, codes, items, errors, warnings, edits: finalEdits, next: pruned.next, removedRows: pruned.removedRows,
      base: canonical(state.commesse_selezionate), catalogBase: canonical(state.specialCommissions || []),
      createdRows: pruned.next.filter(r => createdIds.has(rowId(r))).map(copy) };
  }

  function buildResetPlan(state) {
    const cal = calendar(state), month = `${cal.year}-${String(cal.month).padStart(2, '0')}`;
    const edits = [];
    const clearedRows = state.commesse_selezionate.map(row => ({ ...row, days: row.days.map((before, index) => {
      const after = { ...cleared(before), info: '' };
      const fields = keys.filter(k => own(before, k) !== own(after, k) || !same(before[k], after[k]));
      if (fields.length) edits.push({ id: rowId(row), day: index + 1, fields, before: copy(before), after: copy(after) });
      return after;
    }) }));
    const pruned = pruneEmptyCausalRows(clearedRows, state.commesse_selezionate), keptIds = new Set(pruned.next.map(rowId));
    return { cal, month, codes: [], items: [], errors: [], warnings: [], edits: edits.filter(edit => keptIds.has(edit.id)), next: pruned.next,
      base: canonical(state.commesse_selezionate), catalogBase: canonical(state.specialCommissions || []), createdRows: [], removedRows: pruned.removedRows };
  }

  function assertMonthFresh(state, p) {
    assert(!p.errors.length, 'Risolvi tutti gli errori prima di applicare.');
    assertUnchanged(state, p);
    assert(canonical(state.specialCommissions || []) === p.catalogBase, 'Il catalogo causali è cambiato: rigenera l’anteprima.');
  }
  function undoMonth(state, p) {
    assert(calendar(state).key === p.cal.key, 'Annullamento consentito solo nello stesso mese/timesheet.');
    const rows = state.commesse_selezionate;
    for (const removed of p.removedRows || []) {
      assert(!rows.some(row => rowId(row) === rowId(removed.row)),
        `La riga ${removed.row.commessa.code || removed.row.commessa.enterprise} è stata aggiunta di nuovo. Ripristino interrotto per non duplicarla.`);
    }
    for (const e of p.edits) {
      const current = rows.find(r => rowId(r) === e.id)?.days[e.day - 1];
      assert(current && e.fields.every(k => own(current, k) === own(e.after, k) && same(current[k], e.after[k])),
        `Giorno ${e.day}: modifiche più recenti rilevate. Ripristino interrotto senza sovrascriverle.`);
    }
    const removable = new Set(p.createdRows.filter(r => {
      const now = rows.find(x => rowId(x) === rowId(r));
      return now && same(withoutUiMetadata(now), withoutUiMetadata(r));
    }).map(rowId));
    const restored = rows.filter(r => !removable.has(rowId(r))).map(r => {
      const relevant = p.edits.filter(e => e.id === rowId(r));
      if (!relevant.length) return r;
      const days = r.days.slice();
      for (const e of relevant) {
        const d = { ...days[e.day - 1] };
        for (const k of e.fields) { if (own(e.before, k)) d[k] = copy(e.before[k]); else delete d[k]; }
        days[e.day - 1] = d;
      }
      return { ...r, days };
    });
    for (const removed of [...(p.removedRows || [])].sort((a, b) => a.index - b.index)) {
      restored.splice(Math.min(removed.index, restored.length), 0, copy(removed.row));
    }
    return restored;
  }

  if (typeof window === 'undefined') {
    module.exports = { TURNI, parseCodes, interval, shiftHours, shiftSlot, slotsWithIds, h24Complement, selectedDays, extraSchedule, buildMonth, buildResetPlan, undoMonth, assertMonthFresh, causeCatalog, same };
    return;
  }
  const hostId = 'codex-timesheet-import-turni';
  if (document.getElementById(hostId)) return;
  const triggerHost = document.createElement('div'); triggerHost.id = hostId;
  triggerHost.style.cssText = 'display:block;position:relative;z-index:2147483647;margin-right:12px';
  const triggerUi = triggerHost.attachShadow({ mode: 'open' });
  triggerUi.innerHTML = `<style>*{box-sizing:border-box}button{height:40px;padding:0 16px;border:1px solid #087768;border-radius:6px;background:#fff;color:#087768;font:600 14px system-ui;cursor:pointer;white-space:nowrap}button[aria-expanded="true"]{background:#087768;color:#fff}button:focus-visible{outline:3px solid #65c8b8;outline-offset:2px}</style><button id="toggle" type="button" aria-expanded="false" aria-controls="codex-turni-panel">Turni</button>`;
  const host = document.createElement('div'); host.id = `${hostId}-panel`;
  host.style.cssText = 'display:none;position:fixed;right:12px;bottom:64px;z-index:2147483646;pointer-events:none';
  const ui = host.attachShadow({ mode: 'open' });
  ui.innerHTML = `
  <style>
    *{box-sizing:border-box}section{pointer-events:auto;display:flex;flex-direction:column;width:min(1040px,calc(100vw - 24px));height:var(--panel-max-height,calc(100vh - 100px));max-height:var(--panel-max-height,calc(100vh - 100px));overflow:hidden;background:#fff;color:#17332c;border:2px solid #087768;border-radius:10px;box-shadow:0 12px 40px #0005;font:13px/1.45 system-ui}
    header{display:flex;flex:0 0 auto;align-items:center;padding:10px 14px;background:#087768;color:white;gap:14px}header strong{flex:1}#body{flex:1 1 auto;min-height:0;padding:14px;overflow-x:hidden;overflow-y:auto;overscroll-behavior-y:contain;scrollbar-gutter:stable;touch-action:pan-y}
    p{margin:8px 0}label{display:block;margin:8px 0 3px;font-weight:600}input,select,textarea{font:inherit;color:inherit;border:1px solid #abc5bb;border-radius:5px;padding:6px;background:white;width:100%}
    textarea{font-family:Consolas,monospace;resize:vertical}button{font:600 13px system-ui;border:0;border-radius:5px;background:#087768;color:#fff;padding:8px 10px;cursor:pointer}button:disabled{opacity:.4;cursor:default}.danger{background:#fff0ee;color:#932020;border:1px solid #c76a62}
    .actions,.grid{display:flex;gap:10px;flex-wrap:wrap}.grid>div{flex:1;min-width:180px}.actions{margin:10px 0}.secondary{background:#e1ece7;color:#17332c}.check{display:flex;align-items:flex-start;gap:8px}.check input{width:auto;margin-top:3px}.extra-rule{padding:10px;border:1px solid #abc5bb;border-radius:7px;margin:8px 0;background:#f8fbf9}.extra-rule>strong{display:block;margin-bottom:4px}.rule-days,.rule-hours{display:flex;gap:8px;flex-wrap:wrap}.rule-days>*,.rule-hours>*{flex:1;min-width:120px}#extra-rules.inactive{opacity:.55}#message-bar{flex:0 0 auto;overflow:hidden;padding:6px 14px;border-top:1px solid #abc5bb;background:#f8fbf9}#alerts{max-height:54px;overflow-y:auto;overscroll-behavior:contain;scrollbar-gutter:stable}#alerts>div,#message-bar>p{margin:0 0 4px}#message-bar>:last-child{margin-bottom:0}#action-bar{display:flex;flex:0 0 auto;align-items:center;gap:10px;flex-wrap:wrap;padding:10px 14px;background:#087768;border-top:1px solid #065e53}#action-bar button{background:#fff;color:#087768;border:1px solid #fff}#action-bar .secondary{background:#e1ece7;color:#17332c;border-color:#e1ece7}#action-bar .danger{background:#fff0ee;color:#932020;border-color:#c76a62}
    table{width:100%;border-collapse:collapse;font-size:12px}th,td{text-align:left;padding:6px;vertical-align:top;border-bottom:1px solid #dbe5e0}th{background:#eff5f2;position:sticky;top:0;z-index:1}td input{min-width:75px}
    #preview{overflow:visible;border:1px solid #dbe5e0;border-radius:6px}.comparison{min-width:0;table-layout:fixed}.comparison th:nth-child(1){width:14%}.comparison th:nth-child(2){width:13%}.comparison th:nth-child(3),.comparison th:nth-child(4){width:27%}.comparison th:nth-child(5){width:19%}.comparison td{overflow-wrap:anywhere}.day,.state{min-width:0}.row-state{margin-bottom:5px}.row-state strong{display:inline-block;min-width:42px}.ok{color:#176b3a;font-weight:700}.warning{color:#755400;background:#fff5d8;padding:8px}.error{color:#932020;background:#fff0ee;padding:8px}#errors,#warnings{white-space:pre-wrap}#status{padding:7px;background:#edf5f0;white-space:pre-wrap}#status.error{color:#932020;background:#fff0ee}
    details{margin:8px 0}summary{cursor:pointer;font-weight:600}pre{white-space:pre-wrap;font:12px/1.45 Consolas,monospace}small{color:#536d63}.absence{padding:8px;border:1px solid #dbe5e0;margin:6px 0}.hidden{display:none}
  </style>
  <section id="codex-turni-panel" aria-label="Importazione locale turni">
    <header><strong>${GM_info.script.name} · ${GM_info.script.version}</strong><button id="close-panel" type="button" aria-label="Chiudi pannello">Chiudi</button></header>
    <div id="body">
      <p id="context">Apri una bozza mensile nel sito.</p>
      <div class="grid"><div><label for="project">Commessa di lavoro</label><select id="project"></select></div><div><label for="month">Mese dei codici incollati</label><input id="month" type="month"></div></div>
      <label for="codes">Incolla la tua riga di turni (dal giorno 1)</label><textarea id="codes" rows="3" placeholder="| R | 2 | F | 3 | ... |"></textarea>
      <small>Codici: R riposo, 0–3 turno, F ferie automatiche, A/X assenza da specificare. Accetta tabella Markdown, tabulazioni o spazi. Celle vuote e codici sconosciuti bloccano l’importazione.</small>
      <details><summary id="shift-summary">Orari configurati</summary>
        <table><thead><tr><th>Codice</th><th>Inizio</th><th>Fine</th><th>Ore ordinarie</th><th>Calcolo del sito</th></tr></thead><tbody id="shift-settings"></tbody></table>
        <p class="warning">Turno 2: nei giorni feriali senza reperibilità aggiunge un’ora alla fine configurata. Con reperibilità, nei weekend e nei festivi usa la fascia configurata; sabato, domenica e festivi la contano come STR. I festivi infrasettimanali sono rilevati dalle celle ordinarie disabilitate dal sito.</p>
      </details>
      <details id="extras-panel" open><summary>Straordinari e reperibilità</summary>
        <label class="check"><input id="manage-extras" type="checkbox"> <span>Gestisci STR e REP con queste regole. Se attivo, l’elenco sostituisce i valori extra attuali del mese; una lista vuota li rimuove.</span></label>
        <div id="extra-rules" class="inactive"></div>
        <div class="actions"><button id="add-rep" type="button">+ Reperibilità</button><button id="add-str" type="button" class="secondary">+ Straordinario</button></div>
        <small>Ogni regola può coprire un intervallo inclusivo oppure giorni specifici, per esempio <code>1,3,7-9</code>. H24 riempie automaticamente le ore non occupate da lavoro, STR e ore recuperate. La fine a mezzanotte viene mostrata/salvata come 00:00.</small>
      </details>
      <div id="absences"></div>
      <p id="preview-title">Nessuna anteprima.</p><div id="preview"></div>
      <small>Applica sostituisce le causali precedenti nei giorni importati e rimuove le righe rimaste vuote. Azzera pulisce il mese e rimuove tutte le righe causali, lasciando la riga principale. L’ultima operazione resta annullabile. Nessun Salva/Sottometti automatico.</small>
      <details><summary>Ispeziona i dati attuali del sito</summary><div class="grid"><div><label for="inspect-row">Riga da ispezionare</label><select id="inspect-row"></select></div><div><label for="inspect-day">Giorno da ispezionare</label><select id="inspect-day"></select></div></div><pre id="inspector"></pre></details>
    </div>
    <aside id="message-bar" aria-label="Messaggi dell’importazione" aria-live="polite"><div id="alerts"><div id="errors" class="error hidden"></div><div id="warnings" class="warning hidden"></div></div><p id="status" role="status">Nessun dato modificato.</p></aside>
    <footer id="action-bar"><button id="apply" type="button" disabled>Applica mese localmente</button><button id="reset" class="danger" type="button" disabled>Azzera mese localmente</button><button id="undo" class="secondary" type="button" disabled>Annulla ultima modifica</button></footer>
  </section>`;
  const el = id => ui.getElementById(id);
  let loaded = null, parsed = null, plan = null, undo = null, busy = false, previewTimer = null;
  const status = (message, error = false) => { el('status').textContent = message; el('status').className = error ? 'error' : ''; };
  function options(element, values, selected) {
    element.replaceChildren(...values.map(([value, label]) => { const o = document.createElement('option'); o.value = value; o.textContent = label; return o; }));
    if (values.some(([value]) => String(value) === String(selected))) element.value = selected;
  }
  function context() {
    assert(!document.getElementById('codex-timesheet-workflow-test'), 'È attivo anche il vecchio editor: usa una sola versione per evitare conflitti.');
    const { dialog, input } = locateTimesheet(document);
    const key = Object.getOwnPropertyNames(input).find(k => /^__react(Fiber|InternalInstance)\$/.test(k));
    assert(key, 'Context React non accessibile.');
    return { ...readCurrentProvider(input[key]), dialog };
  }
  function snapshot() {
    const c = context(), cal = calendar(c.state);
    assert(loaded && loaded.cal.key === cal.key && loaded.dialog === c.dialog && loaded.dispatch === c.dispatch,
      'La bozza è cambiata: chiudi e riapri il pannello Turni per rileggere il sito.');
    const rows = c.state.commesse_selezionate;
    const index = rows.findIndex(r => rowId(r) === el('project').value);
    const forms = [...c.dialog.querySelectorAll('form')].filter(f => f.querySelector('input[role="spinbutton"]'));
    assert(index >= 0 && forms.length === rows.length, 'Griglia non allineata con le righe.');
    const fields = [...forms[index].querySelectorAll('input[role="spinbutton"]')];
    assert(fields.length === cal.count, 'Griglia giornaliera incompleta.');
    return { ...c, cal, blockedDays: fields.map(f => f.disabled) };
  }
  function hasPlanChanges(value) {
    return Boolean(value && (value.edits.length || value.createdRows.length || value.removedRows?.length));
  }
  function syncButtons() {
    el('apply').disabled = busy || !plan || plan.errors.length > 0 || !hasPlanChanges(plan);
    el('reset').disabled = busy || !loaded;
    el('undo').disabled = busy || !undo;
  }
  function invalidate(dropParsed = false) {
    plan = null;
    el('preview-title').textContent = 'Dati cambiati: rigenera l’anteprima.'; el('preview').replaceChildren();
    el('errors').classList.add('hidden');
    el('warnings').classList.add('hidden');
    status('Dati cambiati: aggiornamento dell’anteprima in corso.');
    if (dropParsed) { parsed = null; el('absences').replaceChildren(); }
    syncButtons();
  }
  function schedulePreview(dropParsed = false) {
    clearTimeout(previewTimer); previewTimer = null;
    invalidate(dropParsed);
    if (!loaded || !el('codes').value.trim()) return;
    previewTimer = setTimeout(() => { previewTimer = null; run(prepare); }, 250);
  }
  function shifts() {
    return Object.fromEntries(Object.keys(TURNI).map(code => [code, {
      from: el(`from-${code}`).value, to: el(`to-${code}`).value,
      hours: el(`hours-${code}`).value === '' ? null : Number(el(`hours-${code}`).value),
    }]));
  }
  function updateCalculations() {
    const rules = shifts();
    el('shift-summary').textContent = 'Orari configurati: ' + Object.entries(rules).map(([code, rule]) => {
      if (code !== '2') return `${code} = ${rule.from || '?'}–${rule.to || '?'}`;
      try {
        const extended = shift2WithExtraHour(rule);
        return `2 = ${extended.from}–${extended.to} feriali senza REP / ${rule.from}–${rule.to} con REP o weekend/festivi`;
      } catch (_) {
        return `2 = ${rule.from || '?'}–${rule.to || '?'}`;
      }
    }).join(' · ');
    for (const code of Object.keys(TURNI)) try {
      const slots = shiftSlot(rules[code]);
      if (code === '2') {
        const extended = shift2WithExtraHour(rules[code]);
        const extendedSlots = shiftSlot(extended);
        el(`calculated-${code}`).textContent = `${shiftHours(extendedSlots, true)} ord. (${extended.from}–${extended.to}) / ${shiftHours(slots)} STR (${rules[code].from}–${rules[code].to})`;
      } else {
        el(`calculated-${code}`).textContent = `${shiftHours(slots, true)} ord. / ${shiftHours(slots)} STR${minutes(rules[code].to) < minutes(rules[code].from) ? ' · fine +1 giorno' : ''}`;
      }
    } catch (e) { el(`calculated-${code}`).textContent = e.message; }
  }
  let extraRuleId = 0;
  function syncExtraRule(box) {
    const specific = box.querySelector('.rule-day-mode').value === 'specific';
    box.querySelector('.range-fields').classList.toggle('hidden', specific);
    box.querySelector('.specific-field').classList.toggle('hidden', !specific);
    const manual = box.dataset.kind === 'STR' || box.querySelector('.rule-coverage').value === 'slot';
    box.querySelector('.rule-hours').classList.toggle('hidden', !manual);
  }
  function syncExtraActive() {
    el('extra-rules').classList.toggle('inactive', !el('manage-extras').checked);
  }
  function addExtraRule(kind) {
    const id = ++extraRuleId, count = loaded?.cal.count || 31;
    const box = document.createElement('div'); box.className = 'extra-rule'; box.dataset.kind = kind; box.dataset.id = id;
    box.innerHTML = `<strong>${kind === 'REP' ? 'Reperibilità' : 'Straordinario'}</strong>
      <div class="rule-days"><label>Giorni<select class="rule-day-mode" aria-label="Selezione giorni regola ${id}"><option value="range">Intervallo</option><option value="specific">Giorni specifici</option></select></label>
      <span class="range-fields rule-days"><label>Dal giorno<input class="rule-day-from" type="number" min="1" max="${count}" step="1" value="1" aria-label="Dal giorno regola ${id}"></label><label>Al giorno<input class="rule-day-to" type="number" min="1" max="${count}" step="1" value="${count}" aria-label="Al giorno regola ${id}"></label></span>
      <label class="specific-field hidden">Elenco giorni<input class="rule-specific-days" type="text" placeholder="1,3,7-9" aria-label="Giorni specifici regola ${id}"></label>
      ${kind === 'REP' ? `<label>Copertura<select class="rule-coverage" aria-label="Copertura reperibilità regola ${id}"><option value="h24">H24: completa le ore libere</option><option value="slot">Fascia manuale</option></select></label>` : '<input class="rule-coverage" type="hidden" value="slot">'}</div>
      <div class="rule-hours${kind === 'REP' ? ' hidden' : ''}"><label>Inizio<input class="rule-from" type="time" step="1800" value="${kind === 'REP' ? '18:00' : '18:00'}" aria-label="Inizio ${kind} regola ${id}"></label><label>Fine<input class="rule-to" type="time" step="1800" value="${kind === 'REP' ? '22:00' : '20:00'}" aria-label="Fine ${kind} regola ${id}"></label></div>
      <button type="button" class="danger remove-rule">Rimuovi regola</button>`;
    el('extra-rules').append(box);
    box.querySelectorAll('input,select').forEach(field => field.addEventListener('input', () => { syncExtraRule(box); schedulePreview(); }));
    box.querySelector('.remove-rule').addEventListener('click', () => { box.remove(); schedulePreview(); });
    el('manage-extras').checked = true; syncExtraActive(); syncExtraRule(box); schedulePreview();
  }
  function extraRules() {
    return [...el('extra-rules').querySelectorAll('.extra-rule')].map(box => ({
      kind: box.dataset.kind,
      dayMode: box.querySelector('.rule-day-mode').value,
      dayFrom: box.querySelector('.rule-day-from').value,
      dayTo: box.querySelector('.rule-day-to').value,
      days: box.querySelector('.rule-specific-days').value,
      coverage: box.querySelector('.rule-coverage').value,
      from: box.querySelector('.rule-from').value,
      to: box.querySelector('.rule-to').value,
    }));
  }
  el('manage-extras').addEventListener('change', () => { syncExtraActive(); schedulePreview(); });
  el('add-rep').addEventListener('click', () => addExtraRule('REP'));
  el('add-str').addEventListener('click', () => addExtraRule('STR'));
  syncExtraActive();
  for (const [code, rule] of Object.entries(TURNI)) {
    const tr = document.createElement('tr');
    tr.innerHTML = `<td>${code}</td><td><input id="from-${code}" type="time" step="1800" aria-label="Inizio turno ${code}"></td><td><input id="to-${code}" type="time" step="1800" aria-label="Fine turno ${code}"></td><td><input id="hours-${code}" type="number" min="0.5" max="8" step="0.5" placeholder="Auto" aria-label="Ore ordinarie turno ${code}"></td><td id="calculated-${code}"></td>`;
    el('shift-settings').append(tr);
    el(`from-${code}`).value = rule.from; el(`to-${code}`).value = rule.to; el(`hours-${code}`).value = rule.hours ?? '';
    for (const name of ['from', 'to', 'hours']) el(`${name}-${code}`).addEventListener('input', () => { updateCalculations(); schedulePreview(); });
  }
  updateCalculations();
  function describe(day) {
    const slotText = values => (values || []).map(s => `${s.hourFrom}–${s.hourTo}`).join(', ') || '—';
    return `Ord ${day.hours || 0}h [${slotText(day.timeSlot)}]; STR ${day.strHour?.hour || 0}h [${slotText(day.strHour?.timeSlot)}]; REP ${day.repHour?.hour || 0}h [${slotText(day.repHour?.timeSlot)}]; recuperate ${day.orHour?.hour || 0}h; gettone ${day.coin || 0}${String(day.info || '').trim() ? `; info: ${String(day.info).trim()}` : ''}`;
  }
  function inspect(c) {
    const cal = calendar(c.state), day = Math.min(Number(el('inspect-day').value || 1), cal.count);
    options(el('inspect-day'), Array.from({ length: cal.count }, (_, i) => [i + 1, dateLabel(cal, i + 1)]), day);
    options(el('inspect-row'), inspectionRows(c.state, day).map(r => [r.id, r.label]), el('inspect-row').value);
    const row = c.state.commesse_selezionate.find(r => rowId(r) === el('inspect-row').value);
    el('inspector').textContent = row ? `${row.commessa.code} · giorno ${day}\n${describe(row.days[day - 1])}\n${JSON.stringify(Object.fromEntries(keys.map(k => [k, row.days[day - 1][k]])), null, 2)}` : '';
    el('context').textContent = `Sito: ${cal.month}/${cal.year} · ${c.state.commesse_selezionate.length} righe · ${cal.count} giorni`;
  }
  function read() {
    const c = context(), cal = calendar(c.state);
    const changedContext = !loaded || loaded.cal.key !== cal.key || loaded.dialog !== c.dialog || loaded.dispatch !== c.dispatch;
    options(el('project'), c.state.commesse_selezionate.filter(normalRow).map(r => [rowId(r), `${r.commessa.code} ${r.commessa.enterprise || ''}`]), el('project').value);
    if (changedContext || !el('month').value) el('month').value = `${cal.year}-${String(cal.month).padStart(2, '0')}`;
    loaded = { cal, dialog: c.dialog, dispatch: c.dispatch };
    invalidate(changedContext); inspect(c); status('Sito riletto. L’anteprima si aggiorna automaticamente quando modifichi codici, turni, assenze o regole STR/REP.');
  }
  function sourceKey(c) {
    // Ricrea le schede A/X se cambiano le festività rilevate nella griglia.
    return `${c.cal.key}\n${el('month').value}\n${el('codes').value}\n${c.blockedDays.map(Number).join('')}`;
  }
  function readCodes() {
    const c = snapshot();
    assert(el('month').value === `${c.cal.year}-${String(c.cal.month).padStart(2, '0')}`, 'Mese incollato e mese del sito non coincidono.');
    const codes = parseCodes(el('codes').value, c.cal.count), catalog = causeCatalog(c.state);
    const key = sourceKey(c);
    invalidate();
    if (parsed?.key === key && parsed.catalogBase === canonical(catalog)) { status(`${codes.length} codici letti. Scelte di assenza conservate.`); return; }
    parsed = { key, catalogBase: canonical(catalog) }; el('absences').replaceChildren();
    codes.forEach((code, index) => {
      if (code !== 'A' && code !== 'X') return;
      const day = index + 1, nonWorkingDay = isNonWorkingDay(c.cal, day, c.blockedDays), box = document.createElement('div'); box.className = 'absence'; box.dataset.day = day;
      const title = document.createElement('strong'); title.textContent = `${dateLabel(c.cal, day)} · ${code}: scegli come compilare l’assenza`;
      box.append(title);
      const fields = document.createElement('div');
      fields.innerHTML = `<label for="cause-${day}">Causale del giorno ${day}</label><select id="cause-${day}"></select>${nonWorkingDay ? `<small>Weekend/festivo: ore e fasce restano a zero; in info verrà aggiunto “nome causale il ${shortDate(c.cal, day)}”.</small>` : `<div class="grid"><div><label for="absence-hours-${day}">Ore assenza giorno ${day}</label><input id="absence-hours-${day}" type="number" min="0.5" max="8" step="0.5" value="8"></div><div><label for="slot-mode-${day}">Fascia assenza giorno ${day}</label><select id="slot-mode-${day}"><option value="">Da confermare</option><option value="none">Nessuna fascia richiesta</option><option value="slots" selected="selected">Inserisco una fascia</option></select></div></div><label for="absence-slots-${day}">Orari assenza giorno ${day} (se richiesti)</label><textarea id="absence-slots-${day}" rows="1" placeholder="09:00-18:00">09:00-18:00</textarea>`}`;
      const copyButton = document.createElement('button'); copyButton.type = 'button'; copyButton.className = 'secondary';
      copyButton.textContent = nonWorkingDay ? 'Copia causale negli altri A/X incompleti' : 'Copia dati negli altri A/X incompleti';
      copyButton.addEventListener('click', () => run(() => copyAbsence(day)));
      fields.append(copyButton);
      box.append(fields); el('absences').append(box);
      options(el(`cause-${day}`), [['', 'Scegli una causale…'], ...catalog.filter(cause => cause.code !== 'RC').map(cause => [cause._id, cause.enterprise || cause.code])]);
      fields.querySelectorAll('input,select,textarea').forEach(e => e.addEventListener('input', () => schedulePreview()));
    });
    status(`${codes.length} codici letti: ${codes.filter(c => c === 'R').length} riposi, ${codes.filter(c => c === 'F').length} ferie, ${codes.filter(c => c === 'A' || c === 'X').length} assenze da specificare. Controlla gli orari e genera l’anteprima.`);
  }
  function copyAbsence(sourceDay) {
    const source = el('absences').querySelector(`[data-day="${sourceDay}"]`);
    assert(source, 'Giorno sorgente non trovato. Rigenera la sezione Assenze.');
    const sourceCause = el(`cause-${sourceDay}`).value;
    assert(sourceCause, 'Scegli prima la causale da copiare.');
    const sourceHours = el(`absence-hours-${sourceDay}`), sourceMode = el(`slot-mode-${sourceDay}`), sourceSlots = el(`absence-slots-${sourceDay}`);
    if (sourceHours) {
      validHours(sourceHours.value);
      assert(['none', 'slots'].includes(sourceMode.value), 'Conferma prima se la fascia è richiesta.');
      if (sourceMode.value === 'slots') { const parsedSlots = parseSlots(sourceSlots.value); assert(parsedSlots.length, 'Inserisci prima la fascia da copiare.'); }
    }
    let copied = 0, weekdayNeedsDetails = 0;
    for (const target of el('absences').querySelectorAll('[data-day]')) {
      if (target === source) continue;
      const day = target.dataset.day, cause = el(`cause-${day}`), hours = el(`absence-hours-${day}`), mode = el(`slot-mode-${day}`), slots = el(`absence-slots-${day}`);
      const complete = Boolean(cause.value) && (!hours || Boolean(hours.value) && ['none', 'slots'].includes(mode.value) && (mode.value !== 'slots' || Boolean(slots.value.trim())));
      if (complete) continue;
      cause.value = sourceCause;
      if (hours && sourceHours) { hours.value = sourceHours.value; mode.value = sourceMode.value; slots.value = sourceSlots.value; }
      else if (hours) weekdayNeedsDetails++;
      copied++;
    }
    assert(copied > 0, 'Non ci sono altri A/X incompleti da compilare.');
    schedulePreview();
    status(`Dati copiati in ${copied} giorn${copied === 1 ? 'o' : 'i'} A/X incomplet${copied === 1 ? 'o' : 'i'}.${weekdayNeedsDetails ? ` ${weekdayNeedsDetails} ferial${weekdayNeedsDetails === 1 ? 'e richiede' : 'i richiedono'} ancora ore e fascia.` : ''}`);
  }
  function resolutions() {
    return Object.fromEntries([...el('absences').querySelectorAll('[data-day]')].map(box => {
      const d = box.dataset.day;
      return [d, { causeId: el(`cause-${d}`).value, hours: el(`absence-hours-${d}`)?.value || '', slotMode: el(`slot-mode-${d}`)?.value || '', slots: el(`absence-slots-${d}`)?.value || '' }];
    }));
  }
  function prepare() {
    let c = snapshot();
    const catalogBase = canonical(c.state.specialCommissions || []);
    if (parsed?.key !== sourceKey(c) || parsed.catalogBase !== catalogBase) {
      readCodes();
      c = snapshot();
    }
    invalidate();
    const p = buildMonth(c.state, { text: el('codes').value, month: el('month').value, projectId: el('project').value,
      shifts: shifts(), absences: resolutions(), blockedDays: c.blockedDays,
      manageExtras: el('manage-extras').checked, extraRules: extraRules() });
    plan = { ...p, dialog: c.dialog, dispatch: c.dispatch, blockedDays: c.blockedDays };
    const table = document.createElement('table'); table.className = 'comparison';
    table.innerHTML = '<thead><tr><th>Giorno</th><th>Turno</th><th>Attuale nel sito</th><th>Dopo l’importazione</th><th>Verifica</th></tr></thead>';
    const body = document.createElement('tbody'); table.append(body);
    function stateCell(rows, dayIndex) {
      const td = document.createElement('td'); td.className = 'state';
      const relevant = rows.filter(row => rowId(row) === el('project').value || hasCauseContent(row.days[dayIndex]));
      for (const row of relevant) {
        const line = document.createElement('div'); line.className = 'row-state';
        const strong = document.createElement('strong'); strong.textContent = row.commessa.code || row.commessa.enterprise || '?';
        line.append(strong, document.createTextNode(describe(row.days[dayIndex]))); td.append(line);
      }
      return td;
    }
    p.items.forEach(item => {
      const tr = document.createElement('tr');
      const date = document.createElement('td'); date.className = 'day'; date.textContent = item.date + (item.siteHoliday ? ' · Festivo (sito)' : '');
      const shift = document.createElement('td'); shift.textContent = `${item.code} · ${item.shift || (item.code === 'R' ? 'Riposo' : item.code === 'F' ? 'Ferie' : 'Assenza')}`;
      tr.append(date, shift, stateCell(c.state.commesse_selezionate, item.day - 1), stateCell(p.next, item.day - 1));
      const td = document.createElement('td'); td.textContent = item.error || item.result || 'Nessuna variazione';
      td.className = item.error ? 'error' : 'ok';
      if (item.warnings.length) { const w = document.createElement('p'); w.className = 'warning'; w.textContent = item.warnings.join(' '); td.append(w); }
      tr.append(td); body.append(tr);
    });
    el('preview').replaceChildren(table);
    el('preview-title').textContent = `${p.month}: ${p.codes.length} giorni · ${p.edits.length} celle-giorno da aggiornare · righe nuove: ${p.createdRows.map(r => r.commessa.enterprise || r.commessa.code).join(', ') || 'nessuna'} · righe vuote da rimuovere: ${(p.removedRows || []).map(x => x.row.commessa.enterprise || x.row.commessa.code).join(', ') || 'nessuna'}`;
    el('errors').textContent = p.errors.map(x => `ERRORE: ${x}`).join('\n');
    el('errors').classList.toggle('hidden', !p.errors.length);
    el('warnings').textContent = p.warnings.join('\n');
    el('warnings').classList.toggle('hidden', !p.warnings.length);
    status(p.errors.length ? `${p.errors.length} errori: Applica resta disabilitato finché non sono risolti.` : hasPlanChanges(p) ? 'Anteprima completa e valida: le causali precedenti saranno sostituite e le righe rimaste vuote saranno rimosse.' : 'Anteprima valida: i dati proposti coincidono già con quelli attuali.', p.errors.length > 0);
  }
  async function waitRows(expected, session) {
    const deadline = Date.now() + 2500;
    while (Date.now() < deadline) {
      const c = context();
      assert(c.dialog === session.dialog && c.dispatch === session.dispatch && calendar(c.state).key === session.cal.key, 'La bozza è cambiata durante la verifica.');
      if (same(c.state.commesse_selezionate, expected)) return c;
      await new Promise(resolve => setTimeout(resolve, 40));
    }
    throw new Error('Stato React non confermato. Chiudi e riapri il pannello Turni; nessun tentativo di applicazione ripetuto automaticamente.');
  }
  async function run(action) {
    if (busy) return;
    busy = true; ui.querySelectorAll('button:not(#close-panel),input,select,textarea').forEach(e => { e.disabled = true; });
    try { await action(); } catch (e) { status(e.message, true); }
    finally { busy = false; ui.querySelectorAll('button:not(#close-panel),input,select,textarea').forEach(e => { e.disabled = false; }); syncButtons(); }
  }
  el('codes').addEventListener('input', () => schedulePreview(true));
  el('month').addEventListener('input', () => schedulePreview(true));
  el('project').addEventListener('change', () => schedulePreview());
  for (const id of ['inspect-day', 'inspect-row']) el(id).addEventListener('change', () => run(() => inspect(context())));
  el('apply').addEventListener('click', () => run(async () => {
    const p = plan, c = snapshot();
    assert(p && !p.errors.length && hasPlanChanges(p), 'Genera un’anteprima valida prima di applicare.');
    assert(c.dialog === p.dialog && c.dispatch === p.dispatch && same(c.blockedDays, p.blockedDays), 'La finestra o le celle modificabili sono cambiate.');
    assertMonthFresh(c.state, p);
    undo = p; plan = null;
    c.dispatch({ type: 'SET_COMMESSE_SELEZIONATE', payload: p.next });
    const after = await waitRows(p.next, p);
    invalidate(); inspect(after); status(`Importazione ${p.month} applicata e riletta nello stato React. Nessun salvataggio o invio eseguito; controlla il confronto mensile prima di usare i pulsanti del sito.`);
  }));
  el('reset').addEventListener('click', () => run(async () => {
    const c = snapshot(), reset = buildResetPlan(c.state);
    const p = { ...reset, dialog: c.dialog, dispatch: c.dispatch, blockedDays: c.blockedDays };
    assertMonthFresh(c.state, p);
    if (!hasPlanChanges(p)) { status('Il mese è già completamente azzerato. Nessuna modifica eseguita.'); return; }
    undo = p; plan = null;
    c.dispatch({ type: 'SET_COMMESSE_SELEZIONATE', payload: p.next });
    const after = await waitRows(p.next, p);
    invalidate(); inspect(after); status(`Mese ${p.month} azzerato localmente: ore, fasce, extra, gettoni e note sono stati ripristinati ai valori vuoti. Nessun salvataggio o invio eseguito; puoi usare Annulla ultima modifica.`);
  }));
  el('undo').addEventListener('click', () => run(async () => {
    const p = undo, c = context();
    assert(p && c.dialog === p.dialog && c.dispatch === p.dispatch, 'Annullamento disponibile solo nella stessa finestra della bozza.');
    const next = undoMonth(c.state, p);
    c.dispatch({ type: 'SET_COMMESSE_SELEZIONATE', payload: next });
    const after = await waitRows(next, p); undo = null; invalidate(); inspect(after);
    status('Ultima modifica locale annullata e ripristino verificato. Le righe nuove con altre modifiche sono conservate.');
  }));
  let panelOpen = false;
  const toggle = triggerUi.getElementById('toggle');
  function positionPanel() {
    const rect = triggerHost.getBoundingClientRect();
    const visibleTop = rect.top >= 0 && rect.top < window.innerHeight ? rect.top : window.innerHeight - 12;
    host.style.bottom = `${Math.max(12, window.innerHeight - visibleTop + 8)}px`;
    host.style.setProperty('--panel-max-height', `${Math.max(160, visibleTop - 20)}px`);
  }
  function setPanelOpen(open) {
    panelOpen = Boolean(open);
    if (panelOpen) positionPanel();
    host.style.display = panelOpen ? 'block' : 'none';
    toggle.setAttribute('aria-expanded', String(panelOpen));
    toggle.textContent = panelOpen ? 'Chiudi turni' : 'Turni';
    clearTimeout(previewTimer); previewTimer = null;
    if (panelOpen) run(async () => { read(); if (el('codes').value.trim()) prepare(); });
  }
  function mount() {
    const target = panelContainer(document);
    const uploads = [...target.querySelectorAll('button')].filter(button => button.textContent.trim().toLocaleLowerCase('it-IT') === 'upload file');
    if (uploads.length !== 1 || target === document.body || target === document.documentElement) {
      if (triggerHost.isConnected || host.isConnected) { clearTimeout(previewTimer); previewTimer = null; loaded = null; parsed = null; plan = null; undo = null; }
      triggerHost.remove(); host.remove(); panelOpen = false; host.style.display = 'none';
      toggle.setAttribute('aria-expanded', 'false'); toggle.textContent = 'Turni';
      return;
    }
    const uploadWrapper = uploads[0].parentElement;
    if (triggerHost.parentNode !== uploadWrapper.parentNode || triggerHost.nextSibling !== uploadWrapper) uploadWrapper.before(triggerHost);
    if (host.parentNode !== target) target.append(host);
    if (panelOpen) positionPanel();
  }
  toggle.addEventListener('click', () => setPanelOpen(!panelOpen));
  el('close-panel').addEventListener('click', () => setPanelOpen(false));
  mount();
  new MutationObserver(mount).observe(document.documentElement, { childList: true, subtree: true });
  window.addEventListener('resize', positionPanel);
  window.addEventListener('scroll', () => { if (panelOpen) positionPanel(); }, { passive: true });
})();
