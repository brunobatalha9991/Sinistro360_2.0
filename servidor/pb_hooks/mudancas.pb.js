/// <reference path="../pb_data/types.d.ts" />
// Livro de mudanças da tabela "registros": cada gravação/exclusão vira uma
// linha em "mudancas" (ordem garantida pelo id sequencial). Usado pelo
// espelho invertido (VPS -> Firebase) para não perder nada mesmo se cair.
// Obs.: no PocketBase cada handler roda isolado — por isso a função de
// apoio é repetida dentro de cada um.

onRecordAfterCreateSuccess((e) => {
  const col = e.app.findCollectionByNameOrId("mudancas");
  const r = new Record(col);
  r.set("colecao", e.record.get("colecao"));
  r.set("doc_id", e.record.get("doc_id"));
  r.set("acao", "set");
  e.app.save(r);
  e.next();
}, "registros");

onRecordAfterUpdateSuccess((e) => {
  const col = e.app.findCollectionByNameOrId("mudancas");
  const r = new Record(col);
  r.set("colecao", e.record.get("colecao"));
  r.set("doc_id", e.record.get("doc_id"));
  r.set("acao", "set");
  e.app.save(r);
  e.next();
}, "registros");

onRecordAfterDeleteSuccess((e) => {
  const col = e.app.findCollectionByNameOrId("mudancas");
  const r = new Record(col);
  r.set("colecao", e.record.get("colecao"));
  r.set("doc_id", e.record.get("doc_id"));
  r.set("acao", "del");
  e.app.save(r);
  e.next();
}, "registros");

// Limpeza diária (04:00): mantém 30 dias de livro.
cronAdd("limpar_mudancas", "0 4 * * *", () => {
  $app.db().newQuery("DELETE FROM mudancas WHERE created < datetime('now', '-30 days')").execute();
});
