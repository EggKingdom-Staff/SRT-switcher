import { WebSocketServer, WebSocket } from 'ws';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { readFile, mkdir, writeFile, rename } from 'node:fs/promises';
import { dirname } from 'node:path';

const MAX_VIEWERS = 6;
const MAX_CONNECTIONS = 40;
const MAX_MESSAGE = 131072;
const makeToken = () => randomBytes(32).toString('base64url');
const validToken = value => typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value);
const sameToken = (a,b) => validToken(a) && validToken(b) && timingSafeEqual(Buffer.from(a),Buffer.from(b));
const initial = () => ({ publisherToken: makeToken(), viewerToken: makeToken(), iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] });

function validateIce(value) {
  if (!Array.isArray(value) || value.length > 8) throw new Error('ICEサーバーは8件までです');
  return value.map(entry => {
    if (!entry || typeof entry.urls !== 'string' || !/^(?:stun|stuns|turn|turns):[^\s\u0000-\u001f]{1,512}$/i.test(entry.urls)) throw new Error('ICEサーバーのURLを確認してください');
    if (entry.username !== undefined && (typeof entry.username !== 'string' || entry.username.length > 512)) throw new Error('TURNユーザー名を確認してください');
    if (entry.credential !== undefined && (typeof entry.credential !== 'string' || entry.credential.length > 1024)) throw new Error('TURNパスワードを確認してください');
    return { urls:entry.urls, ...(entry.username !== undefined ? {username:entry.username}:{}), ...(entry.credential !== undefined ? {credential:entry.credential}:{}) };
  });
}
async function save(path, value) {
  await mkdir(dirname(path), {recursive:true});
  const temporary = path + '.tmp';
  await writeFile(temporary,JSON.stringify(value,null,2),{mode:0o600});
  await rename(temporary,path);
}
function send(ws, data) {
  if (ws.readyState !== WebSocket.OPEN) return;
  if (ws.bufferedAmount > MAX_MESSAGE * 4) { ws.terminate(); return; }
  ws.send(JSON.stringify(data),error=>{if(error)ws.terminate()});
}
function reject(ws,message) {
  send(ws,{type:'error',message});
  ws.close(1008,'rejected');
}
function rejectUpgrade(socket,status='403 Forbidden') {
  socket.end('HTTP/1.1 '+status+'\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
}

export class CasterRoom {
  constructor(path,config,publicUrl,allowedOrigins) {
    this.path=path;this.config=config;this.publicUrl=publicUrl;this.allowedOrigins=allowedOrigins;
    this.peers=new Map();
    this.wss=new WebSocketServer({noServer:true,maxPayload:MAX_MESSAGE,perMessageDeflate:false});
    this.wss.on('connection',ws=>this.accept(ws));
    const interval=setInterval(()=>{
      for (const ws of this.wss.clients) {
        if (!ws.alive) {ws.terminate();continue;}
        ws.alive=false;
        if(ws.readyState===WebSocket.OPEN)ws.ping();
      }
    },25000);
    interval.unref();
    this.wss.on('close',()=>clearInterval(interval));
  }
  static async open(path,publicUrl,allowedOrigins) {
    let config;
    try {
      config=JSON.parse(await readFile(path,'utf8'));
      if(!validToken(config.publisherToken)||!validToken(config.viewerToken))throw new Error('OCS設定の認証情報が無効です');
      config.iceServers=validateIce(config.iceServers);
    } catch(error) {
      if(error.code!=='ENOENT')throw error;
      config=initial();await save(path,config);
    }
    return new CasterRoom(path,config,publicUrl,allowedOrigins);
  }
  active(role) { return [...this.peers.values()].filter(p=>p.role===role&&p.ws.readyState===WebSocket.OPEN); }
  status() {
    const viewers=this.active('viewer');
    return {online:!!this.active('publisher').length,viewers:viewers.length,connectedViewers:viewers.filter(p=>p.connected).length,maxViewers:MAX_VIEWERS,publicUrl:this.publicUrl};
  }
  settings() {
    return {watchUrl:this.publicUrl+'/ocs/watch#'+this.config.viewerToken,iceServers:structuredClone(this.config.iceServers)};
  }
  publisherToken() { return this.config.publisherToken; }
  async rotate() {
    const next={...this.config,viewerToken:makeToken()};
    await save(this.path,next);this.config=next;
    for(const p of this.active('viewer'))reject(p.ws,'視聴リンクが更新されました。運営から新しいリンクを受け取ってください');
  }
  async setIce(value) {
    const next={...this.config,iceServers:validateIce(value)};
    await save(this.path,next);this.config=next;
  }
  attach(server) {
    server.on('upgrade',(request,socket,head)=>{
      const expected=this.allowedOrigins.get(request.headers.host);
      if(request.url!=='/ocs/signal'||!expected||request.headers.origin!==expected)return rejectUpgrade(socket);
      if(this.wss.clients.size>=MAX_CONNECTIONS)return rejectUpgrade(socket,'503 Service Unavailable');
      try{this.wss.handleUpgrade(request,socket,head,ws=>this.wss.emit('connection',ws));}
      catch{socket.destroy();}
    });
  }
  accept(ws) {
    ws.alive=true;
    ws.on('pong',()=>{ws.alive=true});
    ws.on('error',()=>ws.terminate());
    let peer;
    let rateStart=Date.now(),messages=0;
    const timer=setTimeout(()=>{if(!peer)reject(ws,'視聴認証がタイムアウトしました')},10000);
    timer.unref();
    ws.once('close',()=>{
      clearTimeout(timer);
      if(!peer||!this.peers.delete(peer.id))return;
      for(const other of this.peers.values())if(other.role!==peer.role){
        if(peer.role==='publisher')other.connected=false;
        send(other.ws,{type:'left',peer:peer.id});
      }
    });
    ws.on('message',(raw,binary)=>{
      if(binary)return reject(ws,'信号形式が無効です');
      if(Date.now()-rateStart>10000){rateStart=Date.now();messages=0;}
      if(++messages>500)return reject(ws,'信号送信の上限です');
      let msg;
      try{msg=JSON.parse(raw.toString('utf8'));}catch{return reject(ws,'信号形式が無効です')}
      if(!msg||typeof msg!=='object'||Array.isArray(msg))return reject(ws,'信号形式が無効です');
      if(!peer){
        if(!['publisher','viewer'].includes(msg.role)||!sameToken(msg.token,msg.role==='publisher'?this.config.publisherToken:this.config.viewerToken))return reject(ws,'視聴リンクまたは配信認証が無効です');
        if(this.active(msg.role).length>=(msg.role==='publisher'?1:MAX_VIEWERS))return reject(ws,msg.role==='publisher'?'すでに別の配信PCが共有中です':'視聴人数の上限です');
        peer={id:randomBytes(16).toString('hex'),role:msg.role,ws,connected:false};
        this.peers.set(peer.id,peer);clearTimeout(timer);
        send(ws,{type:'ready',id:peer.id,online:!!this.active('publisher').length,iceServers:this.config.iceServers});
        if(peer.role==='publisher'){
          for(const viewer of this.active('viewer')){viewer.connected=false;send(viewer.ws,{type:'publisher',peer:peer.id});send(ws,{type:'viewer',peer:viewer.id});}
        }else{
          for(const publisher of this.active('publisher')){send(ws,{type:'publisher',peer:publisher.id});send(publisher.ws,{type:'viewer',peer:peer.id});}
        }
        return;
      }
      if(msg.type==='ping')return send(ws,{type:'pong'});
      if(peer.role==='viewer' && msg.type==='media-state'){
        const publisher=this.peers.get(msg.to);
        if(publisher?.role==='publisher'&&publisher.ws.readyState===WebSocket.OPEN)peer.connected=msg.connected===true;
        return;
      }
      if(!['offer','answer','ice','retry'].includes(msg.type))return;
      if(msg.type==='offer'&&peer.role!=='publisher')return;
      if(['answer','retry'].includes(msg.type)&&peer.role!=='viewer')return;
      const target=this.peers.get(msg.to);
      if(!target||target.role===peer.role||target.ws.readyState!==WebSocket.OPEN)return;
      const out={type:msg.type,from:peer.id};
      if(msg.type==='offer'||msg.type==='answer'){
        if(typeof msg.sdp!=='string'||msg.sdp.length>MAX_MESSAGE-2048)return;
        out.sdp=msg.sdp;
        if(msg.type==='offer')target.connected=false;
      }else if(msg.type==='ice'){
        const c=msg.candidate;
        if(!c||typeof c!=='object'||typeof c.candidate!=='string'||c.candidate.length>8192)return;
        out.candidate={candidate:c.candidate,sdpMid:typeof c.sdpMid==='string'?c.sdpMid.slice(0,256):null,sdpMLineIndex:Number.isInteger(c.sdpMLineIndex)?c.sdpMLineIndex:null,...(typeof c.usernameFragment==='string'?{usernameFragment:c.usernameFragment.slice(0,256)}:{})};
      }
      send(target.ws,out);
    });
  }
  close(){for(const ws of this.wss.clients)ws.terminate();this.wss.close();}
}
