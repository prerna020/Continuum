# Repository instructions

- Read [project_specs.md](project_specs.md) in full before implementation. It governs product behavior, architecture, and phase acceptance.
- Read [docs/PROGRESS.md](docs/PROGRESS.md), [docs/architecture.md](docs/architecture.md), and relevant [ADRs](docs/adr/) before changing code.
- Implement only the explicitly requested phase. Keep packages scoped to working functionality and preserve existing contracts. Use strict TypeScript, pnpm workspaces, and the checked-in lockfile.
- Keep Fastify as the control plane and PostgreSQL as the durable source of truth. Keep the execution engine owned by the project.
- Generate and review versioned Drizzle SQL migrations. Test migration and database behavior against real PostgreSQL. Use deterministic tests and keep real model calls opt-in.
- Keep secrets out of source, fixtures, logs, artifacts, and screenshots. Put local configuration in the ignored `.env`.
- Before marking a phase complete, run formatting, lint, type checks, and its required tests. Record actual commands, results, limitations, and architectural decisions. Stop at the requested phase gate.
