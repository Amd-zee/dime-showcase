import pg from 'pg';
import {seedSample} from '../src/sample.js';
import {localConfig} from './local-config.js';
const pool=new pg.Pool({connectionString:localConfig.DATABASE_URL});
try{await seedSample(pool);console.log('Fictional demo seeded; existing entries and revision history preserved.');}finally{await pool.end();}
