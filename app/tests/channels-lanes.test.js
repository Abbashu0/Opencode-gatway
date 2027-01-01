'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),os=require('node:os'),net=require('node:net'),{EventEmitter}=require('node:events');
const {ChannelManager,makeTunnelConfig,laneAddress,parseTemplate}=require('../lib/channels');
const {createLaneGate}=require('../lib/lane-gate');
const sample='[Interface]\nAddress = 2001:db8:1100:7c01::2/56\nPrivateKey = fixture\nMTU = 1420\n[Peer]\nPublicKey = fixture\nEndpoint = 127.0.0.1:443\nAllowedIPs = ::/0\n[http]\nBindAddress = 127.0.0.1:51005\n';
function cleanup(dir){const p=fs.realpathSync(dir),temp=fs.realpathSync(os.tmpdir());if(path.dirname(p)!==temp||!path.basename(p).startsWith('oc-lanes-test-'))throw Error('Unsafe cleanup');fs.rmSync(p,{recursive:true,force:true})}
let spawned=0;
function fakeSpawn(_file,args){spawned++;const child=new EventEmitter(),config=fs.readFileSync(args[2],'utf8'),port=Number(/BindAddress\s*=\s*127\.0\.0\.1:(\d+)/i.exec(config)[1]),server=net.createServer(s=>s.destroy());server.listen(port,'127.0.0.1');child.exitCode=null;child.stdin={end(){server.close(()=>{child.exitCode=0;child.emit('exit',0)})}};child.kill=()=>{child.stdin.end();return true};return child}
function make(active){const dir=fs.mkdtempSync(path.join(os.tmpdir(),'oc-lanes-test-'));fs.writeFileSync(path.join(dir,'template.conf'),sample);fs.writeFileSync(path.join(dir,process.platform==='win32'?'wireproxy.exe':'wireproxy'),'fixture');return {dir,m:new ChannelManager({dir,total:8,baseIndex:0,active,spawnImpl:fakeSpawn})}}

test('one tunnel config carries one /128 per lane and no extra copy of the key',()=>{const x=makeTunnelConfig(sample,4,40000);assert.match(x,/Address = 2001:db8:1100:7c00::2\/128, 2001:db8:1100:7c01::2\/128, 2001:db8:1100:7c02::2\/128, 2001:db8:1100:7c03::2\/128/);assert.equal(x.match(/PrivateKey/g).length,1);assert.match(x,/127\.0\.0\.1:40000/);assert.equal(laneAddress(parseTemplate(sample),255),'2001:db8:1100:7cff::2')});

test('leases spread over the open lanes and stay pinned; a limited lane is replaced without restarting the tunnel',async()=>{const {dir,m}=make(3);spawned=0;try{await m.start();const a=await m.rebind(null),b=await m.rebind(null),c=await m.rebind(null);assert.deepEqual([a.id,b.id,c.id].sort(),[0,1,2]);assert.equal(spawned,1);assert.notEqual(a.proxy,b.proxy);assert.equal((await m.rebind(a)).id,a.id);m.markLimited(b.id,3600);assert.deepEqual(m.active,[0,2,3]);const moved=await m.rebind(b);assert.equal(moved.id,3);assert.equal(spawned,1);assert.equal(m.snapshot().rows[3].jobs,1);assert.equal(m.snapshot().activeJobs,3);for(const l of [a,moved,c])l.release();assert.equal(m.snapshot().activeJobs,0)}finally{await m.close();cleanup(dir)}});

test('the open lane count changes at runtime within 1..50 and keeps the busier lanes on decrease',async()=>{const {dir,m}=make(1);try{await m.start();assert.deepEqual(m.active,[0]);assert.equal(m.setTarget(4),4);assert.deepEqual(m.active,[0,1,2,3]);const l=await m.lease(3);assert.equal(m.setTarget(2),2);assert(m.active.includes(3));assert.equal(m.active.length,2);assert.equal(m.setTarget(99),8);assert.equal(m.setTarget(0),1);l.release()}finally{await m.close();cleanup(dir)}});

test('with the gate, a burst gives one canary per lane, then fills proven lanes',async()=>{const {dir,m}=make(2);try{await m.start();m.gate=createLaneGate({pollMs:5});const jobs=[0,1,2,3].map(i=>({token:'t'+i,closed:false,channelId:null}));const first=await m.rebind(null,jobs[0]),second=await m.rebind(null,jobs[1]);assert.notEqual(first.id,second.id);let third=null;const p=m.rebind(null,jobs[2]).then(l=>{third=l});await new Promise(r=>setTimeout(r,30));assert.equal(third,null);jobs[0].channelId=first.id;m.gate.output(jobs[0]);await p;assert.equal(third.id,first.id);for(const l of [first,second,third])l.release()}finally{await m.close();cleanup(dir)}});

test('a lane that refused a turn another lane served is closed and the next one becomes active', async () => {
  const { PassThrough, Writable } = require('node:stream');
  const { createTransport } = require('../lib/transport');
  const { dir, m } = make(1);
  const used = [], logs = [], log = line => logs.push(line);
  const t = createTransport({
    runtimeDir: path.resolve(__dirname, '..', 'runtime'), executable: 'opencode', channels: m, channelRetries: 3, log,
    quotaProbe: async () => 'available', laneGate: createLaneGate({ canaryMs: 1500, pollMs: 50, log }),
    spawnImpl: (_exe, args, options) => {
      assert.ok(args.includes('--title'), 'a turn must not spend a second upstream request on a title');
      used.push([...m.refs.keys()].join());
      const refuse = used.length < 2;
      const child = new EventEmitter();
      child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.kill = () => true;
      child.stdin = new Writable({ write(_c, _e, done) { done(); }, final(done) { done(); setImmediate(async () => {
        await fetch(options.env.OC_ADAPTER_BRIDGE + '/config', { headers: { authorization: 'Bearer ' + options.env.OC_ADAPTER_TOKEN } });
        child.stdout.write(JSON.stringify(refuse ? { type: 'error', error: { type: 'provider.free-limit' } } : { type: 'text', part: { text: 'OK' } }) + '\n');
        child.emit('exit', refuse ? 1 : 0);
      }); } });
      return child;
    },
  });
  const res = Object.assign(new EventEmitter(), { writeHead() { this.headersSent = true; }, write() { return true; }, end() { this.writableEnded = true; } });
  try {
    await m.start();
    const result = await t.complete({ model: 'x-free', providerID: 'opencode', modelID: 'x-free', messages: [{ role: 'user', content: 'hi' }] }, res, 'test');
    assert.equal(result.status, 200);
    assert.deepEqual(used, ['0', '1']);
    assert.equal(m.snapshot().limited, 1);
    assert.deepEqual(m.active, [1]);
    assert.ok(!logs.some(line => line.includes('canary showed no output')), 'a retry never waits on its own canary');
  } finally { t.close(); await m.close(); cleanup(dir); }
});
