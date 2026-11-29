# Relatório de validação — Observabilidade e testes distribuídos

**Execução:** 29/11/2026
**Escopo:** instrumentação OpenTelemetry implementada, stack Grafana/Prometheus/Jaeger e cenários seguros da [[Especificação de testes da aplicação.md]].
**Resultado geral:** a instrumentação foi validada ponta a ponta para os serviços disponíveis. A primeira execução reutilizou volumes persistentes por engano; em seguida foi feita uma segunda execução em projeto Compose exclusivo e descartável (`cm-validation-20261129-0349`). Essa execução adicional validou cenários reais de RabbitMQ e carga, mas encontrou falhas confirmadas de idempotência, ordenação de persistência, encaminhamento de POST no gateway e inicialização JVM; os resultados estão separados abaixo.

## 1. Execuções e resultados

| Teste | Resultado | Evidência |
|---|---|---|
| Build e testes NestJS | **PASS** | `bun run typecheck`, `bun run build` e `bun test`: 87 testes, 0 falhas. |
| Testes Maven dos módulos disponíveis | **PASS, escopo limitado** | `gateway`, `order service` e `npcs` executaram `mvn test` em imagem Maven/JDK 17. Os testes são rasos (incluem `contextLoads`) e não constituem teste distribuído. Durante o teste do `order`, RabbitMQ não estava disponível no namespace do runner e houve avisos de conexão recusada; o contexto ainda passou. |
| Build Docker de `gateway`, `order`, `npcs`, `market-data` | **PASS** | Imagens construídas com Java agent / SDK OTel. |
| Configuração do Compose e arquivos de provisionamento | **PASS** | `docker compose config --quiet`, validação do JSON do dashboard e parsing dos YAMLs. |
| Configuração do OTel Collector | **PASS** | `otelcol-contrib validate` encerrou com sucesso. |
| Stack de observabilidade | **PASS** | Collector, Prometheus, Jaeger e Grafana iniciaram. `/api/health` do Grafana respondeu `200`; datasource Prometheus reportou `OK`; dashboard `CruelMarket | Operação P1` foi provisionado; Jaeger listou `market-data`, `gateway`, `order` e `npcs`. |
| HTTP gateway → market-data | **PASS** | 100 chamadas a `/health` via `gateway-1` retornaram `200`. Também foram verificadas as duas réplicas do gateway. |
| Métricas HTTP/runtime e de domínio | **PASS após correção** | Prometheus recebeu `http_server_request_duration_seconds_count`, `http_server_active_requests`, `jvm_memory_used_bytes`, `nodejs_eventloop_utilization_ratio`, `market_tick_processed_total`, `market_price_publications_total`, `market_trade_processed_total`, `order_received_total`, `trade_executed_total` e métricas NPC. Labels observados incluem rota normalizada e `service_name`; não foi usado ticker/usuário como label. |
| Tracing HTTP distribuído | **PASS após correção** | Foram encontrados 6 traces amostrados de `GET /health` contendo spans de `gateway` e `market-data`; os requests usaram a amostragem configurada de 10%. |
| Propagação RabbitMQ | **PASS, prova de propagação** | Traces de operações RabbitMQ apareceram no Jaeger; mensagens observadas no broker incluíam o header `traceparent`. |
| Evento válido para market-data | **PASS, teste de componente** | Um `trade.executed` de validação foi roteado para `q.mercado` e persistido em SQLite. A linha com IDs `validation-buy-1`/`validation-sell-1` foi removida após o teste. |
| Poison message / DLQ | **PASS, teste de componente** | Um JSON inválido foi rejeitado pelo consumer e observado na `cruel.dlq`, com `x-death` apontando `q.mercado` e motivo `rejected`. O único payload `{invalid-json` foi removido após a inspeção. |
| Alertas | **PARCIAL** | Regras Prometheus foram carregadas; não foi configurado Alertmanager/canal de notificação nem validado disparo operacional. |
| Falhas distribuídas, idempotência, ordenação e carga/soak | **PARCIAL — execução complementar isolada** | Os cenários executados e os ainda pendentes estão detalhados em “Execução adicional isolada”. Não se afirma garantia exactly-once.

### Correções feitas durante a validação

