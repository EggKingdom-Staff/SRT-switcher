import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import net from 'node:net';
import { WebSocketServer } from 'ws';

const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function freePort(){
  const s=net.createServer();await new Promise(r=>s.listen(0,'127.0.0.1',r));
  const port=s.address().port;await new Promise(r=>s.close(r));return port;
}
test('existing switcher HTTP, OBS program projector, OCS credentials and watch assets',async t=>{
  const obsPort=await freePort(), webPort=await freePort(), origin='http://127.0.0.1:'+webPort;
  const dir=await mkdtemp(join(tmpdir(),'egk-ocs-app-'));
  const obs=new WebSocketServer({host:'127.0.0.1',port:obsPort});
  const actions=[];
  function reply(r){
    actions.push({name:r.requestType,data:r.requestData});
    const values={
      GetSceneCollectionList:{currentSceneCollectionName:'Test'},
      GetCurrentProgramScene:{sceneName:'PROGRAM'},
      GetSceneList:{scenes:[{sceneName:'PROGRAM'},{sceneName:'Preview'}],currentProgramSceneName:'PROGRAM',currentPreviewSceneName:'Preview'},
      GetStudioModeEnabled:{studioModeEnabled:true},
      GetSceneTransitionList:{transitions:[{transitionName:'Cut'}]},
      GetCurrentSceneTransition:{transitionName:'Cut',transitionFixed:true},
      GetStreamStatus:{outputActive:true},
      GetRecordStatus:{outputActive:false},
      GetInputList:{inputs:[]},
      OpenVideoMixProjector:{},
    };
    const value=values[r.requestType];
    return {requestType:r.requestType,requestStatus:{result:!!value,code:value?100:600},responseData:value};
  }
  obs.on('connection',ws=>{
    ws.send(JSON.stringify({op:0,d:{rpcVersion:1}}));
    ws.on('message',raw=>{
      const m=JSON.parse(raw.toString());const d=m.d;
      if(m.op===1)ws.send(JSON.stringify({op:2,d:{negotiatedRpcVersion:1}}));
      else if(m.op===6)ws.send(JSON.stringify({op:7,d:{...reply(d),requestId:d.requestId}}));
      else if(m.op===8)ws.send(JSON.stringify({op:9,d:{requestId:d.requestId,results:d.requests.map(reply)}}));
    });
  });
  const proc=spawn(process.execPath,['server.mjs'],{cwd:new URL('..',import.meta.url),env:{...process.env,EGK_SWITCHER_PORT:String(webPort),EGK_SWITCHER_CONFIG:join(dir,'settings.json'),EGK_SWITCHER_PUBLIC_ORIGIN:'https://example.test'},stdio:'pipe'});
  let logs='';proc.stderr.on('data',d=>logs+=d.toString());
  t.after(async()=>{
    proc.kill();for(const ws of obs.clients)ws.terminate();await new Promise(r=>obs.close(r));
    await rm(dir,{recursive:true,force:true});
  });
  const headers={'X-EGK-Switcher':'1','Origin':origin,'Content-Type':'application/json'};
  async function api(name,body){const r=await fetch(origin+'/api/'+name,{headers,...(body===undefined?{}:{method:'POST',body:JSON.stringify(body)})});const data=await r.json();assert.equal(r.status,200,JSON.stringify(data));return data;}
  for(let i=0;i<100;i++){try{const r=await fetch(origin+'/api/state',{headers});if(r.ok)break;}catch{};await delay(30)}
  assert.equal((await fetch(origin+'/api/ocs-settings')).status,403);
  assert.equal((await fetch(origin+'/api/ocs-token',{method:'POST',headers:{'Content-Type':'application/json','X-EGK-Switcher':'1'},body:'{}'})).status,403);
  for(const asset of ['watch','watch.js','watch.css'])assert.equal((await fetch(origin+'/ocs/'+asset)).status,200,logs);
  assert.equal((await fetch(origin+'/ocs/signal')).status,426);
  const before=await api('state');assert.equal(before.connected,false);assert.equal(before.caster.online,false);assert.equal(before.caster.maxViewers,6);assert.ok(!JSON.stringify(before).includes('publisherToken'));
  const cfg=await api('ocs-settings');assert.ok(cfg.watchUrl.startsWith('https://example.test/ocs/watch#'));
  const {token}=await api('ocs-token',{});assert.notEqual(token,new URL(cfg.watchUrl).hash.slice(1));
  const connected=await api('connect',{obsPort,password:''});assert.equal(connected.connected,true);
  assert.equal(connected.desk.streaming,true);
  const result=await api('ocs-projector',{});assert.equal(result.program,'PROGRAM');
  assert.deepEqual(actions.find(a=>a.name==='OpenVideoMixProjector').data,{videoMixType:'OBS_WEBSOCKET_VIDEO_MIX_TYPE_PROGRAM',monitorIndex:-1});
  assert.ok(!actions.some(a=>['SetCurrentProgramScene','StartStream','StopStream','StartRecord','StopRecord'].includes(a.name)));
});
