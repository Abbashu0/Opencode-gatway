import {test,expect} from 'bun:test';
import {createTestRenderer} from '@opentui/core/testing';
import {createDashboard} from '../lib/opentui-dashboard.mjs';
test('power and page tabs respond to hover and clicking at multiple widths',async()=>{
 const setup=await createTestRenderer({width:120,height:30,useMouse:true,enableMouseMovement:true});let calls=0,state={ready:true,models:[],events:[],active:[],channels:{enabled:true,total:256,limited:0,used:0,untried:256,current:0,online:true,rows:[]}};
 try{const dash=createDashboard(setup.renderer,state,{togglePower:async()=>{calls++;state={...state,ready:!state.ready,gatewayOffline:state.ready};return state;}});
  for(const width of [120,100,80,60]){setup.resize(width,30);await setup.renderOnce();let line=setup.captureCharFrame().split('\n')[0],x=line.indexOf('[⏻ ]');expect(x).toBeGreaterThanOrEqual(0);await setup.mockMouse.click(x+1,0);await new Promise(r=>setTimeout(r,5));await setup.renderOnce();line=setup.captureCharFrame().split('\n')[0];x=line.indexOf('[⏻ ]');await setup.mockMouse.click(x+1,0);await new Promise(r=>setTimeout(r,5));await setup.renderOnce();expect(setup.captureCharFrame()).toMatch(/UTC RESET \d\d:\d\d:\d\d/);}
  expect(calls).toBe(8);setup.resize(100,30);await setup.renderOnce();
  for(const label of ['[ TODAY ]','[ HISTORY ]','[ LOGS ]','[ CHANNELS ]']){let line=setup.captureCharFrame().split('\n')[0],x=line.indexOf(label);expect(x).toBeGreaterThanOrEqual(0);const color=()=>Array.from(setup.captureSpans().lines[0].spans.find(s=>s.text.includes(label)).fg.buffer);await setup.mockMouse.moveTo(1,3);await setup.renderOnce();let before=color();await setup.mockMouse.moveTo(x+1,0);await setup.renderOnce();expect(color()).not.toEqual(before);await setup.mockMouse.click(x+1,0);await setup.renderOnce();}
 }finally{setup.renderer.destroy();await setup.renderer.closed;}
});
