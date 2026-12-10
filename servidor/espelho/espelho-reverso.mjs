// Espelho INVERTIDO: VPS -> Firebase. Usado DEPOIS da virada, para manter o
// Firebase como cópia de segurança atualizada (volta rápida, se precisar).
//
// Lê o "livro de mudanças" (tabela mudancas, preenchida por
// pb_hooks/mudancas.pb.js) direto do arquivo do banco, em modo só leitura,
// e grava no Firebase o ESTADO ATUAL de cada registro alterado — então a
// ordem e repetições não importam, e retomar do ponto salvo é seguro.
//
// NUNCA rodar junto com o espelho normal (Firebase -> VPS): um alimentaria o
// outro em laço. O serviço systemd declara Conflicts= com o outro.
//
// Modo teste (TESTE=1): lê o banco de TESTE e grava numa coleção à parte
// do Firebase (zz_teste_espelho_reverso), sem tocar nos dados do sistema.
import { DatabaseSync } from "node:sqlite";
import { initializeApp } from "firebase/app";
import { getFirestore, doc, writeBatch, serverTimestamp } from "firebase/firestore";
import { getAuth, signInAnonymously } from "firebase/auth";
import { readFileSync, writeFileSync, existsSync } from "node:fs";

const TESTE = process.env.TESTE === "1";
const BANCO = TESTE ? "/opt/sinistro360/teste/pb_data/data.db" : "/opt/sinistro360/pb_data/data.db";
const CURSOR = TESTE ? "/opt/sinistro360/espelho-reverso-teste.cursor" : "/opt/sinistro360/espelho-reverso.cursor";
const STATUS = TESTE ? "/opt/sinistro360/espelho-reverso-teste-status.json" : "/opt/sinistro360/espelho-reverso-status.json";
const destino = (colecao) => (TESTE ? "zz_teste_espelho_reverso" : colecao);
const destinoId = (colecao, docId) => (TESTE ? colecao + "__" + docId : docId);

const log = (...a) => console.log(new Date().toISOString(), ...a);
const status = { inicio: new Date().toISOString(), cursor: 0, enviados: 0, ultimaGravacao: null, erros: 0, ultimoErro: null };
const salvarStatus = () => { try { writeFileSync(STATUS, JSON.stringify(status, null, 2)); } catch { /* ignore */ } };

const db = new DatabaseSync(BANCO, { readOnly: true });
const qMudancas = db.prepare("SELECT rowid AS seq, colecao, doc_id FROM mudancas WHERE rowid > ? ORDER BY rowid LIMIT 400");
const qAtual = db.prepare("SELECT json FROM registros WHERE colecao = ? AND doc_id = ?");

let cursor = existsSync(CURSOR) ? Number(readFileSync(CURSOR, "utf8").trim()) || 0 : 0;
status.cursor = cursor;

const app = initializeApp(JSON.parse(readFileSync(new URL("./firebase.json", import.meta.url), "utf8")));
const fs = getFirestore(app);
const auth = getAuth(app);
await signInAnonymously(auth);
log(`espelho invertido iniciado (${TESTE ? "MODO TESTE" : "PRODUÇÃO"}), a partir da mudança #${cursor}`);

async function rodada() {
  const linhas = qMudancas.all(cursor);
  if (!linhas.length) return false;
  // Estado atual de cada registro distinto da rodada.
  const vistos = new Map();
  linhas.forEach((l) => vistos.set(l.colecao + "\u0000" + l.doc_id, l));
  const batch = writeBatch(fs);
  vistos.forEach((l) => {
    const atual = qAtual.get(l.colecao, l.doc_id);
    const ref = doc(fs, destino(l.colecao), destinoId(l.colecao, l.doc_id));
    if (atual) batch.set(ref, { json: atual.json, updatedAt: serverTimestamp() });
    else batch.delete(ref);
  });
  try {
    await batch.commit();
  } catch (e) {
    if (e && e.code === "permission-denied") { try { await signInAnonymously(auth); } catch { /* ignore */ } }
    throw e;
  }
  cursor = linhas[linhas.length - 1].seq;
  writeFileSync(CURSOR, String(cursor));
  status.cursor = cursor;
  status.enviados += vistos.size;
  status.ultimaGravacao = new Date().toISOString();
  salvarStatus();
  log(`enviados ${vistos.size} registro(s) ao Firebase (até a mudança #${cursor})`);
  return true;
}

for (;;) {
  try {
    const teveAlgo = await rodada();
    if (!teveAlgo) await new Promise((r) => setTimeout(r, 2000));
  } catch (e) {
    status.erros++;
    status.ultimoErro = String((e && e.message) || e).slice(0, 300);
    salvarStatus();
    log("ERRO:", status.ultimoErro);
    await new Promise((r) => setTimeout(r, 10000));
  }
}
