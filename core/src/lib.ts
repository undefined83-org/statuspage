// Rust db/src/lib.rs's shared vocabulary. Values remain database/JSON strings.
export type UUID = string;
export const ComponentStatus = {
  Operational: 'operational', Degraded: 'degraded', PartialOutage: 'partial_outage',
  MajorOutage: 'major_outage', Maintenance: 'maintenance', Unknown: 'unknown',
} as const;
export type ComponentStatus = typeof ComponentStatus[keyof typeof ComponentStatus];
export const SourceKind = { Http: 'http', Tcp: 'tcp', Tls: 'tls', Dns: 'dns' } as const;
export type SourceKind = typeof SourceKind[keyof typeof SourceKind];
export function parse_component_status(s: string): ComponentStatus | null {
  return Object.values(ComponentStatus).includes(s as ComponentStatus) ? s as ComponentStatus : null;
}
export function severity(s: ComponentStatus): number {
  return ({ operational: 0, unknown: 1, maintenance: 2, degraded: 3, partial_outage: 4, major_outage: 5 })[s];
}
export function parse_source_kind(s: string): SourceKind | null {
  return Object.values(SourceKind).includes(s as SourceKind) ? s as SourceKind : null;
}
