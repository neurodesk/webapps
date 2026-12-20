import { welcome } from '../src/welcome.js';
import {pilotPresentation} from '../src/deck.js';
import {cardFor} from '../src/revision-room.js';
import {scenario as incidentQuestion} from '../live/incident.js';
import {collectCode,previewPlan} from '../src/incident.js';
import {recovery} from '../src/adaptive-desk.js';
import {personalPaper} from '../src/adaptive-paper.js';
import {usableDemo} from '../src/campaign.js';
import {allGames as crewGames} from '../src/constellation.js';
import {cupRepair, cupInputs} from '../live/cup-repairs.js';
import {otherSolutions} from '../src/paper-partner.js';
import {buildExample,initial} from '../src/hands-on.js';
import {application as delayedProblem} from '../src/field-test.js';
import {gate,gateProgram,verified,trainingLimits} from '../src/telemetry.js';
import {enquiries} from '../src/measurements.js';
import {twin} from '../src/lab-pairs.js';
import {raceStarter,facultyTest,practiceCase,stages} from '../src/festival.js';
import { readFileSync } from 'node:fs';
import {specimen,checkpoint} from '../src/rescue-cases.js';
import {programs,routeExample,stock,fleetRunner,decode,race} from '../src/circuit.js';
import {comparisonQuestion} from '../live/explanations.js';
import {crossingTask,transcription} from '../src/crossing.js';
import {emergency} from '../src/odyssey.js';
import {forage,petBook,playbook,football,rivals} from '../src/football.js';
import {duel as editedDuel} from '../src/class-challenges.js';
import {eventTask,eventPoints,branchCard,dispatch,exampleTrip,roverProgram} from '../src/mission-control.js';
import {tracePath} from '../src/trace-lab.js';
import { contract,incident,blueprint,correct } from '../src/academy-data.js';
import { builderProgram,freshWorld,journey,recipes } from '../src/outpost.js';
import {timelineExample} from '../src/time-machine.js';
import { brief } from '../src/field-briefs.js';
import { experiment as model } from '../src/engineering-sandbox.js';
import { memoryLessons } from '../src/memory-lab.js';
import { projectTask } from '../src/capstone.js';
import { questionFor, application } from '../live/questions.js';
import { investigation } from '../src/investigations.js';
import { examTask, revisionCase } from '../src/practice-lab.js';
import {scene} from '../src/lenses.js';
import {lectureProblem,jobFor} from '../src/league.js';
import {programFor,robotModel,stations,drivePath} from '../src/traverse.js';
// Run after the build so the interpreter, NumPy and Matplotlib use the shipped wheel set.
import { loadPyodide } from 'pyodide';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { traceCard, writing, versions, quizzes, quiz } from '../src/study-bank.js';
import { testProgram, testCases } from '../src/study-tools.js';
import { fieldwork, simulate } from '../src/fieldwork.js';
import { assignment, raceProgram, evaluate as grade } from '../src/orbit-data.js';
import { reviews, definition } from '../src/critical.js';
import { diagnostic, component, same, showdown, evaluatePolicy } from '../src/voyage-data.js';
import { arrangement, drill, writtenExample } from '../src/learning-data.js';
import { simulateLab, experiment } from '../src/workshops.js';
import { project, projectReport, matrixOf, robots, robotTarget } from '../src/engineering.js';
import { relayTask, faulty, olympics } from '../src/campaign.js';
import { design, hearing } from '../src/contests.js';
import {task as repair,cityGoal,golf,golfResult,mystery} from '../src/fleet.js';
import {series} from '../src/measurements.js';
import { markingExample } from '../src/recall.js';
import { lessons, exampleCode } from '../src/illustrated-lessons.js';

