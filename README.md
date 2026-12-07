<h1 align="center">Orderly</h1>

<p align="center">
  Três microsserviços que fecham um pedido juntos, conversando só por eventos.<br/>
  Saga coreografada com RabbitMQ, outbox transacional, compensação e tracing ponta a ponta.
</p>

<p align="center">
  <a href="https://github.com/augustodmo/orderly/actions/workflows/ci.yml"><img src="https://github.com/augustodmo/orderly/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
  <img src="https://img.shields.io/badge/NestJS-12-E0234E?logo=nestjs&logoColor=white" alt="NestJS" />
  <img src="https://img.shields.io/badge/RabbitMQ-4-FF6600?logo=rabbitmq&logoColor=white" alt="RabbitMQ" />
  <img src="https://img.shields.io/badge/PostgreSQL-17-4169E1?logo=postgresql&logoColor=white" alt="PostgreSQL" />
  <img src="https://img.shields.io/badge/OpenTelemetry-Jaeger-425CC7?logo=opentelemetry&logoColor=white" alt="OpenTelemetry" />
</p>

<p align="center">
  <img src="docs/painel.png" alt="Painel com quatro pedidos, cada um desenhado como raias por serviço" width="860" />
</p>

---

A loja online da Torrefação Aurora (fictícia) recebe um pedido. Para ele virar venda, três serviços independentes precisam concordar: **pedidos** registra, **estoque** separa os itens, **pagamentos** cobra o cartão. Nenhum chama o outro por HTTP e nenhum lê o banco do outro. Se a cobrança falha, o estoque reservado volta para a prateleira sozinho.

O painel acima desenha cada pedido como um diagrama de sequência deitado: uma raia por serviço, um ponto por evento, na ordem em que aconteceram. A linha tracejada vermelha é a compensação.

## A saga

```
 pedidos               estoque                   pagamentos
 ───────               ───────                   ──────────
 order.placed ───────► reserva tudo ou nada      guarda o valor a cobrar
                         │
          ┌──────────────┴──────────────┐
          ▼                             ▼
   stock.rejected                 stock.reserved ──────────► cobra no gateway
          │                                                      │
          ▼                                       ┌──────────────┴──────────┐
   order.cancelled ─────────────────────────────► anula (nada foi cobrado)  │
   (sem estoque)                                  ▼                         ▼
                                           payment.succeeded         payment.failed
                                                  │                         │
                                                  ▼                         ├──► estoque devolve
                                           order.confirmed                  │    stock.released
                                                  │                         ▼
                                                  └──► estoque baixa   order.cancelled
```

É uma saga **coreografada**: não existe orquestrador. Cada serviço reage aos eventos que lhe interessam e publica os seus. O lado do pedido é uma função pura (`services/orders/src/saga.ts`) que recebe o status atual e um evento e devolve o próximo status, testada isoladamente.

## Decisões técnicas

### Outbox transacional
O problema clássico: gravar no banco e publicar na fila são duas operações. Se o processo cai entre elas, ou o evento se perde ou é publicado sem a mudança ter sido salva. Aqui o evento é gravado na tabela `outbox` **na mesma transação** da mudança de estado. Um relay publica depois, em ordem, e só marca como publicado quando o RabbitMQ confirma (*publisher confirms*).

- O relay é acordado por `LISTEN/NOTIFY` assim que uma linha entra (latência de milissegundos), com uma varredura lenta de segurança.
- As linhas são travadas com `FOR UPDATE SKIP LOCKED`: várias réplicas podem publicar ao mesmo tempo sem duplicar trabalho.
- Mensagens são publicadas com `mandatory`. Se nenhuma fila está ligada àquele evento, o broker devolve em vez de descartar em silêncio, e o evento continua no outbox até ter destino. Há um teste que remove o binding e prova isso.

### Inbox: entrega pelo menos uma vez, efeito exatamente uma vez
RabbitMQ pode entregar a mesma mensagem duas vezes (e o próprio outbox pode republicar após uma queda). Cada consumidor grava o id da mensagem na tabela `inbox` dentro da transação do handler. Se a linha já existe, a mensagem é ignorada. O teste reenvia a mesma `order.placed` e verifica que a reserva não dobra.

### Retry com atraso e fila de mensagens mortas
Quando um handler falha, a mensagem vai para uma fila de espera com TTL e volta para a fila principal quando ele expira. Atrasos padrão: 1 s, 5 s e 30 s; depois disso, `*.dead-letter`.

- **Uma fila por atraso**, não uma só com TTL por mensagem: o RabbitMQ só expira mensagens da cabeça da fila, então uma mensagem de 30 s seguraria as de 1 s atrás dela.
- Falhas permanentes (JSON inválido, evento fora do contrato, `PermanentError`) vão direto para a fila morta, sem gastar tentativas.
- `POST /admin/dead-letters/replay` devolve as mensagens paradas para a fila principal depois que a causa foi corrigida. Só reprocessa o que estava na fila quando o comando começou, para uma mensagem que falha de novo não entrar em loop.

