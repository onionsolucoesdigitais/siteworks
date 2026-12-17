// Site Works - versao Cloudflare Workers (KV para dados, assets estaticos em public/)
import { renderSite, THEMES, PAGES, robots, sitemap } from './render.js';

const enc = new TextEncoder();
const slugify = (s) =>
  String(s).normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'empresa';
function uniqueSlug(base, sites, ignoreId) {
  let slug = base, i = 2;
  while (sites.some((s) => s.slug === slug && s.id !== ignoreId)) slug = `${base}-${i++}`;
  return slug;
}

// ---------- armazenamento (KV) ----------
const load = async (env, key) => (await env.DB.get(key, 'json')) || [];
const save = (env, key, v) => env.DB.put(key, JSON.stringify(v));

// ---------- CNPJ ----------
function validCnpj(c) {
  c = c.replace(/\D/g, '');
  if (c.length !== 14 || /^(\d)\1+$/.test(c)) return false;
  const calc = (len) => {
    let sum = 0, pos = len - 7;
    for (let i = len; i >= 1; i--) { sum += c[len - i] * pos--; if (pos < 2) pos = 9; }
    const r = sum % 11;
    return r < 2 ? 0 : 11 - r;
  };
  return calc(12) === +c[12] && calc(13) === +c[13];
}
const titleCase = (s) => String(s || '').toLowerCase().replace(/(^|\s)\S/g, (x) => x.toUpperCase());
const fmtPhone = (v) => String(v || '').replace(/^(\d{2})(\d{4,5})(\d{4})$/, '($1) $2-$3');
// API publica do CNPJa (gratuita, sem chave, limite de poucas consultas por minuto)
async function cnpjaOpen(cnpj) {
  try {
    const r = await fetch(`https://open.cnpja.com/office/${cnpj}`, { headers: { accept: 'application/json' } });
    if (!r.ok) return null;
    const d = await r.json();
    const a = d.address || {}, p = d.phones?.[0];
    return {
      legal: d.company?.name, fantasy: d.alias, activity: d.mainActivity?.text,
      secondary: (d.sideActivities || []).map((x) => x.text),
      street: a.street, number: a.number, details: a.details, district: a.district, city: a.city, state: a.state, zip: a.zip,
      phone: p ? fmtPhone(`${p.area}${p.number}`) : '', email: (d.emails?.[0]?.address || '').toLowerCase(),
    };
  } catch { return null; }
}
async function brasilApi(cnpj) {
  try {
    const r = await fetch(`https://brasilapi.com.br/api/cnpj/v1/${cnpj}`, { headers: { accept: 'application/json', 'user-agent': 'Mozilla/5.0 SiteWorks' } });
    if (!r.ok) return null;
    const d = await r.json();
    return {
      legal: d.razao_social, fantasy: d.nome_fantasia, activity: d.cnae_fiscal_descricao,
      secondary: (d.cnaes_secundarios || []).map((c) => c.descricao),
      street: [d.descricao_tipo_de_logradouro, d.logradouro].filter(Boolean).join(' '), number: d.numero, details: d.complemento, district: d.bairro, city: d.municipio, state: d.uf, zip: d.cep,
      phone: fmtPhone(d.ddd_telefone_1), email: (d.email || '').toLowerCase(),
    };
  } catch { return null; }
}
// BrasilAPI e a fonte principal; o CNPJa completa o que faltar (ou substitui, se ela falhar)
async function fetchCompany(cnpj) {
  const main = await brasilApi(cnpj);
  if (main && main.phone && main.email) return main;
  const extra = await cnpjaOpen(cnpj);
  if (!main && !extra) throw new Error('CNPJ não encontrado ou consulta indisponível, tente novamente');
  const d = { ...(main || extra) };
  for (const [k, v] of Object.entries(extra || {})) if (!d[k] || (Array.isArray(d[k]) && !d[k].length)) d[k] = v;
  return d;
}
async function lookupCnpj(cnpj) {
  const d = await fetchCompany(cnpj);
  const name = titleCase(d.fantasy || d.legal);
  const addr = [d.street, d.number, d.details, d.district].filter(Boolean).map(titleCase)
    .concat(d.city ? `${titleCase(d.city)}/${d.state}` : [], d.zip ? `CEP ${d.zip}` : []).join(', ');
  const activity = titleCase(d.activity);
  const services = [activity, ...(d.secondary || []).slice(0, 5).map(titleCase)].filter(Boolean);
  return {
    cnpj, name, legalName: titleCase(d.legal), address: addr,
    phone: d.phone || '', email: d.email || '',
    headline: name, tagline: activity,
    about: `A ${name} atua no segmento de ${activity.toLowerCase() || 'serviços'}, em ${titleCase(d.city)}/${d.state}, oferecendo atendimento de qualidade e compromisso com cada cliente.`,
    services,
  };
}

