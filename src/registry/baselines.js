import { record, id, integer, text, choose, distinct, canonical, digest, fail, hashValue, page, selectPage } from '../contract.js';
import { missing } from '../persistence/database.js';
import * as sources from './sources.js';
import * as schedule from './schedule.js';
import { CHANNELS } from './schedule.js';
import * as engine from './baseline-coverage.js';

const DECISIONS = ['confirm', 'suspend', 'restore', 'reject'];
const MAX_SPAN = 86400 * 366;

export function load(db, code) {
  return missing(db.prepare('SELECT * FROM quality_baselines WHERE code=?').get(id(code)), '没有对应质量基准');
}

function channelsOf(value) {
  return distinct(value, one => choose(one, CHANNELS, '观测量'));
}

function windowOf(raw, row) {
  const starts = integer(raw.starts, '开始时间', 0);
  const ends = integer(raw.ends, '结束时间', starts + 1);
  const channels = channelsOf(raw.channels);
  const granted = JSON.parse(row.channels);
  if (starts < row.starts || ends > row.ends || channels.some(channel => !granted.includes(channel))) {
    fail('scope', '复核范围必须落在基准登记的适用范围内');
  }
  return { starts, ends, channels };
}

export function register(db, at, raw, journal) {
  record(raw, ['baseline', 'source', 'starts', 'ends', 'channels', 'evidence'], ['note']);
  const code = id(raw.baseline);
  const source = sources.source(db, raw.source);
  const starts = integer(raw.starts, '开始时间', 0);
  const ends = integer(raw.ends, '结束时间', starts + 1, starts + MAX_SPAN);
  if (starts > at) fail('value', '基准不能登记到未来时段');
  const channels = channelsOf(raw.channels);
  const evidence = hashValue(raw.evidence);
  const note = raw.note === undefined ? null : text(raw.note, '登记说明', 500);
  if (db.prepare('SELECT 1 FROM quality_baselines WHERE code=?').get(code)) fail('exists', '质量基准编号已存在');
  const commitment = digest(evidence);
  db.prepare(`INSERT INTO quality_baselines(code,source,starts,ends,channels,evidence,commitment,state,opened)
    VALUES (?,?,?,?,?,?,?, 'registered', ?)`)
    .run(code, source.code, starts, ends, canonical(channels), evidence, commitment, at);
  journal.append(db, at, 'baseline-registered', code,
    { baseline: code, source: source.code, starts, ends, channels, evidence, commitment, note });
  return view(db, { baseline: code });
}

function decide(db, at, raw, journal, kind) {
  record(raw, ['baseline', 'note'], ['starts', 'ends', 'channels']);
  const row = load(db, raw.baseline);
  const note = text(raw.note, '复核说明', 500);
  if (kind === 'confirm' && row.state !== 'registered') fail('state', '只有待确认的基准可以确认');
  if (kind === 'reject' && row.state !== 'registered') fail('state', '只有待确认的基准可以驳回');
  if (kind === 'suspend' && !['confirmed', 'suspended'].includes(row.state)) {
    fail('state', '只有已确认的基准可以暂停');
  }
  if (kind === 'restore' && !['confirmed', 'suspended'].includes(row.state)) {
    fail('state', '只有已确认或暂停中的基准可以恢复');
  }
  let scope;
  if (kind === 'reject') {
    scope = { starts: row.starts, ends: row.ends, channels: JSON.parse(row.channels) };
  } else {
    for (const field of ['starts', 'ends', 'channels']) {
      if (!Object.hasOwn(raw, field)) fail('shape', '复核决定必须给出明确适用范围');
    }
    scope = windowOf(raw, row);
  }
  const checksum = digest(canonical({ baseline: row.code, source: row.source,
    decision: kind === 'restore' ? 'confirm' : kind, ...scope, note }));
  const storedKind = kind === 'restore' ? 'confirm' : kind;
  const inserted = db.prepare(`INSERT INTO baseline_decisions(baseline,decision,at,starts,ends,channels,note,checksum)
    VALUES (?,?,?,?,?,?,?,?)`)
    .run(row.code, storedKind, at, scope.starts, scope.ends, canonical(scope.channels), note, checksum);
  const state = kind === 'confirm' || kind === 'restore' ? 'confirmed'
    : kind === 'reject' ? 'rejected' : 'suspended';
  db.prepare('UPDATE quality_baselines SET state=?,decided=?,note=? WHERE code=?').run(state, at, note, row.code);
  journal.append(db, at, 'baseline-decided', row.code,
    { number: Number(inserted.lastInsertRowid), baseline: row.code, source: row.source,
      decision: storedKind, action: kind, ...scope, note, checksum });
  return view(db, { baseline: row.code });
}

