import {test,expect} from 'bun:test';import {createTestRenderer} from '@opentui/core/testing';import {createDashboard} from '../lib/opentui-dashboard.mjs';
test('channels page displays tracked, untried, limited and current without inventing remaining quota',async()=>{const rows=Array.from({length:256},(_,i)=>({id:i,label:'CH-'+String(i+1).padStart(3,'0'),state:i===1?'active':i===2?'limited':'untried',attempts:i===1?2:i===2?1:0,calls:i===1?3:0,totalTokens:i===1?12345:0,usageReported:i===1?1:0,usageMissing:i===1?1:0,blockedUntil:i===2?Date.now()+3600000:null}));const state={ready:true,day:'2026-11-27',models:[],events:[],active:[],channels:{enabled:true,total:256,used:2,limited:1,untried:254,current:1,activeJobs:1,online:true,problem:null,rows}};const setup=await createTestRenderer({width:120,height:30});try{const d=createDashboard(setup.renderer,state);await setup.renderOnce();expect(setup.captureCharFrame()).toContain('[ CHANNELS ]');expect(setup.captureCharFrame()).toMatch(/UTC RESET \d\d:\d\d:\d\d/);d.handle({name:'c'});await setup.renderOnce();let f=setup.captureCharFrame();expect(f).toContain('TOTAL 256');expect(f).toContain('USED TODAY 2');expect(f).toContain('LIMITED 1');expect(f).toContain('NOT TRIED TODAY 254');expect(f).toContain('CH-002');expect(f).toContain('CALLS');expect(f).toContain('TOKENS');expect(f).toContain('12.3K*');expect(f).toContain('Untried not verified');expect(f).toMatch(/UTC rollover in \d\d:\d\d:\d\d/);d.handle({name:'n'});await setup.renderOnce();expect(setup.captureCharFrame()).toContain('CH-019');setup.resize(80,24);await setup.renderOnce();expect(setup.captureCharFrame()).toContain('CHANNELS');}finally{setup.renderer.destroy();await setup.renderer.closed;}});

test('today progress tracks limited channels and updates without counting active channels', async () => {
  const setup = await createTestRenderer({ width: 120, height: 30 });
  const state = { ready: true, models: [], events: [], active: [], channels: { enabled: true, total: 256, limited: 0, used: 1, current: 0, online: true } };
  try {
    const dashboard = createDashboard(setup.renderer, state);
    await setup.renderOnce();
    let frame = setup.captureCharFrame();
    expect(frame).toContain('LIMITED 0/256');
    expect(frame).toContain('0%');
    expect(frame).toContain('NOT MARKED LIMITED 256');
    dashboard.update({ ...state, channels: { ...state.channels, limited: 3 } });
    await setup.renderOnce();
    frame = setup.captureCharFrame();
    expect(frame).toContain('LIMITED 3/256');
    expect(frame).toContain('1.2%');
    expect(frame).toContain('NOT MARKED LIMITED 253');
    dashboard.update({ ...state, channels: { ...state.channels, limited: 256 } });
    await setup.renderOnce();
    expect(setup.captureCharFrame()).toContain('100%');
    dashboard.update({ ...state, channels: { enabled: false } });
    await setup.renderOnce();
    expect(setup.captureCharFrame()).toContain('Route64 channels not enabled');
    setup.resize(80, 24);
    await setup.renderOnce();
    expect(setup.captureCharFrame()).toContain('Q close');
  } finally { setup.renderer.destroy(); await setup.renderer.closed; }
});
