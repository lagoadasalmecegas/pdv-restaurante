# Restaurante PDV — instalação na VPS

Sistema completo: PDV, mesas, app do garçom, cozinha (arrastar cartões), caixa, estoque,
financeiro, clientes, cardápio digital com QR Code e campanha Amigo Bugueiro (senha + conta mensal).

## O que tem na pasta

```
restaurante-pdv/
├── server.js            servidor (Node + SQLite, login por cargo, tempo real)
├── db.js                abre o banco SQLite
├── package.json         dependências (só o better-sqlite3)
├── test/                testes automáticos do servidor (npm test)
├── scripts/backup-offsite.sh   envia o backup do dia para fora da VPS
├── printing.js          monta os papéis de impressora térmica (ESC/POS)
├── agent/               agente que roda no computador do restaurante e imprime (veja agent/LEIA-ME.md)
├── package-lock.json
├── Dockerfile           imagem do sistema
├── docker-compose.yml   sistema + HTTPS automático (Caddy)
├── Caddyfile            configuração do HTTPS
├── .env.example         modelo das configurações (copie para .env)
├── LEIA-ME.md           este guia
├── public/              o que o navegador abre
│   ├── index.html       o sistema (equipe)
│   ├── cardapio.html    cardápio digital do cliente (sem login)
│   ├── sw.js            deixa abrir o app mesmo sem internet
│   ├── manifest.webmanifest, icon-192.png, icon-512.png   instalar no celular
│   └── qrcode.min.js    gerador do QR Code
└── data/                criada sozinha; guarda restaurante.db e backups/
```

## Instalar (Ubuntu/Debian com Docker)

1. Aponte um domínio para o IP da VPS (registro A). Ex.: `pdv.seurestaurante.com.br`.
2. Envie a pasta para a VPS e entre nela:
   `scp -r restaurante-pdv usuario@IP:~/` e depois `cd ~/restaurante-pdv`
3. Crie as configurações: `cp .env.example .env` e edite com `nano .env`
   (coloque o `DOMAIN` e, se quiser, a `ADMIN_PASS` do primeiro gerente).
4. Suba: `docker compose up -d --build`
5. Abra `https://seu-dominio`. O certificado HTTPS sai sozinho (portas 80 e 443 liberadas no firewall).
6. Entre com o usuário `admin` e a senha do `.env`. Se deixou em branco, a senha aparece em `docker compose logs app`.
   Depois vá em **Ajustes > Usuários e cargos** e crie as pessoas da equipe.

Sem Docker: `npm ci --omit=dev && PORT=3000 node server.js` (use pm2 ou systemd para manter ligado)
e coloque Nginx ou Caddy na frente para o HTTPS.

## Usar no celular

Abra o endereço no Chrome do celular e escolha "Adicionar à tela inicial". Vira um app.
O garçom usa a tela **Garçom**; a cozinha, **Cozinha**; o caixa, **Caixa**.
Cardápio do cliente: `https://seu-dominio/cardapio.html`. Na tela **Cardápio** há um QR Code geral e um **QR por mesa** (botão Imprimir).
O cliente não precisa de login e só consegue criar um pedido pendente; o garçom vê a mesa marcada como "Cliente pediu", confere e envia à cozinha.
Se preferir que o pedido vá direto à cozinha, ligue a opção em **Ajustes**.

## Tipos de parceiros (bugueiro, mototaxista, outros)

Em **Ajustes > Tipos de parceiros** o restaurante liga só o que adota. Já vêm dois tipos: Bugueiro (ligado) e Mototaxista (desligado).
Cada tipo tem o seu nome, comissão padrão, campanha (meta e prêmios, ou meta 0 = só comissão) e ficha de refeição, e o seu próprio ranking.
- Com um só tipo ligado, o menu mostra o nome dele (ex.: "Bugueiros"). Com mais de um, mostra "Parceiros" com uma aba por tipo.
- Com todos desligados, o item some do menu e os botões de senha não aparecem.
- Um tipo com parceiros cadastrados não pode ser excluído; desligue-o.
- Dá para criar outros tipos (ex.: guia, van) com "+ Novo tipo".

## Comissão dos parceiros

