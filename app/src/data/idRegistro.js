// Id de um registro no banco da VPS (PocketBase): 15 primeiros caracteres
// hex do SHA-1 de "colecao/docId". É o MESMO cálculo do espelho
// Firebase -> VPS (servidor), então o app grava direto pelo id, sem
// precisar consultar antes qual registro corresponde a qual documento.
const cache = new Map();

function hex(buf) {
  return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function idRegistro(colecao, docId) {
  const chave = colecao + "/" + docId;
  const pronto = cache.get(chave);
  if (pronto) return pronto;
  const dig = await crypto.subtle.digest("SHA-1", new TextEncoder().encode(chave));
  const id = hex(dig).slice(0, 15);
  cache.set(chave, id);
  return id;
}
