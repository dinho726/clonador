# clonador

Baixa uma página da web **junto com todos os assets** (CSS, JS, imagens, fontes,
vídeos) e reescreve as referências para você abrir a interface inteira offline,
sem depender do site original.

Zero dependências — só Node.js 18+.

## Instalação

```bash
cd C:\Users\Pc0\Downloads\clonador
# nada a instalar: é um único arquivo .mjs
```

## Uso rápido

```bash
node clonador.mjs https://exemplo.com
```

Isso gera `exemplo.com-single/index.html`: **um arquivo único** com CSS, imagens e
fontes embutidos (base64). Basta dar duplo clique e a interface aparece igual.

### Modo espelho (arquivos separados)

```bash
node clonador.mjs https://exemplo.com -m
```

Gera uma pasta com a estrutura de arquivos preservada (`_next/`, `assets/`, ...):
melhor para editar o HTML/CSS depois, versionar no git ou servir localmente.

### Clonar várias páginas

```bash
node clonador.mjs https://exemplo.com -m -d 2
```

`-d 2` segue os links internos até 2 níveis e clona cada página encontrada.
No modo single cada página vira um `.html` autocontido.

### Servir localmente

```bash
node clonador.mjs https://exemplo.com -m --serve
```

Sobe `http://127.0.0.1:8123` servindo o clone. Use isso quando o site usa
ES modules / `fetch` — esses recursos são bloqueados quando você abre o arquivo
direto via `file://`.

## Opções

| Opção | Descrição | Padrão |
|---|---|---|
| `-o, --out <dir>` | pasta de saída | `./<host>-<modo>` |
| `-m, --mirror` | modo espelho (arquivos separados) | — |
| `-s, --single` | arquivo único com tudo embutido | sim |
| `-d, --depth <n>` | segue links internos até n níveis | `0` |
| `-c, --concurrency <n>` | requisições em paralelo | `8` |
| `-t, --timeout <ms>` | timeout por requisição | `20000` |
| `--delay <ms>` | pausa entre requisições (educação com o servidor) | `60` |
| `--serve` | sobe servidor local no fim | — |
| `--port <n>` | porta do servidor | `8123` |
| `--no-payload` | não baixa imagens citadas em JSON/payload de SPA | — |
| `--max-images <n>` | limite de imagens do payload (proteção) | `200` |
| `--mobile` | user-agent de celular (clona a versão mobile) | — |
| `-q, --quiet` | sem logs | — |

## O que ele faz

1. Baixa o HTML e segue redirecionamentos (deduplica páginas que caem no mesmo destino).
2. Extrai e baixa todos os assets, incluindo os que só aparecem dentro do CSS
   (`url(...)` de fontes e imagens de fundo, `@import` encadeado).
3. Reescreve as referências:
   - `src`, `srcset`, `poster`, `style="...url()..."`, `<style>`, `<link>`, `<script>`
   - `srcset` com descritores (`2x`, `480w`) preservados
   - links `<a>` entre páginas clonadas viram caminhos locais (com `#âncora`);
     links para fora viram a URL absoluta original, para abrirem o site de verdade
4. Remove `integrity`/`crossorigin` (SRI quebraria após a reescrita) e a tag `<base>`.
5. No modo single, embute tudo em `data:` URIs e transforma CSS/JS externos em
   `<style>`/`<script>` inline.
6. Baixa também as imagens que só existem dentro do payload JSON de sites SPA
   (Next/Nuxt) — capa, produtos, avatares — que nunca aparecem em um `<img>`.
7. Descarta respostas de fallback: se pediu imagem/CSS/JS e o servidor devolveu o
   HTML da própria página (rota inexistente em SPA), a URL original é mantida em
   vez de embutir a página no lugar do asset.

## Limitações (leia antes de reclamar)

- **Sites que montam a tela via JavaScript** (React/Next SPA que busca dados no
  client) só serão clonados de forma completa com um navegador headless
  (Playwright/Puppeteer). Este clonador trabalha com o HTML entregue pelo servidor.
  Se a página clonada aparecer vazia, é esse o motivo.
- Requisições feitas em runtime pelo JS (`fetch`, `XHR`, API) não são interceptadas.
- Se um asset falhar (404, domínio bloqueado), a referência original é mantida —
  a página continua funcionando online.
- `@font-face` com fontes de outro domínio é embutido normalmente no modo single;
  no modo espelho o arquivo é baixado para a pasta local.
- Não executa robots.txt: use `--delay` e `-d` com moderação.

## Uso responsável

Use em sites seus, com permissão, domínio público, ou para estudo pessoal do
layout. Clonar e republicar conteúdo de terceiros (textos, imagens, marcas) viola
direitos autorais e os termos de uso da maioria dos sites.
