#!/bin/bash
# Conta de acesso do sistema (app_clientes) + regras da tabela registros.
# Uso: acesso_app.sh <porta>   (8090 = produção, 8091 = teste)
set -euo pipefail
PORTA=${1:-8090}
PB=http://127.0.0.1:$PORTA
SENHA=$(grep '^senha:' /root/sinistro360-admin.txt | cut -d' ' -f2)
TOKEN=$(curl -s -X POST $PB/api/collections/_superusers/auth-with-password -H 'Content-Type: application/json' \
  -d "{\"identity\":\"admin@sinistro360.local\",\"password\":\"$SENHA\"}" | python3 -c 'import sys,json;print(json.load(sys.stdin)["token"])')
H=(-H "Authorization: $TOKEN" -H 'Content-Type: application/json')

if ! curl -s -o /dev/null -w '%{http_code}' "${H[@]}" $PB/api/collections/app_clientes | grep -q 200; then
  curl -s -X POST $PB/api/collections "${H[@]}" -d '{
    "name":"app_clientes","type":"auth",
    "listRule":null,"viewRule":null,"createRule":null,"updateRule":null,"deleteRule":null,
    "authToken":{"duration":604800},
    "passwordAuth":{"enabled":true,"identityFields":["email"]}
  }' | python3 -c 'import sys,json;d=json.load(sys.stdin);print("app_clientes:",d.get("id") or d)'
fi

ARQ=/root/sinistro360-app.txt
if [ ! -f $ARQ ]; then
  P=$(openssl rand -base64 30 | tr -d "/+=" | cut -c1-32)
  printf "VITE_PB_APP_USER=app@sinistro360.local\nVITE_PB_APP_PASS=%s\n" "$P" > $ARQ
  chmod 600 $ARQ
fi
P=$(grep '^VITE_PB_APP_PASS=' $ARQ | cut -d= -f2)
EXISTE=$(curl -s "${H[@]}" "$PB/api/collections/app_clientes/records?filter=$(python3 -c 'import urllib.parse;print(urllib.parse.quote("email=\"app@sinistro360.local\""))')" | python3 -c 'import sys,json;print(len(json.load(sys.stdin)["items"]))')
if [ "$EXISTE" = "0" ]; then
  curl -s -X POST $PB/api/collections/app_clientes/records "${H[@]}" \
    -d "{\"email\":\"app@sinistro360.local\",\"password\":\"$P\",\"passwordConfirm\":\"$P\",\"verified\":true}" \
    | python3 -c 'import sys,json;d=json.load(sys.stdin);print("conta do app:",d.get("email") or d)'
fi

APP='@request.auth.collectionName = "app_clientes"'
curl -s -X PATCH $PB/api/collections/registros "${H[@]}" -d "$(python3 - <<EOF
import json
app='$APP'
print(json.dumps({
  "listRule": app,
  "viewRule": app + ' || colecao = "s360_public_tracking"',
  "createRule": app, "updateRule": app, "deleteRule": app,
}))
EOF
)" | python3 -c 'import sys,json;d=json.load(sys.stdin);print("regras:",d.get("listRule"),"|",d.get("viewRule"))'
