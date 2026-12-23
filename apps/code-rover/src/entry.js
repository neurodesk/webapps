import '@neurodesk/webapp-components/styles/imaging-workspace.css';
import './notebook.css';
import { parseRoute } from './route.js';

const route = parseRoute(location.search, import.meta.env.BASE_URL === '/');

// Lecture pages load none of the practice app.
if (route.view !== 'legacy') {
  Promise.resolve(window.coiWillReload).then(async reloading => {
    if (!reloading) (await import('./player/app.js')).start(route);
  });
// Projectors never start the notebook, read solo work or join a room.
} else if(new URL(location.href).searchParams.get('remote')==='1'){
  Promise.resolve(window.coiWillReload).then(async reloading=>{
    if(!reloading)(await import('./remote.js')).remotePage();
  });
} else if(new URL(location.href).searchParams.get('assist')==='1'){
  Promise.resolve(window.coiWillReload).then(async reloading=>{
    if(!reloading)(await import('./tutors.js')).tutorPage();
  });
} else if (new URL(location.href).searchParams.get('display') === '1') {
  Promise.resolve(window.coiWillReload).then(async reloading => {
    if (!reloading) (await import('./seminar.js')).projectorPage(location.hash.slice(1));
  });
} else {
  import('./main.js');
}
