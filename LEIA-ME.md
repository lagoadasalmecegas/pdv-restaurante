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

## Testar no seu computador (sem VPS)

Instale o Node.js 22 (nodejs.org). No Windows dê dois cliques em `iniciar.bat`; no Mac/Linux rode `./iniciar.sh`. O navegador abre em http://localhost:3000. No primeiro acesso, neste computador, o usuário é `admin` e a senha é `admin123`; o sistema pede na hora para criar uma senha nova. Na VPS, defina `ADMIN_PASS` com uma senha difícil (ou deixe em branco para o sistema gerar uma). O sistema reinicia sozinho quando você altera o código. Os dados ficam em `data/`; para levar à VPS, copie essa pasta.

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

## Nota fiscal (NFC-e) pelo Focus NFe

O sistema envia a venda ao emissor **Focus NFe**, que assina e transmite à SEFAZ (no Ceará, só NFC-e vale desde 2026). O que é preciso, com o contador: CNPJ com inscrição estadual habilitada para NFC-e, **certificado digital A1** e **CSC** cadastrados na conta do Focus NFe, e o **NCM** de cada produto.

**Passo a passo (sempre começando em Teste)**
1. Ajustes > Nota fiscal: ligue, escolha o **regime** (MEI ou Simples Nacional; "Ainda não sei" bloqueia a emissão até o contador definir), informe o CNPJ, a chave de acesso de **teste** do Focus NFe e o NCM padrão. A chave fica guardada só no servidor e nunca aparece na tela.
2. Receba uma conta: o sistema pergunta o CPF (opcional) e emite. Em Financeiro > **Notas fiscais** dá para emitir depois, tentar de novo, imprimir e (gerente) cancelar.
3. Quando o contador liberar, troque para **Produção**, informe a chave de produção e confira uma nota real.

**Regras do que sai na nota**: preço e total vêm do servidor; a taxa de serviço e a entrega entram como "outras despesas"; o desconto é repartido entre os itens. Dados fiscais de um produto diferente do padrão (por exemplo bebida com substituição tributária: CSOSN 500, CFOP 5405) vão em Cardápio > Editar item > Dados fiscais.

**Limites desta versão (importante)**
- Emite só para **MEI e Simples Nacional**. Lucro Presumido ou Real exigem alíquotas que ainda não estão no sistema.
- Se a internet cair, a nota fica **Pendente** e é reenviada quando voltar (o sistema consulta antes, para não duplicar). A **contingência offline** (emitir e transmitir depois) ainda não existe.
- Os nomes dos campos seguem a documentação pública do Focus NFe, mas **não foram testados contra o emissor real**. O primeiro teste em homologação pode pedir ajustes (eles ficam no arquivo `fiscal.js`).
- PIS e COFINS não são enviados (o emissor usa o padrão do Simples). O contador deve conferir o resultado.
- Confirme com o contador e a Sefaz-CE se o MEI precisa emitir NFC-e ao consumidor e a regra de vincular o pagamento (cartão e Pix) à nota. Pix estático, MEI e entrega com pagamento na porta são exceções nessa regra, pelo que li, mas ela pode mudar.

## Custo e lucro (ficha técnica)

1. Em **Estoque**, informe o custo de cada insumo (por kg, un ou litro).
2. Em **Cardápio > Editar item**, monte a **ficha técnica**: os ingredientes e a quantidade que sai do estoque a cada unidade vendida. A baixa de estoque passa a descontar todos eles.
3. A tabela do Cardápio mostra custo, lucro e **CMV** (custo sobre o preço; até 35% aparece verde). Em **Financeiro** aparecem o custo dos pratos, o lucro bruto e o lucro por prato. Vendas feitas antes de informar os custos não entram na conta. O menu Estoque mostra quantos insumos estão no mínimo ou abaixo.

## Delivery e pedidos online

Em **Ajustes > Delivery**: ligue "Receber pedidos online", defina pedido mínimo, tempo estimado, o WhatsApp do restaurante, os **bairros com a taxa de entrega** (um por linha, ex.: `Centro = 6,00`) e os entregadores. O link para o cliente é `/delivery.html` (QR Code na tela Delivery). O cliente escolhe os itens, entrega ou retirada, endereço e forma de pagamento, e acompanha o pedido pelo celular.

