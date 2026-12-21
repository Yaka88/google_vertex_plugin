# GCP AI — Google Cloud credits and Vertex models (Magpie / OpenCode plugin)

- **Models**: the Vertex chat models your project can call, newest first.
- **Inference**: requests speak Gemini's own protocol (`@ai-sdk/google`) to the project's Vertex endpoint, signed with your local gcloud / ADC credentials and billed to your own project.
- **Credits**: the quota panel can show your Google Cloud promotional credit balance and its expiry date.

You sign in once with your own Google account. No service accounts, no JSON keys, no extra packages: the plugin uses the Chrome you already have.

## Token caching and request latency

With an `authorized_user` ADC, the access token is cached per account until 60 seconds before it expires and refreshed directly against Google's OAuth token endpoint; concurrent callers share one in-flight refresh, including when several requests are refused at once and have to fetch again. A refused model call is retried once with that token when its body is already in memory; a stream is sent once rather than copied on the way out. In gcloud mode every token still comes from gcloud, unchanged. The endpoint check runs in the background, so it never sits in front of the first model call — only a rejected credential (401) is surfaced on later requests.

## Requirements

- Google Chrome or Chromium (set `VERTEX_CHROME_PATH` if it is somewhere unusual)
- Google Cloud CLI (`gcloud`), already working — on Windows the `gcloud.cmd` the installer puts on `PATH` is used
- A Google Cloud project with Vertex AI enabled
- To read credits: permission to view the project's billing account (usually `billing.viewer`)

Linux has been tried with real accounts. Support for macOS and Windows is
implemented, but has not been tried with a real account on either platform.
On Windows the plugin's own files live under `%APPDATA%` and `%LOCALAPPDATA%`
instead of `~/.config` and `~/.cache`, and gcloud is
started through `cmd.exe`, which is the only way Windows runs a `.cmd`.

## What this was run on

Sign-in, model listing and a real inference request were run on **Linux** against
**two real Google accounts**, with gcloud's own ADC and with an ADC the plugin wrote.

The Windows path — `cmd.exe` for `gcloud.cmd`, `%APPDATA%`/`%LOCALAPPDATA%` for the
plugin's own files — is implemented and covered by the unit tests' path handling, but
**has not been run on a Windows machine with a real account**. If it misbehaves there,
that is why; macOS has likewise not been tried with a real account.

## Install and sign in

```bash
magpie plugin add @magpie-community/opencode-gcp-ai-auth
```

Then click sign in on the **GCP AI** row, or run:

```bash
magpie plugin login gcp-ai
```

One Chrome window opens. Approve the consent page there and the plugin closes the window itself — never close it yourself.

- The first account goes straight to Google's consent page. Adding a second one starts on Google's account picker instead, in the same window.
- Add another account by clicking sign in again with a different Google account.
- The project is picked for you: the first of the account's projects with the Vertex AI API enabled.
- If the account already has an ADC here, nothing is added and your existing sign-in is left alone. "Already here" is decided by Google's stable account ID (`sub`), not by email: after consent the new ADC's `sub` is compared with every ADC the plugin manages, so the same Google account under a changed email is still recognised. If an existing ADC's `sub` cannot be confirmed, the sign-in stops rather than guess.

## Credits

Google has no API for promotional credits, so the balance is read from the Cloud Console page. The row opens a browser when it needs a balance, and only then. Balances are cached for five minutes.

## What it keeps where

- **Credentials**: never held by the plugin. gcloud writes them and prints tokens on demand.
- **ADC directories**: `<config>/gcp-ai/adc-<account>`, one per Google account. The plugin never writes gcloud's own directory. Two addresses that differ only in punctuation would share a directory name, so the second one gets a short hash of its address appended (then a hash of its `sub`). Consent is first written to a private `.adc-pending-*` directory and moved into place only after its `sub` is checked; that check and the move share a cross-process lock. A directory's name is storage only, never proof of whose account it is.
- **Chrome profile**: `<config>/gcp-auto-profile`.
- **Cache**: `<cache>/magpie/gcp-ai`.

`<config>` is `$XDG_CONFIG_HOME`, else `%APPDATA%` on Windows, else `~/.config`. `<cache>` is
`$XDG_CACHE_HOME`, else `%LOCALAPPDATA%` on Windows, else `~/.cache`.

