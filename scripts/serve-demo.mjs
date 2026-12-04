import express from 'express';import {resolve} from 'node:path';
const app=express();app.disable('x-powered-by');app.get('/',(_req,res)=>res.redirect('/projects/dime/'));
app.use('/projects/dime',express.static(resolve('demo/dist'),{dotfiles:'deny',setHeaders(res){res.setHeader('X-Content-Type-Options','nosniff');}}));
app.use((_req,res)=>res.status(404).send('Not found'));
app.listen(3440,'127.0.0.1',()=>console.log('Dime project page: http://127.0.0.1:3440/projects/dime/'));
