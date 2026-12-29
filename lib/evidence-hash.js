import sharp from 'sharp';

// Decode on the server. Bound allocation even for highly compressed uploads.
export async function evidencePhash(bytes) {
  try {
    const decoder=sharp(bytes,{limitInputPixels:16000000,failOn:'error'});
    const info=await decoder.metadata();
    if(!['jpeg','png','webp'].includes(info.format)||info.width<9||info.height<8||info.pages>1)return null;
    const gray=await decoder.rotate().resize(9,8,{fit:'fill'}).removeAlpha().greyscale().raw().toBuffer();
    let bits='';
    for(let i=0;i<72;i++)if(i%9!==8)bits+=Number(gray[i]>gray[i+1]);
    return bits;
  } catch { return null; }
}
