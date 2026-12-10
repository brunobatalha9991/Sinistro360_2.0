#!/usr/bin/env python3
"""Arquiva (NUNCA apaga) notificações antigas do Sinistro360.

Move da tabela `registros` (colecao s360_notifs) para `registros_arquivo`,
que o sistema não carrega ao abrir — continua consultável no módulo
Notificações ("Ver arquivadas"). Reverter: desarquivar.py.

Vai pro arquivo aviso automático (agenda/desempenho) NÃO LIDO com mais de
30 dias, e notificação LIDA que:
  - tem mais de 30 dias, ou
  - é alerta de CI já resolvido/substituído com mais de 7 dias, ou
  - é aviso de mudança de desempenho (📊) com mais de 7 dias;
e que NÃO é:
  - marcador usado por rotina (desempenho_fechamento, dica);
  - a notificação mais recente de uma CI que ainda existe, pra aquela pessoa
    (o relatório de Comunicação Interna usa pra mostrar "Lida").

Uso: arquivar_notificacoes.py --db /opt/sinistro360/pb_data/data.db [--simular]
"""
import argparse
import datetime as dt
import json
import sqlite3
import sys

TIPOS_ALERTA_CI = ("escalonamento_ci", "sem_interacao", "sem_interacao_criador")
MARCADORES = ("desempenho_fechamento", "dica")
AVISOS_AUTOMATICOS = ("agenda_feedback", "desempenho_mudanca")


def eh_alerta_ci(n):
    return n.get("tipo") in TIPOS_ALERTA_CI or str(n.get("text") or "").startswith("⏱")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--db", required=True)
    ap.add_argument("--simular", action="store_true")
    a = ap.parse_args()

    con = sqlite3.connect(a.db, timeout=60)
    con.execute("PRAGMA busy_timeout = 60000")
    agora = dt.datetime.now(dt.timezone.utc)
    lim30 = (agora - dt.timedelta(days=30)).isoformat()
    lim7 = (agora - dt.timedelta(days=7)).isoformat()

    tarefas = {r[0] for r in con.execute("SELECT doc_id FROM registros WHERE colecao='s360_tasks'")}
    notifs = []
    for rid, doc_id, js in con.execute("SELECT id, doc_id, json FROM registros WHERE colecao='s360_notifs'"):
        try:
            n = json.loads(js)
        except Exception:
            continue
        notifs.append((rid, doc_id, js, n))

    # Mais recente por (CI existente, pessoa) — fica sempre.
    ultima = {}
    for rid, _d, _j, n in notifs:
        tid = n.get("taskId")
        if tid in tarefas:
            k = (tid, n.get("userId"))
            if k not in ultima or str(n.get("at") or "") > str(ultima[k][1]):
                ultima[k] = (rid, n.get("at") or "")
    protegidas = {v[0] for v in ultima.values()}

    mover = []
    for rid, doc_id, js, n in notifs:
        if n.get("tipo") in MARCADORES or rid in protegidas:
            continue
        quando = str(n.get("at") or "")
        if not quando:
            continue
        if n.get("read") is not True:
            # Não lida só sai se for aviso automático (agenda/desempenho) com +30 dias.
            if n.get("tipo") in AVISOS_AUTOMATICOS and quando < lim30:
                mover.append((rid, doc_id, js, n.get("userId") or "", quando))
            continue
        velha = quando < lim30
        alerta_resolvido = eh_alerta_ci(n) and n.get("tratadaEm") and quando < lim7
        aviso_desempenho = n.get("tipo") == "desempenho_mudanca" and quando < lim7
        if velha or alerta_resolvido or aviso_desempenho:
            mover.append((rid, doc_id, js, n.get("userId") or "", quando))

    total = len(notifs)
    print(f"notificações: {total} | vão para o arquivo: {len(mover)} | ficam: {total - len(mover)}")
    if a.simular or not mover:
        return 0

    agora_s = agora.isoformat()
    with con:
        con.executemany(
            "INSERT OR REPLACE INTO registros_arquivo (id, colecao, doc_id, json, user_id, at, arquivado_em, created, updated) "
            "VALUES (?, 's360_notifs', ?, ?, ?, ?, ?, ?, ?)",
            [(rid, doc_id, js, uid, quando, agora_s, agora_s, agora_s) for rid, doc_id, js, uid, quando in mover],
        )
        # Só apaga do principal o que comprovadamente está no arquivo.
        con.execute("CREATE TEMP TABLE _mov (id TEXT PRIMARY KEY)")
        con.executemany("INSERT INTO _mov VALUES (?)", [(m[0],) for m in mover])
        n_arq = con.execute("SELECT count(*) FROM registros_arquivo WHERE id IN (SELECT id FROM _mov)").fetchone()[0]
        if n_arq != len(mover):
            raise SystemExit(f"ERRO: só {n_arq} de {len(mover)} chegaram ao arquivo — nada foi apagado")
        con.execute("DELETE FROM registros WHERE colecao='s360_notifs' AND id IN (SELECT id FROM _mov)")
    print(f"arquivadas: {len(mover)}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
