// JSON numbers used as Kener IDs are signed i64 in Rust. Preserve large IDs
// rather than letting JSON.parse round them before idempotency-key generation.
export type Int64 = number | bigint;
const duplicates = new WeakMap<object,Set<string>>();
const numericSources = new WeakMap<object,Map<string,string>>();
export function parse_json(text: string): unknown {
  // Let V8 produce syntax diagnostics, then retain the integer lexemes and
  // duplicate-field metadata that Serde's typed decoders would otherwise see.
  JSON.parse(text);
  let cursor=0;
  const space=()=>{while(/[ \t\r\n]/.test(text[cursor]??'') && cursor<text.length)cursor++;};
  const string=():string=>{
    const start=cursor++;
    while(cursor<text.length) {const c=text[cursor++];if(c==='\\')cursor++;else if(c==='"')break;}
    return JSON.parse(text.slice(start,cursor)) as string;
  };
  const value=(depth:number,parent?:object,key?:string):unknown=>{
    space();
    const c=text[cursor];
    if(c==='"')return string();
    if(c==='{'||c==='[') {
      if(depth>=128)throw Error('recursion limit exceeded');
      cursor++;space();
      if(c==='[') {
        const out:unknown[]=[];
        while(text[cursor]!==']'){out.push(value(depth+1));space();if(text[cursor]===','){cursor++;space();}else break;}
        cursor++;return out;
      }
      const out:Record<string,unknown>={},seen=new Set<string>(),repeated=new Set<string>();
      while(text[cursor]!=='}') {
        const field=string();space();cursor++;
        const child=value(depth+1,out,field);
        if(seen.has(field))repeated.add(field);seen.add(field);
        Object.defineProperty(out,field,{value:child,writable:true,enumerable:true,configurable:true});
        space();if(text[cursor]===','){cursor++;space();}else break;
      }
      cursor++;duplicates.set(out,repeated);return out;
    }
    for(const [literal,result] of [['true',true],['false',false],['null',null]] as const) {
      if(text.startsWith(literal,cursor)){cursor+=literal.length;return result;}
    }
    const raw=/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(text.slice(cursor))![0];
    cursor+=raw.length;
    if(parent&&key!==undefined) {
      if(!numericSources.has(parent))numericSources.set(parent,new Map());
      numericSources.get(parent)!.set(key,raw);
    }
    const n=Number(raw);if(!Number.isFinite(n))throw Error('number out of range');
    return /^-?\d+$/.test(raw)&&!Number.isSafeInteger(n)?BigInt(raw):n;
  };
  return value(0);
}
export function assert_field(obj:Record<string,unknown>,key:string):void {
  if(duplicates.get(obj)?.has(key))throw Error(`duplicate field \`${key}\``);
}
export function rust_trim(value:string):string {return value.replace(/^\p{White_Space}+|\p{White_Space}+$/gu,'');}
export function json_encode(value: unknown): string {
  if(typeof value==='bigint')return value.toString();
  if(value instanceof Date)return JSON.stringify(value.toISOString());
  if(Array.isArray(value))return `[${value.map(v=>v===undefined?'null':json_encode(v)).join(',')}]`;
  if(value!==null&&typeof value==='object')return `{${Object.entries(value).filter(([,v])=>v!==undefined).map(([k,v])=>`${JSON.stringify(k)}:${json_encode(v)}`).join(',')}}`;
  return JSON.stringify(value)??'null';
}
export function object(value:unknown):Record<string,unknown> {
  if(value===null||typeof value!=='object'||Array.isArray(value))throw Error('invalid type: expected a map');return value as Record<string,unknown>;
}
export function text_field(obj:Record<string,unknown>,key:string,optional=false):string|null {
  assert_field(obj,key);
  const value=obj[key];if(optional&&(value===undefined||value===null))return null;
  if(value===undefined)throw Error(`missing field \`${key}\``);
  if(typeof value!=='string')throw Error(`invalid type for \`${key}\`: expected a string`);return value;
}
export function int_field(obj:Record<string,unknown>,key:string,min:bigint,max:bigint,optional=false):Int64|null {
  assert_field(obj,key);
  const value=obj[key];if(optional&&(value===undefined||value===null))return null;
  if(value===undefined)throw Error(`missing field \`${key}\``);
  if((typeof value!=='number'||!Number.isSafeInteger(value))&&typeof value!=='bigint')throw Error(`invalid type for \`${key}\`: expected an integer`);
  const source=numericSources.get(obj)?.get(key);
  if(source&&!/^-?\d+$/.test(source))throw Error(`invalid type for \`${key}\`: expected an integer`);
  const n=BigInt(value as Int64);if(n<min||n>max)throw Error(`integer out of range for \`${key}\``);return value as Int64;
}
export const I64_MIN=-(1n<<63n),I64_MAX=(1n<<63n)-1n;
export function array_field(obj:Record<string,unknown>,key:string,default_empty=false):unknown[] {
  assert_field(obj,key);
  const value=obj[key];if(value===undefined&&default_empty)return [];
  if(value===undefined)throw Error(`missing field \`${key}\``);
  if(!Array.isArray(value))throw Error(`invalid type for \`${key}\`: expected a sequence`);return value;
}
// time's default Serde representation is a nine-element tuple (the Rust
// workspace does not enable time/serde-human-readable). Keep import audit JSON.
export function serde_datetime(date:Date):number[] {
  const start=new Date(+date);start.setUTCFullYear(date.getUTCFullYear(),0,1);start.setUTCHours(0,0,0,0);
  const ordinal=Math.floor((+date-+start)/86400000)+1;
  return [date.getUTCFullYear(),ordinal,date.getUTCHours(),date.getUTCMinutes(),date.getUTCSeconds(),date.getUTCMilliseconds()*1_000_000,0,0,0];
}
