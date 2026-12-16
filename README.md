# Site Works (Cloudflare Workers)

Gerador de mini-sites a partir do CNPJ. `/` landing · `/painel` dashboard (login por senha).

## Deploy
1. Conecte o repositório em Workers & Pages (build: `npx wrangler deploy`) ou rode `npm run deploy`.
   O KV `DB` é criado automaticamente no primeiro deploy.
2. Em **Settings → Variables and Secrets** do Worker, crie o secret `ADMIN_PASSWORD`
   (ou `npx wrangler secret put ADMIN_PASSWORD`).
3. Ajuste `BASE_DOMAIN` em `wrangler.jsonc` para o seu domínio (ex. `seudominio.com.br`).
4. Para sites em subdomínio: adicione a rota `*.seudominio.com.br/*` ao Worker e um DNS `*` proxied.

## Domínio personalizado (qualquer provedor)
Usa Cloudflare for SaaS (Custom Hostnames, 100 hostnames grátis). Configuração única, na zona do seu `BASE_DOMAIN`:
1. **SSL/TLS → Custom Hostnames → Enable.**
2. Crie um registro DNS proxied para o destino dos clientes, ex. `dominios` (A `192.0.2.1`, nuvem laranja) e, em *Custom Hostnames*, defina-o como **Fallback Origin**.
3. Adicione a rota do Worker `*/*` nesta zona (Workers → siteworks → Domains & Routes → Add → Route).
4. Crie um **API Token** com permissão `Zone → SSL and Certificates → Edit` nesta zona.
5. No Worker, configure: secret `CF_API_TOKEN`, variáveis `CF_ZONE_ID` e `CNAME_TARGET` (ex. `dominios.seudominio.com.br`).

Depois, no painel, aba **Domínio** do site: informe o domínio, copie o CNAME exibido para o DNS do provedor do cliente e aguarde ficar **Ativo** (HTTPS automático).
Domínio raiz (sem www) exige CNAME/ALIAS no raiz no provedor do cliente; o painel recomenda `www`.

## Dados das empresas
- Consulta por CNPJ: BrasilAPI, completada pela API pública do CNPJá quando faltar telefone ou e-mail (sem configuração).
- Busca por nome (opcional): crie uma conta em cnpja.com, gere uma chave de API e salve como secret `CNPJA_API_KEY` no Worker. A busca consome a cota do seu plano.

## Desenvolvimento
Crie `.dev.vars` com `ADMIN_PASSWORD=...` e rode `npm run dev`.
