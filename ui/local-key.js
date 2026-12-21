async function localKey(input){
  const value=input.toUpperCase().replace(/\s+/g,'').replace(/=+$/,'');
  if(!/^[A-Z2-7]{16,128}$/.test(value)||![0,2,4,5,7].includes(value.length%8))throw Error('أدخل مفتاح إعداد Base32 صالحًا');
  const bits=Array.from(value,c=>'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(c).toString(2).padStart(5,'0')).join('');
  const bytes=Uint8Array.from(bits.match(/.{8}/g),s=>parseInt(s,2));
  const key=await crypto.subtle.importKey('raw',bytes,{name:'HMAC',hash:'SHA-1'},false,['sign']);
  return async()=>{
    const message=new DataView(new ArrayBuffer(8)),now=syncedTime();
    message.setBigUint64(0,BigInt(Math.floor(now/30000)));
    const hash=new DataView(await crypto.subtle.sign('HMAC',key,message.buffer));
    const code=(hash.getUint32(hash.getUint8(19)&15)&0x7fffffff)%1000000;
    return {code:String(code).padStart(6,'0'),expires_at:now+30000-now%30000};
  };
}
