#!/usr/bin/env python3
"""Desfaz o arquivamento: devolve TODAS as notificações do arquivo para a
tabela principal (e as tira do arquivo). Uso:
  desarquivar.py --db /opt/sinistro360/pb_data/data.db
"""
import argparse
import sqlite3

ap = argparse.ArgumentParser()
ap.add_argument("--db", required=True)
a = ap.parse_args()
con = sqlite3.connect(a.db, timeout=60)
with con:
    n = con.execute(
        "INSERT OR IGNORE INTO registros (id, colecao, doc_id, json, atualizado_fs, created, updated) "
        "SELECT id, colecao, doc_id, json, '', created, updated FROM registros_arquivo"
    ).rowcount
    con.execute("DELETE FROM registros_arquivo WHERE id IN (SELECT id FROM registros)")
print(f"devolvidas: {n}")