const indexURL = fileURLToPath(new URL('../public/kernel/', import.meta.url));
const py = await loadPyodide({ indexURL, stdout() {}, stderr() {} });
await py.loadPackage(['numpy', 'matplotlib']);
py.runPython(`import contextlib, io, json, matplotlib
matplotlib.use('Agg')
def evaluate(code, expr='None'):
    ns = {}
    output = io.StringIO()
    with contextlib.redirect_stdout(output):
        exec(code, ns)
        result = eval(expr, ns)
    return json.dumps([output.getvalue().strip(), result])
`);
const run = (code, expr) => JSON.parse(py.runPython(`evaluate(${JSON.stringify(code)}, ${JSON.stringify(expr || 'None')})`));
import {missions} from '../src/missions.js';
// Run the exact AI draft, repair, test cases and Week 1 handoff shown to students.
for (const [minutes, draft, fixed] of [[3, '6', '360'], [0, '0', '0'], [0.5, '1.0', '60.0']]) {
  for (const [i, expected] of [[4, draft], [5, draft], [7, fixed]]) {
    assert.equal(run(welcome[i].code.replace('minutes = 3', 'minutes = ' + minutes))[0], expected);
  }
  assert.equal(run(welcome[9].practice.code.replace('minutes = 0.5', 'minutes = ' + minutes))[0], draft + '\n' + fixed);
}
assert.equal(run(welcome.at(-1).code)[0], '7');
for (const pair of lessons) {
  for (const item of pair) {
    for (const changed of [false, true]) {
      const code = exampleCode(item, changed);
      const plot = code.includes('plt.show()');
      const [printed, axes] = run(code, plot ? '[plt.gca().get_xlabel(), plt.gca().get_ylabel(), plt.gca().lines[0].get_xdata().tolist()]' : 'None');
      assert.equal(printed, changed ? item.other : item.output, item.title);
      if (plot) {
        assert.deepEqual(axes, ['Time (s)', 'Position (m)', [0, changed ? 2 : 1, 4]]);
        py.runPython("import matplotlib.pyplot as plt\nplt.close('all')");
      }
    }
  }
}
console.log('Illustrated lectures · all 28 worked examples and 28 changed programs verified in Python.');
import {simulations,scenario,examplePlan,sampleCode,controller,simulate as runSimulation} from '../src/simulator.js';
import {problem} from '../src/prediction.js';
import {intermediate,targeted} from '../src/pip-working.js';
for(let week=1;week<=14;week++){
  for(const [kind] of simulations)for(let stage=0;stage<3;stage++){
    const e={week,stage,kind,prompt:scenario(kind,stage,week*0x7affffff+stage)};
    for(const worked of [false,true]){
       const code=sampleCode(e,controller(e,worked));
       const v=run(code,'samples')[1];
       const trial=runSimulation(e,v);
       assert(trial);
       if(worked){assert.deepEqual(v,examplePlan(e));assert(trial.ok);}
    }
  }
  for(const j of [0,1,3]){
    const card=targeted(week,j,week+j);
    if(card)assert.equal(run(card.code)[0],String(card.answer));
  }
}
for(let k=0;k<3;k++)for(let x=k===0?0:1;x<=5;x++)for(let y=k===1?0:1;y<=3;y++){
  const q=problem(k,x,y);
  assert.equal(run(q.code)[0],String(q.options[q.correct]));
  assert.equal(new Set(q.options).size,3);
}
console.log('168 simulator controllers across 14 weeks, targeted repairs and prediction demos passed in Pyodide.');
import {checkpoints, comparison, comparisonProgram, repairExample} from '../src/pip-checkpoints.js';
import {retentionCard} from '../src/retention.js';
for(const m of missions){
  const w=m.week, rows=[...checkpoints(w,'42'),...intermediate(w,'42')];
  const program=comparisonProgram((w===2?'input=lambda prompt: "42"\n':'')+m.solution,rows);
  const results=comparison(rows,run(program,'samples')[1]);
  assert.deepEqual(results.filter(r=>!r.correct),[],'Checkpoint mismatch W'+w+': '+JSON.stringify(results.filter(r=>!r.correct)));
  for(let v=1;v<=20;v++){
    const q=repairExample(w,v);
    assert.equal(run(q.code)[0],String(q.answer),'Pip rebuild W'+w);
    for(const delay of [7,28]){
      const task=retentionCard(w,[300,v,0,0],delay);
      assert.equal(run(task.code)[0],String(task.answer),'Day '+delay+' W'+w);
    }
  }
}
console.log('14 mission comparisons, 280 guided repairs and 560 delayed checks passed in Pyodide.');
import {rehearsalCard} from '../src/pip-path.js';
for(let w=1;w<=14;w++)for(let issue=0;issue<10;issue++)for(let seed=1;seed<=20;seed++){
 const card=rehearsalCard(w,issue,seed);
 assert.equal(run(card.code)[0],String(card.answer),'Pip practice week '+w+', category '+issue+', version '+seed);
}
console.log('2,800 Pip examples and handwritten predictions match the shipped Python runtime.');
import {programme as connectedProgram,starter as connectedStarter,validPolicy,baseline as servicePlan,limit as safeLimit,drive as driveConnected} from '../src/connected-games.js';
for(let week=1;week<=14;week++)for(let stage=0;stage<3;stage++)for(const kind of ['relayRescue','roverConvoy']){
 const rover=kind==='roverConvoy', e={kind,week,stage,prompt:{demand:rover?Array.from({length:16},(_,i)=>i%12):[1,3,5,6,7,8]}};
 assert(!validPolicy(kind,run(connectedProgram(e,connectedStarter(e)),'samples')[1]));
 for(let j=0;j<(rover?1:4);j++){
  const ref=rover?Array.from({length:12},(_,i)=>safeLimit(i,stage)):servicePlan(e,j);
  const code=week<3?'plan = '+JSON.stringify(ref):rover?'def drive(slope,load,dust):\n    return max(1,4-slope-load*'+(stage===1?2:1)+'-dust*'+(stage===2?2:1)+')':'def control(load):\n    return min(9,load+'+[2,stage===1?3:1,0,stage===2?3:1][j]+')';
  const table=run(connectedProgram(e,code),'samples')[1];
  assert.deepEqual(table,ref);
  if(rover)assert.equal(driveConnected(e,table).points,100);
 }
}
console.log('210 emergency desk and rover programs agreed with the room. All 84 untouched starters refused.');
import {testContract,testRunner} from '../src/test-bench.js';
import {controlProgram,policyText,targets,forecast,worlds} from '../src/world.js';
for(let w=1;w<=14;w++){
 const spec=testContract(w);
 const code='def reference(x):\n    '+spec.setup+'\n    return '+spec.expr[0];
 const suite=Array.from({length:13},(_,x)=>'assert measure('+x+') == '+run(code,'reference('+x+')')[1]).join('\n');
 assert.deepEqual(run(testRunner(w,suite),'samples')[1],[0,1,1,1],'test bank W'+w);
 assert.deepEqual(run(testRunner(w,'assert measure(1) == -1000'),'samples')[1],[1,1,1,1]);
 for(const [kind] of worlds)for(let stage=0;stage<3;stage++)for(let j=0;j<4;j++){
  const rows=forecast(w,stage,kind),target=targets(rows,j);
  const body=policyText(rows,j,w);
  const answer=w<8?'plan = '+JSON.stringify(target):'plan = np.minimum(4, np.ceil(load / '+[2,4,2,2][j]+')).astype(int)';
  assert.deepEqual(run(controlProgram(body+'\n'+answer),'[int(v) for v in samples]')[1],target);
 }
}
console.log('14 Python assertion suites distinguish every fault and 672 controller runs match the Worker.');
import {application as transferProblem} from '../src/field-revision.js';
import {instruments as labs,scenarios,starter as fieldStarter,labProgram,assess} from '../src/field-models.js';
import {labAnswer} from './field-answers.js';
for(let w=1;w<=14;w++)for(let v=0;v<108;v++){
  const q=transferProblem(w,v);
  assert.equal(run('',q.expression)[1],q.answer,q.prompt);
}
for(const [id,lab] of labs.entries()){
  for(const setting of lab.range){
    const test=scenarios(id,setting);
    for(const code of [fieldStarter,labAnswer(id),labAnswer(id,true)]){
      const values=run(labProgram(code,test),'samples')[1];
      assert.equal(values.length,48);
      const failed=test.map((t,i)=>assess(id,t,values.slice(24*i,24*i+24)));
      assert.equal(failed.some(Boolean),code===fieldStarter,lab.name+' · '+setting+' · '+failed.join(' '));
    }
  }
}
console.log('1,512 applications and seven labs checked with two Python strategies, three settings, changed data and negative controls.');
import {prepareDispatch,dispatchPrompt} from '../live/dispatch.js';
for(let bug=0;bug<3;bug++)for(let stage=0;stage<3;stage++)for(const seed of [0,7,68,0xffffffff]){
  const e={kind:'proveLab',stage,seed};prepareDispatch(e,{bug});
  const [,required,claim]=dispatchPrompt(e,seed).code.split('\n').map(s=>s.split(' · ')[1]);
  const truth=run('','[[x,'+required+','+claim+'] for x in range(-12,13) if ('+required+') != ('+claim+')]')[1];
  assert.deepEqual(e.solution,truth);
}
import {samplesFor,roleIndex,transferCase} from '../src/systems-lab.js';
import {systemPrompt,enterSystem,launchSystems} from '../live/systems-lab.js';
// Independent Python calculations for the data shown on screen. Check every
// admissible test input against both implementations in Prove Me Wrong.
for(const seed of [0,1,57,1001,2147483648,4294967295]){
 for(const kind of ['inquiry','refute','autoRover','relayLab','allSystems','examCrew','gridOps','districts']){
 const e={week:8,kind,seed};launchSystems({},e,{group:1,grid:[3,0,0,0]});
 for(let i=0;i<3;i++){
 e.stage=i;
 e.prompt=systemPrompt(e,seed);
 if(kind==='refute'){
 const [correct,suspect]=e.prompt.code.split('\n').slice(1).map(s=>s.split(': ')[1]);
 const inputs=run('','[x for x in range(-12,13) if '+correct+' != '+suspect+']')[1];
 assert.ok(inputs.length>0&&inputs.length<25);
 assert.deepEqual(e.solution,inputs);
 continue;
 }
 if(kind==='allSystems')continue;
 let source;
 if(kind==='autoRover')source=e.prompt.starter.replace('return None','return max(0, 2-(surface+offset)%3-low)');
 if(kind==='relayLab'){
 for(let seat=1;seat<=3;seat++){
 const expr=e.prompt.choices[roleIndex(seat,i,3)].split(' · ')[1];
 assert.equal(enterSystem(e,{},seat,run(samplesFor(kind,'answer = '+expr),'samples')[1]),true);
 }
 e.baton=e.solution.reduce((t,x)=>t+x,0);
 continue;
 }
 if(kind==='inquiry')source=e.prompt.starter+'\nerrors = [v-(start+step*j) for j,v in enumerate(readings)]\nfault = next(j for j,d in enumerate(errors) if d)\nanswer = '+['fault','errors[fault]',(e.prompt.code.match(/now reads (\d+)/)?.[1]||0)+' - errors[fault]'][i];
 if(kind==='examCrew'){
 const [a,b,c]=e.prompt.code.match(/\d+/g).map(Number);
 source='area = '+a+' * '+b+'\ncapacity = '+c+'\nanswer = '+['area','(area-3)//capacity','-(-(area-3)//capacity)'][i];
 }
 if(kind==='gridOps'){
 const [s,b,a]=e.prompt.code.match(/\d+/g).map(Number);
 source='answer = '+[s+'-'+b,s+'*'+b+'-'+a,s+'//'+b][i];e.baton=e.solution;
 }
 if(kind==='districts'){
 const [links,a,b,c]=e.prompt.code.match(/\d+/g).map(Number);
 source='n = '+links+' + '+a+'\nanswer = '+['n','n*'+c+'-'+b,'n*'+b+'//'+c][i];
 }
 const samples=run(samplesFor(kind,source),'samples')[1];
 assert.equal(enterSystem(e,{total:0},1,samples),true,kind+' '+e.prompt.code+' · '+source);
 }
 }
}
for(let variant=0;variant<120;variant++){
 const a=3+variant%8,b=2+Math.floor(variant/8)%5,delta=b+variant%7;
 const inputs='a,b,d,v='+[a,b,delta,variant]+'\nimport numpy as np\nr=[a,b,a*b]\nspare=r\nspare[1]=b+1\npanel=np.array([[a,b],[a*b,b+1]])\nseq=['+transferCase(14,variant).prompt.split('[')[1].split(']')[0]+']\n';
 const answers=run(inputs,'[a*b+2,(a*b+1)//b,(lambda x:b*x-1)(a),int(a<=(a if v%2 else a+b)<a+b),r[1],a+sum(range(1,b+1)),dict(A=a).get("B",b)+a,int(panel[:,1].sum()),[a,a*b,b][1],abs(10*a-(10*a+(-d if v%2 else d))),(a+d*b-a)//b,a+b+b,max(0,a-(a+b))+b,next(j for j,x in enumerate(seq) if x<b)]')[1];
 assert.deepEqual(answers,Array.from({length:14},(_,i)=>transferCase(i+1,variant).answer));
}
console.log('Eight live engineering challenges and 1,680 field predictions verified against Python.');
import {traceProblem,scoringProgram} from '../src/trace-clinic.js';
import {formulaResults,collectOrbit} from '../src/orbit-games.js';
import {enterOrbit,orbitPrompt} from '../live/orbit-games.js';
for(const [group,op] of ['+ 2','* 2','+ 3','* 3','+ 4','+ 5'].entries()){
  const e={kind:'orbitalBuild',group,stage:2};
  e.prompt=orbitPrompt(e,0xffffffff);
  for(const cap of [false,true]){
    const expr=cap?'min(40, x '+op+')':'x '+op;
    const code='class Module:\n    def process(self, x):\n        return '+expr+' if x else 1';
    const samples=run(collectOrbit(e,code),'samples')[1];
    assert.equal(enterOrbit(e,{},0,samples),cap,'station '+group+' cap '+cap);
  }
}
for(let w=1;w<=14;w++)for(let i=0;i<36;i++){
 const seed=i*41+99;
 const p=traceProblem(w,seed);
 assert.deepEqual(run(p.code,'[int(a), int(b), int(result)]')[1],p.values,'trace '+w);
 assert.deepEqual(run(scoringProgram(w,seed,p.body),'samples')[1],[1,1],'solution '+w);
 if(i===0)for(const [code,v] of [['pass',[1,0]],['result =',[0,0]]])assert.deepEqual(run(scoringProgram(w,seed,code),'samples')[1],v)
}
for(const expr of ['x * x + 3','-(x+2) * 5','x % 3','x // -3'])assert.deepEqual(run('','['+expr+' for x in range(-8,10)]')[1],formulaResults(expr));
assert.deepEqual(run(collectOrbit({kind:'orbitalBuild',prompt:{demand:[0,1,2,3,4,5]}},'class Module:\n    def process(self, x):\n        return x+2'),'samples')[1],[2,3,4,5,6,7]);
console.log('Orbit · 504 trace tables and 1,512 marking examples across 14 topics, lecturer expressions and class interfaces verified.');
import {systems,lecturePrompt} from '../live/interactive.js';
import {includePanel} from '../src/interactive.js';
for (let stage=0; stage<3; stage++) {
  const screen = {kind:'matrixLive', width:5, extent:12, stage};
  screen.prompt = lecturePrompt(screen, 17);
  for (const seat of [1,4,12,16,21,1200]) {
    const {prompt} = includePanel(screen, seat);
    const [width,column,limit,shift] = prompt.demand;
    const row=Math.floor((seat-1)/width), col=(seat-1)%width, value=(seat-1)%10;
    const at=row+', '+col;
    assert.equal(run(prompt.code, 'int(a['+at+'])')[1],value);
    const expr = prompt.code.split('\n').at(-1);
    const selected = stage===0 ? 'int(np.shares_memory(a['+row+':'+(row+1)+', '+col+':'+(col+1)+'], '+expr+'))' : 'int(('+expr+')['+at+'])';
    assert.equal(run(prompt.code, selected)[1],[Number(col===column),Number(value>limit),value+col+shift][stage]);
  }
}
console.log('Human NumPy verified all three operations at initial, late and final seats.');
import {interventions,sessionPlan} from '../src/session-bank.js';
import {stationRule,stationTable} from '../src/interactive.js';
for(let n=6;n<=14;n++)for(const [name,code,answer] of systems(n)){
  assert.equal(Number(run(code)[0]),answer,name);
}
for(const [,,code,answer] of interventions)assert.equal(run(code)[0],answer);
for(let w=1;w<=14;w++)for(let i=0;i<4;i++){
  const item=sessionPlan(w,i);
  if(item)run(item.plan.pages[item.plan.steps.indexOf('demo')]);
}
for(let i=0;i<3;i++)for(let role=0;role<4;role++){
  assert.deepEqual(run('def station(x):\n    return '+stationRule(role,i),'[station(x) for x in range(6)]')[1],stationTable(role,i));
}
console.log('Verified 126 launch predictions, 14 tutor examples, 55 session demos and 12 factory functions in Python.');
for(let w=1;w<=14;w++)for(let v=0;v<36;v++){
 const problem=delayedProblem(w,v);
 assert.equal(run(problem.code)[0],problem.answer,'Application W'+w+' variant '+v);
}
console.log('Verified 504 delayed application answers against Python output.');
for(let week=1;week<=14;week++) for(let stage=0;stage<3;stage++) for(let seed=0;seed<cupInputs.length;seed++){
  const {solution,target,program,question}=cupRepair(week,stage,seed*7);
  assert.notEqual(run(question.code)[0],target,'Unfixed W'+week+'/'+stage);
  for(const [i,option] of question.choices.entries()){
    assert.equal(run(program(option))[0]===target,i===solution,'Cup W'+week+' stage '+stage+' seed '+seed+' '+option);
  }
}
console.log('252 World Cup cases · 42 repairs across all 14 weeks. Every starter misses and exactly one option passes.');
let recoveries = 0;
for (let w=1; w<=14; w++) {
  for (const [game] of crewGames) for (const stage of stages[game].keys()) {
    const q = recovery({game,stage},w);
    assert(usableDemo(q.code) && q.why && q.follow);
    assert.equal(run(q.code)[0],q.answer,game+' '+w+' '+stage);
    recoveries++;
  }
  for (let index=0; index<10; index++) {
    const [item] = personalPaper({['log-'+w]:{['issue'+index]:1}},w,1,310+index);
    assert.equal(item.week,w);
    const q = item.prediction;
    assert.equal(run(q.code)[0],q.answer,'Personal workbook W'+w+' mistake '+index);
  }
}
console.log(recoveries, 'recovery examples and 140 mistake-based workbook predictions verified in Python.');
import { paperStage } from '../src/campus-learning.js';
import { campusPlan } from '../src/campus-lecture.js';
import {studios} from '../src/studio-projects.js';
for(let w=1;w<=14;w++){
  assert.equal(run(campusPlan(w).pages[3])[0],traceCard(w,7).answer);
  for(let level=0;level<3;level++){
    const item=paperStage(w,level);
    for(const code of [item.code,item.other]){
      if(w<3)assert.equal(run(code)[0],String(item.check.expected));
      else assert(run(code,'bool('+item.check.check+')')[1],'Paper stage W'+w+' level '+level);
    }
    for(let topic=0;topic<9;topic++){
      const example=drill(topic,w,level);
      assert.equal(run(example.code)[0],String(example.answer),'Practice W'+w+' variant '+level+' topic '+topic);
    }
  }
}
console.log('14 classroom demos, 84 paper solutions and 378 practice drills checked in Python.');
import {secondAnswer} from '../src/paper-partner.js';
for(const p of studios){
 let sequence=p.data;
 for(const cell of p.stages){
   let fresh=false;
   try{fresh=run(sequence+'\n'+cell.start,'bool('+cell.check+')')[1];}
   catch{ /* Empty, unfinished cells cannot pass. */ }
   assert(!fresh,p.title+' starter');
   sequence+='\n'+cell.answer;
   assert(run(sequence,'bool('+cell.check+')')[1],p.title+' '+cell.goal);
   if(sequence.includes('import numpy as np')){
     const unaliased=sequence.replaceAll('import numpy as np','import numpy').replaceAll('np.','numpy.');
     assert(run(unaliased,'bool('+cell.check+')')[1],p.title+' without alias '+cell.goal);
   }
 }
}
for(let w=1;w<=14;w++)for(let v=1;v<=20;v++){
 const test=writtenExample(w,v);
 assert(run(secondAnswer(w,v),'bool('+test.check+')')[1],'W'+w+' alternative '+v);
}
console.log('All seven projects, 28 connected cell contracts and 280 alternative writing examples verified.');
const samples=code=>run(code,'list(map(float,samples))')[1];
for(let week=1;week<=14;week++){
 for(let index=0;index<10;index++)for(let serial=0;serial<20;serial++){
   const q=cardFor({week,index,count:2,serial});
   assert.equal(run(q.code)[0],String(q.answer),'Flashcard W'+week+' issue '+index+' variant '+serial);
 }
 for(const kind of ['bots','cascade','exchange'])for(let stage=0;stage<3;stage++){
   const e={kind,week,stage,impact:[0,0,0]};
   const q=incidentQuestion(e,0xffbb4321);
   const v=samples(collectCode(e,q.starter));
   assert.ok(previewPlan(kind,q,v),kind+' W'+week+' stage '+stage);
 }
}
assert.equal(run(pilotPresentation().pages[2])[0],'[8 5 9]\n5');
console.log('2,800 spaced card outputs and 126 engineering starters verified with shipped Python.');
for(let w=1;w<=14;w++){
 for(let i=0;i<12;i++){
 const limits=i?Array.from({length:10},(_,j)=>2+((i*13+j*3+i*j)%5)):trainingLimits(w);
 const task=gate(w,limits);
 const values=samples(gateProgram(task,task.solution,raceStarter));
 assert(verified(task,values[0]),'Telemetry reference W'+w);
 assert.deepEqual(values.slice(1),[0,...Array(10).fill(3)]);
 if(w===8)assert.throws(()=>samples(gateProgram(task,task.starter)),/Select all ten/);
 else assert(!verified(task,samples(gateProgram(task,task.starter))[0]),'Telemetry starter W'+w);
 }
}
console.log('All 14 weekly telemetry contracts · 168 repairs passed and 168 faulty programs rejected.');
for(let week=1;week<=14;week++){
 const q=twin(week);
 for(const [index,code] of q.programs.entries())assert.equal(run(code)[0],q.answers[index],'paired program '+week);
}
for(const [kind,names] of Object.entries(stages)) for(const stage of names.keys()){
  const task=practiceCase(kind,stage);
  if(task)assert.equal(run(task.code)[0],task.answer,kind+' catch-up '+stage);
}
for(const q of enquiries)assert.deepEqual(samples(q.starter+'\n'+q.solution),q.expected,q.name);
for(let i=0;i<3;i++)for(let n=3;n<=10;n++){
 const f=facultyTest(i,n);
 assert.deepEqual(run(f.code,'[lecturer(x) for x in range(61)]')[1],Array.from({length:61},(_,x)=>f.wrong(x)));
}
assert.deepEqual(samples('limits = [2]*10\n'+raceStarter),[0,...Array(10).fill(3)]);
console.log('28 paired Python programs, 5 field briefs, 1,464 faculty probes and racing policy passed.');
for(let w=1;w<=14;w++)for(const route of [1,2])for(const seed of [0,15,32,128,159,99990]){
 const tasks=[0,1,2].map(level=>specimen(w,seed,level,route));
 for(const t of tasks){
  assert.deepEqual(samples(t.solution+t.runner),t.answer,'Rescue W'+w+' seed '+seed);
  assert.notDeepEqual(samples(t.starter+t.runner),t.answer,'starter W'+w);
 }
 for(const offset of [12,24]){
  const q=checkpoint(w,seed,route,offset);
  assert(!tasks[2].inputs.some(x=>JSON.stringify(x)===q.input),'Reused W'+w);
  assert.equal(run(specimen(w,seed,1,route,offset).solution,'int(solve('+q.input+'))')[1],q.key);
 }
}
const patterns=programs(samples(routeExample+fleetRunner([1,2,3,4].map(stock))));
assert(race(stock(1),decode(patterns[0])).win);
console.log('504 rescue solutions, 504 starters, 336 unseen prediction cases and four robot policies checked in Python.');
py.runPython("import json");py.runPython(readFileSync(new URL('../src/trace.py',import.meta.url),'utf8'));
for(const [i,name] of [[5,'Loop visits'],[6,'Matrix slices'],[7,'Nested calls']]){
 const [title,code]=memoryLessons[i];assert.equal(title,name);
 const {events,error}=JSON.parse(py.runPython('_rover_trace('+JSON.stringify(code)+', {}, dict(memory=True,microscope=True))'));
 assert(!error);
 if(i===5)assert.equal(events.filter(e=>e.line===4&&e.event==='line').length,3);
 if(i===6){const [a,col,row]=events.at(-1).arrays;assert(a[3]);assert.equal(a[3],col[3]);assert.notEqual(col[3],row[3]);assert.deepEqual(a[4][1],['[0,1]','11']);}
 if(i===7)assert(events.some(e=>e.calls.map(c=>c[0]).join('/')==='output/loss'));
}
const encodedTrace=JSON.parse(py.runPython('_rover_trace("print(chr(55296))", {}, dict(motion=True))'));
assert.equal(encodedTrace.error ?? '', '');
assert.equal(encodedTrace.events.at(-1).output.trim().charCodeAt(0),55296);
for(const source of [
 'a = [1, 3]\nb = a\nprint(b[0])',
 'class Tank: pass\na = Tank()\na.volume = 1\nprint(a.volume)',
 'a = {"litres":1}\nprint(a["litres"])',
 'import numpy as np\na = np.array([1, 3])\nb = a[:1]\nprint(b[0])',
 'a = 1\nprint(a)'
]){
 const trace=control=>JSON.parse(py.runPython('_rover_trace('+JSON.stringify(source)+', {}, dict(memory=True,'+control+'))'));
 const original=trace('');
 const index=original.events.findLastIndex(f=>f.event==='line');
 const {cells,line}=original.events[index];
 const changed=trace('index='+index+', line='+line+', value=37, cell=json.loads('+JSON.stringify(JSON.stringify(cells[0]))+')');
 assert.equal(changed.changed,index);
 assert.equal(changed.events.at(-1).output.trim(),'37');
 assert.equal(original.events.at(-1).output.trim(),'1');
}
console.log('Five replay edits passed in Python, including a NumPy view and a Tank instance.');
const policy=samples(playbook.example+playbook.run);
const fox=samples(petBook.example+petBook.run);
for(let w=1;w<=14;w++){
 for(let seed=0;seed<54;seed++)for(const stage of [0,1]){
   const q=comparisonQuestion({week:w,seed},stage);
   assert.equal(run(q.code)[0],q.options[q.key],'comparison week '+w);
 }
 for(let v=0;v<4;v++){
  const t=crossingTask(w,v);assert.equal(run(t.solution,'adapt('+t.input+')')[1],t.answer,'paper W'+w);
  const written=w<3?'result = '+t.solution.split('return ').at(-1):t.solution.replace(/^import numpy as np\n/,'');
  const copy=transcription(w,t,written);
  assert.equal(run(copy.code,copy.check)[1],true,'Transcription without setup W'+w+' version '+v);
  assert(forage(fox,w,v).won,'creature W'+w);
 }
 for(let p=0;p<=2;p++)for(const route of [1,2])checkAcademy(emergency(w,route,p));
 const match=football(policy,rivals[0],w+7);
 assert(match.goals[0]>=match.goals[1]);
}
console.log('1,512 comparison items, 84 incidents, 56 transfer questions and all creature growth and football weeks passed in Python.');
for(const tile of '0123456789a')for(const stage of [0,1,2])for(let id=1;id<=4;id++){
  const e={base:tile.repeat(35),stage,week:stage*6+1,bonus:[0,0,0,0]};
  const example=exampleTrip(e,id);
  assert.deepEqual(samples(roverProgram(e,id-1,example)),[]);
  const trip=dispatch(e,id-1,samples(roverProgram(e,id-1,example.replace('x = None','x = plot % 7'))));
  assert(!trip.error,trip.error);
  assert.equal(trip.donated[id%4],2);
}
console.log('132 Python expeditions across all plot types and crew assignments passed.');
function checkAcademy(t){
  assert.deepEqual(samples(t.solution+t.runner),t.answer,t.goal);
  assert(!correct(samples(t.starter+t.runner),t.answer),t.goal);
}
for(let w=1;w<=14;w++){
  assert.equal(run(timelineExample(w))[0],traceCard(w,4).answer);
  for(let d=0;d<5;d++)checkAcademy(contract(w,d));
}
for(let shift=0;shift<3;shift++)for(let crew=0;crew<4;crew++)for(const seed of [0,873,4294967295])checkAcademy(incident(shift,crew,seed,seed%11));
for(let i=0;i<5;i++)for(let j=0;j<5;j++){
  const t=blueprint({parts:[i,3,j,7,2]});
  if(t)checkAcademy(t);
}
let colonyMap=freshWorld();
for(const [,program] of recipes){
  const trip=journey(colonyMap,samples(builderProgram(program,colonyMap)),[]);
  assert(!trip.error,trip.error);
  colonyMap=trip.steps.at(-1);
}
assert.equal(colonyMap[3],4);
console.log('Academy verified 70 career contracts, 36 incidents, creator operations, 14 branching examples and three rover programs.');
for(let rule=0;rule<4;rule++)for(let n=3;n<=30;n++)for(const edit of [0,1]){
 const q=editedDuel(rule,n,edit);
 assert.deepEqual(run(q.code,'[lecturer(i) for i in range(61)]')[1],Array.from({length:61},(_,x)=>q.wrong(x)));
 assert(q.target>0&&q.accepts(q.minimum,q.correct(q.minimum)));
}
for(let week=1;week<=14;week++){
 for(const track of [0,1,2])for(let version=1;version<=20;version++){
 const {q}=branchCard({week,track,version});
 assert.equal(run(q.code)[0],q.answer);
 }
 for(const seed of [0,1,2,3,4,5,4294967295])for(let stage=0;stage<4;stage++){
 const e={stage,week,seed}, q=eventTask(e);
 if(stage)assert.equal(eventPoints(e,{values:samples(q.starter+q.suffix)}),0);
 assert.equal(eventPoints(e,stage?{values:samples(q.solution+q.suffix)}:{answer:run(q.code)[0]}),100);
 }
}
console.log('224 lecturer programs, 840 adaptive branches and 392 Olympic entries passed.');
for (const [, code] of memoryLessons) run(code);
for(let w=1;w<=14;w++)for(let v=1;v<=20;v++){
 const {q,steps}=tracePath(w,v);
 const [output,probes]=run(q.code,'['+steps.slice(0,2).map(s=>'int('+s.probe+')').join(',')+']');
 assert.deepEqual([...probes,output], [steps[0].value,steps[1].value,String(steps[2].value)],'Checkpoint W'+w+' set '+v);
}
console.log('All 840 trace checkpoints verified in Python.');
for (let id=0;id<6;id++) for(const [d,k] of [[1,1],[1,10],[7,3],[10,10]]) {
  const q=model(id,d,k);
  const results=samples(q.prefix+q.code+q.suffix);
  assert.equal(results.length,q.reference.length);
  assert.ok(results.every((n,i)=>Math.abs(n-q.reference[i])<1e-7),q.title);
}
for (let week=1;week<=14;week++){
  for (const ai of [false,true]) {
    const t=brief(week,ai);
    for(const source of [t.fault,...t.solutions]){
      const checks = run(t.prefix+source+t.runner,'[bool('+t.cases.join('), bool(')+')]')[1];
      assert.equal(checks.every(Boolean),source!==t.fault,'Week '+week+' '+source+' '+checks);
    }
  }
}
console.log('All 28 faulty examples, 28 repairs, 24 engineering cases and '+memoryLessons.length+' memory examples checked in Pyodide.');
for (let week=1;week<=14;week++){
  const q=investigation(week);
  assert.equal(run(q.code)[0],q.answer);
  assert.equal(run(q.experiment)[0],q.evidence);
  const live=questionFor({kind:'reasons',week,seed:11});
  assert.notEqual(live.code,q.code);
  assert.equal(run(live.code)[0],live.answer);
  const u=application(week);
  assert.equal(run(u.code)[0],u.options[u.key]);
  const exam=examTask(week);
  assert(run(exam.prefix+otherSolutions[week-1],'bool(('+exam.example.check+') and ('+exam.edge+'))')[1],'alternative W'+week);
  assert(run(exam.prefix+exam.code,'bool(('+exam.example.check+') and ('+exam.edge+'))')[1]);
  for(let index=0;index<10;index++)for(let d=0;d<7;d++){
    const r=revisionCase(index,week,d);
    assert.equal(run(r.code)[0],r.answer);
  }
}
for (let route=0;route<3;route++)for(const scenario of [1,42,100000000]){
  const data={'base-10':{route},'base-13':{scenario}};
  for(let week=8;week<=14;week++){
    const q=projectTask(data,week);
    const result=samples(q.solution+q.suffix);
    assert(q.correct(result));
    assert(run(q.solution+q.suffix,'bool('+q.test+')')[1]);
    if(week===8) assert(!run(q.solution.replace('int(', 'float(')+q.suffix,'bool('+q.test+')')[1]);
    let initial;
    try { initial=samples(q.starter+q.suffix); }
    catch (error) { assert.equal(error.type,'TypeError'); }
    assert(!q.correct(initial));
    (data['base-'+week]??={}).samples=result;
    assert(projectTask(data,week).model.own[week-8]);
  }
}
for(let id=0;id<5;id++)for(let n=1;n<=3;n++){
 const q=scene(id,n);
 assert.equal(run(q.code)[0],q.answer,'Exact output for visual model '+id+' / '+n);
}
for(let week=1;week<=14;week++){
  const goal=stations[week-1];
  assert.deepEqual(drivePath([2,6],samples(programFor([2,6],goal,robotModel))).at(-1),goal);
  for(let stage=0;stage<3;stage++){
    const q=lectureProblem(week,stage);
    assert.equal(run(q.code)[0],q.answer);
    run(q.guide);
    for(const kind of ['outbreak','finale']){
      const task=jobFor({kind,week,stage,seed:9876});
      assert(task.accepts(samples(task.prefix+task.solution)));
    }
  }
}
console.log('15 animated examples, 14 scout missions, 42 exact predictions and 84 team fixes passed.');
for(let focus=0;focus<8;focus++)for(const seed of [0,1,2]){
 const q=mystery({focus,seed});
 assert.equal(run(q.code)[0],q.options[q.key]);
}
for(const entry of series){
  const values=samples(entry.starter+entry.solution);
  assert.equal(values.length,entry.expected.length);
  values.forEach((n,i)=>assert.ok(Math.abs(n-entry.expected[i])<1e-6,entry.name));
}
for(let week=1;week<=14;week++)for(const seed of [0,38,4294967295]){
  for(let stage=0;stage<3;stage++){
    const t=repair({week,seed,stage});
    assert(t.accepts(samples(t.prefix+t.solution)));
  }
  const event={week,seed},g=golf(event),city=cityGoal(event);
  assert(golfResult(event,g.solution));
  assert.deepEqual(samples('samples = ['+g.solution+' for x in range(13)]'),g.values);
  assert(city.valid(samples('budget = '+city.cap+'\n'+city.solution)));
}
console.log('Five recorded datasets, 126 wave and rescue solutions, 42 city builds and 42 golf solutions passed.');
for (let week=1;week<=14;week++) {
  for (const seed of [0,17,39,100000003,4294967295]) {
    for(const kind of ['defence','auction','mystery','hack']){
      const task=design({kind,week,seed,stage:1,owners:[0,1,2]},0);
      const result=task.score(samples(task.prefix+task.solution));
      if(kind==='mystery') assert.equal(result,100);
      else if(kind==='auction') assert.equal(result,80);
      else assert.ok(result>0&&Number.isFinite(result));
    }
    const q=hearing({seed});
    for(const [i,code] of q.choices.entries()) for(const [j,x] of q.witnesses.entries()) {
      const [value,count]=run('class Readings(list):\n    def __iter__(self):\n        self.count=0\n        for v in super().__iter__():\n            self.count+=1\n            yield v\n'+code+'\ndata=Readings('+JSON.stringify(x)+')','(safe(data),data.count)')[1];
      assert.equal(q.results[j][i],(value?'True':'False')+' / '+count);
    }
  }
}
console.log('Autopilot verified 280 Python contest designs and 840 court verdicts and inspection counts.');
for(let i=0;i<6;i++)for(let incident=0;incident<3;incident++){
  const task=project(i,incident);
  for(const code of [task.starter,task.solution])assert.equal(projectReport(task,samples(task.prefix+code)).ok,code===task.solution,task.title+' '+incident);
}
for(let i=0;i<5;i++){
  const m=matrixOf([-3,0,1,2,3,4,5,6,7],i,4);
  assert.deepEqual(samples(m.code),m.expected);
}
assert.deepEqual(samples(robots.starter.replace('self.x += 1','self.x += self.step')),robotTarget);
for(let week=1;week<=14;week++) {
  for(const v of [1,2,3]){
    const m=markingExample(week,v);
    if(m.mask===3)assert.throws(()=>run(m.code));
    else run(m.code);
  }
  for(let seed=0;seed<5;seed++){
    const e={week,seed};
    for(e.stage=0;e.stage<3;e.stage++){
      const task=relayTask(e);
      e.input=samples(task.prefix+task.solution);
      assert.ok(task.accepts(e.input));
    }
    const q=faulty(e);
    assert.deepEqual(run(q.code,'[measure(x) for x in range(61)]')[1],Array.from({length:61},(_,i)=>q.wrong(i)));
    assert.ok(q.ok(q.example,q.correct(q.example)));
    const o=olympics(e);
    assert.equal(o.scores(samples(o.prefix+o.solution))[0],100);
  }
}
console.log('Launchpad verified · 18 projects, all matrix operations, robots, sample answers and 70 relay, fault and Olympic sets.');
for (const kind of ['number','object','list','array']) for (const copy of [false,true]) for (const index of [0,1,2]) {
  const sample=arrangement(kind,7,9,copy,index);
  assert.equal(run(sample.code)[0],sample.values.join(' '),kind);
}
for (let s=0;s<3;s++) {
  for(let i=0;i<6;i++){
    const task=experiment(i,s);
    for(const code of [task.starter,task.solution]){
      const values=run(code,'list(map(float,samples))')[1];
      const result=simulateLab(i,s,values);
      assert.equal(result.ok,code===task.solution,task.title+' '+s+' '+result.message);
    }
  }
  for(let w=1;w<=14;w++) {
    const q=diagnostic(w,s);
    assert.equal(run(q.code)[0], q.options[q.key], 'Exact printed output, concept '+w+' / '+s);
    assert.equal(new Set(q.options).size,3,'Distractors '+w+' / '+s);
    const ex=writtenExample(w,s+1);
    assert.equal(run(writing(w,s+1).code,ex.check)[1],true);
    for(let part=0;part<4;part++){
      const task=component(w,s,part);
      for(const code of [task.starter,task.solution]) assert.equal(same(run(code,'samples')[1],task.expected),code===task.solution);
    }
  }
  for(let i=0;i<10;i++){
    const item=drill(i,1,s);
    assert.equal(run(item.code)[0],item.answer);
  }
}
assert.ok(evaluatePolicy(run(showdown.solution,'samples')[1],101));
for (let v = 1; v <= versions; v++) {
  quizzes.forEach((_, i) => {
    for (const q of quiz(i + 1, v)) assert.equal(run(q.code)[0], q.answer, 'Quiz ' + (i + 1) + ', version ' + v);
  });
  for (let w = 1; w <= 16; w++) {
    const q = traceCard(w, v);
    assert.equal(run(q.code)[0], q.answer, 'Trace ' + w + ', set ' + v);
    if (w > 14) continue;
    const n = v + 3;
    const examples = [
      ['cost(2)', 2 * n + 2 + v % 4], ['decode("35")', 35 - n], ['panels(3*' + n + '+1)', 3],
      ['drain(2*' + n + ')', 0], ['tail(list(range(' + n + '+1)))', [n]], ['total([" 2 ", "3"])', 5 + n * 2],
      ['(lambda d: (credit(d, 1), d[1])[1])({1:3})', 3 + n],
      ['convert(__import__("numpy").array([[1,' + n + ']])).tolist()', [1]],
      ['hot(__import__("numpy").array([0,' + n + '])).tolist()', [n]],
      ['error(0)', 100], ['velocity(0,' + n + ')', 1],
      ['(lambda p: (p.step(), p.x)[1])(Probe())', n + 1],
      ['hits([0,1])', 1], ['remaining([2,100,1])', n - 2],
    ];
    const [expr, expected] = examples[w - 1];
    assert.deepEqual(run(writing(w, v).code, expr)[1], expected, 'Writing ' + w + ', set ' + v);
  }
}
for (const [i, [, , , input, expected]] of testCases.entries()) {
  const witness = 'assert solve(' + input + ') == ' + expected;
  assert.deepEqual(run(testProgram(i, witness), '[valid, exposed]')[1], [true, true]);
  assert.throws(() => run(testProgram(i, 'assert False')));
}
for (const { week, starter, solution } of fieldwork) {
  for (const code of [starter, solution]) {
    const [, samples] = run(code, 'list(map(float, samples))');
    assert.equal(simulate(week, samples, week === 9).ok, code === solution, 'Field stop ' + week);
  }
}
console.log('Python verified 1,000 quiz items, 320 tracing answers, 280 written functions, eight counterexamples and 14 pairs of field programs.');
let trials = 0;
function checkFlight(mode,week,variant=0,seed=week*1001){
  const task = assignment(mode,week,seed,variant);
  for(const code of [task.starter,task.solution]){
    const source=['race','golf'].includes(mode)?raceProgram(code,seed):code;
    const [,values]=run(source,'list(map(float,samples))');
    assert.equal(grade(mode,week,seed,variant,values).ok,code===task.solution,mode+' '+week+' '+variant+' '+seed);
  }
  trials++;
}
for(let week=1;week<=14;week++){
  checkFlight('colony',week);
  for(let k=0;k<3;k++)checkFlight('escape',week,k);
}
for(let i=0;i<6;i++)checkFlight('project',1,i);
checkFlight('vault',1);
for(let i=1;i<=75;i++)for(const mode of ['storm','race','golf'])checkFlight(mode,1,0,i*95381);
for(const [name,,bad,good,,, ,other,tests] of reviews){
  const check=code=>run(definition(code),'all(['+tests.join(',')+'])')[1];
  let accepted=false;
  try { accepted=check(bad); }catch{/* Imaginary APIs and invalid indices must fail. */}
  assert.equal(accepted,false,name);
  assert.ok(check(good),name);
  assert.ok(check(other),name);
}
console.log('Python verified',trials,'Mission Control starter/solution pairs and all six AI review cases.');

const designs=[[6,2],[2,2,3],[0,1],Array.from({length:12},(_,i)=>+(i%4===1)),[0,3,4,3,0],[7,7,3],[10000,30,53]];
for(const [i,design] of designs.entries()){
 for(const state of [initial(i),design]){
  const [,program,expected,ready]=buildExample(i,state);
  assert.equal(run(program)[0],String(expected),'model '+i);
  assert.equal(ready,state===design);
 }
}
console.log('Seven interactive designs, including plots and 10,000 trials, and 14 alternative exam answers verified in Python.');
