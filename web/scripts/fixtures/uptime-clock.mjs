// Review child process only: deterministic rendered UTC timestamps. Date.now
// remains real so the HTTP limiter and server timers continue to advance.
const NativeDate = Date;
globalThis.Date = class extends NativeDate {
  constructor(...args) { super(...(args.length ? args : ['2026-10-28T09:40:00Z'])); }
};
