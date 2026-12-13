#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
domain=${1:-}
[[ $domain =~ ^([a-z0-9][a-z0-9-]*\.)+[a-z]{2,63}$ ]] || { echo "Usage: bash prepare.sh deck.example.com" >&2; exit 1; }
for path in .env config data source; do
    [[ ! -e $path ]] || { echo "Refusing to overwrite $path" >&2; exit 1; }
done
umask 077
revision=4f6b06174ccf5719fe13ce439fbba6e0a1f2c020
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
git init -q "$tmp"
git -C "$tmp" fetch --depth 1 https://github.com/shashachkaaa/Remnadeck.git "$revision"
git -C "$tmp" checkout -q --detach "$revision"
key=$(openssl rand -hex 32)
mkdir source data config
cp -R "$tmp"/{Dockerfile,requirements.txt,LICENSE,app} source/
printf 'WARDDECK_DOMAIN=%s\nWARDDECK_KEY=%s\n' "$domain" "$key" > .env
printf 'PANEL_DOMAIN=%s\nREMNAWAVE_URL=http://remnawave:3000\nSHAPER_ENABLED=false\n' "$domain" > config/.env
docker compose config --quiet
