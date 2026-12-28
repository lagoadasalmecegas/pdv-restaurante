# Agente de impressão

O sistema fica na VPS e não enxerga as impressoras do restaurante. O agente é um programinha que roda
**num computador do restaurante** (o que está na mesma rede/USB das impressoras), busca o que há para imprimir
e manda para a impressora certa. Se o computador ou a internet cair, os papéis ficam na fila e saem quando voltar.

## 1. No sistema (uma vez)
1. **Ajustes > Usuários e cargos > + Usuário**: cargo **Impressora (agente)**, login `impressora`, uma senha com 6+ caracteres.
2. **Ajustes > Impressão térmica**: ligue os setores que existem (Cozinha, Bar, Caixa), escolha 80 mm ou 58 mm e salve.
3. **Cardápio > Editar** em cada item: escolha onde a comanda sai (Cozinha, Bar ou "Não imprime").

## 2. No computador do restaurante
1. Instale o [Node.js](https://nodejs.org) (versão 18 ou mais nova).
2. Copie a pasta `agent/` para o computador. Copie `config.exemplo.json` para `config.json` e edite:
   - `server`: o endereço do sistema; `login` e `pass`: o usuário Impressora criado acima.
   - `printers`: onde está cada impressora (só as que existem):
     - `tcp://192.168.0.50:9100` impressora de rede (a mais simples; veja o IP imprimindo o autoteste dela)
     - `file:///dev/usb/lp0` USB no Linux
     - `win:\\\\localhost\\EPSON` impressora USB compartilhada no Windows (compartilhe com o nome EPSON)
     - `cmd:lp -d EPSON -o raw` qualquer comando que receba os bytes (ex.: CUPS)
3. Rode: `node print-agent.js`. Deve aparecer "conectado ao servidor". Em **Ajustes > Impressão**, o setor mostra "Agente ligado".
4. Clique em **Imprimir teste**. Se os acentos saírem trocados, a impressora usa outra tabela de caracteres:
   no servidor defina `PRINT_CODEPAGE` (padrão 3 = português CP860; tente 2 ou 16) e reinicie.

Para o agente subir sozinho com o computador: no Windows, crie uma tarefa agendada "Ao iniciar" com
`node C:\caminho\agent\print-agent.js`; no Linux, um serviço systemd (`ExecStart=/usr/bin/node /caminho/agent/print-agent.js`, `Restart=always`).

## Como funciona
- Ao **enviar à cozinha**, sai um papel por setor só com os itens daquele setor (mesa em letras grandes, senha, hora, quem lançou).
- Ao **garçom pedir a conta**, sai a conta no Caixa. No PDV e na tela do Caixa há "Imprimir conta"; em Financeiro, "Recibo".
- Se o setor Caixa estiver desligado, "Imprimir conta/Recibo" abre a impressão do navegador (serve qualquer impressora do computador).
- Conta e recibo trazem "NÃO É DOCUMENTO FISCAL": nota fiscal é outra etapa.
- Papel que falhar 6 vezes aparece como "Falhou" em Ajustes > Impressão, com botão "Tentar de novo". Pedidos com mais de 6 horas na fila são descartados (não faz sentido imprimir a comanda de ontem).
