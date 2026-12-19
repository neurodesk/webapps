import {validReturns,mergeReturns,validPapers,mergePapers} from './control-review.js';
import {mergeReviews,validReviews} from './after-class.js';
import {joinGrid,validGrid} from './systems-lab.js';
import {faster,replayOf} from './telemetry.js';
import {validSchedule,mergeSchedule} from './revision-plan.js';
import {validControl} from './world.js';
import {validFollow,joinFollow} from './retention.js';
const livingKey='engg1001:rover:v22';
const controlKey = 'engg1001:rover:v21';
const missionKey = 'engg1001:rover:v20';
const orbitKey = 'engg1001:rover:v19';
import {validAttempts,combineAttempts} from './field-revision.js';
const lecturesKey = 'engg1001:rover:v18';
const campus7='engg1001:rover:v17';
const cooperativeKey='engg1001:rover:v16';
const constellationKey='engg1001:rover:v15';
const grandTourKey='engg1001:rover:v14';
const stationKey='engg1001:rover:v13';
const odysseyKey='engg1001:rover:v12';
import {validTrack} from './circuit.js';
import { validWorld } from './outpost.js';
import {combineAtlas,validAtlas} from './mission-control.js';
import { previousEdits } from './upgrade.js';
const oldKey = 'engg1001:rover:v1';
const previous = 'engg1001:rover:v2';
const colony = 'engg1001:rover:v3';
const voyage = 'engg1001:rover:v4';
const launchpad='engg1001:rover:v5';
const autopilot='engg1001:rover:v6';
const rescue = 'engg1001:rover:v7';
const frontier = 'engg1001:rover:v8';
const capstone = 'engg1001:rover:v9';
const academy = 'engg1001:rover:v11';
const campus = 'engg1001:rover:v10';
import { progressKey as key, previousProgress } from './save-keys.js';
const sourceStamp = key + ':previous';
const flags = ['exam', 'explored', 'paired', 'boss', 'evacuated'];
const earned = ['solved', 'predicted', 'scrambled', 'guided', 'stretched', 'expedition','previewed','decoded','practised','retried'];
const format = 'engg1001-progress-24';

