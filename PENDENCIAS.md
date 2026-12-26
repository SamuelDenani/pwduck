# Pendências que dependem de você

A v1 está implementada e testada só em máquina local e no CI. Os itens abaixo ficaram de fora porque publicam algo, geram custo ou precisam de um aparelho seu.

## 1. Testar em uma conta Cloudflare de verdade

**Por quê:** o adaptador só rodou no runtime local (Miniflare). Hibernação, alarmes e limites reais não foram verificados.
**Como:** autorizar um deploy de teste do `packages/example` e dizer em qual conta. Se precisar de token, ele vai para os environments do GitHub.

## 2. Testar no homelab

**Por quê:** o adaptador só rodou em processo local, sem proxy nem HTTPS na frente.
**Como:** autorizar o deploy e dizer o domínio. Antes de expor na internet, falta restringir quais escopos podem ser criados: hoje abrir um escopo novo cria o arquivo dele antes da autenticação.

## 3. Testar em um celular

**Por quê:** instalação, segundo plano e rede instável no iOS e no Android não foram verificados. O exemplo ainda não tem ícones.
**Como:** depois do item 1 ou 2 (o service worker exige HTTPS), abrir o exemplo no aparelho e instalar na tela inicial.

## 4. Decidir sobre publicação no npm

**Por quê:** publicar é público e difícil de desfazer. Os pacotes hoje exportam TypeScript direto, então também faltaria um passo de build.
**Como:** dizer se e quando publicar, e com qual escopo.
