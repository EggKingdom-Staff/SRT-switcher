const el=id=>document.getElementById(id);
const video=el('video');
const token=location.hash.slice(1);
let ws, peer, publisher, iceServers=[], retryTimer, handshakeTimer, disconnectTimer, failures=0, stopped=false, blocked=false, generation=0;
function status(text,live=false){
  el('status').textContent=text;el('status').classList.toggle('live',live);
  el('waiting').hidden=live;el('waiting').textContent=text;
}
function send(socket,data){if(socket===ws&&socket.readyState===WebSocket.OPEN)socket.send(JSON.stringify(data))}
function clearPeer(){
  clearTimeout(handshakeTimer);clearTimeout(disconnectTimer);
  if(peer){peer.onconnectionstatechange=null;peer.onicecandidate=null;peer.ontrack=null;peer.close();peer=null;}
  video.srcObject=null;el('audio').disabled=true;
}
function reconnect(){
  if(stopped||blocked||retryTimer)return;
  const delay=Math.min(15000,1500*2**Math.min(failures++,4));
  status('接続待ち / '+Math.round(delay/1000)+'秒後に再接続');
  retryTimer=setTimeout(()=>{retryTimer=null;connect()},delay);
}
function requestRetry(socket,pc,reason){
  if(socket!==ws||pc!==peer)return;
  send(socket,{type:'media-state',to:publisher,connected:false});
  clearPeer();status(reason+' / 再接続中');
  send(socket,{type:'retry',to:publisher});
  handshakeTimer=setTimeout(()=>{if(socket===ws&&!peer)socket.close()},12000);
}
async function acceptOffer(socket,msg){
  clearPeer();publisher=msg.from;status('映像接続を確立中');
  const pc=peer=new RTCPeerConnection({iceServers});
  const current=()=>socket===ws&&peer===pc;
  const stream=new MediaStream();
  const local=[];let answered=false;
  pc.onicecandidate=e=>{
    if(!current()||!e.candidate)return;
    const message={type:'ice',to:publisher,candidate:e.candidate.toJSON()};
    if(answered)send(socket,message);else local.push(message);
  };
  pc.ontrack=e=>{
    if(!current())return;
    if(!stream.getTracks().includes(e.track))stream.addTrack(e.track);
    video.srcObject=stream;el('audio').disabled=!stream.getAudioTracks().length;
    video.play().catch(()=>{if(current())status('映像を再生するには画面をクリックしてください');});
  };
  pc.onconnectionstatechange=()=>{
    if(!current())return;
    const state=pc.connectionState;
    if(state==='connected'){
      clearTimeout(handshakeTimer);clearTimeout(disconnectTimer);failures=0;
      send(socket,{type:'media-state',to:publisher,connected:true});
      status('LIVE / 接続済み',true);
    }else if(state==='failed')requestRetry(socket,pc,'映像接続に失敗（ICE/TURNを確認）');
    else if(state==='disconnected'){
      status('映像接続を回復中');clearTimeout(disconnectTimer);
      disconnectTimer=setTimeout(()=>{if(current()&&pc.connectionState!=='connected')requestRetry(socket,pc,'映像接続が切れました')},8000);
    }
  };
  handshakeTimer=setTimeout(()=>{if(current()&&pc.connectionState!=='connected')requestRetry(socket,pc,'映像接続待ちタイムアウト')},30000);
  await pc.setRemoteDescription({type:'offer',sdp:msg.sdp});if(!current())return;
  const answer=await pc.createAnswer();if(!current())return;
  await pc.setLocalDescription(answer);if(!current())return;
  send(socket,{type:'answer',to:publisher,sdp:pc.localDescription.sdp});answered=true;
  for(const message of local)send(socket,message);
}
function connect(){
  if(stopped||blocked)return;
  clearTimeout(retryTimer);retryTimer=null;clearPeer();
  const old=ws;ws=null;if(old)old.close();
  const currentGeneration=++generation;
  const socket=ws=new WebSocket(location.protocol.replace('http','ws')+'//'+location.host+'/ocs/signal');
  status('接続受付に接続中');
  let chain=Promise.resolve();
  socket.onopen=()=>send(socket,{role:'viewer',token});
  socket.onmessage=e=>{
    if(ws!==socket||currentGeneration!==generation)return;
    let msg;
    try{msg=JSON.parse(e.data);}catch{socket.close();return;}
    // Stop/revoke notifications must not sit behind an outstanding SDP/ICE await.
    if(msg.type==='error'){blocked=true;status(msg.message);clearPeer();socket.close();return;}
    if(msg.type==='ready'){iceServers=msg.iceServers||[];failures=0;status(msg.online?'配信映像の接続待ち':'運営の画面共有開始を待っています');return;}
    if(msg.type==='publisher'){
      if(publisher!==msg.peer){clearPeer();publisher=msg.peer;}
      status('配信映像の接続待ち');return;
    }
    if(msg.type==='left'&&(!publisher||msg.peer===publisher)){clearPeer();publisher=null;status('配信が停止しています。再開を待っています');return;}
    if(msg.type==='offer'){
      const negotiation=acceptOffer(socket,msg);
      const pc=peer;
      chain=negotiation.catch(error=>{if(ws===socket&&pc===peer&&!blocked){status('映像接続エラー: '+error.message);socket.close();}});
      return;
    }
    if(msg.type==='ice'&&msg.from===publisher&&peer){
      const pc=peer;
      chain=chain.then(async()=>{if(ws===socket&&pc===peer){try{await pc.addIceCandidate(msg.candidate)}catch{}}});
    }
  };
  socket.onerror=()=>{if(ws===socket&&!blocked)status('接続受付に到達できません')};
  socket.onclose=()=>{if(ws===socket){clearPeer();publisher=null;reconnect()}};
}
el('audio').addEventListener('click',async()=>{video.muted=!video.muted;el('audio').textContent=video.muted?'音声 ON':'音声 OFF';try{await video.play()}catch{}});
el('volume').addEventListener('input',()=>{video.volume=Number(el('volume').value)});
el('fullscreen').addEventListener('click',async()=>{try{if(document.fullscreenElement)await document.exitFullscreen();else await el('screen').requestFullscreen()}catch{status('全画面表示が利用できません')}});
video.addEventListener('click',()=>video.play().catch(()=>{}));
el('retry').addEventListener('click',()=>{blocked=false;failures=0;connect()});
window.addEventListener('beforeunload',()=>{stopped=true;clearTimeout(retryTimer);clearPeer();if(ws)ws.close()});
if(!/^[A-Za-z0-9_-]{43}$/.test(token)){blocked=true;status('視聴リンクが不完全です。運営から正しいリンクを受け取ってください');el('retry').disabled=true;}
else if(typeof RTCPeerConnection==='undefined'){blocked=true;status('WebRTC対応ブラウザで開いてください');el('retry').disabled=true;}
else connect();