### Concorrência no estoque
A reserva é tudo ou nada e trava as linhas de produto com `FOR UPDATE` **em ordem de SKU**, o que impede deadlock entre dois pedidos com os mesmos itens. O banco ainda garante `reserved <= on_hand` com uma constraint. O teste dispara seis pedidos simultâneos pelas três últimas unidades do Geisha: exatamente três confirmam e três são rejeitados.

### Cobrar uma vez só
O handler de pagamento pode rodar mais de uma vez (retry, redelivery). Por isso o gateway é chamado com o id do pagamento como chave de idempotência, como nos provedores reais: repetir a chamada devolve o resultado da primeira em vez de cobrar de novo. O gateway é simulado e o token decide o resultado:

| Token | Resultado |
| --- | --- |
| `tok_approved` | aprovado |
| `tok_declined` | recusado (`card_declined`), dispara a compensação |
| `tok_insufficient_funds` | recusado (`insufficient_funds`) |
| `tok_flaky` | indisponível nas duas primeiras chamadas, depois aprovado |

### Mensagens fora de ordem
Depois de um retry, eventos podem chegar trocados. Se `stock.reserved` chega em pagamentos antes de `order.placed`, o handler falha de propósito e o retry resolve. Do lado do pedido, um pagamento aprovado é aceito mesmo que a reserva ainda não tenha sido registrada, e nenhum evento atrasado reabre um pedido já finalizado.

### Um trace atravessando a fila
O contexto do trace (W3C `traceparent`) é salvo junto com a linha do outbox, vai no cabeçalho da mensagem e é retomado pelo consumidor. Assim, um `POST /orders` e tudo o que ele causou nos três serviços aparecem como um único trace no Jaeger. A instrumentação é manual de propósito: é a passagem pelo outbox e pelo broker que interessa, e nenhuma instrumentação automática a segue. Com o tracing ligado, cada linha de log (pino) leva o `traceId`. Um teste de integração recebe os spans num coletor OTLP em memória e confere que formam uma árvore só.

### Banco por serviço
Cada serviço tem seu próprio banco. O catálogo (nome e preço) é de pedidos; a quantidade em estoque é do estoque. Os contratos dos eventos ficam em `packages/contracts`, validados com zod na publicação e no consumo, e é a única coisa que os serviços compartilham sobre o domínio.

## Rodando

```bash
docker compose up --build
```

| Endereço | O que é |
| --- | --- |
| http://localhost:3001 | painel: monte pedidos e acompanhe a saga |
| http://localhost:16686 | Jaeger, com os traces |
| http://localhost:15672 | RabbitMQ (guest / guest), filas de retry e mortas |

Pela API:

```bash
curl -X POST localhost:3001/orders \
  -H 'content-type: application/json' \
  -H 'idempotency-key: checkout-123' \
  -d '{"customerEmail":"ana@exemplo.com","paymentToken":"tok_declined",
       "items":[{"sku":"ACE-V60","quantity":1}]}'

curl localhost:3001/orders/<id>     # status e a história completa do pedido
curl localhost:3002/products         # estoque: livre e reservado
```

### Localmente

Node 22 e pnpm 9. Suba só a infraestrutura com o compose e rode os serviços na máquina:

```bash
docker compose up -d postgres rabbitmq jaeger
for s in orders inventory payments; do cp services/$s/.env.example services/$s/.env; done
pnpm install
pnpm build
pnpm db:migrate
pnpm dev
```

## Testes

```bash
pnpm test               # unitários: saga, contratos, política de retry, gateway, estoque
pnpm test:integration   # os três serviços contra PostgreSQL e RabbitMQ reais
```

Os testes de integração sobem os três serviços no mesmo processo, num vhost e em bancos próprios, e cobrem: caminho feliz, compensação, rejeição sem cobrança, gateway instável, seis pedidos concorrentes por três unidades, chave de idempotência, mensagem duplicada, mensagem malformada na fila morta e replay, evento sem destino retido no outbox, e o trace único atravessando os serviços.

## Estrutura

```
packages/
  contracts/        eventos e envelope, validados com zod
  platform/         o que todo serviço usa: outbox, inbox, broker com retry/DLQ,
                    migrações, tracing e a integração com o NestJS
services/
  orders/           API de pedidos, a máquina de estados da saga e o painel
  inventory/        reservas, baixa e devolução de estoque
  payments/         cobrança com gateway simulado e idempotente
tests/              integração ponta a ponta
infra/              criação dos bancos no compose
```

## Próximos passos

- Prazo para a saga: hoje, se pagamentos ficar fora do ar por mais tempo do que os retries cobrem, o pedido fica aguardando até alguém reprocessar a fila morta. Um timeout que cancele e compense resolveria.
- Filas quorum quando o RabbitMQ rodar em cluster.
- Versionamento de eventos (`version: 2`) convivendo com consumidores antigos.

## Licença

MIT
