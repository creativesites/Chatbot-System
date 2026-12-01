# Mya member identity: rollout runbook

Until now Mya trusted whatever user ID a client sent, so anyone could read or
change another member's chats, goals and journal. Mya now works out who is
talking from a token signed by the Hair Journey WordPress site. It is rolled
out in three phases, so app builds already on people's phones keep working
until they are replaced.

## How identity works now

| Client | Token | Where it comes from | Lifetime |
|---|---|---|---|
| Web widget (myhairjourney.ai) | chat token, `aud: "mya"` | `GET /wp-json/myavana/v1/auth/chat-token` (cookie + nonce), renewed every 4 minutes | 5 min |
| Mobile app | Hair Journey token, `pv: true` when proven | `POST /wp-json/myavana/v1/auth/sync-mobile-user`, with the app's MYAVANA API session as proof | 30 days, renewed 2 days before expiry |

Both tokens are `base64(json).hex(HMAC-SHA256(json, MYAVANA_CHAT_SECRET))`.
The chatbot verifies them with `MYA_MEMBER_TOKEN_SECRET` (same value) and takes
the identity from the token. Chat tokens are refused by the site's own REST API,
so handing one to Mya does not hand over a website login.

## Settings

| Where | Setting | Purpose |
|---|---|---|
| wp-config.php | `MYAVANA_CHAT_SECRET` | Signs member tokens. **Must be set**; without it the site falls back to its auth salt and Mya cannot verify anything. |
| wp-config.php | `MYAVANA_SERVICE_KEY` | Key the chatbot uses to read Hair Journey data. Must equal `WORDPRESS_SERVICE_KEY`. |
| wp-config.php | `MYAVANA_SYNC_REQUIRE_PROOF` | `true` = app sign-ins without proof are refused (phase 3). Default `false`. |
| wp-config.php | `MYAVANA_APP_API_BASE` | Optional; defaults to `https://api.myavana.com/`. |
| Cloud Run | `MYA_MEMBER_TOKEN_SECRET` | Same value as `MYAVANA_CHAT_SECRET`. Comma-separate old,new to rotate. |
| Cloud Run | `MYA_AUTH_MODE` | `observe` (default), `enforce`, or `off` (emergency rollback). |
| Cloud Run | `MYA_AUTH_ENFORCE_HISTORY` | `true` = enforce on history and journal endpoints only. |
| Cloud Run | `WORDPRESS_SERVICE_KEY` | Required everywhere now; there is no built-in fallback. |

## Phase 1: observe (deploy now)

1. Find out whether production wp-config.php already defines `MYAVANA_CHAT_SECRET`.
   - If it does, set `MYA_MEMBER_TOKEN_SECRET` on Cloud Run to that value.
   - If it does not, the site has been signing with its auth salt. Changing the
     signing key would invalidate every token already issued, so instead set
     `MYA_MEMBER_TOKEN_SECRET` to the output of `wp eval 'echo wp_salt("auth");'`.
     (Later, to move to a dedicated secret: define `MYAVANA_CHAT_SECRET`, and set
     `MYA_MEMBER_TOKEN_SECRET=<new>,<salt>` so both verify during the switch.)
2. Treat the value like a password: Secret Manager, never git.
3. Deploy the plugin and the chatbot (either order).
4. Check `GET /admin/auth/stats` (header `X-Admin-Key`). `secretConfigured`
   must be `true`, and `verified` should climb as web visitors chat.

What changes for members: nothing visible. A request with a valid token can no
longer act as anyone else. Requests without a token behave as before.

## Phase 2: new app build

Ship the app build that includes `src/services/mya/wpToken.js`. It proves the
member's identity when getting its token, renews it, keeps it in the Keychain,
signs every Mya request (including the first message), and clears everything
on logout.

Watch `/admin/auth/stats`: `unverified` entries keyed `…|ios|…` and
`…|android|…` fall as members update. On WordPress, the option
`myavana_unproven_mobile_syncs` stops growing.

Once web traffic shows essentially no unverified history calls, set
`MYA_AUTH_ENFORCE_HISTORY=true`. That closes the conversation-history leak
before full enforcement. Note that older app builds read history unsigned, so
check the app counts first.

## Phase 3: enforce

When unverified mobile traffic is near zero (or you force-update old builds):

1. Cloud Run: `MYA_AUTH_MODE=enforce`. Requests without a valid token become an
   isolated guest: they can chat but see no history and no Hair Journey data.
2. wp-config.php: `MYAVANA_SYNC_REQUIRE_PROOF=true`. App sign-ins without proof
   are refused, closing the "token for any email" hole completely.
3. Remove the default service-key fallback in the plugin
   (`includes/Core/Permissions.php`, `includes/Http/RestController.php`) once
   `MYAVANA_SERVICE_KEY` is confirmed in production.

Rollback at any point: `MYA_AUTH_MODE=observe` (or `off`) on Cloud Run, and
`MYAVANA_SYNC_REQUIRE_PROOF=false`. No redeploy needed.
