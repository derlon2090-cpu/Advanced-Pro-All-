// The socket is direct to Realtime. A change only asks the portal to read its
// own state; neither joining nor receiving a message can open a request window.
const hex=/^[a-f0-9]{64}$/;
export function watchSeatUpdates(config,refresh){
  if(!hex.test(config?.topic)||!config.key||!globalThis.WebSocket)return ()=>{};
  const channel='realtime:'+config.topic;
  let socket,heartbeat,timeout,retry,delayed,stopped=false,pending=false,busy=false;
  let attempts=0,ref=0,missed=false,lastCheck=-Infinity,received=false;
  const active=()=>!stopped&&!document.hidden&&navigator.onLine!==false;
  async function check(){
    if(!pending||!active()||busy)return;
    busy=true;pending=false;lastCheck=Date.now();
    try{
      if(await refresh())stop();
    }catch{
      if(!stopped&&attempts<4){pending=true;disconnect();reconnect()}
    }finally{busy=false;if(pending&&socket?.readyState===1)void check()}
  }
  async function message(ws,event){
    if(socket!==ws||stopped)return;
    let msg;
    try{msg=JSON.parse(event.data)}catch{return}
    if(msg.topic==='phoenix'&&msg.event==='phx_reply'){clearTimeout(timeout);return}
    if(msg.topic!==channel)return;
    if(['phx_error','phx_close'].includes(msg.event)){ws.close();return}
    if(msg.event==='phx_reply'){
      if(msg.payload?.status!=='ok'){ws.close();return}
      clearTimeout(timeout);
      // Only reconcile a gap, never on heartbeats or a normal first join.
      if(missed&&!pending){
        const remaining=lastCheck+30000-Date.now();
        clearTimeout(delayed);
        if(remaining>0)delayed=setTimeout(()=>{pending=true;void check()},remaining);
        else pending=true;
      }
      missed=false;
      void check();
      return;
    }
    const nonce=msg.payload?.payload?.nonce;
    if(msg.event!=='broadcast'||msg.payload?.event!=='change'||received||typeof nonce!=='string'||!hex.test(nonce))return;
    const digest=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(nonce));
    const hash=Array.from(new Uint8Array(digest),b=>b.toString(16).padStart(2,'0')).join('');
    if(hash!==config.topic||received||stopped)return;
    clearTimeout(delayed);
    received=true;pending=true;void check();
  }
  function disconnect(){
    clearTimeout(timeout);clearInterval(heartbeat);clearTimeout(retry);
    const old=socket;socket=null;
    if(old){old.onclose=null;old.close()}
  }
  function reconnect(){
    missed=true;
    if(!active()||attempts>=5)return;
    retry=setTimeout(connect,Math.min(30000,1500*2**attempts++));
  }
  function connect(){
    if(!active()||socket||stopped)return;
    clearTimeout(retry);
    let ws;
    try{
      ws=socket=new WebSocket('wss://tfnhetjuteptcopgwtoj.supabase.co/realtime/v1/websocket?vsn=1.0.0&apikey='+encodeURIComponent(config.key));
    }catch{reconnect();return}
    const send=(topic,event,payload)=>{
      if(socket!==ws||ws.readyState!==1)return;
      ws.send(JSON.stringify({topic,event,payload,ref:String(++ref)}));
      clearTimeout(timeout);timeout=setTimeout(()=>ws.close(),10000);
    };
    timeout=setTimeout(()=>ws.close(),12000);
    ws.onopen=()=>{
      if(socket!==ws)return;
      send(channel,'phx_join',{config:{private:false,broadcast:{ack:false,self:false},presence:{enabled:false},postgres_changes:[]}});
      heartbeat=setInterval(()=>send('phoenix','heartbeat',{}),25000);
    };
    ws.onmessage=e=>message(ws,e).catch(()=>{});
    ws.onclose=()=>{if(socket===ws){disconnect();reconnect()}};
  }
  function resume(){
    // Retain a healthy socket across short tab switches. Defer HTTP until visible.
    if(document.hidden&&navigator.onLine!==false&&socket)return;
    if(!active()){missed=true;disconnect();return}
    attempts=0;connect();void check();
  }
  function stop(){
    if(stopped)return;
    stopped=true;clearTimeout(delayed);disconnect();
    document.removeEventListener('visibilitychange',resume);
    window.removeEventListener('online',resume);
    window.removeEventListener('offline',resume);
    window.removeEventListener('pagehide',suspend);
    window.removeEventListener('pageshow',resume);
  }
  document.addEventListener('visibilitychange',resume);
  window.addEventListener('online',resume);
  window.addEventListener('offline',resume);
  function suspend(e){if(e.persisted){missed=true;disconnect()}else stop()}
  window.addEventListener('pagehide',suspend);
  window.addEventListener('pageshow',resume);
  resume();
  return stop;
}
