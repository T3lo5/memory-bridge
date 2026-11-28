# memory-bridge

MCP de memória compartilhada, **sem dependências externas**, feito para rodar em Docker no Zorin e ser chamado de qualquer cliente (OpenCode nativo, OpenCode dentro do Wine, Claude Code, Kiro, VS Code) ou de qualquer lugar via túnel.

Filosofia: **poucas tools, respostas curtas, grafo nunca despejado**. O estado vive num único SQLite com FTS5; o container é o único escritor, então não há conflito entre IDEs.

```
 [OpenCode Zorin] ──HTTP──┐
 [OpenCode Wine] ──HTTP──┼──►  /mcp  ──►  SQLite (WAL + FTS5) em volume
 [Claude/Kiro/VS Code] ──┘        │
 [CLI / CI] ──────────────────────┘        └──► export JSONL + audit.jsonl
```

## 1. Subir (Docker, no Zorin)

```bash
cd ~/memory-bridge
cp .env.example .env
# gere um segredo de verdade:
sed -i "s|^MEMORY_TOKEN=.*|MEMORY_TOKEN=$(openssl rand -hex 32)|" .env
mkdir -p workspace
docker compose up -d --build
curl -s http://127.0.0.1:8787/healthz
```

O `healthz` responde com `{"ok":true,"version":"1.1.0","stats":{...}}`. O banco fica no volume `memory-bridge_memory-data`; os arquivos que podem ser ancorados ficam em `./workspace` (somente leitura).

Se quiser que o Wine acesse pela porta padrão, `127.0.0.1:8787` já funciona (Wine usa a mesma pilha de rede do Linux). Para outros devices, troque `BIND_HOST` no `.env` pelo IP da interface/Tailscale.

A interface web também já está no ar em `http://127.0.0.1:8787/` (ou `/ui`): abra no navegador, informe o `MEMORY_TOKEN` do `.env` e use busca, edição, flags de `stale`, digest, export/import e contadores — sem build, sem npm, sem segundo processo.

## 2. Configurar os clientes

Mescle um dos arquivos de `config/` no `opencode.json` (ou `opencode.jsonc`) de cada cliente:
- Zorin: `~/.config/opencode/opencode.json`
- Wine: a config usada pela instância Windows (por exemplo `C:\users\<você>\...`)

O campo `"oauth": false` é importante: sem ele o OpenCode tenta OAuth e nunca usa o Bearer token. A variável `MEMORY_TOKEN` precisa existir no ambiente do processo que inicia o OpenCode (ou substitua `{env:MEMORY_TOKEN}` pelo valor literal, se preferir).

Alternativa por CLI (confira depois se o `oauth` ficou desativado; se não ficou, edite o arquivo):

```bash
export MEMORY_TOKEN="$(grep '^MEMORY_TOKEN=' .env | cut -d= -f2-)"
opencode mcp add mem --url http://127.0.0.1:8787/mcp \
  --header 'Authorization=Bearer {env:MEMORY_TOKEN}' --global
opencode mcp list
```

Os dois snippets desabilitam o `memory7` local antigo para não duplicar tools. **A sessão precisa ser reiniciada** para carregar o MCP.

Substitua também o bloco `<!-- memory7:start -->` do `AGENTS.md` pelo conteúdo de `AGENTS.snippet.md` (ele usa os nomes com prefixo `mem_`).

Teste de ida e volta: diga ao agente *"lembre que prefiro pnpm"*, reinicie a sessão e pergunte *"qual gerenciador de pacotes eu prefiro?"*.

### 2.1 Acesso direto de dentro do Wine (sem shell)

Mesmo sem `shell` e sem reiniciar o app, um agente com **Code Mode** já consegue conversar com o MCP: o `fetch` do runtime alcança `http://127.0.0.1:8787/mcp` (a mesma pilha de rede do Linux). O padrão é:

1. ler `MEMORY_TOKEN` de `~/memory-bridge/.env` (nunca imprimir/colar o valor);
2. `POST /mcp` com `Authorization: Bearer <token>`, `Content-Type: application/json` e um envelope JSON-RPC 2.0;
3. chamar `tools/list`, `tools/call`, `resources/read`, etc.

Exemplo mínimo (o token vem do `.env`, não é fixo no código):

```js
const token = readEnvToken(); // implementação local, fora do repositório
const rpc = (method, params = {}) =>
  fetch('http://127.0.0.1:8787/mcp', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  }).then((r) => r.json());
```

Isso é o caminho de contingência quando o MCP ainda não aparece como tool nativa na sessão. Assim que o OpenCode reiniciar com a config acima, prefira as tools `mem_*` normais.

## 3. Migrar o memory7 atual

No Zorin, exporte e importe para o mesmo volume do container:

