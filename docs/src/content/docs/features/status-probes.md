---
title: Status probes
description: "Scheduled HTTP, TCP, TLS and DNS checks, and how their results set a component's status."
sidebar:
  order: 1
---

## What it does

The `service` process runs every enabled source on its interval and records the result
(status, latency, `detail`) in the check history. After each result it recomputes the
component's status as the **worst** latest result across the component's enabled sources,
unless an operator override is set. When the status changes, open pages update live.

## When to use it

For every component that has something we can reach: a URL, a port, a certificate or a DNS
name. Use an [override](/using/override-a-component-status/) for what no check can see.

## How it behaves

```mermaid
sequenceDiagram
    participant S as service: scheduler (every 5 s)
    participant DB as PostgreSQL
    participant P as service: probe workers
    participant W as web
    S->>DB: enqueue sources whose next_due_at has passed, move next_due_at by interval
    P->>DB: claim up to 16 due checks (SKIP LOCKED)
    P->>P: run probe, repeat after 1 s and 4 s while it is down
    P->>DB: write component_checks_history row
    P->>DB: reconcile component: override, else worst latest result
    DB-->>W: NOTIFY page_events (only if the status changed)
    W-->>W: push component frame to open pages (SSE)
```

| Kind | `config` fields | Result |
|---|---|---|
| `http` | `url` (http or https, required), `method` (default `GET`), `expect_status` (one code) or `expect_status_in` (list), `body_contains` (substring), `assertion` ([HTTP assertions](/features/http-assertions/)) | Down if the status check fails (default: 2xx, 3xx or 429 pass), the body lacks `body_contains`, the connection fails or the timeout passes; otherwise the assertion's result, or operational |
| `tcp` | `host`, `port` | Operational when a TCP connection opens; otherwise down |
| `tls` | `host`, `port` (default 443) | Reads the certificate's expiry: **down** below 7 days left, **degraded** below 14, otherwise operational. The certificate chain is deliberately not validated; this checks expiry only |
| `dns` | `host`, `record` (`A` or `AAAA`; default both), `nameserver` (an IP; default the system resolver, so cluster names and search domains work), `expect` (list of addresses, any one must appear) | Down on resolve failure, empty answer or no expected address; otherwise operational |

| Setting or limit | Default | Effect |
|---|---|---|
| `interval_seconds` | 60 | Time between checks of a source |
| `timeout_ms` | 5000 | Per attempt; a timed-out attempt is down |
| Confirmation | 2 repeats, after 1 s and 4 s | A down result counts only if every attempt is down, so a blip of a second or two changes nothing. The first attempt that is not down is kept. A repeat that could end more than 50 s after the check began is skipped, which matters when `timeout_ms` is above 14000 |
| Concurrency | 16 per claim pass, every 1 s | Several service replicas share the queue safely |
| Stale claim | 60 s | A check claimed by a crashed worker is picked up again |
| `enabled` | true | A disabled source is ignored by reconciliation. A component whose sources are all disabled (and that has no override) is hidden from the public page |
| User-Agent | `status-page-prober/0.1` | Sent on HTTP checks |

HTTP, TCP and TLS checks may reach private and loopback addresses, so they can watch services
inside your own network. They never connect to link-local addresses (which include the cloud
metadata service `169.254.169.254`), multicast, broadcast or `0.0.0.0`. The name is checked when
the connection is made, and such a check is down with `target not allowed` or
`target address is not allowed` in `detail.error`.

Probes report only `operational`, `degraded` or `major_outage`. `partial_outage` and
`maintenance` come from overrides. A component with no result yet is `unknown`, which the
public API shows as `degraded_performance` so it never looks healthy by accident.

A source's `config` is not validated when it is created or changed through the API. A malformed config produces a
`major_outage` result with `detail.error` (`bad http config`, `bad tcp config`,
`bad http assertion: …`, `unsupported dns record type …`).

## Example

```json
{ "kind": "tls", "config": { "host": "status.example.org" }, "interval_seconds": 300 }
```

A certificate with 10 days left makes this source `degraded` with
`detail: {"days_left": 10, "not_after_unix": …}`.
