import '@neurodesk/webapp-components/styles/imaging-workspace.css';
import './notebook.css';
import { projectorPage } from './seminar.js';

// Projectors never start the notebook, read solo work or join a room.
if(new URL(location.href).searchParams.get('remote')==='1'){
  Promise.resolve(window.coiWillReload).then(async reloading=>{
    if(!reloading)(await import('./remote.js')).remotePage();
  });
} else if(new URL(location.href).searchParams.get('assist')==='1'){
  Promise.resolve(window.coiWillReload).then(async reloading=>{
    if(!reloading)(await import('./tutors.js')).tutorPage();
  });
} else if (new URL(location.href).searchParams.get('display') === '1') {
  Promise.resolve(window.coiWillReload).then(reloading => {
    if (!reloading) projectorPage(location.hash.slice(1));
  });
} else {
  import('./main.js');
}
