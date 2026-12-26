import type {ContaboAssertion} from './contabo_status.ts';
export type ProbeStatus='operational'|'degraded'|'major_outage';
export const ProbeStatus={Operational:'operational',Degraded:'degraded',MajorOutage:'major_outage'} as const;
export type HttpAssertion =
  | {kind:'body_contains';value:string;on_mismatch:ProbeStatus}
  | {kind:'json_equals';path:string[];value:string;on_mismatch:ProbeStatus;on_invalid:ProbeStatus}
  | {kind:'json_string_status';path:string[];statuses:Record<string,ProbeStatus>;on_unknown:ProbeStatus;on_invalid:ProbeStatus}
  | ContaboAssertion;
export function parse_http_assertion(value: unknown): HttpAssertion {
  if(typeof value!=='object'||value===null||Array.isArray(value))throw Error('invalid type: expected internally tagged enum HttpAssertion');
  const obj=value as Record<string,unknown>,kind=obj.kind;
  if(!['body_contains','json_equals','json_string_status','contabo_status_page'].includes(kind as string))throw Error(`unknown variant \`${kind}\`, expected one of \`body_contains\`, \`json_equals\`, \`json_string_status\`, \`contabo_status_page\``);
  const fields=kind==='contabo_status_page'?['kind','region_terms','other_region_terms','recent_hours','on_invalid']:kind==='body_contains'?['kind','value','on_mismatch']:kind==='json_equals'?['kind','path','value','on_mismatch','on_invalid']:['kind','path','statuses','on_unknown','on_invalid'];
  for(const key of Object.keys(obj))if(!fields.includes(key))throw Error(`unknown field \`${key}\``);
  const status=(key:string,fallback:ProbeStatus):ProbeStatus=>{
    if(obj[key]===undefined)return fallback;
    if(!['operational','degraded','major_outage'].includes(obj[key] as string))throw Error(`invalid probe status '${obj[key]}'`);
    return obj[key] as ProbeStatus;
  };
  if(kind==='contabo_status_page') {
    const terms=(key:string):string[]=>{
      const v=obj[key];
      if(!Array.isArray(v)||!v.length||!v.every(t=>typeof t==='string'&&t.trim()!==''))throw Error(`${key} must be a non-empty array of non-empty strings`);
      return v as string[];
    };
    const recent_hours=obj.recent_hours===undefined?24:obj.recent_hours;
    if(typeof recent_hours!=='number'||!Number.isFinite(recent_hours)||recent_hours<=0||recent_hours>720)throw Error('recent_hours must be a number in (0, 720]');
    const on_invalid=status('on_invalid','degraded');
    // Down is reserved for a page that could not be fetched.
    if(on_invalid==='major_outage')throw Error('contabo_status_page on_invalid must be operational or degraded');
    return {kind,region_terms:terms('region_terms'),other_region_terms:terms('other_region_terms'),recent_hours,on_invalid};
  }
  if(kind!=='json_string_status' && typeof obj.value!=='string')throw Error('value must be a string');
  if(kind==='body_contains') {
    const on_mismatch=status('on_mismatch','major_outage');
    if(obj.value==='')throw Error('body_contains value must not be empty');
    return {kind,value:obj.value as string,on_mismatch};
  }
  if(!Array.isArray(obj.path)||!obj.path.every(s=>typeof s==='string'))throw Error('path must be an array of strings');
  const on_invalid=status('on_invalid','major_outage');
  if(kind==='json_equals') {
    const on_mismatch=status('on_mismatch','major_outage');
    if(!obj.path.length||obj.path.some(s=>s===''))throw Error('JSON assertion path must contain non-empty segments');
    return {kind,path:obj.path,value:obj.value as string,on_mismatch,on_invalid};
  }
  if(typeof obj.statuses!=='object'||obj.statuses===null||Array.isArray(obj.statuses))throw Error('statuses must be a map');
  const statuses=obj.statuses as Record<string,ProbeStatus>;
  if(Object.values(statuses).some(s=>!['operational','degraded','major_outage'].includes(s)))throw Error('invalid probe status');
  const on_unknown=status('on_unknown','degraded');
  if(!obj.path.length||obj.path.some(s=>s===''))throw Error('JSON assertion path must contain non-empty segments');
  if(!Object.keys(statuses).length)throw Error('json_string_status statuses must not be empty');
  return {kind:'json_string_status',path:obj.path,statuses,on_unknown,on_invalid};
}
export const HttpAssertion={parse:parse_http_assertion};
