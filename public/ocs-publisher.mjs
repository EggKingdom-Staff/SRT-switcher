const wsUrl = () => location.protocol.replace('http','ws')+'//'+location.host+'/ocs/signal';
const profiles = {
  '720p30': {width:1280,height:720,fps:30,bitrate:2200000},
  '1080p30': {width:1920,height:1080,fps:30,bitrate:4000000},
  '1080p60': {width:1920,height:1080,fps:60,bitrate:6500000},
};
export class CasterPublisher {
  constructor(tokenProvider, onChange) {
    this.tokenProvider=tokenProvider;this.onChange=onChange;this.peers=new Map();
    this.stream=null;this.active=false;this.starting=false;this.generation=0;this.text='停止中';
    this.connection='';this.ws=null;
  }
  update(text=this.text) {
    this.text=text;
    this.onChange({active:this.active,starting:this.starting,text,
      stream:this.stream,audio:!!this.stream?.getAudioTracks().length,
      connected:[...this.peers.values()].filter(p=>p.pc.connectionState==='connected').length});
  }
  async start(quality,includeAudio) {
    if(this.active||this.starting)return;
    if(!navigator.mediaDevices?.getDisplayMedia||typeof RTCPeerConnection==='undefined')throw new Error('画面共有に対応したChromeまたはEdgeでHTTPSサイトを開いてください');
    this.starting=true;const generation=++this.generation;
    this.quality=profiles[quality]||profiles['720p30'];
    this.update('共有するOBSのウィンドウを選択');
    let captured;
    try {
      // Call directly inside the operator's click; the browser requires a fresh capture gesture.
      captured=await navigator.mediaDevices.getDisplayMedia({
        video:{frameRate:{ideal:this.quality.fps,max:this.quality.fps},width:{ideal:this.quality.width,max:this.quality.width},height:{ideal:this.quality.height,max:this.quality.height}},
        audio:includeAudio===true, selfBrowserSurface:'exclude', preferCurrentTab:false, surfaceSwitching:'exclude',
        ...(includeAudio ? {systemAudio:'include',windowAudio:'window'} : {}),
      });
      if(generation!==this.generation){captured.getTracks().forEach(t=>t.stop());return;}
      const video=captured.getVideoTracks()[0];
      if(!video)throw new Error('OBSの映像ウィンドウを選択してください');
      if(video.getSettings().displaySurface==='browser')throw new Error('ブラウザのタブではなく、OBSのPROGRAMプロジェクターウィンドウを選択してください');
      video.contentHint='motion';
      this.stream=captured;
      video.addEventListener('ended',()=>{if(generation===this.generation)this.stop('画面共有が終了しました')},{once:true});
      const {token}=await this.tokenProvider();
      if(generation!==this.generation){captured.getTracks().forEach(t=>t.stop());return;}
      this.token=token;this.active=true;this.starting=false;this.retries=0;
      this.connect(generation);
    }catch(error){
      if(captured)captured.getTracks().forEach(t=>t.stop());
      if(generation===this.generation){this.stop(error.name==='NotAllowedError'?'画面共有がキャンセルされました':error.message);throw error;}
    }finally{if(generation===this.generation){this.starting=false;this.update();}}
  }
  send(ws,data){if(ws===this.ws&&ws.readyState===WebSocket.OPEN)ws.send(JSON.stringify(data));}
  closePeer(id){
    const item=this.peers.get(id);if(!item)return;
    this.peers.delete(id);item.pc.onicecandidate=null;item.pc.onconnectionstatechange=null;item.pc.close();
  }
  closePeers(){for(const id of this.peers.keys())this.closePeer(id);}
  async openPeer(id,ws){
    if(!this.active||ws!==this.ws)return;
    this.closePeer(id);
    const pc=new RTCPeerConnection({iceServers:this.iceServers});
    const item={pc,local:[],remote:[],offered:false,chain:Promise.resolve()};
    this.peers.set(id,item);
    const current=()=>this.active&&ws===this.ws&&this.peers.get(id)===item;
    pc.onicecandidate=e=>{
      if(!current()||!e.candidate)return;
      const msg={type:'ice',to:id,candidate:e.candidate.toJSON()};
      if(item.offered)this.send(ws,msg);else item.local.push(msg);
    };
    pc.onconnectionstatechange=()=>{if(current())this.update('共有中')};
    for(const track of this.stream.getTracks()){
      const sender=pc.addTrack(track,this.stream);
      if(track.kind==='video'){
        try{
          const params=sender.getParameters();
          if(params.encodings?.length){params.encodings[0].maxBitrate=this.quality.bitrate;params.encodings[0].maxFramerate=this.quality.fps;await sender.setParameters(params);}
        }catch{/* browser dependent; capture constraints still bound the resolution and FPS */}
      }
    }
    try{
      const offer=await pc.createOffer();if(!current())return;
      await pc.setLocalDescription(offer);if(!current())return;
      this.send(ws,{type:'offer',to:id,sdp:pc.localDescription.sdp});
      item.offered=true;for(const msg of item.local)this.send(ws,msg);item.local=[];
    }catch(error){if(current()){this.closePeer(id);this.update('視聴接続を準備できませんでした: '+error.message);}}
  }
  async handle(ws,msg){
    if(ws!==this.ws||!this.active)return;
    if(msg.type==='ready'){
      this.iceServers=msg.iceServers||[];this.retries=0;this.update('共有中');return;
    }
    if(msg.type==='error'){this.stop(msg.message);return;}
    if(msg.type==='viewer'||msg.type==='retry'){
      const id=msg.peer||msg.from;
      if(typeof id==='string'){await this.openPeer(id,ws);if(this.active&&ws===this.ws)this.update('共有中');}
      return;
    }
    if(msg.type==='left'){this.closePeer(msg.peer);this.update('共有中');return;}
    const item=this.peers.get(msg.from);if(!item)return;
    item.chain=item.chain.then(async()=>{
      if(this.peers.get(msg.from)!==item||ws!==this.ws||!this.active)return;
      if(msg.type==='answer'){
        await item.pc.setRemoteDescription({type:'answer',sdp:msg.sdp});
        if(this.peers.get(msg.from)!==item)return;
        for(const c of item.remote){try{await item.pc.addIceCandidate(c)}catch{}}
        item.remote=[];
      }else if(msg.type==='ice'){
        if(item.pc.remoteDescription){try{await item.pc.addIceCandidate(msg.candidate)}catch{}}
        else if(item.remote.length<128)item.remote.push(msg.candidate);
      }
    }).catch(error=>{
      if(this.peers.get(msg.from)===item&&ws===this.ws&&this.active)this.update('映像接続の準備でエラー: '+error.message);
    });
  }
  connect(generation){
    if(!this.active||generation!==this.generation)return;
    this.closePeers();this.update('視聴リンクに接続中');
    const ws=this.ws=new WebSocket(wsUrl());
    ws.onopen=()=>this.send(ws,{role:'publisher',token:this.token});
    // Keep each viewer independent: one stalled ICE negotiation must not delay
    // another viewer or the publisher's disconnect and credential messages.
    ws.onmessage=e=>{
      try{this.handle(ws,JSON.parse(e.data)).catch(error=>{
        if(ws===this.ws&&this.active)this.update('映像接続の準備でエラー: '+error.message);
      });}catch(error){if(ws===this.ws&&this.active)this.update('接続応答エラー: '+error.message);}
    };
    ws.onerror=()=>{if(ws===this.ws&&this.active)this.update('接続先を確認中')};
    ws.onclose=()=>{
      if(ws!==this.ws||!this.active||generation!==this.generation)return;
      this.closePeers();const delay=Math.min(15000,1500*2**Math.min(this.retries++,4));this.update('接続が切れました。再接続中');
      this.retry=setTimeout(()=>this.connect(generation),delay);
    };
  }
  stop(text='停止中'){
    ++this.generation;clearTimeout(this.retry);
    this.active=false;this.starting=false;this.closePeers();
    const ws=this.ws;this.ws=null;if(ws)ws.close();
    const stream=this.stream;this.stream=null;if(stream)stream.getTracks().forEach(t=>t.stop());
    this.token=null;this.update(text);
  }
}
