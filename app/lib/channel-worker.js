'use strict';
// Own the tunnel process through stdin. A parent crash closes the pipe and the
// worker stops its child, so a tunnel cannot silently outlive the adapter.
const {spawn}=require('node:child_process');
const [executable,config]=process.argv.slice(2);
if(!executable||!config){console.error('Channel worker requires executable and configuration');process.exitCode=1;}else{
 let stopping=false;const child=spawn(executable,['-s','-c',config],{windowsHide:true,stdio:['ignore','ignore','ignore']});
 const stop=()=>{if(stopping)return;stopping=true;try{child.kill()}catch{};process.stdin.destroy()};
 process.stdin.resume();process.stdin.once('data',stop);process.stdin.once('end',stop);process.stdin.once('error',stop);process.once('SIGTERM',stop);process.once('SIGINT',stop);
 child.once('error',()=>{process.exitCode=1;stop()});child.once('exit',code=>{if(!stopping)process.exitCode=code||1;process.stdin.destroy()});
}
