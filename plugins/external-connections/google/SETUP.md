# Google setup required before first real connection

No account setup or real Google authentication has been performed by these
changes. The current app must show setup-required until prerequisites exist.

## Release operator configuration, not the end-user sign-in flow

Use a Paseo-owned Google Cloud project. Enable Gmail API and register a Desktop
OAuth client. For an internal/test configuration, restrict who can consent
using the project's audience settings. Google verification may be required
for public distribution that requests restricted Gmail access. Do not reuse
another application's client or credentials.

During the macOS package build, set `PASEO_GOOGLE_DESKTOP_OAUTH_FILE` to the
absolute path of Google's downloaded Desktop client JSON. The packager
accepts Desktop public-client metadata only and writes the client ID before
code signing. Do not commit the input JSON. For private installations, the
operator supplies the matching Desktop client secret, if needed, directly
to the installed signed Keychain helper. No secret or user access/refresh
token goes in the signed archive or notarization submission.

The user opens **외부 도구 연결 관리 → Google 계정 → Google 로그인**, then
chooses their account and consents in their system browser. Home/user
settings never override a packaged client. If a build does not provide one,
it cannot offer user sign-in unless it already has legacy host configuration.
Older host grants are not reused under the new client identity. Gmail read
is the default on first use; Docs and Sheets remain opt-in and writes are
separate permissions. The app uses loopback with PKCE/state and Keychain
for user refresh credentials. Test consent can expire; report expired auth
and let the user reconnect.

## Host/app prerequisites (not user Google setup)

- Trusted helper binary included in the signed Paseo macOS app. Current strict
  resolver requires app/helper matching TeamIdentifier and bundle identifier
  sh.paseo.desktop. Ad-hoc development Electron or standalone Node is deliberately
  unsupported by this resolver; a trusted development provisioning path must be
  designed separately rather than accepting an arbitrary executable path.
- OAuth public client configuration must be provisioned through the host-owned
  settings interface, and any client secret/refresh token stored in Keychain.
- UI service wiring, agent lifecycle injection/renewal and application packaging
  must be verified before the feature can be described as ready for real use.

Official references:
https://developers.google.com/identity/protocols/oauth2/native-app
https://developers.google.com/workspace/guides/create-credentials
https://developers.google.com/identity/protocols/oauth2/production-readiness/sensitive-scope-verification

Development-mode update: a separate host-only `dev-helper.mjs` provisioner now
exists and passed a synthetic OS Keychain roundtrip. Trusted development startup
must explicitly select this path and its isolated private state directory.
Production signature verification is unchanged. This provisioning function must
not be exposed to renderer configuration or triggered as a silent fallback.
Installed desktop clients re-request the full selected permission set, not an
incremental scope delta; client secrets are not confidential proof of identity.


## Gmail arrival verification

In **Plugins → External connections → Google 계정**, select **Gmail 읽기**
and finish Google consent. In **Gmail 새 메일**, enter one existing same-host
agent ID and confirm the grant. Reopen its conversation/provider process if
needed. Send a fixture mail to the connected account outside Paseo, wait for
the online daemon's next check, and inspect the pending count. Then ask the
authorized agent to check Gmail; a different agent must not have access.
This real account check is separate from fake-transport tests and is not
performed automatically by installing Paseo.


To verify automatic reporting separately, configure **아침 요약과 긴급 확인**
for one independent Lead. Use a near-future time in your chosen timezone for
a fixture digest. For new-mail review, enable **새 메일 프로젝트 관련성 확인**
with no label and send one routine and one project-relevant test message. The
Lead should only surface the actionable project issue. A custom Gmail label is
an optional ordering hint and is not needed for either mail to be detected.
Leave a busy test Lead running to verify no interruption, and remove access
to verify pending triggers no longer authorize a wake.
