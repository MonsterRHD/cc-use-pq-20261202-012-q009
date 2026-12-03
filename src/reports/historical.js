import { record, integer, canonical, digest, fail } from '../contract.js';
import { missing } from '../persistence/database.js';
import { reconstructLane } from '../persistence/reconstruct.js';
import { CHANNELS } from '../registry/schedule.js';
import * as engine from '../registry/baseline-coverage.js';
import { clipWindows } from '../registry/baseline-coverage.js';

function events(db, through, kinds) {
  const placeholders=kinds.map(()=>'?').join(',');
  return db.prepare('SELECT * FROM journal WHERE number<=? AND kind IN ('+placeholders+') ORDER BY number')
    .all(through,...kinds).map(row=>({...row,details:JSON.parse(row.details)}));
}

function baselineEvents(db,through) {
  return db.prepare("SELECT at,details FROM journal WHERE number<=? AND kind='baseline-decided' ORDER BY number")
    .all(through).map(row=>({at:row.at,details:JSON.parse(row.details)}));
}

function channelView(values,name) {
  const valid=values.filter(one=>one.disposition.usable);
  const readings=valid.map(one=>one.amount);
  return {channel:name,accepted:values.length,valid:valid.length,uncertain:values.length-valid.length,
    value:readings.length?{min:Math.min(...readings),max:Math.max(...readings),
      sum:readings.reduce((a,b)=>a+b,0),count:readings.length}:null,
    reasons:[],
    readings:values.map(one=>({seq:one.seq,amount:one.amount,selfQuality:one.quality,
      stamp:one.stamp,status:one.disposition.status,baseline:one.disposition.baseline}))};
}

function evidenceFor(db, original, journal, cut, coverageMap) {
  const state=reconstructLane(journal,original.expected);
  if (!state.ok) fail('history','无法重建原时段投递');
  const anomalies=new Map();
  for (const row of journal) {
    if (row.kind==='anomaly-opened') {
      const fact=row.details;
      anomalies.set(fact.number,{number:fact.number,seq:fact.seq,reason:fact.reason,state:'open'});
    } else if (row.kind==='anomaly-reviewed' && anomalies.has(row.details.number)) {
      anomalies.get(row.details.number).state='reviewed';
    }
  }
  const problems=[];
  if (original.expected!==state.high) problems.push('missing-packets');
  if (original.starts<cut.starts || original.ends>cut.ends) problems.push('partial-assignment');
  const signals=[...anomalies.values()].sort((a,b)=>a.number-b.number);
  if (signals.some(one=>['different-packet','broken-chain','time-order'].includes(one.reason))) problems.push('chain-conflict');
  if (state.status==='open') problems.push('not-sealed');
  const material=[];
  const sourceEvidence=[];
  for (const seq of state.accepted) {
    const persisted=missing(db.prepare('SELECT checksum,envelope FROM packets WHERE assignment=? AND seq=?').get(original.assignment,seq),
      '历史帧已经丢失');
    if (persisted.checksum!==state.stored.get(seq).checksum || digest(JSON.parse(persisted.envelope))!==persisted.checksum) {
      fail('history','历史帧摘要不符');
    }
    const value=JSON.parse(persisted.envelope).value;
    sourceEvidence.push({seq,checksum:persisted.checksum});
    if (value.stamp>=cut.starts && value.stamp<cut.ends) {
      for (const reading of value.readings) {
        material.push({channel:reading.channel,amount:reading.value,quality:reading.quality,seq,stamp:value.stamp,
          disposition:engine.decideAt(coverageMap,original.source,reading.channel,value.stamp,reading.quality)});
      }
    }
  }
  const channels=original.channels;
  for (const channel of channels) {
    const rows=material.filter(one=>one.channel===channel);
    if (rows.filter(one=>one.disposition.usable).length!==original.expected) problems.push('unusable-'+channel);
    if (rows.some(one=>one.disposition.status==='baseline-suspended')) problems.push('baseline-suspended-'+channel);
    if (rows.some(one=>one.disposition.status==='no-baseline')) problems.push('baseline-missing-'+channel);
  }
  const baselineWindows=channels.map(channel=>{
    const cover=coverageMap.get(original.source+'/'+channel) ?? {usable:[],suspended:[]};
    return {channel,usable:clipWindows(cover.usable,cut.starts,cut.ends),
      suspended:clipWindows(cover.suspended,cut.starts,cut.ends)};
  });
  return {
    assignment:original.assignment, source:original.source, epoch:original.epoch, expected:original.expected,
    accepted:state.high, state:state.status, bounds:{starts:original.starts,ends:original.ends}, reasons:problems,
    channels:channels.map(channel=>{
      const view=channelView(material.filter(one=>one.channel===channel),channel);
      return {...view,reasons:problems};
    }),
    evidence:sourceEvidence, anomalies:signals, baselineWindows
  };
}

export function reconstruct(db, through, cut) {
  const recorded=events(db,through,['assignment-opened','packet-stored','packet-accepted','anomaly-opened',
    'anomaly-reviewed','lane-sealed']);
  const coverageMap=engine.coverage(baselineEvents(db,through),
    db.prepare('SELECT code FROM sources ORDER BY code').all().map(row=>row.code));
  const byAssignment=new Map();
  for (const row of recorded) {
    if (!byAssignment.has(row.subject)) byAssignment.set(row.subject,[]);
    byAssignment.get(row.subject).push(row);
  }
  const result=[];
  for (const [assignment, history] of byAssignment) {
    const started=history.find(one=>one.kind==='assignment-opened');
    if (!started || started.details.plot!==cut.plot || started.details.starts>=cut.ends || started.details.ends<=cut.starts) continue;
    result.push(evidenceFor(db,{...started.details,assignment},history,cut,coverageMap));
  }
  result.sort((a,b)=>a.assignment<b.assignment?-1:a.assignment>b.assignment?1:0);
  const metrics=CHANNELS.map(channel=>{
    const contributors=result.flatMap(entry=>entry.channels.filter(item=>item.channel===channel));
    const usable=contributors.length>0 && contributors.every(one=>one.value!==null);
    const values=contributors.map(one=>one.value).filter(Boolean);
    return {channel,contributors:contributors.length,usable,value:usable ? {
      count:values.reduce((count,one)=>count+one.count,0),sum:values.reduce((sum,one)=>sum+one.sum,0),
      min:Math.min(...values.map(one=>one.min)),max:Math.max(...values.map(one=>one.max))
    }:null };
  });
  return {format:1,scope:cut,state:result.length&&result.every(one=>!one.reasons.length)?'complete':'incomplete',
    assignments:result,metrics};
}

export function review(db, raw, journal) {
  record(raw,['report']);
  const row=missing(db.prepare('SELECT * FROM reports WHERE number=?').get(integer(raw.report,'报告号',1)));
  const event=missing(db.prepare("SELECT number,details FROM journal WHERE kind='report-published' AND subject=?").get(String(row.number)));
  const prefix=journal.verify(db,event.number);
  if (!prefix.ok) return {valid:false,reason:'journal'};
  const summary=reconstruct(db,event.number-1,{plot:row.plot,starts:row.starts,ends:row.ends});
  return {valid:digest(summary)===row.checksum && canonical(summary)===row.summary,
    report:row.number,through:event.number-1,checksum:digest(summary),state:summary.state};
}
