'use strict';
const fs=require('node:fs'),path=require('node:path'),net=require('node:net'),http=require('node:http'),{spawn,execFileSync}=require('node:child_process');
const delay=ms=>new Promise(r=>setTimeout(r,ms));
const failure=(status,type,message,extra)=>Object.assign(new Error(message),{status,type},extra);
const MAX_ACTIVE=50;
function atomic(file,value){fs.mkdirSync(path.dirname(file),{recursive:true});const tmp=file+'.'+process.pid+'.tmp';fs.writeFileSync(tmp,JSON.stringify(value),{mode:0o600});fs.renameSync(tmp,file)}
function parseTemplate(text){const a=/^\s*Address\s*=\s*([^\r\n]+)/im.exec(text);if(!a||!/^\s*[0-9a-f:]+\/56\s*$/i.test(a[1]))throw Error('Route64 template must contain one IPv6 /56 address');const parts=a[1].trim().split('/')[0].split(':');if(parts.length<4||!parts.slice(0,4).every(p=>/^[a-f0-9]{1,4}$/i.test(p)))throw Error('Unsupported Route64 IPv6 address format');if(!/^\s*PrivateKey\s*=\s*\S+/im.test(text)||!/^\s*PublicKey\s*=\s*\S+/im.test(text)||!/^\s*BindAddress\s*=\s*127\.0\.0\.1:\d+/im.test(text))throw Error('Route64 template is incomplete or not bound to loopback');return {parts,base:parseInt(parts[3],16)&0xff00};}
function laneAddress(prefix,index){if(!Number.isInteger(index)||index<0||index>255)throw Error('Invalid channel');const parts=prefix.parts.slice();parts[3]=(prefix.base+index).toString(16);return parts.join(':')}
// Single-lane config (one /64 as the interface address); kept for the setup check and tests.
function makeConfig(template,index,port){const p=parseTemplate(template);const address=laneAddress(p,index)+'/56';return template.replace(/^(\s*Address\s*=\s*)[^\r\n]+/im,(_,a)=>a+address).replace(/^(\s*BindAddress\s*=\s*)[^\r\n]+/im,(_,a)=>a+'127.0.0.1:'+port);}
/*
 * Multi-lane config: one WireGuard identity, one tunnel, and one address in
 * each of the first `total` /64s of the routed /56. Route64 routes the whole
 * /56 to the peer, so every address is reachable through the same tunnel.
 * The wireproxy lanes build (app/tools/wireproxy-lanes) dials a CONNECT from
 * the address named in its `Wireproxy-Source` header.
 */
function makeTunnelConfig(template,total,port){const p=parseTemplate(template);const list=Array.from({length:total},(_,i)=>laneAddress(p,i)+'/128').join(', ');return template.replace(/^(\s*Address\s*=\s*)[^\r\n]+/im,(_,a)=>a+list).replace(/^(\s*BindAddress\s*=\s*)[^\r\n]+/im,(_,a)=>a+'127.0.0.1:'+port);}
async function allocatePort(){const s=net.createServer();await new Promise((r,j)=>{s.once('error',j);s.listen(0,'127.0.0.1',r)});const p=s.address().port;await new Promise(r=>s.close(r));return p}
function connect(port){return new Promise(resolve=>{const c=net.connect(port,'127.0.0.1');c.setTimeout(500);c.once('connect',()=>{c.destroy();resolve(true)});c.once('timeout',()=>{c.destroy();resolve(false)});c.once('error',()=>resolve(false))})}
function isLanesBuild(bin){try{return /\+lanes/.test(execFileSync(bin,['--version'],{encoding:'utf8',timeout:10000,windowsHide:true}))}catch{return false}}
async function resolve6(host){const r=await fetch('https://1.1.1.1/dns-query?name='+encodeURIComponent(host)+'&type=AAAA',{headers:{accept:'application/dns-json'},signal:AbortSignal.timeout(5000)});const j=await r.json();const a=j.Answer?.find(x=>x.type===28)?.data;if(!a)throw Error('no IPv6 address');return a}
/*
 * One loopback CONNECT proxy per lease. The OpenCode child keeps this proxy
 * address for its whole life; `target()` names the tunnel port and the lane's
 * source address at the moment of each CONNECT, so a conversation moved to
 * another lane uses the new /64 on its next connection without a respawn.
 * Hostnames are resolved to IPv6 over DoH and connected by literal.
 */