// Score 0-100: quanto o cadastro tem de util para montar o site
function scoreCompany(x) {
  const years = (Date.now() - Date.parse(x.incorporationDate)) / 31557600e3 || 0;
  const rules = [
    [!!x.phones?.length, 25, 'telefone'],
    [!!x.emails?.length, 20, 'e-mail'],
    [years >= 1, years >= 5 ? 20 : years >= 2 ? 12 : 6, `${Math.floor(years)} ano(s) de atividade`],
    [!!x.tradeName, 10, 'nome fantasia'],
    [x.type?.code === 'HEAD', 10, 'matriz'],
    [!!x.address?.street && !!x.address?.number && x.address.number !== 'SN', 10, 'endereço completo'],
    [x.company?.equity > 0 || x.company?.shareCapital > 0, 5, 'capital social informado'],
  ].filter(([ok]) => ok);
  return { score: rules.reduce((t, r) => t + r[1], 0), reasons: rules.map((r) => `${r[2]} +${r[1]}`) };
}

// Busca por nome (API paga/gratuita com chave do CNPJa)
async function searchCompanies(env, q, uf) {
  const qs = new URLSearchParams({ search: q, limit: '20', 'status.code.in': 'ACTIVE' });
  if (/^[A-Z]{2}$/.test(uf)) qs.set('address.state.in', uf);
  const r = await fetch(`https://api.cnpja.com/v2/establishments?${qs}`, { headers: { authorization: env.CNPJA_API_KEY } });
  if (!r.ok) throw new Error(r.status === 401 ? 'Chave do CNPJá inválida' : r.status === 429 ? 'Limite ou cota do CNPJá atingido' : `CNPJá retornou ${r.status}`);
  const d = await r.json();
  return (d.records || []).filter((x) => !x.status?.code || x.status.code === 'ACTIVE').map((x) => ({
    ...scoreCompany(x),
    cnpj: x.taxId, name: titleCase(x.tradeName || x.company?.legalName), legalName: titleCase(x.company?.legalName),
    city: titleCase(x.address?.city), state: x.address?.state || '', activity: x.primaryActivity?.label || '', branch: x.type?.code === 'BRANCH',
  })).sort((a, b) => b.score - a.score);
}

// ---------- helpers HTTP ----------
const json = (code, obj, headers = {}) => new Response(JSON.stringify(obj), { status: code, headers: { 'content-type': 'application/json', ...headers } });
const html = (body, code = 200) => new Response(body, { status: code, headers: { 'content-type': 'text/html; charset=utf-8' } });
const readBody = async (req) => { try { return await req.json(); } catch { return {}; } };
const getCookie = (req, name) => (req.headers.get('cookie') || '').split(';').map((c) => c.trim().split('=')).find(([k]) => k === name)?.[1];

