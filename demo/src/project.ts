import '@fontsource/instrument-serif/latin-400.css';
import '@fontsource/dm-sans/latin-400.css';
import '@fontsource/dm-sans/latin-500.css';
import '@fontsource/dm-sans/latin-600.css';
import './project.css';
import overview from '../../screenshots/overview.png';
import statement from '../../screenshots/monthly-statement.png';
import history from '../../screenshots/edit-history.png';
for(const[id,src]of [['overview-image',overview],['statement-image',statement],['history-image',history]])(document.getElementById(id!) as HTMLImageElement).src=src!;
