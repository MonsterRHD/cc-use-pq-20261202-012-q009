import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { scenario, chain, seal, publish, morningBaseline } from './support.js';
import { digest, canonical } from '../src/contract.js';

function code(expected) {
  return error => error.code === expected;
}
const evidence = () => randomBytes(32).toString('hex');

test('authentically received frames are not reportable until an independent baseline is confirmed', t => {
  const f = scenario(t, 2);
  for (const frame of chain(f, 2)) f.center.submit(frame);
  seal(f);
  const before = f.apply('preview', f.scope()).summary;
  assert.equal(before.state, 'incomplete');
  assert.ok(before.assignments[0].reasons.includes('baseline-missing-air-index'));
  assert.throws(() => publish(f), code('coverage'));
  // 完整签章不能代替质量条件：观测都已真实接收，缺的是独立质量凭据
  assert.equal(f.apply('observations', { assignment: 'morning' }).items.length, 2);
  morningBaseline(f);
  const after = f.apply('preview', f.scope()).summary;
  assert.equal(after.state, 'complete');
  assert.equal(after.assignments[0].baselineWindows[0].usable[0].basis, 'bench-morning');
});

test('a suspended baseline keeps real observations but removes usability for its window and channels', t => {
  const f = scenario(t, 3);
  f.at = 3000050;
  const frames = f.stampedChain(3, [3000010, 3000030, 3000050]);
  for (const frame of frames) f.center.submit(frame);
  seal(f);
  morningBaseline(f);
  f.apply('suspend-baseline', { baseline: 'bench-morning', starts: 3000020, ends: 3000040,
    channels: ['air-index'], note: '空气指数校准源暂时无法采信' });
  const summary = f.apply('preview', f.scope()).summary;
  const assignment = summary.assignments[0];
  assert.equal(summary.state, 'incomplete');
  assert.ok(assignment.reasons.includes('baseline-suspended-air-index'));
  assert.ok(!assignment.reasons.includes('baseline-suspended-soil-index'));
  // 暂停不是通信缺失：原始帧与观测仍在，状态仍是 accepted
  const packets = f.apply('packets', { assignment: 'morning' }).items;
  assert.equal(packets.every(one => one.state === 'accepted'), true);
  assert.equal(f.apply('lane', { assignment: 'morning' }).high, 3);
  const explain = f.apply('quality-explain', { assignment: 'morning' });
  const air = explain.items.filter(one => one.channel === 'air-index');
  assert.deepEqual(air.map(one => [one.reception.state, one.status, one.usable]),
    [['accepted', 'usable', true], ['accepted', 'baseline-suspended', false], ['accepted', 'usable', true]]);
  const soil = explain.items.filter(one => one.channel === 'soil-index');
  assert.equal(soil.every(one => one.usable), true);
});

test('restore only applies to the explicitly approved range and channel', t => {
  const f = scenario(t, 3);
  f.at = 3000050;
  const frames = f.stampedChain(3, [3000010, 3000030, 3000050]);
  for (const frame of frames) f.center.submit(frame);
  seal(f);
  morningBaseline(f);
  f.apply('suspend-baseline', { baseline: 'bench-morning', starts: 3000000, ends: 3000060,
    channels: ['air-index', 'soil-index'], note: '全部暂停复核' });
  assert.throws(() => f.apply('restore-baseline', { baseline: 'bench-morning', starts: 2999999, ends: 3000060,
    channels: ['air-index'], note: '越界恢复' }), code('scope'));
  f.apply('restore-baseline', { baseline: 'bench-morning', starts: 3000020, ends: 3000040,
    channels: ['air-index'], note: '仅恢复中段空气指数' });
  const explain = f.apply('quality-explain', { assignment: 'morning' });
  const air = explain.items.filter(one => one.channel === 'air-index').map(one => one.status);
  assert.deepEqual(air, ['baseline-suspended', 'usable', 'baseline-suspended']);
  const soil = explain.items.filter(one => one.channel === 'soil-index').map(one => one.status);
  assert.deepEqual(soil, ['baseline-suspended', 'baseline-suspended', 'baseline-suspended']);
  const view = f.apply('baseline-view', { baseline: 'bench-morning' });
  assert.equal(view.state, 'confirmed');
  assert.deepEqual(view.decisions.map(one => one.decision), ['confirm', 'suspend', 'confirm']);
});

