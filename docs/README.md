# Study-Tool Database Documentation

Technical documentation and architecture guides for the verified study question database (`Study-Tool/database`) powering **AMAES Toolkit** and the **[Web Portal](https://study-tool-amaes.pages.dev/)**.

---

## Guides

- **[Community Pipeline & Cloud Architecture](pipeline-and-cloud-architecture.md)**: End-to-end specification of the Cloudflare D1 submission queue, paginated export/ack sync, GitHub Actions workflows, portal dispatch, and identity governance.
- **[Database Schema & Directory Architecture](data-schema-and-structure.md)**: Specifications for JSON course banks, question schemas, field definitions, canonical `data/manifest.json`, storage tier hierarchy, and study-guide refresh requests.
- **[Anti-Sabotage Merge Engine](anti-sabotage-engine.md)**: In-depth documentation of defensive sanitization, prompt-leak rejection, quoted-printable decoding, review elimination, `anomaly_demoted` guards, consensus algorithms, and conflict resolution.
- **[Cloudflare Worker Relay](../relay/README.md)**: Serverless API routes, contributor AI key sharing, D1 migrations, triage export/ack, and environment configuration.
- **[Extension Repository](https://github.com/Study-Tool/amaes)**: Full source code and build tooling for the AMAES Toolkit browser extension and web portal.