O pedido cai direto na cozinha (e na impressora, se estiver ligada) e na tela **Delivery**, com som e aviso. O status acompanha a cozinha sozinho (em preparo, pronto); o caixa marca "Saiu para entrega" com o entregador, "Entregue" e depois **Receber** (Pix com QR, dinheiro ou cartão). O botão "Avisar no WhatsApp" abre a conversa com a mensagem pronta para o cliente. Cancelar devolve os itens ao estoque. O pagamento é feito na entrega ou na retirada; o sistema não cobra online. Para os clientes acessarem de fora, o sistema precisa estar na VPS com HTTPS.

## Pix no caixa (simples, sem provedor)

Em **Ajustes > Pix** (só o gerente) informe o tipo e a chave Pix do restaurante, o nome do recebedor e a cidade (sem acento). Ao receber uma conta, escolha **Pix**: aparece o QR Code com o valor exato e o botão "Copiar Pix copia e cola". O cliente paga pelo app do banco. **A confirmação é manual**: o caixa confere no app do banco que o dinheiro entrou e então toca em "Confirmar pagamento". O QR é gerado no servidor, então precisa de internet. Chave vazia desliga o recurso.

## Uso só com celular ou tablet

Todo o sistema funciona no navegador do celular: cadastrar produtos (Cardápio), garçom abrir comanda e lançar pedidos, caixa fechar a conta. O menu vira um botão "☰ Menu" e as tabelas viram cartões. O servidor roda na VPS; só a instalação inicial pede um computador (ou quem instale para você).

## Impressão térmica

Comanda por setor (cozinha, bar), conta e recibo em impressoras de 58/80 mm (ESC/POS). Instalação do agente no computador do restaurante: `agent/LEIA-ME.md`.
Variável opcional no `.env`: `PRINT_CODEPAGE` (tabela de acentos da impressora; padrão 3).

## O que ainda não existe (próximas fases)

Nota fiscal com contingência offline e outros regimes (Lucro Presumido/Real), Pix com confirmação automática (via banco/provedor) e TEF, integração com iFood e envio automático de WhatsApp e multiloja.

## Importar o cardápio de uma vez

Em **Cardápio → Importar lista** (só o gerente). Escreva ou cole um item por linha, neste padrão:

```
Categoria; Nome; Preço; NCM; Setor
Lanches; X-Bacon; 28,90
Bebidas; Coca-Cola lata; 7,00; 22021000; bar
```

- Só os três primeiros campos são obrigatórios. NCM (8 números) e Setor (`cozinha`, `bar` ou `não`) são opcionais.
- Também vale escrever o título da categoria numa linha (`LANCHES`) e, embaixo, `Nome; Preço`, ou colar direto de uma planilha.
- **Baixar modelo** gera uma planilha CSV pronta para preencher no Excel/celular; **Escolher planilha** importa o arquivo.
- Antes de gravar, a prévia mostra o que é novo, o que já existe e as linhas com erro (que ficam de fora).
- Item com o mesmo nome na mesma categoria **só tem o preço atualizado**: ficha técnica, estoque e dados fiscais são mantidos.
- Depois da importação, ajuste a ficha técnica de cada item em Editar.

## Adicionais, retiradas e observações

- Em **Cardápio → Editar** de um item: *Adicionais com preço* (um por linha, `Bacon; 4,00`) e *Retiradas* (uma por linha, `Cebola`).
- No pedido (garçom, caixa, QR do cliente e delivery), tocar num item que tem opções abre a escolha; o preço é somado pelo servidor e o cliente não consegue alterar valores.
- Em qualquer item ainda não enviado, o botão **Obs / adicionais** permite escrever uma observação livre (ex.: "ao ponto").
- Aparece na comanda impressa (`+ Bacon`, `SEM Cebola`, `OBS: ...`), na tela da cozinha, na conta e no acompanhamento do delivery.
- Itens iguais com combinações diferentes ficam em linhas separadas. Adicionais ainda **não baixam estoque** (só o item base).

## Tamanhos e meio a meio (pizzaria, açaí, marmita...)

