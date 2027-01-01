// Broadcast is only a hint. Only the authenticated API can confirm a change.
export function watchAdminChanges({read,apply,active,expired}) {
  let socket,channel,heartbeat,deadline,retry,attempts=0,ref=0;
  let stopped=false,paused=false,running=false,pending=false,timer,last=-Infinity,controller;
  const visible=()=>!stopped&&!paused&&!document.hidden&&navigator.onLine!==false&&active();
  function disconnect(){
    clearInterval(heartbeat);clearTimeout(deadline);clearTimeout(retry);retry=null;
    const ws=socket;socket=null;
    if(ws){ws.onclose=null;ws.close()}
  }
  function connect(){
    if(!visible()||socket||retry||!channel||!globalThis.WebSocket)return;
    const topic='realtime:'+channel.topic;
    let ws,joined=false;
    const reconnect=()=>{
      disconnect();
      if(visible())retry=setTimeout(()=>{retry=null;connect()},Math.min(60000,2000*2**attempts++));
    };
    try{
      ws=socket=new WebSocket('wss://tfnhetjuteptcopgwtoj.supabase.co/realtime/v1/websocket?vsn=1.0.0&apikey='+encodeURIComponent(channel.key));
    }catch{reconnect();return}
    function send(topic,event,payload){
      if(socket!==ws||ws.readyState!==1)return;
      ws.send(JSON.stringify({topic,event,payload,ref:String(++ref)}));
      clearTimeout(deadline);deadline=setTimeout(()=>ws.close(),10000);
    }
    deadline=setTimeout(()=>ws.close(),12000);
    ws.onopen=()=>send(topic,'phx_join',{config:{private:false,broadcast:{ack:false,self:false},presence:{enabled:false},postgres_changes:[]}});
    ws.onclose=()=>{if(socket===ws)reconnect()};
    ws.onmessage=e=>{
      if(socket!==ws)return;
      let m;
      try{m=JSON.parse(e.data)}catch{return}
      if(m?.topic==='phoenix'&&m.event==='phx_reply'){clearTimeout(deadline);return}
      if(m?.topic!==topic)return;
      if(m.event==='phx_close'||m.event==='phx_error'){ws.close();return}
      if(m.event==='phx_reply'&&!joined){
        if(m.payload?.status!=='ok'){ws.close();return}
        clearTimeout(deadline);joined=true;attempts=0;
        heartbeat=setInterval(()=>send('phoenix','heartbeat',{}),25000);
        hint(); // reconcile changes between the snapshot and subscription
      }
      if(joined&&m.event==='broadcast'&&m.payload?.event==='change')hint();
    };
  }
  function hint(){
    if(!visible())return;
    pending=true;
    if(!running&&!timer)timer=setTimeout(check,Math.max(400,last+1500-Date.now()));
  }
  async function check(){
    clearTimeout(timer);timer=null;
    if(!visible())return;
    if(running){pending=true;return}
    running=true;pending=false;last=Date.now();
    controller=new AbortController();
    try{
      const data=await read(controller.signal);
      if(!visible()||controller.signal.aborted)return;
      if(channel?.topic!==data.broadcast?.topic||channel?.key!==data.broadcast?.key){
        disconnect();channel=data.broadcast;attempts=0;
      }
      connect();
      apply(data);
    }catch(error){
      if(error.status===401||error.status===403){stop();expired()}
      // Transient failures keep the previous markers for the next check.
    }finally{
      running=false;controller=null;
      if(pending)hint();
    }
  }
  function pause(){
    clearTimeout(timer);timer=null;pending=false;
    controller?.abort();disconnect();
  }
  function resume(){
    if(!visible()){pause();return}
    connect();void check();
  }
  function hide(){paused=true;pause()}
  function show(e){if(e.persisted){paused=false;resume()}}
  const listeners=[[document,'visibilitychange',resume],[window,'offline',pause],[window,'online',resume],
    [window,'pagehide',hide],[window,'pageshow',show]];
  function stop(){
    stopped=true;pause();clearInterval(interval);
    for(const [target,event,fn] of listeners)target.removeEventListener(event,fn);
  }
  for(const [target,event,fn] of listeners)target.addEventListener(event,fn);
  const interval=setInterval(()=>{if(visible())void check();else pause()},30000);
  void check();
  return {hint,stop};
}