```bash
memory7 export > "$HOME/memory7-export.json"
cd ~/memory-bridge
docker compose run --rm \
  -v "$HOME/memory7-export.json:/import/memory7.json:ro" \
  memory-bridge node scripts/import-memory7.mjs /import/memory7.json
```

O importador aceita JSON (array ou `{ "memories": [...] }`) e JSONL, normaliza `createdAt`/`updatedAt`/`hits`/`pinned`, redimensiona escopos e faz upsert por chave estável. Depois de importar, reinicie o container para o novo processo ver os dados.

### 3.1 Regras em toda raiz (Wine, Linux, Kilo, OpenCode, DeepSeek)

O snippet de comportamento não pode depender de `AGENTS.md` da pasta onde o harness abriu. Existem duas camadas:

1. **Automática:** as instruções devolvidas no `initialize` do MCP e o resource `memory://constraints` valem para qualquer cliente que leia o protocolo, independentemente de arquivo local.
2. **Garantida:** o script idempotente estampa o mesmo snippet em qualquer raiz, preservando todo o conteúdo fora dos marcadores.

```bash
cd ~/memory-bridge

# raiz de um projeto (padrão: <dir>/AGENTS.md)
node scripts/install-rules.mjs ~/HD/github-personal/meu-projeto

# a mesma raiz vista do Wine (Z: é o filesystem Linux)
node scripts/install-rules.mjs 'Z:\home\andersonfranciscato\HD\github-personal\meu-projeto'

# arquivo específico de harness (Kilo, Claude, etc.)
node scripts/install-rules.mjs /projeto --file /projeto/.kilocode/rules/memory-bridge.md
node scripts/install-rules.mjs /projeto --file /projeto/CLAUDE.md

# conferir / desinstalar
node scripts/install-rules.mjs /projeto --dry-run --json
node scripts/install-rules.mjs /projeto --remove
```

Rode uma vez por raiz de projeto. Reexecutar não duplica nada: só atualiza o bloco entre `<!-- memory-bridge:start -->` e `<!-- memory-bridge:end -->`. Para os clientes que não leem instruções do MCP, esse arquivo é o que falta para o agente saber que deve chamar as tools.

## 4. Tools, resource e prompt

| Nome | O que faz |
|---|---|
| `memory_context` | Digest ranqueado (global + projeto atual), uma linha por memória, orçamento padrão 400 tokens, com `?stale` / `?missing` |
| `memory_search` | Busca FTS5 (porter + prefixo; AND → OR → LIKE), `limit` padrão 5, scopes `all\|global\|project\|session\|agent\|any-project` |
| `memory_save` | Upsert por `(scope, projeto, chave)`; `items[]` salva vários; `id` sem `content` re-confirma uma memória; filtro de segredos |
| `memory_delete` | Soft-delete por `ids`, `key` ou `query`; consulta ambígua devolve candidatos em vez de apagar |

Além disso: resources `memory://context` (digest pronto para o harness injetar, global + projeto) e `memory://constraints` (só regras: `type=constraint` ou `key=constraint:*`, globais + projeto atual), e o prompt `/mem:remember`.

Ranking, escopo e stale são os mesmos em MCP e na UI — as duas portas usam `db.mjs`.

Ranking = qualidade do match FTS + 0,25·recência (meia-vida 60 dias) + uso + pin + bônus do projeto atual − penalidade de `stale`.

## 4.1 Interface web (sem build)

HTML + CSS + JavaScript vanilla, servidos pelo próprio processo em `/` e `/ui`, na mesma porta 8787. Um único arquivo (`src/ui.html`) carregado no boot por `src/ui.mjs`. Sem React, sem Vite, sem `node_modules`, sem segundo serviço.

Abra `http://127.0.0.1:8787/`, informe o mesmo `MEMORY_TOKEN` do `.env` (ele fica só no `localStorage` do navegador; botão **sair** apaga) e use:

- busca FTS5 com `AND` → `OR` → `LIKE`, filtros por escopo/tipo/projeto e paginação
- criar, editar, copiar, re-confirmar (`?stale` / `?missing`) e soft-delete
- digest com orçamento configurável, idêntico ao que o agente recebe
- exportar/importar JSON (ida e volta sem perder timestamps, projeto ou âncoras)
- contadores por escopo, tipos em uso, projetos e estado do FTS5

| Rota | Uso |
|---|---|
| `GET /`, `GET /ui` | página (sem autenticação; não contém segredo) |
| `GET /api/stats` | totais, escopos, tipos, projetos, FTS |
| `GET /api/memories` | lista paginada: `q`, `scope`, `type`, `project`, `limit`, `offset` |
| `POST /api/memories` | cria/upsert (mesma função `db.save` do MCP) |
| `GET /api/memories/:id` | detalhe |
| `PATCH /api/memories/:id` | edição parcial |
| `DELETE /api/memories/:id` | soft-delete |
| `POST /api/memories/:id/verify` | re-confirma e limpa `stale` |
| `GET /api/digest?budget=` | digest ranqueado |
| `GET /api/export`, `POST /api/import` | backup/restauração JSON |