- Em **Cardápio → Editar**: *Tamanhos*, um por linha: `Nome; Preço; fator` (o fator é opcional). Exemplo: `Pequena; 30,00` / `Grande; 60,00; 2`.
  - O preço do item passa a ser o do tamanho escolhido; no cardápio aparece "a partir de" o menor.
  - O **fator** multiplica a ficha técnica: uma Grande com fator 2 gasta o dobro de insumos e o custo (CMV) acompanha.
- Marque **Aceita meio a meio** nos sabores que podem ser divididos. Na hora do pedido aparece "Meio a meio com…" (só sabores que têm o mesmo tamanho). Cobra o sabor mais caro; estoque e custo usam metade de cada sabor.
- Funciona no PDV, no garçom, no cardápio por QR e no delivery. Combina com adicionais (ex.: borda recheada).
- O nome na comanda sai assim: `½ Mussarela + ½ Calabresa (Grande)`.
- A checagem de "esgotado" considera uma unidade do tamanho base (não escala pelo fator).

## Venda por peso (self-service, espetaria, açougue)

- Em **Cardápio → Editar**, marque **Vendido por peso** e coloque o preço **por kg**.
- No PDV/garçom, tocar no item abre a janela de peso: digite `0,452` (kg) ou `452` (gramas; valores a partir de 10 são lidos como gramas). A prévia mostra o peso e o valor antes de lançar.
- O botão ⚖ da linha pesa de novo; × remove. A ficha técnica é por kg: o estoque baixa o peso exato.
- Comanda, conta e nota fiscal saem com `0,452 kg` e unidade KG. Itens por peso **não aparecem** no cardápio por QR nem no delivery.

## Várias mesas/ombrelones de uma vez

Em **Mesas → + Várias**: informe o nome (ex.: `Ombrelone`) e a quantidade; o sistema cria `Ombrelone 1`, `Ombrelone 2`... (nomes que já existem são pulados). Serve também para comandas numeradas (`Cartão 1`...).

## Assistente de tipo de negócio

- No primeiro acesso do gerente aparece **“Que tipo de negócio é o seu?”**. Também dá para abrir depois em **Ajustes → Tipo de negócio → Escolher modelo**.
- Modelos: hamburgueria, pizzaria, restaurante/self-service, barraca de praia, espetaria/churrasco e lanchonete/cafeteria.
- Cada modelo ajusta a **taxa de serviço**, cria as **mesas** (Mesa 1…, Ombrelone 1…) e pode colocar um **cardápio de exemplo** já com adicionais, tamanhos, meio a meio e venda por peso conforme o tipo. Os preços são só exemplo: troque em Cardápio ou use “Importar lista”.
- Opções de cardápio: *trocar pelo de exemplo*, *somar ao que já tenho* (não duplica) ou *não mexer*.
- Trocar o cardápio exige que não haja comandas abertas; com comandas abertas, as mesas também são mantidas.
- Os modelos ficam em `presets.js` (fácil de editar/adicionar).

## Pagamento dividido, trocar/juntar mesas, cancelamentos e estornos

**Pagamento dividido** (tela de pagamento do PDV/Caixa):
- *Pagar tudo*, *Dividir* (entre N pessoas: cada uma paga a sua parte) ou *Outro valor* (qualquer parte). Cada parte tem sua forma de pagamento (Dinheiro, Pix, Crédito, Débito) e, se quiser, o nome de quem pagou.
- A comanda fica aberta mostrando o que já foi pago e **quanto falta**; a última parte fecha a conta. O Pix gera o QR com o valor da parte.
- O Financeiro, o caixa em dinheiro, o recibo e a nota fiscal passam a considerar cada forma de pagamento (conta com mais de uma forma aparece como “Misto”).
- *Estornar a última parte* (cartão recusado, valor errado) exige autorização de gerente.

**Trocar de mesa / juntar contas**: botão **Trocar mesa** no PDV e no app do garçom. Mesa ocupada → as duas comandas são juntadas (itens, pagamentos parciais e histórico vão juntos). Mudar de/para o Balcão ajusta a taxa de serviço. Pedidos de delivery não trocam de mesa.

