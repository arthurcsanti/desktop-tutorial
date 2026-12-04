// Sincronização com o Google Drive.
// Pasta "Máquina de Roteiro" no Drive do usuário:
//   Roteiros/<pasta>/Título.md <- um arquivo Markdown por roteiro, na pasta da sua classificação
//   Campanhas/, Lixeira/        <- campanhas e roteiros na lixeira
//   anexos/abc123.jpg           <- imagens e sons usados nos roteiros
//   configuracoes.json          <- listas personalizadas
// O escopo drive.file só dá acesso aos arquivos criados pelo próprio app.
// A chave de acesso (token) fica só na memória: some ao fechar a aba e nunca é gravada.

const SCOPE = 'https://www.googleapis.com/auth/drive.file';
const FOLDER_NAME = 'Máquina de Roteiro';
const API = 'https://www.googleapis.com/drive/v3';
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3';
const FOLDER_MIME = 'application/vnd.google-apps.folder';
const PARALLEL = 4; // pedidos ao mesmo tempo: rápido sem esbarrar no limite do Google
const RESUMABLE_FROM = 4 * 1024 * 1024; // o envio simples do Drive só aceita até 5 MB
const TRIES = 4;

let token = null;
let tokenExpires = 0;
let folders = {};
let gisPromise = null;

// Erro de login: interrompe a sincronização inteira (os outros erros pulam só o item).
class AuthError extends Error {}

export function loadGoogle() {
  gisPromise ||= new Promise((resolve, reject) => {
    if (window.google?.accounts?.oauth2) return resolve();
    const s = document.createElement('script');
    s.src = 'https://accounts.google.com/gsi/client';
    s.async = true;
    s.onload = () => resolve();
    s.onerror = () => {
      gisPromise = null;
      s.remove();
      reject(new Error('Não foi possível carregar o login do Google. Você está offline?'));
    };
    document.head.appendChild(s);
  });
  return gisPromise;
}

export const isConnected = () => !!token && Date.now() < tokenExpires;

export function disconnect() {
  if (token && window.google?.accounts?.oauth2) google.accounts.oauth2.revoke(token, () => {});
  token = null;
  tokenExpires = 0;
  folders = {};
}

