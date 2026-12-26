#!/bin/sh
# Writes .env for compose.yaml: your address, your sign-in and fresh random keys.
#   sh setup.sh                                   try it on this computer
#   sh setup.sh status.example.com me@example.com on a server with that address
set -eu
cd "$(dirname "$0")"
domain=${1:-status.localhost}
email=${2:-admin@example.com}
if [ -e .env ]; then
  echo ".env already exists. It holds the keys of this installation, so it is left as it is." >&2
  exit 1
fi
case $domain in
  *[!a-z0-9.-]* | .* | -*) echo "Give the address alone, in lower case, such as status.example.com" >&2; exit 2 ;;
esac
case $email in
  *[!A-Za-z0-9._%+@-]* | @* | *@) echo "This is not an email address: $email" >&2; exit 2 ;;
  *@*) ;;
  *) echo "This is not an email address: $email" >&2; exit 2 ;;
esac
random() { od -An -N"$1" -tx1 /dev/urandom | tr -d ' \n'; }

password=$(random 10)
caddy=$(sed -n 's/^ *image: \(caddy:.*\)$/\1/p' compose.yaml | head -n 1)
hash=$(printf '%s\n' "$password" | docker run --rm -i "$caddy" caddy hash-password --algorithm bcrypt)
case $hash in '$2'*) ;; *) echo "Could not hash the password" >&2; exit 1 ;; esac

umask 077
cat > .env <<EOF
# The address people open. Its DNS record must point at this machine.
DOMAIN=$domain
# "internal" makes a certificate of your own instead of asking Let's Encrypt,
# for an address that only exists in your network.
TLS_MODE=

# Your sign-in. The password is stored only as a bcrypt hash.
ADMIN_EMAIL=$email
ADMIN_PASSWORD_HASH='$hash'

# Random keys, made by setup.sh. Keep this file private and back it up.
POSTGRES_PASSWORD=$(random 24)
SESSION_KEY=$(random 32)
SUBSCRIBER_KEY=$(random 32)
OIDC_CLIENT_SECRET=$(random 24)
EOF

echo "Wrote .env. Start with: docker compose up -d"
echo
echo "  Status page  https://$domain"
echo "  Admin        https://$domain/admin"
echo "  Email        $email"
echo "  Password     $password   (shown only now)"
