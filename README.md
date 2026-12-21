# GCP AI — Google Cloud credits and Vertex models (Magpie / OpenCode plugin)

- **Models**: the Vertex chat models your project can call, newest first.
- **Inference**: requests speak Gemini's own protocol (`@ai-sdk/google`) to the project's Vertex endpoint, signed with your local gcloud / ADC credentials and billed to your own project.
- **Credits**: the quota panel can show your Google Cloud promotional credit balance and its expiry date.

You sign in once with your own Google account. No service accounts, no JSON keys, no extra packages: the plugin uses the Chrome you already have.

## Token caching and request latency

With an `authorized_user` ADC, the access token is cached per account until 60 seconds before it expires and refreshed directly against Google's OAuth token endpoint; concurrent callers share one in-flight refresh, including when several requests are refused at once and have to fetch again. A refused model call is retried once with that token when its body is already in memory; a stream is sent once rather than copied on the way out. In gcloud mode every token still comes from gcloud, unchanged. The endpoint check runs in the background, so it never sits in front of the first model call — only a rejected credential (401) is surfaced on later requests.

## Requirements

- Local Chrome or Chromium (`VERTEX_CHROME_PATH`), or a [dedicated external Chromium](#external-chromium)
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

By default, one local Chrome window opens. Approve the consent page there and the plugin closes the window itself — never close it yourself.

- The first account goes straight to Google's consent page. Adding a second one starts on Google's account picker instead, in the same window.
- Add another account by clicking sign in again with a different Google account.
- The project is picked for you: the first of the account's projects with the Vertex AI API enabled.
- Signing in again renews the managed ADC for the same Google account, identified by its stable Google ID (`sub`).

### External Chromium

To use an existing Chromium instance, set `GCP_AI_BROWSER_CDP` in the environment that runs Magpie or OpenCode. Keep it set for credits refreshes. For example, with a dedicated browser already listening on loopback, run

```bash
export GCP_AI_BROWSER_CDP=http://127.0.0.1:9222
magpie plugin login gcp-ai
```

Use a trusted HTTP(S) or WS(S) browser endpoint without embedded credentials. Keep the debugging port private. Anyone with access can control the browser. For a new ADC, Chromium must reach gcloud's OAuth callback on `localhost`. Run both in the same network namespace or use an existing ADC or gcloud account.

Sign in within ten minutes in the new tab. Each login gets an isolated browser context. The plugin leaves the default context untouched. Local accounts keep using their local profiles. An external account requires its original endpoint origin, even after a restart.

By signing in this way, you allow the plugin to save Google session cookies in `<config>/gcp-ai/console/`. These private files contain unencrypted credentials (mode `0600` on Unix). The account record holds only a random reference to the session. After Chromium restarts, the next uncached credits read restores those cookies into a new context. The plugin checks the Google ID against the account's token and the live Console pages before saving the new context ID. If verification fails, it discards the new context. Retry after a temporary outage or sign in again if the session expired. Vertex API requests continue to use gcloud or ADC.

### 外部 Chromium

在运行 Magpie 或 OpenCode 的环境中设置 `GCP_AI_BROWSER_CDP`，例如 `http://127.0.0.1:9222`。运行 `magpie plugin login gcp-ai`，在新标签页中于十分钟内完成登录。查询额度时也要保留该变量。仅使用可信的专用浏览器，地址支持 HTTP(S) 和 WS(S)，禁止在地址中嵌入用户名或密码。能访问调试端口的人可以控制浏览器，请限制端口访问范围。

新建 ADC 时，浏览器必须能通过 `localhost` 访问 gcloud 的 OAuth 回调。可以让浏览器和 gcloud 共用网络命名空间，也可以使用已有的 ADC 或 gcloud 账号。

每次登录使用独立的浏览器上下文。插件不读写默认上下文。本机账号继续使用本机配置，外部账号仅连接登录时同源的端点。选择外部登录即授权插件将该账号的 Google 会话 Cookie 保存到 `<config>/gcp-ai/console/`。文件未加密，Unix 文件权限为 `0600`。账号记录仅保存会话的随机引用。

Chromium 重启后，插件在下次查询未缓存的额度时将 Cookie 恢复到新上下文。插件核对令牌和 Cloud Console 在线页面中的 Google 账号 ID，验证成功后才保存新的上下文 ID。验证失败时，插件清理新上下文。服务恢复后可重试，会话过期时请重新登录。Vertex 请求继续使用 gcloud 或 ADC。

## Credits

Google has no API for promotional credits, so the balance is read from the Cloud Console page. The row opens a browser when it needs a balance, and only then. Balances are cached for five minutes.

### External credits bridge

If you keep your signed-in Console session in a browser or tool of your own, set `GCP_AI_CREDITS_BRIDGE_CMD` to a command that reads the credits table there. It is off when unset or blank. The plugin then launches no Chrome to read credits and receives no cookies; signing in to the plugin is unchanged, and an account signed in through `GCP_AI_BROWSER_CDP` keeps using that browser while the variable is set.

The value is one executable's path, or a JSON array of the program and its arguments, such as `["node", "/path/to/bridge.mjs"]`. No shell is involved, so on Windows name the program that runs a script (`.cmd` and `.bat` files can't be started).