// Precisa ser chamada a partir de um clique: o Google abre uma janela de login.
// silent: reconexão de quem já autorizou — não pede para escolher a conta de novo.
export function connect(clientId, { silent = false } = {}) {
  if (!window.google?.accounts?.oauth2) {
    return Promise.reject(new Error('O login do Google ainda está carregando. Tente de novo em instantes.'));
  }
  if (!/^[\w-]+\.apps\.googleusercontent\.com$/.test(clientId)) {
    return Promise.reject(new Error('O ID do cliente não parece certo: ele termina em ".apps.googleusercontent.com".'));
  }
  return new Promise((resolve, reject) => {
    const client = google.accounts.oauth2.initTokenClient({
      client_id: clientId,
      scope: SCOPE,
      callback: (resp) => {
        if (resp.error) return reject(new Error(resp.error_description || resp.error));
        // Se a pessoa desmarcou a permissão na tela do Google, não adianta seguir.
        if (google.accounts.oauth2.hasGrantedAllScopes && !google.accounts.oauth2.hasGrantedAllScopes(resp, SCOPE)) {
          return reject(new Error('Faltou marcar a permissão de arquivos do Drive na tela do Google.'));
        }
        token = resp.access_token;
        tokenExpires = Date.now() + (Number(resp.expires_in || 3600) - 60) * 1000;
        resolve();
      },
      error_callback: (err) => reject(new Error(
        err?.type === 'popup_failed_to_open' ? 'O navegador bloqueou a janela do Google. Libere pop-ups para este site.'
          : err?.type === 'popup_closed' ? 'Login cancelado.'
            : err?.message || err?.type || 'Login cancelado.')),
    });
    client.requestAccessToken({ prompt: silent ? '' : 'select_account' });
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Pedido ao Drive com nova tentativa quando o Google pede calma (429), falha (5xx) ou a rede oscila.
async function api(url, opts = {}) {
  for (let attempt = 1; ; attempt++) {
    if (!isConnected()) throw new AuthError('Sessão do Google expirada. Conecte de novo.');
    let res;
    try {
      res = await fetch(url, { ...opts, headers: { Authorization: `Bearer ${token}`, ...(opts.headers || {}) } });
    } catch (e) {
      if (attempt >= TRIES || !navigator.onLine) throw new Error('Sem conexão com o Google Drive.');
      await sleep(400 * 2 ** attempt + Math.random() * 300);
      continue;
    }
    if (res.ok) return res;
    if (res.status === 401) {
      token = null;
      throw new AuthError('Sessão do Google expirada. Conecte de novo.');
    }
    const text = (await res.text().catch(() => '')).slice(0, 300);
    const busy = res.status === 429 || res.status >= 500 || (res.status === 403 && /rateLimit|userRateLimit/i.test(text));
    if (busy && attempt < TRIES) {
      const wait = Number(res.headers.get('Retry-After')) * 1000 || 500 * 2 ** attempt;
      await sleep(Math.min(wait, 20000) + Math.random() * 300);
      continue;
    }
    if (res.status === 403 && /storageQuotaExceeded/i.test(text)) throw new Error('Seu Google Drive está sem espaço.');
    if (res.status === 403 && /accessNotConfigured|has not been used/i.test(text)) throw new Error('A API do Google Drive não está ativada no seu projeto do Google Cloud.');
    let msg = text;
    try { msg = JSON.parse(text).error?.message || text; } catch { /* resposta sem JSON */ }
    throw new Error(`Google Drive respondeu ${res.status}: ${msg.slice(0, 160)}`);
  }
}

// Roda fn para cada item, até `limit` de cada vez.
async function pool(items, limit, fn) {
  const queue = [...items];
  const worker = async () => { while (queue.length) await fn(queue.shift()); };
  await Promise.all(Array.from({ length: Math.min(limit, queue.length) }, worker));
}

const q = (s) => s.replace(/\\/g, '\\\\').replace(/'/g, "\\'");

// Guarda a promessa (não só o resultado): dois roteiros da mesma pasta nova não criam a pasta duas vezes.
function ensureFolder(name, parent) {
  const key = (parent || '') + '/' + name;
  folders[key] ||= (async () => {
    const query = `name='${q(name)}' and mimeType='${FOLDER_MIME}' and trashed=false` + (parent ? ` and '${parent}' in parents` : '');
    const res = await api(`${API}/files?q=${encodeURIComponent(query)}&fields=files(id)&spaces=drive`);
    const { files } = await res.json();
    if (files.length) return files[0].id;
    const created = await api(`${API}/files?fields=id`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, mimeType: FOLDER_MIME, parents: parent ? [parent] : undefined }),
    });
    return (await created.json()).id;
  })().catch((e) => { delete folders[key]; throw e; });
  return folders[key];
}

// Todos os arquivos que o app criou, em qualquer subpasta (o escopo drive.file só mostra esses).
async function listAll() {
  const query = `trashed=false and mimeType!='${FOLDER_MIME}'`;
  const files = [];
  let pageToken = '';
  do {
    const res = await api(
      `${API}/files?q=${encodeURIComponent(query)}&pageSize=1000&fields=nextPageToken,files(id,name,modifiedTime,appProperties,parents)` +
        (pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''),
    );
    const data = await res.json();
    files.push(...(data.files || []));
    pageToken = data.nextPageToken || '';
  } while (pageToken);
  return files;
}

// Garante a sequência de pastas (ex.: Roteiros/Canal/Série 1) e devolve o id da última.
async function ensurePath(root, parts) {
  let parent = root;
  for (const part of parts) parent = await ensureFolder(part.replace(/[\\/]+/g, '-').slice(0, 120), parent);
  return parent;
}

const moveQuery = (add, remove) => `addParents=${encodeURIComponent(add)}${remove ? `&removeParents=${encodeURIComponent(remove)}` : ''}`;

// Move um arquivo para outra pasta sem mexer no conteúdo.
async function moveFile(f, dest) {
  const remove = (f.parents || []).filter((p) => p !== dest).join(',');
  const res = await api(`${API}/files/${f.id}?${moveQuery(dest, remove)}&fields=id,modifiedTime,parents`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  });
  return res.json();
}