1. O teste de HTTP mostrou ausência de métricas/spans de servidor com a instrumentação automática no runtime efetivamente executado. Foi adicionada instrumentação explícita de request no middleware NestJS e um `OncePerRequestFilter` no gateway Spring, com rota normalizada, duração, status e extração do contexto W3C.
2. O Java agent tentava exportar logs para `/v1/logs`, que não existe no Collector desta stack, gerando 404 repetidos. Como a spec não implanta pipeline de logs, foi configurado `OTEL_LOGS_EXPORTER=none` nos serviços Spring instrumentados. Depois da recriação, não foram observados novos erros de exportação de logs.
3. Um teste NestJS existente esperava uma DLQ sem argumento de quorum, em desacordo com a declaração efetiva da fila. A expectativa foi alinhada à fila quorum já usada pelo código.

## 2. Achados de sistemas distribuídos

### Bloqueadores ou riscos confirmados

- **`Sonda` recebe eventos incompatíveis no pub/sub:** o listener de fila anônima recebeu mensagens de preço (`cruel.pubsub`) e tentou desserializá-las como `EventoOrdem`. O `order` registrou `MessageConversionException` (`null` não pode ser mapeado para `int`). Na primeira execução a fila anônima tinha 7 mensagens não confirmadas; na execução isolada, a amostragem variou de 0 a 8 unacked enquanto os erros fatais se repetiam. A origem está no contrato/listener do `Sonda`; a mensagem de preço encaminhada pelo `PriceUpdatedRelay` não é um `EventoOrdem`.
- **`Sonda` e fluxo de ordens:** a inspeção dos nomes confirma que `Sonda` consome `q.ordens`, enquanto `OrderService` consome `ordens.fila`; não são a mesma fila e não há evidência de competição entre esses dois listeners no código disponível. Porém, o `Sonda` recebe eventos incompatíveis no pub/sub e os rejeita após erro de conversão. A configuração da sonda continua habilitada por padrão.
- **Idempotência — falha confirmada:** na execução isolada, publicar a mesma negociação duas vezes gerou 2 linhas persistidas; publicar 10 cópias concorrentes gerou 10 linhas. O fluxo não deduplica essas entregas. Não assumir exactly-once.
- **Ordem de persistência:** 1.000 eventos enviados sequencialmente para a mesma partição foram persistidos, mas a ordem das linhas no SQLite diferiu da ordem enviada em 999 posições. `prefetch(10)` com processamento assíncrono permite commits fora de ordem; só a entrega pelo broker não garante ordem de efeitos.
- **Fluxo de ordens não processa o payload testado:** duas mensagens de ordem compatíveis com o parser de `OrderService` foram rejeitadas por `JacksonJsonMessageConverter` antes do listener. O matching e o caminho para `PonteTrades`/market-data não foram comprovados.
- **POST do gateway:** o mesmo POST JSON de evento retorna 201 direto no market-data e 400 via gateway; body/content-type não são encaminhados de forma compatível.
- **Runtime Java:** sem workaround, os três processos Spring iniciaram e morreram com erro fatal C2/exit 139; com C1 ficaram ativos. A causa raiz não foi isolada.
- **Paridade de partições:** os tickers de teste deram as mesmas chaves Java/NestJS, mas `PARTICOES=0` tem tratamento divergente (Java ajusta para 1; NestJS falha rápido).
- **Publicação sem publisher confirm:** o `channel.publish` Nest é medido depois de aceitação/backpressure local, não de confirmação de persistência pelo broker. `trade.executed` do lado Spring também não é confirmado pelo publisher confirm. As métricas descrevem os pontos observados, não garantem entrega durável.
- **Pipeline completo de ordens não comprovado:** o Compose contém o serviço `order`, mas há discrepâncias entre os componentes implementados/implantados e o fluxo de matching descrito. Não foi possível atestar consistência financeira ponta a ponta.

### Infraestrutura e cobertura

- O Compose completo ainda referencia diretórios ausentes neste checkout (por exemplo, `microservicos/websocket`); a execução foi seletiva para os módulos disponíveis.
- `user-data`/WebSocket não foram considerados instrumentados: não há implementação de aplicação correspondente que permita validar agent, métricas ou contexto.
- O painel foi provisionado e a datasource validada; as queries principais foram consultadas diretamente no Prometheus. Não foi feita inspeção visual/manual de cada painel no navegador.
- Os alertas são apenas regras avaliadas pelo Prometheus; sem Alertmanager não há entrega de notificação.