function check(ok) {
  if (!ok) throw new Error('Invalid or incompatible progress file.');
}
function record(obj) {
  check(obj && typeof obj === 'object' && !Array.isArray(obj));
}
function count(n, max) {
  check(Number.isSafeInteger(n) && n >= 0 && n <= max);
  return n;
}
export function validated(raw, strict = true) {
  record(raw);
  const out = {};
  for (const [name, value] of Object.entries(raw)) {
    if (name === 'avatar') out.avatar = count(value, 63);
    else if (name === 'simpleHome') out.simpleHome = count(value, 1);
    else if (name === 'paint') out.paint = count(value, 4);
    else if (name === 'gear') {
      check(Array.isArray(value) && value.length === 4);
      out.gear = value.map(n => count(n, 2));
    } else if (flags.includes(name) || /^supply-([1-9]|1[0-4])$/.test(name) || /^case-[0-7]$/.test(name) || /^audit-[0-5]$/.test(name)) {
      check(typeof value === 'boolean');
      out[name] = value;
    } else if (/^quiz-([1-9]|10)$/.test(name)) out[name] = count(value, 5);
    else if (/^lens-([1-9]|1[0-4])$/.test(name)) {
      record(value);
      const row = out[name] = {};
      for(const [k,v] of Object.entries(value)){
        if(['faults','badges'].includes(k)) row[k]=count(v,255);
        else if(k==='atlas'){check(validAtlas(v));row[k]=v;}
        else if(k==='practice'){check(validAttempts(v));row[k]=combineAttempts(v);}
        else if(k==='study'){check(name==='lens-1'&&validSchedule(v));row[k]=v.slice();}
        else if(k==='network'){check(Array.isArray(v)&&v.length===5);row[k]=v.map((n,i)=>count(n,[3,7,12,12,12][i]));}
        else if(k==='tests'){check(typeof v==='string'&&v.length<=1600);row[k]=v;}
        else if(k==='caught')row[k]=count(v,3);
        else if(k==='schedule'){check(validControl(v));row[k]=v.slice();}
        else if(k==='fieldCode'){check(typeof v==='string'&&v.length<=3200);row[k]=v;}
        else if(k==='fieldFlags')row[k]=count(v,255);
        else if(k==='grid'){check(validGrid(v));row[k]=v.slice();}
        else if(k==='returns'){check(validReturns(v));row[k]=mergeReturns(v);}
        else if(k==='follow'){check(validFollow(v));row[k]=joinFollow(v);}
        else if(k==='papers'){check(validPapers(v));row[k]=mergePapers(v);}
        else if(k==='reviews'){check(validReviews(v));row[k]=mergeReviews(v);}
        else if(k==='stars')row[k]=count(v,16383);
        else if(k==='systems')row[k]=count(v,63);
        else if(k==='part')row[k]=count(v,5);
        else if(k==='robots'){
          check(typeof v==='string' && v.length<=3200);
          row[k]=v;
        }else if(k==='paper'){
          check(Array.isArray(v)&&v.length===6);
          row[k]=v.map((n,i)=>count(n,[9999999,3,2,1,1,1][i]));
        }else if(k==='mistake'){
          check(Array.isArray(v)&&v.length===3&&Number.isSafeInteger(v[2])&&Math.abs(v[2])<=1000000);
          row[k]=[count(v[0],9999999),count(v[1],2),v[2]];
        }else if(k==='draft'){
          check(Array.isArray(v)&&v.length===5&&typeof v[1]==='string'&&v[1].length<=3200&&v.slice(2).every(s=>typeof s==='string'&&/^-?\d{0,7}$/.test(s)));
          row[k]=[count(v[0],9999999),...v.slice(1)];
        }else if(k==='style')row[k]=count(v,2);
        else if(k==='route'){
          check(Array.isArray(v)&&v.length===9);
          row[k]=v.map((n,i)=>i<2?count(n,i===0?1000000:127):(check(Number.isInteger(n)),count(n-1,13)+1));
        }else check(!strict);
      }
    }
    else if (/^studio-[1-7]$/.test(name)) {
      record(value);
      const row = out[name] = {};
      for (const [k, v] of Object.entries(value)) {
        if (/^cell[0-3]$/.test(k)) {
          check(typeof v === 'string' && v.length <= 3200);
          row[k] = v;
        } else if (k === 'medals') row[k] = count(v, 15);
        else check(!strict);
      }
    } else if (/^field-[1-5]$/.test(name) || /^(orbit|lap|circuit|sortie|teaching|drill|soccer|fauna|odyssey|crossing|peer|academy|job[0-4]|maker|time|cup|assignment|ai|arena|memory|sim|district|base|casebook|paperlab|trail|book|flight|week|bug|log|lab|bridge|cadet|workshop|project)-([1-9]|1[0-4])$/.test(name) ||
      /^mars-((colony|storm|golf|race)-([1-9]|1[0-4])|project-[0-5]|escape-([1-9]|1[0-4])-[0-2]|vault)$/.test(name)) {
      record(value);
      const row = out[name] = {};
      for (const [k, v] of Object.entries(value)) {
        if(name.startsWith('cadet-') && /^ink[0-2]$/.test(k)){
          check(typeof v==='string' && v.length<=3200);
          row[k]=v;
        }else if(name.startsWith('cadet-') && k==='inkPass'){
          row[k]=count(v,7);
        }else if(name.startsWith('log-')&&/^card[0-9]$/.test(k)){
          check(Array.isArray(v)&&v.length===4&&v[1]>0);
          row[k]=v.map((n,i)=>count(n,[999,1000000,5,1000000][i]));
        }else if(name==='orbit-1' && k==='suit'){
          check(Array.isArray(v) && v.length===3);
          row[k]=v.map(n=>count(n,3));
        }else if(name.startsWith('orbit-') && k==='medals')row[k]=count(v,15);
        else if(name.startsWith('lap-') && k==='record'){
          check(!!replayOf(Number(name.slice(4)),v));
          row.record=[...v];
        }else if(name==='lap-1' && k==='rig'){
          check(Array.isArray(v)&&v.length===3&&v.every((n,i)=>Number.isInteger(n)&&n>=0&&n<=(i===1?2:3)));
          row.rig=[...v];
        }else if(name.startsWith('flight-') && k==='application'){
          check(Array.isArray(v)&&v.length===4&&Boolean(v[2])===Boolean(v[3])&&(!v[2]||v[2]>=v[0]+7));
          row.application=v.map((n,i)=>count(n,[1000000,9999,1000000,2][i]));
        }else if (['code', 'notes', 'labCode', 'diagnosis'].includes(k)) {
          check(typeof v === 'string' && (!strict || v.length <= (k === 'diagnosis' ? 150 : 150000)));
          row[k] = v;
        } else if(name.startsWith('cup-') && ['version','deadline','marks','graded','sealed'].includes(k)){
          if(k==='sealed'||k==='graded'){check(typeof v==='boolean');row[k]=v}
          else { if (k==='version')check(v>0);row[k]=count(v,{version:20,deadline:8640000000000000,marks:7}[k]) }
        } else if(name.startsWith('circuit-') && k==='track'){
          check(validTrack(v));row.track=v;
        } else if(name.startsWith('circuit-') && k==='module')row.module=count(v,3);
        else if(name.startsWith('sortie-') && k==='log'){
          const limits=[8640000000000000,500,99999,2,2,2,2,2,2];
          check(Array.isArray(v)&&v.length===limits.length);
          row.log=v.map((x,i)=>count(x,limits[i]));
        } else if(name==='academy-1'&&k==='world'){
          check(validWorld(v));row.world=[...v];
        } else if(name==='academy-1'&&k==='path')row.path=count(v,4);
        else if(/^(peer|maker)-/.test(name)&&k==='parts'){
          check(Array.isArray(v)&&v.length===5);
          row.parts=v.map((n,i)=>{check(n>=[0,2,0,2,1][i]);return count(n,[4,9,4,9,20][i])});
        } else if(name.startsWith('maker-')&&k==='tested'){
          check(typeof v==='boolean');row.tested=v;
        } else if(name.startsWith('job')&&k==='capacity')row.capacity=count(v,9);
        else if ((name.startsWith('paperlab-') || name.startsWith('arena-')) && k==='sealed') {
          check(typeof v === 'boolean');
          row[k]=v;
        } else if (name.startsWith('district-') && k==='lecture') {
          check(Array.isArray(v) && v.length===5);
          row[k]=v.map((n,i)=>count(n,[8640000000000000,500,2,3,3][i]));
        } else if (name.startsWith('casebook-') && k==='weekly') {
          check(Array.isArray(v) && v.length >= 3 && v.length <= 5);
          const weeks = v.slice(2).map(n=>Math.floor(count(n,149)/10));
          check(weeks.every(w=>w>0 && w<=Number(name.slice(9))) && new Set(weeks).size===weeks.length);
          count(v[0], 420000);
          count(v[1], (1 << weeks.length)-1);
          row[k]=[...v];
        } else if (name.startsWith('base-') && k==='samples') {
          check(Array.isArray(v) && v.length>0 && v.length<=8 && v.every(n=>Number.isInteger(n)&&n>=-1&&n<=1000));
          row[k]=[...v];
        } else if (name.startsWith('trail-') && k==='recall') {
          check(Array.isArray(v) && v.length===5 && v[0]>0 && v[1]>0 &&
            (v[4] ? v[2]>0 && v[3]>=v[0]+7 : v[3]===0));
          row[k]=v.map((n,i)=>count(n,[2932896,2,2,2932896,2][i]));
        } else if (name==='trail-1' && ['location','finish','cache','club','crew'].includes(k)) {
          row[k]=count(v,{location:287,finish:3,cache:7,club:3,crew:2}[k]);
        } else if(k==='lastClass'&&name.startsWith('flight-')){
          check(Array.isArray(v)&&v.length===2);
          row[k]=[count(v[0],8640000000000000),count(v[1],7)];
        } else if(k==='transfer'&&name.startsWith('flight-')){
          check(Array.isArray(v)&&v.length===4&&[0,3,13].includes(v[3]));
          row[k]=[count(v[0],8640000000000000),count(v[1],8640000000000000),count(v[2],7),v[3]];
        } else if(k==='base'&&name==='flight-1'){
          check(Array.isArray(v)&&v.length===5);
          row[k]=v.map((n,i)=>count(n,[3,2,2,2,3][i]));
        } else if(k==='date'&&name.startsWith('flight-'))row[k]=count(v,2932896);
        else if (k==='route') row[k]=count(v,2);
        else if (k==='settlement'&&name==='workshop-4') {
          check(Array.isArray(v)&&v.length===6);
          check(v[3]>=3);
          row[k]=v.map((n,i)=>count(n,[10000,60,60,10,1000000,3][i]));
        }
        else if (k==='evidence'&&name.startsWith('cadet-')){
          check(Array.isArray(v)&&v.length===7);
          row[k]=v.map((n,i)=>count(n,[1000000,5,1,2,1000000,1000000,1000000][i]));
        }
        else if (/^(issue|retry)[0-9]$/.test(k)) row[k]=count(v,999);
        else if (k==='returnMask') row[k]=count(v,8191);
        else if (k === 'ghost') {
          check(typeof v === 'string' && /^\d{1,9}:[1-4]{24}$/.test(v));
          row[k] = v;
        } else if ([...earned, 'misread', 'needsReview'].includes(k)) {
          check(typeof v === 'boolean');
          row[k] = v;
        } else if (name.startsWith('drill-')&&k==='markedSet')row[k]=count(v,99990);
        else if (name.startsWith('drill-')&&k==='assisted'){check(typeof v==='boolean');row[k]=v;}
        else if (['misses', 'review', 'errors', 'guide', 'best', 'due', 'correctDay', 'gap', 'tries', 'hits', 'handScore', 'scenario'].includes(k)) {
          row[k] = count(v, k === 'guide' ? 3 : k === 'scenario' ? 100000000 : 10000000);
        } else check(!strict);
      }
    } else check(!strict);
  }
  return out;
}
export function exportProgress(data) {
  const text = JSON.stringify({ format, work: validated(data) });
  check(new Blob([text]).size <= 2000000);
  return text;
}
export function importProgress(text) {
  check(text.length <= 2000000);
  const payload = JSON.parse(text);
  check([format,'engg1001-progress-23','engg1001-progress-22','engg1001-progress-21','engg1001-progress-20','engg1001-progress-19','engg1001-progress-18','engg1001-progress-17','engg1001-progress-16','engg1001-progress-15','engg1001-progress-14','engg1001-progress-13','engg1001-progress-12','engg1001-progress-11', 'engg1001-progress-10', 'engg1001-progress-9', 'engg1001-progress-8', 'engg1001-progress-7', 'engg1001-progress-6','engg1001-progress-5','engg1001-progress-4','engg1001-progress-3','engg1001-progress-2'].includes(payload?.format) && Object.keys(payload).length === 2);
  const work = validated(payload.work);
  check(Object.keys(work).length > 0);
  return work;
}

