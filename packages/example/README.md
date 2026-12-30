# @pwduck/example

Internal, never published. A small app with no UI framework, run on both adapters. See the root
README to open it on a phone.

It shows the two ways of keeping data, side by side:

- **Encomendas** goes through the sync: `src/mutators.ts` on the server, `src/app.ts` on the page.
- **Recados** is a plain HTTP API read and written with `@pwduck/http`: `src/notes.ts` on the
  server, `src/board.ts` on the page. The Node process serves it with `routes`, the Worker with a
  Durable Object of its own.