test('late evidence, foreign source baselines and self reports cannot replace the review conclusion', t => {
  const f = scenario(t, 1);
  f.add('backup');
  for (const frame of chain(f, 1)) f.center.submit(frame);
  seal(f);
  morningBaseline(f);
  f.apply('suspend-baseline', { baseline: 'bench-morning', starts: 3000000, ends: 3000060,
    channels: ['air-index', 'soil-index'], note: '暂停待复核' });
  // 晚到的旧证据只是新登记材料；未独立确认前不产生任何可采信区间
  f.apply('register-baseline', { baseline: 'late-proof', source: 'station', starts: 3000000, ends: 3000060,
    channels: ['air-index', 'soil-index'], evidence: evidence(), note: '晚发的旧基准证据' });
  assert.equal(f.apply('quality-explain', { assignment: 'morning' }).items.every(one => one.status === 'baseline-suspended'), true);
  // 即便后来补确认，也只能作为另一份基准从确认时点起独立存在，不能改写原基准被暂停的复核事实
  f.apply('confirm-baseline', { baseline: 'late-proof', starts: 3000000, ends: 3000060,
    channels: ['air-index', 'soil-index'], note: '独立确认的第二份基准' });
  const decisions = f.apply('baseline-decisions', { baseline: 'bench-morning' }).items;
  assert.ok(decisions.some(one => one.decision === 'suspend'));
  assert.equal(f.apply('baseline-view', { baseline: 'late-proof' }).state, 'confirmed');
  // 其他采集端的基准不适用于本采集端
  f.apply('register-baseline', { baseline: 'other-bench', source: 'backup', starts: 3000000, ends: 3000060,
    channels: ['air-index'], evidence: evidence() });
  f.apply('confirm-baseline', { baseline: 'other-bench', starts: 3000000, ends: 3000060,
    channels: ['air-index'], note: 'backup 端独立基准' });
  const explain = f.apply('quality-explain', { assignment: 'morning' });
  // 第二份 station 基准恢复了可用性，但恢复依据是新基准，原暂停结论仍保留在决策链上
  assert.equal(explain.items[0].baseline, 'late-proof');
  assert.equal(explain.items[0].status, 'usable');
  const backupAssignment = f.apply('quality-explain', { assignment: 'morning' });
  assert.equal(backupAssignment.items.every(one => one.baseline !== 'other-bench'), true);
  // 采集端自报 quality=ok 不能单独作为质量依据：在没有任何基准时结论是 no-baseline
  f.apply('suspend-baseline', { baseline: 'late-proof', starts: 3000000, ends: 3000060,
    channels: ['air-index', 'soil-index'], note: '第二份也暂停' });
  const suspended = f.apply('quality-explain', { assignment: 'morning' });
  assert.equal(suspended.items[0].selfQuality, 'ok');
  assert.equal(suspended.items[0].status, 'baseline-suspended');
});

test('a second confirmed baseline keeps readings usable when another baseline of the same source is suspended', t => {
  const f = scenario(t, 1);
  for (const frame of chain(f, 1)) f.center.submit(frame);
  seal(f);
  morningBaseline(f);
  f.apply('register-baseline', { baseline: 'second-bench', source: 'station', starts: 3000000, ends: 3000060,
    channels: ['air-index', 'soil-index'], evidence: evidence() });
  f.apply('confirm-baseline', { baseline: 'second-bench', starts: 3000000, ends: 3000060,
    channels: ['air-index', 'soil-index'], note: '第二份独立确认基准' });
  f.apply('suspend-baseline', { baseline: 'bench-morning', starts: 3000000, ends: 3000060,
    channels: ['air-index', 'soil-index'], note: '停用第一份，第二份仍有效' });
  const explain = f.apply('quality-explain', { assignment: 'morning' });
  assert.equal(explain.items.every(one => one.usable), true);
  assert.equal(explain.items[0].baseline, 'second-bench');
});

