import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, stat, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';
import { once } from 'node:events';
import { WebSocket } from 'ws';
import { CasterRoom } from '../ocs.mjs';

const delay = ms => new Promise(resolve => setTimeout(resolve,ms));
async function fixture(t) {
  const dir=await mkdtemp(join(tmpdir(),'egk-ocs-caster-'));
  const server=http.createServer((req,res)=>{res.statusCode=404;res.end()});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const host='127.0.0.1:'+server.address().port,origin='http://'+host,path=join(dir,'settings.json');
  const room=await CasterRoom.open(path,'https://example.test',new Map([[host,origin]]));room.attach(server);
  t.after(async()=>{room.close();await new Promise(resolve=>server.close(resolve));await rm(dir,{recursive:true,force:true})});
  async function client(role,token) {
    const ws=new WebSocket('ws://'+host+'/ocs/signal',{origin});
    const messages=[];ws.on('message',raw=>messages.push(JSON.parse(raw.toString())));ws.on('error',()=>{});
    await once(ws,'open');ws.send(JSON.stringify({role,token}));
    return {ws,messages,send:data=>ws.send(JSON.stringify(data)),async next(type){
      for(let i=0;i<120;i++){
        const idx=messages.findIndex(m=>!type||m.type===type);
        if(idx>=0)return messages.splice(idx,1)[0];
        await delay(10);
      }
      throw new Error('Missing signal '+type+': '+JSON.stringify(messages));
    }};
  }
  return {room,server,host,origin,path,client,viewerToken:()=>new URL(room.settings().watchUrl).hash.slice(1)};
}
test('caster link authentication, bidirectional negotiation, six viewers, waiting after stop',async t=>{
  const f=await fixture(t);
  assert.equal((await stat(f.path)).mode&0o777,0o600);
  assert.equal(new URL(f.room.settings().watchUrl).pathname,'/ocs/watch');
  assert.notEqual(f.viewerToken(),f.room.publisherToken());
  const invalid=await f.client('publisher',f.viewerToken());await invalid.next('error');
  const first=await f.client('viewer',f.viewerToken());assert.equal((await first.next('ready')).online,false);
  const publisher=await f.client('publisher',f.room.publisherToken());
  const p=await publisher.next('ready');assert.equal(p.online,true);
  const v=(await first.next('publisher')).peer;assert.equal(v,p.id);
  const viewerId=(await publisher.next('viewer')).peer;
  publisher.send({type:'offer',to:viewerId,sdp:'v=0\r\n'});assert.deepEqual(await first.next('offer'),{type:'offer',from:p.id,sdp:'v=0\r\n'});
  first.send({type:'answer',to:p.id,sdp:'v=0\r\n'});assert.equal((await publisher.next('answer')).from,viewerId);
  first.send({type:'ice',to:p.id,candidate:{candidate:'candidate:test',sdpMid:'0',sdpMLineIndex:0}});assert.equal((await publisher.next('ice')).candidate.sdpMLineIndex,0);
  first.send({type:'media-state',to:p.id,connected:true});await delay(30);assert.equal(f.room.status().connectedViewers,1);
  const duplicate=await f.client('publisher',f.room.publisherToken());await duplicate.next('error');
  const viewers=[first];
  for(let i=1;i<6;i++){const c=await f.client('viewer',f.viewerToken());await c.next('ready');await c.next('publisher');await publisher.next('viewer');viewers.push(c);}
  const excess=await f.client('viewer',f.viewerToken());await excess.next('error');
  first.send({type:'offer',to:p.id,sdp:'forbidden'});await delay(50);assert.ok(!publisher.messages.some(m=>m.type==='offer'));
  assert.equal(f.room.status().viewers,6);
  publisher.ws.close();assert.equal((await first.next('left')).peer,p.id);assert.equal(f.room.status().online,false);
  const replacement=await f.client('publisher',f.room.publisherToken());await replacement.next('ready');await first.next('publisher');
  for(let i=0;i<6;i++)await replacement.next('viewer');
  assert.equal(f.room.status().online,true);
});
test('link rotation revokes watchers but leaves publisher, protected routes and settings',async t=>{
  const f=await fixture(t);
  const old=f.viewerToken(),pub=f.room.publisherToken();
  const p=await f.client('publisher',pub);await p.next('ready');
  const v=await f.client('viewer',old);await v.next('ready');await p.next('viewer');
  await f.room.rotate();await v.next('error');assert.notEqual(old,f.viewerToken());assert.equal(f.room.publisherToken(),pub);assert.equal(f.room.status().online,true);
  const rejected=await f.client('viewer',old);await rejected.next('error');
  const stored=JSON.parse(await readFile(f.path,'utf8'));assert.equal(stored.viewerToken,f.viewerToken());
  await f.room.setIce([{urls:'turn:turn.example:3478?transport=udp',username:'test',credential:'secret'}]);
  const fresh=await f.client('viewer',f.viewerToken());assert.equal((await fresh.next('ready')).iceServers[0].username,'test');
  await assert.rejects(f.room.setIce([{urls:'https://invalid'}]));
  for(const [path,origin] of [['/api/state',f.origin],['/ocs/signal','https://evil.test'],['/ocs/signal?foo=1',f.origin],['/ocs/signal',undefined]]){
    const ws=new WebSocket('ws://'+f.host+path,origin?{origin}:{});
    const code=await new Promise(resolve=>{ws.on('unexpected-response',(_,res)=>{res.resume();ws.terminate();resolve(res.statusCode)});ws.on('error',()=>{});});
    assert.equal(code,403);
  }
});
