'use strict';
const fs=require('node:fs'),path=require('node:path'),net=require('node:net'),http=require('node:http'),{spawn}=require('node:child_process');
const delay=ms=>new Promise(r=>setTimeout(r,ms));
const failure=(status,type,message)=>Object.assign(new Error(message),{status,type});
function atomic(file,value){fs.mkdirSync(path.dirname(file),{recursive:true});const tmp=file+'.'+process.pid+'.tmp';fs.writeFileSync(tmp,JSON.stringify(value),{mode:0o600});fs.renameSync(tmp,file)}
function parseTemplate(text){const a=/^\s*Address\s*=\s*([^\r\n]+)/im.exec(text);if(!a||!/^\s*[0-9a-f:]+\/56\s*$/i.test(a[1]))throw Error('Route64 template must contain one IPv6 /56 address');const parts=a[1].trim().split('/')[0].split(':');if(parts.length<4||!parts.slice(0,4).every(p=>/^[a-f0-9]{1,4}$/i.test(p)))throw Error('Unsupported Route64 IPv6 address format');if(!/^\s*PrivateKey\s*=\s*\S+/im.test(text)||!/^\s*PublicKey\s*=\s*\S+/im.test(text)||!/^\s*BindAddress\s*=\s*127\.0\.0\.1:\d+/im.test(text))throw Error('Route64 template is incomplete or not bound to loopback');return {parts,base:parseInt(parts[3],16)&0xff00};}
function makeConfig(template,index,port){if(!Number.isInteger(index)||index<0||index>255)throw Error('Invalid channel');const p=parseTemplate(template);p.parts[3]=(p.base+index).toString(16);const address=p.parts.join(':')+'/56';return template.replace(/^(\s*Address\s*=\s*)[^\r\n]+/im,(_,a)=>a+address).replace(/^(\s*BindAddress\s*=\s*)[^\r\n]+/im,(_,a)=>a+'127.0.0.1:'+port);}
async function allocatePort(){const s=net.createServer();await new Promise((r,j)=>{s.once('error',j);s.listen(0,'127.0.0.1',r)});const p=s.address().port;await new Promise(r=>s.close(r));return p}
function connect(port){return new Promise(resolve=>{const c=net.connect(port,'127.0.0.1');c.setTimeout(500);c.once('connect',()=>{c.destroy();resolve(true)});c.once('timeout',()=>{c.destroy();resolve(false)});c.once('error',()=>resolve(false))})}
function makeBridge(upPort){const sockets=new Set();const srv=http.createServer();srv.on('connect',async(req,client,head)=>{sockets.add(client);client.once('close',()=>sockets.delete(client));client.on('error',()=>{});const m=/^\[([^\]]+)\]:(\d+)$|^([^:]+):(\d+)$/.exec(req.url||'');if(!m)return client.destroy();let host=m[1]||m[3],port=m[2]||m[4];if(Number(port)!==443)return client.destroy();try{if(!net.isIP(host)){const url='https://1.1.1.1/dns-query?name='+encodeURIComponent(host)+'&type=AAAA';let r=await fetch(url,{headers:{accept:'application/dns-json'},signal:AbortSignal.timeout(5000)});let j=await r.json();host=j.Answer?.find(x=>x.type===28)?.data;if(!host)throw Error('no IPv6 address');}if(net.isIP(host)!==6)throw Error('IPv6 required');const upstream=net.connect(upPort,'127.0.0.1');sockets.add(upstream);upstream.once('close',()=>sockets.delete(upstream));let buf=Buffer.alloc(0),timer=setTimeout(()=>{upstream.destroy();client.destroy()},15000);upstream.once('connect',()=>upstream.write(`CONNECT [${host}]:${port} HTTP/1.1\r\nHost: [${host}]:${port}\r\n\r\n`));const onData=chunk=>{buf=Buffer.concat([buf,chunk]);if(buf.length>16384){upstream.destroy();client.destroy();return}const pos=buf.indexOf('\r\n\r\n');if(pos<0)return;clearTimeout(timer);upstream.off('data',onData);if(!/^HTTP\/1\.[01] 200\b/.test(buf.subarray(0,pos).toString())){upstream.destroy();client.destroy();return}client.write('HTTP/1.1 200 Connection Established\r\n\r\n');if(buf.length>pos+4)client.write(buf.subarray(pos+4));if(head?.length)upstream.write(head);client.pipe(upstream);upstream.pipe(client)};upstream.on('data',onData);upstream.on('error',()=>{clearTimeout(timer);client.destroy()});client.on('error',()=>upstream.destroy());}catch{client.destroy()}});return {server:srv,close(){for(const x of sockets)x.destroy();srv.close()}}}
/*
 * A stable loopback proxy for the CLI children. The child keeps one proxy
 * address for the whole conversation; the router forwards each new CONNECT to
 * whichever tunnel bridge is current. Rotating a lane therefore closes the old
 * connections and starts fresh ones on the new /64 without respawning the
 * child or replaying its turn.
 */
