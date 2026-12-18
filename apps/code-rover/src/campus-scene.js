import { palette } from './voyage-art.js';
import { action, group, node, note, disclose,field,status } from './study-tools.js';

const tau = 2 * Math.PI;
const rooms = [
  ['Workshop', 'studio', -5.2, 1.9, 5],
  ['Arena', 'play', 0, 4.3, 4],
  ['Library', 'book', 5.2, 1.8, 2],
  ['Tutor lab', 'mentor', -3.9, -2.6, 4],
  ['Exam hall', 'papers', 3.9, -2.6, 5],
];
const mix = (a, b, t) => a + (b - a) * t;
const ease = (t) => t * t * (3 - 2 * t);

// The map, hit targets and fly-through use the same perspective projection.
// Solved missions light the gantry. Each project adds its own array of lights.
export function campusScene({ open, player, week }) {
  const canvas = node('canvas', '', 'nd-plot-canvas rover-plot');
  canvas.width = 1800;
  canvas.height = 900;
  canvas.setAttribute('role', 'img');
  canvas.setAttribute(
    'aria-label',
    'Mars campus. Select a building on the map or use the named entrances below.',
  );
  const c = canvas.getContext('2d');
  c.scale(2, 2);
  const data = player.data;
  const lit = Array.from({ length: 14 }, (_, i) => !!data['week-' + (i + 1)]?.solved);
  const cells = Array.from({ length: 7 }, (_, i) => data['studio-' + (i + 1)]?.medals || 0);
  const credits =
    lit.filter(Boolean).length +
    ' of 14 missions  ·  ' +
    cells.filter((v) => v === 15).length +
    ' of 7 projects';
  const mood = matchMedia('(prefers-reduced-motion: reduce)');
  let xPos=0,zPos=-2,walking=false,riding=false,facing=0;
  let yaw = 0,
    raf,
    hits = [],
    reel = false;
  function paint(angle, t = null) {
    const final = t !== null;
    const lift = final ? 28 * Math.max(0, t - 0.44) ** 2 : 0;
    const zoom = final ? Math.sin(t * Math.PI) : 0;
    const close=walking&&!final;
    const pitch = close?.72:0.55 - 0.29 * zoom;
    const dist = close?12:22 - 4 * zoom;
    const focal = 1110;
    const view = ([x, h, z]) => {
      if(close){x-=xPos;z-=zPos}
      const across = x * Math.cos(angle) - z * Math.sin(angle);
      const d = x * Math.sin(angle) + z * Math.cos(angle);
      const y = h - 1 - lift * 0.67;
      const f = focal / (dist + d * Math.cos(pitch) - y * Math.sin(pitch));
      return [450 + across * f, 265 - (y * Math.cos(pitch) + d * Math.sin(pitch)) * f, 1 / f];
    };
    function polygon(points, fill) {
      c.beginPath();
      points.forEach(([x, y]) => c.lineTo(x, y));
      c.closePath();
      c.fillStyle = fill;
      c.fill();
    }
    const gradient = c.createLinearGradient(0, 0, 0, 365);
    [0, 1, 7, 6, 4].forEach((k, i) => gradient.addColorStop([0, 0.13, 0.25, 0.4, 1][i], palette[k]));
    c.fillStyle = gradient;
    c.fillRect(0, 0, 900, 450);
    c.fillStyle = palette[3];
    for (let i = 1; i < 132; i++) c.fillRect((i * 317) % 900, (i * i * 13) % 114, i % 3 ? 1 : 2, 1.4);
    const sun = 733 + 42 * Math.sin(angle);
    c.beginPath();
    c.arc(sun, 91, 43, 0, tau);
    c.fill();
    for (let j = 0; j < 3; j++) {
      const hills = Array.from({ length: 95 }, (_, i) => [
        i * 10,
        119 +
          23 * j +
          15 * Math.sin(i * 0.25 + angle + j * 3) +
          11 * Math.sin(i * 0.63 + j) +
          6 * Math.cos(i * 1.42),
      ]);
      polygon([[0, 450], ...hills, [900, 450]], palette[[7, 1, 6][j]]);
    }
    c.globalAlpha = 0.38;
    for (let i = 1; i < 142; i++) {
      c.fillStyle = palette[i % 5 === 0 ? 0 : 4];
      c.beginPath();
      c.ellipse((i * 89 + 900) % 900, 173 + ((i * i * 37) % 277), 3 + (i % 15), 1 + (i % 3), 0, 0, tau);
      c.fill();
    }
    c.globalAlpha = 1;
    const faces = [];
    const face = (vertices, k, shade = 0) => {
      const points = vertices.map(view);
      faces.push({ points, k, shade, depth: points.reduce((s, p) => s + p[2], 0) / points.length });
    };
    function tower(x, z, h, r, height, k, sides = 12, ratio = 1, rot = 0) {
      const ring = (d, y) =>
        Array.from({ length: sides }, (_, i) => [
          x + d * Math.cos(rot + (i * tau) / sides),
          y,
          z + d * Math.sin(rot + (i * tau) / sides),
        ]);
      const low = ring(r, h),
        high = ring(r * ratio, h + height);
      low.forEach((v, i) => {
        const j = (i + 1) % sides;
        face([v, low[j], high[j], high[i]], k, 0.26 + 0.21 * Math.sin(rot + angle + ((i + 0.5) * tau) / sides));
      });
      face(high, k, 0.02);
    }
    const sites = [...rooms, [null, null, 0, 0, 5]];
    // Ground conduits run to the individual airlocks.
    for (const [, , x, z] of rooms) {
      for (const [k, width] of [
        [0, 21],
        [2, 11],
        [3, 3],
      ]) {
        c.lineWidth = width;
        c.strokeStyle = palette[k];
        c.beginPath();
        c.moveTo(...view([0, 0, 0]).slice(0, 2));
        c.lineTo(...view([x, 0, z]).slice(0, 2));
        c.stroke();
      }
    }
    sites.forEach(([, , x, z, k], i) => {
      tower(x, z, 0, 1.85, 0.17, 0, 8);
      tower(x, z, 0.17, 1.75, 0.11, 2, 8);
      tower(x, z, 0.28, 1.52, 0.14, 1, 8);
      if (i === 5) return;
      tower(x, z, 0.42, 1.3, 0.56, 3, 10, 0.9);
      tower(x, z, 0.98, 1.18, 0.19, k, 10);
      if (i === 1) {
        for (let j = 0; j < 3; j++)
          tower(x, z, 1.17 + j * 0.18, 1.18 + j * 0.1, 0.18, j === 2 ? 3 : 7, 12, 1.08);
        tower(x, z, 1.71, 1.12, 0.025, 0);
        tower(x, z, 1.74, 0.73, 0.02, 5);
      } else if (i === 0 || i === 4) {
        for (let j = 0; j < 4; j++)
          tower(
            x,
            z,
            1.17 + j * 0.22,
            1.16 * Math.sqrt(1 - (j / 4) ** 2),
            0.22,
            j === 3 ? k : 2,
            12,
            Math.sqrt((16 - (j + 1) ** 2) / (16 - j * j)),
          );
      } else {
        const levels = i === 2 ? 3 : 2;
        for (let j = 0; j < levels; j++) {
          tower(x, z, 1.17 + j * 0.43, 1.12, 0.24, 1, 6);
          tower(x, z, 1.41 + j * 0.43, 1.2, 0.19, 3, 6, 0.95);
        }
        tower(x, z, 1.17 + levels * 0.43, 0.68, 0.26, k, 6, 0.8);
      }
      for (const d of [-1, 1]) {
        tower(x + d * 1.18, z - 0.63, 0.35, 0.16, 0.8, 0, 8);
        tower(x + d * 1.18, z - 0.63, 1.15, 0.17, 0.09, k, 8);
      }
    });
    // Solar wings and project lamps.
    for (let i = 0; i < 7; i++) {
      const x = i % 2 ? -7.5 : 7.5,
        z = 3 - (i >> 1) * 1.58;
      tower(x, z, 0, 0.11, 0.57, 0, 6);
      for (let j = 0; j < 4; j++) {
        const xx = x - 0.88 + j * 0.46;
        face(
          [
            [xx, 0.38, z - 0.55],
            [xx + 0.43, 0.38, z - 0.55],
            [xx + 0.43, 0.92, z + 0.55],
            [xx, 0.92, z + 0.55],
          ],
          cells[i] & (1 << j) ? 5 : 7,
        );
      }
    }
    if(!final){
      const look=data.avatar||0;
      const suit=[3,4,5,6][look%4],helmet=[2,5,4,7][(look>>2)%4],paint=[6,2,4,5][look>>4];
      const size=riding?1.1:.84;
      const part=(u,v,h,r,height,k,sides=10,ratio=1)=>{
        const x=xPos+size*(u*Math.cos(facing)+v*Math.sin(facing));
        const z=zPos+size*(v*Math.cos(facing)-u*Math.sin(facing));
        tower(x,z,h*size,r*size,height*size,k,sides,ratio,-facing);
      };
      if(riding){
        part(0,0,.24,.53,.34,paint,6,1.1);
        for(const dx of [-.49,.49])for(const dz of [-.32,.32]){
          part(dx,dz,.07,.19,.24,0,8);
          part(dx,dz,.31,.14,.05,helmet,8);
        }
        part(0,-.48,.42,.11,.1,3);
        part(0,0,.58,.35,.22,1,8,.68);
      }else{
        for(const side of [-1,1]){
          part(.135*side,0,.02,.13,.4,1);
          part(.135*side,-.06,.01,.16,.13,0);
          part(.31*side,0,.5,.105,.38,suit);
          part(.31*side,0,.42,.09,.1,0);
        }
        part(0,0,.36,.23,.57,suit,8,1.18);
        part(0,.23,.48,.17,.4,7,6);
        part(0,0,.72,.26,.057,helmet);
      }
      const y=riding?.73:.92;
      part(0,0,y,.24,.16,suit,12,1.32);
      part(0,0,y+.155,.32,.22,0,12);
      part(0,-.13,y+.2,.22,.115,helmet);
      part(0,0,y+.37,.32,.125,suit,12,.5);
    }
    const skin = [5, 4, 7, 6][data['orbit-1']?.suit?.[0] || 0];
    tower(0, 0, 0.4, 1.08, 0.18, skin, 12);
    for (let i = 0; i < 14; i++) {
      const a = (i * tau) / 14;
      tower(1.26 * Math.cos(a), 1.26 * Math.sin(a), 0.43, 0.098, 0.14, lit[i] ? 5 : 1, 6);
    }
    const h = 0.68 + lift;
    tower(0, 0, h, 0.62, 0.56, 1, 10, 0.74);
    tower(0, 0, h + 0.53, 0.49, 1.84, 3, 10);
    tower(0, 0, h + 1.55, 0.5, 0.49, 0, 10);
    tower(0, 0, h + 2.37, 0.49, 0.95, skin, 10, 0);
    for (let j = 0; j < 3; j++) {
      const a = (tau * j) / 3;
      tower(0.56 * Math.cos(a), 0.56 * Math.sin(a), h, 0.23, 1.21, skin, 8, 0.2);
    }
    if (lift > 0) tower(0, 0, h - 1.3, 0.07, 1.38, 4, 10, 5);
    for (const { points, k, shade } of faces.sort((a, b) => b.depth - a.depth)) {
      polygon(points, palette[k]);
      if (shade) {
        c.globalAlpha = shade;
        polygon(points, palette[0]);
        c.globalAlpha = 1;
      }
    }
    function badge(text, x, y, k = 3, size = 20) {
      c.font = 'bold ' + size + 'px system-ui';
      c.textAlign = 'center';
      const width = c.measureText(text).width + 28;
      x = Math.max(width / 2 + 4, Math.min(896 - width / 2, x));
      y = Math.min(425, Math.max(23, y));
      c.fillStyle = palette[0];
      c.beginPath();
      c.roundRect(x - width / 2, y - 18, width, 36, 12);
      c.fill();
      c.fillStyle = palette[k];
      c.fillText(text, x, y + 7);
      return [x, y, width];
    }
    hits = [];
    if (final) {
      badge(
        t < 0.3 ? '01    /    ASSEMBLY' : t < 0.66 ? '02    /    LAUNCH' : '03    /    HOMEWARD',
        450,
        44,
        5,
        23,
      );
      badge(credits, 450, 410, 3, 24);
    } else {
      const labels = rooms.map(([label, id, x, z, k], i) => {
        const [u, v] = view([x, 1, z]);
        return { label, id, x: u, y: v + (i === 1 ? -73 : 25), k, i };
      });
      for (const b of labels.sort((a, b) => a.y - b.y)) {
        if(close&&(b.x<0||b.x>900||b.y<0||b.y>445))continue;
        for (const [x, y] of hits) if (Math.abs(x - b.x) < 149 && Math.abs(y - b.y) < 41) b.y = y + 42;
        hits.push([...badge(b.label, b.x, b.y, b.k, 22), b.id]);
      }
      badge('SOL  ' + String(week).padStart(2, '0') + '    /    ASTER', 135, 41, 3);
    }
  }
  function stop() {
    cancelAnimationFrame(raf);
    reel = false;
  }
  function orbit(turn, final = false) {
    stop();
    reel = final;
    const begin = performance.now();
    const from = yaw;
    const duration = mood.matches ? 0 : final ? 8600 : 590;
    const draw = (now) => {
      const t = duration ? Math.min(1, Math.max(0, (now - begin) / duration)) : 1;
      const a = mix(from, from + turn, ease(t));
      paint(a, final ? t : null);
      if (t < 1 && canvas.isConnected && !document.hidden) raf = requestAnimationFrame(draw);
    };
    yaw += turn;
    draw(begin);
  }
  canvas.onclick = (event) => {
    if (reel) {
      orbit(0);
      return;
    }
    const r = canvas.getBoundingClientRect();
    const x = ((event.clientX - r.left) * 900) / r.width,
      y = ((event.clientY - r.top) * 450) / r.height;
    const hit = hits.find(([a, b, w]) => Math.abs(x - a) < Math.max(w / 2, 60) && Math.abs(y - b) < 49);
    if (hit) open(hit[3], week);
  };
  paint(yaw);
  const stage = note(credits);
  const controls = group(
    ...rooms.map(([title, mode]) => action('enter-' + mode, title, () => open(mode, week))),
  );
  const location=status('campusLocation');
  const enter=action('nearestDoor','Enter nearest building',()=>{
    const target=nearest();
    if(target.distance<=2.5)open(target.mode,week);
  });
  function nearest(){
    return rooms.map(([title,mode,x,z])=>({title,mode,distance:Math.hypot(x-xPos,z-zPos)})).sort((a,b)=>a.distance-b.distance)[0];
  }
  function locate(){
    const target=nearest();
    location.textContent=(riding?'Driving':'Walking')+' · x '+xPos.toFixed(1)+' / z '+zPos.toFixed(1)+' · '+target.title+' at '+target.distance.toFixed(1)+' m.';
    enter.disabled=target.distance>2.5;
    enter.textContent='Enter '+target.title;
    paint(yaw);
  }
  function move(dx,dz){
    stop();walking=true;
    const length=riding?.86:.48;
    const vx=length*(dx*Math.cos(yaw)+dz*Math.sin(yaw)),vz=length*(dz*Math.cos(yaw)-dx*Math.sin(yaw));
    const x=Math.min(6.7,Math.max(-6.7,xPos+vx)),z=Math.min(6,Math.max(-4.7,zPos+vz));
    facing=Math.atan2(-vx,-vz);
    if(Math.hypot(x,z)>1.42&&!rooms.some(([,,u,v])=>Math.hypot(x-u,z-v)<1.56)){xPos=x;zPos=z}
    locate();
  }
  const directions=[['Left',-1,0],['Up',0,1],['Down',0,-1],['Right',1,0]];
  const pad=group(...directions.map(([name,x,z])=>action('walk'+name,name,()=>move(x,z))));
  pad.onkeydown=event=>{
    const axis=directions.find(([name])=>event.key==='Arrow'+name);
    if(axis){event.preventDefault();move(axis[1],axis[2])}
  };
  const options=(id,label,colours,shift)=>field(id,label,colours.map((v,i)=>[i,v]),((data.avatar||0)>>shift)&3,v=>{
    data.avatar=((data.avatar||0)&~(3<<shift))|(+v<<shift);
    player.save();stop();locate();
  });
  const explorer=disclose('Explore on foot or drive a rover',note('Use the direction buttons or press arrow keys while a direction is focused. Approach an airlock to enter. The same buildings are available above.'),
    location,pad,group(enter,action('rideRover','Drive rover',()=>{
      riding=!riding;walking=true;stop();locate();
      document.getElementById('rideRover').textContent=riding?'Walk on foot':'Drive rover';
    }),action('campusWide','Map view',()=>{walking=false;orbit(0)})),
    options('campusSuit','Suit',['Pearl','Solar','Mint','Red'],0),
    options('campusHelmet','Visor',['Ice','Mint','Solar','Violet'],2),
    options('campusPaint','Rover body',['Red','Ice','Solar','Mint'],4),note('Cosmetic only. Your choices do not affect class scoring.'));
  explorer.id='campusExplore';
  explorer.ontoggle=()=>{
    walking=explorer.open;
    stop();
    locate();
    if(!canvas.isConnected)return;
    if(explorer.open){
      // In the phone layout the normal canvas lives above the main tabs.
      // Keep the map and the direction pad together during exploration.
      explorer.firstElementChild.after(canvas);
      explorer.scrollIntoView({block:'nearest'});
    }else if(matchMedia('(max-width: 780px)').matches)document.getElementById('dayChoices')?.prepend(canvas);
    else document.getElementById('asterTitle')?.after(canvas);
  };
  locate();
  const pod = disclose(
    'Semester finale · flight log',
    note('Each lit pad is a mission. Solar panels show completed notebook cells.'),
    ...cells.map((value, i) =>
      note('Project ' + (i + 1) + ' · ' + (value.toString(2).split('1').length - 1) + ' of 4 cells'),
    ),
    group(
      action('liftOff', 'Play my flight', () => orbit(tau, true)),
      action('stopFilm', 'Return to campus', () => orbit(0)),
    ),
  );
  return {
    canvas,
    stop,
    stage,
    controls,
    pod,explorer,
    turn: group(
      action('turnLeft', 'Orbit left', () => orbit(-tau / 8)),
      action('turnRight', 'Orbit right', () => orbit(tau / 8)),
    ),
  };
}
