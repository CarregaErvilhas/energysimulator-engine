// Smart-meter file parser: turns a CSV export (15-min, 30-min or hourly
// readings; energy or power; interval or cumulative meter readings) into a
// full-year load array of 35,040 quarter-hour kWh values for the engine.
// Pure functions, runs in the browser; the file never leaves the device.
import { STEPS_PER_DAY, DAYS } from "./engine.js";

const STEPS = STEPS_PER_DAY * DAYS; // 35,040

/** Parse a date-time string in the common export formats. Returns ms or NaN. */
export function parseStamp(s) {
  s = String(s).trim().replace(/^"|"$/g, "");
  if (!s) return NaN;
  // ISO 8601 (with T or space, optional seconds and zone)
  let m = s.match(/^(\d{4})-(\d{2})-(\d{2})[T ](\d{1,2}):(\d{2})(?::(\d{2}))?/);
  if (m) return Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] || 0));
  // European: dd-mm-yyyy hh:mm or dd/mm/yyyy hh:mm or dd.mm.yyyy hh:mm
  m = s.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})(?:[T ,]+(\d{1,2}):(\d{2})(?::(\d{2}))?)?/);
  if (m) return Date.UTC(+m[3], +m[2] - 1, +m[1], +(m[4] || 0), +(m[5] || 0), +(m[6] || 0));
  // US: mm/dd/yyyy hh:mm (only when day > 12 is impossible to tell apart; we keep European first)
  m = s.match(/^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})/); // yyyymmddhhmm
  if (m) return Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]);
  if (!/[-/:T.]/.test(s) || /^-?[\d.,]+$/.test(s)) return NaN; // bare numbers are not dates
  const t = Date.parse(s);
  return Number.isFinite(t) ? t : NaN;
}

function toNumber(s, decimalComma = false) {
  s = String(s).trim().replace(/^"|"$/g, "").replace(/\s/g, "");
  if (!s) return NaN;
  // 1.234,56 (European) vs 1,234.56 (US) vs 12,5 — "0,400" is ambiguous and follows the file-level hint
  if (decimalComma && /^-?\d{1,3}(\.\d{3})+(,\d+)?$/.test(s)) s = s.replace(/\./g, "").replace(",", ".");
  else if (!decimalComma && /^-?\d{1,3}(,\d{3})+(\.\d+)?$/.test(s)) s = s.replace(/,/g, "");
  else if (/^-?\d+,\d+$/.test(s)) s = s.replace(",", ".");
  const n = Number(s);
  return Number.isFinite(n) ? n : NaN;
}

function detectDelimiter(lines) {
  const cands = [",", ";", "\t", "|"];
  let best = ",", bestScore = -1;
  for (const d of cands) {
    const counts = lines.slice(0, 20).map((l) => l.split(d).length);
    const mode = counts.sort((a, b) => a - b)[Math.floor(counts.length / 2)];
    const score = mode > 1 ? mode * 10 - counts.filter((c) => c !== mode).length : -1;
    if (score > bestScore) { bestScore = score; best = d; }
  }
  return best;
}

function unitFactor(header) {
  const h = (header || "").toLowerCase();
  if (/\bmwh\b/.test(h)) return { energy: true, k: 1000 };
  if (/\bkwh\b/.test(h)) return { energy: true, k: 1 };
  if (/\bwh\b/.test(h)) return { energy: true, k: 0.001 };
  if (/\bkw\b/.test(h)) return { energy: false, k: 1 };
  if (/\bw\b/.test(h) || /watt/.test(h)) return { energy: false, k: 0.001 };
  return null; // unknown: decide from magnitudes
}

/**
 * Parse CSV text. Returns { readings: [{t, kwh}], interval (min), columns, warnings }.
 * Readings are interval energies in kWh, sorted by time.
 */
