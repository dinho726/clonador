#!/usr/bin/env node
/**
 * clonador — baixa uma pagina web e seus assets (CSS, JS, imagens, fontes, video)
 * e devolve uma interface navegavel offline.
 *
 * Dois modos:
 *   single (padrao) — um unico .html com tudo embutido (imagens/fontes em data URI)
 *   mirror          — pasta com a estrutura de arquivos preservada
 *
 * Zero dependencias. Node >= 18.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';

/* ------------------------------------------------------------------ */
/* argumentos                                                          */
/* ------------------------------------------------------------------ */

const HELP = `
clonador — clona a interface de um site para uso offline

USO
  node clonador.mjs <url> [opcoes]

OPCOES
  -o, --out <dir>       pasta de saida            (padrao: ./<host>)
  -m, --mirror          modo espelho (arquivos separados)
  -s, --single          modo arquivo unico        (padrao)
  -d, --depth <n>       segue links internos ate n niveis (padrao 0)
  -c, --concurrency <n> requisicoes em paralelo   (padrao 8)
  -t, --timeout <ms>    timeout por requisicao    (padrao 20000)
      --delay <ms>      pausa entre requisicoes   (padrao 60)
      --serve           sobe servidor local no fim (bom p/ JS modules)
      --port <n>        porta do servidor         (padrao 8123)
      --no-payload      nao baixa imagens citadas em JSON/payload (SPA)
      --max-images <n>  limite de imagens do payload (padrao 200)
      --mobile          usa user-agent de celular
  -q, --quiet           silencio
  -h, --help            esta ajuda

EXEMPLOS
  node clonador.mjs https://exemplo.com
  node clonador.mjs https://exemplo.com -m -d 2 -o meu-site
  node clonador.mjs https://exemplo.com --serve

Use apenas em sites que voce tem direito de copiar (seu, com permissao,
dominio publico, ou para estudo pessoal do layout).
`;

function parseArgs(argv) {
  const o = {
    url: null, out: null, mode: 'single', depth: 0, concurrency: 8,
    timeout: 20000, delay: 60, serve: false, port: 8123, mobile: false, quiet: false,
    payloadImages: true, maxImages: 200,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => argv[++i];
    switch (a) {
      case '-h': case '--help': console.log(HELP); process.exit(0);
      case '-o': case '--out': o.out = next(); break;
      case '-m': case '--mirror': o.mode = 'mirror'; break;
      case '-s': case '--single': o.mode = 'single'; break;
      case '-d': case '--depth': o.depth = Math.max(0, parseInt(next(), 10) || 0); break;
      case '-c': case '--concurrency': o.concurrency = Math.max(1, parseInt(next(), 10) || 8); break;
      case '-t': case '--timeout': o.timeout = Math.max(1000, parseInt(next(), 10) || 20000); break;
      case '--delay': o.delay = Math.max(0, parseInt(next(), 10) || 0); break;
      case '--port': o.port = parseInt(next(), 10) || 8123; break;
      case '--serve': o.serve = true; break;
      case '--no-payload': o.payloadImages = false; break;
      case '--max-images': o.maxImages = Math.max(0, parseInt(next(), 10) || 0); break;
      case '--mobile': o.mobile = true; break;
      case '-q': case '--quiet': o.quiet = true; break;
      default:
        if (a.startsWith('-')) { console.error(`opcao desconhecida: ${a}`); process.exit(2); }
        if (!o.url) o.url = a;
    }
  }
  if (!o.url) { console.log(HELP); process.exit(2); }
  if (!/^[a-z]+:\/\//i.test(o.url)) o.url = 'https://' + o.url;
  return o;
}

const opts = parseArgs(process.argv.slice(2));
const log = (...a) => { if (!opts.quiet) console.log(...a); };

const UA_DESKTOP =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
const UA_MOBILE =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 ' +
  '(KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';

/* ------------------------------------------------------------------ */
/* utilitarios                                                         */
/* ------------------------------------------------------------------ */

const hash8 = (s) => crypto.createHash('sha1').update(s).digest('hex').slice(0, 8);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const SKIP_SCHEME = /^(?:data:|blob:|about:|javascript:|mailto:|tel:|sms:|whatsapp:|chrome:|file:)/i;

/**
 * Atributos vem escapados no HTML (ex.: https:&#x2F;&#x2F;cdn... ou ?a=1&amp;b=2).
 * O navegador decodifica antes de resolver a URL; nos precisamos fazer o mesmo.
 */
function decodeEntities(s) {
  return s
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => safeFromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => safeFromCodePoint(parseInt(d, 10)))
    .replace(/&quot;/gi, '"')
    .replace(/&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&amp;/gi, '&');
}

