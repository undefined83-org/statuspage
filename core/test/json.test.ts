import {it,expect} from 'vitest';
import {parse_json,json_encode,serde_datetime} from '../src/json.ts';
it('i64 JSON decoding and encoding never round integer identity',()=>{
 const raw='{"id":9223372036854775807,"negative":-9223372036854775808,"safe":101,"text":"9007199254740993"}';
 expect(json_encode(parse_json(raw))).toBe(raw);expect(parse_json(raw)).toEqual({id:9223372036854775807n,negative:-9223372036854775808n,safe:101,text:'9007199254740993'});
});
it('import timestamps keep the Rust time crate tuple representation',()=>{expect(serde_datetime(new Date('2026-10-01T12:30:45.123Z'))).toEqual([2026,274,12,30,45,123000000,0,0,0]);});
it('typed decoders reject duplicate known fields and JSON floats masquerading as integers',async()=>{
 const {parse_export}=await import('../src/maintenance_import.ts');
 expect(()=>parse_export('{"schema_version":1,"schema_version":1,"maintenances":[],"events":[]}')).toThrow('duplicate field `schema_version`');
 expect(()=>parse_export('{"schema_version":1.0,"maintenances":[],"events":[]}')).toThrow('expected an integer');
 expect(parse_export('{"schema_version":1,"maintenances":[],"events":[],"unknown":{},"unknown":1}').events).toEqual([]);
 expect(()=>parse_json('{"value":1e400}')).toThrow('number out of range');
 expect(json_encode(parse_json('{"__proto__":{"polluted":true}}'))).toBe('{"__proto__":{"polluted":true}}');
});
