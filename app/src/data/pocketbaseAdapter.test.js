import { describe, it, expect, beforeEach } from "vitest";
import { createHash } from "node:crypto";
import { createPocketbaseAdapter } from "./pocketbaseAdapter.js";
import { idRegistro } from "./idRegistro.js";

// Servidor PocketBase simulado em memória: registros por id, lote (batch)
// com PUT = upsert, DELETE, listagem paginada e tempo real (SSE) falso.
function criarServidor({ porPagina = 1000 } = {}) {
  const s = { regs: new Map(), batches: [], deletes: [], deletesEmLote: [], falharRede: 0, fontes: [], logins: 0 };
  s.fetch = async (url, init = {}) => {
    if (s.falharRede > 0) { s.falharRede--; throw new TypeError("Failed to fetch"); }
    const u = new URL(url);
    const json = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
    if (u.pathname.endsWith("/auth-with-password")) { s.logins++; return json(200, { token: "tk" }); }
    if (u.pathname === "/api/realtime") return json(204, {});
    if (u.pathname === "/api/batch") {
      const { requests } = JSON.parse(init.body);
      s.batches.push(requests);
      // Tudo-ou-nada, como o PocketBase: exclusão de registro inexistente
      // derruba o lote inteiro.
      const idDel = (rq) => rq.url.split("/").pop();
      if (requests.some((rq) => rq.method === "DELETE" && !s.regs.has(idDel(rq)))) return json(400, { message: "batch falhou" });
      requests.forEach((rq) => {
        if (rq.method === "DELETE") { s.deletesEmLote.push(idDel(rq)); s.regs.delete(idDel(rq)); }
        else s.regs.set(rq.body.id, { ...rq.body, updated: "2026-12-10 10:00:00.000Z" });
      });
      return json(200, []);
    }
    const m = /\/records\/([a-z0-9]+)$/.exec(u.pathname);
    if (m && init.method === "DELETE") {
      s.deletes.push(m[1]);
      return s.regs.delete(m[1]) ? json(204, {}) : json(404, {});
    }
    if (u.pathname.endsWith("/records")) {
      const page = Number(u.searchParams.get("page") || 1);
      const todos = [...s.regs.values()].sort((a, b) => (a.id < b.id ? -1 : 1));
      const items = todos.slice((page - 1) * porPagina, page * porPagina);
      return json(200, { items, totalPages: Math.max(1, Math.ceil(todos.length / porPagina)) });
    }
    return json(404, {});
  };
  s.EventSource = class {
    constructor() { this.l = {}; s.fontes.push(this); }
    addEventListener(n, fn) { this.l[n] = fn; }
    close() {}
    emitir(n, data) { this.l[n] && this.l[n]({ data: JSON.stringify(data) }); }
  };
  s.semear = async (colecao, docId, obj) => {
    const id = await idRegistro(colecao, docId);
    s.regs.set(id, { id, colecao, doc_id: docId, json: JSON.stringify(obj), updated: "2026-12-10 09:00:00.000Z" });
  };
  return s;
}

const novo = (s) => createPocketbaseAdapter({
  url: "https://vps.test", usuario: "app", senha: "x",
  fetch: s.fetch, EventSource: s.EventSource, espera: () => Promise.resolve(),
});
const tick = () => new Promise((r) => setTimeout(r, 0));

describe("idRegistro", () => {
  it("é o mesmo cálculo do espelho no servidor (sha1 de colecao/docId, 15 hex)", async () => {
    const esperado = createHash("sha1").update("s360_tasks/tsk_1").digest("hex").slice(0, 15);
    expect(await idRegistro("s360_tasks", "tsk_1")).toBe(esperado);
  });
});