function makeLaneProxy(target){
 const sockets=new Set();const srv=http.createServer();
 srv.on('connect',async(req,client,head)=>{
  sockets.add(client);client.once('close',()=>sockets.delete(client));client.on('error',()=>{});
  const m=/^\[([^\]]+)\]:(\d+)$|^([^:]+):(\d+)$/.exec(req.url||'');if(!m)return client.destroy();
  let host=m[1]||m[3];const port=m[2]||m[4];if(Number(port)!==443)return client.destroy();
  try{
   if(!net.isIP(host))host=await resolve6(host);
   if(net.isIP(host)!==6)throw Error('IPv6 required');
   const t=target();if(!t)throw Error('no lane');
   const upstream=net.connect(t.port,'127.0.0.1');sockets.add(upstream);upstream.once('close',()=>sockets.delete(upstream));
   let buf=Buffer.alloc(0);const timer=setTimeout(()=>{upstream.destroy();client.destroy()},15000);
   upstream.once('connect',()=>upstream.write(`CONNECT [${host}]:${port} HTTP/1.1\r\nHost: [${host}]:${port}\r\nWireproxy-Source: ${t.source}\r\n\r\n`));
   const onData=chunk=>{buf=Buffer.concat([buf,chunk]);if(buf.length>16384){upstream.destroy();client.destroy();return}const pos=buf.indexOf('\r\n\r\n');if(pos<0)return;clearTimeout(timer);upstream.off('data',onData);if(!/^HTTP\/1\.[01] 200\b/.test(buf.subarray(0,pos).toString())){upstream.destroy();client.destroy();return}client.write('HTTP/1.1 200 Connection Established\r\n\r\n');if(buf.length>pos+4)client.write(buf.subarray(pos+4));if(head?.length)upstream.write(head);client.pipe(upstream);upstream.pipe(client)};
   upstream.on('data',onData);upstream.on('error',()=>{clearTimeout(timer);client.destroy()});client.on('error',()=>upstream.destroy());
  }catch{client.destroy()}
 });
 return {server:srv,drop(){for(const x of sockets)x.destroy()},close(){for(const x of sockets)x.destroy();srv.close()}};
}
/*
 * Lanes. `target` lanes (1..50) are open at once; each lease is pinned to one
 * lane for the life of its conversation and new leases go to the least loaded
 * open lane (or, through the lane gate, probe a lane that has not served yet).
 * A limited lane leaves the open set and the next unlimited lane takes its
 * place. Nothing is restarted for that: the tunnel already carries every
 * address, so other lanes' connections are never cut.
 */
