import fs from 'node:fs/promises';
import {randomBytes} from 'node:crypto';
import {parseEnv} from 'node:util';
const random=()=>randomBytes(32).toString('hex');
let settings;
try{settings=parseEnv(await fs.readFile('.env.local','utf8'));}
catch(e){if(e.code!=='ENOENT')throw e;
 const owner=random(),app=random(),auth=random();
 settings={LOCAL_POSTGRES_PASSWORD:owner,LOCAL_APP_PASSWORD:app,LOCAL_AUTH_PASSWORD:auth,
 LOCAL_AUTH_DATABASE_URL:'postgres://dime_local_auth:'+auth+'@postgres:5432/dime?search_path=auth',
 LOCAL_AUTH_JWT_SECRET:random(),SESSION_HMAC_SECRET:random(),
 DATABASE_URL:'postgres://dime_migrator:'+owner+'@127.0.0.1:57732/dime',
 APP_DATABASE_URL:'postgres://dime_app:'+app+'@127.0.0.1:57732/dime',
 TEST_DATABASE_URL:'postgres://dime_migrator:'+owner+'@127.0.0.1:57732/dime_test',
 API_TEST_DATABASE_URL:'postgres://dime_migrator:'+owner+'@127.0.0.1:57732/dime_api_test',
 APP_ORIGIN:'http://127.0.0.1:3400',PORT:'3400',ALLOW_LOCAL_HTTP:'true',
 SUPABASE_AUTH_URL:'http://127.0.0.1:57733',SUPABASE_ANON_KEY:'local-direct-auth-no-gateway',
 MEMBER_ONE_EMAIL:'member-one@dime.example',MEMBER_TWO_EMAIL:'member-two@dime.example',
 DEMO_MEMBER_ONE_PASSWORD:random(),DEMO_MEMBER_TWO_PASSWORD:random(),DIME_REVIEW_FIXTURES:'1'};
 await fs.writeFile('.env.local',Object.entries(settings).map(([k,v])=>k+'='+v).join('\n')+'\n',{mode:0o600,flag:'wx'});
}
if(!/^[a-f0-9]{64}$/.test(settings.LOCAL_AUTH_PASSWORD??''))throw Error('Unexpected local Auth secret; do not use a hosted configuration here');
await fs.mkdir('.local',{recursive:true});
const template=await fs.readFile('db/local-auth-init.sql','utf8');
await fs.writeFile('.local/auth-bootstrap.sql',template.replace('__GENERATED_AUTH_PASSWORD__',settings.LOCAL_AUTH_PASSWORD),{mode:0o600});
console.log('Local configuration ready. Keep .env.local private; demo passwords are DEMO_MEMBER_ONE_PASSWORD and DEMO_MEMBER_TWO_PASSWORD.');
