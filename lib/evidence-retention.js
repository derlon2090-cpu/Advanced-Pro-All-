import {createHash} from 'node:crypto';
import {evidencePhash} from './evidence-hash.js';

const uuid=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const sha=value=>createHash('sha256').update(value).digest('hex');
const post=data=>({method:'POST',body:JSON.stringify(data)});

async function fingerprint(db,id){
  if(!uuid.test(id))return false;
  const response=await db('compensation_requests?select=evidence_image_url,proof_image_data,evidence_image_hash,evidence_image_phash&id=eq.'+id+'&evidence_purged_at=is.null&limit=1');
  if(!response.ok)return false;
  const [row]=await response.json();
  const data=row?.proof_image_data??row?.evidence_image_url;
  // Never fetch a user-supplied URL. Only decode the formats accepted by the portal.
  if(typeof data!=='string'||data.length>7000000||!/^data:image\/(?:png|jpeg|webp);base64,/.test(data))return false;
  const payload=data.slice(data.indexOf(',')+1);
  const bytes=Buffer.from(payload,'base64');
  if(bytes.length>5242880||bytes.toString('base64')!==payload)return false;
  const hash=sha(bytes);
  if(row.evidence_image_hash&&row.evidence_image_hash!==hash)return false;
  const bits=await evidencePhash(bytes);
  if(!bits||(row.evidence_image_phash&&row.evidence_image_phash!==bits))return false;
  const saved=await db('rpc/complete_evidence_hash',post({p_id:id,p_source_sha:sha(data),p_sha:hash,p_dhash:bits}));
  return saved.ok&&(await saved.json())===true;
}

export async function backfillEvidence(request,response,db){
  response.setHeader('Cache-Control','private, no-store');
  const token=request.headers?.['x-proof-job'];
  if(request.method!=='POST'||typeof token!=='string'||!uuid.test(token))return response.status(404).end();
  try{
    const claim=await db('rpc/claim_evidence_hash_job',post({p_token:token}));
    if(!claim.ok)return response.status(503).json({error:'claim_failed'});
    const ids=await claim.json();
    if(!Array.isArray(ids)||ids.length>8)return response.status(404).end();
    let completed=0;
    for(const id of ids)if(await fingerprint(db,id).catch(()=>false))completed++;
    return response.status(completed===ids.length?200:502).json({completed,pending:ids.length-completed});
  }catch{return response.status(503).json({error:'worker_unavailable'})}
}