class ChannelManager{
 constructor({dir,total=256,baseIndex=1,active=1,spawnImpl=spawn,log=()=>{},checkBinary=spawnImpl===spawn}){
  this.dir=dir;this.total=total;this.baseIndex=baseIndex;
  if(!Number.isInteger(total)||total<1||total>256||!Number.isInteger(baseIndex)||baseIndex<0||baseIndex>=total)throw Error('Invalid channel count or starting index');
  this.spawnImpl=spawnImpl;this.log=log;this.template=fs.readFileSync(path.join(dir,'template.conf'),'utf8');this.prefix=parseTemplate(this.template);
  this.bin=path.join(dir,process.platform==='win32'?'wireproxy.exe':'wireproxy');if(!fs.existsSync(this.bin))throw Error('Wireproxy executable missing');
  this.checkBinary=checkBinary;
  this.file=path.join(dir,'channels.json');this.tunnel=null;this.starting=null;this.closed=false;this.issue=null;this.states={};
  this.active=[];this.refs=new Map();this.leases=new Set();this.gate=null;this.waitForQuiet=null;this.dailyMetrics={day:null,rows:{}};
  this.target=this.clamp(active);
  try{const x=JSON.parse(fs.readFileSync(this.file,'utf8'));if(!x||x.version!==1||!x.channels||typeof x.channels!=='object'||Array.isArray(x.channels))throw Error('Invalid channel state');this.states=x.channels;const today=new Date().toISOString().slice(0,10);if(x.metrics&&x.metrics.day===today&&x.metrics.rows&&typeof x.metrics.rows==='object'&&!Array.isArray(x.metrics.rows))this.dailyMetrics=x.metrics}catch(e){if(e.code!=='ENOENT')throw failure(503,'channel_state_unreadable','Channel state is unreadable; preserved without reset');}
 }
 get maxActive(){return Math.min(MAX_ACTIVE,this.total)}
 clamp(n){return Math.max(1,Math.min(this.maxActive,Math.floor(Number(n))||1))}
 // An older install has the single-lane wireproxy next to the template; replace it with the bundled lanes build.
 ensureLanesBinary(){if(isLanesBuild(this.bin))return;const bundled=path.join(__dirname,'..','tools',process.platform==='win32'?'wireproxy.exe':'wireproxy-lanes-darwin-'+(process.arch==='arm64'?'arm64':'amd64'));if(fs.existsSync(bundled)&&isLanesBuild(bundled)){try{fs.copyFileSync(bundled,this.bin);if(process.platform!=='win32')fs.chmodSync(this.bin,0o700);this.log('Installed the multi-lane wireproxy build')}catch(e){throw Error('Cannot install the multi-lane wireproxy build: '+e.message)}}if(!isLanesBuild(this.bin))throw Error('wireproxy.exe is not the multi-lane build (1.1.3+lanes); run setup-route64.cmd again')}
 save(){try{atomic(this.file,{version:1,channels:this.states,metrics:this.dailyMetrics})}catch{this.issue='Could not save channel state';throw failure(503,'channel_state_persistence',this.issue)}}
 metrics(){const day=new Date().toISOString().slice(0,10);if(this.dailyMetrics.day!==day){this.dailyMetrics={day,rows:{}};try{this.save()}catch{}}return this.dailyMetrics.rows}
 recordCall(id){const rows=this.metrics(),row=rows[id]||(rows[id]={calls:0,tokens:0,reported:0,missing:0});row.calls++;try{this.save()}catch{}}
 recordUsage(id,total){const rows=this.metrics(),row=rows[id]||(rows[id]={calls:0,tokens:0,reported:0,missing:0});if(Number.isSafeInteger(total)&&total>=0){row.tokens+=total;row.reported++}else row.missing++;try{this.save()}catch{}}
 isLimited(id){return Number(this.states[id]?.blockedUntil)>Date.now()}
 /* Keep `target` unlimited lanes open, in order from baseIndex. Extra lanes after a decrease leave the open set first if they carry the fewest leases; their leases keep working until they end. */
 fill(){
  this.active=this.active.filter(id=>!this.isLimited(id));
  for(let i=0;i<this.total&&this.active.length<this.target;i++){const id=(this.baseIndex+i)%this.total;if(!this.active.includes(id)&&!this.isLimited(id))this.active.push(id)}
  while(this.active.length>this.target){let drop=this.active.length-1;for(let i=this.active.length-1;i>=0;i--)if((this.refs.get(this.active[i])||0)<(this.refs.get(this.active[drop])||0))drop=i;this.active.splice(drop,1)}
 }
 setTarget(n){this.target=this.clamp(n);this.fill();this.gate?.wake?.();return this.target}
 // `skip` holds the lanes that refused this conversation; when it covers the open set the turn borrows the next unlimited lane.
 load(skip){this.fill();let ids=this.active.filter(id=>!skip?.has(id));if(skip&&!ids.length)for(let i=0;i<this.total&&!ids.length;i++){const id=(this.baseIndex+i)%this.total;if(!skip.has(id)&&!this.isLimited(id))ids=[id]}return ids.map(id=>({id,refs:this.refs.get(id)||0}))}
 snapshot(){this.fill();let now=Date.now(),day=new Date(now).toISOString().slice(0,10),rows=[],metrics=this.metrics(),jobs=0;for(const n of this.refs.values())jobs+=n;for(let i=0;i<this.total;i++){let x=this.states[i]||{},blocked=Number(x.blockedUntil)>now,attempts=x.utcDay===day?x.attempts||0:0;const metric=metrics[i]||{};rows.push({calls:metric.calls||0,totalTokens:metric.tokens||0,usageReported:metric.reported||0,usageMissing:metric.missing||0,id:i,label:'CH-'+String(i+1).padStart(3,'0'),subnet:this.prefix.parts.slice(0,3).join(':')+':'+(this.prefix.base+i).toString(16)+'::/64',state:blocked?'limited':this.active.includes(i)?'active':attempts?'used':'untried',jobs:this.refs.get(i)||0,attempts,blockedUntil:blocked?x.blockedUntil:null,retryEstimated:blocked?!!x.retryEstimated:false,reason:blocked?x.reason:null,lastUsed:x.lastUsed||null})}return {enabled:true,total:this.total,used:rows.filter(x=>x.attempts).length,limited:rows.filter(x=>x.blockedUntil).length,untried:rows.filter(x=>!x.attempts).length,current:this.active[0]??null,active:this.active.slice(),target:this.target,maxActive:this.maxActive,activeJobs:jobs,online:!!this.tunnel&&!this.issue&&this.active.length>0,problem:this.issue,rows};}
 async start(){return this.ensure()}
 async ensure(){
  if(this.closed)throw failure(503,'channel_unavailable','Channel manager is stopped');
  if(this.tunnel&&!this.issue)return this.tunnel;
  if(this.starting)return this.starting;
  this.starting=(async()=>{
   await this.stopTunnel();
   if(this.checkBinary){this.ensureLanesBinary();this.checkBinary=false}
   const port=await allocatePort();const cfg=path.join(this.dir,'active.conf');
   fs.writeFileSync(cfg,makeTunnelConfig(this.template,this.total,port),{mode:0o600});
   const child=this.spawnImpl(process.execPath,[path.join(__dirname,'channel-worker.js'),this.bin,cfg],{cwd:this.dir,windowsHide:true,stdio:['pipe','ignore','ignore']});
   let exited=false;
   child.once('exit',()=>{exited=true;if(this.tunnel?.child===child){this.issue='Tunnel stopped unexpectedly';this.log('Route64 tunnel stopped unexpectedly');}});
   child.once('error',()=>{exited=true;this.issue='Could not launch tunnel';});
   for(let n=0;n<60&&!exited;n++){if(await connect(port))break;await delay(100)}
   if(exited||!await connect(port)||this.closed){try{child.stdin.end('stop')}catch{}throw failure(503,'tunnel_unavailable','Route64 tunnel did not start');}
   this.issue=null;this.tunnel={child,port};this.fill();return this.tunnel;
  })().catch(e=>{this.issue=e.message;throw e}).finally(()=>{this.starting=null});
  return this.starting;
 }
 countAttempt(id){const row=this.states[id]||(this.states[id]={});const day=new Date().toISOString().slice(0,10);if(row.utcDay!==day){row.utcDay=day;row.attempts=0}row.attempts=(row.attempts||0)+1;row.lastUsed=Date.now();this.save()}
 async lease(id,{record=true}={}){
  let lease=null,released=false;
  const proxy=makeLaneProxy(()=>this.tunnel&&!this.issue&&lease?{port:this.tunnel.port,source:laneAddress(this.prefix,lease.id)}:null);
  const take=n=>{if(record)this.countAttempt(n);this.refs.set(n,(this.refs.get(n)||0)+1)};
  const drop=n=>{const left=(this.refs.get(n)||0)-1;if(left>0)this.refs.set(n,left);else this.refs.delete(n)};
  // Count the lease before the first await so parallel picks see each other's load.
  try{take(id)}catch(e){proxy.close();throw e}
  try{await new Promise((r,j)=>{proxy.server.once('error',j);proxy.server.listen(0,'127.0.0.1',r)})}catch(e){drop(id);proxy.close();throw e}
  lease={id,proxy:`http://127.0.0.1:${proxy.server.address().port}`,
   release:()=>{if(released)return;released=true;drop(lease.id);proxy.close();this.leases.delete(lease);this.gate?.wake?.()},
   move:next=>{if(released||next===lease.id)return;take(next);drop(lease.id);lease.id=next;proxy.drop()},
   dropSockets:()=>proxy.drop()};
  this.leases.add(lease);return lease;
 }
 async pick(job){if(this.gate&&job)return this.gate.enter(job,()=>this.load(job.refusedLanes));const list=this.load(job?.refusedLanes);if(!list.length)throw failure(429,'channels_exhausted','No channel is currently available; check reset times');return list.reduce((a,b)=>b.refs<a.refs?b:a).id}
 async acquire(options={}){await this.ensure();return this.lease(await this.pick(null),options)}
 /*
  * Every model turn is bound to the lane that actually carries it. A lease
  * whose lane is still unlimited stays where it is (a tool continuation keeps
  * its lane); a lease on a limited lane moves to another open lane. The turn
  * is counted on the lane it runs on.
  */
 async rebind(lease,job=null){await this.ensure();if(lease&&!this.isLimited(lease.id)){this.recordCall(lease.id);return lease}const id=await this.pick(job);try{if(lease)lease.move(id);else lease=await this.lease(id)}finally{this.gate?.bound?.(job)}this.recordCall(lease.id);return lease}
 // A confirmed free limit lasts the UTC day: OpenCode's own retry estimate
 // (measured 2026-12-30: ~1h, sometimes already past midnight) is capped to
 // the next 00:15 UTC. A genuinely longer ban (over 2h) is honored instead,
 // never shortened below that reset.
 markLimited(id,retryAfter,reason='provider_limit',retryEstimated=false){const x=this.states[id]||(this.states[id]={});const sec=Number(retryAfter),now=Date.now();let until=now+(Number.isFinite(sec)&&sec>0?Math.min(sec,7*86400)*1000:300000);if(reason==='provider_limit_confirmed_by_cli'){const reset=(Math.floor((now-900000)/86400000)+1)*86400000+900000,longBan=Number.isFinite(sec)&&sec>7200;if(!longBan){until=reset;retryEstimated=true}else if(reset>until){until=reset;retryEstimated=true}}x.blockedUntil=until;x.reason=reason;x.retryEstimated=!!retryEstimated;this.save();this.fill();this.gate?.wake?.()}
 async stopTunnel(){const c=this.tunnel;this.tunnel=null;for(const l of this.leases)l.dropSockets();if(!c)return;await new Promise(resolve=>{if(c.child.exitCode!==null&&c.child.exitCode!==undefined)return resolve();const timer=setTimeout(resolve,5000);c.child.once('exit',()=>{clearTimeout(timer);resolve()});try{c.child.stdin.end('stop')}catch{clearTimeout(timer);resolve()}});if(c.child.exitCode===null){this.issue='Tunnel worker did not stop cleanly';this.log(this.issue);}}
 async close(){this.closed=true;if(this.starting)try{await this.starting}catch{}await this.stopTunnel();for(const l of [...this.leases])l.release()}
}
module.exports={ChannelManager,parseTemplate,makeConfig,makeTunnelConfig,laneAddress,isLanesBuild,MAX_ACTIVE};
