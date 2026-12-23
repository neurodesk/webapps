// Local simulation only. Exercise the actual seat client, including its
// admission backoff, full rejoin, duplicate prevention and patch merging.
import assert from 'node:assert/strict';
import {contract} from '../src/academy-data.js';
import {validGates} from '../src/terrain-course.js';
import { chromium } from '@playwright/test';
import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';
const gateOffers=Array.from({length:24},(_,i)=>[0,1,2+Math.floor(i/6),6+i%6]);
assert(gateOffers.every(validGates));
assert.equal(new Set(gateOffers.map(g=>g.join(','))).size,24);

const base = 'http://127.0.0.1:49771/';
const flightCases=Array.from({length:14},(_,i)=>contract(i+1,0).answer);
const total = Number(process.argv[2] || 800);
assert.ok([20,23,24,30,800,1000,1200].includes(total));
const source = await build({
  entryPoints: [fileURLToPath(new URL('../src/room-client.js', import.meta.url))],
  format: 'iife', globalName: 'rover', bundle: true, write: false,
});
const scenarios = await build({
  stdin: {contents:"export * from './academy-data.js'; export {gate} from './telemetry.js'; export {buildTrial, inCampus} from './campus-games.js'; export {inLecture,stationTable} from './interactive.js';",resolveDir:fileURLToPath(new URL('../src/', import.meta.url))},
  format: 'iife', globalName: 'games', bundle: true, write: false,
});
const browser = await chromium.launch();
const host = await browser.newPage({ serviceWorkers: 'block' });
let rejoined, admission;
host.on('websocket', socket => socket.on('framereceived', ({ payload }) => {
  if (typeof payload !== 'string' || !payload.startsWith('{')) return;
  const timing = JSON.parse(payload).readiness;
  if (timing?.rejoined) rejoined = timing.rejoined;
  if (timing?.admission) admission = timing.admission;
}));
try {
  await host.goto(base + '?live=1');
  await host.locator('#createRoom').click();
  await host.locator('#arena:visible').waitFor();
  const room = (await host.locator('#classCode').textContent()).split(' ')[1];
  const start = Date.now();
  const cohorts = await Promise.all(Array.from({ length: Math.ceil(total / 100) }, async (_, group) => {
    const p = await browser.newPage({ serviceWorkers: 'block' });
    await p.goto(base + '404.html');
    await p.addScriptTag({ content: source.outputFiles[0].text });
    await p.addScriptTag({ content: scenarios.outputFiles[0].text });
    await p.evaluate(({ room, group, total,flightCases,gateOffers }) => {
      const Socket = window.WebSocket;
      window.sockets = new Set();
      window.traffic = { bytes: 0, retry: 0, errors: [], examples:0 };
      window.WebSocket = class extends Socket {
        constructor(...args) {
          super(...args);
          window.sockets.add(this);
          this.addEventListener('message', e => {
            window.traffic.bytes += e.data.length;
            if (e.data.includes('GALLERY_SAMPLE_')) window.traffic.examples++;
          });
          this.addEventListener('close', e => {
            if (e.code === 4013) window.traffic.retry++;
            window.sockets.delete(this);
          });
        }
      };
      // Use the same public evidence as the browser. No server keys or seeds.
      function interactiveEntry(e, id) {
        const {kind,stage,prompt}=e;
        if(kind==='stockBots')return [1,0,1,0,0,0,0,0,0,-1,0,-1];
        if(kind==='pitchLeague')return [1,2,3,3,3,3,1,2,1,2,1,2];
        if(kind==='factoryLine')return window.games.stationTable((id-1)%4,stage);
        if(kind==='detectiveLab'){
          const [base,step]=prompt.starter.split('\n')[1].match(/\d+/g).map(Number);
          const bad=prompt.demand.findIndex((n,j)=>n!==base+j*step);
          return [bad,base+bad*step];
        }
        if(kind==='earthLift')return [id%3]; // Include incorrect final checks to exercise reserves.
        const [w,col,t,d]=prompt.demand;
        const x=(id-1)%w,value=(id-1)%10;
        return [[Number(x===col),Number(value>t),value+x+d][stage]];
      }
      function campusEntry(e, own) {
        const { kind, stage: j, prompt: q } = e;
        if (kind === 'commandDeck') {
          const input = Number(q.code.split(own.station + ' = ')[1].split(/\s/)[0]);
          const numbers = q.title.match(/\d+/g).map(Number);
          const cost = numbers.at(-1);
          return [[input * 2 + cost, 32 - input - cost, input * 3 + numbers[0] - cost][j]];
        }
        if (kind === 'heist') {
          const [a,b,c,d,token] = q.code.replace(/p\d = /g, '').match(/\d+/g).map(Number);
          return [[a+d, (b+c+token)%10, 10*token+d%10][j]];
        }
        if (kind === 'distortion') {
          const [, , , duration, first, , third, last] = q.code.match(/\d+/g).map(Number);
          return [[third - Number(q.title.match(/\d+/)?.[0]), (last-first)/duration, last/1000][j]];
        }
        if (kind === 'breakLab') {
          const [m,b] = q.demand;
          const x = j ? own.observed.findIndex((v,k) => v !== m*k+b) : 3;
          return [x,m*x+b];
        }
        for (let a=0; a<=12; a++) for (let b=0; b<=12-a; b++) for (let c=0; c<=12-a-b; c++) {
          if (window.games.buildTrial(kind,q.demand,[a,b,c]).pass) return [a,b,c];
        }
        throw new Error('No feasible design for ' + kind);
      }
      window.students = Array.from({ length: Math.min(100,total - group * 100) }, (_, i) => {
        const seat = { choice: (group * 100 + i) % 3 };
        const client = window.rover.roomClient({
          status() {},
          exit(m) { if (!m.includes('ended')) window.traffic.errors.push(m); },
          update(s) {
            if (s.rows || s.pending || s.mutedQuestions || s.explainCount != null || s.questionCount != null ||
                s.host || s.term || s.support || s.readiness || 'pace' in s || (s.phase === 'vote' && (s.counts || s.reason))) {
              window.traffic.errors.push('unexpected disclosure');
            }
            if (s.phase === 'lobby' && !seat.ready) {
              seat.ready = true;
              client.send({ type: 'ready', value: 'paper' });
            }
            if (s.campaign?.kind === 'reasons') {
              const e=s.campaign;
              if(!e.closed && (e.scores || 'key' in e.card || 'answer' in e.card))window.traffic.errors.push('early crew scores');
              if(!e.closed && !seat.explained) {
                seat.explained=true;
                client.send({type:'contribute',step:e.id,stage:e.stage,round:s.round,phase:s.phase,answer:'3',pick:i%3});
              }
              if(s.me.cadet?.sent)seat.explanationSent=true;
              if(e.closed && e.entries===total && e.scores.length===4)seat.scoresShown=true;
            }
            if (s.campaign?.kind === 'apply') {
              const e=s.campaign;
              if(e.matched||s.campaignDesk||(!e.closed&&('key' in e.card||e.initial)))window.traffic.errors.push('early transfer answer');
              if(!e.closed&&seat.applied!==e.stage){
                seat.applied=e.stage;
                client.send({type:'contribute',round:s.round,phase:s.phase,step:e.id,stage:e.stage,pick:i%3});
              }
              if(s.me.cadet?.sent)seat['applied'+e.stage]=true;
              if(e.closed&&e.initial&&e.entries===total)seat.compared=true;
            }
            if (s.campaign?.kind==='commons'){
              const e=s.campaign;
              if(!e.closed && seat.trip!==e.stage){
                seat.trip=e.stage;
                const tile=(s.me.id-1)%35;
                const values=[1,tile%7,Math.floor(tile/7),...(e.stage?[]:[2,1,0]),3,0,0,5,s.me.id%4+1,0];
                const crewSize=i=>Math.floor((total+3-i)/4);
                if(e.stage && !e.bonus.every((n,j)=>n===Math.floor(2*crewSize((j+3)%4)/crewSize(j))))window.traffic.errors.push('unsettled cargo');
                client.send({type:'contribute',round:s.round,phase:s.phase,step:e.id,stage:e.stage,values});
              }
              if(s.me.cadet?.sent)seat['trip'+e.stage]=true;
              if(e.closed && e.entries===total && e.atlas.split('2').length-1===Math.min(total,35))seat.settled=true;
            }
            if (s.campaign?.kind==='lifeline'){
              const e=s.campaign;
              if(s.campaignDesk||e.reports||e.aid||e.seed||e.question?.key!=null||(!e.closed&&e.lastAnswer!=null))window.traffic.errors.push('rescue disclosure');
              if(!e.closed&&seat.distress!==e.stage){
                seat.distress=e.stage;
                const k=4+Math.floor(e.caseId/11)%3,a=2+e.caseId%11,b=a+2+Math.floor(e.caseId/121)%5;
                const entry=e.stage===1?{lane:0,values:[(b+1+a)*k,0]}:{answer:0,route:1};
                client.send({type:'contribute',round:s.round,phase:s.phase,step:e.id,stage:e.stage,part:e.stage,...entry});
              }
              if(s.me.cadet?.sent)seat['rescue'+e.stage]=true;
              if(e.closed&&e.entries===total&&s.me.cadet?.work===2)seat.returned=true;
            }
            if(['cascade','exchange','sabotage','inspector','bots','decathlon','commandDeck','heist','defenceGrid','expo','breakLab','distortion','matrixLive','stockBots','pitchLeague','factoryLine','detectiveLab','earthLift','duelLive','cpuRelay','orbitalBuild','fieldMeet','blackBox','toolMarket','inquiry','refute','gridOps','relayLab','examCrew','autoRover','districts','allSystems','operations','proveLab','tribunal','relayRescue','roverConvoy','cityGrid','pitLane','floodWatch','smartCity','marsWorks','designStorm'].includes(s.campaign?.kind)){
              const e=s.campaign;
              if(e.seed||e.group!=null||e.results||e.solution!=null||e.policies||e.targets||e.lanes||e.hits||e.gates||e.offers||e.circuits||s.patterns||s.traceMatches||(!e.closed&&e.starts))window.traffic.errors.push('engineering disclosure');
              if(!e.closed&&seat.inFlight!==e.id+'-'+e.stage){
                seat.inFlight=e.id+'-'+e.stage;
                const settings=[1,2,3,4,4,3,2,1,s.me.id%2?1:-1,2];
                const extra={cityGrid:Array(32).fill(2),pitLane:Array.from({length:e.stage===2?24:12},()=>[3,1,0]).flat(),relayRescue:[3,4,5,6,7,8],roverConvoy:[4,3,3,2,3,2,2,1,2,1,1,1],floodWatch:settings,smartCity:settings,marsWorks:settings,designStorm:e.stage===0?[s.me.id%10]:e.stage===1?[s.me.id%2]:settings,duelLive:[e.stage*6-8],cpuRelay:[7],orbitalBuild:[1,2,3,4,5,6],fieldMeet:[8],blackBox:[1,2,3],toolMarket:[5,4],inquiry:[1],refute:[1],gridOps:[1],relayLab:[1],examCrew:[1],autoRover:[2,1,1,0,0,0],districts:[1],allSystems:[1],operations:[1],proveLab:[1,1],tribunal:[1]};
                const payload=extra[e.kind]?{values:extra[e.kind],...(e.kind==='designStorm'&&e.stage===0?{consent:true}:{})}:window.games.inLecture(e.kind)?{values:interactiveEntry(e,s.me.id)}:window.games.inCampus(e.kind)?{values:campusEntry(e,s.me.cadet)}:e.kind==='exchange'?{values:[2,0,-1,2,0,-1]}:e.kind==='cascade'?{values:e.prompt.demand}:e.kind==='bots'?{values:[2,3,4,1,3,4]}:e.kind==='sabotage'?{x:3,expected:9,pick:1}:e.prompt.choices?{pick:0}:{x:3};
                if(e.kind==='roverConvoy'&&!e.stage&&s.me.id<=24){
                  payload.gates=gateOffers[s.me.id-1];
                  payload.consent=true;
                }
                client.send({type:'contribute',step:e.id,stage:e.stage,round:s.round,phase:s.phase,...payload});
              }
              if(s.me.cadet?.sent)seat[e.kind+e.stage]=true;
              if(e.closed&&e.entries===total&&e.ending){
                if(['inquiry','refute','gridOps','relayLab','examCrew','autoRover','districts','allSystems'].includes(e.kind)&&e.board?.length!==4)window.traffic.errors.push('missing crew standings '+e.kind);
                if(['floodWatch','smartCity','marsWorks','designStorm'].includes(e.kind)&&e.world?.history?.length!==(e.kind==='designStorm'?1:3))window.traffic.errors.push('missing world replay');
                if(['relayRescue','roverConvoy'].includes(e.kind)&&e.history?.length!==3)window.traffic.errors.push('missing settlement replay');
                if(e.kind==='roverConvoy'&&e.history?.[2]?.[0]?.length!==48)window.traffic.errors.push('missing endurance lap');
                if(['cityGrid','pitLane'].includes(e.kind)&&(!e.finish||e.finish.length!==4||e.finish[0].length!==e.prompt.demand.length))window.traffic.errors.push('missing simulation finish');
                if(e.kind==='relayRescue'&&e.starts?.length!==3)window.traffic.errors.push('missing shift conditions');
                if(e.kind==='operations'&&e.dispatch?.history?.length!==3)window.traffic.errors.push('missing control room history');
                if(window.games.inLecture(e.kind)){
                  if(e.board?.length!==4||e.totals?.length!==4||e.playback?.stage!==2)window.traffic.errors.push('missing season results '+e.kind);
                  if(['factoryLine','matrixLive','detectiveLab'].includes(e.kind)&&e.board?.some(row=>row.points!==300))
                    window.traffic.errors.push('incorrect perfect round '+e.kind);
                }
                if(window.games.inCampus(e.kind)){
                  const minimum = ['defenceGrid','expo'].includes(e.kind) ? 270 : 300;
                  if(e.board?.length !== 4 || e.board.some(row=>row.points < minimum) || !s.me.cadet?.last?.passed)
                    window.traffic.errors.push('incorrect standings for '+e.kind);
                }
                seat[e.kind+'Done']=true;
              }
            }
            if(s.campaign?.kind==='human'){
              const e=s.campaign;
              if(e.register||e.seed||e.lanes||e.solution||e.hits)window.traffic.errors.push('register disclosure');
              if(!e.closed&&seat.register!==e.stage){
                seat.register=e.stage;
                const v=s.me.cadet.register.value;
                const x=e.stage===0?v*2+e.week:e.stage===1?(e.week<4?v+2:v%2?v+1:v/2):e.registers.reduce((a,b)=>a+b,0);
                client.send({type:'contribute',step:e.id,stage:e.stage,round:s.round,phase:s.phase,x});
              }
              if(s.me.cadet?.sent)seat['human'+e.stage]=true;
              if(e.closed&&e.entries===total&&e.ending.includes('online'))seat.pipeline=true;
            }
            if(s.campaign?.kind==='grandTour'){
              const e=s.campaign;
              if(e.seed||e.best||e.roll||e.results||e.hits||(!e.stage&&e.replay))window.traffic.errors.push('tour disclosure');
              if(!e.closed && seat.lap!==e.stage){
                seat.lap=e.stage;
                if(e.stage!==1||s.me.id!==1)client.send({type:'contribute',step:e.id,stage:e.stage,round:s.round,phase:s.phase,reading:window.games.gate(e.week,e.prompt.limits).answer,values:[0,...Array(10).fill(3)]});
              }
              if(s.me.cadet?.sent||(s.me.id===1&&e.stage===1))seat['heat'+e.stage]=true;
              if(e.closed&&e.replay?.length===4&&e.entries===total)seat.finishedTour=true;
              if(s.hold?.mode==='paper'&&e.stage===0)seat.paperPause=true;
            }
            if(s.campaign?.kind==='grandprix'){
              const e=s.campaign;
              if(e.leaders||e.offers||e.seed||(!e.closed&&e.result))window.traffic.errors.push('race disclosure');
              if(!e.closed&&e.stage&&!seat.driving){
                seat.driving=true;
                client.send({type:'contribute',round:s.round,phase:s.phase,step:e.id,stage:1,mod:i%4,version:1,consent:true,policies:Array(4).fill('00000001'.repeat(5))});
              }
              if(e.stage&&s.me.cadet?.sent)seat.enteredRace=true;
              if(e.closed&&e.entries===total&&e.result?.cards.length===7)seat.sawFinal=true;
            }
            if (s.campaign?.kind==='football'){
              const e=s.campaign;
              if(e.best||e.seed||s.term||s.campaignDesk||(!e.closed&&(e.final||e.average)))window.traffic.errors.push('early tactics');
              if(!e.closed&&!seat.kicked){
                seat.kicked=true;
                client.send({type:'contribute',round:s.round,phase:s.phase,step:e.id,stage:0,values:[1,2,3,3,3,3,1,2,1,2,1,2]});
              }
              if(s.me.cadet?.sent)seat.pitch=true;
              if(e.closed&&e.entries===total&&e.final?.length===6&&s.me.cadet?.matchPoints===e.average)seat.cup=true;
            }
            if (s.campaign?.kind==='medley'){
              const e=s.campaign;
              if(!e.closed && e.results)window.traffic.errors.push('early medals');
              if(!e.closed && seat.event!==e.stage){
                seat.event=e.stage;
                client.send({type:'contribute',round:s.round,phase:s.phase,step:e.id,stage:e.stage,...(e.stage?{values:[1,1,1,1]}:{answer:'1'})});
              }
              if(s.me.cadet?.sent)seat['event'+e.stage]=true;
              if(e.closed && e.entries===total && e.results?.length===4)seat.medals=true;
            }
            if (s.campaign?.kind==='disaster'){
              const e=s.campaign, crew=(s.me.id-1)%4;
              if(!e.closed && seat.disaster!==e.stage){
                seat.disaster=e.stage;
                const values=window.games.incident(e.stage,crew,e.seed,e.damage[crew]).answer;
                client.send({type:'contribute',round:s.round,phase:s.phase,step:e.id,stage:e.stage,values});
              }
              if(s.me.cadet?.sent && s.me.cadet.built)seat['fixed'+e.stage]=true;
              if(e.closed && e.entries===total && e.history.length===3 && e.history.every(n=>n===0))seat.safe=true;
            }
            if (s.campaign?.kind==='spaceport'){
              const e=s.campaign;
              if(!e.closed&&!seat.design){
                seat.design=true;
                const system=(s.me.id-1)%14;
                client.send({type:'contribute',round:s.round,phase:s.phase,step:e.id,stage:e.stage,system,path:0,values:flightCases[system]});
              }
              if(s.me.cadet?.repairs)seat.installed=true;
              if(e.closed&&e.launched&&e.entries===total)seat.liftOff=true;
            }
            if (s.campaign?.kind === 'lecture') {
              const e=s.campaign;
              if(e.votes||s.campaignDesk||(!e.closed&&e.stage!==1&&'key' in e.card))window.traffic.errors.push('private slide data');
              if(!e.closed&&e.stage!==1&&seat.slide!==e.stage){
                seat.slide=e.stage;
                client.send({type:'contribute',round:s.round,phase:s.phase,step:e.id,stage:e.stage,pick:i%3});
              }
              if(s.me.cadet?.sent)seat['slide'+e.stage]=true;
              if(e.stage===1&&'key' in e.card)seat.revealed=true;
              if(e.closed&&e.entries===total&&s.me.cadet?.built)seat.slideComplete=true;
            }
            if (s.campaign?.kind === 'industry') {
              const e=s.campaign;
              if(s.campaignDesk||s.term||(!e.closed&&e.points)||e.totals)window.traffic.errors.push('private league data');
              if(!e.closed&&seat.shift!==e.stage){
                seat.shift=e.stage;
                client.send({type:'contribute',round:s.round,phase:s.phase,step:e.id,stage:e.stage,club:i%4,values:[4,3,3+e.stage]});
              }
              if(s.me.cadet?.sent)seat['shift'+e.stage]=true;
              if(e.closed&&e.shifts.length===3&&e.points.every(n=>n>0))seat.finish=true;
            }
            if (s.campaign?.kind === 'gallery') {
              const e=s.campaign;
              const send=payload=>client.send({type:'contribute',step:e.id,stage:e.stage,round:s.round,phase:s.phase,...payload});
              if (!e.stage) {
                if (e.items.length || s.campaignDesk) window.traffic.errors.push('unapproved excerpt');
                if (!group && i<6 && !seat.offered) {
                  seat.offered=true;
                  send({consent:true,code:'# GALLERY_SAMPLE_'+i+'\n'+('# '+'x'.repeat(95)+'\n').repeat(11)+'print('+i+')'});
                }
              } else {
                if (e.items.length !== 6 || !e.items.every(x=>x.code.includes('GALLERY_SAMPLE_')) ||
                    (!e.closed && e.items.some(x=>x.counts))) window.traffic.errors.push('incorrect gallery frame');
                if (!seat.ballot && !e.closed) {
                  seat.ballot=true;
                  const others=e.items.filter(x=>x.n!==s.me.cadet.offered);
                  send({values:[others[i%others.length].n,others[(i+1)%others.length].n]});
                }
                if (s.me.cadet.sent) seat.galleryVoted=true;
                if (e.closed) seat.revealed=[0,1].every(j=>e.items.reduce((n,x)=>n+x.counts[j],0)===e.entries);
              }
            }
            if (s.campaign?.kind === 'diagnose' && !s.campaign.closed) {
              if (s.campaign.summary || s.campaign.correct || s.campaignDesk || s.campaign.seed !== undefined) {
                window.traffic.errors.push('diagnostic disclosure');
              }
              if (!seat.preflight) {
                seat.preflight = true;
                client.send({type:'contribute',picks:[0,1,2],step:s.campaign.id,stage:0,round:s.round,phase:s.phase});
              }
              if (s.me.cadet?.sent) seat.assessed = true;
            }
            if (s.colony?.mode==='colony') {
              if (!seat.launched) {
                seat.launched = true;
                client.send({type:'flight',values:[7],variant:0,step:s.colony.step,round:s.round,phase:s.phase});
              }
              if (s.me.flight === 100) seat.built = true;
            }
            if (s.phase === 'vote') {
              if (!s.me.voted && !seat.sent) {
                seat.sent = performance.now();
                client.send({ type: 'vote', choice: seat.choice, round: s.round, phase: s.phase });
              }
              if (s.me.voted && seat.sent && seat.choice === s.me.choice) {
                seat.delay ??= performance.now() - seat.sent;
                seat.voted = true;
                if (window.reconnecting && !s.patch) seat.back = true;
              }
            }
            if (s.phase === 'code' && s.me.score === (seat.choice === s.answer ? 10 : 0)) seat.scored = true;
          },
        });
        client.join(room);
        return seat;
      });
    }, { room, group, total,flightCases,gateOffers });
    return p;
  }));
  const all = prop => Promise.all(cohorts.map(page => page.waitForFunction(
    k => window.students.every(seat => seat[k]), prop, { timeout: 165000 })));
  await all('ready');
  console.log(total, 'admitted in', (Date.now() - start) / 1000, 'seconds');
  await host.locator('#campaignSetup summary').click();
  await host.locator('#launchCampaign').click();
  await all('assessed');
  await host.locator('#campaignStage').filter({hasText:total+' submitted'}).waitFor({timeout:45000});
  await host.locator('#sealCampaign').click();
  await host.locator('#campaignStage').filter({hasText:'Answer'}).waitFor({timeout:45000});
  console.log(total,'pre-lecture checks counted without publishing early answers');
  assert.ok(admission?.n === total && admission.median >= 1 && admission.p90 >= admission.median);
  console.log('Seat assignment to first readiness message (seconds)', admission);
  await host.locator('#deskLabel').click();
  await host.locator('#campaignGame').selectOption('gallery');
  await host.locator('#launchCampaign').click();
  for(let i=1; i<=6; i++) {
    const approve=host.locator('#approveExcerpt'+i);
    await approve.click({timeout:45000});
    await approve.waitFor({state:'detached'});
  }
  await host.locator('#deskLabel').click();
  await host.locator('#sealCampaign').click();
  await all('galleryVoted');
  await host.locator('#campaignStage').filter({hasText:total+' submitted'}).waitFor({timeout:45000});
  await host.locator('#sealCampaign').click();
  await all('revealed');
  const examples=(await Promise.all(cohorts.map(p=>p.evaluate(()=>window.traffic.examples)))).reduce((n,k)=>n+k,0);
  assert.equal(examples,2*total,'Only opening and revealing the vote should send the excerpts');
  console.log(total,'gallery ballots verified in both categories. Frames with approved excerpts:',examples);
  await host.locator('#campaignGame').selectOption('reasons');
  await host.locator('#launchCampaign').click();
  await all('explanationSent');
  await host.locator('#campaignStage').filter({hasText:total+' submitted'}).waitFor({timeout:45000});
  await host.locator('#sealCampaign').click();
  await all('scoresShown');
  console.log(total,'crew explanations accepted without early scores');
  await host.locator('#campaignGame').selectOption('apply');
  await host.locator('#launchCampaign').click();
  for(let stage=0;stage<2;stage++){
    await all('applied'+stage);
    await host.locator('#campaignStage').filter({hasText:total+' submitted'}).waitFor({timeout:45000});
    await host.locator('#sealCampaign').click();
  }
  await all('compared');
  console.log(total,'matched two-stage transfer submissions without early keys');
  await host.locator('#campaignGame').selectOption('lecture');
  await host.locator('#launchCampaign').click();
  for(const step of ['slide0','revealed','slide2']){
    await all(step);
    await host.locator('#campaignStage').filter({hasText:total+' submitted'}).waitFor({timeout:45000});
    await host.locator('#sealCampaign').click();
  }
  await all('slideComplete');
  console.log(total,'interactive slide pairs completed with private responses');
  await host.locator('#campaignGame').selectOption('disaster');
  await host.locator('#launchCampaign').click();
  for(let j=0;j<3;j++){
    await all('fixed'+j);
    await host.locator('#campaignStage').filter({hasText:total+' repairs'}).waitFor({timeout:45000});
    await host.locator('#sealCampaign').click();
  }
  await all('safe');
  console.log(total,'Disaster Day students credited through all three shifts, no outstanding damage');
  for(const kind of ['cascade','exchange','sabotage','inspector','bots','decathlon','commandDeck','heist','defenceGrid','expo','breakLab','distortion','matrixLive','stockBots','pitchLeague','factoryLine','detectiveLab','earthLift','duelLive','cpuRelay','orbitalBuild','fieldMeet','blackBox','toolMarket','inquiry','refute','gridOps','relayLab','examCrew','autoRover','districts','allSystems','operations','proveLab','tribunal','relayRescue','roverConvoy','cityGrid','pitLane','floodWatch','smartCity','marsWorks','designStorm']){
    await host.selectOption('#campaignGame',kind);
    if(['decathlon','orbitalBuild','fieldMeet','districts'].includes(kind))await host.selectOption('#tutorialGroup','2');
    await host.click('#launchCampaign');
    for(let j=0;j<3;j++){
      await all(kind+j);
      await host.locator('#campaignStage').filter({hasText:total+' submitted'}).waitFor({timeout:45000});
      if(kind==='roverConvoy'&&!j){
        await host.click('#deskLabel');
        await host.selectOption('#reviewCircuit','0');
        await host.click('#deskLabel');
      }
      if(kind==='designStorm'&&!j)host.once('dialog',d=>d.accept());
      if(['decathlon','orbitalBuild','fieldMeet','districts'].includes(kind)&&j===2)host.once('dialog',d=>d.accept());
      await host.click('#sealCampaign');
    }
    await all(kind+'Done');
    console.log(total,kind,'entries received for each stage');
  }
  for(const [kind,prop,n,done] of [['human','human',3,'pipeline'],['commons','trip',3,'settled'],['medley','event',4,'medals']]){
    await host.locator('#campaignGame').selectOption(kind);
    await host.locator('#launchCampaign').click();
    for(let j=0;j<n;j++){
      await all(prop+j);
      await host.locator('#campaignStage').filter({hasText:total+' submitted'}).waitFor({timeout:45000});
      await host.locator('#sealCampaign').click();
    }
    await all(done);
    console.log(total,kind,'students completed',n,'stages');
  }
  await host.locator('#liveWeek').selectOption('8');
  await host.locator('#campaignGame').selectOption('lifeline');
  await host.locator('#launchCampaign').click();
  for(let stage=0;stage<3;stage++){
    await all('rescue'+stage);
    await host.locator('#campaignStage').filter({hasText:total+' submitted'}).waitFor({timeout:45000});
    await host.locator('#sealCampaign').click();
  }
  await all('returned');
  console.log(total,'Week 8 rescue submissions verified across three stages');
  await host.locator('#liveWeek').selectOption('1');
  await host.locator('#campaignGame').selectOption('grandprix');
  await host.locator('#launchCampaign').click();
  await host.locator('#campaignStage').filter({hasText:'Design the qualifier'}).waitFor();
  await host.locator('#sealCampaign').click();
  await all('enteredRace');
  await host.locator('#campaignStage').filter({hasText:total+' submitted'}).waitFor({timeout:45000});
  await host.locator('#sealCampaign').click();
  await all('sawFinal');
  console.log(total,'robot championship entries confirmed, bracket received by all');
  await host.selectOption('#campaignGame','grandTour');await host.click('#launchCampaign');
  for(let i=0;i<3;i++){
    await all('heat'+i);
    const count=total-(i===1?1:0);
    await host.locator('#campaignStage').filter({hasText:count+' submitted'}).waitFor({timeout:45000});
    if(i===0){
      await host.click('#paperLive');await all('paperPause');await host.click('#pauseLive');
      await host.locator('#sealCampaign:visible').waitFor();
    }
    await host.click('#sealCampaign');
  }
  await all('finishedTour');
  console.log(total,'Grand Prix, paper pause, a missed heat and the shared final passed.');
  await host.locator('#liveWeek').selectOption('14');
  await host.locator('#campaignGame').selectOption('football');
  await host.locator('#tutorialGroup').selectOption('3');
  await host.locator('#launchCampaign').click();
  await all('pitch');
  host.once('dialog',d=>d.accept());
  await host.locator('#campaignStage').filter({hasText:total+' submitted'}).waitFor({timeout:45000});
  await host.locator('#sealCampaign').click();
  await all('cup');
  console.log(total,'football submissions acknowledged, six crew finals and private scores verified');
  await host.locator('#campaignGame').selectOption('spaceport');
  await host.locator('#launchCampaign').click();
  await all('installed');
  await host.locator('#campaignStage').filter({hasText:total+' contributions'}).waitFor({timeout:45000});
  await host.locator('#sealCampaign').click();
  await all('liftOff');
  console.log(total,'flight contracts verified and one collective launch');
  await host.locator('#liveWeek').selectOption('1');
  await host.locator('#campaignGame').selectOption('industry');
  await host.locator('#launchCampaign').click();
  for(let i=0;i<3;i++){
    await all('shift'+i);
    await host.locator('#campaignStage').filter({hasText:total+' submitted'}).waitFor({timeout:45000});
    await host.locator('#sealCampaign').click();
  }
  await all('finish');
  console.log(total,'clubs checked over three shifts, no missed submissions');
  await host.locator('#gameSettings summary').click();
  await host.locator('#launchGame').click();
  await all('built');
  await host.locator('#classPlanet').filter({hasText:total+' contributors'}).waitFor({timeout:45000});
  console.log(total,'unique colony contributions accepted');
  await host.locator('#roundControl').click();
  await all('voted');
  rejoined = undefined;
  const restart = Date.now();
  await Promise.all(cohorts.map(p => p.evaluate(() => {
    window.reconnecting = true;
    for (const socket of window.sockets) socket.close();
  })));
  await all('back');
  console.log('All ballots preserved across mass reconnect in', (Date.now() - restart) / 1000, 'seconds');
  await host.waitForFunction(n => document.querySelector('#classGoal').textContent.includes(n + ' of ' + n), total);
  await host.locator('#roundControl').click();
  await all('scored');
  assert.ok(rejoined?.n >= 3 && rejoined.median >= 1 && rejoined.p90 >= rejoined.median,
    'The lecturer should receive aggregate time away even after a classic vote');
  console.log('Rejoin timing after voting (seconds)', rejoined);
  const results = await Promise.all(cohorts.map(p => p.evaluate(() =>
    ({ ...window.traffic, times: window.students.map(s => s.delay) }))));
  assert.deepEqual(results.flatMap(r => r.errors), []);
  const times = results.flatMap(r => r.times).sort((a, b) => a - b);
  console.log(total, 'scores verified, no lost votes. p95 vote acknowledgement', Math.round(times[Math.ceil(total * .95) - 1]),
    'ms, admission retries', results.reduce((n, r) => n + r.retry, 0), 'received characters', results.reduce((n, r) => n + r.bytes, 0));
} finally {
  if (await host.locator('#arena').isVisible()) {
    await host.evaluate(() => document.getElementById('endClass').click());
    await host.locator('#lounge:visible').waitFor({ timeout: 10000 }).catch(() => {});
  }
  await browser.close();
}