**Cancelar item já enviado**: link *Cancelar item* na linha. Pede o motivo, a quantidade e se o item volta ao estoque (marcado quando ainda não foi preparado; senão conta como perda). Quem não é gerente precisa do **login e senha de um gerente** na hora. A cozinha recebe a comanda impressa “*** CANCELADO ***”. Tudo fica no Registro de atividades e no card **Cancelamentos e estornos** do Financeiro.

**Estornar conta paga**: Financeiro → Últimas vendas → *Estornar*. A conta volta a ficar aberta e o valor sai do faturamento. Se houver nota fiscal autorizada, cancele a nota antes. O estoque já baixado não volta.

## Despesas, lucro líquido, contador e inventário (v3.1)

- **Despesas** (menu Gestão, só gerente): cadastre aluguel, energia, salários etc. Despesas "todo mês" se repetem sozinhas (com data final opcional). A tela mostra o resultado do mês: receita − custo dos pratos − comissões − perdas − despesas = **lucro líquido** e margem. A taxa de serviço não entra como receita (normalmente é da equipe); há uma opção para contá-la.
- **Exportar para o contador**: na tela Despesas, escolha o período e baixe CSV de vendas (uma coluna por forma de pagamento, CMV, NFC-e), itens vendidos, despesas e perdas. Abre direto no Excel (separador `;`, vírgula decimal).
- **Perdas**: em Estoque, botão "Perda" por insumo (vencimento, quebra, sobra de preparo, uso interno). Itens cancelados depois de preparados também contam como perda, pelo custo.
- **Contagem de estoque**: botão "Contagem de estoque". Digite o que contou; a diferença vira perda (falta) ou sobra e o estoque é corrigido. Fica no histórico.
- Caixa, garçom e cozinha não veem despesas, perdas nem contagens.

## Fechamento de caixa (v3.2)

Em **Caixa > Fechar caixa**: o sistema mostra quanto deveria ter na gaveta (troco inicial + vendas em dinheiro + suprimentos − sangrias). Digite o que contou e quanto troco fica para o próximo turno. Se houver diferença, a observação é obrigatória. O fechamento fica no histórico e o próximo turno começa do troco deixado. Gerente e caixa podem fechar.

## Funcionar sem internet (v3.3)

O sistema roda 100% no computador do restaurante. Garçons e cozinha usam o Wi-Fi do próprio restaurante; a internet só é necessária para Pix por provedor, nota fiscal e pedidos online. A fonte agora vem junto (não busca nada na internet) e o aplicativo no celular guarda as telas, então abre mesmo com o Wi-Fi fraco.

- **Celulares na mesma rede**: ao iniciar, a janela mostra o endereço (ex.: `http://192.168.0.10:3000`). Abra esse endereço no celular. Para o endereço não mudar, reserve um IP fixo para o computador no roteador (procure "reserva de DHCP" ou "IP fixo" no painel do roteador, normalmente `192.168.0.1`).
- **Ligar sozinho com o Windows**: dê dois cliques em `instalar-inicio-automatico.bat`. O sistema liga quando o computador inicia e religa se cair. Para desfazer, `remover-inicio-automatico.bat`. Mensagens ficam em `servidor.log`.
- **Backup em pen drive**: copie `configuracao.exemplo.bat` para `configuracao.bat`, ajuste a letra do pen drive/HD em `BACKUP_EXTRA_DIR` e reinicie. Todo dia a cópia do backup também vai para lá (Ajustes mostra se deu certo; se o pen drive estiver desligado, tenta de novo a cada 10 minutos). No Docker/VPS, use `BACKUP_EXTRA_DIR` apontando para uma pasta montada.
- **Se a internet cair**: vendas, comandas, cozinha e impressão continuam normais. Se o Wi-Fi do celular cair, o que for digitado fica guardado no aparelho e é enviado quando voltar.
- **Limite honesto**: se o computador do restaurante desligar, ninguém consegue usar até ele voltar. Use um nobreak e mantenha o backup em pen drive.

## Versão 4.0: comissão, cupons, pontos, fotos e reservas