Todas as rotas `/api/*` exigem `Authorization: Bearer <MEMORY_TOKEN>` e a mesma validação de `Origin` do `/mcp`. A página é servida com `Cache-Control: no-store`, CSP restritiva e `Referrer-Policy: no-referrer`.

## 5. Economia de tokens

- 4 tools com descrições curtas; nomes e ordem determinísticos (ajuda o cache de prompt).
- Digest com `budget` e linhas truncadas em 180 caracteres — nunca um dump do banco.
- Busca nunca passa de `limit` resultados; overview primeiro, detalhe depois.
- Em cliente com Code Mode, use `pool` apenas se migrar para um servidor com protocolo 2026-07-28; aqui `protocol: legacy` é mais compatível e o custo de conexão é pago uma vez por diretório.
- Segredos detectados são substituídos por `[redacted]` antes de gravar (a regra continua sendo: não salve segredos).

## 6. Segurança e rede

- `Authorization: Bearer <MEMORY_TOKEN>` obrigatório quando o token está definido (comparação em tempo constante).
- A UI não embute segredo: o token é digitado na página e guardado só no `localStorage` do navegador; `/api/*` usa o mesmo Bearer do MCP. Página com `no-store`, CSP restritiva e `Referrer-Policy: no-referrer`.
- Identidade de projeto: `MEMORY_PROJECT=home-andersonfranciscato` está fixo no `.env` e é o id usado por clientes que não passam `project` — o mesmo em Wine e Linux. Clientes que passam o cwd são normalizados — `Z:\home\...` equivale a `/home\...` (unidade `Z:` do Wine é a raiz Linux); aliases extras em `MEMORY_PROJECT_ALIASES=from=>to,...`. Se trocar o slug, migre as linhas antigas antes de reiniciar: `node scripts/migrate-project.mjs --from /workspace` (dry-run) e depois com `--apply`.
- Validação de `Origin`: loopback é aceito em qualquer porta; qualquer outra origem precisa estar em `ALLOWED_ORIGINS` (protege contra DNS rebinding). Clientes MCP normais não enviam `Origin`.
- Bind padrão em `127.0.0.1`. Para expor: `BIND_HOST=<ip-do-tailscale>` e inclua a URL em `ALLOWED_ORIGINS` se o cliente enviar `Origin`.
- TLS/OAuth não são necessários para uso pessoal com Bearer; se virar multi-usuário, coloque atrás de Caddy/Cloudflare Tunnel com OAuth 2.1 do provedor.
- Auditoria em `audit.jsonl` registra método/tool/id/status, **não o conteúdo** das memórias.
- Backups: `docker cp memory-bridge:/data/memory-bridge.db ./backup.db` (com o container parado) ou `docker cp memory-bridge:/data/memory-bridge.db-wal ...` junto com o `-shm` se estiver rodando. Para backup lógico, use o volume `/data` e um `sqlite3 .backup`.

Para acesso "de qualquer lugar":

```bash
# opção A (recomendada): Tailscale
BIND_HOST=100.x.y.z  # IP do Tailscale no .env
# opção B: túnel HTTPS sem abrir porta
cloudflared tunnel --url http://127.0.0.1:8787
# no cliente: url = https://<tunnel>/mcp
```

## 7. Operação e testes

```bash
# verifica o container JÁ em execução (save → search → digest → delete)
docker compose run --rm memory-bridge node scripts/verify.mjs

# sobe um servidor isolado e roda MCP + UI + REST + regras/idempotência
npm test
npm run test:rules   # só o teste do install-rules e dos aliases wine/linux

docker compose logs -f memory-bridge
docker compose restart memory-bridge
```

Variáveis: `PORT`, `HOST`, `DATA_DIR`, `PROJECT_ROOT`, `MEMORY_TOKEN`, `ALLOWED_ORIGINS`, `DIGEST_BUDGET`, `MAX_HITS`, `STALE_TTL_MS`, `MEMORY_PROJECT`.

Se `fts5` aparecer `false` no `healthz`, o servidor cai automaticamente para busca `LIKE` — continua funcional, só menos precisa.

## 8. Estrutura