test('baseline decisions are append-only and reject invalid state transitions', t => {
  const f = scenario(t, 1);
  seal(f);
  morningBaseline(f);
  assert.throws(() => f.apply('confirm-baseline', { baseline: 'bench-morning', starts: 3000000, ends: 3000060,
    channels: ['air-index'], note: '重复确认' }), code('state'));
  f.apply('suspend-baseline', { baseline: 'bench-morning', starts: 3000000, ends: 3000060,
    channels: ['air-index'], note: '暂停' });
  assert.throws(() => f.apply('reject-baseline', { baseline: 'bench-morning', note: '已确认不可驳回' }), code('state'));
  f.apply('register-baseline', { baseline: 'unused', source: 'station', starts: 3000000, ends: 3000060,
    channels: ['air-index'], evidence: evidence() });
  f.apply('reject-baseline', { baseline: 'unused', note: '材料不充分，驳回登记' });
  assert.throws(() => f.apply('confirm-baseline', { baseline: 'unused', starts: 3000000, ends: 3000060,
    channels: ['air-index'], note: '驳回后不能确认' }), code('state'));
  const decisions = f.apply('baseline-decisions', {}).items;
  const numbers = decisions.map(one => one.number);
  assert.deepEqual(numbers, [...numbers].sort((a, b) => a - b));
  assert.equal(f.apply('inspect').ok, true);
});

test('re-confirmation changes pending and future reports while published reports stay bound to the old judgment', t => {
  const f = scenario(t, 2);
  f.at = 3000050;
  const frames = f.stampedChain(2, [3000010, 3000030]);
  for (const frame of frames) f.center.submit(frame);
  seal(f);
  morningBaseline(f);
  const first = publish(f);
  // 发布后暂停基准：已发布报告签章与事实不变
  f.apply('suspend-baseline', { baseline: 'bench-morning', starts: 3000000, ends: 3000060,
    channels: ['air-index', 'soil-index'], note: '发布后发现基准问题' });
  assert.equal(f.apply('historical-report', { report: first.number }).valid, true);
  assert.equal(f.apply('report', { report: first.number }).status, 'published');
  const stale = f.apply('preview', f.scope());
  assert.equal(stale.summary.state, 'incomplete');
  assert.throws(() => f.apply('publish-report', { ...f.scope(), expectChecksum: first.checksum }), code('stale'));
  // 仅恢复明确批准的范围：待办预览反映收窄后的质量判断，原始观测保持不变
  f.apply('restore-baseline', { baseline: 'bench-morning', starts: 3000000, ends: 3000020,
    channels: ['air-index', 'soil-index'], note: '复核后仅恢复首段' });
  const corrected = f.apply('preview', f.scope()).summary;
  assert.equal(corrected.state, 'incomplete');
  assert.ok(corrected.assignments[0].reasons.includes('baseline-suspended-air-index'));
  assert.equal(f.apply('lane', { assignment: 'morning' }).high, 2);
  // 完整重新确认后才能发布承接旧报告的新修订，结论变化来自质量判断而非接收事实
  f.apply('restore-baseline', { baseline: 'bench-morning', starts: 3000020, ends: 3000060,
    channels: ['air-index', 'soil-index'], note: '复核后恢复其余范围' });
  const ready = f.apply('preview', f.scope());
  assert.equal(ready.summary.state, 'complete');
  const second = f.apply('publish-report', { ...f.scope(), expectChecksum: ready.checksum, prior: first.number });
  assert.equal(second.revision, 2);
  assert.equal(f.apply('report', { report: first.number }).status, 'superseded');
  const compare = f.apply('compare-reports', { left: first.number, right: second.number });
  assert.ok(compare.qualityDecisions.some(one => one.action === 'suspend'));
  assert.ok(compare.qualityDecisions.some(one => one.action === 'restore'));
  assert.equal(f.apply('historical-report', { report: second.number }).valid, true);
  // 原始观测仍完整保留，可被新的质量判断重新评估
  assert.equal(f.apply('lane', { assignment: 'morning' }).high, 2);
});

