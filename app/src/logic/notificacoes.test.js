import { describe, it, expect } from "vitest";
import { aplicarAlertaCI, aplicarAvisoDesempenho, resolverAlertasCI, resolverAlertasSuperados, tipoAlertaCI } from "./notificacoes";

let seq = 0;
const novoId = () => "n" + (++seq);
const at = (min) => new Date(Date.UTC(2026, 9, 28, 15, min)).toISOString();
const alerta = (notifs, tipo, min, userIds = ["bru"]) => aplicarAlertaCI(notifs, { taskId: "t1", userIds, tipo, texto: tipo, at: at(min), novoId });

describe("família de alertas de CI parada", () => {
  it("pedido de intervenção aberto bloqueia os alertas menores da mesma CI pra mesma pessoa", () => {
    let r = alerta([], "escalonamento_ci", 0);
    expect(r.enviados).toEqual(["bru"]);
    r = alerta(r.notifs, "sem_interacao", 10);
    expect(r.enviados).toEqual([]);
    r = alerta(r.notifs, "sem_interacao_criador", 20);
    expect(r.enviados).toEqual([]);
    expect(r.notifs).toHaveLength(1);
  });
  it("alerta repetido reaproveita a mesma notificação (contador), e não repete em 5 min", () => {
    let r = alerta([], "sem_interacao", 0);
    const id = r.notifs[0].id;
    expect(alerta(r.notifs, "sem_interacao", 3).enviados).toEqual([]);
    r = alerta(r.notifs, "sem_interacao", 10);
    expect(r.enviados).toEqual(["bru"]);
    expect(r.notifs).toHaveLength(1);
    expect(r.notifs[0]).toMatchObject({ id, read: false, at: at(10), contagem: 2, primeiroAlertaEm: at(0) });
    r = alerta(r.notifs, "sem_interacao", 20);
    expect(r.notifs).toHaveLength(1);
    expect(r.notifs[0].contagem).toBe(3);
    // Pedido de intervenção substitui o alerta comum (tipo diferente: registro novo).
    r = alerta(r.notifs, "escalonamento_ci", 21);
    expect(r.notifs.filter((n) => !n.tratadaEm).map((n) => n.tipo)).toEqual(["escalonamento_ci"]);
    expect(r.notifs.find((n) => n.tipo === "sem_interacao").resolvidaMotivo).toContain("substituída");
  });
  it("alerta reaproveitado volta limpo: não lido, sem 'avaliado', sem 'apagado'", () => {
    let r = alerta([], "escalonamento_ci", 0);
    const usado = { ...r.notifs[0], read: true, tratadaEm: at(1), avaliadoEm: at(1), apagadaEm: at(2), alarmeDispensado: true, resolvidaMotivo: "x" };
    r = alerta([usado], "escalonamento_ci", 30);
    expect(r.notifs).toHaveLength(1);
    const n = r.notifs[0];
    expect(n.read).toBe(false);
    ["tratadaEm", "avaliadoEm", "apagadaEm", "alarmeDispensado", "resolvidaMotivo"].forEach((k) => expect(n[k]).toBeUndefined());
  });
  it("aviso de desempenho: um por gestor/pessoa/dia, atualizado; dia seguinte = novo", () => {
    let id = 0;
    const base = { alvoId: "op1", novoId: () => "d" + (++id) };
    let n = aplicarAvisoDesempenho([], { ...base, gestores: ["g1", "g2"], texto: "A", at: at(0), hojeISO: "2026-10-28" });
    expect(n).toHaveLength(2);
    n = n.map((x) => ({ ...x, read: true }));
    n = aplicarAvisoDesempenho(n, { ...base, gestores: ["g1", "g2"], texto: "B", at: at(30), hojeISO: "2026-10-28" });
    expect(n).toHaveLength(2);
    expect(n.every((x) => x.text === "B" && x.read === false && x.contagem === 2)).toBe(true);
    n = aplicarAvisoDesempenho(n, { ...base, gestores: ["g1"], texto: "C", at: at(40), hojeISO: "2026-10-29" });
    expect(n).toHaveLength(3);
  });
  it("pessoas diferentes não se bloqueiam", () => {
    const r = alerta([], "escalonamento_ci", 0, ["bru"]);
    expect(alerta(r.notifs, "sem_interacao", 1, ["bru", "ana"]).enviados).toEqual(["ana"]);
  });
  it("Considerar resolve todos os alertas abertos da CI, de todo mundo", () => {
    let r = alerta([], "escalonamento_ci", 0, ["bru"]);
    r = alerta(r.notifs, "sem_interacao", 1, ["ana"]);
    const outra = { id: "x", taskId: "t2", userId: "bru", tipo: "sem_interacao", at: at(0) };
    const res = resolverAlertasCI([...r.notifs, outra], "t1", at(5), "interação considerada por Bruno até 16:03");
    expect(res.filter((n) => n.taskId === "t1").every((n) => n.tratadaEm && n.read)).toBe(true);
    expect(res.find((n) => n.id === "x").tratadaEm).toBeUndefined();
  });
  it("interação do destinatário ou conclusão resolvem sozinhas", () => {
    const n = { id: "a", taskId: "t1", userId: "bru", tipo: "sem_interacao", at: at(0) };
    const task = { id: "t1", origem: "ana", destinatarios: ["luiz"], status: "Pendente", createdAt: at(-30), comments: [], log: [], ciente: {} };
    expect(resolverAlertasSuperados([n], [task], at(1))[0].tratadaEm).toBeUndefined();
    const interagiu = { ...task, ciente: { luiz: at(2) } };
    expect(resolverAlertasSuperados([n], [interagiu], at(3))[0].resolvidaMotivo).toContain("interagiu");
    expect(resolverAlertasSuperados([n], [{ ...task, status: "Concluído" }], at(3))[0].resolvidaMotivo).toContain("concluída");
    const lista = [n];
    expect(resolverAlertasSuperados(lista, [task], at(1))).toBe(lista);
  });
  it("alerta aberto durante um Considerar ativo é resolvido; depois do prazo, não", () => {
    const n = { id: "a", taskId: "t1", userId: "bru", tipo: "escalonamento_ci", at: at(0) };
    const task = { id: "t1", origem: "ana", destinatarios: ["luiz"], status: "Pendente", createdAt: at(-30), comments: [], log: [], ciente: {}, interacaoConsiderada: { ate: at(60), at: at(-1), por: "bru" } };
    expect(resolverAlertasSuperados([n], [task], at(10))[0].resolvidaMotivo).toContain("considerada");
    expect(resolverAlertasSuperados([n], [task], at(61))[0].tratadaEm).toBeUndefined();
  });
  it("reconhece o alerta antigo pelo ⏱ no texto", () => {
    expect(tipoAlertaCI({ text: "⏱ CI-1 sem interação" })).toBe("sem_interacao");
    expect(tipoAlertaCI({ tipo: "agenda_feedback" })).toBeNull();
  });
});
