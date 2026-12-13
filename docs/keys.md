# Keys

Generated from `registry/providers/*.yaml` by `npm run docs:keys`. Do not edit by hand.

odr never creates accounts and never stores keys. Each key lives in your shell or your CI secret store.
Every connection is scaffolded around one human approval (or 0 clicks for local/public-CI targets): a person signs in and accepts the provider's terms; odr verifies env-var presence without reading values and records the connection.

Fastest path: run `odr onboard connect <id>` to open the approval page and record the connection, `odr onboard env-template` for a blank `.env` / `gh secret set` checklist, `odr keys` for unconnected targets, and `odr doctor` to see what is missing.

| Provider | Auth flow | Env vars | Free allowance (vendor-documented) | Card | Approve / get key |
|---|---|---|---|---|---|
| Appetize | copy key (SSO: google/github) | `APPETIZE_API_TOKEN` | 30 min/mo | unknown | [sign up](https://appetize.io/signup) |
| AWS Device Farm | AWS IAM role / profile | `AWS_DEVICE_FARM_PROJECT_ARN`, `AWS_REGION`, `AWS_ROLE_ARN`, `AWS_WEB_IDENTITY_TOKEN_FILE`, `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_SESSION_TOKEN` + AWS cred chain | 1,000 device min 1x | yes | [sign up](https://signin.aws.amazon.com/signup?request_type=register) |
| GitHub-hosted runners | none (0 clicks) | none | unlimited (public repos) | n/a | - |
| Limrun | `lim login` (SSO: google/github/agentid/email_code/saml_oidc) | `LIMRUN_API_KEY`, `LIM_API_KEY` | 120 credits 1x (60-120 min) | no | [sign up](https://console.limrun.com/authn/login) |
| Local devices | none (0 clicks) | none | unlimited (local) | n/a | - |
| Revyl | `revyl auth login` (SSO: google/github/saml_oidc) | `REVYL_API_KEY` | 1,200 device min/mo | no | [sign up](https://app.revyl.ai/) |

## Appetize

- Sign up / approve once yourself (a person must accept the terms): https://appetize.io/signup
- One-click SSO options: google, github
- Steps only a person can do: accept_terms, captcha_possible, email_verification
- Copy the key from: Organization settings > API tokens (admin or developer role)
- Set it locally: `export APPETIZE_API_TOKEN=...`
- Set it for GitHub Actions: `gh secret set APPETIZE_API_TOKEN`
- Verify presence and record in one command: `odr onboard connect appetize`
- Note: The CLI and the REST API use the same token. The REST API sends it as the X-API-KEY header.
- Source: https://docs.appetize.io/account/api-tokens

## AWS Device Farm

- Sign up / approve once yourself (a person must accept the terms): https://signin.aws.amazon.com/signup?request_type=register
- Steps only a person can do: accept_terms, email_verification, payment_card, phone_code, captcha_possible
- Set it locally: `export AWS_DEVICE_FARM_PROJECT_ARN=...` `export AWS_REGION=...` `export AWS_ROLE_ARN=...` `export AWS_WEB_IDENTITY_TOKEN_FILE=...` `export AWS_ACCESS_KEY_ID=...` `export AWS_SECRET_ACCESS_KEY=...` `export AWS_SESSION_TOKEN=...`
- Set it for GitHub Actions: `gh secret set AWS_DEVICE_FARM_PROJECT_ARN` `gh secret set AWS_REGION` `gh secret set AWS_ROLE_ARN` `gh secret set AWS_WEB_IDENTITY_TOKEN_FILE` `gh secret set AWS_ACCESS_KEY_ID` `gh secret set AWS_SECRET_ACCESS_KEY` `gh secret set AWS_SESSION_TOKEN`
- Verify presence and record in one command: `odr onboard connect aws-device-farm`
- Note: Standard AWS credential chain. Prefer short-lived role credentials over long-lived user keys. Set AWS_DEVICE_FARM_PROJECT_ARN to the project. A CloudFormation quick-create link that provisions a least-privilege role is proposed and not built. `odr reconcile aws-device-farm` checks the account trial balance and metered usage. Free-only routing requires a fresh confirmed balance.
- Source: https://agent-device.dev/docs/aws-device-farm

## GitHub-hosted runners

- No account or key needed. Connect in 0 clicks: `odr onboard connect github-actions`
- Note: Jobs use the repository's own GITHUB_TOKEN.

## Limrun

- Sign up / approve once yourself (a person must accept the terms): https://console.limrun.com/authn/login
- One-click SSO options: google, github, agentid, email_code, saml_oidc
- Steps only a person can do: accept_terms
- One-click terminal login (you run it): `lim login`
- Copy the key from: console.limrun.com/settings > API Keys > Create Token
- Set it locally: `export LIMRUN_API_KEY=...` `export LIM_API_KEY=...`
- Set it for GitHub Actions: `gh secret set LIMRUN_API_KEY` `gh secret set LIM_API_KEY`
- Verify presence and record in one command: `odr onboard connect limrun`
- Note: `lim login` finishes in the browser and writes the key to ~/.lim/config.yaml. The lim CLI reads LIM_API_KEY; agent-device reads LIMRUN_API_KEY.
- Source: https://docs.limrun.com/docs/quickstart

## Local devices

- No account or key needed. Connect in 0 clicks: `odr onboard connect local`

## Revyl

- Sign up / approve once yourself (a person must accept the terms): https://app.revyl.ai/
- One-click SSO options: google, github, saml_oidc
- Steps only a person can do: accept_terms
- One-click terminal login (you run it): `revyl auth login`
- Copy the key from: Dashboard > Settings > API Keys > Create key (shown once)
- Set it locally: `export REVYL_API_KEY=...`
- Set it for GitHub Actions: `gh secret set REVYL_API_KEY`
- Verify presence and record in one command: `odr onboard connect revyl`
- Note: `revyl auth login` prints an approval URL and a short code; the browser can be on another machine.
- Source: https://docs.revyl.com/authentication

## Other providers

These are in the onboarding walk (`odr onboard`). A session driver is built only where the table says so. The others are stubs: odr records the account and tracks free capacity, and will not start a session until a driver is built.

| Provider | Adapter | Auth flow | Env vars | Free allowance (vendor-documented) | Approve / get key |
|---|---|---|---|---|---|
| Anchor Browser | stub | copy key | `ANCHORBROWSER_API_KEY` | 5 credits (unverified) | [sign up](https://app.anchorbrowser.io/api-keys) |
| Azure Playwright Workspaces | stub | `az login` (SSO: microsoft/github) | `PLAYWRIGHT_SERVICE_URL`, `PLAYWRIGHT_SERVICE_ACCESS_TOKEN` | 100 browser min 1x | [sign up](https://signup.azure.com/) |
| Browser Use Cloud | stub | `browser-use login` | `BROWSER_USE_API_KEY` | $1 1x | [sign up](https://cloud.browser-use.com/new-api-key) |
| Browserbase | built | copy key (SSO: google) | `BROWSERBASE_API_KEY`, `BROWSERBASE_PROJECT_ID` | 60 browser min/mo | [sign up](https://www.browserbase.com/sign-up) |
| BrowserStack | built | copy key | `BROWSERSTACK_USERNAME`, `BROWSERSTACK_ACCESS_KEY` | 100 browser min 1x; 100 device min 1x; 30 min 1x manual; unlimited (OSS program) | [sign up](https://www.browserstack.com/users/sign_up) |
| Cloudflare Browser Rendering | stub | `npx wrangler login --device` (SSO: google/apple/github) | `CLOUDFLARE_API_TOKEN` | 10 browser min/day | [sign up](https://dash.cloudflare.com/sign-up) |
| E2B | stub | copy key | `E2B_API_KEY` | $100 1x | [sign up](https://console.e2b.dev/sign-up) |
| Expo EAS simulators | stub | `eas login` | `EXPO_TOKEN` | paid plans only (free coming soon) | [sign up](https://expo.dev/settings/access-tokens) |
| Genymotion SaaS | stub | `gmsaas auth token <token>` / copy key (SSO: google/github) | `GENYMOTION_API_TOKEN` | 60 device min 1x; 1,000 device min 1x | [sign up](https://account.geny.io/signup) |
| Hyperbrowser | built | `hx auth login` | `HYPERBROWSER_API_KEY` | 5,000 credits (unverified) | [sign up](https://app.hyperbrowser.ai) |
| Kernel | built | `kernel login` | `KERNEL_API_KEY` | $5/mo (~624 min) | [sign up](https://dashboard.onkernel.com) |
| Kobiton | stub | copy key | `KOBITON_USERNAME`, `KOBITON_API_KEY` | 300 min (unverified) | [sign up](https://portal.kobiton.com/register) |
| Lightpanda | stub | copy key | `LPD_TOKEN` | 600 browser min/mo | [sign up](https://console.lightpanda.io/signup) |
| Mobilerun | stub | copy key | `MOBILERUN_API_KEY` | 60 credits/mo (20-60 min) | [sign up](https://cloud.mobilerun.ai) |
| Notte | stub | `notte login` / copy key | `NOTTE_API_KEY` | $10 1x | [sign up](https://console.notte.cc/apikeys) |
| Run Cloud | stub | `runcloud login` | `RUN_CLOUD_API_KEY` | $5 1x (~250 min) | [sign up](https://run.cloud/login/) |
| Sauce Labs | stub | copy key (SSO: google/github) | `SAUCE_USERNAME`, `SAUCE_ACCESS_KEY` | 60 min 1x; unlimited (OSS program) | [sign up](https://saucelabs.com/sign-up) |
| smol machines | stub | none (0 clicks) | none | unlimited | https://smolmachines.com |
| Steel | built | `steel login` | `STEEL_API_KEY` | $30 1x (~17,999 min) | [sign up](https://app.steel.dev/sign-up) |
| TestingBot | stub | copy key (SSO: google/github) | `TESTINGBOT_KEY`, `TESTINGBOT_SECRET` | 100 min 1x; unlimited (OSS program) | [sign up](https://testingbot.com/users/sign_up) |
| TestMu AI (formerly LambdaTest) | stub | copy key (SSO: google/github) | `LT_USERNAME`, `LT_ACCESS_KEY` | 100 min 1x | [sign up](https://accounts.lambdatest.com/register) |

Walk them in order with `odr onboard` or connect any provider directly with `odr onboard connect <id>`. A person finishes each signup. odr never submits the form or reads secret values.