export function parseCsv(text) {
  const warnings = [];
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
  if (lines.length < 10) throw new Error("The file has fewer than 10 rows.");
  const d = detectDelimiter(lines);
  const rows = lines.map((l) => l.split(d));
  // header = first row with a non-numeric, non-date cell
  let headerIdx = -1;
  for (let i = 0; i < Math.min(5, rows.length); i++) {
    if (rows[i].some((c) => Number.isNaN(toNumber(c, true)) && Number.isNaN(toNumber(c, false)) && Number.isNaN(parseStamp(c)))) { headerIdx = i; break; }
  }
  const header = headerIdx >= 0 ? rows[headerIdx].map((c) => c.trim().replace(/^"|"$/g, "")) : [];
  const body = rows.slice(headerIdx + 1).filter((r) => r.length >= 2);
  // decimal comma? semicolon files, or any value with a comma not followed by exactly three digits, or no dots at all among comma numbers
  const flat = body.slice(0, 300).flat();
  const dec = d === ";" || flat.some((c) => /^-?\d+,\d{1,2}$/.test(c.trim()) || /^-?\d+,\d{4,}$/.test(c.trim())) || (flat.some((c) => /^-?\d+,\d{3}$/.test(c.trim())) && !flat.some((c) => /^-?\d+\.\d+$/.test(c.trim())));
  const num = (c) => toNumber(c, dec);
  const ncol = Math.max(...body.slice(0, 50).map((r) => r.length));
  // time column: the one that parses as a date most often; a separate date+time pair is merged
  const sample = body.slice(0, 200), N = sample.length;
  const stampScore = (ci) => sample.filter((r) => !Number.isNaN(parseStamp(r[ci] ?? ""))).length;
  let tCol = -1, tBest = 0;
  for (let ci = 0; ci < ncol; ci++) { const sc = stampScore(ci); if (sc > tBest) { tBest = sc; tCol = ci; } }
  if (tCol < 0 || tBest < N * 0.5) throw new Error("No date/time column found. Expected something like 2026-03-01 14:15 or 01-03-2026 14:15.");
  // date-only column followed by a time column (e.g. "Datum;Tijd;kWh")
  let timeCol = -1;
  if (tCol + 1 < ncol) {
    const isDateOnly = sample.every((r) => /^\s*"?\d{1,2}[-/.]\d{1,2}[-/.]\d{4}"?\s*$|^\s*"?\d{4}-\d{2}-\d{2}"?\s*$/.test(r[tCol] ?? ""));
    const nextIsTime = sample.every((r) => /^\s*"?\d{1,2}:\d{2}(:\d{2})?"?\s*$/.test(r[tCol + 1] ?? ""));
    if (isDateOnly && nextIsTime) timeCol = tCol + 1;
  }
  // value columns. Named files: every import column is summed (e.g. HomeWizard "Import T1 kWh" +
  // "Import T2 kWh" = normal + off-peak tariff) and every export column is kept apart, so a home
  // that already has solar keeps both sides of its meter. Unnamed files: the single best column.
  const numScore = (ci) => sample.filter((r) => !Number.isNaN(num(r[ci] ?? ""))).length;
  const pref = /kwh|consum|import|verbruik|afname|levering|bezug|consommation|consumo|usage|energy|value|wh\b|\bkw\b/i;
  const anti = /export|terug|einspeis|inject|generat|product|solar|pv|feed|teruglever|return/i;
  const skip = /max|\bl[123]\b|volt|amp|current|gas|m3|m³|price|prijs|preis|prix|cost|kosten/i; // phase peaks, voltage, gas, prices
  const numeric = [];
  for (let ci = 0; ci < ncol; ci++) if (ci !== tCol && ci !== timeCol && numScore(ci) >= N * 0.5) numeric.push(ci);
  // grid export only; solar *production* columns (inverter data) are not export and are left out
  const exportRe = /export|terug|einspeis|inject|feed|return/i, productionRe = /generat|product|solar|\bpv\b|opwek|erzeug/i;
  const named = (re) => numeric.filter((ci) => header[ci] && !skip.test(header[ci]) && !productionRe.test(header[ci]) && re.test(header[ci]));
  const expCols = named(exportRe);
  let impCols = named(pref).filter((ci) => !expCols.includes(ci) && !anti.test(header[ci]));
  if (!impCols.length) {
    let vCol = -1, vBest = -1;
    for (const ci of numeric) {
      if (header[ci] && skip.test(header[ci])) continue;
      let sc = numScore(ci);
      if (header[ci] && anti.test(header[ci])) sc -= 2000;
      if (sc > vBest) { vBest = sc; vCol = ci; }
    }
    if (vCol < 0 || vBest < 0) throw new Error("No numeric consumption column found.");
    impCols = [vCol];
  }
  const multi = impCols.length > 1 || expCols.length > 0;
  let interval = 0, negatives = 0;

  // one column → interval energies in kWh
  function series(ci) {
    let pts = [];
    for (const r of body) {
      const t = parseStamp(timeCol >= 0 ? `${r[tCol]} ${r[timeCol]}` : r[tCol]);
      const v = num(r[ci]);
      if (Number.isNaN(t) || Number.isNaN(v)) continue;
      pts.push({ t, v });
    }
    pts.sort((a, b) => a.t - b.t);
    pts = pts.filter((p, i) => i === 0 || p.t !== pts[i - 1].t); // drop duplicates
    if (pts.length < 10) throw new Error("Fewer than 10 usable readings.");
    // interval from the median gap
    const gaps = [];
    for (let i = 1; i < Math.min(pts.length, 2000); i++) gaps.push((pts[i].t - pts[i - 1].t) / 60000);
    gaps.sort((a, b) => a - b);
    const iv = Math.round(gaps[Math.floor(gaps.length / 2)]);
    if (!(iv >= 1 && iv <= 1440)) throw new Error("Could not determine the reading interval.");
    if (!interval) interval = iv;
    // cumulative meter readings? (never decreasing, rising over the file, large values)
    let increasing = 0;
    for (let i = 1; i < pts.length; i++) if (pts[i].v >= pts[i - 1].v) increasing++;
    const cumulative = increasing > (pts.length - 1) * 0.995 && pts[pts.length - 1].v - pts[0].v > 0 && pts[0].v > 50;
    const unit = unitFactor(header[ci]);
    let out = [];
    if (cumulative) {
      const k = unit ? unit.k : pts[pts.length - 1].v - pts[0].v > 200000 ? 0.001 : 1; // Wh vs kWh counters
      for (let i = 1; i < pts.length; i++) out.push({ t: pts[i - 1].t, kwh: (pts[i].v - pts[i - 1].v) * k, dt: (pts[i].t - pts[i - 1].t) / 60000 });
      warnings.push("Cumulative meter readings detected; differences between readings were used.");
    } else {
      // energy per interval, or average power
      let energy = unit ? unit.energy : true, k = unit ? unit.k : 1;
      if (!unit) {
        // values above 50 at the 90th percentile look like watts, not kWh per interval
        const typical = pts.map((p) => p.v).sort((a, b) => a - b)[Math.floor(pts.length * 0.9)];
        if (typical > 50) { energy = false; k = 0.001; warnings.push("Values look like watts; converted to kWh."); }
      }
      for (const p of pts) out.push({ t: p.t, kwh: energy ? p.v * k : (p.v * k * iv) / 60, dt: iv });
    }
    negatives += pts.filter((p) => p.v < 0).length / pts.length;
    return out.filter((r) => r.kwh >= 0 && r.kwh < 500);
  }
  // sum columns per timestamp
  function summed(cols) {
    const by = new Map();
    for (const ci of cols) for (const r of series(ci)) {
      const o = by.get(r.t);
      if (o) o.kwh += r.kwh; else by.set(r.t, { ...r });
    }
    return [...by.values()].sort((a, b) => a.t - b.t);
  }
  const readings = summed(impCols);
  if (expCols.length) {
    const exp = new Map(summed(expCols).map((r) => [r.t, r.kwh]));
    for (const r of readings) r.exp = exp.get(r.t) || 0;
  }
  if (interval > 60) warnings.push(`Readings are every ${interval} minutes; the simulator works best with 15 or 60 minute data.`);
  if (!expCols.length && negatives > 0.05) warnings.push("Some readings are negative (export). Only consumption from the grid is used; if you already have solar, your real use is higher than shown.");
  const names = (cols) => cols.map((ci) => header[ci] || `column ${ci + 1}`).join(" + ");
  return {
    readings, interval, hasExport: expCols.length > 0, multi,
    columns: { time: header[tCol] || `column ${tCol + 1}`, value: names(impCols), ...(expCols.length ? { export: names(expCols) } : {}) },
    warnings: [...new Set(warnings)],
  };
}

