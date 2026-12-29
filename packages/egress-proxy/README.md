# Egress proxy

Agent jobs have no direct internet access. This proxy is their only way out. It accepts HTTP
`CONNECT host:443` and nothing else, and lets a tunnel open only to hosts on the allowlist. It is a
small Node program with no dependencies. It holds no keys and never looks inside a tunnel.

## What it does

- `CONNECT host:443` to an allowed host opens a tunnel. Another port gets 403; a target that isn't a
  valid host name (IP literals included) gets 400; a host not on the list gets 403.
- Any plain HTTP request gets 403, except `GET /healthz`, which returns `ok`.
- Always allowed: `github.com`, `api.github.com`, `codeload.github.com`, `*.githubusercontent.com`.
- After resolving an allowed host, it refuses with 403 if any address is loopback, private, link-local,
  carrier-grade NAT (`100.64.0.0/10`), unique-local IPv6, unspecified, multicast or reserved (IPv4-mapped
  IPv6 is checked as IPv4). It connects only to an address that passed. If the name can't be resolved or
  connected to, it answers 502.
- More than `CENTAUR_MAX_CONNECTIONS` tunnels get 503. A tunnel idle for `CENTAUR_IDLE_TIMEOUT_MS` is
  closed. An upstream connect that takes more than 10 seconds per address is abandoned, and it is
  abandoned at once if the client goes away. A connection that sends no complete request head within 10 seconds is closed.
- One JSON line on stdout per `CONNECT`: `time`, `client`, `host`, `port` (`null` if the target couldn't be parsed), `result` (`allowed`, or the reason:
  `invalid_host`, `port_not_allowed`, `host_not_allowed`, `private_address`, `too_many_connections`,
  `resolve_failed`, `connect_failed`), `bytesToUpstream`, `bytesFromUpstream`, `durationMs`. For an allowed
  tunnel the line is written when it closes. Nothing from inside a tunnel is logged. The only other stdout line is a JSON `listening` event at start-up.

## The allowlist file

`CENTAUR_ALLOWED_HOSTS_FILE` names a file with one host per line. `#` starts a comment; blank lines are
ignored. `example.com` matches exactly that host; `*.example.com` matches `example.com` and its
subdomains. Case and a trailing dot are ignored. An invalid line is skipped with a warning naming the line
number. The file is re-read every 15 seconds (a mounted ConfigMap is updated in place); if it can't be
read, the last good list stays and a warning is logged.

## Variables

| Variable | Default | Meaning |
| --- | --- | --- |
| `CENTAUR_PORT` | `3128` | Port to listen on |
| `CENTAUR_ALLOWED_HOSTS_FILE` | none | The team's allowlist file; without it only the built-in hosts are allowed |
| `CENTAUR_MAX_CONNECTIONS` | `200` | Tunnels open at once |
| `CENTAUR_IDLE_TIMEOUT_MS` | `600000` | Idle time before a tunnel is closed |

## NetworkPolicies are still needed

The proxy only controls what goes through it. Nothing forces a job to use it. The cluster's
NetworkPolicies must also block direct egress from agent jobs, so the proxy is the only way out.

## Build and run

```sh
npm run build -w @centaur/egress-proxy        # produces packages/egress-proxy/dist/main.js
docker build -f packages/egress-proxy/Dockerfile -t centaur-egress-proxy .   # from the repository root
```
