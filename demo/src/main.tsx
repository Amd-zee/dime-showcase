import React,{useState} from 'react';
import {createRoot} from 'react-dom/client';
import '@fontsource/instrument-serif/latin-400.css';
import '@fontsource/instrument-serif/latin-400-italic.css';
import '@fontsource/dm-sans/latin-400.css';
import '@fontsource/dm-sans/latin-500.css';
import '@fontsource/dm-sans/latin-600.css';
import '@fontsource/dm-sans/latin-700.css';
import App from '../../web/src/App';
import '../../web/src/styles.css';
import './demo.css';
import {demo} from './state';
const keepDemoRoute=()=>{if(location.hash==='#account')history.replaceState(null,'',location.pathname+location.search);};
keepDemoRoute();window.addEventListener('hashchange',keepDemoRoute);
function Demo(){const[version,refresh]=useState(0);const[notice,setNotice]=useState('');return <>
 <header className="demo-toolbar"><span className="demo-label">Demo · fictional data</span><div className="demo-identity"><label htmlFor="demo-actor">Viewing as</label><select id="demo-actor" value={demo.actor.handle} onChange={e=>{demo.switchActor(e.target.value);setNotice('');refresh(version+1);}}><option value="MemberOne">Alex</option><option value="MemberTwo">Sam</option></select></div><button className="demo-reset" onClick={()=>{demo.reset();history.replaceState(null,'',location.pathname+location.search);setNotice('Starting ledger restored.');refresh(version+1);}}>Reset demo</button><p>Changes stay in this page. Reset or refresh starts over.</p><span className="demo-status" role="status">{notice}</span></header>
 <App key={version}/>
 </>;}
createRoot(document.getElementById('root')!).render(<React.StrictMode><Demo/></React.StrictMode>);