function makeRouter(upstreamPort){
 const sockets=new Set();const srv=http.createServer();
 srv.on('connect',(req,client,head)=>{
  sockets.add(client);client.once('close',()=>sockets.delete(client));client.on('error',()=>{});
  const m=/^\[([^\]]+)\]:(\d+)$|^([^:]+):(\d+)$/.exec(req.url||'');
  if(!m){client.destroy();return}
  const host=m[1]||m[3],port=m[2]||m[4],target=upstreamPort();
  if(!target){client.destroy();return}
  const upstream=net.connect(target,'127.0.0.1');sockets.add(upstream);upstream.once('close',()=>sockets.delete(upstream));
  let buf=Buffer.alloc(0),timer=setTimeout(()=>{upstream.destroy();client.destroy()},15000);
  upstream.once('connect',()=>upstream.write(`CONNECT ${host}:${port} HTTP/1.1\r\nHost: ${host}:${port}\r\n\r\n`));
  const onData=chunk=>{
   buf=Buffer.concat([buf,chunk]);
   if(buf.length>16384){upstream.destroy();client.destroy();return}
   const pos=buf.indexOf('\r\n\r\n');if(pos<0)return;
   clearTimeout(timer);upstream.off('data',onData);
   if(!/^HTTP\/1\.[01] 200\b/.test(buf.subarray(0,pos).toString())){upstream.destroy();client.destroy();return}
   client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
   if(buf.length>pos+4)client.write(buf.subarray(pos+4));
   if(head?.length)upstream.write(head);
   client.pipe(upstream);upstream.pipe(client);
  };
  upstream.on('data',onData);
  upstream.on('error',()=>{clearTimeout(timer);client.destroy()});
  client.on('error',()=>upstream.destroy());
 });
 return {server:srv,close(){for(const x of sockets)x.destroy();srv.close()},destroy(){for(const x of sockets)x.destroy()}};
}
class ChannelManager{
 constructor({dir,total=256,baseIndex=1,spawnImpl=spawn,log=()=>{}}){this.dir=dir;this.total=total;this.baseIndex=baseIndex;if(!Number.isInteger(total)||total<1||total>256||!Number.isInteger(baseIndex)||baseIndex<0||baseIndex>=total)throw Error('Invalid channel count or starting index');this.spawnImpl=spawnImpl;this.log=log;this.template=fs.readFileSync(path.join(dir,'template.conf'),'utf8');this.prefix=parseTemplate(this.template);this.bin=path.join(dir,process.platform==='win32'?'wireproxy.exe':'wireproxy');if(!fs.existsSync(this.bin))throw Error('Wireproxy executable missing');this.file=path.join(dir,'channels.json');this.current=null;this.starting=null;this.closed=false;this.issue=null;this.states={};this.router=null;this.routerPort=null;this.routerStarting=null;this.waitForQuiet=null;this.dailyMetrics={day:null,rows:{}};try{const x=JSON.parse(fs.readFileSync(this.file,'utf8'));if(!x||x.version!==1||!x.channels||typeof x.channels!=='object'||Array.isArray(x.channels))throw Error('Invalid channel state');this.states=x.channels;const today=new Date().toISOString().slice(0,10);if(x.metrics&&x.metrics.day===today&&x.metrics.rows&&typeof x.metrics.rows==='object'&&!Array.isArray(x.metrics.rows))this.dailyMetrics=x.metrics}catch(e){if(e.code!=='ENOENT')throw failure(503,'channel_state_unreadable','Channel state is unreadable; preserved without reset');}}
 save(){try{atomic(this.file,{version:1,channels:this.states,metrics:this.dailyMetrics})}catch{this.issue='Could not save channel state';throw failure(503,'channel_state_persistence',this.issue)}}
 metrics(){const day=new Date().toISOString().slice(0,10);if(this.dailyMetrics.day!==day){this.dailyMetrics={day,rows:{}};try{this.save()}catch{}}return this.dailyMetrics.rows}
 recordCall(id){const rows=this.metrics(),row=rows[id]||(rows[id]={calls:0,tokens:0,reported:0,missing:0});row.calls++;try{this.save()}catch{}}
 recordUsage(id,total){const rows=this.metrics(),row=rows[id]||(rows[id]={calls:0,tokens:0,reported:0,missing:0});if(Number.isSafeInteger(total)&&total>=0){row.tokens+=total;row.reported++}else row.missing++;try{this.save()}catch{}}
 snapshot(){let now=Date.now(),day=new Date(now).toISOString().slice(0,10),rows=[],metrics=this.metrics();for(let i=0;i<this.total;i++){let x=this.states[i]||{},blocked=Number(x.blockedUntil)>now,attempts=x.utcDay===day?x.attempts||0:0;const metric=metrics[i]||{};rows.push({calls:metric.calls||0,totalTokens:metric.tokens||0,usageReported:metric.reported||0,usageMissing:metric.missing||0,id:i,label:'CH-'+String(i+1).padStart(3,'0'),subnet:this.prefix.parts.slice(0,3).join(':')+':'+(this.prefix.base+i).toString(16)+'::/64',state:blocked?'limited':this.current?.id===i?'active':attempts?'used':'untried',attempts,blockedUntil:blocked?x.blockedUntil:null,retryEstimated:blocked?!!x.retryEstimated:false,reason:blocked?x.reason:null,lastUsed:x.lastUsed||null})}return {enabled:true,total:this.total,used:rows.filter(x=>x.attempts).length,limited:rows.filter(x=>x.blockedUntil).length,untried:rows.filter(x=>!x.attempts).length,current:this.current?.id??null,activeJobs:this.current?.refs||0,online:!!this.current&&!this.issue&&!(this.states[this.current.id]?.blockedUntil>now),problem:this.issue,rows};}
 async start(){await this.startRouter();return this.ensure()}
 async startRouter(){if(this.router)return this.router;if(this.routerStarting)return this.routerStarting;this.routerStarting=(async()=>{const r=makeRouter(()=>this.current?.proxyPort||0);try{await new Promise((res,rej)=>{r.server.once('error',rej);r.server.listen(0,'127.0.0.1',res)});}catch(e){r.close();throw e}this.router=r;this.routerPort=r.server.address().port;return r;})().catch(e=>{this.issue='Could not start the local proxy: '+e.message;throw e}).finally(()=>{this.routerStarting=null});return this.routerStarting}
 async ensure(){if(this.closed)throw failure(503,'channel_unavailable','Channel manager is stopped');if(!this.router)await this.startRouter();if(this.current&&!this.issue&&!(this.states[this.current.id]?.blockedUntil>Date.now()))return this.current;if(this.starting)return this.starting;this.starting=(async()=>{if(this.current&&this.waitForQuiet){try{await this.waitForQuiet();}catch{}}await this.stopCurrent();const now=Date.now(),id=Array.from({length:this.total},(_,i)=>(this.baseIndex+i)%this.total).find(i=>!(this.states[i]?.blockedUntil>now));if(id===undefined)throw failure(429,'channels_exhausted','No channel is currently available; check reset times');let port=await allocatePort();let cfg=path.join(this.dir,'active.conf');fs.writeFileSync(cfg,makeConfig(this.template,id,port),{mode:0o600});let child=this.spawnImpl(process.execPath,[path.join(__dirname,'channel-worker.js'),this.bin,cfg],{cwd:this.dir,windowsHide:true,stdio:['pipe','ignore','ignore']});let exited=false;child.once('exit',()=>{exited=true;if(this.current?.child===child){this.issue='Tunnel stopped unexpectedly';this.log('Route64 tunnel stopped unexpectedly');}});child.once('error',()=>{exited=true;this.issue='Could not launch tunnel';});for(let n=0;n<60&&!exited;n++){if(await connect(port))break;await delay(100)}if(exited||!await connect(port)||this.closed){try{child.stdin.end('stop')}catch{}throw failure(503,'tunnel_unavailable','Route64 tunnel did not start');}let bridge=makeBridge(port);try{await new Promise((r,j)=>{bridge.server.once('error',j);bridge.server.listen(0,'127.0.0.1',r)});if(this.closed)throw Error('Channel manager stopped');}catch(e){bridge.close();try{child.stdin.end('stop')}catch{}throw e}this.issue=null;this.current={id,child,bridge,proxyPort:bridge.server.address().port,refs:0};return this.current;})().catch(e=>{this.issue=e.message;throw e}).finally(()=>{this.starting=null});return this.starting}
 async acquire(){const c=await this.ensure();c.refs++;const row=this.states[c.id]||(this.states[c.id]={});const day=new Date().toISOString().slice(0,10);if(row.utcDay!==day){row.utcDay=day;row.attempts=0}row.attempts=(row.attempts||0)+1;row.lastUsed=Date.now();try{this.save()}catch(e){c.refs=Math.max(0,c.refs-1);throw e}let released=false;return {id:c.id,proxy:`http://127.0.0.1:${this.routerPort}`,release:()=>{if(released)return;released=true;c.refs=Math.max(0,c.refs-1)}}}
 /*
  * Every model turn is bound to the lane that actually carries it. A tool
  * continuation arrives after the turn that produced the tool call, so the
  * lane may have rotated in between: rebind releases the stale lease, leases
  * the current lane and counts the turn there. Without this, a limited lane's
  * CALLS/TOKENS kept growing with traffic that no longer passed through it.
  */
 async rebind(lease){const c=await this.ensure();if(lease&&lease.id===c.id){this.recordCall(c.id);return lease}if(lease)lease.release();const next=await this.acquire();this.recordCall(next.id);return next}
 markLimited(id,retryAfter,reason='provider_limit',retryEstimated=false){const x=this.states[id]||(this.states[id]={});const sec=Number(retryAfter);x.blockedUntil=Date.now()+(Number.isFinite(sec)&&sec>0?Math.min(sec,7*86400)*1000:300000);x.reason=reason;x.retryEstimated=!!retryEstimated;this.save()}
 isLimited(id){return Number(this.states[id]?.blockedUntil)>Date.now()}
 async stopCurrent(){let c=this.current;this.current=null;this.router?.destroy();if(!c)return;c.bridge.close();await new Promise(resolve=>{if(c.child.exitCode!==null&&c.child.exitCode!==undefined)return resolve();const timer=setTimeout(resolve,5000);c.child.once('exit',()=>{clearTimeout(timer);resolve()});try{c.child.stdin.end('stop')}catch{clearTimeout(timer);resolve()}});if(c.child.exitCode===null){this.issue='Tunnel worker did not stop cleanly';this.log(this.issue);}}
 async close(){this.closed=true;if(this.starting)try{await this.starting}catch{}await this.stopCurrent();this.router?.close()}
}
module.exports={ChannelManager,parseTemplate,makeConfig,makeBridge};
