# Integrantes
Diogo Lima de Oliveira
Hugo Santos da Paixão
Kevin Teixeira de Araújo Carvalho
Pedro Henrique Macedo Antunes
Ysrael de Jesus Sacramento


# CruelMarketLTDA
Projeto da matéria de sistemas distribuídos UFS, Cruel Market LTDA é uma holding financeira, que visa lucros e crueldade.


# Fases de Entrega 
## Parte 1 
- Definição das regras de negócios [Fonte][];
- Descrição dos ativos e investidores; 
- Arquitetura Proposta; 
- Diagrama dos componentes [ComoFazer][]; 
- Stack escolhida; 
- Protocolos de comunicação; 
- Bancos de dados;
- Estratégia de consistencia; 
- Estratégias de tolerância a falhas; 
- Proposta dos agentes; 
- Cronograma de desenvolvimento;

[Fonte]: https://crueltysquad.fandom.com/wiki/Cruelty_Squad_Wiki 

[ComoFazer]: https://lucid.co/pt/diagrama/uml/tutorial-de-diagrama-de-componentes 

### P1 prototipo 
- Conexão de múltiplos clientes; 
- Auth; 
- Entrada de mercado; 
- view dos ativos; 
- envio de ordens; 
- comunicação cliente/servidor; 
- atualização básica do home broker;

### Funcionalidades
- Gateway : o load balancer, responsável por reconectar também 
- Market Data : informações sobre o mercado, quantidade de ativos e preços
- Matching Engine : Recebe as ordens e tenta casar compras e vendas. Apenas processa os dados e repassa o resultado ao Order Service.
- Order Service : informação sobre matching engine, além de manter o histórico de ordens e negociações
- Server : verifica se o usuário mandou um método válido e faz o push websocket
- Session : validação de identidade
- User Data : saldo e quantos ativos o usuário tem

## TODO melhorar esse readme MD

## Observabilidade local

A configuração de OpenTelemetry, Prometheus, Grafana e Jaeger fica em `app/observability/` e pode ser iniciada junto ao ambiente Docker Compose:

```bash
cd app
GRAFANA_ADMIN_PASSWORD='defina-uma-senha-local' docker compose up -d jaeger otel-collector prometheus grafana
docker compose up --build market-data gateway-1 gateway-2 order npcs
```

- Grafana: http://localhost:3001 (usuário `admin`; senha definida por `GRAFANA_ADMIN_PASSWORD`, padrão local `admin`). Dashboard: **CruelMarket | Operação P1**.
- Jaeger: http://localhost:16686 para explorar traces.
- Prometheus e endpoints OTLP não são publicados no host; a coleta ocorre pela rede Docker.

A instrumentação Spring usa o Java agent OpenTelemetry nas imagens `gateway`, `order` e `npcs`; NestJS usa o SDK no serviço `market-data`. Traces são amostrados em 10% no Compose. Alterar `OTEL_TRACES_SAMPLER_ARG` para `1.0` apenas em testes locais de baixo volume. Métricas de negócio não usam ticker, usuário ou ID como atributo.

> A stack de observabilidade pode ser executada isoladamente com `docker compose up grafana prometheus otel-collector jaeger`. O Compose completo ainda depende de diretórios/serviços da aplicação que não estão presentes em todos os checkouts.
