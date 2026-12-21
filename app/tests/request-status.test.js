'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {EventEmitter}=require('node:events');

test('queue, connecting and actual streamed output are reported accurately', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-status-'));
  const cfg = {host:'127.0.0.1',port:0,apiKey:'test-key',executable:process.execPath,models:[],providers:['opencode'],maxConcurrent:1,maxQueue:10,politeness:{minGapMs:0,maxPerMinute:100},channels:{enabled:false}};
  const configFile = path.join(dir, 'config.json');
  fs.writeFileSync(configFile, JSON.stringify(cfg));
  process.env.OPENCODE_ADAPTER_CONFIG = configFile;
  process.env.OPENCODE_ADAPTER_DATA = dir;
  const {server, transport, catalog} = require('../server');
  const model = {id:'test-free',modelID:'test-free',providerID:'opencode',vision:false};
  catalog.current = () => ({ok:true,models:[model],at:Date.now(),discovered:1});
  transport.status = () => ({installed:true,active:0,waitingForTools:0,cooldowns:{}});
  let sendOutput, finishFirst;
  const outputGate = new Promise(resolve => {sendOutput=resolve});
  const finishGate = new Promise(resolve => {finishFirst=resolve});
  let calls = 0;
  transport.complete = async (_body, res) => {
    if (++calls === 1) {
      res.writeHead(200, {'content-type':'text/event-stream'});
      res.write('data: {"choices":[{"delta":{"role":"assistant"}}]}\n\n');
      await outputGate;
      res.write('data: {"choices":[{"delta":{"reasoning_content":"a"}}]}\n\n');
      await finishGate;
    } else res.writeHead(200, {'content-type':'text/event-stream'});
    res.end('data: [DONE]\n\n');
    return {ok:true,status:200,usage:null,finishReason:'stop'};
  };
  await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const headers = {authorization:'Bearer test-key','content-type':'application/json'};
  const post = () => fetch(base+'/v1/chat/completions',{method:'POST',headers,body:JSON.stringify({model:'test-free',stream:true,messages:[{role:'user',content:'test'}]})}).then(r=>r.text());
  const status = () => fetch(base+'/admin/telemetry',{headers}).then(r=>r.json());
  const until = async pred => {for(let i=0;i<100;i++){const x=await status();if(pred(x))return x;await new Promise(r=>setTimeout(r,10));}throw Error('status did not arrive')};
  try {
    const socket=new EventEmitter();socket.writable=true;socket.destroyed=false;socket.end=()=>{};socket.destroy=()=>{socket.destroyed=true};
    server.emit('clientError',Object.assign(new Error('malformed'),{code:'HPE_INVALID'}),socket);
    socket.emit('error',Object.assign(new Error('connection reset'),{code:'ECONNRESET'}));
    assert.equal(socket.destroyed,true,'a reset on a malformed connection must not crash the gateway');
    const a = post();
    await until(x=>x.active.some(y=>y.phase==='connecting'));
    const b = post();
    const queued = await until(x=>x.queue.waiting===1 && x.active.some(y=>y.phase==='queued'));
    assert.equal(queued.active.filter(x=>x.phase==='connecting').length,1);
    sendOutput();
    const streaming = await until(x=>x.active.some(y=>y.phase==='streaming'));
    assert.equal(streaming.queue.waiting,1);
    finishFirst();
    await Promise.all([a,b]);
    const done=await until(x=>x.active.length===0);
    assert.equal(done.completed,2);
  } finally {
    sendOutput(); finishFirst(); server.closeAllConnections(); await new Promise(r=>server.close(r)); transport.close();
    delete process.env.OPENCODE_ADAPTER_CONFIG; delete process.env.OPENCODE_ADAPTER_DATA;
  }
});