- **Comissão do garçom** (Despesas > Comissão dos garçons): defina o percentual. Vale sobre o consumo (sem taxa de serviço) das contas abertas pelo próprio garçom. A tela mostra quanto pagar a cada um no mês e o total entra no cálculo do lucro.
- **Cupons** (Promoções): crie códigos como BEMVINDO10 (porcentagem ou valor), com pedido mínimo, validade e limite de usos. No PDV, o botão **Cupom** aplica o código na comanda; **Remover desconto** desfaz. Os clientes também usam no Delivery. Cada cupom conta o uso ao fechar a conta e volta se a conta for estornada.
- **Pontos de fidelidade** (Promoções): ligue o programa e defina quantos pontos a cada R$ 1 e quanto vale cada resgate. Escolha o cliente na comanda: ele ganha pontos ao pagar e o botão **Usar pontos** troca por desconto. Estorno devolve os pontos.
- **Fotos no cardápio**: em Cardápio, edite o item e escolha a foto (o sistema reduz sozinho). Aparece no cardápio do QR Code e no Delivery. Ficam na pasta `data/fotos`, que não entra no backup do banco: ao trocar de computador, copie a pasta `data` inteira.
- **Reservas** (menu Operação): cadastre nome, dia, hora, pessoas e mesa. Marque Chegou, Não veio ou Cancelar. Gerente, caixa e garçom usam.

## Versão 4.1: correções

- **Pontos**: trocar ou tirar o cliente retira o desconto dos pontos. Ao juntar mesas, os pontos seguem para a conta do mesmo cliente; se os clientes forem diferentes, o desconto sai e o cliente fica com os pontos. Vale um cupom por conta.
- **Desconto com cupom ou pontos**: o campo Desconto só muda a parte digitada à mão. Para tirar cupom ou pontos, use **Remover desconto**.
- **Caixa**: o dinheiro conta no turno em que entrou, mesmo que a conta ainda esteja aberta. Estorno em dinheiro sai do caixa no turno em que foi feito e aparece numa linha própria no fechamento.
- **Delivery cancelado**: não pode ser pago nem reaberto, devolve o cupom e imprime o aviso na cozinha. Se já houver uma parte paga, estorne antes de cancelar.
- **Cozinha**: o papel "CANCELADO" sai também para prato em preparo.
- **Cardápio por QR**: o limite é de 12 pedidos a cada 10 minutos **por mesa** (e 200 por internet).
- **Uma comanda por mesa**: se dois aparelhos abrirem a mesma mesa, os itens vão para uma comanda só. O Balcão continua aceitando várias.
- **Mesa juntada**: não reaparece quando um aparelho sem sinal volta. Itens novos dele vão para a conta certa.
- **Estornar conta**: se a mesa já estiver com outra comanda, libere a mesa antes.
- **Reservas** feitas pelo caixa e pelo garçom agora são salvas.
- **Sem conexão**: o aviso não cobre mais o botão "Enviar à cozinha" no celular.

## Versão 4.2: senha obrigatória e velocidade

- **Primeiro acesso**: `admin123` só entra no computador onde o sistema está instalado, e só para criar a senha nova. Quem já usava essa senha também precisa trocar.
- **Senhas fáceis** (123456, admin123, o próprio usuário...) não são aceitas para gerente e caixa. Garçom e cozinha continuam podendo usar senha curta. O agente de impressão não muda.
- **Velocidade**: o aparelho do gerente e do caixa recebe o mês atual (no mínimo 9 dias); o do garçom e da cozinha, só o movimento recente. Meses antigos são buscados na hora em Parceiros, Despesas e exportação. Nada é apagado do banco.
- **Sem internet**: meses antigos de parceiros e o total por cliente precisam de conexão com o servidor.
- **Número do delivery** recomeça do 1 a cada dia.
- **Reservas** com mais de 90 dias não aparecem mais na tela (continuam no banco).
- **Proxy próprio** (Nginx em outra máquina): defina `TRUST_PROXY=1` para o sistema enxergar o IP real do cliente. No Docker com Caddy não precisa mexer.

## Versão 4.3: relatórios, vendas e letra maior

