// Espelho Firebase -> VPS (PocketBase) do Sinistro360.
// Só LÊ do Firebase (nunca grava lá). Copia tudo e depois cada alteração em
// tempo real. Ao (re)conectar, apaga na VPS o que não existe mais no
// Firebase. Estado em /opt/sinistro360/espelho-status.json.
import { initializeApp } from "firebase/app";
import { getFirestore, collection, onSnapshot } from "firebase/firestore";
import { getAuth, signInAnonymously } from "firebase/auth";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";

const PB = "http://127.0.0.1:8090";
const COLECOES = [
  "s360_config",
  "s360_claims", "s360_users", "s360_tasks", "s360_notifs", "s360_demandas", "s360_overrides",
  "s360_responsabilidade_historico", "s360_ai_auditoria", "s360_ai_memorias", "s360_ai_feedback",
  "s360_email_estado", "s360_oficinas", "s360_oficina_ocorrencias", "s360_oficina_comunicacoes",
  "s360_seguradoras", "s360_seguradora_ocorrencias", "s360_seguradora_comunicacoes", "s360_clientes",
  "s360_cliente_ocorrencias", "s360_cliente_comunicacoes", "s360_public_tracking", "s360_agenda",
  "s360_agenda_feedback", "s360_acessos", "s360_conduta", "s360_ci_historico", "s360_desempenho_ritmo",
];

// Id do registro na VPS = 15 primeiros hex do sha1("colecao/docId"): o
// mesmo cálculo vale no app, sem precisar consultar antes de gravar.
export function idRegistro(colecao, docId) {
  return createHash("sha1").update(colecao + "/" + docId).digest("hex").slice(0, 15);
}

const log = (...a) => console.log(new Date().toISOString(), ...a);
const status = { inicio: new Date().toISOString(), colecoes: {}, ultimaGravacao: null, erros: 0, ultimoErro: null };
function salvarStatus() {
  try { writeFileSync("/opt/sinistro360/espelho-status.json", JSON.stringify(status, null, 2)); } catch { /* ignore */ }
}

// ---------- PocketBase ----------
let token = null;
async function autenticar() {
  const senha = readFileSync("/opt/sinistro360/espelho.senha", "utf8").trim();
  const r = await fetch(PB + "/api/collections/_superusers/auth-with-password", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ identity: "espelho@sinistro360.local", password: senha }),
  });
  if (!r.ok) throw new Error("login PocketBase " + r.status);
  token = (await r.json()).token;
}
async function pb(path, opts = {}, tentou = false) {
  if (!token) await autenticar();
  const r = await fetch(PB + path, { ...opts, headers: { "Content-Type": "application/json", Authorization: token, ...(opts.headers || {}) } });
  if (r.status === 401 && !tentou) { token = null; return pb(path, opts, true); }
  return r;
}

// Fila de alterações, enviada em lotes.
const fila = new Map(); // id -> {tipo:"set"|"del", corpo}
function enfileirar(colecao, docId, data) {
  const id = idRegistro(colecao, docId);
  if (data === null) fila.set(id, { tipo: "del", colecao });
  else {
    const at = data.updatedAt && typeof data.updatedAt.toDate === "function" ? data.updatedAt.toDate().toISOString() : "";
    const json = typeof data.json === "string" ? data.json : JSON.stringify(data);
    fila.set(id, { tipo: "set", colecao, corpo: { id, colecao, doc_id: String(docId), json, atualizado_fs: at } });
  }
}
let enviando = false;
async function descarregar() {
  if (enviando || !fila.size) return;
  enviando = true;
  try {
    const itens = [...fila.entries()].slice(0, 400);
    itens.forEach(([id]) => fila.delete(id));
    const sets = itens.filter(([, v]) => v.tipo === "set");
    const dels = itens.filter(([, v]) => v.tipo === "del");
    if (sets.length) {
      const r = await pb("/api/batch", { method: "POST", body: JSON.stringify({
        requests: sets.map(([, v]) => ({ method: "PUT", url: "/api/collections/registros/records", body: v.corpo })),
      }) });
      if (!r.ok) {
        const t = await r.text();
        sets.forEach(([id, v]) => { if (!fila.has(id)) fila.set(id, v); }); // tenta de novo
        throw new Error("batch " + r.status + " " + t.slice(0, 300));
      }
    }
    for (const [id] of dels) {
      const r = await pb("/api/collections/registros/records/" + id, { method: "DELETE" });
      if (!r.ok && r.status !== 404) throw new Error("delete " + r.status);
    }
    status.ultimaGravacao = new Date().toISOString();
  } catch (e) {
    status.erros++; status.ultimoErro = String(e && e.message || e).slice(0, 400);
    log("ERRO ao gravar na VPS:", status.ultimoErro);
    await new Promise((r) => setTimeout(r, 5000));
  } finally {
    enviando = false;
    salvarStatus();
  }
}
setInterval(descarregar, 1000);

// Remove da VPS o que não existe mais no Firebase (deletado com o espelho parado).
async function reconciliar(colecao, idsFirebase) {
  const existentes = [];
  for (let page = 1; ; page++) {
    const r = await pb(`/api/collections/registros/records?page=${page}&perPage=500&skipTotal=1&fields=id&filter=${encodeURIComponent(`colecao="${colecao}"`)}`);
    if (!r.ok) throw new Error("listar " + r.status);
    const d = await r.json();
    d.items.forEach((x) => existentes.push(x.id));
    if (d.items.length < 500) break;
  }
  const validos = new Set([...idsFirebase].map((id) => idRegistro(colecao, id)));
  let n = 0;
  for (const id of existentes) {
    if (!validos.has(id) && !fila.has(id)) { fila.set(id, { tipo: "del", colecao }); n++; }
  }
  if (n) log(`reconciliação ${colecao}: ${n} removidos na VPS`);
}

// ---------- Firebase (somente leitura) ----------
const app = initializeApp(JSON.parse(readFileSync(new URL("./firebase.json", import.meta.url), "utf8")));
const db = getFirestore(app);
const auth = getAuth(app);

function escutar(colecao, tentativa = 0) {
  let primeiro = true;
  const parar = onSnapshot(collection(db, colecao), (qs) => {
    tentativa = 0;
    qs.docChanges().forEach((ch) => enfileirar(colecao, ch.doc.id, ch.type === "removed" ? null : ch.doc.data()));
    status.colecoes[colecao] = { documentos: qs.size, atualizadoEm: new Date().toISOString() };
    if (primeiro) {
      primeiro = false;
      log(`${colecao}: ${qs.size} documentos carregados`);
      const ids = new Set(qs.docs.map((d) => d.id));
      reconciliar(colecao, ids).catch((e) => log("ERRO reconciliar", colecao, e.message));
    }
    salvarStatus();
  }, async (err) => {
    log("ERRO listener", colecao, err && err.message);
    status.erros++; status.ultimoErro = colecao + ": " + (err && err.message);
    salvarStatus();
    parar();
    const espera = Math.min(60000, 3000 * 2 ** tentativa);
    setTimeout(async () => {
      try { await signInAnonymously(auth); } catch (e) { log("ERRO login anônimo", e.message); }
      escutar(colecao, tentativa + 1);
    }, espera);
  });
}

await autenticar();
await signInAnonymously(auth);
log("conectado ao Firebase (somente leitura) e à VPS");
COLECOES.forEach((c) => escutar(c));