The command gets one JSON object on stdin. Fields that aren't known are left out; `currency` comes with `billingAccount`.

```json
{ "account": "me@example.com", "consoleAccount": "me@example.com", "project": "my-project", "billingAccount": "AAAAAA-BBBBBB-CCCCCC", "currency": "USD" }
```

It prints one JSON object, and nothing else, on stdout (log to stderr):

```json
{ "ok": true, "billingAccount": "AAAAAA-BBBBBB-CCCCCC", "consoleAccount": "me@example.com", "source": "optional page URL",
  "tables": [{ "headers": ["Credit name", "Status", "Remaining value", "Original value", "Credit ID", "End date"],
               "rows": [["Trial", "Available", "$12.00", "$20.00", "credit-1", "January 2, 2030"]] }] }
```

- `tables` is the text of the tables on `/billing/<billing account>/credits/all?hl=en`, every page of them, under the Console's English column names.
- `billingAccount` is required, and must be the requested one if there is one. When the request names a `consoleAccount`, the reply must name the same email: check it on the page you read, don't echo the request.
- On failure print `{ "ok": false, "error": "…" }`. Add `"code": "CONSOLE_SIGN_IN_REQUIRED"` when the person has to sign in or pass 2-step verification (paused like an expired Console session), or `"code": "TRANSIENT"` to retry with the network-failure delay. The message is cached and shown on the card, so keep secrets out of it.
- The command is stopped after 120 seconds.

Only point the variable at a local program you trust: it runs with your user's rights and environment, and what it prints is reported as your balance.

### 外部额度读取命令

如果你把已登录的 Cloud Console 会话放在自己的浏览器或工具里，可以把 `GCP_AI_CREDITS_BRIDGE_CMD` 设为一个读取额度表的命令；不设置或留空即关闭。启用后，插件读取额度时不启动 Chrome，也不接触任何 Cookie；插件本身的登录流程不变，通过 `GCP_AI_BROWSER_CDP` 登录的账号在该变量保留时仍使用那个浏览器。

值是一个可执行文件路径，或程序与参数组成的 JSON 数组，例如 `["node", "/path/to/bridge.mjs"]`。命令不经过 shell，Windows 上请写明运行脚本的程序（无法启动 `.cmd`、`.bat`）。

插件从 stdin 传入一个 JSON 对象 `{ account, consoleAccount, project, billingAccount, currency }`（未知字段省略）。命令在 stdout 只输出一个 JSON 对象，日志写到 stderr，格式见上。`tables` 是额度页所有分页的表格文本，列名须为英文。`billingAccount` 必填且要与请求一致；请求带 `consoleAccount` 时，回复必须给出从页面上核实到的同一邮箱。失败时输出 `{ "ok": false, "error": "…" }`，需要重新登录或两步验证时加 `"code": "CONSOLE_SIGN_IN_REQUIRED"`，临时故障加 `"code": "TRANSIENT"`。错误信息会写入缓存并显示在卡片上，请勿包含机密。超时 120 秒。