- Percentual padrão: no tipo, em **Ajustes** (começa em 10%).
- Percentual próprio: no cadastro do parceiro (ex.: 15%). Deixe vazio para usar o padrão.
- Base de cálculo: consumo sem a taxa de serviço (e já descontado o desconto dado na conta).
- O percentual fica gravado no momento do pagamento: mudar depois só vale para as próximas contas.
- Tela **Bugueiros**: comissão de cada um no mês, **Extrato** por senha e mesa, e o botão "Marcar comissão como paga".

## Acesso por cargo

Cada pessoa entra com o seu usuário e senha. O que cada cargo faz:

| Cargo | Telas | Pode |
|---|---|---|
| Gerente | todas | tudo: cardápio, estoque, ajustes, usuários, zerar vendas, backup, registro de atividades |
| Caixa | PDV, Caixa, Mesas, Garçom, Cozinha, Financeiro, Clientes, Parceiros | receber contas, dar desconto, caixa (sangria/suprimento), cadastrar clientes e parceiros |
| Garçom | Mesas, Garçom, Cozinha | lançar pedidos e pedir a conta; não dá desconto nem fecha conta |
| Cozinha | Cozinha | só mudar o andamento dos pratos |
| Impressora (agente) | nenhuma | só busca e confirma papéis da fila de impressão; não lê nem altera dados |

- As regras valem no servidor, não só na tela: mesmo alguém mexendo no navegador não consegue ultrapassá-las.
- O preço de cada item sempre vem do cardápio, a baixa de estoque, o total da conta, a comissão e o número da senha são calculados no servidor.
- Conta paga não pode mais ser alterada. Excluir, zerar e mudar preço ficam no **Registro de atividades** (Ajustes).
- Login com bloqueio temporário após várias tentativas erradas; trocar a senha de alguém encerra as sessões dela.
- Quem usava `BASIC_USER`/`BASIC_PASS` das versões anteriores: essas variáveis não existem mais, o login por usuário substitui.

## Sem internet

O app abre sem internet (fica guardado no aparelho) e os lançamentos feitos sem conexão ficam numa fila
(aparece o aviso "Sem conexão · N alterações aguardando") e são enviados quando a internet volta.
Mas **outros aparelhos não veem esses pedidos até a conexão voltar**: a cozinha não recebe o pedido
de um garçom que está sem sinal. Se duas pessoas alterarem a mesma conta ao mesmo tempo, o servidor junta os itens das duas (nenhum item some) e avisa. Pagar, gerar senha e ajustar estoque são decididos pelo servidor; gerar senha exige internet.

## Backup e atualização

- **Automático:** o servidor guarda um backup por dia em `data/backups/` (os últimos 14; mude com `BACKUP_KEEP`). Antes de "Zerar vendas" ele também faz um backup (`antes-de-zerar-...`).
- **Para fora da VPS (importante):** `data/backups` fica na mesma máquina. Use `scripts/backup-offsite.sh` com o cron para copiar para outro lugar (rclone/Drive/S3 ou rsync). Exemplo no próprio arquivo.
- **Manual:** Ajustes > "Baixar backup agora" (só gerente), ou copie `data/restaurante.db`.
- **Restaurar:** pare o sistema (`docker compose stop app`), troque `data/restaurante.db` por um backup (apague `restaurante.db-wal` e `-shm` se existirem) e suba de novo (`docker compose up -d`).
- **Atualizar:** substitua os arquivos e rode `docker compose up -d --build`. O banco em `data/` é mantido; as contas e dados existentes continuam funcionando, e o primeiro gerente é criado na primeira subida.
- **Logs:** `docker compose logs -f app`
- **Testes:** `npm install && npm test` (no seu computador, antes de publicar mudanças).

Os dados de exemplo (cardápio e estoque) entram na primeira vez; edite em Cardápio e Estoque.
O nome do restaurante, taxa de serviço, meta e prêmios dos parceiros mudam em Ajustes.

## Impressão térmica

Comanda por setor (cozinha, bar), conta e recibo em impressoras de 58/80 mm (ESC/POS). Instalação do agente no computador do restaurante: `agent/LEIA-ME.md`.
Variável opcional no `.env`: `PRINT_CODEPAGE` (tabela de acentos da impressora; padrão 3).

## O que ainda não existe (próximas fases)

Nota fiscal (NFC-e com CBS/IBS), Pix com confirmação automática e TEF, integração com iFood/WhatsApp, ficha técnica/CMV e multiloja.
