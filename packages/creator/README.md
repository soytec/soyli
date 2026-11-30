# @soytec/creator

Pure-ESM server and CLI creator services for napplets: project scaffolding, adapted creator skills and guides, standalone HTML remix checks, asset management, publication planning/execution, GRASP/NIP-34 collaboration, remixing, Blossom transfers, and multiplayer/dynamic backend services.

- Depends on `@soytec/protocol` and `@soytec/runtime`.
- Avoids Bun-1.4-only APIs so server deployments (such as `napplet-services`) can run it in-process under Bun 1.3.8 (`legacy-x64`) as well as Bun 1.4.3.
- Built from `soytec/soyli` (`bun run packages:build`).
- Licensed under MIT.
