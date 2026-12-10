#!/bin/bash
# Cria a coleção "registros" no PocketBase (idempotente) e ajusta o lote (batch).
set -euo pipefail
PB=http://127.0.0.1:8090
SENHA=$(grep '^senha:' /root/sinistro360-admin.txt | cut -d' ' -f2)
TOKEN=$(curl -s -X POST $PB/api/collections/_superusers/auth-with-password \
  -H 'Content-Type: application/json' \
  -d "{\"identity\":\"admin@sinistro360.local\",\"password\":\"$SENHA\"}" | python3 -c 'import sys,json;print(json.load(sys.stdin)["token"])')

if curl -s -o /dev/null -w '%{http_code}' -H "Authorization: $TOKEN" $PB/api/collections/registros | grep -q 200; then
  echo "colecao registros ja existe"
else
cat > /tmp/colecao.json <<'EOF'
{
  "name": "registros",
  "type": "base",
  "listRule": null, "viewRule": null, "createRule": null, "updateRule": null, "deleteRule": null,
  "fields": [
    {"name": "colecao", "type": "text", "required": true, "max": 100},
    {"name": "doc_id", "type": "text", "required": true, "max": 500},
    {"name": "json", "type": "text", "required": false, "max": 2000000},
    {"name": "atualizado_fs", "type": "text", "required": false, "max": 40},
    {"name": "created", "type": "autodate", "onCreate": true, "onUpdate": false},
    {"name": "updated", "type": "autodate", "onCreate": true, "onUpdate": true}
  ],
  "indexes": [
    "CREATE UNIQUE INDEX idx_registros_colecao_doc ON registros (colecao, doc_id)",
    "CREATE INDEX idx_registros_colecao_updated ON registros (colecao, updated)"
  ]
}
EOF
  curl -s -X POST $PB/api/collections -H "Authorization: $TOKEN" -H 'Content-Type: application/json' -d @/tmp/colecao.json | head -c 300; echo
fi

# Lote: até 500 operações por envio; backups automáticos diários às 03:00, guardando 14.
curl -s -X PATCH $PB/api/settings -H "Authorization: $TOKEN" -H 'Content-Type: application/json' \
  -d '{"batch":{"enabled":true,"maxRequests":500,"timeout":30,"maxBodySize":0},"backups":{"cron":"0 3 * * *","cronMaxKeep":14}}' \
  | python3 -c 'import sys,json;d=json.load(sys.stdin);print("batch:",d.get("batch"),"backups:",d.get("backups",{}).get("cron"),d.get("backups",{}).get("cronMaxKeep"))'
