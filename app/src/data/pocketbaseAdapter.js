// Fonte de dados no banco próprio da VPS (PocketBase) — substitui o
// Firestore com o MESMO contrato do firebaseAdapter.js (getAllRecords,
// saveRecord, subscribe, recordCarregado...), então o resto do app não muda.
//
// Banco: uma tabela só, "registros" = {colecao, doc_id, json, updated}, que
// espelha 1:1 os documentos do Firestore ({json, updatedAt}) — inclusive os
// nomes das coleções (s360_claims, s360_config...). Ver idRegistro.js.
//
// Diferenças em relação ao Firestore, todas tratadas aqui:
//   - não há cobrança por leitura, então o 1º carregamento baixa tudo em
//     páginas e o tempo real (SSE) avisa só as mudanças;
//   - a fila de gravação é própria: uma de cada vez, na ordem em que foram
//     feitas, repetindo sozinha se a rede cair (o Firestore fazia isso por
//     dentro) — o aviso "Salvando no servidor..." continua igual;
//   - ao reconectar o tempo real, busca o que mudou enquanto esteve fora.
import { CONFIG_COLLECTION, RECORD_SPECS } from "./schema";
import { idRegistro } from "./idRegistro";

const COLECAO_PB = "registros";
const POR_PAGINA = 1000;
const PAGINAS_EM_PARALELO = 6;
const CHUNK = 400; // operações por lote (o servidor aceita até 500)

export function pocketbaseEnvConfigured() {
  return Boolean(import.meta.env.VITE_PB_URL && import.meta.env.VITE_PB_APP_USER && import.meta.env.VITE_PB_APP_PASS);
}

