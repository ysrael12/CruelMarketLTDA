# Especificação P1 — Testes da aplicação CruelMarket

**Status:** proposta de validação
**Prioridade:** foco em sistemas distribuídos
**Escopo:** código e infraestrutura visíveis em `app/`, com ênfase em NestJS, Spring Boot, RabbitMQ, particionamento, persistência e execução em múltiplas instâncias.

## 1. Objetivo

Verificar com evidência reproduzível que os fluxos principais continuam corretos sob concorrência, duplicação de mensagens, falha de serviços, reconexão do broker e reinício de instâncias. O objetivo não é apenas comprovar que os serviços iniciam, mas detectar perda, duplicação, reordenação indevida, inconsistência e indisponibilidade parcial.

## 2. Leitura do código e riscos que os testes devem cobrir

A árvore contém testes unitários úteis no market-data (casos de uso, particionamento, publicador e agendadores), porém o teste Spring de `order service` observado apenas valida que o contexto inicia. Os testes distribuídos e de fluxo completo ainda precisam ser especificados.

Pontos de atenção identificados no código atual, que devem virar testes de caracterização e/ou bloqueios antes de prometer as propriedades correspondentes:

1. **Entrega duplicada:** consumidores RabbitMQ podem receber novamente uma mensagem após falha entre processamento e ACK. `RegistrarNegociacaoUseCase` persiste a negociação, mas não aparenta deduplicar por ID de evento. O contrato deve decidir e testar idempotência; não assumir “exactly once”.
2. **Identificadores instáveis na ponte:** `PonteTrades` cria IDs aleatórios para cada mensagem recebida. Redelivery pode representar a mesma trade com IDs diferentes, impedindo deduplicação no consumidor posterior.
3. **Estado do livro em memória:** `OrderService` mantém listas de compra/venda na memória do processo. Reiniciar a instância pode perder ordens ainda abertas; o teste deve revelar e classificar esse comportamento até existir contrato de recuperação.
4. **Filas distintas do fluxo de ordens:** `OrderService` consome `ordens.fila`, enquanto `Sonda` escuta `q.ordens` quando `cruel.broker.sonda=true`. Não são a mesma fila no código inspecionado; confirmar bindings e consumidores reais antes de inferir competição. A `Sonda` ainda pode consumir/descartar eventos incompatíveis nas filas de diagnóstico/pub-sub.
5. **Compose versus código:** o Compose referencia diretórios de serviços não visíveis na árvore (incluindo `websocket`, `session` e `matching engine`), e o `Sonda` possui configuração habilitada nas propriedades do serviço inspecionado. A lista de componentes efetivamente implantáveis precisa ser confirmada antes dos testes E2E.
6. **Garantia de publicação:** `RabbitPublicadorPreco` usa `channel.publish` e trata o retorno de backpressure com `drain`; isso não equivale a publisher confirm. Testar falha/conexão e documentar a garantia real de entrega antes de depender de publicação durável sem perda.
7. **Particionamento cruzado de stacks:** NestJS e Java implementam hash/normalização de ticker para escolher partição. O contrato exige resultados idênticos para o mesmo ticker, inclusive caracteres não ASCII, espaços, ticker vazio e hash negativo.

Esses pontos não são considerados bugs corrigidos por esta spec: são riscos a verificar, priorizar e resolver conforme os resultados.

## 3. Pirâmide e níveis de teste

| Nível | O que valida | Dependências | Frequência |
|---|---|---|---|
| Unitário | Regras de domínio, validações, ordenação/preço do matching, hash/partição, retry/backoff e tratamento de erro | Mocks/fakes | A cada alteração |
| Componente | Um serviço com banco/broker reais, sem implantar todo o sistema | Testcontainers ou Compose de teste | PR/CI |
| Contrato de mensagens | Compatibilidade de payload, routing key, headers, ACK/NACK, DLQ e versões | RabbitMQ real | PR/CI |
| Integração distribuída | Caminhos entre serviços e recuperação de falha | Compose isolado, dados descartáveis | PR principal/nightly |
| Carga/resiliência | Saturação, latência, recuperação e degradação | Ambiente dedicado | Antes de entrega/release |

