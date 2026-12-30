# Pendências que dependem de você

A v1 passa nos testes locais e no CI, e o app de exemplo roda neste Mac, só na tailnet. Os itens
abaixo ficaram de fora porque publicam algo, geram custo ou precisam de um aparelho seu.

## 1. Testar no celular

**Por quê:** a instalação, o segundo plano e a rede instável no iOS e no Android não foram
verificados em aparelho. O que foi conferido é o Chromium no Mac, pelo endereço https: critérios de
instalação sem erros, sincronização e fila offline. O iOS Simulator não serve porque o Xcode não
está instalado.
**Como:**

1. No iPad e no S25, com o Tailscale ligado, abrir
   `https://<maquina>.<tailnet>.ts.net:4848` (o endereço sai em
   `tailscale serve status`).
2. Instalar: no Android, "Instalar app" no menu do Chrome; no iOS, Compartilhar e "Adicionar à Tela
   de Início" no Safari.
3. Abrir pelo ícone, registrar uma unidade e ver se aparece no outro aparelho.
4. Ligar o modo avião, registrar outra, fechar o app, reabrir, desligar o modo avião e ver se ela é
   confirmada uma vez só.

O servidor não volta sozinho se o Mac reiniciar. O README diz como subir e derrubar.

## 2. Testar em uma conta Cloudflare de verdade

**Por quê:** o adaptador só rodou no runtime local (Miniflare). Hibernação, alarmes e limites reais
não foram verificados.
**Como:** autorizar um deploy de teste do `packages/example` e dizer em qual conta. Se precisar de
token, ele vai para os environments do GitHub.

## 3. Testar o `@pwduck/node` no homelab

**Por quê:** o adaptador só rodou em processo local e neste Mac, atrás do `tailscale serve`.
**Como:** autorizar o deploy e dizer o domínio. O exemplo não tem login (`auth: "none"`), então
antes de expor na internet ele precisa de um.

## 4. Decidir se precisa de escopos dinâmicos

**Por quê:** os escopos agora são uma lista fixa na configuração do servidor. Um app com um escopo
por usuário ou por casa teria que listar todos.
**Como:** dizer qual é o primeiro app e como ele separa os dados (decisão D11 da issue #1).

## 5. Publicar no npm

**Por quê:** publicar é público e difícil de desfazer, e a organização é uma conta sua. O build e
o teste de instalação já existem (`pnpm build && pnpm check:packages`). Ninguém conferiu se o nome
`pwduck` está livre no npm.
**Como:**

1. Criar a organização `pwduck` em npmjs.com (plano gratuito, pacotes públicos). Se o nome estiver
   ocupado, dizer qual escopo usar.
2. Pedir a publicação. O agente tira o `"private": true` dos sete pacotes públicos, roda
   `pnpm changeset version` e abre o PR.
3. Rodar `npm login` e `pnpm changeset publish`, ou autorizar um jeito de publicar pelo CI.

## 6. Testar o `@pwduck/http` atrás de um túnel de verdade

**Por quê:** os testes simulam o que um Cloudflare Tunnel responde fora do ar (530, 502, com e sem
CORS). Nada foi visto num túnel real, nem em celular.
**Como:** no primeiro app que usar o pacote, desligar o back e depois o túnel, e conferir se a tela
mostra o dado salvo e se a escrita espera.