async function upload({ fileId, name, parent, mimeType, appProperties, body, move }) {
  const metadata = { name, mimeType, appProperties };
  if (!fileId) metadata.parents = [parent];
  const blob = body instanceof Blob ? body : new Blob([body], { type: mimeType });
  const path = `${UPLOAD}/files${fileId ? '/' + fileId : ''}`;
  const tail = `&fields=id,modifiedTime${move ? '&' + moveQuery(move.add, move.remove) : ''}`;
  const method = fileId ? 'PATCH' : 'POST';

  // Arquivo grande: envio em duas etapas (o Google devolve um endereço e o conteúdo vai para ele).
  if (blob.size > RESUMABLE_FROM) {
    const start = await api(`${path}?uploadType=resumable${tail}`, {
      method,
      headers: { 'Content-Type': 'application/json; charset=UTF-8', 'X-Upload-Content-Type': mimeType },
      body: JSON.stringify(metadata),
    });
    const session = start.headers.get('Location');
    if (session) return (await api(session, { method: 'PUT', headers: { 'Content-Type': mimeType }, body: blob })).json();
    if (blob.size > 5 * 1024 * 1024) throw new Error('O Google Drive não aceitou o envio do arquivo grande.');
  }

  const boundary = 'mr' + (crypto.randomUUID?.().replace(/-/g, '') || Math.random().toString(36).slice(2));
  const multipart = new Blob([
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n`,
    `--${boundary}\r\nContent-Type: ${mimeType}\r\n\r\n`,
    blob,
    `\r\n--${boundary}--`,
  ]);
  const res = await api(`${path}?uploadType=multipart${tail}`, {
    method,
    headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
    body: multipart,
  });
  return res.json();
}

const downloadText = async (id) => (await api(`${API}/files/${id}?alt=media`)).text();
const downloadBlob = async (id) => (await api(`${API}/files/${id}?alt=media`)).blob();
const trashFile = (id) => api(`${API}/files/${id}`, {
  method: 'PATCH',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ trashed: true }),
});

// Sincroniza roteiros e imagens. io traz as funções do app:
//   toMd(script) -> string, fromMd(text, {id, fallbackTitle}) -> script,
//   fileName(script), localFiles() -> [{path, blob}], needPaths -> [paths], saveBlob(path, blob),
//   configGet / configSaved / configPulled para o configuracoes.json,
//   conflict(script): chamado antes de a versão do Drive substituir uma edição local,
//   progress(feitos, total): andamento, para mostrar na tela.
// Devolve { save: [roteiros para gravar], remove: [ids para apagar], errors: [{ what, message }],
//           stats: { sent, received, moved, deleted, files } }.
export async function sync(scripts, io) {
  const root = await ensureFolder(FOLDER_NAME);
  const [remote, anexos] = await Promise.all([listAll(), ensureFolder('anexos', root)]);
  const byId = new Map();
  const unknown = [];
  const remoteFiles = new Map();
  let remoteConfig = null;
  for (const f of remote) {
    const id = f.appProperties?.mrId;
    if (id) byId.set(id, f);
    else if (f.appProperties?.mrConfig) remoteConfig = f;
    else if ((f.parents || []).includes(anexos)) remoteFiles.set(f.name, f);
    else if (/\.(md|markdown)$/i.test(f.name) && (f.parents || []).includes(root)) unknown.push(f);
  }

  const save = [];
  const remove = [];
  const errors = [];
  const stats = { sent: 0, received: 0, moved: 0, deleted: 0, files: 0 };
  const keep = (s) => { if (!save.includes(s)) save.push(s); };

  // Cada roteiro mora na pasta da sua classificação: Roteiros/<pasta>, Campanhas ou Lixeira.
  const destOf = (s) => ensurePath(root, io.folderPath ? io.folderPath(s) : []);
  const place = async (s, f) => {
    const dest = await destOf(s);
    if ((f.parents || []).includes(dest)) return;
    const res = await moveFile(f, dest);
    if (s._sync) s._sync.modified = res.modifiedTime;
    stats.moved++;
    keep(s);
  };

  const pull = async (f, id) => {
    const r = io.fromMd(await downloadText(f.id), { id, fallbackTitle: f.name.replace(/\.(md|markdown)$/i, '') });
    // Editado fora do app (Obsidian, Drive): a data do arquivo vale mais.
    r.updatedAt = Math.max(r.updatedAt, Date.parse(f.modifiedTime) || 0);
    // "at" usa o relógio deste aparelho: edições daqui em diante contam como mudança local.
    r._sync = { fileId: f.id, at: Math.max(Date.now(), r.updatedAt), modified: f.modifiedTime };
    stats.received++;
    keep(r);
    return r;
  };

  const push = async (s, f) => {
    const at = s.updatedAt;
    const dest = await destOf(s);
    const misplaced = f && !(f.parents || []).includes(dest);
    const res = await upload({
      fileId: f?.id,
      name: io.fileName(s),
      parent: dest,
      move: misplaced ? { add: dest, remove: (f.parents || []).join(',') } : null,
      mimeType: 'text/markdown',
      appProperties: { mrId: s.id },
      body: io.toMd(s),
    });
    s._sync = { fileId: res.id, at, modified: res.modifiedTime };
    stats.sent++;
    keep(s);
  };

  // O que fazer com cada roteiro deste aparelho.
  const one = async (s, f) => {
    const meta = s._sync || {};
    if (s.purged) {
      if (f) { await trashFile(f.id); stats.deleted++; }
      remove.push(s.id);
      return;
    }
    if (!f) {
      if (meta.fileId && s.updatedAt <= meta.at) remove.push(s.id); // apagado em outro aparelho
      else await push(s);
      return;
    }
    const remoteChanged = f.modifiedTime !== meta.modified;
    const localChanged = s.updatedAt > (meta.at || 0);
    if (localChanged && (!remoteChanged || s.updatedAt >= Date.parse(f.modifiedTime))) return push(s, f);
    if (remoteChanged) {
      // Mudou nos dois lados e a versão do Drive é a mais nova: a daqui vira uma cópia, nada se perde.
      if (localChanged && meta.fileId) io.conflict?.(s);
      return place(await pull(f, s.id), f);
    }
    return place(s, f); // sem mudanças: só confere se está na pasta certa
  };

  const jobs = [];
  for (const s of scripts) {
    const f = byId.get(s.id);
    byId.delete(s.id);
    jobs.push({ what: s.title || 'Sem título', run: () => one(s, f) });
  }
  for (const f of byId.values()) jobs.push({ what: f.name, run: async () => place(await pull(f, f.appProperties.mrId), f) });
  for (const f of unknown) {
    jobs.push({ what: f.name, run: async () => {
      const r = await pull(f);
      await api(`${API}/files/${f.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ appProperties: { mrId: r.id } }),
      });
      await place(r, f);
    } });
  }

  let done = 0;
  // Um item com problema não trava os outros: fica anotado e a sincronização segue.
  const guarded = async (job) => {
    try {
      await job.run();
    } catch (e) {
      if (e instanceof AuthError) throw e;
      errors.push({ what: job.what, message: e.message });
    }
    io.progress?.(++done, jobs.length);
  };
  io.progress?.(0, jobs.length);
  await pool(jobs, PARALLEL, guarded);

  // Configurações do usuário (listas personalizadas, som): um configuracoes.json legível.
  if (io.configGet) {
    try {
      const { data: cfg, sync: cs } = await io.configGet();
      const f = remoteConfig;
      const pushCfg = async (fileId) => {
        const res = await upload({ fileId, name: 'configuracoes.json', parent: root, mimeType: 'application/json', appProperties: { mrConfig: '1' }, body: JSON.stringify(cfg, null, 2) });
        await io.configSaved({ fileId: res.id, at: cfg.updatedAt, modified: res.modifiedTime });
      };
      if (!f) {
        if (cfg.updatedAt) await pushCfg();
      } else {
        const remoteChanged = f.modifiedTime !== cs.modified;
        const localChanged = cfg.updatedAt > (cs.at || 0);
        if (localChanged && (!remoteChanged || cfg.updatedAt >= Date.parse(f.modifiedTime))) await pushCfg(f.id);
        else if (remoteChanged) {
          const r = JSON.parse(await downloadText(f.id));
          await io.configPulled(r, { fileId: f.id, at: Math.max(Date.now(), r.updatedAt || 0), modified: f.modifiedTime });
        }
      }
    } catch (e) {
      if (e instanceof AuthError) throw e;
      errors.push({ what: 'configuracoes.json', message: e.message });
    }
  }

  // Imagens e sons: envia os que faltam lá, baixa os que faltam aqui.
  const local = await io.localFiles();
  const nameOf = (path) => path.replace(/^anexos\//, '');
  const localNames = new Set(local.map((f) => nameOf(f.path)));
  const fileJobs = [];
  for (const f of local) {
    const name = nameOf(f.path);
    if (remoteFiles.has(name)) continue;
    fileJobs.push({ what: name, run: () => upload({ name, parent: anexos, mimeType: f.blob.type || 'application/octet-stream', body: f.blob }) });
  }
  for (const path of io.needPaths([...scripts, ...save])) {
    const name = nameOf(path);
    const f = remoteFiles.get(name);
    if (f && !localNames.has(name)) fileJobs.push({ what: name, run: async () => io.saveBlob(path, await downloadBlob(f.id)) });
  }
  await pool(fileJobs, PARALLEL, async (job) => {
    try {
      await job.run();
      stats.files++;
    } catch (e) {
      if (e instanceof AuthError) throw e;
      errors.push({ what: job.what, message: e.message });
    }
  });

  return { save, remove, errors, stats };
}