// Preserve unsaved local edits and once-only awards. Merge fields from
// different weeks even if another tab hasn't received its storage event yet.
function completion(r){
  return !r?0:r[4]?3:r[2]?2:1;
}
export function merge(progress, incoming, baseline = {}, partial = false) {
  for (const [key, value] of Object.entries(incoming)) {
    if (typeof value === 'object' && !Array.isArray(value)) {
      if (/^(cup|circuit|maker|peer|paperlab|arena)-/.test(key)) {
        // A seal, original and repair form one attempt. Never attach another tab's
        // seal or solution to an edited draft. Keep the editor's row reference.
        const current = progress[key] ??= {};
        const best = /^(cup|circuit)-/.test(key) ? Math.max(current.best ?? -1, value.best ?? -1) : -1;
        if (JSON.stringify(current) === JSON.stringify(baseline[key] ?? {})) {
          if (!partial && (!key.startsWith('paperlab-') || Object.hasOwn(value, 'sealed'))) for (const field of Object.keys(current)) delete current[field];
          Object.assign(current, value);
        }
        if (best >= 0) current.best = best;
        if(key.startsWith('circuit-')&&value.solved)current.solved=true;
        continue;
      }
      const row = progress[key] ??= {};
      for (const [k, v] of Object.entries(value)) {
        if(key.startsWith('lens-')&&k==='atlas')row[k]=combineAtlas(row[k],v);
        else if(key==='lens-1'&&k==='study')row[k]=mergeSchedule(row[k],v,baseline[key]?.study);
        else if(key.startsWith('lens-')&&k==='practice')row[k]=combineAttempts(row[k],v);
        else if(key.startsWith('lens-')&&k==='grid')row[k]=joinGrid(row[k],v);
        else if(key.startsWith('lens-')&&k==='returns')row[k]=mergeReturns(row[k],v);
        else if(key.startsWith('lens-')&&k==='follow')row[k]=joinFollow(row[k],v);
        else if(key.startsWith('lens-')&&k==='papers')row[k]=mergePapers(row[k],v);
        else if(key.startsWith('lens-')&&k==='reviews')row[k]=mergeReviews(row[k],v);
        else if(key.startsWith('lens-') && ['faults','badges','stars','systems','fieldFlags'].includes(k)) row[k]=(row[k]||0)|v;
        else if(key.startsWith('lens-') && k==='route'){
          const existing=row.route;
          if(!existing||v[0]>existing[0])row.route=[...v];
          else if(v[0]===existing[0]){
            // Completion bits only refer to the seven topics they were earned on.
            if(existing.slice(2).join()===v.slice(2).join())existing[1]|=v[1];
            else if(JSON.stringify(existing)===JSON.stringify(baseline[key]?.route))row.route=[...v];
          }
        }
        else if(/^card[0-9]$/.test(k)&&key.startsWith('log-')){
          const old=row[k];
          if(!old||v[0]>old[0]||(v[0]===old[0]&&(v[1]>old[1]||(v[1]===old[1]&&v[2]<old[2]))))row[k]=[...v];
        }else if(k==='record'&&key.startsWith('lap-'))row.record=faster(+key.slice(4),row.record,v);
        else if(k==='application'){
          const old = row.application;
          // A later copy can fill an unanswered problem, never replace a
          // prediction made on an earlier calendar day.
          if (!old || (v[2] ? !old[2] || v[2] < old[2] : !old[2] && v[0] < old[0])) row.application = [...v];
        }
        else if (earned.includes(k)) row[k] = Boolean(row[k] || v);
        else if(k==='review' && key.startsWith('book-')) row.review ||= v;
        else if(k==='log'){
          const prev=row.log;
          if(!prev||v[0]>prev[0]||(v[0]===prev[0]&&v[1]>prev[1]))row.log=[...v];
          else if(v[0]===prev[0]&&v[1]===prev[1])for(let i=2;i<v.length;i++)row.log[i]=Math.max(prev[i],v[i]);
        }
        else if(k==='cache'||k==='medals'||k==='inkPass') row[k]=(row[k]||0)|v;
        else if(k==='lecture'){
          const old=row[k];
          if (!old || v[0]>old[0] || (old[0]===v[0] && v[1]>old[1])) row[k]=[...v];
          else if(old[0]===v[0] && old[1]===v[1]) { old[3] ||= v[3]; old[4] ||= v[4]; }
        }
        else if(k==='weekly') {
          const old=row[k];
          if (!old || v[0]>old[0]) row[k]=[...v];
          else if (v[0]===old[0] && v.slice(2).join()===old.slice(2).join()) old[1]|=v[1];
        }
        else if(k==='recall') {
          const old=row[k];
          if(completion(v)>completion(old) || (completion(v)===completion(old) && (v[0]>old[0] || (v[0]===old[0]&&v[3]>old[3]))))row[k]=[...v];
        }
        else if(k==='transfer'){
          const old=row[k]||[0,0,0,0];
          row[k]=[Math.max(old[0],v[0]),...(v[1]>old[1]?v:old).slice(1)];
        }
        else if (k==='settlement'||k==='evidence'||k==='lastClass'){
          if(!row[k] || v[0]>row[k][0] || (v[0]===row[k][0] && JSON.stringify(row[k])===JSON.stringify(baseline[key]?.[k])))row[k]=[...v];
        }
        else if (k === 'caught' || k === 'crew' || k === 'best' || /^(issue|retry)[0-9]$/.test(k)) row[k] = Math.max(row[k] || 0, v);
        else if (k==='returnMask') row[k]=(row[k]||0)|v;
        else if (JSON.stringify(row[k]) === JSON.stringify(baseline[key]?.[k])) row[k] = v;
      }
    } else if (key.startsWith('quiz-')) progress[key] = Math.max(value, progress[key] || 0);
    else if (value === true || JSON.stringify(progress[key]) === JSON.stringify(baseline[key])) progress[key] = value;
  }
}

