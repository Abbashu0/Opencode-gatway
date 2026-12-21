'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),{EventEmitter}=require('node:events');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),net=require('node:net'),{spawn}=require('node:child_process');
test('automatic recovery respects explicit stop and does not restart for quota',async()=>{
 const {shouldRecover}=await import('../lib/monitor-power.mjs');
 const s={enabled:true,closed:false,powerBusy:false,starting:false,stopRequested:false,problem:'gateway_offline',now:10,nextAttempt:10};
 assert.equal(shouldRecover(s),true);
 for(const changes of [{stopRequested:true},{powerBusy:true},{closed:true},{starting:true},{enabled:false},{problem:'quota'},{nextAttempt:11}])assert.equal(shouldRecover({...s,...changes}),false);
});
test('power switches by actual liveness and coalesces repeated clicks',async()=>{
 const {createPowerControl}=await import('../lib/monitor-power.mjs');let live=true,starts=0,stops=0;
 const power=createPowerControl({isLive:async()=>live,start:async()=>{starts++;live=true},stop:async()=>{stops++;await new Promise(r=>setTimeout(r,15));live=false},timeoutMs:1000});
 const a=power.toggle(),b=power.toggle();assert.strictEqual(a,b);assert.equal(await a,false);assert.equal(stops,1);assert.equal(await power.toggle(),true);assert.equal(starts,1);
});
test('launcher starts without waiting for background discovery and errors are reported',async()=>{
 const {launchGatewayStarter}=await import('../lib/monitor-power.mjs');let child;
 await launchGatewayStarter({node:'node',script:'start.js',cwd:process.cwd(),spawnImpl:()=>{child=new EventEmitter();child.unref=()=>{child.detached=true};queueMicrotask(()=>child.emit('spawn'));return child}});assert.equal(child.detached,true);assert.equal(child.exitCode,undefined);
 await assert.rejects(launchGatewayStarter({node:'missing',script:'start.js',cwd:process.cwd(),spawnImpl:()=>{const c=new EventEmitter();queueMicrotask(()=>c.emit('error',Error('missing')));return c}}),/Could not launch/);
});
test('power runs real launch and stop scripts with isolated settings and data',{timeout:30000},async()=>{
 const {createPowerControl,launchGatewayStarter}=await import('../lib/monitor-power.mjs');const dir=fs.mkdtempSync(path.join(os.tmpdir(),'oc-power-test-')),sleep=ms=>new Promise(r=>setTimeout(r,ms));
 const probe=net.createServer();await new Promise(r=>probe.listen(0,'127.0.0.1',r));const port=probe.address().port;await new Promise(r=>probe.close(r));
 const data=path.join(dir,'data'),cfg=path.join(dir,'config.json'),app=path.resolve(__dirname,'..');fs.mkdirSync(data);fs.writeFileSync(path.join(data,'preserved.txt'),'private data');const config=JSON.parse(fs.readFileSync(path.join(app,'config.json'),'utf8'));config.port=port;config.apiKey='fixture-only';config.channels={enabled:false};fs.writeFileSync(cfg,JSON.stringify(config));
 const env={...process.env,OPENCODE_ADAPTER_CONFIG:cfg,OPENCODE_ADAPTER_DATA:data,OPENCODE_ADAPTER_RUNTIME:path.join(dir,'runtime')};
 const live=async()=>{try{return (await fetch(`http://127.0.0.1:${port}/live`,{signal:AbortSignal.timeout(300)})).ok}catch{return false}};
 const stop=()=>new Promise((resolve,reject)=>{const p=spawn(process.execPath,[path.join(app,'stop.js')],{env,windowsHide:true,stdio:'ignore'});p.once('error',reject);p.once('exit',code=>code===0?resolve():reject(Error('stop failed')))});
 const power=createPowerControl({isLive:live,start:()=>launchGatewayStarter({node:process.execPath,script:path.join(app,'start.js'),cwd:app,spawnImpl:(exe,args,opts)=>spawn(exe,args,{...opts,env})}),stop,timeoutMs:15000});
 try{assert.equal(await power.toggle(),true);assert.equal(await power.toggle(),false);assert.equal(fs.existsSync(path.join(data,'adapter-stop.requested')),true);assert.equal(await power.toggle(),true);assert.equal(fs.existsSync(path.join(data,'adapter-stop.requested')),false);assert.equal(await power.toggle(),false);assert.equal(fs.readFileSync(path.join(data,'preserved.txt'),'utf8'),'private data');}
 finally{if(await live())await stop();for(let i=0;i<20&&await live();i++)await sleep(100);if(fs.existsSync(dir)){const resolved=fs.realpathSync(dir),root=fs.realpathSync(os.tmpdir());if(path.dirname(resolved)===root&&path.basename(resolved).startsWith('oc-power-test-'))fs.rmSync(resolved,{recursive:true,force:true})}}
});
