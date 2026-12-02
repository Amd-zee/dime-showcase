import fs from 'node:fs/promises';
import path from 'node:path';
// Only built public assets and this fixed Function enter the upload directory.
// No repository root, private configuration, APK or server bundle is uploaded.
const output=path.resolve('pages-dist');
if(path.dirname(output)!==process.cwd()||path.basename(output)!=='pages-dist')throw new Error('Unexpected Pages output path');
await fs.rm(output,{recursive:true,force:true});
await fs.mkdir(output,{recursive:true});
await fs.cp('web-dist','pages-dist',{recursive:true});
for(const name of ['_headers','_routes.json'])await fs.copyFile('pages/'+name,'pages-dist/'+name);
await fs.copyFile('pages/worker.mjs','pages-dist/_worker.js');
console.log('Prepared Pages static assets and API-only Function');