// Salvage independent fields on this device. A file import still requires a completely valid record.
function localWork(raw) {
  const old = JSON.parse(raw);
  record(old);
  const data = {};
  for (const [name, value] of Object.entries(old)) {
    if (/^(lens|studio|orbit|lap|circuit|sortie|teaching|drill|soccer|fauna|odyssey|crossing|peer|academy|job[0-4]|maker|time|cup|assignment|ai|arena|memory|sim|district|base|casebook|paperlab|trail|book|field|flight|week|bug|mars|log|lab|bridge|workshop|project|cadet)-/.test(name) && value && typeof value === 'object' && !Array.isArray(value)) {
      const row = validated({ [name]: {} }, false)[name];
      if (!row) continue;
      for (const [field, item] of Object.entries(value)) {
        try { Object.assign(row, validated({ [name]: { [field]: item } }, false)[name]); }
        catch { /* Keep the other fields of a damaged draft. */ }
      }
      if (Object.keys(row).length || !Object.keys(value).length) data[name] = row;
    } else {
      try { Object.assign(data, validated({ [name]: value }, false)); }
      catch { /* Leave invalid legacy fields in the untouched original. */ }
    }
  }
  check(!Object.keys(old).length || Object.keys(data).length);
  return data;
}

export function withRecall(backup,current){
  const next=structuredClone(backup);
  for(const [id,v] of Object.entries(current)){
    if(id.startsWith('lens-')&&(v.reviews||v.grid||v.study||v.network||v.returns||v.papers||v.follow)){
      merge(next,{[id]:{...(v.follow?{follow:v.follow}:{}),...(v.returns?{returns:v.returns}:{}),...(v.papers?{papers:v.papers}:{}),...(v.reviews?{reviews:v.reviews}:{}),...(v.grid?{grid:v.grid}:{}),...(v.study?{study:v.study}:{}),...(v.network?{network:v.network}:{})}});
    }
    if(id.startsWith('flight-') && v.application?.[2])merge(next,{[id]:{application:v.application}});
    if(id.startsWith('trail-')&&(v.recall||v.previewed))merge(next,{[id]:{...(v.recall?{recall:v.recall}:{}),...(v.previewed?{previewed:true}:{})}});
  }
  return next;
}
export function journal(remember, label) {
  const data = {};
  let last, baseline = {}, unreadable = false, stamp;
  function load(raw) {
    if (!raw || raw === 'off') return {};
    return localWork(raw);
  }
  try {
    last = localStorage.getItem(key);
    const previousCopy = localStorage.getItem(previousProgress) ?? localStorage.getItem(livingKey);
    const prior = previousCopy ?? localStorage.getItem(controlKey) ?? localStorage.getItem(missionKey) ?? localStorage.getItem(orbitKey) ?? localStorage.getItem(lecturesKey) ?? localStorage.getItem(campus7) ?? localStorage.getItem(cooperativeKey) ?? localStorage.getItem(constellationKey) ?? localStorage.getItem(grandTourKey) ?? localStorage.getItem(stationKey) ?? localStorage.getItem(odysseyKey) ?? localStorage.getItem(academy) ?? localStorage.getItem(campus) ?? localStorage.getItem(capstone) ?? localStorage.getItem(frontier) ?? localStorage.getItem(rescue);
    const raw = prior === 'off' ? prior : last ?? prior ?? localStorage.getItem(autopilot) ?? localStorage.getItem(launchpad) ?? localStorage.getItem(voyage) ?? localStorage.getItem(colony) ?? localStorage.getItem(previous) ?? localStorage.getItem(oldKey);
    remember.checked = raw !== 'off';
    Object.assign(data, load(raw));
    if (remember.checked) {
      try {
        const saved = localStorage.getItem(sourceStamp);
        // An older version's clear saves exactly {}. Only honour a transition from a known
        // non-empty previous record. A first visit to an older build also writes {}.
        if (last !== null && previousCopy === '{}' && saved) {
          const priorFields = JSON.parse(saved);
          if (priorFields && Object.hasOwn(priorFields, 'priorPopulated') && priorFields.priorPopulated === true) {
            for (const id of Object.keys(data)) delete data[id];
          }
        }
        const delta = previousEdits(load(prior ?? (last === null ? raw : null)), data, saved);
        if (last !== null && prior !== null) merge(data, delta.edits, structuredClone(data), true);
        if (prior !== null || last === null || !saved) {
          const tracked = JSON.parse(delta.stamp);
          if (previousCopy !== null && Object.keys(tracked).length) tracked.priorPopulated = true;
          stamp = JSON.stringify(tracked);
        }
      } catch { /* An unreadable rollback copy cannot invalidate the current journal. */ }
    } else if (prior === 'off' && last !== null && last !== 'off') {
      // An explicit opt-out in the previous release also applies after returning.
      localStorage.setItem(key, 'off');
      localStorage.removeItem(sourceStamp);
      last = 'off';
    }
    baseline = structuredClone(data);
  } catch {
    unreadable = true;
    remember.checked = false;
    label.textContent = 'Could not read saved progress';
  }

  function save(replace = false) {
    if (unreadable) {
      remember.checked = false;
      label.textContent = 'Could not read saved progress. Export this session before clearing or restoring.';
      return;
    }
    label.textContent = remember.checked ? 'Saved on this device' : 'This session only';
    if (!replace && !remember.checked) return;
    try {
      const raw = localStorage.getItem(key);
      if (!replace && remember.checked && raw !== last) {
        if (raw === 'off' || raw === '{}') {
          remember.checked = false;
          label.textContent = 'Saving stopped in another tab';
          return;
        }
        merge(data, load(raw), baseline);
      }
      const next = remember.checked ? JSON.stringify(data) : 'off';
      localStorage.setItem(key, next);
      last = next;
      baseline = structuredClone(data);
      if (!remember.checked || replace) {
        stamp = undefined;
        localStorage.removeItem(sourceStamp);
        localStorage.removeItem(oldKey);
        localStorage.removeItem(previousProgress+':previous');
        if (!remember.checked) localStorage.setItem(previousProgress,'off');
        else localStorage.removeItem(previousProgress);
        localStorage.removeItem(livingKey+':previous');
        if (!remember.checked) localStorage.setItem(livingKey,'off');
        else localStorage.removeItem(livingKey);
        localStorage.removeItem(controlKey+':previous');
        if (!remember.checked) localStorage.setItem(controlKey,'off');
        else localStorage.removeItem(controlKey);
        localStorage.removeItem(missionKey+':previous');
        if (!remember.checked) localStorage.setItem(missionKey,'off');
        else localStorage.removeItem(missionKey);
        localStorage.removeItem(orbitKey+':previous');
        if (!remember.checked) localStorage.setItem(orbitKey,'off');
        else localStorage.removeItem(orbitKey);
        localStorage.removeItem(lecturesKey+':previous');
        if (!remember.checked) localStorage.setItem(lecturesKey,'off');
        else localStorage.removeItem(lecturesKey);
        localStorage.removeItem(campus7+':previous');
        if (!remember.checked) localStorage.setItem(campus7,'off');
        else localStorage.removeItem(campus7);
        localStorage.removeItem(cooperativeKey+':previous');
        if (!remember.checked) localStorage.setItem(cooperativeKey,'off');
        else localStorage.removeItem(cooperativeKey);
        localStorage.removeItem(constellationKey+':previous');
        if (!remember.checked) localStorage.setItem(constellationKey,'off');
        else localStorage.removeItem(constellationKey);
        localStorage.removeItem(grandTourKey+':previous');
        if (!remember.checked) localStorage.setItem(grandTourKey,'off');
        else localStorage.removeItem(grandTourKey);
        localStorage.removeItem(stationKey+':previous');
        if (!remember.checked) localStorage.setItem(stationKey,'off');
        else localStorage.removeItem(stationKey);
        localStorage.removeItem(odysseyKey+':previous');
        if (!remember.checked) localStorage.setItem(odysseyKey,'off');
        else localStorage.removeItem(odysseyKey);
        localStorage.removeItem(academy+':previous');
        if (!remember.checked) localStorage.setItem(academy,'off');
        else localStorage.removeItem(academy);
        localStorage.removeItem(campus+':previous');
        if (!remember.checked) localStorage.setItem(campus,'off');
        else localStorage.removeItem(campus);
        localStorage.removeItem(capstone+':previous');
        if (!remember.checked) localStorage.setItem(capstone,'off');
        else localStorage.removeItem(capstone);
        localStorage.removeItem(frontier+':previous');
        if (!remember.checked) localStorage.setItem(frontier,'off');
        else localStorage.removeItem(frontier);
        localStorage.removeItem(rescue+':previous');
        if (!remember.checked) localStorage.setItem(rescue,'off');
        else localStorage.removeItem(rescue);
        if (!remember.checked) localStorage.setItem(autopilot,'off');
        else localStorage.removeItem(autopilot);
        if (!remember.checked) localStorage.setItem(launchpad,'off');
        else localStorage.removeItem(launchpad);
        if (!remember.checked) localStorage.setItem(voyage,'off');
        else localStorage.removeItem(voyage);
        if (!remember.checked) localStorage.setItem(colony,'off');
        else localStorage.removeItem(colony);
        if (!remember.checked) localStorage.setItem(previous, 'off');
        else localStorage.removeItem(previous);
      } else if (stamp !== undefined) {
        localStorage.setItem(sourceStamp, stamp);
        stamp = undefined;
      }
    } catch {
      label.textContent = 'Storage unavailable · download your work';
    }
  }
  window.addEventListener('storage', event => {
    if (event.key !== key || event.newValue === last || !remember.checked) return;
    try {
      if (!event.newValue || ['off', '{}'].includes(event.newValue)) {
        remember.checked = false;
        label.textContent = 'Saving stopped in another tab';
        last = event.newValue;
        return;
      }
      const next = load(event.newValue);
      merge(data, next, baseline);
      baseline = next;
      last = event.newValue;
    } catch { /* Ignore incompatible cross-tab data. */ }
  });
  remember.onchange = () => save(true);
  if (remember.checked) save();
  else if (last === 'off') label.textContent = 'This session only';
  return {
    data, save,
    clear() {
      unreadable = false;
      for (const id of Object.keys(data)) delete data[id];
      save(true);
    },
    restore(reviewed) {
      const next = validated(reviewed);
      if (unreadable) remember.checked = true;
      unreadable = false;
      for (const id of Object.keys(data)) delete data[id];
      Object.assign(data, next);
      save(true);
    },
  };
}