Os testes devem ser determinísticos sempre que possível: relógio e aleatoriedade controláveis, IDs previsíveis, timeout explícito, dados isolados por execução e espera por condição (não `sleep` fixo como sincronização principal).

## 4. Invariantes de negócio e distribuição

Os testes de integração devem afirmar, pelo menos, os seguintes invariantes:

- Para toda negociação persistida: ticker válido, quantidade positiva, preço positivo e referências de compra/venda presentes conforme o contrato final.
- Uma ordem nunca casa com ela própria; compra só casa quando o preço limite satisfaz a regra do matching.
- Quantidade negociada não excede a quantidade restante de nenhuma ordem; quantidade remanescente nunca fica negativa.
- Uma mensagem válida deve ter um resultado observável (processada, rejeitada ou enviada à DLQ); nunca desaparecer silenciosamente.
- A mesma mensagem redeliverada não deve produzir efeitos financeiros duplicados **se o contrato de idempotência for adotado**. Caso a aplicação ainda não garanta isso, o teste deve ser marcado como falha conhecida/bloqueio, não removido.
- Eventos do mesmo ticker seguem a mesma partição em Java e NestJS; ordenação deve ser garantida apenas dentro do escopo oferecido pelo broker/partição, não globalmente entre tickers.
- Indisponibilidade temporária de um serviço não deve corromper dados já persistidos nem impedir serviços independentes de iniciar, salvo dependência explicitamente documentada.
- ACK só ocorre depois da conclusão durável do processamento. Falhas transitórias devem permitir retry; mensagens permanentemente inválidas não devem gerar loop infinito de redelivery.

## 5. Matriz principal de testes distribuídos

### 5.1 Mensageria, entrega e idempotência

| ID | Cenário | Procedimento | Resultado esperado |
|---|---|---|---|
| MSG-01 | Contrato de routing | Publicar evento de ordem, trade e preço para tickers conhecidos; conferir exchange, routing key e consumidor inscrito | Evento chega somente aos consumidores previstos; formato e partição correspondem ao contrato |
| MSG-02 | Payload inválido | Enviar JSON/corpo truncado, campos ausentes, tipo incorreto, quantidade/preço inválidos | Rejeição explícita; sem persistência ou efeito de matching; encaminhamento para DLQ conforme configuração |
| MSG-03 | Redelivery antes do ACK | Forçar encerramento do consumidor após receber e antes do ACK; permitir redelivery | Mensagem volta a ser processada; efeito final único ou falha conhecida de idempotência registrada |
| MSG-04 | Duplicata após ACK ambíguo | Simular persistência bem-sucedida e perda da conexão antes do ACK; reenviar mesma mensagem | Nenhuma negociação/atualização financeira duplicada se a chave idempotente estiver implementada |
| MSG-05 | Poison message | Entregar mensagem inválida várias vezes | Não há retry infinito; mensagem fica na DLQ com motivo inspecionável, sem segredos/payload sensível no log |
| MSG-06 | Broker indisponível no publish | Interromper RabbitMQ durante publicação | Falha identificável; nenhuma confirmação falsa de sucesso; recuperação após broker voltar conforme política definida |
| MSG-07 | Backpressure | Publicar volume que provoque pressão no canal | Produtor respeita backpressure sem bloquear indefinidamente nem perder evento silenciosamente |
| MSG-08 | Reconexão do consumidor | Reiniciar/quebrar RabbitMQ durante consumo e restaurá-lo | Conexão, canal, declarações e consumidores voltam; serviço não cria consumidores duplicados |
| MSG-09 | DLQ | Produzir falha permanente no consumer e inspecionar DLQ | Evento vai para fila/exchange configurada exatamente uma vez por tentativa final conforme política definida |
| MSG-10 | Sonda não compete com a fila de ordens funcional | Iniciar serviço com `cruel.broker.sonda=true`, inspecionar consumidores e publicar ordem identificável em `ordens.fila` | Confirmar que `Sonda` usa a fila distinta `q.ordens`, e que `OrderService` converte, processa e ACKa a mensagem de `ordens.fila`; qualquer erro de conversão/rejeição reprova o fluxo |

### 5.2 Particionamento e ordenação

