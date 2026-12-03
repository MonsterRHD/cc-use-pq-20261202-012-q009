import { record, integer, digest } from '../contract.js';
import * as plots from '../registry/plots.js';
import { CHANNELS } from '../registry/schedule.js';
import * as baselines from '../registry/baselines.js';
import * as engine from '../registry/baseline-coverage.js';
import { clipWindows } from '../registry/baseline-coverage.js';

export function scope(db, raw) {
  record(raw, ['plot', 'starts', 'ends']);
  const plot = plots.lookup(db, raw.plot).code;
  const starts = integer(raw.starts, '开始时间');
  const ends = integer(raw.ends, '结束时间', starts + 1, starts + 86400);
  return { plot, starts, ends };
}

function units(db, cut) {
  return db.prepare(`
    SELECT a.*,l.high,l.head,l.status FROM assignments a JOIN lanes l ON a.code=l.assignment
      WHERE a.plot=? AND a.starts<? AND a.ends>? ORDER BY a.code
  `).all(cut.plot, cut.ends, cut.starts);
}

function summarizeChannel(records, channel, reasons) {
  const selected = records;
  const valid = selected.filter(one => one.disposition.usable);
  const counts = valid.map(one => one.amount);
  return { channel, accepted: selected.length, valid: valid.length, uncertain: selected.length - valid.length,
    value: reasons.length || !valid.length ? null : {
      min: Math.min(...counts), max: Math.max(...counts), sum: counts.reduce((a, b) => a + b, 0),
      count: counts.length
    }, reasons,
    readings: selected.map(one => ({ seq: one.seq, amount: one.amount, selfQuality: one.quality,
      stamp: one.stamp, status: one.disposition.status, baseline: one.disposition.baseline })) };
}

export function sourceCoverage(db, entry, cut, coverageMap) {
  const channels = JSON.parse(entry.channels);
  const selected = db.prepare(`
    SELECT o.* FROM observations o WHERE assignment=? AND stamp>=? AND stamp<?
      ORDER BY seq,channel
  `).all(entry.code, cut.starts, cut.ends);
  const unresolved = db.prepare('SELECT number,seq,reason,state FROM anomalies WHERE assignment=? ORDER BY number')
    .all(entry.code);
  const missing = entry.expected - entry.high;
  const partial = entry.starts < cut.starts || entry.ends > cut.ends;
  const reasons = [];
  if (missing) reasons.push('missing-packets');
  if (partial) reasons.push('partial-assignment');
  if (unresolved.some(one => ['different-packet', 'broken-chain', 'time-order'].includes(one.reason))) {
    reasons.push('chain-conflict');
  }
  if (entry.status === 'open') reasons.push('not-sealed');
  const judged = selected.map(one => ({ ...one,
    disposition: engine.decideAt(coverageMap, entry.source, one.channel, one.stamp, one.quality) }));
  for (const channel of channels) {
    const rows = judged.filter(one => one.channel === channel);
    const usable = rows.filter(one => one.disposition.usable).length;
    if (usable !== entry.expected) reasons.push('unusable-' + channel);
    if (rows.some(one => one.disposition.status === 'baseline-suspended')) reasons.push('baseline-suspended-' + channel);
    if (rows.some(one => one.disposition.status === 'no-baseline')) reasons.push('baseline-missing-' + channel);
  }
  const evidence = db.prepare("SELECT seq,checksum FROM packets WHERE assignment=? AND state='accepted' ORDER BY seq")
    .all(entry.code);
  const baselineWindows = channels.map(channel => {
    const cover = coverageMap.get(entry.source + '/' + channel) ?? { usable: [], suspended: [] };
    return { channel,
      usable: clipWindows(cover.usable, cut.starts, cut.ends),
      suspended: clipWindows(cover.suspended, cut.starts, cut.ends) };
  });
  return { assignment: entry.code, source: entry.source, epoch: entry.epoch, expected: entry.expected,
    accepted: entry.high, state: entry.status, bounds: { starts: entry.starts, ends: entry.ends }, reasons,
    channels: channels.map(channel => summarizeChannel(judged.filter(one => one.channel === channel), channel, reasons)),
    evidence, anomalies: unresolved.map(one => ({ ...one })), baselineWindows };
}

export function collect(db, cut, through = null) {
  const coverageMap = baselines.coverageMap(db, through);
  const assignments = units(db, cut).map(entry => sourceCoverage(db, entry, cut, coverageMap));
  const metrics = CHANNELS.map(channel => {
    const participating = assignments.flatMap(entry => entry.channels.filter(one => one.channel === channel));
    const usable = participating.length > 0 && participating.every(one => one.value !== null);
    const totals = participating.map(one => one.value).filter(Boolean);
    return { channel, contributors: participating.length, usable, value: usable ? {
      count: totals.reduce((a, one) => a + one.count, 0),
      sum: totals.reduce((a, one) => a + one.sum, 0),
      min: Math.min(...totals.map(one => one.min)), max: Math.max(...totals.map(one => one.max))
    } : null };
  });
  const state = assignments.length && assignments.every(one => !one.reasons.length) ? 'complete' : 'incomplete';
  return { format: 1, scope: cut, state, assignments, metrics };
}

export function preview(db, raw) {
  const cut = scope(db, raw);
  const summary = collect(db, cut);
  return { summary, checksum: digest(summary) };
}
