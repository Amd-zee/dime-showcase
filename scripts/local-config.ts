import {readFileSync} from 'node:fs';
import {parseEnv} from 'node:util';
export const localConfig=parseEnv(readFileSync('.env.local','utf8'));
for(const name of ['DATABASE_URL','APP_DATABASE_URL','TEST_DATABASE_URL','API_TEST_DATABASE_URL','SUPABASE_AUTH_URL']){
 const url=new URL(localConfig[name]??'');
 if(url.hostname!=='127.0.0.1'||!['57732','57733'].includes(url.port))throw new Error('Public-edition fixtures require the isolated local stack');
}
for(const name of ['LOCAL_AUTH_JWT_SECRET','SESSION_HMAC_SECRET','DEMO_MEMBER_ONE_PASSWORD','DEMO_MEMBER_TWO_PASSWORD']){
 if(!localConfig[name]||localConfig[name]!.length<32)throw new Error('Run npm run dev:init first');
}