// ---------- sessao: token assinado (HMAC), sem estado ----------
const toHex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
async function sign(env, payload) {
  const key = await crypto.subtle.importKey('raw', enc.encode(env.ADMIN_PASSWORD), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return toHex(await crypto.subtle.sign('HMAC', key, enc.encode(payload)));
}
async function safeEq(a, b) {
  const [x, y] = await Promise.all([a, b].map((v) => crypto.subtle.digest('SHA-256', enc.encode(String(v)))));
  const xa = new Uint8Array(x), ya = new Uint8Array(y);
  let d = 0; for (let i = 0; i < xa.length; i++) d |= xa[i] ^ ya[i];
  return d === 0;
}
async function authed(req, env) {
  if (!env.ADMIN_PASSWORD) return false;
  const [exp, sig] = (getCookie(req, 'sw_session') || '').split('.');
  if (!exp || !sig || +exp < Date.now()) return false;
  return safeEq(sig, await sign(env, exp));
}

const EDITABLE = ['name', 'legalName', 'headline', 'tagline', 'about', 'services', 'phone', 'whatsapp', 'email', 'address', 'hours', 'theme', 'metaVerification', 'headCode', 'pixelId', 'slug'];
const baseDomain = (env) => (env.BASE_DOMAIN || 'localhost').toLowerCase();

function findSiteByHost(host, sites, base) {
  host = (host || '').split(':')[0].toLowerCase();
  const custom = sites.find((s) => s.customDomain && s.customDomain.toLowerCase() === host);
  if (custom) return custom;
  if (host.endsWith('.' + base)) {
    const slug = host.slice(0, -base.length - 1);
    return sites.find((s) => s.slug === slug);
  }
}

const hits = new Map(); // limite simples por IP (por isolate)
function rateLimited(ip) {
  const now = Date.now(), arr = (hits.get(ip) || []).filter((t) => now - t < 3600e3);
  arr.push(now); hits.set(ip, arr);
  return arr.length > 5;
}

// sub: '' | pagina legal | robots.txt | sitemap.xml | contato
async function servePublicSite(req, env, url, site, sub, base) {
  if (!site || !site.published) return html('<h1>Site não encontrado ou não publicado</h1>', 404);
  const origin = url.origin;
  if (sub === 'robots.txt') return new Response(robots(origin, base), { headers: { 'content-type': 'text/plain' } });
  if (sub === 'sitemap.xml') return new Response(sitemap(origin, base), { headers: { 'content-type': 'application/xml' } });
  if (sub === 'contato' && req.method === 'POST') {
    const ip = req.headers.get('cf-connecting-ip') || '';
    const b = await readBody(req);
    if (b.website) return json(200, { ok: true }); // honeypot
    if (rateLimited(ip)) return json(429, { error: 'Muitas mensagens, tente mais tarde' });
    const clean = (v, n) => String(v || '').trim().slice(0, n);
    const msg = { id: crypto.randomUUID(), siteId: site.id, siteName: site.name, name: clean(b.name, 100), email: clean(b.email, 120), phone: clean(b.phone, 30), message: clean(b.message, 2000), at: new Date().toISOString() };
    if (!msg.name || !/^\S+@\S+\.\S+$/.test(msg.email) || !msg.message) return json(400, { error: 'Dados inválidos' });
    const all = await load(env, 'messages'); all.push(msg);
    await save(env, 'messages', all);
    return json(200, { ok: true });
  }
  return html(renderSite(site, PAGES.includes(sub) ? sub : 'home', base, origin));
}

// ---------- dominio personalizado (Cloudflare for SaaS / Custom Hostnames) ----------
const domainsEnabled = (env) => !!(env.CF_API_TOKEN && env.CF_ZONE_ID && env.CNAME_TARGET);
async function cfHostname(env, method, path = '', body) {
  const r = await fetch(`https://api.cloudflare.com/client/v4/zones/${env.CF_ZONE_ID}/custom_hostnames${path}`, {
    method, headers: { authorization: `Bearer ${env.CF_API_TOKEN}`, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined,
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok || d.success === false) throw new Error(d.errors?.[0]?.message || `Cloudflare retornou ${r.status}`);
  return d.result;
}
const cleanDomain = (v) => String(v || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/[/?#].*$/, '').replace(/\.$/, '');
const validDomain = (d) => /^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(d);
// Estado resumido + registros DNS que o cliente precisa criar
function domainInfo(env, site, r) {
  const active = r ? r.status === 'active' && (!r.ssl || r.ssl.status === 'active') : site.domainStatus === 'active';
  return {
    domain: site.customDomain || '', status: site.customDomain ? (active ? 'active' : 'pending') : 'none',
    cname: { name: site.customDomain || '', value: env.CNAME_TARGET || '' },
    txt: r?.ownership_verification ? { name: r.ownership_verification.name, value: r.ownership_verification.value } : null,
    errors: [...(r?.verification_errors || []), ...(r?.ssl?.validation_errors || []).map((e) => e.message)],
  };
}
async function domainApi(req, env, sites, site) {
  if (!domainsEnabled(env)) return json(501, { error: 'Domínios personalizados não configurados no Worker (CF_API_TOKEN, CF_ZONE_ID, CNAME_TARGET)' });
  const store = () => save(env, 'sites', sites);
  const drop = async () => { if (site.domainId) await cfHostname(env, 'DELETE', '/' + site.domainId).catch(() => {}); site.customDomain = ''; site.domainId = ''; site.domainStatus = ''; };
  try {
    if (req.method === 'GET' || req.method === 'PATCH') { // consultar / forcar nova verificacao
      if (!site.domainId) return json(200, domainInfo(env, site));
      const r = req.method === 'PATCH'
        ? await cfHostname(env, 'PATCH', '/' + site.domainId, { ssl: { method: 'http', type: 'dv', settings: { min_tls_version: '1.2' } } })
        : await cfHostname(env, 'GET', '/' + site.domainId);
      const info = domainInfo(env, site, r);
      if (site.domainStatus !== info.status) { site.domainStatus = info.status; await store(); }
      return json(200, info);
    }
    if (req.method === 'DELETE') { await drop(); await store(); return json(200, domainInfo(env, site)); }
    if (req.method === 'POST') {
      const domain = cleanDomain((await readBody(req)).domain);
      const base = baseDomain(env);
      if (!validDomain(domain)) return json(400, { error: 'Domínio inválido. Exemplo: www.minhaempresa.com.br' });
      if (domain === base || domain.endsWith('.' + base)) return json(400, { error: `Use o endereço automático (.${base}) ou um domínio de outro dono` });
      if (sites.some((s) => s.id !== site.id && (s.customDomain || '').toLowerCase() === domain)) return json(409, { error: 'Este domínio já está em uso por outro site' });
      if (site.domainId && site.customDomain === domain) return json(200, domainInfo(env, site, await cfHostname(env, 'GET', '/' + site.domainId)));
      await drop();
      const r = await cfHostname(env, 'POST', '', { hostname: domain, ssl: { method: 'http', type: 'dv', settings: { min_tls_version: '1.2' } } });
      site.customDomain = domain; site.domainId = r.id;
      const info = domainInfo(env, site, r); site.domainStatus = info.status;
      await store();
      return json(201, info);
    }
  } catch (e) { return json(502, { error: e.message }); }
  return json(405, { error: 'Método não permitido' });
}

// Cartao CNPJ em PDF: emitido uma vez pelo CNPJa (consome cota) e guardado no KV
const recentPdf = new Map(); // cobre o atraso de propagacao do KV logo apos a emissao
async function cartaoCnpj(env, url, site) {
  const key = `cartao:${site.cnpj}`;
  const fresh = url.searchParams.has('novo');
  let pdf = fresh ? null : recentPdf.get(key) || (await env.DB.get(key, 'arrayBuffer'));
  if (!pdf) {
    if (!env.CNPJA_API_KEY) return json(501, { error: 'Cartão CNPJ não configurado (CNPJA_API_KEY)' });
    const r = await fetch(`https://api.cnpja.com/v2/establishments/${encodeURIComponent(site.cnpj)}/dossier?certificates=RFB_REGISTRATION${fresh ? '&maxAge=1d' : ''}`, { headers: { authorization: env.CNPJA_API_KEY } });
    if (!r.ok) {
      const d = await r.json().catch(() => ({}));
      const msg = r.status === 401 ? 'Chave do CNPJá inválida' : r.status === 429 ? 'Limite ou cota do CNPJá atingido' : d.message || `CNPJá retornou ${r.status}`;
      return json(502, { error: msg });
    }
    pdf = await r.arrayBuffer();
    await env.DB.put(key, pdf);
    recentPdf.set(key, pdf);
  }
  const mode = url.searchParams.has('baixar') ? 'attachment' : 'inline';
  return new Response(pdf, { headers: { 'content-type': 'application/pdf', 'content-disposition': `${mode}; filename="cartao-cnpj-${site.cnpj}.pdf"`, 'cache-control': 'private, no-store' } });
}

// ---------- API ----------
async function api(req, env, url) {
  const p = url.pathname;
  if (p === '/api/login' && req.method === 'POST') {
    if (!env.ADMIN_PASSWORD) return json(500, { error: 'ADMIN_PASSWORD não configurada no Worker' });
    const { password } = await readBody(req);
    if (!(await safeEq(password || '', env.ADMIN_PASSWORD))) return json(401, { error: 'Senha incorreta' });
    const exp = String(Date.now() + 7 * 864e5);
    return json(200, { ok: true }, { 'set-cookie': `sw_session=${exp}.${await sign(env, exp)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=604800; Secure` });
  }
  if (p === '/api/logout' && req.method === 'POST') return json(200, { ok: true }, { 'set-cookie': 'sw_session=; Path=/; Max-Age=0' });
  if (!(await authed(req, env))) return json(401, { error: 'Não autenticado' });

  if (p === '/api/config') return json(200, { baseDomain: baseDomain(env), port: '', themes: THEMES, domainsEnabled: domainsEnabled(env), cnameTarget: env.CNAME_TARGET || '', searchEnabled: !!env.CNPJA_API_KEY });

  if (p === '/api/search' && req.method === 'GET') {
    if (!env.CNPJA_API_KEY) return json(501, { error: 'Busca por nome não configurada (CNPJA_API_KEY)' });
    const q = (url.searchParams.get('q') || '').trim().slice(0, 100);
    if (q.length < 3) return json(400, { error: 'Digite pelo menos 3 letras' });
    try { return json(200, await searchCompanies(env, q, url.searchParams.get('uf') || '')); } catch (e) { return json(502, { error: e.message }); }
  }

  if (p === '/api/messages' && req.method === 'GET') return json(200, (await load(env, 'messages')).reverse());
  const dm = p.match(/^\/api\/messages\/([\w-]+)$/);
  if (dm && req.method === 'DELETE') { await save(env, 'messages', (await load(env, 'messages')).filter((m) => m.id !== dm[1])); return json(200, { ok: true }); }

  const sites = await load(env, 'sites');
  if (p === '/api/sites' && req.method === 'GET') return json(200, sites);

  if (p === '/api/sites' && req.method === 'POST') {
    const { cnpj: raw, metaVerification } = await readBody(req);
    const cnpj = String(raw || '').replace(/\D/g, '');
    if (!validCnpj(cnpj)) return json(400, { error: 'CNPJ inválido' });
    if (sites.some((s) => s.cnpj === cnpj)) return json(409, { error: 'Já existe um site para este CNPJ' });
    const data = await lookupCnpj(cnpj);
    const site = {
      id: crypto.randomUUID(), ...data,
      slug: uniqueSlug(slugify(data.name), sites),
      theme: 'azul', whatsapp: data.phone, hours: '', pixelId: '', customDomain: '',
      metaVerification: String(metaVerification || '').trim(),
      published: false, createdAt: new Date().toISOString(),
    };
    sites.push(site);
    await save(env, 'sites', sites);
    return json(201, site);
  }

  const m = p.match(/^\/api\/sites\/([\w-]+)(\/publish|\/unpublish|\/domain|\/cartao)?$/);
  if (m) {
    const idx = sites.findIndex((s) => s.id === m[1]);
    if (idx < 0) return json(404, { error: 'Site não encontrado' });
    const site = sites[idx];
    if (m[2] === '/domain') return domainApi(req, env, sites, site);
    if (m[2] === '/cartao' && req.method === 'GET') return cartaoCnpj(env, url, site);
    if (m[2] && req.method === 'POST') {
      site.published = m[2] === '/publish';
      await save(env, 'sites', sites);
      return json(200, site);
    }
    if (req.method === 'PUT') {
      const body = await readBody(req);
      for (const k of EDITABLE) if (k in body) site[k] = body[k];
      const fb = String(site.metaVerification || '').match(/content\s*=\s*["']([^"']+)["']/i);
      if (fb) site.metaVerification = fb[1];
      const tag = String(site.headCode || '').match(/<meta[^>]*facebook-domain-verification[^>]*content\s*=\s*["']([^"']+)["'][^>]*>/i);
      if (tag) { site.metaVerification = tag[1]; site.headCode = site.headCode.replace(tag[0], '').trim(); }
      if (!Array.isArray(site.services)) site.services = String(site.services || '').split('\n').map((s) => s.trim()).filter(Boolean);
      site.slug = uniqueSlug(slugify(site.slug || site.name), sites, site.id);
      if (!THEMES[site.theme]) site.theme = 'azul';
      await save(env, 'sites', sites);
      return json(200, site);
    }
    if (req.method === 'DELETE') {
      if (site.domainId) await cfHostname(env, 'DELETE', '/' + site.domainId).catch(() => {});
      sites.splice(idx, 1);
      await env.DB.delete(`cartao:${site.cnpj}`);
      recentPdf.delete(`cartao:${site.cnpj}`);
      await save(env, 'sites', sites);
      return json(200, { ok: true });
    }
  }
  return json(404, { error: 'Rota não encontrada' });
}

// ---------- entrada ----------
export default {
  async fetch(req, env) {
    try {
      const url = new URL(req.url);
      const p = url.pathname;
      const base = baseDomain(env);

      // Sites publicados em subdominio/dominio proprio
      if (url.hostname !== base && url.hostname !== 'www.' + base && !url.hostname.endsWith('.workers.dev') && !p.startsWith('/api/')) {
        const hostSite = findSiteByHost(url.hostname, await load(env, 'sites'), base);
        if (hostSite) return await servePublicSite(req, env, url, hostSite, p.slice(1).replace(/\/$/, ''), '');
      }

      if (p.startsWith('/api/')) return await api(req, env, url);

      const s = p.match(/^\/s\/([\w-]+)(?:\/([\w.-]+))?\/?$/);
      if (s) {
        const site = (await load(env, 'sites')).find((x) => x.slug === s[1]);
        // no dominio oficial, o endereco canonico e o subdominio
        if (site?.published && (url.hostname === base || url.hostname === 'www.' + base))
          return Response.redirect(`https://${site.slug}.${base}/${s[2] || ''}`, 301);
        return await servePublicSite(req, env, url, site, s[2] || '', '/s/' + s[1]);
      }

      return env.ASSETS.fetch(req); // landing e /painel
    } catch (e) {
      return json(500, { error: e.message });
    }
  },
};