export const confirm = (db, at, raw, journal) => decide(db, at, raw, journal, 'confirm');
export const suspend = (db, at, raw, journal) => decide(db, at, raw, journal, 'suspend');
export const restore = (db, at, raw, journal) => decide(db, at, raw, journal, 'restore');
export const reject = (db, at, raw, journal) => decide(db, at, raw, journal, 'reject');

function descriptor(row) {
  return { baseline: row.code, source: row.source, starts: row.starts, ends: row.ends,
    channels: JSON.parse(row.channels), state: row.state, opened: row.opened, decided: row.decided,
    note: row.note, evidence: row.evidence, commitment: row.commitment };
}

export function view(db, raw) {
  record(raw, ['baseline']);
  const row = load(db, raw.baseline);
  const decisions = db.prepare('SELECT number,decision,at,starts,ends,channels,note,checksum FROM baseline_decisions WHERE baseline=? ORDER BY number')
    .all(row.code).map(one => ({ ...one, channels: JSON.parse(one.channels) }));
  return { ...descriptor(row), decisions };
}

export function list(db, raw) {
  record(raw, [], ['source', 'state', 'after', 'limit']);
  const { after, limit } = page(raw);
  const source = raw.source === undefined ? null : id(raw.source);
  const state = raw.state === undefined ? null : choose(raw.state, ['registered', 'confirmed', 'suspended', 'rejected'], '状态');
  const rows = db.prepare(`SELECT * FROM quality_baselines WHERE code>? AND (? IS NULL OR source=?)
    AND (? IS NULL OR state=?) ORDER BY code LIMIT ?`).all(after, source, source, state, state, limit + 1);
  return selectPage(rows.map(descriptor), limit, 'baseline');
}

export function decisions(db, raw) {
  record(raw, [], ['baseline', 'after', 'limit']);
  const { after, limit } = page(raw);
  const baseline = raw.baseline === undefined ? null : id(raw.baseline);
  const rows = db.prepare(`SELECT * FROM baseline_decisions WHERE number>? AND (? IS NULL OR baseline=?)
    ORDER BY number LIMIT ?`).all(after, baseline, baseline, limit + 1)
    .map(one => ({ ...one, channels: JSON.parse(one.channels) }));
  return selectPage(rows, limit, 'number');
}

function decisionEvents(db, through = null) {
  const rows = through === null
    ? db.prepare("SELECT at,details FROM journal WHERE kind='baseline-decided' ORDER BY number").all()
    : db.prepare("SELECT at,details FROM journal WHERE kind='baseline-decided' AND number<=? ORDER BY number").all(through);
  return rows.map(row => ({ at: row.at, details: JSON.parse(row.details) }));
}

export function coverageMap(db, through = null) {
  const sources = db.prepare('SELECT code FROM sources ORDER BY code').all().map(row => row.code);
  return engine.coverage(decisionEvents(db, through), sources);
}

// 每一项读数为何被采用或排除：接收事实与质量判断分开列示。
export function explain(db, raw) {
  record(raw, ['assignment'], ['seq']);
  const assignment = schedule.lookup(db, raw.assignment);
  const seq = raw.seq === undefined ? null : integer(raw.seq, '帧序号', 1, assignment.expected);
  const map = coverageMap(db);
  const channels = JSON.parse(assignment.channels);
  const packets = db.prepare('SELECT seq,state,reason,received FROM packets WHERE assignment=? ORDER BY seq')
    .all(assignment.code);
  const packetIndex = new Map(packets.map(row => [row.seq, row]));
  const items = [];
  for (let number = 1; number <= assignment.expected; number++) {
    if (seq !== null && number !== seq) continue;
    const packet = packetIndex.get(number);
    for (const channel of channels) {
      const reading = db.prepare('SELECT amount,quality,stamp,received FROM observations WHERE assignment=? AND seq=? AND channel=?')
        .get(assignment.code, number, channel);
      let reception;
      if (!packet) reception = { received: false, state: 'missing', reason: 'never-received' };
      else if (packet.state !== 'accepted') reception = { received: true, state: packet.state, reason: packet.reason };
      else reception = { received: true, state: 'accepted', reason: null };
      let disposition;
      if (!reception.received) {
        disposition = { status: 'missing-packet', usable: false, baseline: null };
      } else if (reception.state !== 'accepted') {
        disposition = { status: 'packet-' + reception.state, usable: false, baseline: null };
      } else if (!reading) {
        disposition = { status: 'omitted', usable: false, baseline: null };
      } else {
        disposition = engine.decideAt(map, assignment.source, channel, reading.stamp, reading.quality);
      }
      items.push({ seq: number, channel, reception,
        selfQuality: reading ? reading.quality : null,
        amount: reading ? reading.amount : null,
        stamp: reading ? reading.stamp : null,
        observedReceived: reading ? reading.received : null,
        ...disposition });
    }
  }
  return { assignment: assignment.code, source: assignment.source, expected: assignment.expected, items };
}
