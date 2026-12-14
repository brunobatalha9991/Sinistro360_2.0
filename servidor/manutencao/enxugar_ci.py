#!/usr/bin/env python3
"""Remove de uma CI os comentários/registros automáticos repetidos de
redirecionamento por pausa ("cabo de guerra" entre aparelhos).

Rajada = eventos de redirecionar/devolver com menos de 5 min entre si.
De cada rajada fica o primeiro evento e, se o último for do tipo oposto,
também o último. Tudo o mais na CI fica intacto. Salva a CI inteira em
/opt/sinistro360/backups antes de gravar.

Uso: ADM=<senha do superusuário> enxugar_ci.py tsk_xxx [tsk_yyy ...]
"""
import datetime as dt
import hashlib
import json
import os
import sys
import urllib.request

BASE = "http://127.0.0.1:8090"


def req(metodo, caminho, corpo=None, tok=None):
    h = {"Content-Type": "application/json"}
    if tok:
        h["Authorization"] = tok
    dados = json.dumps(corpo).encode() if corpo is not None else None
    r = urllib.request.Request(BASE + caminho, data=dados, headers=h, method=metodo)
    return json.load(urllib.request.urlopen(r))


def quando(s):
    return dt.datetime.fromisoformat(s.replace("Z", "+00:00"))


def tipo_comentario(x):
    t = x.get("text", "")
    if not x.get("sistema"):
        return None
    if t.startswith("⚠️ Comentário automático: devido ao horário"):
        return "R"
    if t.startswith("✅ Comentário automático: mediante o encerramento"):
        return "D"
    return None


def tipo_log(x):
    a = x.get("acao", "")
    if a.startswith("Redirecionada a todos os operadores — horário"):
        return "R"
    if a.startswith("Devolvida aos destinatários originais — fim do horário"):
        return "D"
    return None


def enxugar(lista, tipo):
    lista = sorted(lista, key=lambda x: x.get("at", ""))
    manter = {i for i, x in enumerate(lista) if not tipo(x)}
    rajada = []

    def fechar(r):
        if not r:
            return
        manter.add(r[0])
        if tipo(lista[r[-1]]) != tipo(lista[r[0]]):
            manter.add(r[-1])

    for i, x in enumerate(lista):
        if not tipo(x):
            continue
        if rajada and (quando(x["at"]) - quando(lista[rajada[-1]]["at"])).total_seconds() >= 300:
            fechar(rajada)
            rajada = []
        rajada.append(i)
    fechar(rajada)
    return [lista[i] for i in sorted(manter)]


def main():
    tok = req("POST", "/api/collections/_superusers/auth-with-password",
              {"identity": "admin@sinistro360.local", "password": os.environ["ADM"]})["token"]
    for doc in sys.argv[1:]:
        rid = hashlib.sha1(f"s360_tasks/{doc}".encode()).hexdigest()[:15]
        for _ in range(5):
            rec = req("GET", f"/api/collections/registros/records/{rid}", tok=tok)
            o = json.loads(rec["json"])
            carimbo = dt.datetime.now(dt.timezone.utc).strftime("%Y%m%d-%H%M%S")
            with open(f"/opt/sinistro360/backups/{doc}-antes-limpeza-{carimbo}.json", "w") as f:
                f.write(rec["json"])
            antes = (len(o.get("comments", [])), len(o.get("log", [])), len(rec["json"]))
            o["comments"] = enxugar(o.get("comments", []), tipo_comentario)
            o["log"] = enxugar(o.get("log", []), tipo_log)
            atual = req("GET", f"/api/collections/registros/records/{rid}?fields=updated", tok=tok)["updated"]
            if atual != rec["updated"]:
                continue  # alguém gravou no meio: tenta de novo
            novo = json.dumps(o, ensure_ascii=False, separators=(",", ":"))
            req("PATCH", f"/api/collections/registros/records/{rid}", {"json": novo}, tok=tok)
            print(f"{doc} {o.get('ci')}: comentários {antes[0]}→{len(o['comments'])}, "
                  f"registros {antes[1]}→{len(o['log'])}, tamanho {antes[2]}→{len(novo)}")
            break


if __name__ == "__main__":
    main()
