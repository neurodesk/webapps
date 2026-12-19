import { bridges } from './city-season.js';
import { renderer } from './red-planet.js';
import { tile, tiles, height } from './outpost.js';
import { terrain, validAtlas, crews,condition } from './mission-control.js';
import { node, note, action, group, disclose } from './study-tools.js';

const raceLanes = live => live?.crewLabels
  ? (live.distances ?? [0,0,0,0]).map((x,i)=>[(x/(live.maxDistance||64)*6-3)*3.1,(1.5-i)*3.1])
  : live?.sites?.map(point);
const point = (i) => [((i % 7) - 3) * 3.1, (2 - Math.floor(i / 7)) * 3.1];
const describe = (n, i) =>
  '(' + (i % 7) + ', ' + Math.floor(i / 7) + ') ' + tiles[tile(n)] + (n ? ' · level ' + height(n) : '');
const metal = '#273452',
  glass = '#62e7ed',
  ivory = '#ffefd2',
  gold = '#ffd361';

export function settlementView(world, compact = false, live) {
  const panel = node('div', '', 'rover-stack'),
    canvas = node('canvas', '', 'nd-plot-canvas rover-plot');
  canvas.width = 960;
  canvas.height = 448;
  canvas.setAttribute('role', 'img');
  const draw = renderer(canvas),
    label = note(''),
    list = note('');
  let pos = world[0],
    angle = live?.crewLabels ? -0.08 : -0.23,
    close = false;
  let centres=raceLanes(live),frame,clock=0;
  let cameraMode=0,changed;
  const cameraButtons=[];
  function camera(mode) {
    if(mode!==undefined){
      cameraMode=mode;
      cameraButtons.forEach((b,i)=>b.setAttribute('aria-pressed',String(mode===i)));
      redraw();
    }
    return cameraMode;
  }
  function paint(prism, shadow, groundStrip) {
    // The two service corridors and the fourteen battery stacks sit outside the building plots.
    if(live?.works){
      const [power,water,traffic,radio]=live.carry||[6,0,0,0];
      const signal=[power?gold:metal,water?'#ff625e':glass,traffic?'#ff625e':ivory,radio?'#ff625e':glass];
      // Each link is a span above the service track. All four cities complete a raised viaduct.
      const built=bridges(live.grid);
      if(live.grid?.some(Boolean))for(let i=0;i<14;i++){
        const x=(i%7-3)*3.1,z=i<7?7.48:-7.48;
        for(let j=0;j<4;j++)if(live.grid[j]&(1<<i)){
         const u=x+(j-1.5)*.76;
         prism(u,.01,z,.13,.27,.56,metal);
         prism(u,.58,z,.74,.36,.13,built[i]?glass:ivory);
        }
        if(built[i])prism(x,.76,z,3.06,.22,.08,gold);
      }
      if(live.crewLabels){
        for(let j=0;j<4;j++){
         const z=(1.5-j)*3.1;
         groundStrip(0,z,20.6,2.1,metal);
         for(let i=0;i<=16;i++)groundStrip((i/16*6-3)*3.1,z-.76,.11,.32,ivory);
         groundStrip(9.3,z,.15,2.1,gold);
         for(const marker of live.markers||[]){
           const gateX=18.6*marker.metres/live.maxDistance-9.3;
           const light=marker.active?glass:marker.id%2?gold:ivory;
           const rise=.26+.22*Math.floor(marker.id/4);
           for(const edge of [-1,1]){
             prism(gateX,.02,z+edge*.98,.12,.12,rise,light,6);
             if(marker.id&2)prism(gateX,rise,z+edge*.98,.15,.15,.11,gold);
           }
           groundStrip(gateX,z,.09,1.88,light);
         }
        }
      }else if(live.carry){
        // Tank depth, signal lamps and train position follow the settled readings.
        for(let j=0;j<power;j++)prism(-10.25,.12+j*.23,2,.54,.56,.18,gold,8);
        for(let j=0;j<2;j++)prism(10.3,0,3+j*1.55,1.05,1.05,.14+.35*(4-water),glass,10);
        const tx=-8+3*(live.transit??live.hour??0);
        // A greenhouse lights up for each group of twelve residents. The
        // freight train follows the settled transit trace, including stops.
        for(let i=0;i<Math.ceil((live.residents||0)/12);i++){
          const x=-6.4+i*3.2,z=-7;
          prism(x,.02,z,1.48,.74,.18,metal);
          prism(x,.2,z,1.34,.63,.65,power&&!water?glass:metal,8,.6);
          prism(x,.85,z,.38,.29,.16,radio?gold:ivory,8);
        }
        groundStrip(0,7.2,20,.56,metal);
        for(let i=-9;i<=9;i++)groundStrip(i,7.2,.06,.68,ivory);
        for(let j=0;j<3;j++){
          const x=tx-j*.88;
          prism(x,.1,7.2,.8,.58,.49,traffic>1?signal[2]:ivory);
          prism(x,.59,7.2,.58,.46,.24,traffic?gold:glass);
          for(const d of [-1,1])prism(x+d*.24,0,7.2,.19,.63,.23,metal);
        }
        for(let j=0;j<4;j++)prism(-10.65,1+j*.53,-1,.38,.38,.23,j<radio?signal[3]:glass,8);
      }
      for(const side of [-1,1]){
        prism(0,.015,side*7.84,11.4,.12,.09,signal[side===1?0:2]);
        prism(side*11,.015,0,.12,7.9,.09,signal[side===1?1:3]);
      }
      for(const [i,n] of [...live.works].entries()){
        const x=(i%7-3)*3.1,z=i<7?8.45:-8.45;
        prism(x,0,z,.77,.4,.2,metal);
        for(let b=0;b<+n;b++)prism(x,.21+b*.41,z,.66,.34,.35,b%2?ivory:signal[0]);
      }
      for(const d of [-1,1]){
        prism(11,0,d*7.65,.84,.84,1.8,signal[1],10);
        prism(11,1.8,d*7.65,.9,.9,.32,metal,10,.72);
        prism(-11,0,d*7.65,.45,.45,3.3,ivory,6,.24);
        for(let i=0;i<3;i++)prism(-11,2.4+i*.45,d*7.65,.72-i*.2,.72-i*.2,.14,signal[3],8);
      }
    }
    for(const [i,[u,v]] of (centres||[]).entries()){
     const x=live?.crewLabels?u:u+(i%2?1:-1)*.88,z=live?.crewLabels?v:v+(i>1?.92:-.92);
     const colour=live?.crewLabels?['#458dff','#ffc444','#36e0a3','#ff735e'][i]:[gold,glass,ivory,metal][i];
     if(live?.crewLabels)groundStrip((x-9.3)/2,z,Math.max(0,9.3+x),.46,colour);
     shadow(x,z,.71,.36);
     for(const dir of [-1,1])for(const side of [-1,1])prism(x+dir*.42,.03,z+side*.42,.26,.24,.35,live?.crewLabels?ivory:metal,6);
     prism(x,.27,z,.93,.66,.35,colour);
     if(live?.crewLabels){
       prism(x+.37,.5,z,.52,.61,.21,glass);
       prism(x-.54,.39,z,.32,.8,.08,colour);
     }
     prism(x,.62,z,.42,.41,.22,metal,6);
     prism(x,.84,z,.06,.06,1.3,ivory);
     prism(x,2.14,z,.28,.28,.28,colour,6,.65);
    }
    // The spaceport stands beyond the seven by five work area.
    for (const [x, z] of [
      [-8, 10],
      [-4, 10],
      [7, 11],
    ]) {
      shadow(x - 0.8, z, 2.6, 0.82);
      prism(x, 0, z, 2, 2, 1.25, ivory, 10);
      prism(x, 1.25, z, 2.1, 2.1, 0.5, metal, 10);
      prism(x, 1.75, z, 2, 2, 1.2, ivory, 10, 0.55);
      prism(x, 2.95, z, 1.12, 1.12, 0.3, glass, 10);
      prism(x, 0, z - 2, 0.8, 0.65, 1.5, metal);
      prism(x, 0.22, z - 2.32, 0.5, 0.55, 1.18, glass);
    }
    shadow(0, 10, 2.5, 0.95);
    prism(1, 0, 10, 2.25, 2.25, 0.52, metal, 10);
    prism(1, 0.52, 10, 0.85, 0.85, 3.55, ivory, 8);
    prism(1, 2.9, 10, 0.86, 0.86, 0.55, '#eb6238', 8);
    prism(1, 4.07, 10, 0.85, 0.85, 1.83, '#ff8340', 8, 0.04);
    for (const d of [-1, 1]) prism(1 + d * 0.86, 0.52, 10, 0.55, 0.75, 2, '#ff8338', 6, 0.4);
    // Race on the adjacent apron. Mixing the city plots into the track hides the vehicles.
    if(live?.crewLabels)return;
    for (let i = 0; i < 35; i++) {
      const [x, z] = point(i),
        v = world[4 + i],
        n = height(v);
      const lit = i === pos;
      if (!n) {
        if (lit) prism(x, 0.01, z, 1.48, 1.48, 0.06, glass, 8);
        else {
          prism(x, 0, z, 0.18, 0.18, 0.13, '#963d3e', 5, 0.58);
          prism(x, 0.13, z, 0.12, 0.12, 0.1, gold);
        }
        continue;
      }
      shadow(x - 0.48, z, 1.56, 0.6);
      prism(x, 0, z, 1.52, 1.52, 0.25, lit ? glass : metal, 8);
      if (tile(v) === 1) {
        prism(x, 0.25, z, 0.2, 0.2, 0.7 * n, ivory, 6);
        for (let j = -1; j <= 1; j++)
          for (const d of [-1, 1]) {
            prism(x + j * 0.85, 0.25 + 0.7 * n, z + d * 0.49, 0.56, 0.65, 0.12, '#3754ac');
            prism(x + j * 0.85, 0.37 + 0.7 * n, z + d * 0.49, 0.55, 0.035, 0.01, glass);
          }
      } else if (tile(v) === 2) {
        for (let j = 0; j < n; j++) {
          prism(x, 0.25 + j * 0.85, z, 1.18, 1.18, 0.72, gold, 6, 0.78);
          prism(x, 0.97 + j * 0.85, z, 0.94, 0.94, 0.13, metal, 6);
        }
        prism(x, 0.25 + 0.85 * n, z, 0.7, 0.7, 0.64, ivory, 6, 0.1);
      } else {
        for (let j = 0; j < n; j++) {
          prism(x, 0.25 + j * 1.05, z, 1.22, 1.22, 0.79, ivory, 8);
          prism(x, 1.04 + j * 1.05, z, 1.23, 1.23, 0.26, glass, 8);
        }
        prism(x, 0.25 + n * 1.05, z, 1.2, 1.2, 0.8, ivory, 8, 0.42);
        prism(x, 1 + n * 1.05, z, 0.05, 0.05, 0.84, metal);
        prism(x, 1.8 + n * 1.05, z, 0.14, 0.14, 0.2, '#ff625e', 6);
      }
    }
  }
  function redraw() {
    const [x, z] = point(pos);
    const title = live?.crewLabels ? 'Mars · spaceport circuit' :
      'Mars · ' + describe(world[4 + pos], pos) + ' · ' + world.slice(4).filter(Boolean).length + ' buildings';
    const nearby = live?.sites
      ? ' · ' + (live.crewLabels ? 'Rover convoy' : condition(live)[0]) + ' · ' +
        live.sites.map((v, i) => (live.crewLabels ?? crews)[i] + ' (' + (v % 7) + ', ' + Math.floor(v / 7) + ')').join(' · ')
      : '';
    if(label.textContent!==title+nearby)label.textContent = title+nearby;
    canvas.setAttribute('aria-label', title+nearby);
    const view=cameraMode===3&&live?.crewLabels?([2,1,0][Math.floor((live.sector||0)/5)%3]):cameraMode;
    const leader=live?.crewLabels?centres.reduce((a,b)=>a[0]>=b[0]?a:b):null;
    const focus=leader?(view===1?leader:[0,0]):[x,z-(world[4+pos]?1.95:0)];
    draw(clock, [], [0, 1, 1, 0, 1],focus,angle+(view===1?1.13:0),null,{paint,close,camera:view,circuit:!!live?.crewLabels, wide:!!live?.works,weather:live?.weather,hideRover:!!centres });
  }
  const update = (a,next) => {
    if (a !== world&&!live) pos = a[0];
    if(next?.carry&&live){
      const from=live.transit??0,to=next.transit;
      Object.assign(live,next);clock=next.hour||0;
      cancelAnimationFrame(frame);
      if(to>from&&canvas.isConnected&&!document.hidden&&!matchMedia('(prefers-reduced-motion: reduce)').matches){
        const start=performance.now();
        live.transit=from;
        const moveTrain=now=>{
          const t=canvas.isConnected&&!document.hidden?Math.min(1,Math.max(0,(now-start)/950)):1;
          live.transit=from+(to-from)*t*t*(3-2*t);
          redraw();
          if(t<1)frame=requestAnimationFrame(moveTrain);
        };
        frame=requestAnimationFrame(moveTrain);
      }
    }
    if(next?.sites){
      const from=live?.heat===next.heat?centres:null,to=raceLanes(next);
      live=next;
      cancelAnimationFrame(frame);
      centres=to;
      if(from&&canvas.isConnected&&!document.hidden&&!matchMedia('(prefers-reduced-motion: reduce)').matches){
       const start=performance.now();
       const animate=now=>{
         if(!canvas.isConnected||document.hidden){centres=to;redraw();return}
         const f=Math.min(1,Math.max(0,(now-start)/850));
         const t=f*f*(3-2*f);
         centres=to.map((p,i)=>p.map((b,j)=>from[i][j]+(b-from[i][j])*t));
         clock=now/1000;redraw();
         if(f<1)frame=requestAnimationFrame(animate);
       };
       frame=requestAnimationFrame(animate);
      }
    }
    world = a;
    list.textContent =
      a
        .slice(4)
        .flatMap((n, i) => (n ? [describe(n, i)] : []))
        .join(' · ') || 'Empty settlement. Try the first factory program.';
    redraw();
  };
  panel.append(canvas);
  if (!compact) {
    canvas.tabIndex = 0;
    canvas.style.touchAction = 'pan-y pinch-zoom';
    const move = (dx, dy) => {
      if ((pos % 7) + dx >= 0 && (pos % 7) + dx < 7 && pos + dy * 7 >= 0 && pos + dy * 7 < 35)
        pos += dx + dy * 7;
      redraw();
    };
    const moves = [
      ['West', -1, 0, 'ArrowLeft'],
      ['North', 0, -1, 'ArrowUp'],
      ['South', 0, 1, 'ArrowDown'],
      ['East', 1, 0, 'ArrowRight'],
    ];
    canvas.onkeydown = (e) => {
      if(live?.crewLabels)return;
      const m = moves.find((a) => a[3] === e.key);
      if (m) {
        e.preventDefault();
        move(m[1], m[2]);
      }
    };
    const turn = (n) => {
      angle += n;
      redraw();
    };
    let lastX;
    canvas.onpointerdown = (e) => {
      if (!e.isPrimary) return;
      lastX = e.clientX;
      canvas.setPointerCapture(e.pointerId);
    };
    canvas.onpointermove = (e) => {
      if (canvas.hasPointerCapture(e.pointerId) && e.buttons && e.isPrimary) {
        turn((e.clientX - lastX) / 130);
        lastX = e.clientX;
      }
    };
    label.setAttribute('role', 'status');
    if(live?.crewLabels){
      ['Trackside','Chase leader','Overhead','Director cuts'].forEach((name,i)=>{
        const button=action('raceLens'+i,name,()=>{camera(i);changed?.()});
        button.setAttribute('aria-pressed',String(i===0));
        cameraButtons.push(button);
      });
      panel.append(group(...cameraButtons),note('Cyan posts mark the current four-second section. Taller posts indicate a steeper slope. Gold posts indicate dust, with a cap for extra load.'));
    }
    panel.append(
      label,
      note(
        live?.crewLabels?'Drag to orbit the circuit or use the camera buttons.':'Drag to orbit. Inspect a plot with the arrow keys or the controls. Exploring leaves your Python rover in place.',
      ),
      group(
        ...(live?.crewLabels?[]:moves).map(([name, dx, dy]) => action('', name, () => move(dx, dy))),
        action('', 'Orbit left', () => turn(-0.45)),
        action('', 'Orbit right', () => turn(0.45)),
        action('', 'Change zoom', () => {
          close = !close;
          redraw();
        }),
      ),
      ...(live?.crewLabels?[]:[disclose('Building coordinates', list)]),
    );
  }
  update(world);
  return { panel, canvas, update,camera,onCamera:fn=>{changed=fn} };
}

export function snapshotLink(atlas) {
  const url = new URL(location.pathname, location.origin);
  url.searchParams.set('today', 'snapshot');
  url.hash = 'map=' + atlas + '&taken=' + new Date().toISOString().slice(0, 10);
  const a = node('a', 'Open a shareable 3D snapshot', 'nd-btn nd-btn-secondary');
  a.target = '_blank';
  a.rel = 'noopener';
  a.href = url.href;
  return a;
}
export function snapshot(panel) {
  const p = new URLSearchParams(location.hash.slice(1)),
    atlas = p.get('map'),
    date = p.get('taken');
  if (!validAtlas(atlas) || !/^\d{4}-\d\d-\d\d$/.test(date))
    return void panel.append(note('Open a snapshot link from Shared Mars.'));
  panel.append(
    node('strong', 'Class settlement · ' + date + ' UTC', 'rover-title'),
    note('Read-only snapshot. Share this link to revisit this map. It contains buildings and terrain only.'),
    settlementView(terrain(atlas)).panel,
  );
}
