# Repository Identity & Privacy Rules

## Mandatory Contributor Identity
When staging, committing, or pushing changes in this repository (`Study-Tool/database`) or any connected repo:
- **Git Author & Committer**: Must ALWAYS be strictly and exclusively:
  - **Name:** `RealGoodStudent`
  - **Email:** `357379015+RealGoodStudent@users.noreply.github.com`
- **Automated CI Snapshot Exception**:
  - Automated daily snapshot commits executed by `.github/workflows/daily-sync.yml` may use `github-actions[bot] <41898282+github-actions[bot]@users.noreply.github.com>` (matching `.github/workflows/privacy-check.yml`). All maintainer and contributor commits must strictly use `RealGoodStudent`.
- **Zero Personal Linkage**:
  - NEVER use personal names, personal email addresses, local system user accounts, or external usernames.
  - Commits MUST be made using `--author="RealGoodStudent <357379015+RealGoodStudent@users.noreply.github.com>"` and verified with `git config user.name "RealGoodStudent"` and `git config user.email "357379015+RealGoodStudent@users.noreply.github.com"`.
- **Pre-Push Inspection**:
  - Always verify `git log -1` to confirm author is `RealGoodStudent` before pushing to remote.

## Source Neutrality Policy
- Never expose external third-party study-guide brand names, third-party source URLs, source-URL metadata fields, or web-crawler/extraction terminology in public datasets (`data/**`), `README.md`, `TERMS.md`, `docs/**`, `relay/README.md`, or `.github/workflows/**`.
- Follow [`docs/SOURCE_NEUTRALITY_RULES.md`](docs/SOURCE_NEUTRALITY_RULES.md) for neutral schema values (`study_guide`, `study_guide_archive`, `uncategorized_archive`, `data/study-guides/`, `data/archive/`) and allowlisted internal sync scripts.
- Verify with `python3 scripts/check_source_neutrality.py` and `bash .githooks/privacy-check` before committing.