## FAQ

**Console session expired on the credits card?** Sign in to Cloud Console with the Chrome profile configured for gcp-ai, then select **Retry credits** on Magpie's Usage page. Vertex requests still use their own gcloud credentials. The credits CLI can retry with `--force`.

**"This browser or app may not be secure"?** Start the sign-in again from the row and use the window that opens. Nothing in it is automated.

**"Already signed in (same Google subject)"?** Signing in adds an account; it does not refresh one. The new consent and an existing ADC belong to the same Google account, even if the emails differ; the new credentials are removed and the original kept.

**"An existing ADC's Google subject could not be confirmed"?** One of the ADCs already here could not tell Google's `sub` (its token failed, or userinfo did not answer), so a duplicate cannot be ruled out and nothing is added. Restore that credential, or remove the stale account, and retry.

**Changed your Google account's email?** Nothing needs to be done. The account stays the same account in Magpie, under the address it was signed in with; its credits are read for the new address and the new address is shown beside it.

- Each usage refresh asks Google's userinfo endpoint, with the account's own token, for its current email and `sub`. Google: `sub` is "unique among all Google Accounts and never reused", and "a Google Account can have multiple email addresses at different points in time, but the `sub` value is never changed".
- The credits page is opened for the current email and the plugin checks the Google ID in Console's own page data against `sub`. A matching ID accepts the new email even while userinfo still returns the old one; a different ID is refused even when the emails match. Without IDs on the page the shown email must match.
- A refresh whose token answers with a different (or no) `sub` than the one saved is refused: that is another Google account.
- Saved per account at sign-in: `googleSubject` and `accountId` (with a `#<hash>` suffix when two Google accounts share one email). `accountId` is not changed after a rename: it is the account's key in Magpie, which keeps the account's name, proxy, gateway key and quota history under it, and gcloud keeps the credentials under the original sign-in address (`credentialAccount`, `consoleAccount` and `consoleSubject` on older records are still read if present, while `usage()` never writes back to the host auth record). The current email is cached with the credits and reaches Magpie as `usage().user`, which Magpie shows where it differs from the key.
- Console's ID fields are private page data, not a documented API; a page that names conflicting IDs is refused.

If Console's ID cannot be read and the shown email differs, you can map the saved address to the current one in the `gcp-ai` provider's `options` (or the plugin's options; the provider's win). Confirm first that both addresses are the same Google account: the map only picks the Console session, and cannot override a `sub` mismatch.

```json
{ "consoleAccountAliases": { "old@example.com": "new@example.com" } }
```

**Wrong account on the consent page?** Sign in again and pick the right one. Nothing that was already here is removed.

**Credits don't match the billing page?** Promotional credits belong to the billing account and can be shared across projects, and the Console has billing latency.

**"Cannot tell which billing account project … uses"?** The project's billing page showed no billing account, or more than one. Name it per project, so each of your projects keeps its own:

```json
{ "billingAccounts": { "my-project": "AAAAAA-BBBBBB-CCCCCC" } }
```

A project's entry wins over a row's `billingAccount` and `VERTEX_BILLING_ACCOUNT`, which apply to every project.

**A billing account in yen?** The credits are read in US dollars unless the billing account is named as Japanese yen (USD and JPY are the two currencies read; nothing is converted):

```json
{ "billingCurrencies": { "AAAAAA-BBBBBB-CCCCCC": "JPY" } }
```

A ¥ is never taken for yen on its own, since the Console writes Chinese yuan with the same sign: a ¥ table read as USD names the setting instead. Yen balances show as, for example, `¥8500 JPY`.

**"The Cloud Console page was translated by Chrome" or "columns are not the English ones"?** The table is read by its English column names. Turn off translation for `console.cloud.google.com` in the plugin's Chrome profile (in the translate icon in the address bar: *Never translate this site*), and retry.

**Several Chrome profiles in the plugin's profile folder?** Chrome opens the profile used last, so whose session a read uses can change when you switch profiles there. Pin the profile directory (its folder name inside the profile, such as `Default` or `Profile 1`), per Google account or for every account:

```json
{ "profileDirectories": { "me@example.com": "Profile 1" }, "profileDirectory": "Default" }
```