只把该变量指向你信任的本机程序：它以你的用户权限和环境变量运行，输出会直接作为余额显示。

## What it keeps where

- **Vertex credentials** are written by gcloud. The plugin obtains access tokens from ADC or gcloud.
- **ADC directories**: `<config>/gcp-ai/adc-<account>`, one per Google account. The plugin never writes gcloud's own directory. Two addresses that differ only in punctuation would share a directory name, so the second one gets a short hash of its address appended (then a hash of its `sub`). Consent is first written to a private `.adc-pending-*` directory and moved into place only after its `sub` is checked; that check and the move share a cross-process lock. A directory's name is storage only, never proof of whose account it is.
- **Chrome profile**: `<config>/gcp-auto-profile`.
- **Cache**: `<cache>/magpie/gcp-ai`.

`<config>` is `$XDG_CONFIG_HOME`, else `%APPDATA%` on Windows, else `~/.config`. `<cache>` is
`$XDG_CACHE_HOME`, else `%LOCALAPPDATA%` on Windows, else `~/.cache`.

## FAQ

**Console session expired on the credits card?** For an external account, sign in again with `GCP_AI_BROWSER_CDP` set. For a local account, sign in to Cloud Console with the Chrome profile configured for gcp-ai, then select **Retry credits** on Magpie's Usage page. Vertex requests still use their own gcloud credentials. The credits CLI can retry with `--force`.

**"This browser or app may not be secure"?** If Google refuses the external browser, unset `GCP_AI_BROWSER_CDP` and start a new local sign-in. The local sign-in window has no debugging connection.

**Signing in to an account that is already here, or one you removed?** A sign-in whose Google account (`sub`) already has an ADC here renews that ADC, even if the emails differ. Magpie keeps one account per Google account: the sign-in renews its row if the row is there, and adds it again if you removed it. An ADC here whose `sub` can't be read (its token was revoked, or it was left by an account removed long ago) is kept as it is and doesn't stop a sign-in.

**Changed your Google account's email?** Nothing needs to be done. The account stays the same account in Magpie, under the address it was signed in with; its credits are read for the new address and the new address is shown beside it.

- Each usage refresh asks Google's userinfo endpoint, with the account's own token, for its current email and `sub`. Google: `sub` is "unique among all Google Accounts and never reused", and "a Google Account can have multiple email addresses at different points in time, but the `sub` value is never changed".
- The credits page is opened for the current email and the plugin checks the Google ID in Console's own page data against `sub`. A matching ID accepts the new email even while userinfo still returns the old one; a different ID is refused even when the emails match. For local profiles only, the displayed email must match if the page omits IDs.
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
| `GCP_AI_BROWSER_CDP` | Unset. New sign-ins use local Chrome. |
| `GCP_AI_CREDITS_BRIDGE_CMD` | Unset. A trusted command that reads the credits table (see [External credits bridge](#external-credits-bridge)). |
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

The plugin asks Google for your model list with your credentials, sends inference requests to the Vertex endpoint, and reads credits from Cloud Console. Local credits reads use a private pipe. External mode sends session cookies to the configured Chromium instance during recovery.

## Source and history

The plugin's development history is at [github.com/Yaka88/google_vertex_plugin](https://github.com/Yaka88/google_vertex_plugin); releases are served from this repository.

- **0.2.13** — Merges official 0.2.8–0.2.13: tool schemas with `$ref` loops are repaired, a shared Chromium runtime replaces the old CDP layer, a removed account can sign in again, and external Chromium and credits-bridge modes are opt-in. The fork keeps its credits fixes (welcome-only trial balance, reload retry, transient empty table) and rewrites a `thinkingBudget` to a `thinkingLevel` for Gemini 4 and Gemini Helium.
- **0.2.7** — The official 0.2.6 and 0.2.7 are merged in: a failed `gcloud` call reports its exit code and a known reason and never echoes its output, and an expired Console session pauses credit reads until **Retry credits** or a new sign-in. The fork's own credits fixes are kept: the page is read again after the Console reloads it, and a trial account counts its welcome credit but not a monthly benefit.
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
