#!/usr/bin/env bash
# Новый клиент: scripts/new-client.sh <client> <port>
# Создаёт clients/<client>.yaml и .env из примеров, проверяет конфиг и печатает следующие шаги.
set -euo pipefail
cd "$(dirname "$0")/.."
client="${1:?usage: scripts/new-client.sh <client> <port>}"
port="${2:?usage: scripts/new-client.sh <client> <port>}"
[[ "$client" =~ ^[a-z0-9-]+$ ]] || { echo "Имя клиента: латиница, цифры, дефис"; exit 1; }
[[ -e "clients/$client.yaml" ]] && { echo "clients/$client.yaml уже есть"; exit 1; }
sed "s/port: 8081 /port: $port /" clients/example.yaml > "clients/$client.yaml"
token=$(head -c 24 /dev/urandom | base64 | tr -dc 'A-Za-z0-9' | head -c 32)
dtoken=$(head -c 24 /dev/urandom | base64 | tr -dc 'A-Za-z0-9' | head -c 32)
sed -e "s/^FORM_TOKEN=.*/FORM_TOKEN=$token/" -e "s/^DASHBOARD_TOKEN=.*/DASHBOARD_TOKEN=$dtoken/" clients/example.env > "clients/$client.env"
chmod 600 "clients/$client.env"
cat <<MSG
Создано: clients/$client.yaml и clients/$client.env (порт $port).
Дальше:
  1. Заполните clients/$client.yaml (название, описание бизнеса, критерии лида, CRM, чат) и токены в .env
  2. Проверка:          node src/cli.js check  clients/$client.yaml
  3. Тестовый лид:      set -a; . clients/$client.env; set +a; node src/cli.js test clients/$client.yaml
  4. Запуск службой:    sudo systemctl enable --now leadflow@$client
Ссылка для формы сайта: https://<ваш-домен>/hooks/form/$token
Дашборд Ads Analyst:    https://<ваш-домен>/dashboard/$dtoken
MSG