These go in the `gcp-ai` provider's `options` or the plugin's options (the provider's win). A sign-in window opens in the directory `profileDirectory` names, since the account it signs in is not known yet.

## Configuration

| Environment variable | Default |
| --- | --- |
| `GOOGLE_VERTEX_LOCATION` | `global` |
| `VERTEX_BILLING_ACCOUNT` | Looked up from the project |
| `VERTEX_CHROME_PROFILE` | `~/.config/gcp-auto-profile` |
| `VERTEX_CHROME_PROFILE_DIRECTORY` | None: Chrome's last-used profile; `profileDirectories` and `profileDirectory` win |
| `VERTEX_CHROME_PATH` | Detected |
| `VERTEX_GCLOUD_ACCOUNT` | The signed-in account |
| `VERTEX_GCLOUD_AUTH_MODE` | `auto`; also `adc` or `gcloud` |
| `VERTEX_CHROME_IDLE` | `30` seconds a kept browser waits before closing; `0` closes it right away |
| `VERTEX_CHROME_GAP` | `0` seconds between one process closing Chrome and the next opening the profile |
| `VERTEX_CREDITS_CACHE_TTL` | `300` seconds |
| `VERTEX_CREDITS_FAILURE_TTL` | `1200` seconds for other errors, also used for expired sessions on hosts without a retry button |
| `VERTEX_CREDITS_TRANSIENT_TTL` | `900` seconds before retrying a network or Chrome failure, doubling up to four hours by default |
| `VERTEX_MODELS_CACHE_TTL` | `21600` seconds (6 hours) |

A machine-wide `CLOUDSDK_CONFIG` is never read. It would point every account at one ADC, and a sign-in there would overwrite credentials the plugin didn't write; the plugin only uses its own `<config>/gcp-ai/adc-<account>` directories.

## Privacy

The plugin asks Google for your model list with your credentials, sends inference requests to the Vertex endpoint, and opens Cloud Console in a Chrome it started to read your credits. No third-party server, no credential upload, no debugging port.

## Source and history

The plugin's development history is at [github.com/Yaka88/google_vertex_plugin](https://github.com/Yaka88/google_vertex_plugin); releases are served from this repository.

- **0.2.14** — Adds credits reload retry, trial-only welcome balance, and Gemini 4 / Helium thinkingLevel support.
- **0.2.13** — Adds an opt-in external credits bridge command.
- **0.2.12** — Waits for a busy `DevToolsActivePort` file on Windows instead of failing Chromium launch.
- **0.2.11** — Supports an external Chromium instance with isolated session recovery for Console credits.
- **0.2.10** — A Google account removed in Magpie can be signed in again.
- **0.2.9** — Uses the shared Chromium runtime for Google Cloud credit reads.
- **0.2.8** — Repairs tool schemas with circular `$ref` loops before sending requests.
- **0.2.7** — An expired Console session pauses credit reads until **Retry credits** or a new sign-in.
- **0.2.6** — A failed `gcloud` call reports its exit code and a known reason without echoing its output.
- **0.2.5** — OpenCode 2 keeps the account's last model list when a refresh fails.
- **0.2.4** — The credits page is read again after the Console reloads it, and a trial account counts its welcome credit but not a monthly benefit.
- **0.2.3** — A Linux zombie process no longer holds the plugin's profile lock.
- **0.2.2** — A 401 is retried with a fresh token without buffering every response body.
- **0.2.1** — Gemini's history rules are sent before Vertex, so a request ending with a model turn no longer fails with a 400.
- **0.2.0** — The access token is cached per account and the endpoint check runs in the background.
- **0.1.6** — A sign-in with no email stops with a clear error, and a leftover 0.1.1 staging directory is not taken for an account.
- **0.1.5** — Credits are read per Chrome profile and from each project's own billing account, in yen, and a translated Console is reported.
- **0.1.4** — A sign-in that waited on a lock its holder had just released takes it, instead of failing with `ENOENT`.
- **0.1.3** — The plugin loads on OpenCode 2.x through a default `{ id, setup }` export.
- **0.1.2** — Accounts follow Google's stable `sub`, so a renamed email keeps its sign-in.
- **0.1.1** — On Windows the sign-in reaches gcloud through its own `gcloud.cmd` path, and an expiring credit can still be spent.