- **PAR-01 — Paridade Java/NestJS:** mesmos casos de ticker produzem mesma normalização, índice de partição e routing key nos dois serviços.
- **PAR-02 — Hash negativo e limites:** partição fica sempre em `[0, total)` para valores de hash negativos; validar total mínimo e inválido.
- **PAR-03 — Mesmo ticker:** milhares de eventos do mesmo ticker chegam à mesma partição e preservam a ordem definida pelo publisher.
- **PAR-04 — Tickers independentes:** tickers distintos podem progredir em paralelo sem uma garantia artificial de ordem global.
- **PAR-05 — Mudança de número de partições:** documentar que alterar `PARTICOES` pode remapear ticker; testar implantação com valor divergente e falhar rápido/alertar em vez de dividir silenciosamente um ticker entre filas incompatíveis.
- **PAR-06 — Caracteres:** ticker com acento, pontuação, caixa diferente, vazio e somente caracteres removíveis tem resultado idêntico nas implementações; se houver incompatibilidade, ajustar contrato ou rejeitar a entrada antes de publicar.

### 5.3 Falhas, reinício e recuperação

| ID | Falha injetada | Verificação |
|---|---|---|
| REC-01 | Reiniciar consumidor durante processamento | Sem perda silenciosa; mensagem redeliverada e efeito compatível com idempotência |
| REC-02 | Parar uma réplica do serviço | Outras réplicas continuam atendendo; broker redistribui mensagens; nenhuma duplicação de consumidor exclusivo |
| REC-03 | Reiniciar ordem/matching com ordens abertas | Resultado comparado ao contrato: ordens recuperadas do armazenamento ou perda explicitamente reconhecida como limitação atual |
| REC-04 | Reiniciar market-data | Ativos, eventos e negociações persistidas sobrevivem; agendadores não duplicam disparos nem deixam eventos vencidos sem tratamento |
| REC-05 | Reiniciar nós RabbitMQ individualmente | Publicação/consumo continuam conforme quorum e política do cluster; medir tempo de recuperação e mensagens indisponíveis |
| REC-06 | Perder conexão do banco | Serviço falha/degrada de forma observável; não confirma evento como concluído antes da persistência; recupera após retorno |
| REC-07 | Encerrar serviço graciosamente | Timers/consumidores/conexões encerram; mensagem em processamento fica ACK ou volta à fila, sem estado ambíguo silencioso |
| REC-08 | Broker fica indisponível no boot | Serviços seguem a política declarada (iniciar degradado ou falhar readiness); reconectam sem restart manual quando permitido |

### 5.4 Concorrência e consistência

- **CON-01 — Ordens concorrentes:** publicar simultaneamente ordens de compra/venda para o mesmo ticker; conferir que cada quantidade é consumida no máximo uma vez e que o resultado respeita prioridade preço/tempo definida.
- **CON-02 — Escritor ativo:** com múltiplas instâncias, validar que apenas um consumidor ativo processa cada fila particionada quando essa é a intenção do `singleActiveConsumer`.
- **CON-03 — Mesmo evento paralelo:** entregar duas cópias simultâneas do mesmo evento; verificar unicidade/idempotência no armazenamento e ausência de negociação duplicada.
- **CON-04 — Concorrência entre tick e trade:** atualizar preço por tick e por negociação simultaneamente; validar regra final de precedência e consistência entre `precoReferencia` e `ultimoPreco`.
- **CON-05 — Persistência versus publish:** forçar falha entre escrita no banco e publicação; classificar o resultado e validar mecanismo de retry/outbox quando existir. Não assumir atomicidade entre PostgreSQL/SQLite e RabbitMQ.
- **CON-06 — Concorrência de scheduler:** executar mais lento que o intervalo configurado; provar que `AgendadorTick` não sobrepõe ticks na mesma instância; em múltiplas réplicas, verificar se mais de um scheduler altera o mercado e aplicar coordenação/eleição se necessário.

### 5.5 APIs e integração funcional

Fluxos mínimos ponta a ponta:

