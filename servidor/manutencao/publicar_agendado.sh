#!/bin/bash
# Publicação agendada (fora do horário): backup -> troca o site pela versão
# preparada em /opt/sinistro360/site-next -> arquiva notificações antigas.
# Log em /opt/sinistro360/publicacoes.log. Se o backup falhar, não publica.
set -uo pipefail
LOG=/opt/sinistro360/publicacoes.log
exec >>"$LOG" 2>&1
echo "===== $(date -u +%FT%TZ) publicação agendada"
B=/opt/sinistro360/backups/antes-publicacao-$(date -u +%Y%m%d-%H%M).db
if ! sudo -u sinistro360 sqlite3 /opt/sinistro360/pb_data/data.db ".backup $B"; then
  echo "ERRO: backup falhou — nada foi publicado"; exit 1
fi
echo "backup: $B"
if [ -d /opt/sinistro360/site-next ]; then
  rm -rf /opt/sinistro360/site-anterior
  mv /opt/sinistro360/site /opt/sinistro360/site-anterior
  mv /opt/sinistro360/site-next /opt/sinistro360/site
  echo "site publicado (anterior guardado em site-anterior)"
fi
sudo -u sinistro360 python3 /opt/sinistro360/manutencao/arquivar_notificacoes.py --db /opt/sinistro360/pb_data/data.db || echo "ERRO no arquivamento"
echo "fim"
