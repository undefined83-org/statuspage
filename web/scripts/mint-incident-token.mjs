// Local operator CLI. Like status-admin token create, prints the plaintext once.
import { parseArgs } from 'node:util';
import { createPool,tx } from '../../core/src/db.ts';
import { create } from '../../core/src/api_token.ts';
const {values}=parseArgs({options:{name:{type:'string'},page:{type:'string'},'created-by':{type:'string'},'agent-id':{type:'string'},'agent-name':{type:'string'},expires:{type:'string'}}});
if(!values.name||!values['created-by']||!values.page||!/^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i.test(values.page)||Boolean(values['agent-id'])!==Boolean(values['agent-name'])){
 console.error('Usage: mint-incident-token --name NAME --page UUID --created-by OPERATOR [--agent-id ID --agent-name NAME] [--expires RFC3339]');process.exit(1);
}
const expires=values.expires?new Date(values.expires):null;
if(expires&&!Number.isFinite(+expires)){console.error('Invalid expiry');process.exit(1);}
const pool=createPool();
try{
 const minted=await tx(pool,async db=>{
  const result=await create(db,values.name,'incident:write',values.page,values['created-by'],expires);
  if(values['agent-id'])await db.query('UPDATE api_tokens SET reporter=$2 WHERE id=$1',[result.row.id,JSON.stringify({agentId:values['agent-id'],name:values['agent-name']})]);
  return result;
 });
 console.log(minted.token);
}finally{await pool.end();}