function safeFromCodePoint(n) {
  try { return String.fromCodePoint(n); } catch { return ''; }
}

function normalize(raw, base) {
  if (raw == null) return null;
  let t = String(raw).trim();
  if (t.includes('&')) t = decodeEntities(t).trim();
  // url(#gradiente) / url(%23gradiente) = referencia ao proprio documento (SVG),
  // nunca um arquivo para baixar; data:/javascript:/mailto: tambem ficam de fora
  if (!t || !/[a-z0-9]/i.test(t) || t.startsWith('#') || /^%23/i.test(t) || SKIP_SCHEME.test(t)) return null;
  try {
    const u = new URL(t, base);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    u.hash = '';
    // /pagina e /pagina/ sao a mesma pagina -> evita clones duplicados
    if (u.pathname.length > 1 && u.pathname.endsWith('/')) u.pathname = u.pathname.slice(0, -1);
    return u.href;
  } catch { return null; }
}

const MIME_EXT = {
  'text/html': '.html', 'application/xhtml+xml': '.html',
  'text/css': '.css', 'text/javascript': '.js', 'application/javascript': '.js',
  'application/json': '.json', 'application/manifest+json': '.webmanifest',
  'image/png': '.png', 'image/jpeg': '.jpg', 'image/gif': '.gif',
  'image/svg+xml': '.svg', 'image/webp': '.webp', 'image/avif': '.avif',
  'image/x-icon': '.ico', 'image/vnd.microsoft.icon': '.ico', 'image/bmp': '.bmp',
  'font/woff': '.woff', 'font/woff2': '.woff2', 'font/ttf': '.ttf',
  'font/otf': '.otf', 'application/font-woff': '.woff', 'application/font-woff2': '.woff2',
  'video/mp4': '.mp4', 'video/webm': '.webm', 'audio/mpeg': '.mp3',
  'audio/ogg': '.ogg', 'audio/wav': '.wav',
};

const RESERVED = /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i;