/**
 * Build the engine's 35,040-step load array from readings.
 * Full year of data (≥ 330 days): resampled day by day, aligned to 1 January of the data year.
 * Shorter: an average weekday/weekend shape from the data, spread over the
 * engine's seasonal curve and scaled to the annualised total.
 */
export function toYear(readings, { key = "kwh", fillFrom = null } = {}) {
  const val = (r) => r[key] || 0;
  if (!readings.length) throw new Error("No readings.");
  const t0 = readings[0].t, t1 = readings[readings.length - 1].t + readings[readings.length - 1].dt * 60000;
  const days = (t1 - t0) / 86400000;
  const total = readings.reduce((a, r) => a + val(r), 0);
  const out = new Float64Array(STEPS);
  if (days >= 330) {
    // place each reading into quarter-hour buckets of its own calendar year (day-of-year, 365 days; 29 Feb folded into 28 Feb)
    const year = new Date(t0).getUTCFullYear();
    const jan1 = Date.UTC(year, 0, 1);
    for (const r of readings) {
      const steps = Math.max(1, Math.round(r.dt / 15));
      const per = val(r) / steps;
      for (let s = 0; s < steps; s++) {
        const ms = r.t + s * 15 * 60000 - jan1;
        let idx = Math.floor(ms / (15 * 60000));
        if (idx < 0) continue;
        if (idx >= STEPS) idx -= STEPS; // readings past 31 Dec wrap to the start (two-year spans overlap)
        if (idx >= 0 && idx < STEPS) out[idx] += per;
      }
    }
    // fill small gaps (empty days) with the mean day
    const dayTot = [];
    for (let d = 0; d < DAYS; d++) { let s = 0; for (let i = 0; i < 96; i++) s += out[d * 96 + i]; dayTot.push(s); }
    const nonEmpty = dayTot.filter((x) => x > 0.01);
    const mean = nonEmpty.reduce((a, b) => a + b, 0) / Math.max(1, nonEmpty.length);
    // export legitimately has empty (winter) days: a second series reuses the first one's gaps (fillFrom)
    const fills = fillFrom || [];
    if (!fillFrom) for (let d = 0; d < DAYS; d++) if (dayTot[d] <= 0.01) fills.push([d, (d + 7) % DAYS]);
    for (const [d, src] of fills) for (let i = 0; i < 96; i++) out[d * 96 + i] = out[src * 96 + i] || (fillFrom ? 0 : mean / 96);
    return { load: out, days: Math.round(days), kwhYear: out.reduce((a, b) => a + b, 0), mode: "full", filledDays: fills.length, fillFrom: fills };
  }
  // short span: average shapes
  const wk = new Float64Array(96), we = new Float64Array(96); let nwk = 0, nwe = 0;
  const dayOf = new Map();
  for (const r of readings) {
    const d = Math.floor((r.t - t0) / 86400000); const key = d;
    if (!dayOf.has(key)) dayOf.set(key, { arr: new Float64Array(96), weekend: [0, 6].includes(new Date(r.t).getUTCDay()) });
    const rec = dayOf.get(key);
    const steps = Math.max(1, Math.round(r.dt / 15)), per = val(r) / steps;
    for (let s = 0; s < steps; s++) { const ms = r.t + s * 15 * 60000; const q = Math.floor(((ms % 86400000) + 86400000) % 86400000 / (15 * 60000)); rec.arr[q] += per; }
  }
  for (const rec of dayOf.values()) { const tot = rec.arr.reduce((a, b) => a + b, 0); if (tot < 0.05) continue; if (rec.weekend) { for (let i = 0; i < 96; i++) we[i] += rec.arr[i]; nwe++; } else { for (let i = 0; i < 96; i++) wk[i] += rec.arr[i]; nwk++; } }
  if (!nwk && !nwe) throw new Error("No complete days in the data.");
  if (!nwk) { wk.set(we); nwk = nwe; } if (!nwe) { we.set(wk); nwe = nwk; }
  for (let i = 0; i < 96; i++) { wk[i] /= nwk; we[i] /= nwe; }
  const perDay = total / Math.max(1, dayOf.size);
  // seasonal curve as in the engine (more in winter), scaled so the year matches perDay × 365 after accounting for season of the sample
  const season = (d) => 1 + 0.15 * Math.cos((2 * Math.PI * (d - 10)) / DAYS);
  const sampleDay = Math.floor((new Date(t0).getTime() - Date.UTC(new Date(t0).getUTCFullYear(), 0, 1)) / 86400000);
  const sampleSeason = season((sampleDay + Math.floor(days / 2)) % DAYS);
  for (let d = 0; d < DAYS; d++) {
    const weekend = (d + 3) % 7 >= 5, shape = weekend ? we : wk;
    const f = season(d) / sampleSeason;
    for (let i = 0; i < 96; i++) out[d * 96 + i] = shape[i] * f;
  }
  return { load: out, days: Math.round(days), kwhYear: out.reduce((a, b) => a + b, 0), mode: "shape", perDay };
}

/** One call: CSV text → engine input pieces + a human summary. */
export function importMeterCsv(text) {
  const parsed = parseCsv(text);
  const year = toYear(parsed.readings);
  const warnings = parsed.warnings.slice();
  let exportYear = null;
  if (parsed.hasExport) {
    // A home with solar: the export side is kept as measured. It needs a full year, because solar
    // surplus follows the seasons far more than consumption does.
    if (year.mode === "full") exportYear = toYear(parsed.readings, { key: "exp", fillFrom: year.fillFrom });
    else warnings.push("Export to the grid needs a full year of data; with a shorter file only your consumption from the grid is used.");
  }
  return {
    ...year, interval: parsed.interval, columns: parsed.columns, warnings, readings: parsed.readings.length,
    ...(exportYear ? { export: exportYear.load, exportKwhYear: exportYear.kwhYear } : {}),
  };
}
