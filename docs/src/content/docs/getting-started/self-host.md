---
title: Self-host
description: "Run your own status page on one machine with Docker Compose: HTTPS, sign-in and checks included."
sidebar:
  order: 3
---

One command starts everything on one machine: the page, its checks, a sign-in and HTTPS.
Nothing on the page names this project, and no account with anyone is needed.

## What you need

- A Linux server, or your own computer to try it, with [Docker](https://docs.docker.com/engine/install/)
  and Compose 2.24 or later.
- Free ports 80 and 443.
- For a server: a DNS record for your address, such as `status.example.com`, that points at it.

## Install

```sh
git clone https://github.com/undefined83-org/statuspage
cd statuspage/self-host
sh setup.sh status.example.com you@example.com
docker compose up -d
```

`setup.sh` writes the file `.env` with your address, fresh random keys and a password for you,
which it shows once. The first start downloads the published image, or builds it on a processor other than `amd64`, which takes a few minutes.

Open `https://status.example.com` for the page and `/admin` to sign in. Caddy fetches the
HTTPS certificate from Let's Encrypt on the first visit and renews it.

**To try it on your own computer,** run `sh setup.sh` without an address and open
`https://status.localhost`. The certificate is made on your machine, so the browser warns once.

## What runs

| Service | Purpose |
|---|---|
| `caddy` | HTTPS, and the only service with open ports |
| `web` | The page, the API and the admin |
| `service` | The checks, incident webhooks and mail |
| `dex` | The sign-in at `/dex`, with the one account from `.env` |
| `postgres` | All data |

`migrate`, `admin`, `first-page` and `certificates` prepare the rest and then stop.

## Change something

Edit `.env`, then run `docker compose up -d` again.

| Setting | Effect |
|---|---|
| `DOMAIN` | The address of the page. Any domain of yours works, with nothing to unlock |
| `TLS_MODE=internal` | A certificate of your own, for an address that exists only in your network |
| `ROOT_PAGE` | The short name of the page shown at the address itself; `status` unless set |
| `STATUSPAGE_VERSION` | A fixed version instead of the newest one |

**A new password:** make its hash with
`docker compose exec caddy caddy hash-password --algorithm bcrypt`, and put it in
`ADMIN_PASSWORD_HASH` between single quotes.

**Sign in with Google, GitHub, Keycloak and others:** add a
[connector](https://dexidp.io/docs/connectors/) to `dex.yaml`. Then let each person in with
`docker compose run --rm admin status-admin admin grant <subject>`. Someone who signs in without
access is refused.

**Mail to subscribers:** set all of these in `.env`.

```sh
MAIL_DISABLED=
MAIL_FROM=Status <status@example.com>
SMTP_HOST=smtp.example.com
SMTP_USERNAME=status@example.com
SMTP_PASSWORD='the password'
PUBLIC_SUBSCRIBE=1
```

## Back up, update, remove

```sh
docker compose exec -T postgres pg_dump -U status -Fc status > status.dump   # back up
git pull && docker compose build && docker compose up -d                     # update
docker compose down                                                         # stop, keep the data
```

Keep `.env` with the backup: its keys belong to the data.

## Watch the watcher

A status page on the machine it watches goes down with it. Run it on a different machine or
at a different provider from the services it checks.