```
Dockerfile              imagem node:24-alpine, usuário não-root
docker-compose.yml      volume, healthcheck, bind configurável
src/config.mjs          configuração por ambiente
src/util.mjs            hash, tokens, FTS query, redação de segredos, paths
src/db.mjs              SQLite + FTS5, ranking, digest, stale, import/export
src/tools.mjs           contrato MCP (tools/resource/prompt/instructions)
src/server.mjs          HTTP + JSON-RPC + auth + auditoria + UI + API REST
src/ui.mjs              carrega o HTML da UI no boot (sem build)
src/ui.html             UI vanilla: HTML + CSS + JS, servida em / e /ui
scripts/import-memory7.mjs
scripts/install-rules.mjs  estampa o snippet em qualquer raiz (idempotente)
scripts/migrate-project.mjs  realinha memórias após troca de MEMORY_PROJECT
test/smoke.mjs          teste end-to-end (sem dependências)
test/rules.mjs          snippet, aliases wine/linux e resource de constraints
src/exec-policy.mjs     allowlist de comandos e paths
src/exec-agent.mjs      agente /exec no HOST (token, auditoria, spawn sem shell)
scripts/start-exec-agent.sh
config/                 snippets OpenCode + serviço systemd do agente
AGENTS.snippet.md       regras curtas para agentes/harnesses
```

## 9. Shell seguro para o agente (`/exec`)

O container não roda comandos no host. Em vez disso, um **agente pequeno, sem dependências, roda no Zorin** e expõe `POST /exec` em `127.0.0.1:8791`. O container só faz proxy: o agente interior chama `POST http://127.0.0.1:8787/exec` com o **mesmo Bearer do MCP** e o container repassa ao agente do host usando o token dele.

```
[agente no Wine] --Bearer MEMORY_TOKEN--> /exec do container --Bearer EXEC_TOKEN--> /exec no host
```

### Subir o agente

```bash
cd ~/memory-bridge
bash scripts/start-exec-agent.sh &
curl -s http://127.0.0.1:8791/healthz
docker compose up -d --build --force-recreate   # --build é obrigatório após editar src/
```

Na primeira execução o agente gera o token em `~/.config/memory-bridge/exec-token` (modo `600`). O container lê esse arquivo pelo volume `/exec-config:ro`. Para persistir:

```bash
cp config/memory-exec-agent.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user restart memory-exec-agent.service
systemctl --user enable --now memory-exec-agent.service
loginctl enable-linger "$USER"          # inicia mesmo sem login na sessão
systemctl --user status memory-exec-agent.service
```

O serviço usa o caminho **absoluto** do `node` do nvm (o `systemd --user` não herda o PATH do seu terminal; sem isso ele falha com `status=127`). Se o nvm trocar de versão, atualize a linha `ExecStart`. Sem o agente no ar, o `/exec` do container responde `502` com uma mensagem explicando o endereço do upstream.

**Autostart:** o container do MCP já volta sozinho porque o compose usa `restart: unless-stopped` — basta o Docker iniciar com a máquina (`sudo systemctl enable --now docker`, ou a opção equivalente no Docker Desktop). O agente `/exec`, por ser um processo comum, **não** volta sozinho: é obrigatório instalar o serviço `systemd --user` acima. Sem isso, a cada reboot você precisa rodar `bash scripts/start-exec-agent.sh &` de novo, e o `/exec` do container responderá `503`.

### Formato

`POST /exec` (no container ou direto no host) com:

```json
{ "op": "run", "command": "git", "args": ["status", "--short"], "cwd": "~/memory-bridge" }
```

`op` pode ser `run`, `read`, `write`, `list` ou `stat`. Resposta compacta: `{ ok, exitCode, output, durationMs }` (saída limitada a 16 KB). Exemplo via `curl` no Zorin:

```bash
curl -s http://127.0.0.1:8787/exec \
  -H "Authorization: Bearer $MEMORY_TOKEN" -H 'Content-Type: application/json' \
  -d '{"op":"run","command":"git","args":["status","--short"],"cwd":"~/memory-bridge"}'
```

### Segurança

- **Token separado** do token do MCP, gerado automaticamente, nunca versionado.
- `spawn(command, args)` **sem shell**: não existe `sh -c`, injeção por `;`, `|` ou `$()`.
- Allowlist de binários (`git`, `node`, `npm`, `pnpm`, `docker`, `opencode`, `ls`, `cat`, `rg`, `find`, `curl`, `xdg-open`, ...) e subcomandos. `node -e`, `docker run`, `find -exec`, `git --global` e montagens do docker são bloqueados.
- Paths restritos a `~/memory-bridge` e `~/.config/opencode` (configurável via `EXEC_ROOTS`). Arquivos `.env*`, `.ssh`, chaves e credenciais não podem ser lidos/escritos pelo `/exec`.
- Bind em `127.0.0.1` por padrão; se mudar para `0.0.0.0` (necessário para o container via `host.docker.internal`), só loopback e a rede bridge do Docker são aceitas.
- Auditoria em `~/.config/memory-bridge/exec-audit.jsonl` registra operação, comando, args, duração e sucesso — **não o conteúdo** lido/escrito.

Testes da política: `npm run test:exec`.
