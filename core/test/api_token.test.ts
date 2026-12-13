import {it,expect} from 'vitest';
import {parse_token,parse_scope,sha256_hex} from '../src/api_token.ts';
import {ComponentStatus,SourceKind,parse_component_status,parse_source_kind,severity} from '../src/lib.ts';
it('scope roundtrips and rejects unknown values',()=>{for(const s of ['read','admin','incident:write'])expect(parse_scope(s)).toBe(s);expect(parse_scope('owner')).toBeNull();});
it.each([['spat_p_abc_def',['abc','def']],['spat_p_id_se_cret',['id','se_cret']],['spat_p_ident',null],['spat_p__x',null],['spat_p_x_',null],['bearer_xyz',null]])('token shape %s',(s,expected)=>{expect(parse_token(s as string)).toEqual(expected);});
it('sha256 is stable and 64 hex characters',()=>{const h=sha256_hex('abc');expect(h).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');expect(h).toHaveLength(64);});
it('statuses and source kinds roundtrip with original severity ordering',()=>{for(const s of Object.values(ComponentStatus))expect(parse_component_status(s)).toBe(s);expect(severity('major_outage')).toBeGreaterThan(severity('degraded'));expect(severity('degraded')).toBeGreaterThan(severity('operational'));for(const k of Object.values(SourceKind))expect(parse_source_kind(k)).toBe(k);expect(parse_source_kind('ping')).toBeNull();});
