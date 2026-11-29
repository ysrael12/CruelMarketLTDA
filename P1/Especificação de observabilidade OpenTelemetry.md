# Especificação P1 — Observabilidade com OpenTelemetry e Grafana

**Status:** proposta para implementação
**Escopo:** instrumentação dos microserviços NestJS e Spring Boot, coleta via OpenTelemetry e painel Grafana.
**Objetivo:** acompanhar disponibilidade, latência, erros e os fluxos centrais de mercado (ticks, ordens e negociações), permitindo localizar falhas entre serviços e RabbitMQ.

## 1. Análise do código e escopo observado

A análise do código-fonte e do `app/compose.yml` identificou estes componentes relevantes:

| Serviço/componente | Stack observada | Sinais de negócio candidatos |
|---|---|---|
| `market-data` | NestJS | endpoints `/ativos`, `/eventos`, `/health`; geração de ticks; publicação de preços; consumo de `trade.executed`; persistência de negociações e ativos; rejeição de mensagem para DLQ |
| `gateway` | Spring Boot | encaminhamento de chamadas para market-data e endpoints de ativos/eventos/health; autenticação e relay de atualizações conforme controladores e serviços existentes |
| `order` | Spring Boot | consumo de ordens via RabbitMQ, validação/formato de mensagem, casamento de compras e vendas e publicação de trades |
| `npcs` | Spring Boot | consumo de preços, execução periódica dos agentes e envio opcional de ordens |
| `user-data`, `websocket-*` | Spring Boot conforme Compose | incluídos na instrumentação base; métricas de domínio específicas dependem de confirmar os fluxos e classes efetivamente presentes |

O Compose também referencia serviços sem fonte correspondente visível na árvore analisada (por exemplo, `microservicos/websocket`, `session`, `matching engine`) e mantém possíveis versões/nomes legados. A instrumentação deve começar pelos serviços com código e imagem efetivamente usados no Compose; não se deve inventar métricas para componentes ainda não confirmados.

## 2. Arquitetura proposta

```text
NestJS / Spring Boot
  ├─ métricas e traces OpenTelemetry (OTLP)
  └─ exportação para OpenTelemetry Collector
          ├─ métricas → Prometheus → Grafana
          └─ traces → backend compatível com OTLP (ex.: Jaeger/Tempo), decisão de implantação separada
```

- Usar **OpenTelemetry como padrão de instrumentação** nos serviços; evitar bibliotecas proprietárias de métricas na lógica de negócio.
- O **Collector** recebe OTLP dos serviços e encaminha métricas ao Prometheus. O Grafana consulta Prometheus como datasource.
- Para esta P1, traces devem ser gerados e propagados; a implantação de um backend de traces pode ser faseada. O painel deve mostrar links para traces quando o datasource estiver configurado.
- Métricas HTTP e runtime devem vir da instrumentação padrão apropriada a NestJS e Spring Boot. As métricas de domínio abaixo são adicionadas manualmente apenas onde o código conhece o evento.
- Os endpoints de scrape/exportação não devem ser publicados na internet. Restringir Collector, Prometheus e Grafana à rede interna de observabilidade; publicar o Grafana apenas com autenticação e acesso administrativo controlado.

## 3. Propagação de contexto

1. Criar spans para requisições HTTP e operações relevantes do broker, preservando `trace_id` entre serviços.
2. Em mensagens RabbitMQ, injetar e extrair o contexto W3C Trace Context (`traceparent`/`tracestate`) nos headers AMQP. Aplicar nos publicadores e consumidores NestJS/Spring, sem alterar o payload de negócio.
3. Modelar consumo assíncrono como spans de consumer ligados ao contexto recebido; falha e envio para DLQ devem registrar status/exception no span.
4. Quando não houver contexto (mensagens legadas ou externas), iniciar novo trace; não rejeitar mensagem por falta de header de tracing.
5. Nunca incluir token, credencial, corpo integral de ordem, nome/ID de usuário ou dados financeiros individualizados em atributos de span.

## 4. Métricas prioritárias

As métricas seguem nomes e unidades OpenTelemetry; nomes Prometheus podem receber o sufixo/unidade normalizados pelo exporter. Rótulos devem ser limitados e de baixa cardinalidade.

### 4.1 Base — todos os serviços