1. Consultar ativos no gateway → market-data → banco.
2. Executar tick → persistir mudança → publicar `price.updated` → consumidor inscrito recebe.
3. Consumir `trade.executed` → validar evento → salvar negociação → atualizar último preço → publicar preço.
4. Submeter ordem → validação/matching conforme serviços ativos → publicar resultado → registrar negociação.
5. Consultar histórico após negociação persistida.
6. Evento de falência → ativo passa a inativo → nova negociação para ativo falido é descartada segundo o contrato.

Para cada fluxo, validar status HTTP, schema/campos, persistência, evento publicado, trace/log de correlação e comportamento em erro. Testar também 4xx de entrada inválida, 404 de ativo inexistente e falhas 5xx de dependência sem vazar stacktrace ou credenciais.

## 6. Carga e desempenho

Executar apenas depois de fixar ambiente e dados de referência. Relatar taxa de chegada, concorrência, duração, erros, uso de CPU/memória, filas e tempo de recuperação.

- **Carga base:** tráfego representativo de consultas, ticks e ordens por 10 minutos.
- **Pico:** 3× a carga base por 5 minutos; confirmar que filas escoam depois do pico.
- **Soak:** carga base por 60 minutos; procurar crescimento contínuo de memória, listeners duplicados e backlog crescente.
- **Burst por ticker:** concentração de ordens em um ticker versus distribuição entre partições; identifica gargalo de single-writer/partição quente.
- **Critérios iniciais (ajustáveis após baseline):** erro técnico <1%; p95 de consultas HTTP <1 s; backlog volta ao nível pré-pico em até 2× o tempo do pico; nenhuma negociação duplicada; nenhuma perda sem classificação. Não são SLAs até serem medidos e aprovados.

## 7. Automação e isolamento

- Unitários de market-data: `cd "app/microservicos/market data" && bun test` e `bun run typecheck`.
- Spring: executar `./mvnw test` dentro dos módulos Maven realmente ativos (`order service`, `gateway`, `npcs` e demais presentes).
- Integração: Compose de teste dedicado, com nomes de projeto únicos, portas isoladas, volumes temporários, healthchecks e teardown automático. Nunca apontar testes a dados de desenvolvimento ou volumes persistentes compartilhados.
- Fixar versões de imagens e dependências nas execuções de CI; capturar logs, estado de filas e resultados dos testes que falham.
- Testes de falha/carga devem ser opt-in e executados em ambiente isolado; nunca parar broker ou banco compartilhado.
- Para cenários assíncronos, aguardar condição com deadline (por exemplo, mensagem persistida ou estado esperado); timeout deve imprimir estado observado das filas/serviços.

## 8. Critérios de conclusão da P1

- Todas as regras de domínio e contratos de mensagem têm testes automatizados.
- Fluxo ponta a ponta de ordem → trade → market-data/persistência foi executado com RabbitMQ real e banco descartável.
- Testes de redelivery, indisponibilidade e reinício estão automatizados ou registrados como limitação conhecida com evidência e responsável.
- Não há perda/duplicação silenciosa; cada falha termina em sucesso, retry limitado, rejeição/DLQ ou erro explícito.
- Particionamento Java/NestJS é comprovadamente compatível para os casos de teste do contrato.
- Resultados de carga incluem configuração, versão, volume e baseline; critérios são separados de metas ainda não medidas.
- O Compose testado corresponde aos serviços e imagens efetivamente mantidos no repositório.

## 9. Ordem recomendada

1. Confirmar o conjunto de serviços ativo e tornar inicialização/healthcheck do Compose reproduzível.
2. Corrigir/documentar a desserialização de eventos da `Sonda`, IDs de trade e idempotência; manter explícita a distinção entre `ordens.fila` e `q.ordens`.
3. Criar testes de contrato de partição e mensagens Java/NestJS.
4. Adicionar testes de integração com RabbitMQ e banco reais descartáveis.
5. Automatizar falhas/redelivery/reinício e estabelecer propriedades de recuperação.
6. Executar testes de carga e calibrar limites após obter baseline.

**Fora do escopo:** afirmar entrega exactly-once, criar SLA definitivo, modificar código de produção ou testar serviços cujo código ativo não está disponível. Esses pontos dependem de decisões de contrato e dos resultados dos testes de caracterização.