- **Relatórios** (menu Gestão, só gerente): escolha Hoje, Ontem, 7 dias, Este mês, Mês passado ou qualquer período de até 13 meses. Sete relatórios prontos: por dia, por hora, dia da semana (com média), por garçom, por produto, de onde vem (salão, balcão, delivery e parceiros) e forma de pagamento. **Baixar planilha** salva o relatório aberto.
- **Comparar com o período anterior**: um mês é comparado com os mesmos dias do mês anterior (1 a 10 com 1 a 10); outros períodos, com a mesma quantidade de dias logo antes. As datas comparadas aparecem na tela.
- **Vendas sem os 10%**: a taxa de serviço aparece separada em Relatórios, Vendas, Financeiro e Painel. O valor é igual à "Receita" da tela Despesas (com a opção de contar a taxa desligada).
- **Vendas** (gerente e caixa): todas as contas pagas, com busca por mesa ou item e filtros de pagamento, garçom e origem. **Ver conta** mostra os itens, imprime o recibo e estorna, inclusive de meses antigos.
- **Letra maior no PC** em todas as telas.
- Relatórios e Vendas precisam de conexão com o servidor.

## Versão 4.4: compras, fornecedores e contas a pagar

**Compras** (menu Gestão, só gerente)
- **Importar XML da nota**: use o arquivo `.xml` que o fornecedor manda por e-mail (não o PDF). O fornecedor é cadastrado sozinho, com itens, impostos, frete e parcelas. A mesma nota não entra duas vezes.
- **Compra sem XML**: para feira, peixaria e compras sem nota.
- **Conferir**: em cada item, escolha o insumo e diga quanto vem em cada caixa ("Cada CX tem quantos un?" 12). Em "Chegou", coloque menos se faltou. O sistema lembra da escolha na próxima compra do mesmo fornecedor.
- **Dar entrada** soma no estoque, recalcula o custo e cria as contas a pagar. **Desfazer entrada** volta tudo (desde que nenhuma parcela tenha sido paga).
- O custo do insumo é a **média** entre o que já havia e o que chegou. A tela avisa se o preço subiu ou baixou.
- **Não vai para o estoque**: limpeza, descartáveis etc. entram como gasto do mês.

**Contas e despesas**
- **Contas a pagar** junta as parcelas de compras e as despesas (aluguel, energia...). Mostra atrasadas, as que vencem hoje e as próximas. O Painel e o menu avisam.
- **Pagar** aceita pagamento em partes, juros/multa e quitar com desconto. "Dinheiro do caixa" registra a sangria sozinho.
- **Compra de insumo não aparece como despesa** no Resultado do mês, porque o custo já é descontado quando o prato é vendido (CMV). Se aparecesse nos dois, o lucro sairia menor do que é.
- Despesas cadastradas antes da 4.4 só aparecem em Contas a pagar a partir da data da atualização: as antigas não viram "atrasadas".

**Valores digitados**: `1.500,00`, `1500,00` e `1500` agora são lidos como mil e quinhentos. Antes, `1.500,00` era gravado como 1,50: confira valores antigos digitados com ponto.

## Versão 4.5: combos, couvert, cortesia, fiado e acerto de entregador

- **Combos** (Cardápio > + Combo): junte itens do cardápio por um preço só. Uma parte pode ter mais de uma opção (ex.: qual bebida) e o cliente escolhe, no garçom, no PDV, no QR e no delivery. Cada item baixa o próprio estoque e sai na impressora do setor dele. Na nota fiscal, o combo vira os itens que o formam, com o preço repartido. Itens por peso não entram em combo; item com tamanhos usa o primeiro tamanho.
- **Couvert** (Ajustes > Restaurante): valor por pessoa. No PDV e no garçom, use − e + para dizer quantas pessoas. Não entra nos 10%, no cupom nem nas comissões. Se mudar o valor nos Ajustes, contas já abertas com couvert mantêm o antigo.
- **Cortesia** (PDV, no item já enviado): o item fica por R$ 0,00, com motivo e autorização do gerente. Aparece em Financeiro > Cancelamentos, estornos e cortesias. O custo do prato continua contando no lucro. Dá para tirar a cortesia enquanto a conta está aberta.
- **Fiado**: o gerente define o limite em Clientes > Editar (vazio = não vende fiado). Ao pagar, escolha o cliente na comanda e a forma **Fiado**. A venda conta no dia em que aconteceu; o recebimento (Clientes > Fiado) só baixa a dívida. Dinheiro recebido entra no caixa como suprimento.
- **Acerto de entregador** (Delivery): mostra as entregas de cada um, recebe as contas em aberto, soma o ganho (taxa do bairro ou valor fixo, em Ajustes > Delivery) e diz quanto ele entrega ao caixa. O ganho vira a despesa "Entregadores". Aparecem as entregas dos últimos 15 dias: desmarque as que já foram acertadas por fora.
- **Correção**: pausar um item do cardápio de exemplo apagava a ficha técnica dele. Confira em Cardápio se algum item ficou sem ficha.
- **Contador**: confirme como o couvert e a cortesia devem aparecer na nota. Hoje o couvert vai em "outras despesas" e a cortesia não entra.