| Métrica sugerida | Tipo/unidade | Atributos permitidos | Finalidade |
|---|---|---|---|
| `http.server.request.duration` | Histograma, segundos | `http.request.method`, `http.route`, `http.response.status_code`, `service.name` | Latência p50/p95/p99 e erros por rota |
| `http.server.active_requests` | UpDownCounter | método, rota | Carga concorrente HTTP |
| `process.runtime.*` / métricas runtime disponíveis | Gauge/counter | `service.name` | CPU, heap/memória e atividade do processo conforme suporte da stack |
| `service.up` (ou health check Prometheus) | Gauge 0/1 | `service.name`, `service.instance.id` | Disponibilidade de cada réplica |

A instrumentação automática de runtime é preferível a criar métricas duplicadas manualmente.

### 4.2 `market-data` — NestJS

| Métrica sugerida | Tipo/unidade | Atributos permitidos | Instrumentação no fluxo existente |
|---|---|---|---|
| `market.tick.duration` | Histograma, segundos | `outcome` | Duração de `ExecutarTickUseCase.executar` |
| `market.tick.processed` | Counter, ticks | `outcome` (`success`/`error`) | Execuções do tick; não contar chamadas sem mudança como preço publicado |
| `market.price.publications` | Counter, eventos | `origin` (`TICK`/`NEGOCIO`), `outcome` | Publicação pelo `PublicadorPreco`; distinguir indisponibilidade do broker de erro |
| `market.trade.processed` | Counter, negociações | `outcome` (`persisted`/`rejected`/`inactive_asset`) | Resultado do processamento de `RegistrarNegociacaoUseCase` |
| `market.trade.processing.duration` | Histograma, segundos | `outcome` | Tempo do processamento e persistência da negociação |
| `messaging.consumer.messages` | Counter, mensagens | `messaging.destination.name`, `outcome` (`ack`/`nack`/`ignored`) | Mensagens consumidas e tratadas por `TradeExecutedConsumer` |
| `messaging.consumer.processing.duration` | Histograma, segundos | `messaging.destination.name` | Tempo de processamento do consumidor |

**Nota:** a profundidade da fila e a contagem de mensagens em DLQ são sinais do RabbitMQ, não devem ser simuladas como métricas da aplicação. Coletá-las do broker/exporter em uma etapa de infraestrutura.

### 4.3 `order` — Spring Boot

| Métrica sugerida | Tipo/unidade | Atributos permitidos | Instrumentação no fluxo existente |
|---|---|---|---|
| `order.received` | Counter, ordens | `outcome` (`accepted`/`invalid`/`ignored`) | `OrderService.receberOrdem` |
| `order.processing.duration` | Histograma, segundos | `outcome` | Recebimento, validação e matching síncrono |
| `trade.executed` | Counter, negociações | nenhum atributo de domínio | Incrementar após casar e publicar trade com sucesso |
| `trade.quantity` | Histograma, unidades | nenhum atributo de domínio | Quantidade executada; opcional para P1 se sua utilidade analítica for confirmada |
| `messaging.publish.failures` | Counter, falhas | `messaging.destination.name`, `operation` | Erros ao publicar trades/eventos |

Instrumentar separadamente sucesso de matching e publicação: não contabilizar como trade entregue se o publish ao RabbitMQ falhar. A fila `ordens.fila` é atualmente consumida pela aplicação e o matcher mantém listas em memória; métricas de tamanho dessas listas podem ser úteis, mas ficam como prioridade secundária e devem ser removidas/interpretadas corretamente em reinícios.

### 4.4 `gateway`, `npcs` e demais Spring services

- Gateway: usar métricas HTTP padrão; opcionalmente adicionar `gateway.forward.duration` e `gateway.forward.failures` na chamada de encaminhamento, com destino limitado a um enum (ex.: `market-data`), nunca URL ou caminho arbitrário.
- NPC: `npc.round.duration`, `npc.orders.generated` e `npc.orders.published`, com resultado (`generated`, `published`, `simulation`, `error`). Não usar nome do agente ou ticker como label.
- `user-data`/WebSocket: métricas HTTP/runtime e métricas de mensagens/conexões com atributos agregados após confirmar os listeners e pontos reais de emissão. Conexões WebSocket abertas podem ser gauge se o código expuser ciclo de conexão/desconexão.

## 5. Cardinalidade, privacidade e retenção