### Execução adicional isolada (`cm-validation-20261129-0349`)

Foi criado um projeto Compose com nome exclusivo, rede e volumes próprios. Os serviços disponíveis foram iniciados com dois gateways, `order`, `npcs`, `market-data`, RabbitMQ de três nós e a stack de observabilidade. O Compose completo continua indisponível por serviços ausentes no checkout.

| Cenário | Resultado e evidência |
|---|---|
| Inicialização JVM Java 21 sem workaround | **FAIL:** `gateway-1`, `gateway-2` e `npcs` terminaram com exit 139 após `SIGSEGV`/erro interno no compilador C2 (`PhaseAggressiveCoalesce::insert_copies`, `MachOper::constantF`). `OOMKilled=false`; memória do host disponível. Não foi provado se a causa é o JDK, o agent ou a interação. |
| Workaround de runtime para continuar os testes | **PASS com ressalva:** recriar os serviços com `JAVA_TOOL_OPTIONS=-XX:TieredStopAtLevel=1` (sem compilação C2) manteve os quatro serviços Spring ativos durante os testes. É workaround de teste, não foi gravado no Compose nem validado como configuração de produção; pode reduzir desempenho. |
| Consultas HTTP e tracing | **PASS:** 100 `GET /health` através de `gateway-1` retornaram 200; foram encontradas traces com spans de `gateway`, `market-data`, `order` e `npcs`. A consulta ao gateway do endpoint `/ativos` também retornou 200. |
| Validação de API negativa | **PASS:** ticker inexistente retornou 404; limite inválido e tipo de evento inválido retornaram 400. |
| POST de evento através do gateway | **FAIL:** POST válido direto a `market-data` retornou 201, enquanto o mesmo JSON via `gateway-1` retornou 400 (“tipo deve ser um de…”). O encaminhamento atual do gateway não preserva adequadamente o contrato de body/content-type. |
| Poison message / DLQ | **PASS:** body `{broken` foi rejeitado e permaneceu como 1 mensagem pronta em `cruel.dlq`, sem loop de redelivery. O payload fica apenas no volume descartável do projeto de teste. |
| Consumidor parado e reiniciado | **PASS parcial:** uma trade publicada com `market-data` parado foi persistida após reinício do serviço; o primeiro snapshot de `messages_ready` via proxy mostrou zero, portanto o contador isolado não é evidência confiável do estado intermediário. |
| Falha e recuperação de nó RabbitMQ | **PASS com retry:** `rabbitmq-1` foi parado; os nós 2 e 3 e o proxy permaneceram ativos. A primeira conexão/publicação pelo proxy falhou (`Socket closed abruptly`), uma nova tentativa após a atualização de health-check passou e a trade foi persistida. O nó 1 voltou saudável. Isso evidencia uma janela de falha transitória, não failover transparente para a primeira tentativa. |
| Indisponibilidade/reconexão do proxy | **PASS:** ao parar e restaurar o proxy RabbitMQ, `market-data` registrou `ECONNREFUSED`, reconectou e retomou publicações em cerca de 2 s; sem restart manual do serviço. |
| Idempotência e concorrência de duplicatas | **FAIL:** duas publicações iguais produziram 2 negociações; dez cópias publicadas simultaneamente produziram 10 linhas. |
| Ordem de persistência da mesma partição | **FAIL:** 1.000 mensagens sequenciais confirmadas pelo publisher para `CRUS` foram todas persistidas, mas 999 das 1.000 posições em `ORDER BY rowid` diferiram da sequência publicada. O consumer usa `prefetch(10)` e trata mensagens de forma assíncrona; não há garantia de commit ordenado demonstrada. |
| Paridade Java/NestJS | **PASS nos tickers testados:** `CRUS`, hash negativo (`zzzzzzzzzz`), `AÇÃO-3`, caixa/espaços/pontuação e vazio produziram as mesmas chaves/partições. **DIVERGÊNCIA de configuração:** Java ajusta `PARTICOES=0` para 1; NestJS rejeita 0. |
| Separação das filas da Sonda e consumo funcional de ordens | **DISTINÇÃO CONFIRMADA; FLUXO DE ORDENS FALHOU:** RabbitMQ reportou 1 consumidor em `ordens.fila` e 1 em `q.ordens`; são nomes distintos, sem evidência de competição direta. Porém, duas ordens válidas em texto foram rejeitadas em `ordens.fila` com `MessageConversionException` antes de `OrderService.receberOrdem`; a configuração global `JacksonJsonMessageConverter` não aceitou o payload `application/octet-stream`. Não ocorreu matching nem trade identificável. O erro de conversão da Sonda no pub/sub também permanece reproduzido; em consulta posterior havia 8 mensagens não confirmadas na fila anônima. |
| Carga base 10 min + pico 3× por 5 min + soak 60 min | **PARCIAL, interrompido:** `/ativos` via gateway: base 600 requests/10 min, 0 erros, p95 14 ms; pico 901 requests/5 min a ~3 req/s, 0 erros, p95 56 ms. O soak foi interrompido pelo usuário após cerca de 47/60 min; o runner não emitiu resumo final dessa fase, portanto não se declara taxa de erro nem resultado de estabilidade para o soak. O teste não inclui matching; houve tráfego de diagnóstico adicional e o NPC foi parado durante o soak, então os valores não constituem baseline/SLA isolado. |