function safeName(name) {
  let s = String(name).replace(/[<>:"\\|?*\x00-\x1f]/g, '_').replace(/^\.+$/, '_');
  if (!s) s = '_';
  if (RESERVED.test(s)) s = '_' + s;
  if (s.length > 90) {
    const ext = path.extname(s).slice(0, 12);
    s = s.slice(0, 90 - ext.length - 9) + '-' + hash8(s) + ext;
  }
  return s;
}

function decodePath(p) {
  try { return decodeURIComponent(p); } catch { return p; }
}

function decodeText(buf, contentType) {
  let charset = /charset=["']?([\w-]+)/i.exec(contentType || '')?.[1];
  if (!charset) {
    const head = buf.subarray(0, 4096).toString('latin1');
    charset = /<meta[^>]+charset=["']?([\w-]+)/i.exec(head)?.[1];
  }
  try { return new TextDecoder((charset || 'utf-8').toLowerCase()).decode(buf); }
  catch { return new TextDecoder('utf-8').decode(buf); }
}

function relUrl(fromFile, toFile) {
  let r = path.relative(path.dirname(fromFile), toFile).split(path.sep).join('/');
  if (!r.startsWith('.')) r = './' + r;
  return r;
}

/* ------------------------------------------------------------------ */
/* HTTP                                                                */
/* ------------------------------------------------------------------ */

let reqCount = 0;
let lastReqAt = 0;

async function throttle() {
  if (opts.delay > 0) {
    const wait = Math.max(0, lastReqAt + opts.delay - Date.now());
    if (wait > 0) await sleep(wait);
  }
  lastReqAt = Date.now();
}

async function fetchRaw(url, { retries = 2 } = {}) {
  for (let attempt = 0; attempt <= retries; attempt++) {
    await throttle();
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), opts.timeout);
    try {
      const res = await fetch(url, {
        redirect: 'follow',
        signal: ac.signal,
        headers: {
          'user-agent': opts.mobile ? UA_MOBILE : UA_DESKTOP,
          'accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
          'accept-language': 'pt-BR,pt;q=0.9,en;q=0.8',
          'accept-encoding': 'gzip, deflate, br',
        },
      });
      reqCount++;
      const buf = Buffer.from(await res.arrayBuffer());
      return {
        ok: res.ok,
        status: res.status,
        mime: (res.headers.get('content-type') || '').toLowerCase(),
        finalUrl: res.url || url,
        buf,
      };
    } catch (err) {
      if (attempt === retries) return { ok: false, status: 0, mime: '', finalUrl: url, buf: Buffer.alloc(0), error: err.message };
      await sleep(300 * (attempt + 1));
    } finally {
      clearTimeout(timer);
    }
  }
}

/* ------------------------------------------------------------------ */
/* extracao de referencias                                             */
/* ------------------------------------------------------------------ */

const ATTR_RE =
  /(\b(?:src|poster|data-src|data-lazy-src|data-original|data-bg|data-background|data-image|data-thumb|data-poster)\s*=\s*)(["'])([\s\S]*?)\2/gi;
const LINK_TAG_RE = /<link\b[^>]*>/gi;
const HREF_IN_TAG_RE = /(\bhref\s*=\s*)(["'])([\s\S]*?)\2/i;
const SRCSET_RE = /(\bsrcset\s*=\s*)(["'])([\s\S]*?)\2/gi;
const STYLE_ATTR_RE = /(\bstyle\s*=\s*)(["'])([\s\S]*?)\2/gi;
const STYLE_BLOCK_RE = /(<style\b[^>]*>)([\s\S]*?)(<\/style>)/gi;
const URL_FUNC_RE = /url\(\s*(['"]?)([^'")]*?)\1\s*\)/gi;
const CSS_IMPORT_RE = /(@import\s+)(['"])([^'"]+)\2/gi;
const ANCHOR_RE = /<a\b[^>]*?\bhref\s*=\s*(["'])([\s\S]*?)\1/gi;

// src de iframe/object/embed pode legitimamente responder com HTML
const HTML_EMBED_RE = /<(?:iframe|object|embed)\b[^>]*?\bsrc\s*=\s*(["'])([\s\S]*?)\1/gi;
const htmlAllowed = new Set();

/**
 * Sites SPA (Next/Nuxt) entregam o HTML com um payload JSON embutido que contem
 * as imagens reais (produto, capa, avatar). Elas nao aparecem em nenhum <img>,
 * entao sem isto o clone offline abre com as imagens quebradas.
 */
const PAYLOAD_IMG_RE = /https?:\/\/[^\s"'\\<>(){}[\]]{4,300}?\.(?:png|jpe?g|webp|gif|avif|svg|bmp)(?:\?[^\s"'\\<>]*)?/gi;

function payloadImageUrls(html) {
  if (!opts.payloadImages || opts.maxImages <= 0) return [];
  const decoded = decodeEntities(html);
  const found = new Set();
  for (const m of decoded.matchAll(PAYLOAD_IMG_RE)) {
    const n = normalize(m[0], 'https://payload.invalid/');
    if (n) found.add(n);
    if (found.size >= opts.maxImages) break;
  }
  return [...found];
}

// a mesma URL pode aparecer escapada (&#x2F;), como &#47; ou como \\/ em JSON
function escapeUrlRegex(url) {
  let out = '';
  for (const ch of url) {
    if (ch === '/') out += '(?:/|&#x2F;|&#47;|\\\\/)';
    else if (ch === '=') out += '(?:=|&#x3D;|&#61;)';
    else if (ch === '&') out += '(?:&|&amp;)';
    else if (ch === '?') out += '(?:\\?|&#x3F;)';
    else out += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }
  return out;
}

function markHtmlEmbeds(html, base) {
  for (const m of html.matchAll(HTML_EMBED_RE)) {
    const n = normalize(m[2], base);
    if (n) htmlAllowed.add(n);
  }
}

/**
 * SPA/rewrite fallback: rota inexistente responde 200 com o index.html.
 * Se pedimos imagem/css/js e veio HTML, o asset nao existe de verdade.
 */
function isFallbackHtml(url, mime) {
  const m = (mime || '').split(';')[0].trim().toLowerCase();
  if (m !== 'text/html' && m !== 'application/xhtml+xml') return false;
  if (htmlAllowed.has(url)) return false;
  const ext = path.extname(new URL(url).pathname).toLowerCase();
  return !/^\.(?:html?|xhtml|php|asp|aspx|jsp|cfm|shtml)$/.test(ext);
}

function splitSrcset(value) {
  return String(value)
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => {
      const sp = part.split(/\s+/);
      return { url: sp[0], desc: sp.slice(1).join(' ') };
    });
}

function cssRefs(css) {
  const out = [];
  for (const m of css.matchAll(URL_FUNC_RE)) if (m[2]) out.push(m[2]);
  for (const m of css.matchAll(CSS_IMPORT_RE)) out.push(m[3]);
  return out;
}

function htmlAssetRefs(html, baseUrl) {
  const out = new Set();
  const push = (raw) => { const n = normalize(raw, baseUrl); if (n) out.add(n); };
  for (const m of html.matchAll(ATTR_RE)) push(m[3]);
  for (const tag of html.matchAll(LINK_TAG_RE)) {
    const h = HREF_IN_TAG_RE.exec(tag[0]);
    if (h) push(h[3]);
  }
  for (const m of html.matchAll(SRCSET_RE)) splitSrcset(m[2]).forEach((i) => push(i.url));
  for (const m of html.matchAll(STYLE_ATTR_RE)) cssRefs(m[2]).forEach(push);
  for (const m of html.matchAll(STYLE_BLOCK_RE)) cssRefs(m[2]).forEach(push);
  return [...out];
}

function htmlPageLinks(html, baseUrl) {
  const out = new Set();
  for (const m of html.matchAll(ANCHOR_RE)) {
    const n = normalize(m[2], baseUrl);
    if (n) out.add(n);
  }
  return [...out];
}

const PAGE_EXT_OK = /\.(?:html?|xhtml|php|asp|aspx|jsp|cfm|shtml)$/i;
const NOT_PAGE_EXT = /\.(?:css|js|mjs|json|xml|txt|pdf|zip|rar|gz|tgz|7z|png|jpe?g|gif|svg|webp|avif|ico|bmp|woff2?|ttf|otf|eot|mp4|webm|mp3|wav|ogg|mov|avi|docx?|xlsx?|pptx?|csv|exe|apk|dmg)$/i;

function looksLikePage(url) {
  try {
    const u = new URL(url);
    const p = decodePath(u.pathname);
    if (NOT_PAGE_EXT.test(p)) return false;
    if (PAGE_EXT_OK.test(p)) return true;
    const last = p.split('/').pop() || '';
    return !last.includes('.');
  } catch { return false; }
}

/* ------------------------------------------------------------------ */
/* plano de arquivos                                                   */
/* ------------------------------------------------------------------ */

const usedPaths = new Set();

function allocatePath(url, { isPage = false, mime = '' } = {}) {
  let u;
  try { u = new URL(url); } catch { u = new URL('https://invalid/' + hash8(url)); }
  let p = decodePath(u.pathname);
  if (!p || p.endsWith('/')) p += 'index.html';

  const segs = p.split('/').filter(Boolean).map(safeName);
  if (!segs.length) segs.push('index.html');

  let name = segs[segs.length - 1];
  const ext = path.extname(name).toLowerCase();

  if (!ext) {
    const guess = isPage ? '.html' : (MIME_EXT[(mime || '').split(';')[0].trim()] || '.bin');
    name = name + guess;
  } else if (isPage && !/^\.(?:html?|xhtml)$/.test(ext)) {
    name = name.slice(0, -ext.length) + '.html';
  }
  segs[segs.length - 1] = safeName(name);

  let rel = segs.join('/');
  if (u.search) {
    const e = path.extname(rel);
    rel = rel.slice(0, rel.length - e.length) + '-' + hash8(u.href) + e;
  }
  let base = rel, i = 1;
  while (usedPaths.has(base.toLowerCase())) {
    const e = path.extname(rel);
    base = rel.slice(0, rel.length - e.length) + '-' + i++ + e;
  }
  usedPaths.add(base.toLowerCase());
  return base.split('/').join(path.sep);
}

/* ------------------------------------------------------------------ */
/* estado                                                              */
/* ------------------------------------------------------------------ */

const pages = new Map();   // url -> { url, finalUrl, html, outPath }
const byFinalUrl = new Map(); // dedupe: redirecionamentos que caem na mesma pagina
const assets = new Map();  // url -> { url, finalUrl, mime, kind, text|buf, outPath, dataUri }

function rootOrigin(url) {
  try { return new URL(url).origin; } catch { return null; }
}
const HOME_ORIGIN = rootOrigin(normalize(opts.url));

function sameSite(url) {
  try { return new URL(url).origin === HOME_ORIGIN; } catch { return false; }
}

/* ------------------------------------------------------------------ */
/* fase 1 — paginas                                                    */
/* ------------------------------------------------------------------ */

async function crawlPages(startUrl) {
  const seen = new Set();
  const queue = [{ url: startUrl, depth: 0 }];
  seen.add(startUrl);

  while (queue.length) {
    const batch = queue.splice(0, opts.concurrency);
    const results = await Promise.all(batch.map((item) => loadPage(item, queue, seen)));
    for (const r of results) if (r) pages.set(r.requestedUrl, r.page);
  }
}

async function loadPage(item, queue, seen) {
  const res = await fetchRaw(item.url);
  const isHtml = /html|xml/.test(res.mime) || (!res.mime && res.buf.subarray(0, 200).toString('latin1').includes('<'));
  if (!res.ok || !isHtml || !res.buf.length) {
    if (item.depth === 0) throw new Error(`nao foi possivel baixar ${item.url} (status ${res.status})`);
    return null;
  }

  // dois links diferentes que redirecionam para a mesma pagina: reaproveita o clone
  const dupe = byFinalUrl.get(res.finalUrl);
  if (dupe) return { requestedUrl: item.url, page: dupe };

  const html = decodeText(res.buf, res.mime);
  markHtmlEmbeds(html, res.finalUrl);
  const page = {
    requestedUrl: item.url,
    url: item.url,
    finalUrl: res.finalUrl,
    html,
    outPath: null,
    payloadAssets: payloadImageUrls(html),
  };
  page.outPath = allocatePath(res.finalUrl, { isPage: true, mime: 'text/html' });
  byFinalUrl.set(res.finalUrl, page);
  log(`  pagina  ${page.finalUrl}  (${(res.buf.length / 1024).toFixed(0)} kB)`);

  if (item.depth < opts.depth) {
    for (const link of htmlPageLinks(html, res.finalUrl)) {
      if (!sameSite(link) || seen.has(link) || !looksLikePage(link)) continue;
      seen.add(link);
      queue.push({ url: link, depth: item.depth + 1 });
    }
  }
  return { requestedUrl: item.url, page };
}

/* ------------------------------------------------------------------ */
/* fase 2 — assets                                                     */
/* ------------------------------------------------------------------ */

function kindOf(mime, buf) {
  const m = (mime || '').split(';')[0].trim();
  if (m === 'text/css') return 'css';
  if (/html|xml/.test(m)) return 'binary';
  if (/javascript|ecmascript|json/.test(m) || /^application\/(?:x-)?javascript/.test(m)) return 'text';
  if (m) return 'binary';
  const head = buf.subarray(0, 512).toString('latin1').trim();
  if (head.startsWith('/*') || head.startsWith('@') || /[{;]\s*$/.test(head)) return 'css';
  if (/^[\[{<]/.test(head)) return 'text';
  return 'binary';
}

async function fetchAsset(url, cssQueue) {
  if (assets.has(url)) return assets.get(url);
  const res = await fetchRaw(url);
  if (!res.ok || !res.buf.length || isFallbackHtml(url, res.mime)) {
    assets.set(url, { url, finalUrl: url, ok: false, mime: '', kind: 'binary', outPath: null });
    return assets.get(url);
  }
  const kind = kindOf(res.mime, res.buf);
  const asset = {
    url,
    finalUrl: res.finalUrl,
    ok: true,
    mime: res.mime.split(';')[0].trim() || 'application/octet-stream',
    kind,
    buf: kind === 'binary' ? res.buf : undefined,
    text: kind === 'binary' ? undefined : decodeText(res.buf, res.mime),
    outPath: null,
    size: res.buf.length,
  };
  asset.outPath = allocatePath(res.finalUrl, { isPage: false, mime: asset.mime });
  assets.set(url, asset);
  if (kind === 'css' && cssQueue) cssQueue.push({ url, asset });
  return asset;
}

async function collectAssets(pageList) {
  const queue = [];
  const seenCss = new Set();

  for (const page of pageList) {
    for (const ref of htmlAssetRefs(page.html, page.finalUrl)) {
      if (!pages.has(ref)) queue.push({ url: ref, from: page.finalUrl }); // ja temos essa pagina
    }
    for (const ref of page.payloadAssets || []) queue.push({ url: ref, from: page.finalUrl });
  }

  const cssQueue = [];
  let active = 0;
  let done = 0;

  await new Promise((resolve) => {
    const pump = () => {
      while (active < opts.concurrency && queue.length) {
        const job = queue.shift();
        active++;
        fetchAsset(job.url, cssQueue)
          .catch(() => ({ ok: false }))
          .finally(() => {
            active--; done++;
            if (done % 25 === 0) log(`  assets  ${done} baixados...`);
            if (!queue.length && active === 0) resolve();
            else pump();
          });
      }
      if (!queue.length && active === 0) resolve();
    };
    pump();
  });

  // CSS -> url()/@import resultam em mais assets (fontes, imagens de fundo)
  while (cssQueue.length) {
    const jobs = [];
    for (const { url, asset } of cssQueue) {
      if (seenCss.has(url)) continue;
      seenCss.add(url);
      for (const ref of cssRefs(asset.text)) {
        const n = normalize(ref, asset.finalUrl);
        if (n && !assets.has(n)) jobs.push(n);
      }
    }
    if (!jobs.length) break;
    await Promise.all(jobs.map((u) => fetchAsset(u, cssQueue).catch(() => null)));
  }

  return done;
}

/* ------------------------------------------------------------------ */
/* fase 3 — reescrita e gravacao                                       */
/* ------------------------------------------------------------------ */

function dataUriOf(asset) {
  if (!asset || !asset.ok) return null;
  if (asset.dataUri) return asset.dataUri;
  const buf = asset.buf || Buffer.from(asset.text ?? '', 'utf8');
  asset.dataUri = `data:${asset.mime};base64,${buf.toString('base64')}`;
  return asset.dataUri;
}

function makeResolver(referrerOutPath) {
  return (raw, base) => {
    const n = normalize(raw, base);
    if (!n) return null;

    const page = pages.get(n);
    if (page && page.outPath) return relUrl(referrerOutPath, page.outPath);

    const asset = assets.get(n);
    if (!asset || !asset.ok) return null;

    if (opts.mode === 'single') return dataUriOf(asset);
    return asset.outPath ? relUrl(referrerOutPath, asset.outPath) : null;
  };
}

/**
 * Links de navegacao (<a href>):
 *  - pagina clonada  -> caminho local relativo (preservando o #ancora)
 *  - resto           -> URL absoluta original, para abrir no site de verdade
 *                       em vez de um caminho quebrado no arquivo offline
 */
function rewritePageLink(raw, base, referrer) {
  const s = String(raw).trim();
  if (!s || s.startsWith('#')) return null;
  const hashAt = s.indexOf('#');
  const frag = hashAt >= 0 ? s.slice(hashAt) : '';
  const n = normalize(s, base);
  if (!n) return null;
  const page = pages.get(n);
  if (page && page.outPath) return relUrl(referrer, page.outPath) + frag;
  return n + frag;
}

function rewriteSrcset(value, base, resolve) {
  return splitSrcset(value)
    .map(({ url, desc }) => {
      const r = resolve(url, base);
      return r ? (desc ? `${r} ${desc}` : r) : (desc ? `${url} ${desc}` : url);
    })
    .join(', ');
}

const cssMemo = new Map();

function rewriteCss(css, base, referrerOutPath, depth = 0) {
  if (depth > 6) return css;
  const resolve = makeResolver(referrerOutPath);

  let out = css.replace(URL_FUNC_RE, (m, q, u) => {
    if (!u) return m;
    const r = resolve(u, base);
    return r ? `url(${q || '"'}${r}${q || '"'})` : m;
  });

  out = out.replace(CSS_IMPORT_RE, (m, pre, q, url) => {
    const n = normalize(url, base);
    if (!n) return m;
    const asset = assets.get(n);
    if (!asset || !asset.ok) return m;
    if (opts.mode === 'single' && asset.kind === 'css') {
      const inner = rewriteCss(asset.text, asset.finalUrl, referrerOutPath, depth + 1);
      return `/* inlined: ${n} */\n${inner}`;
    }
    const target = asset.outPath ? relUrl(referrerOutPath, asset.outPath) : null;
    return target ? `${pre}${q}${target}${q}` : m;
  });

  // @import url(...) restantes viram <style> no single via url(); ja tratados acima
  out = out.replace(/@import\s+url\((['"]?)([^'")]+)\1\)\s*;?/gi, (m, q, url) => {
    const n = normalize(url, base);
    const asset = n && assets.get(n);
    if (!asset || !asset.ok) return m;
    if (opts.mode === 'single' && asset.kind === 'css') {
      return `/* inlined: ${n} */\n${rewriteCss(asset.text, asset.finalUrl, referrerOutPath, depth + 1)}`;
    }
    const target = asset.outPath ? relUrl(referrerOutPath, asset.outPath) : null;
    return target ? `@import url("${target}");` : m;
  });

  return out;
}

function stripSRI(html) {
  return html
    .replace(/\sintegrity\s*=\s*(["'])[^"']*\1/gi, '')
    .replace(/\scrossorigin(\s*=\s*(["'])[^"']*\2)?/gi, '')
    .replace(/<base\b[^>]*>/gi, '');
}

function rewriteHtml(html, page, single) {
  const base = page.finalUrl;
  const referrer = page.outPath;
  const resolve = makeResolver(referrer);

  let out = stripSRI(html);

  if (single) {
    // <link> de stylesheet vira <style> inline; preload/prefetch somem
    out = out.replace(LINK_TAG_RE, (tag) => {
      const h = HREF_IN_TAG_RE.exec(tag);
      if (!h) return tag;
      const n = normalize(h[3], base);
      const rel = /\brel\s*=\s*(["'])([^"']*)\1/i.exec(tag)?.[2]?.toLowerCase() || '';
      if (rel.includes('stylesheet')) {
        const asset = n && assets.get(n);
        if (asset?.ok && asset.kind === 'css') {
          const inner = rewriteCss(asset.text, asset.finalUrl, referrer);
          const media = /\bmedia\s*=\s*(["'])([^"']*)\1/i.exec(tag)?.[2];
          return `<style${media ? ` media="${media}"` : ''}>\n${inner}\n</style>`;
        }
        return tag;
      }
      if (/preload|prefetch|preconnect|dns-prefetch|modulepreload/.test(rel)) return '';
      return tag;
    });

    // <script src> vira inline
    out = out.replace(/<script\b([^>]*?)\bsrc\s*=\s*(["'])([\s\S]*?)\2([^>]*)><\/script>/gi, (m, pre, q, src, post) => {
      const n = normalize(src, base);
      const asset = n && assets.get(n);
      if (asset?.ok && asset.kind !== 'binary') {
        const safe = String(asset.text || '').replace(/<\/script/gi, '<\\/script');
        return `<script${stripSRI(pre + post)}>\n${safe}\n</script>`;
      }
      return m;
    });
  }

  out = out.replace(ATTR_RE, (m, pre, q, val) => {
    const r = resolve(val, base);
    return r ? `${pre}${q}${r}${q}` : m;
  });

  out = out.replace(LINK_TAG_RE, (tag) => {
    const rel = /\brel\s*=\s*(["'])([^"']*)\1/i.exec(tag)?.[2]?.toLowerCase() || '';
    // canonical/alternate devem continuar apontando para o site original
    if (/\b(canonical|alternate|amphtml|shortlink)\b/.test(rel)) return tag;
    return tag.replace(HREF_IN_TAG_RE, (m2, pre, q, val) => {
      const r = resolve(val, base);
      return r ? `${pre}${q}${r}${q}` : m2;
    });
  });

  out = out.replace(SRCSET_RE, (m, pre, q, val) => `${pre}${q}${rewriteSrcset(val, base, resolve)}${q}`);

  // <a href>: links entre paginas clonadas
  out = out.replace(/<a\b[^>]*>/gi, (tag) => tag.replace(HREF_IN_TAG_RE, (m2, pre, q, val) => {
    const r = rewritePageLink(val, base, referrer);
    return r ? `${pre}${q}${r}${q}` : m2;
  }));

  out = out.replace(STYLE_BLOCK_RE, (m, a, css, b) => {
    const inner = single ? rewriteCss(css, base, referrer) : rewriteCss(css, base, referrer);
    return `${a}${inner}${b}`;
  });

  out = out.replace(STYLE_ATTR_RE, (m, pre, q, val) => {
    let v = val.replace(URL_FUNC_RE, (mm, qq, u) => {
      if (!u) return mm;
      const r = resolve(u, base);
      return r ? `url(${qq || '"'}${r}${qq || '"'})` : mm;
    });
    return `${pre}${q}${v}${q}`;
  });

  // imagens que so existem dentro do payload JSON (escapadas ou nao)
  for (const url of page.payloadAssets || []) {
    const asset = assets.get(url);
    if (!asset?.ok) continue;
    const target = opts.mode === 'single'
      ? dataUriOf(asset)
      : (asset.outPath ? relUrl(referrer, asset.outPath) : null);
    if (!target) continue;
    out = out.replace(new RegExp(escapeUrlRegex(url), 'g'), target);
  }

  return out;
}

async function writeEverything() {
  const outRoot = path.resolve(opts.out);
  const pageList = [...pages.values()];
  const written = [];

  for (const page of pageList) {
    const html = rewriteHtml(page.html, page, opts.mode === 'single');
    const target = path.join(outRoot, page.outPath);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, html, 'utf8');
    written.push({ file: target, bytes: Buffer.byteLength(html) });
  }

  if (opts.mode === 'mirror') {
    for (const asset of assets.values()) {
      if (!asset.ok || !asset.outPath) continue;
      const target = path.join(outRoot, asset.outPath);
      await fs.mkdir(path.dirname(target), { recursive: true });
      if (asset.kind === 'css') {
        const css = rewriteCss(asset.text, asset.finalUrl, asset.outPath);
        await fs.writeFile(target, css, 'utf8');
      } else if (asset.kind === 'text') {
        await fs.writeFile(target, asset.text, 'utf8');
      } else {
        await fs.writeFile(target, asset.buf);
      }
      written.push({ file: target, bytes: asset.size || 0 });
    }
  }

  return { outRoot, written };
}

/* ------------------------------------------------------------------ */
/* servidor local                                                      */
/* ------------------------------------------------------------------ */

const SERVE_MIME = {
  '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8', '.json': 'application/json',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
  '.avif': 'image/avif', '.ico': 'image/x-icon', '.woff': 'font/woff',
  '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.otf': 'font/otf',
  '.mp4': 'video/mp4', '.webm': 'video/webm', '.mp3': 'audio/mpeg',
};

function serveDir(outRoot, port, entry) {
  const server = http.createServer(async (req, res) => {
    try {
      const urlPath = decodeURIComponent(new URL(req.url, 'http://x').pathname);
      let file = path.join(outRoot, urlPath);
      if (!path.resolve(file).startsWith(path.resolve(outRoot))) { res.writeHead(403).end('403'); return; }
      let stat = await fs.stat(file).catch(() => null);
      if (stat?.isDirectory()) { file = path.join(file, 'index.html'); stat = await fs.stat(file).catch(() => null); }
      if (!stat) { res.writeHead(404).end('404'); return; }
      const body = await fs.readFile(file);
      res.writeHead(200, {
        'content-type': SERVE_MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
        'content-length': body.length,
      });
      res.end(body);
    } catch {
      res.writeHead(500).end('500');
    }
  });
  server.listen(port, '127.0.0.1', () => {
    console.log(`\n  servindo em  http://127.0.0.1:${port}/${entry}`);
    console.log('  Ctrl+C para encerrar\n');
  });
}

/* ------------------------------------------------------------------ */
/* main                                                                */
/* ------------------------------------------------------------------ */

async function main() {
  const t0 = Date.now();
  const start = normalize(opts.url);
  if (!start) { console.error('URL invalida'); process.exit(2); }
  const host = new URL(start).host.replace(/^www\./, '');
  opts.out ||= path.join(process.cwd(), host + '-' + opts.mode);
  log(`\nclonando ${start}`);
  log(`modo: ${opts.mode === 'single' ? 'arquivo unico (tudo embutido)' : 'espelho (arquivos separados)'}  |  profundidade: ${opts.depth}`);
  log(`destino: ${path.resolve(opts.out)}\n`);

  log('  baixando paginas...');
  await crawlPages(start);

  log(`  ${pages.size} pagina(s). buscando assets...`);
  await collectAssets([...pages.values()]);

  const okAssets = [...assets.values()].filter((a) => a.ok);
  const failed = [...assets.values()].filter((a) => !a.ok);
  log(`  ${okAssets.length} asset(s) ok, ${failed.length} falharam (mantidos como URL original).`);
  if (failed.length) {
    for (const f of failed.slice(0, 10)) log(`    falhou: ${f.url.slice(0, 110)}`);
    if (failed.length > 10) log(`    ... e mais ${failed.length - 10}`);
  }

  const { outRoot, written } = await writeEverything();
  const totalBytes = written.reduce((s, w) => s + w.bytes, 0);

  log(`\ngravado em ${outRoot}`);
  log(`  ${written.length} arquivo(s), ${(totalBytes / 1024 / 1024).toFixed(2)} MB, ${reqCount} requisicao(oes), ${((Date.now() - t0) / 1000).toFixed(1)}s`);

  if (opts.mode === 'single') {
    for (const w of written) log(`  -> ${path.relative(outRoot, w.file)}`);
    if (totalBytes > 20 * 1024 * 1024) {
      log('\n  aviso: arquivo unico passou de 20 MB (imagens repetidas sao embutidas');
      log('  uma vez em cada referencia). Use -m para gerar a pasta com os arquivos');
      log('  separados: bem menor e mais rapido de abrir.');
    }
  }

  if (opts.serve) {
    const rel = written.length ? path.relative(outRoot, written[0].file).split(path.sep).join('/') : '';
    serveDir(outRoot, opts.port, rel);
  } else if (opts.mode === 'single') {
    log(`\n  abra o .html no navegador, ou rode de novo com --serve para JS modules funcionarem.`);
  }
}

main().catch((err) => {
  console.error('\nerro:', err.message);
  process.exit(1);
});
