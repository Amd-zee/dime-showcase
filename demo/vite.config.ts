import {defineConfig} from 'vite';
import react from '@vitejs/plugin-react';
import {resolve} from 'node:path';
const shared=resolve('web/src').replaceAll('\\','/');
export default defineConfig({
  root:resolve('demo'),base:'./',publicDir:resolve('web/public'),plugins:[{
    name:'browser-demo-only',enforce:'pre',
    resolveId(source,importer){
      if(importer?.replaceAll('\\','/').startsWith(shared+'/')){
        if(source==='./api')return resolve('demo/src/api.ts');
        if(source==='./native')return resolve('demo/src/native.ts');
        if(source==='./identity')return resolve('demo/src/identity.ts');
      }
    },
    generateBundle(){for(const id of this.getModuleIds())if(/node_modules\/(?:@capacitor|pg|@supabase)\//.test(id.replaceAll('\\','/')))throw new Error('Server/native SDK entered demo bundle');}
  },react()],
  build:{outDir:resolve('demo/dist'),emptyOutDir:true,rollupOptions:{input:{project:resolve('demo/index.html'),demo:resolve('demo/demo.html')}}},
});