O teste de 1.000 mensagens é uma caracterização da ordem de persistência no código/ambiente atual, não uma afirmação de que RabbitMQ reordenou as entregas: a diferença observada é entre sequência publicada e sequência de commits SQLite. O fluxo de matching completo continua não testável porque não há endpoint/serviços completos no checkout para ligar as ordens ao trade.

## 3. Impacto de dados da execução e limpeza

**Importante:** a execução usou o nome de projeto Compose padrão `app` e reutilizou volumes que já existiam desde **11/11/2026** (`app_market-data` e volumes RabbitMQ). Isso não estava isolado como exigia a spec. O serviço market-data executou ticks/eventos e os NPCs geraram atividade durante o teste.

- A linha de negociação inserida explicitamente para validar `trade.executed` foi removida pelo ID exato.
- O payload inválido de teste foi retirado da DLQ depois de confirmar conteúdo e origem.
- O Compose de teste foi encerrado com `docker compose down --remove-orphans`; os containers e a rede criados nesta execução foram removidos. **Os volumes persistentes foram preservados.**
- A inspeção posterior encontrou **244 negociações** e **11 eventos** com timestamps da janela desta execução, além de preços de ativos alterados. Não havia snapshot anterior; portanto, não é seguro apagar esses registros em lote nem é possível reconstruir com precisão os valores anteriores dos ativos. Esses dados permanecem no volume `app_market-data`.

A primeira execução reutilizou indevidamente `app_market-data`, e os dados acima permanecem sem snapshot/restauração; não os apagar sem decisão do responsável. A segunda execução usou `cm-validation-20261129-0349` e volumes exclusivos. Após a interrupção da carga, esse projeto foi encerrado com `docker compose -p cm-validation-20261129-0349 down -v`; os quatro volumes exclusivos e a rede foram removidos após conferir os nomes. Os volumes antigos `app_*` foram preservados. Os dados de teste isolados eram descartáveis e não representam jogadores.

## 4. Próximos passos recomendados

1. Investigar o crash do JRE Temurin 21.0.13.1+2 no compilador C2; validar atualização/pin de runtime e agent sem depender do workaround C1.
2. Corrigir o encaminhamento de body e `Content-Type` do POST do gateway; adicionar teste de integração válido e inválido.
3. Implementar idempotência durável para trades/eventos e repetir os cenários sequenciais e concorrentes; definir IDs estáveis na `PonteTrades`.
4. Serializar processamento por partição (ou declarar que a ordem de commit não é garantida) e criar teste de ordem de mensagens.
5. Resolver a conversão incompatível da `Sonda` no pub/sub e manter documentado que `q.ordens` difere de `ordens.fila`.
6. Alinhar validação de `PARTICOES=0` entre Java e NestJS; testar alterações de número de partições.
7. Avaliar retry/backoff do produtor e publisher confirms, pois o primeiro publish após falha de nó falhou; não tratar o ACK local como persistência confirmada.
8. Finalizar e registrar os resultados de carga/soak, fila/backlog, CPU e memória; completar testes de matching, reinício com ordens abertas, banco indisponível e Alertmanager em ambiente isolado.
9. Revisar o estado do volume persistente original `app_market-data` com o responsável pelos dados antes de qualquer limpeza/restauração.
