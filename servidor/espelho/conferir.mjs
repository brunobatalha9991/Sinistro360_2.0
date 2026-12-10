// Conferência registro por registro: Firebase x VPS (somente leitura nos dois).
// Uso: node conferir.mjs   -> imprime diferenças e um resumo.
import { initializeApp } from "firebase/app";
import { getFirestore, collection, getDocs } from "firebase/firestore";
import { getAuth, signInAnonymously } from "firebase/auth";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

const COLECOES = JSON.parse(readFileSync(new URL("./colecoes.json", import.meta.url), "utf8"));
const PB = "http://127.0.0.1:8090";
const idRegistro = (c, d) => createHash("sha1").update(c + "/" + d).digest("hex").slice(0, 15);

const senha = readFileSync("/opt/sinistro360/espelho.senha", "utf8").trim();
const tk = (await (await fetch(PB + "/api/collections/_superusers/auth-with-password", {
  method: "POST", headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ identity: "espelho@sinistro360.local", password: senha }),
})).json()).token;

async function vpsDaColecao(colecao) {
  const mapa = new Map();
  for (let page = 1; ; page++) {
    const r = await fetch(`${PB}/api/collections/registros/records?page=${page}&perPage=1000&skipTotal=1&fields=id,doc_id,json&filter=${encodeURIComponent(`colecao="${colecao}"`)}`, { headers: { Authorization: tk } });
    const d = await r.json();
    d.items.forEach((x) => mapa.set(x.doc_id, x));
    if (d.items.length < 1000) break;
  }
  return mapa;
}

const app = initializeApp(JSON.parse(readFileSync(new URL("./firebase.json", import.meta.url), "utf8")));
await signInAnonymously(getAuth(app));
const db = getFirestore(app);

let total = 0, iguais = 0, problemas = 0;
for (const c of COLECOES) {
  const [snap, vps] = await Promise.all([getDocs(collection(db, c)), vpsDaColecao(c)]);
  let dif = 0;
  snap.docs.forEach((d) => {
    total++;
    const data = d.data();
    const json = typeof data.json === "string" ? data.json : JSON.stringify(data);
    const v = vps.get(d.id);
    if (!v) { dif++; if (dif <= 3) console.log(`FALTA NA VPS  ${c}/${d.id}`); return; }
    if (v.id !== idRegistro(c, d.id)) { dif++; console.log(`ID ERRADO ${c}/${d.id}`); return; }
    if (v.json !== json) { dif++; if (dif <= 3) console.log(`CONTEÚDO DIFERENTE ${c}/${d.id}`); return; }
    iguais++;
    vps.delete(d.id);
  });
  vps.forEach((_v, docId) => { dif++; if (dif <= 3) console.log(`SOBRANDO NA VPS ${c}/${docId}`); });
  problemas += dif;
  console.log(`${dif ? "✗" : "✓"} ${c}: ${snap.size} no Firebase${dif ? `, ${dif} diferença(s)` : ", idênticos"}`);
}
console.log(`\nRESUMO: ${total} documentos no Firebase, ${iguais} idênticos na VPS, ${problemas} diferença(s).`);
process.exit(problemas ? 1 : 0);
