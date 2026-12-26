---
title: Watch the status page from outside
description: "A small check on another machine that tells you when the status page itself is unreachable."
sidebar:
  order: 9
---

## What you'll achieve

A message on your phone when the status page can't be reached. The page can't report its own
outage, and its checks see your services only from the network it runs in.

## What you need first

- A machine that shares nothing with the status page: another provider, or a computer at home.
- `curl`, `cron` and a place to send the message. The example uses [ntfy](https://ntfy.sh);
  choose a topic name nobody can guess, because anyone who knows it can read it.

## Steps

1. **Save the script** as `/usr/local/bin/watch-status` and make it executable with `chmod +x`.
   Replace both addresses.

   ```sh
   #!/bin/sh
   page=https://status.example.org/readyz
   alerts=https://ntfy.sh/your-secret-topic
   down="$HOME/.status-page-down"

   if curl -fsS -o /dev/null --max-time 10 --retry 2 --retry-delay 5 --retry-all-errors "$page"; then
     [ ! -e "$down" ] || { curl -fsS -o /dev/null -d "Status page is back" "$alerts" && rm "$down"; }
   else
     [ -e "$down" ] || { curl -fsS -o /dev/null -d "Status page is unreachable" "$alerts" && touch "$down"; }
   fi
   ```

   It tries three times, five seconds apart, before it reports a failure. It then sends one
   message when the page goes down and one when it returns. If a message can't be sent, the
   next run tries again.

2. **Run it every five minutes.** Add this line with `crontab -e`:

   ```txt
   */5 * * * * /usr/local/bin/watch-status
   ```

## Check that it worked

Set `page` to an address that doesn't exist, run the script by hand, and wait for the message.
Restore the address and run it again: the second message says the page is back.

## Watch your services from outside too

Point `page` at any other public address and use a different file name for `down`. These
results stay on your phone; they don't change a component on the status page. To change one,
[override its status](/using/override-a-component-status/).
