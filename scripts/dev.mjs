import http from 'node:http';
import {readFile,mkdir} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {resolve,extname} from 'node:path';
import {createApp} from '../server/core.mjs';
import {createPushService} from '../server/push.mjs';
import {createLocalDatabase,seedDemo,demoGateway} from './dev-support.mjs';
const root=fileURLToPath(new URL('../',import.meta.url));
const {db,rpc,guestRpc,pushRpc,ownerRpc,ownerDashboard,kpiRpc,financeRpc,paymentReminderRpc,wallRpc}=await createLocalDatabase(process.env.CHAKORAM_PREVIEW_DB||resolve(root,'.local-db'));
await seedDemo(db);
const app=createApp({}, {demo:true,rpc,guestRpc,ownerRpc,ownerDashboard,kpiRpc,financeRpc,wallRpc,gateway:demoGateway(db),push:createPushService({},pushRpc,{demo:true,paymentRpc:paymentReminderRpc,wallRpc})});
const mime={'.html':'text/html','.css':'text/css','.js':'text/javascript','.svg':'image/svg+xml','.webp':'image/webp','.png':'image/png','.webmanifest':'application/manifest+json'};
const portIndex=process.argv.indexOf('--port');
const port=Number(portIndex>=0?process.argv[portIndex+1]:process.env.PORT||8787);
http.createServer(async(req,res)=>{try{
 // The sample desk can be served through a local preview proxy with a different public port.
 const url=new URL(req.url,process.env.CHAKORAM_PREVIEW_ORIGIN||`http://127.0.0.1:${port}`);
 if(url.pathname.startsWith('/api/')){
  const chunks=[];for await(const c of req)chunks.push(c);
  const request=new Request(url,{method:req.method,headers:req.headers,...(['GET','HEAD'].includes(req.method)?{}:{body:Buffer.concat(chunks)})});
  const result=await app(request,{ip:'127.0.0.1'});res.statusCode=result.status;
  for(const [k,v]of result.headers)if(k.toLowerCase()!=='set-cookie')res.setHeader(k,v);
  const cookies=result.headers.getSetCookie();if(cookies.length)res.setHeader('Set-Cookie',cookies);
  res.end(await result.text());return;
 }
 const name=url.pathname==='/'?'/index.html':url.pathname==='/admin'?'/admin.html':url.pathname==='/guest'?'/guest.html':decodeURIComponent(url.pathname);
 const file=resolve(root,'public',`.${name}`);
 if(!file.startsWith(resolve(root,'public')+'/')){res.writeHead(403).end();return;}
 const bytes=await readFile(file);res.setHeader('Content-Type',mime[extname(file)]||'application/octet-stream');res.end(bytes);
 }catch(e){res.writeHead(404,{'Content-Type':'text/plain'}).end('Not found');}
}).listen(port,'127.0.0.1',()=>console.log(`Chakoram preview: http://127.0.0.1:${port}\nSample owner desk: http://127.0.0.1:${port}/admin\nLocal sample data only. No real charges.`));