- **Não** usar `usuario`, `ordemId`, `ticker` irrestrito, trace ID, URL completa, exceção/mensagem de erro ou conteúdo de mensagem como label/atributo de métrica.
- Ticker não é necessário para a primeira versão do painel. Se análise por ativo for aprovada posteriormente, usar allowlist pequena/finita ou outra forma de consulta fora das labels de alta cardinalidade.
- Traces podem carregar `messaging.destination.name`, rota normalizada, nome do serviço e resultado; não registrar payload, credenciais, dados de conta, nomes de agentes ou identificadores de investidor.
- Aplicar amostragem configurável de traces, inicialmente 10% em operação normal e 100% para erros somente se o backend suportar tail sampling; em ambiente local pode-se usar amostragem integral.
- Definir retenção de métricas/traces de acordo com capacidade do ambiente antes da implantação; P1 não exige persistência de longa duração.

## 6. Painel Grafana — “CruelMarket | Operação P1”

Variáveis: `service.name` e janela de tempo; `service.instance.id` apenas para detalhamento de réplica. Painéis mínimos:

1. Disponibilidade e réplicas ativas por serviço.
2. Requisições por segundo, latência p50/p95/p99 e taxa de respostas 5xx por serviço/rota.
3. Ordens recebidas: aceitas, inválidas e taxa de processamento.
4. Trades executados por minuto e quantidade negociada agregada (se métrica aprovada).
5. Duração e resultado de ticks; publicações de preço por origem e falhas.
6. Negociações persistidas, rejeitadas e descartadas por ativo inativo.
7. Mensagens consumidas, `ack`/`nack`, falhas de publicação e duração por consumidor/fila.
8. NPC: ordens geradas/publicadas e modo simulação (quando serviço estiver ativo).
9. Uso de CPU/memória e heap por serviço/réplica.
10. Links para traces de erros/latência alta, se o backend de traces estiver implantado.

Painéis devem exibir “sem dados” claramente, não zero, quando serviço ou métrica ainda não estiver instrumentado.

## 7. Alertas P1

- Serviço sem scrape/health por 2 minutos.
- Taxa de 5xx acima de 5% por 5 minutos, com volume mínimo de requisições para evitar alertas em tráfego nulo.
- p95 HTTP acima de 1 segundo por 5 minutos, inicialmente como alerta informativo e ajustável com baseline.
- Aumento de `nack`/falhas de publicação acima de zero sustentado por 5 minutos.
- Falta de ticks/publicações por 2 intervalos esperados do serviço, apenas quando market-data estiver habilitado e saudável.

Os limiares são valores iniciais para validar em execução local; devem ser calibrados conforme carga real antes de serem usados como SLA.

## 8. Critérios de aceite

- Cada instância ativa de NestJS e Spring expõe métricas via Collector/Prometheus sem expor endpoint de métricas publicamente.
- Grafana mostra os serviços e métricas HTTP/runtime sem labels de alta cardinalidade.
- Um trace de uma chamada HTTP aparece no serviço de entrada e propaga-se para o próximo serviço quando há chamada encadeada.
- Uma mensagem RabbitMQ propagada mantém a correlação entre publicação e consumo sem alteração do payload; mensagem sem contexto continua sendo processada.
- Falhas do consumidor, `nack`, persistência e publicação ficam visíveis em métricas e traces sem payloads ou dados pessoais.
- O dashboard apresenta métricas de negócio existentes (ticks, ordens, negociações) e diferencia “sem dados” de valor zero.
- O tráfego normal sem erros não gera logs com tokens, credenciais, dados de usuário ou corpo de ordens.

## 9. Sequência sugerida de implementação

1. Confirmar serviços realmente construídos pelo Compose e resolver discrepâncias de diretórios/nome.
2. Subir Collector, Prometheus e Grafana somente na rede interna; provisionar datasource e dashboard versionado.
3. Ativar instrumentação HTTP/runtime para NestJS e Spring Boot e validar scrape.
4. Adicionar métricas de domínio nos pontos descritos, começando por market-data e order.
5. Instrumentar propagação W3C em HTTP e RabbitMQ; validar o fluxo ponta a ponta.
6. Criar alertas e testar cenários existentes de falha do market-data e indisponibilidade do broker.
7. Colocar as instruções de acesso ao grafana do README.MD

**Fora do escopo desta spec:** implementar instrumentação agora, substituir RabbitMQ, criar SLAs definitivos, definir retenção de produção, expor métricas por ticker/usuário e instrumentar serviços cuja implementação ativa não foi confirmada.