describe("pocketbaseAdapter", () => {
  let s;
  beforeEach(() => { s = criarServidor({ porPagina: 2 }); });

  it("carrega tudo (várias páginas), registros e configurações", async () => {
    await s.semear("s360_tasks", "t1", { id: "t1", titulo: "A" });
    await s.semear("s360_tasks", "t2", { id: "t2", titulo: "B" });
    await s.semear("s360_tasks", "t3", { id: "t3", titulo: "C" });
    await s.semear("s360_overrides", "clm_1", { obs: "x" });
    await s.semear("s360_config", "corp_cfg", { a: 1 });
    const a = novo(s);
    expect(a.recordCarregado("corp_tasks")).toBe(false);
    await a.pronto;
    expect(a.recordCarregado("corp_tasks")).toBe(true);
    const r = a.getAllRecords();
    expect(r.corp_tasks.map((t) => t.titulo).sort()).toEqual(["A", "B", "C"]);
    expect(r.corp_overrides.clm_1).toEqual({ obs: "x" });
    expect(a.getAllConfig().corp_cfg).toEqual({ a: 1 });
  });

  it("grava só o que mudou, por upsert com o id calculado, e apaga o que saiu", async () => {
    await s.semear("s360_tasks", "t1", { id: "t1", titulo: "A" });
    await s.semear("s360_tasks", "t2", { id: "t2", titulo: "B" });
    const a = novo(s);
    await a.pronto;
    a.saveRecord("corp_tasks", [{ id: "t1", titulo: "A" }, { id: "t3", titulo: "nova" }]);
    await a._aguardarGravacoes();
    // Um lote só: o upsert do novo e a exclusão do que saiu.
    expect(s.batches).toHaveLength(1);
    expect(s.batches[0]).toHaveLength(2);
    expect(s.batches[0][0].method).toBe("PUT");
    expect(s.batches[0][0].body).toMatchObject({ id: await idRegistro("s360_tasks", "t3"), colecao: "s360_tasks", doc_id: "t3" });
    expect(s.deletesEmLote).toEqual([await idRegistro("s360_tasks", "t2")]);
    expect(s.deletes).toEqual([]);
    // Mesmo conteúdo de novo: não reenvia.
    a.saveRecord("corp_tasks", [{ id: "t1", titulo: "A" }, { id: "t3", titulo: "nova" }]);
    await a._aguardarGravacoes();
    expect(s.batches).toHaveLength(1);
  });

  it("se o registro a apagar já sumiu (outro usuário apagou), grava o resto e não acusa erro", async () => {
    await s.semear("s360_tasks", "t1", { id: "t1", titulo: "A" });
    await s.semear("s360_tasks", "t2", { id: "t2", titulo: "B" });
    const a = novo(s);
    await a.pronto;
    s.regs.delete(await idRegistro("s360_tasks", "t2")); // apagado por outro, antes do aviso chegar
    a.saveRecord("corp_tasks", [{ id: "t1", titulo: "A editado" }]);
    await a._aguardarGravacoes();
    expect(a.getSyncStatus()).toMatchObject({ pending: 0, error: null });
    expect(JSON.parse(s.regs.get(await idRegistro("s360_tasks", "t1")).json).titulo).toBe("A editado");
    expect(s.deletes).toEqual([await idRegistro("s360_tasks", "t2")]); // plano B, 404 ignorado
  });

  it("sem rede: mantém pendente e repete até conseguir", async () => {
    const a = novo(s);
    await a.pronto;
    s.falharRede = 2;
    a.saveConfig("corp_cfg", { b: 2 });
    expect(a.getSyncStatus().pending).toBe(1);
    await a._aguardarGravacoes();
    expect(a.getSyncStatus()).toMatchObject({ pending: 0, error: null });
    expect(JSON.parse([...s.regs.values()].find((x) => x.doc_id === "corp_cfg").json)).toEqual({ b: 2 });
  });

  it("aplica alterações de outros usuários que chegam pelo tempo real", async () => {
    const a = novo(s);
    await a.pronto;
    let avisos = 0;
    a.subscribe(() => { avisos++; });
    const fonte = s.fontes[0];
    fonte.emitir("registros/*", { action: "create", record: { colecao: "s360_notifs", doc_id: "n1", json: JSON.stringify({ id: "n1", txt: "oi" }), updated: "2026-12-10 11:00:00.000Z" } });
    await new Promise((r) => setTimeout(r, 450));
    expect(a.getAllRecords().corp_notifs).toEqual([{ id: "n1", txt: "oi" }]);
    expect(avisos).toBeGreaterThan(0);
    fonte.emitir("registros/*", { action: "delete", record: { colecao: "s360_notifs", doc_id: "n1" } });
    await new Promise((r) => setTimeout(r, 450));
    expect(a.getAllRecords().corp_notifs).toEqual([]);
  });

  it("ao reconectar o tempo real, busca o que mudou e remove o que foi apagado", async () => {
    await s.semear("s360_tasks", "t1", { id: "t1", titulo: "A" });
    await s.semear("s360_tasks", "t2", { id: "t2", titulo: "B" });
    const a = novo(s);
    await a.pronto;
    const fonte = s.fontes[0];
    fonte.emitir("PB_CONNECT", { clientId: "c1" });
    await tick();
    // Enquanto esteve desconectado: t2 apagado e t1 alterado por outro usuário.
    s.regs.delete(await idRegistro("s360_tasks", "t2"));
    const id1 = await idRegistro("s360_tasks", "t1");
    s.regs.set(id1, { ...s.regs.get(id1), json: JSON.stringify({ id: "t1", titulo: "A2" }), updated: "2026-12-10 12:00:00.000Z" });
    fonte.emitir("PB_CONNECT", { clientId: "c2" });
    for (let i = 0; i < 20; i++) await tick();
    expect(a.getAllRecords().corp_tasks).toEqual([{ id: "t1", titulo: "A2" }]);
  });
});
