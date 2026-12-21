import {spawn} from 'node:child_process';

// Recover only when the gateway disappeared, not on model or channel failures,
// and never override an explicit stop or an in-flight power operation.
export function shouldRecover({enabled,closed,powerBusy,starting,stopRequested,problem,now,nextAttempt}){
 return !!enabled&&!closed&&!powerBusy&&!starting&&!stopRequested&&
  ['gateway_offline','startup_failed'].includes(problem)&&now>=nextAttempt;
}

// The launcher may continue background runtime discovery after the gateway is
// already listening. Wait for the child to start, not for it to exit.
export function launchGatewayStarter({node,script,cwd,args=['--background'],spawnImpl=spawn}){
 return new Promise((resolve,reject)=>{
  let child;
  try{child=spawnImpl(node,[script,...args],{cwd,detached:true,windowsHide:true,stdio:'ignore'});}catch{reject(Error('Could not launch gateway control. Check Node.js.'));return;}
  child.once('error',()=>reject(Error('Could not launch gateway control. Check Node.js.')));
  child.once('spawn',()=>{child.unref();resolve();});
 });
}
export function createPowerControl({isLive,start,stop,delay=ms=>new Promise(resolve=>setTimeout(resolve,ms)),timeoutMs=15000}){
 let pending=null;
 async function perform(){
  const wasRunning=await isLive();
  await (wasRunning?stop():start());
  const deadline=Date.now()+timeoutMs;
  do{const running=await isLive();if(running!==wasRunning)return running;await delay(200);}while(Date.now()<deadline);
  throw Error(wasRunning?'Gateway did not stop. Check the gateway logs.':'Gateway did not start. Check the gateway logs.');
 }
 return {toggle(){if(pending)return pending;const task=perform();pending=task;task.then(()=>{if(pending===task)pending=null},()=>{if(pending===task)pending=null});return task;}};
}
