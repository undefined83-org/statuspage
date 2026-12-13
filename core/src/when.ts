// RFC 3339 and bare-date parsing shared by the status-admin CLI and the admin API
// (status-page#32), so both accept exactly the same expiry input.
export function parse_rfc3339(s:string):Date {
  const match=/^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?([Zz]|([+-])(\d{2}):(\d{2}))$/.exec(s);
  if(!match||match[0]!==s)throw Error('not RFC3339');
  const [,y,m,day,h,min,sec,,offset,,oh,om]=match;
  if(Number(m)<1||Number(m)>12||Number(day)<1||Number(h)>23||Number(min)>59||Number(sec)>60||Number(oh??0)>23||Number(om??0)>59)throw Error('not RFC3339');
  const check=new Date(`${y}-${m}-${day}T00:00:00Z`);
  if(check.getUTCDate()!==Number(day))throw Error('not RFC3339');
  let normalized=s.replace('t','T').replace(/z$/,'Z');
  if(Number(sec)===60)normalized=normalized.replace(/:(60)(?:\.\d+)?([Zz]|[+-]\d{2}:\d{2})$/,':59.999$2');
  const date=new Date(normalized);
  if(!Number.isFinite(+date)||!offset)throw Error('not RFC3339');
  return date;
}
export function parse_when(s:string):Date {
  try{return parse_rfc3339(s);}catch{ /* try the bare UTC date */ }
  if(/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    const parsed=new Date(`${s}T00:00:00Z`);
    if(Number.isFinite(+parsed)&&parsed.toISOString().slice(0,10)===s)return parsed;
  }
  throw Error(`--expires '${s}' is not RFC3339 or YYYY-MM-DD`);
}
