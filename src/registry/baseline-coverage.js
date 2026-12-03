import { CHANNELS } from './schedule.js';

// 纯函数：把某采集端某观测量的基准决策重放成每一份基准的有效/暂停区间。
// 决策是只追加的复核事实，完整签章、旧证据、采集端自报都不进入这里。
export function baselineSpans(events, source, channel) {
  const spans = [];
  for (const event of events) {
    const fact = event.details;
    if (fact.source !== source || !fact.channels.includes(channel)) continue;
    if (fact.decision === 'confirm') {
      spans.push({ starts: fact.starts, ends: fact.ends, baseline: fact.baseline, usable: true });
    } else if (fact.decision === 'suspend') {
      spans.push({ starts: fact.starts, ends: fact.ends, baseline: fact.baseline, usable: false });
    }
  }
  return spans;
}

function cutsOf(spans) {
  return [...new Set(spans.flatMap(span => [span.starts, span.ends]))].sort((a, b) => a - b);
}

// 单份基准：暂停区间优先于它自己的确认区间；恢复（新的确认区间）只在批准范围内生效。
function effectiveForBaseline(spans, baseline) {
  const own = spans.filter(span => span.baseline === baseline);
  const windows = [];
  const cuts = cutsOf(own);
  for (let index = 0; index < cuts.length - 1; index++) {
    const starts = cuts[index];
    const ends = cuts[index + 1];
    if (starts === ends) continue;
    const covering = own.filter(span => span.starts < ends && span.ends > starts);
    if (!covering.length) continue;
    const last = covering.at(-1);
    windows.push({ starts, ends, usable: last.usable, baseline });
  }
  return windows;
}

// 跨基准合并：任一份仍有效的确认基准可让该区间可采信；全部暂停时保留暂停依据。
export function mergeSpans(spans) {
  const baselines = [...new Set(spans.map(span => span.baseline))];
  const perBaseline = baselines.flatMap(baseline => effectiveForBaseline(spans, baseline));
  const cuts = cutsOf(perBaseline);
  const merged = [];
  for (let index = 0; index < cuts.length - 1; index++) {
    const starts = cuts[index];
    const ends = cuts[index + 1];
    if (starts === ends) continue;
    const covering = perBaseline.filter(span => span.starts < ends && span.ends > starts);
    if (!covering.length) continue;
    const usableSpan = covering.filter(span => span.usable).at(-1);
    if (usableSpan) {
      merged.push({ starts, ends, usable: true, basis: usableSpan.baseline });
    } else {
      merged.push({ starts, ends, usable: false, basis: covering.at(-1).baseline });
    }
  }
  return merged;
}

// 每个采集端、每个登记观测量一份覆盖结论。
export function coverage(events, sources) {
  const result = new Map();
  for (const source of sources) {
    for (const channel of CHANNELS) {
      const spans = mergeSpans(baselineSpans(events, source, channel));
      result.set(source + '/' + channel, {
        source, channel,
        usable: spans.filter(span => span.usable).map(({ starts, ends, basis }) => ({ starts, ends, basis })),
        suspended: spans.filter(span => !span.usable).map(({ starts, ends, basis }) => ({ starts, ends, basis })),
      });
    }
  }
  return result;
}

// 单个观测时刻的可采信判定，status 给出值班员可追查的结论来源。
export function decideAt(coverageMap, source, channel, stamp, selfQuality) {
  const entry = coverageMap.get(source + '/' + channel);
  const covering = windows => windows.find(one => one.starts <= stamp && stamp < one.ends) ?? null;
  const usableWindow = entry ? covering(entry.usable) : null;
  if (usableWindow) {
    // 已确认基准成立时，采集端自报的质量仍须如实满足，完整签章不能替代质量条件。
    if (selfQuality !== 'ok') return { usable: false, status: 'self-uncertain', baseline: usableWindow.basis };
    return { usable: true, status: 'usable', baseline: usableWindow.basis };
  }
  const suspendedWindow = entry ? covering(entry.suspended) : null;
  if (suspendedWindow) {
    return { usable: false, status: 'baseline-suspended', baseline: suspendedWindow.basis };
  }
  return { usable: false, status: 'no-baseline', baseline: null };
}

// 把覆盖结果按区间裁到报告窗口，保留可独立核对的基准编号。
// 观测窗左闭右开，基准窗只要在报告窗内有交叠即保留。
export function clipWindows(windows, starts, ends) {
  return windows.filter(one => one.starts < ends && one.ends > starts)
    .map(one => ({ starts: Math.max(one.starts, starts), ends: Math.min(one.ends, ends), basis: one.basis }));
}