## Versão 4.5.1: tela de boas-vindas e leitura

- **Tipo de negócio**: tela nova, com nove modelos: Restaurante, Self-service, Pizzaria, Hamburgueria, Barraca de praia, Bar e petiscaria, Espetaria e churrasco, Lanchonete e cafeteria, Açaí e sorveteria. O rodapé mostra o que será criado antes de confirmar. Para abrir de novo: Ajustes > Tipo de negócio.
- **Leitura**: cores refeitas no modo claro e no escuro. Todo texto tem contraste de pelo menos 4,5 para 1 (3 para 1 nos títulos grandes e botões desativados).
- **Fonte**: os títulos usam a Inter, que já vem no pacote, e ficam iguais em qualquer computador.

## Versão 4.6: ícones próprios e atalhos

- **Painel**: oito atalhos com desenho próprio. Cada um mostra o que está acontecendo (contas pedidas, itens na cozinha, entregas, reservas do dia).
- **Ícones**: 23 desenhos em vetor (`public/icons.js`), feitos para este sistema, nas cores da marca e com versão para o modo claro e o escuro. Também aparecem no tipo de negócio e nas telas ainda vazias.

### 4.6.1: botões sempre à vista

- Cardápio: a tabela usa a largura toda e **Editar** é o primeiro botão da linha. O cartão do QR Code desceu; o botão "QR Code" no topo leva até ele.
- Em todas as tabelas, os botões da linha ficam presos à direita quando a tela é estreita, em vez de sumirem na borda.

## Versão 4.7: o prato completo de uma vez

- Em Cardápio > Novo item, o dono **escreve** os ingredientes (nome, quanto vai, g/kg/ml/l/un e, se quiser, o preço). Não precisa cadastrar nada no Estoque antes.
- Ingrediente novo é criado sozinho, **sem controle de quantidade**: conta no custo e no lucro, não baixa, não avisa que acabou e nunca trava a venda.
- Para passar a controlar um deles: Estoque > Controlar estoque, e informe a quantidade.
- Compra recebida de um ingrediente sem controle só atualiza o custo.
- A foto já pode ser escolhida ao criar o item. Tamanhos, adicionais, peso e dados fiscais ficam recolhidos.

## Versão 4.8: ficha técnica completa

Tudo é opcional: nome, categoria e preço continuam bastando para vender.

- **Perda na limpeza:** em cada ingrediente em kg ou litro, "De 1 kg comprado, sobram 800 g". Digite no prato o peso já limpo; custo e baixa do estoque usam o peso bruto.
- **Rendimento:** digite a receita inteira e diga quantas porções ela rende.
- **Receitas da casa** (Cardápio > Receitas da casa): molho, purê, tempero. Ao vender o prato, o sistema baixa os ingredientes da receita na proporção usada. Uma receita pode usar outra, mas nunca a si mesma.
- **Embalagem para entrega:** conta e baixa só em pedidos do Delivery (entrega e retirada).
- **Modo de preparo:** tempo, passo a passo e montagem. A cozinha abre tocando no nome do prato; a ficha não mostra preços e pode ser impressa.
- **Preço sugerido:** custo dividido pelo CMV desejado (padrão 30%). Considera só os ingredientes, não taxas, impostos ou salários.
- Contas já fechadas guardam o custo do dia da venda e não mudam.