export function createPocketbaseAdapter(opts = {}) {
  const URL_BASE = String(opts.url || import.meta.env.VITE_PB_URL).replace(/\/$/, "");
  const USUARIO = opts.usuario || import.meta.env.VITE_PB_APP_USER;
  const SENHA = opts.senha || import.meta.env.VITE_PB_APP_PASS;
  const fetchFn = opts.fetch || ((...a) => fetch(...a));
  const EventSourceImpl = opts.EventSource || (typeof EventSource !== "undefined" ? EventSource : null);
  const espera = opts.espera || ((ms) => new Promise((r) => setTimeout(r, ms)));

  const keyDaColecao = {};
  Object.keys(RECORD_SPECS).forEach((k) => { keyDaColecao[RECORD_SPECS[k].col] = k; });

  // ---------- caches (mesma lógica do firebaseAdapter) ----------
  const recordCache = {};
  const remoteJsonCache = {};
  const ultimoEnviado = {};
  Object.keys(RECORD_SPECS).forEach((k) => { recordCache[k] = {}; remoteJsonCache[k] = {}; ultimoEnviado[k] = {}; });
  const configCache = {};
  const configJsonRemoto = {};
  const configJsonEnviado = {};
  let carregado = false;
  let ultimoUpdated = ""; // maior "updated" visto — base da ressincronização

  const listeners = new Set();
  let notifyAgendado = false;
  function notify() { listeners.forEach((fn) => fn()); }
  function agendarNotify() {
    if (notifyAgendado) return;
    notifyAgendado = true;
    setTimeout(() => { notifyAgendado = false; notify(); }, 400);
  }

  const syncStatus = { pending: 0, pendingSince: null, error: null };
  const statusListeners = new Set();
  function notifyStatus() { statusListeners.forEach((fn) => fn()); }
  function writeStarted() {
    if (!syncStatus.pending) syncStatus.pendingSince = Date.now();
    syncStatus.pending++;
    notifyStatus();
  }
  function writeFinished(err) {
    syncStatus.pending = Math.max(0, syncStatus.pending - 1);
    if (!syncStatus.pending) syncStatus.pendingSince = null;
    syncStatus.error = err ? ((err && err.message) || String(err)) : (syncStatus.pending ? syncStatus.error : null);
    notifyStatus();
  }
  if (typeof window !== "undefined" && window.addEventListener) {
    window.addEventListener("beforeunload", (ev) => {
      if (!syncStatus.pending) return;
      ev.preventDefault();
      ev.returnValue = "";
    });
  }

  // Disjuntor contra gravação em laço — igual ao firebaseAdapter.
  const LIMITE_POR_MINUTO = 120;
  const historicoGravacoes = {};
  function disjuntorAberto(key, id) {
    const k = key + "/" + id;
    const agora = Date.now();
    const lista = (historicoGravacoes[k] || []).filter((t) => agora - t < 60000);
    if (lista.length >= LIMITE_POR_MINUTO) {
      historicoGravacoes[k] = lista;
      if (!syncStatus.error) {
        console.warn("[pocketbaseAdapter] gravações repetidas bloqueadas em", k);
        syncStatus.error = "gravações repetidas bloqueadas — atualize a página (F5)";
        notifyStatus();
      }
      return true;
    }
    lista.push(agora);
    historicoGravacoes[k] = lista;
    return false;
  }

  // ---------- acesso ao servidor ----------
  let token = null;
  let loginEmAndamento = null;
  function login() {
    if (!loginEmAndamento) {
      loginEmAndamento = fetchFn(URL_BASE + "/api/collections/app_clientes/auth-with-password", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ identity: USUARIO, password: SENHA }),
      }).then(async (r) => {
        if (!r.ok) throw new Error("acesso ao servidor recusado (" + r.status + ")");
        token = (await r.json()).token;
        return token;
      }).finally(() => { loginEmAndamento = null; });
    }
    return loginEmAndamento;
  }
  // Erro de rede (sem resposta) vira {rede:true} — a fila tenta de novo.
  async function api(path, init = {}, repetiu = false) {
    if (!token) await login();
    let r;
    try {
      r = await fetchFn(URL_BASE + path, {
        ...init,
        headers: { "Content-Type": "application/json", Authorization: token, ...(init.headers || {}) },
      });
    } catch (e) {
      const err = new Error("sem conexão com o servidor");
      err.rede = true;
      err.causa = e;
      throw err;
    }
    if ((r.status === 401 || r.status === 403) && !repetiu) {
      token = null;
      return api(path, init, true);
    }
    return r;
  }
  // Renova a credencial uma vez por dia (ela vale 7 dias no servidor).
  setInterval(() => { if (token) login().catch(() => {}); }, 24 * 3600 * 1000);

  // ---------- aplicar um registro vindo do servidor ----------
  function aplicar(rec, removido) {
    if (!rec) return;
    if (rec.updated && rec.updated > ultimoUpdated) ultimoUpdated = rec.updated;
    const docId = rec.doc_id;
    if (rec.colecao === CONFIG_COLLECTION) {
      if (removido) { delete configJsonRemoto[docId]; return; }
      const json = rec.json;
      configJsonRemoto[docId] = json;
      if (configJsonEnviado[docId] !== undefined && configJsonEnviado[docId] !== json) delete configJsonEnviado[docId];
      try { configCache[docId] = JSON.parse(json); } catch { /* ignore */ }
      return;
    }
    const key = keyDaColecao[rec.colecao];
    if (!key) return;
    if (removido) {
      delete remoteJsonCache[key][docId];
      delete ultimoEnviado[key][docId];
      delete recordCache[key][docId];
      return;
    }
    const json = rec.json;
    remoteJsonCache[key][docId] = json;
    if (ultimoEnviado[key][docId] !== undefined && ultimoEnviado[key][docId] !== json) delete ultimoEnviado[key][docId];
    try { recordCache[key][docId] = JSON.parse(json); } catch { /* ignore */ }
  }

  // Busca todas as páginas de uma consulta, algumas em paralelo.
  async function buscarTodos(filtro, campos) {
    const base = `/api/collections/${COLECAO_PB}/records?perPage=${POR_PAGINA}&sort=id&fields=${campos}` +
      (filtro ? "&filter=" + encodeURIComponent(filtro) : "");
    const r1 = await api(base + "&page=1");
    if (!r1.ok) throw new Error("falha ao carregar (" + r1.status + ")");
    const p1 = await r1.json();
    const itens = [...p1.items];
    const total = p1.totalPages || 1;
    for (let p = 2; p <= total; p += PAGINAS_EM_PARALELO) {
      const lote = [];
      for (let q = p; q < p + PAGINAS_EM_PARALELO && q <= total; q++) {
        lote.push(api(base + "&skipTotal=1&page=" + q).then(async (r) => {
          if (!r.ok) throw new Error("falha ao carregar (" + r.status + ")");
          return (await r.json()).items;
        }));
      }
      (await Promise.all(lote)).forEach((arr) => itens.push(...arr));
    }
    return itens;
  }

  // Eventos de tempo real que chegarem durante a carga são guardados e
  // aplicados depois — senão a carga (mais velha) sobrescreveria a novidade.
  let bufferEventos = null;
  function aoEvento(action, record) {
    if (bufferEventos) { bufferEventos.push([action, record]); return; }
    aplicar(record, action === "delete");
    agendarNotify();
  }

  async function carregarTudo() {
    bufferEventos = [];
    try {
      const itens = await buscarTodos("", "colecao,doc_id,json,updated");
      itens.forEach((rec) => aplicar(rec, false));
    } finally {
      const pendentes = bufferEventos || [];
      bufferEventos = null;
      pendentes.forEach(([a, rec]) => aplicar(rec, a === "delete"));
    }
    carregado = true;
    notify();
  }

  // Depois de uma queda do tempo real: o que mudou + o que foi apagado.
  async function ressincronizar() {
    if (!carregado) return;
    const desde = ultimoUpdated;
    const mudados = desde
      ? await buscarTodos(`updated >= "${desde.replace(/"/g, "")}"`, "colecao,doc_id,json,updated")
      : [];
    mudados.forEach((rec) => aplicar(rec, false));
    const ids = await buscarTodos("", "colecao,doc_id");
    const existe = new Set(ids.map((x) => x.colecao + "/" + x.doc_id));
    Object.keys(RECORD_SPECS).forEach((key) => {
      const col = RECORD_SPECS[key].col;
      Object.keys(recordCache[key]).forEach((docId) => {
        // Só remove o que já estava confirmado no servidor (não o que ainda
        // está na minha fila de gravação).
        if (!existe.has(col + "/" + docId) && remoteJsonCache[key][docId] !== undefined) {
          aplicar({ colecao: col, doc_id: docId }, true);
        }
      });
    });
    notify();
  }

  // ---------- tempo real (SSE do PocketBase) ----------
  let fonte = null;
  let jaConectou = false;
  function conectarTempoReal() {
    if (!EventSourceImpl) return;
    fonte = new EventSourceImpl(URL_BASE + "/api/realtime");
    fonte.addEventListener("PB_CONNECT", async (ev) => {
      try {
        const { clientId } = JSON.parse(ev.data);
        const r = await api("/api/realtime", {
          method: "POST",
          body: JSON.stringify({ clientId, subscriptions: [COLECAO_PB + "/*"] }),
        });
        if (!r.ok) throw new Error("assinatura recusada (" + r.status + ")");
        if (jaConectou) await ressincronizar();
        jaConectou = true;
      } catch (e) {
        console.warn("[pocketbaseAdapter] tempo real:", e && e.message);
        // Fecha e tenta de novo daqui a pouco (o navegador só reabre
        // sozinho se a conexão cair, não se a assinatura falhar).
        try { fonte.close(); } catch { /* ignore */ }
        setTimeout(conectarTempoReal, 5000);
      }
    });
    fonte.addEventListener(COLECAO_PB + "/*", (ev) => {
      try {
        const { action, record } = JSON.parse(ev.data);
        aoEvento(action, record);
      } catch { /* ignore */ }
    });
  }

  // ---------- fila de gravação (uma de cada vez, na ordem) ----------
  let filaGravacao = Promise.resolve();
  function enfileirar(tarefa) {
    writeStarted();
    filaGravacao = filaGravacao.then(async () => {
      let tentativa = 0;
      for (;;) {
        try {
          await tarefa();
          writeFinished(null);
          return;
        } catch (e) {
          if (e && e.rede) {
            // Sem rede: mantém pendente (aviso na tela) e tenta de novo.
            tentativa++;
            await espera(Math.min(30000, 1000 * 2 ** Math.min(tentativa, 5)));
            continue;
          }
          console.warn("[pocketbaseAdapter] falha ao gravar:", e && e.message);
          if (e && e.aoFalhar) e.aoFalhar();
          writeFinished(e || new Error("falha ao gravar"));
          return;
        }
      }
    });
    return filaGravacao;
  }

  function erroComRecuperacao(msg, aoFalhar) {
    const e = new Error(msg);
    e.aoFalhar = aoFalhar;
    return e;
  }

  function erroDeResposta(r, msg, det) {
    if (r.status >= 500 || r.status === 429) {
      const e = new Error("servidor indisponível (" + r.status + ")");
      e.rede = true;
      return e;
    }
    return new Error(msg + " (" + r.status + ")" + (det ? " " + det : ""));
  }

  async function lote(requests) {
    return api("/api/batch", { method: "POST", body: JSON.stringify({ requests }) });
  }

  // Gravações (upsert) e exclusões vão no MESMO lote, de uma vez — como o
  // writeBatch do Firestore. O lote é tudo-ou-nada no servidor: se uma
  // exclusão falhar porque o registro já não existe (outro usuário apagou
  // antes), refaz as exclusões uma a uma, ignorando as que já não existem.
  async function enviarOps(colecao, slice) {
    const sets = slice.filter((op) => op.type === "set");
    const dels = slice.filter((op) => op.type === "delete");
    const reqSets = await Promise.all(sets.map(async (op) => ({
      method: "PUT",
      url: `/api/collections/${COLECAO_PB}/records`,
      body: { id: await idRegistro(colecao, op.id), colecao, doc_id: String(op.id), json: op.json },
    })));
    const idsDel = await Promise.all(dels.map((op) => idRegistro(colecao, op.id)));
    const reqDels = idsDel.map((id) => ({ method: "DELETE", url: `/api/collections/${COLECAO_PB}/records/${id}` }));
    if (!reqSets.length && !reqDels.length) return;

    const r = await lote([...reqSets, ...reqDels]);
    if (r.ok) return;
    let det = "";
    try { det = JSON.stringify(await r.json()).slice(0, 200); } catch { /* ignore */ }
    if (r.status >= 500 || r.status === 429 || !reqDels.length) throw erroDeResposta(r, "gravação recusada", det);

    // Plano B (alguma exclusão falhou): grava os upserts sozinhos e apaga
    // um a um, 404 = já não existia = ok.
    if (reqSets.length) {
      const r2 = await lote(reqSets);
      if (!r2.ok) throw erroDeResposta(r2, "gravação recusada");
    }
    for (const id of idsDel) {
      const r3 = await api(`/api/collections/${COLECAO_PB}/records/${id}`, { method: "DELETE" });
      if (!r3.ok && r3.status !== 404) throw erroDeResposta(r3, "exclusão recusada");
    }
  }

  // ---------- contrato do adapter ----------
  function getAllRecords() {
    const out = {};
    Object.keys(RECORD_SPECS).forEach((key) => {
      const spec = RECORD_SPECS[key];
      out[key] = spec.keyed ? { ...recordCache[key] } : Object.values(recordCache[key]);
    });
    return out;
  }
  function getAllConfig() { return { ...configCache }; }

  function saveRecord(key, value) {
    const spec = RECORD_SPECS[key];
    const nextMap = {};
    if (spec.keyed) Object.keys(value || {}).forEach((id) => { nextMap[id] = value[id]; });
    else (value || []).forEach((o) => { if (o && o.id != null) nextMap[o.id] = o; });

    const ops = [];
    Object.keys(nextMap).forEach((id) => {
      const json = JSON.stringify(nextMap[id]);
      if (remoteJsonCache[key][id] === json || ultimoEnviado[key][id] === json) return;
      if (disjuntorAberto(key, id)) return;
      ops.push({ type: "set", id, json });
    });
    Object.keys(recordCache[key]).forEach((id) => {
      if (!(id in nextMap)) ops.push({ type: "delete", id });
    });

    recordCache[key] = nextMap;
    if (!ops.length) return;
    ops.forEach((op) => { ultimoEnviado[key][op.id] = op.type === "delete" ? null : op.json; });

    for (let i = 0; i < ops.length; i += CHUNK) {
      const slice = ops.slice(i, i + CHUNK);
      enfileirar(async () => {
        try {
          await enviarOps(spec.col, slice);
        } catch (e) {
          if (e && e.rede) throw e;
          throw erroComRecuperacao(e.message, () => {
            // Recusada: libera o reenvio do mesmo conteúdo numa próxima gravação.
            slice.forEach((op) => {
              if (ultimoEnviado[key][op.id] === (op.type === "delete" ? null : op.json)) delete ultimoEnviado[key][op.id];
            });
          });
        }
        slice.forEach((op) => {
          const json = op.type === "delete" ? null : op.json;
          if (ultimoEnviado[key][op.id] !== json) return; // já há gravação mais nova
          if (op.type === "delete") delete remoteJsonCache[key][op.id];
          else remoteJsonCache[key][op.id] = op.json;
        });
      });
    }
  }

  function saveConfig(key, value) {
    configCache[key] = value;
    const json = JSON.stringify(value);
    if (configJsonRemoto[key] === json || configJsonEnviado[key] === json) return;
    if (disjuntorAberto("config", key)) return;
    configJsonEnviado[key] = json;
    enfileirar(async () => {
      try {
        await enviarOps(CONFIG_COLLECTION, [{ type: "set", id: key, json }]);
      } catch (e) {
        if (e && e.rede) throw e;
        throw erroComRecuperacao(e.message, () => {
          if (configJsonEnviado[key] === json) delete configJsonEnviado[key];
        });
      }
      if (configJsonEnviado[key] === json) configJsonRemoto[key] = json;
    });
  }

  // Início: tempo real primeiro (pra não perder nada durante a carga),
  // depois a carga completa. Se a carga falhar, tenta de novo.
  async function iniciar(tentativa = 0) {
    try {
      await login();
      if (!fonte) conectarTempoReal();
      await carregarTudo();
    } catch (e) {
      console.warn("[pocketbaseAdapter] carga inicial:", e && e.message);
      await espera(Math.min(30000, 2000 * 2 ** Math.min(tentativa, 4)));
      return iniciar(tentativa + 1);
    }
  }
  const pronto = iniciar();

  // Notificações arquivadas (servidor/manutencao/arquivar_notificacoes.py):
  // ficam fora da carga inicial e só são buscadas aqui, por página.
  async function consultarArquivo({ userId, pagina = 1, porPagina = 50 }) {
    const filtro = encodeURIComponent(`colecao="s360_notifs" && user_id="${String(userId).replace(/"/g, "")}"`);
    const r = await api(`/api/collections/registros_arquivo/records?filter=${filtro}&sort=-at&page=${pagina}&perPage=${porPagina}&fields=json`);
    if (!r.ok) throw new Error("Falha ao buscar arquivadas (" + r.status + ").");
    const d = await r.json();
    const itens = [];
    d.items.forEach((x) => { try { itens.push(JSON.parse(x.json)); } catch { /* ignore */ } });
    return { itens, total: d.totalItems, temMais: pagina < d.totalPages };
  }

  return {
    mode: "pocketbase",
    pronto,
    consultarArquivo,
    getAllRecords,
    getAllConfig,
    getSyncStatus() { return { ...syncStatus }; },
    recordCarregado() { return carregado; },
    subscribeStatus(onChange) { statusListeners.add(onChange); return () => statusListeners.delete(onChange); },
    saveRecord,
    saveConfig,
    subscribe(onChange) { listeners.add(onChange); return () => listeners.delete(onChange); },
    // Só para testes: aguarda a fila de gravação esvaziar.
    _aguardarGravacoes() { return filaGravacao; },
  };
}