test('correction reports explain quality-judgment changes without altering original reception facts', t => {
  const f = scenario(t, 1);
  f.at = 3000050;
  for (const frame of f.stampedChain(1, [3000010])) f.center.submit(frame);
  seal(f);
  const received = f.apply('packets', { assignment: 'morning' }).items[0];
  morningBaseline(f);
  const first = publish(f);
  f.apply('suspend-baseline', { baseline: 'bench-morning', starts: 3000000, ends: 3000060,
    channels: ['air-index', 'soil-index'], note: '质量判断变化' });
  // 用第二份独立确认基准恢复，明确是质量判断变化而非原始接收改变
  f.apply('register-baseline', { baseline: 'recovered-bench', source: 'station', starts: 3000000, ends: 3000060,
    channels: ['air-index', 'soil-index'], evidence: evidence() });
  f.apply('confirm-baseline', { baseline: 'recovered-bench', starts: 3000000, ends: 3000060,
    channels: ['air-index', 'soil-index'], note: '复核后确认的新基准' });
  const second = publish(f, f.scope(), first.number);
  assert.equal(second.revision, 2);
  // 原始接收事实（帧摘要、接收状态）在两份报告间完全一致
  const oldProof = f.apply('report-source', { report: first.number, assignment: 'morning' });
  const newProof = f.apply('report-source', { report: second.number, assignment: 'morning' });
  assert.deepEqual(oldProof.frames, newProof.frames);
  assert.deepEqual(newProof.frames[0], { seq: received.seq, checksum: received.checksum });
  const compare = f.apply('compare-reports', { left: first.number, right: second.number });
  assert.ok(compare.qualityDecisions.some(one => one.action === 'suspend'));
  assert.ok(compare.qualityDecisions.some(one => one.baseline === 'recovered-bench'));
  // 新报告的读数采用依据指向新基准，数值本身来自同一原始观测
  const explanation = f.apply('quality-explain', { assignment: 'morning' });
  assert.equal(explanation.items[0].baseline, 'recovered-bench');
  assert.equal(explanation.items[0].amount, 201);
});

test('quality-explain distinguishes never received, unaccepted packets and quality exclusions', t => {
  const f = scenario(t, 3);
  f.center.submit(f.frame(1));
  f.center.submit(f.frame(3, 'a'.repeat(64)));
  morningBaseline(f);
  const explain = f.apply('quality-explain', { assignment: 'morning' });
  const byKey = new Map(explain.items.map(one => [one.seq + '/' + one.channel, one]));
  assert.equal(byKey.get('1/air-index').status, 'usable');
  assert.equal(byKey.get('1/air-index').reception.received, true);
  assert.equal(byKey.get('2/air-index').status, 'missing-packet');
  assert.equal(byKey.get('2/air-index').reception.reason, 'never-received');
  assert.equal(byKey.get('3/air-index').status, 'packet-waiting');
  assert.equal(byKey.get('3/air-index').reception.received, true);
  assert.equal(byKey.get('3/air-index').usable, false);
});

test('baseline registry enforces scope, evidence shape and independent confirmation records', t => {
  const f = scenario(t, 1);
  assert.throws(() => f.apply('register-baseline', { baseline: 'bad', source: 'station',
    starts: 3000000, ends: 3000060, channels: ['air-index'], evidence: 'not-a-hash' }), code('value'));
  f.apply('register-baseline', { baseline: 'bench-x', source: 'station', starts: 3000000, ends: 3000060,
    channels: ['air-index'], evidence: evidence() });
  assert.throws(() => f.apply('confirm-baseline', { baseline: 'bench-x', starts: 2999999, ends: 3000060,
    channels: ['air-index'], note: '超出登记时间' }), code('scope'));
  assert.throws(() => f.apply('confirm-baseline', { baseline: 'bench-x', starts: 3000000, ends: 3000060,
    channels: ['light-index'], note: '观测量不在登记范围' }), code('scope'));
  assert.throws(() => f.apply('confirm-baseline', { baseline: 'bench-x', starts: 3000000, ends: 3000060,
    channels: ['soil-index'], note: '时段未登记该观测量' }), code('scope'));
  f.apply('confirm-baseline', { baseline: 'bench-x', starts: 3000000, ends: 3000060,
    channels: ['air-index'], note: '范围确认' });
  const listed = f.apply('baselines', { state: 'confirmed' });
  assert.ok(listed.items.some(one => one.baseline === 'bench-x'));
  assert.equal(f.apply('inspect').ok, true);
});

test('tampering with a baseline decision breaks the independent inspection', t => {
  const f = scenario(t, 1);
  seal(f);
  morningBaseline(f);
  assert.equal(f.apply('inspect').ok, true);
  f.center.store.transaction(db => {
    db.prepare("UPDATE baseline_decisions SET note='被改写的复核意见' WHERE number=1").run();
  });
  const checked = f.apply('inspect');
  assert.equal(checked.ok, false);
  assert.ok(checked.findings.some(one => one.group === 'baseline-decision'));
});
