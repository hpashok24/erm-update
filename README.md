# Enov8 ERM - Deployment Version Update GitHub Action

Records the version you deployed in **Enov8 Environment & Release Manager (ERM)**, straight from a GitHub Actions workflow. Each version lands in the instance's version history and the deployments log, with a note linking back to the workflow run.

It can also onboard new applications. If the system, instance or microservice doesn't exist yet, the action can create it, looking up environments, business units and owner groups by name, so you never need ERM's internal ids.

> This is the ERM (`/api/v1`) version of [Enov8 - Deployment Version Update](https://github.com/enov8-Ltd/enov8-update-deployment-version), which works against the Enov8 ecosystem API.

## Key features

- Records the version of an **instance** (one deployed copy of a system) or of a **microservice in an instance**
- Looks every record up by name (the system also by its code), so the workflow needs no ids
- With `autocreate: true`, creates what's missing in one go: system → instance → microservice → its deployment in the instance
- Safe to re-run: a run with the version ERM already holds succeeds with a `⚠️ No update applied` warning and records nothing
- Safe in parallel (a build matrix): jobs that need the same new system share it instead of failing
- Outputs (`created`, `changed`, `resource-id`, `previous-version`, …) for later steps, and a table in the job summary
- Retries when ERM rate-limits (429), and gives a clear message for a bad token (401), a missing permission (403) or a field error (400)
- No dependencies: a single `index.js` that runs on the runner's Node 24

## Setup

**1. Create a token.** In ERM, go to **Admin › API access › Service accounts**, create a service account with the **Environment Manager** role (it needs to create systems and instances when you use `autocreate`), and create a token for it. A personal token from **Profile › API tokens** also works, but runs then appear under your name.

**2. Add two repository secrets.** In the repository, open **Settings › Secrets and variables › Actions › New repository secret**:

| Secret | Value |
|---|---|
| `ERM_TOKEN` | the token |
| `ERM_URL` | `https://dashboard.enov8.com/erm` |

That is all the action needs. (GitHub shows secret values as `***` in logs, so the URL is hidden there too.)

**3. Add a step** after your deploy (examples below).

## Inputs

| Name | Required | Description |
|---|---|---|
| `erm_url` | ✅ | ERM address including any path, e.g. `https://dashboard.enov8.com/erm`. Leave out `/api` (removed if you add it). |
| `token` | ✅ | ERM API token, from a secret |
| `system` | ✅ | System name or code |
| `instance` | ✅ | Instance name (instance names are unique within their system) |
| `version` | ✅ | The version deployed |
| `resourceType` | | `Instance` (default) or `MicroService`. `Environment Instance` and `System Instance` mean `Instance` |
| `microservice` | for `MicroService` | Microservice name |
| `notes` | | Saved with the version. Default: repository, workflow, commit, actor and a link to the run |
| `autocreate` | | `true` creates whatever is missing, using `metadata`. Default `false`: a missing record fails the run |
| `metadata` | | JSON, read only when something is created (see below) |
| `insecure_skip_tls_verify` | | `true` skips certificate checks. Only for an on-prem ERM with a self-signed certificate |

## Outputs

| Output | Description |
|---|---|
| `created` | `true` if this run created the target: the instance, or for `MicroService` the microservice's deployment in the instance |
| `changed` | `true` if a new version was recorded, `false` if the target already held it |
| `resource-id` | ERM id of the target (instance or deployment) |
| `instance-id`, `system-id` | ERM ids of the instance and its system |
| `previous-version` | The version the target held before this run; empty if it was just created or had none |
| `result` | ERM's JSON answer to the version record |

## Examples

### Record a version after a deploy

```yaml
name: Deploy

on:
  push:
    tags: ['v*']

jobs:
  deploy:
    runs-on: ubuntu-latest
    steps:
      - run: ./deploy.sh

  record-in-erm:
    needs: deploy            # only record a version that really went out
    runs-on: ubuntu-latest
    steps:
      - name: Record the version in ERM
        uses: hpashok24/enov8-erm-update-version@main
        with:
          erm_url: ${{ secrets.ERM_URL }}
          token: ${{ secrets.ERM_TOKEN }}
          system: "Payments Gateway"
          instance: "PAYGW PROD"
          version: ${{ github.ref_name }}
```

### A microservice in an instance

```yaml
      - uses: hpashok24/enov8-erm-update-version@main
        with:
          erm_url: ${{ secrets.ERM_URL }}
          token: ${{ secrets.ERM_TOKEN }}
          resourceType: MicroService
          system: "Payments Gateway"
          instance: "PAYGW SIT2"
          microservice: "payment-orchestrator"
          version: "3.1.2"
```

### Onboard a new application on its first deploy

```yaml
      - uses: hpashok24/enov8-erm-update-version@main
        with:
          erm_url: ${{ secrets.ERM_URL }}
          token: ${{ secrets.ERM_TOKEN }}
          system: "Card Vault"
          instance: "VAULT SIT2"
          version: "1.0.0"
          autocreate: true
          metadata: |
            {
              "Environment": "SIT2",
              "Business Unit": "Payments",
              "Code": "VAULT",
              "Criticality": "high",
              "Owner Groups": ["Platform Ops"],
              "Resource ID": "APM-12345",
              "URL": "https://vault.sit2.example.internal",
              "Tags": { "costCentre": "CC-4410" }
            }
```

### Several services in a matrix

```yaml
    strategy:
      matrix:
        service: [payment-orchestrator, fraud-scorer, ledger-poster]
    steps:
      - uses: hpashok24/enov8-erm-update-version@main
        with:
          erm_url: ${{ secrets.ERM_URL }}
          token: ${{ secrets.ERM_TOKEN }}
          resourceType: MicroService
          system: "Payments Gateway"
          instance: "PAYGW SIT2"
          microservice: ${{ matrix.service }}
          version: ${{ needs.build.outputs.version }}
          autocreate: true
          metadata: '{"Environment": "SIT2", "Technology": "Java 21"}'
```

### React to what happened

```yaml
      - id: erm
        uses: hpashok24/enov8-erm-update-version@main
        with: { ... }

      - if: steps.erm.outputs.created == 'true'
        run: echo "Onboarded ${{ steps.erm.outputs.resource-id }} into ERM"

      - if: steps.erm.outputs.changed == 'true' && steps.erm.outputs.previous-version != ''
        run: echo "Upgraded from ${{ steps.erm.outputs.previous-version }}"
```

## `metadata`

Read only when `autocreate: true` and something has to be created. Names are matched without regard to case.

| Key | Used when creating | Notes |
|---|---|---|
| `Environment` | the instance | **Required** to create an instance. Name or code of an existing environment (environments are never created). |
| `Business Unit` | the system | Name of an existing business unit. Required when your ERM has more than one. |
| `Code` | the system | Short code, e.g. `VAULT` |
| `Criticality` | the system, the microservice | `low`, `medium`, `high` or `critical` |
| `Lifecycle` | the system | e.g. `active` |
| `Owner Groups` | the system | List of group names. Owner groups may edit the system whatever their role. |
| `Resource ID` | the system | Saved in its `resourceId` tag, e.g. an APM id |
| `Description` | the system | |
| `URL` | the instance | Its address; the host is also saved in the `host` tag, which the monitoring connections match on |
| `Technology`, `Repo URL` | the microservice | `Repo URL` defaults to this GitHub repository |
| `Image`, `Replicas` | the deployment | |
| `Tags` | every record created | An object, added to the tags (`source: github-actions` is always added) |

Records that already exist are never changed, except for the version.

## Behaviour notes

- **What gets recorded:** the action calls `POST /api/v1/versions/record`, so the version lands in the instance's history and the deployments log, as when it's recorded in the app.
- **Re-runs:** the action reads the current version first. If it already matches, nothing is recorded and the step succeeds with a warning (`changed` is `false`).
- **Parallel jobs:** when two jobs create the same system or instance at once, ERM refuses the second (409) and that job reuses the first one's record.
- **Permissions:** a 403 means the token's role, or the record's owner groups, don't allow the change. Use an Environment Manager service account, or add its group to the system's owner groups.

## Network

- **ERM in the cloud** (e.g. `dashboard.enov8.com`): GitHub-hosted runners work.
- **On-prem behind a firewall:** run the job on a [self-hosted runner](https://docs.github.com/actions/hosting-your-own-runners) that can reach ERM (`runs-on: [self-hosted, linux]`).
- **Self-signed certificate:** trust the issuing CA on the runner if you can; otherwise set `insecure_skip_tls_verify: true` (logs a warning).
- **`http://`:** accepted for a trusted internal network only; the token travels unencrypted and a warning is logged.

## Troubleshooting

| Message | What to check |
|---|---|
| `answered 401` | The token is wrong, expired or revoked. Create a new one and update `ERM_TOKEN`. |
| `answered 403` | The token's role, or the record's owner groups, don't allow it. |
| `… was not found in ERM` | Check the spelling against ERM, or set `autocreate: true` with `metadata`. |
| `add "Environment" to metadata` | Creating an instance needs the environment it goes in. |
| `add "Business Unit" to metadata` | Your ERM has several business units; name the one for the new system. |
| `answered 400 … field: problem` | ERM refused a value, e.g. a criticality it doesn't know. The field is named. |
| `Could not reach ERM` | Check `erm_url`, and that the runner can reach it (self-hosted runner for on-prem). |
| `⚠️ No update applied` | Not an error: the target already holds that version. |

## Development

```bash
node test/run-tests.js   # 23 tests against an in-memory ERM, no secrets needed
```

`.github/workflows/test.yml` runs those on every push. `.github/workflows/e2e-tests.yml` runs the action against a real ERM when you start it by hand (it creates `E2E-<run id>` records). It uses the same two repository secrets, `ERM_TOKEN` and `ERM_URL`.

## License

MIT
