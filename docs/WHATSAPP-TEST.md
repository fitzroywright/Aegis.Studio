# WhatsApp text messaging on Atlas

Studio staff can read messages in **Unified Inbox**, filter by **WhatsApp**, and reply in the conversation. To start a conversation, choose **Inbox tools → New WhatsApp message** and enter the recipient’s WhatsApp number with its country code. Studio preselects the default sender. Staff can choose another available number, and replies always use the number that received the original message. Meta requires an approved template when the recipient has yet to write to Studio or their 24-hour customer service window has closed. Studio uses the same text messaging workflow for every configured Meta sender. Front Desk displays incoming messages in the usual enquiry layout with a **Reply** action and **Send** button. The reply window closes when Studio queues the reply. The **Source** filter identifies the channel. Received JPEG and PNG images appear with the conversation’s normal attachments for staff with attachment access. If Studio retained an earlier image event and Meta can still supply the file, Studio recovers it automatically. [Meta Cloud API setup](https://developers.facebook.com/documentation/business-messaging/whatsapp/get-started) · [Customer service window](https://developers.facebook.com/documentation/business-messaging/whatsapp/messages/send-messages#customer-service-windows)

## Configure the test account

Use the **From** test number in the Meta app’s WhatsApp API Setup panel. Copy its phone number ID and its Messaging account ID. Add and verify an approved test participant under **To**. An actual WhatsApp recipient is needed for a real Meta delivery. The automated local tests use synthetic participants and an in-process provider stub.

Use the following settings in the protected Atlas Studio demo service configuration. Use the phone number and Messaging account IDs from Meta and the Graph version selected in the app. The template must already be approved for that account. This example uses the standard `hello_world` template if Meta provides it. New enquiries enter **Unassigned Messages** in the existing Unassigned workspace. An explicit route can be configured by workspace name, route key or ID.

```ini
Messaging__WhatsApp__Enabled=true
Messaging__WhatsApp__GraphApiVersion=v23.0
Messaging__WhatsApp__PhoneNumberId=<TEST_PHONE_NUMBER_ID>
Messaging__WhatsApp__MessagingAccountId=<TEST_MESSAGING_ACCOUNT_ID>
Messaging__WhatsApp__AllowedParticipants__0=<APPROVED_TEST_RECIPIENT_IN_E164>
Messaging__WhatsApp__DefaultWorkspace=Unassigned
Messaging__WhatsApp__Templates__0__Name=hello_world
Messaging__WhatsApp__Templates__0__Language=en_US
Messaging__WhatsApp__Templates__0__BodyParameters=0
```

WhatsApp defaults to disabled and uses the same settings for any configured Meta sender. Use the matching account token. `AllowedParticipants` is an optional Studio rollout restriction that applies to incoming and outgoing messages and delivery receipts. For this demo, set it to the single approved recipient. Meta enforces its own restrictions for developer test numbers. [Meta webhook payload formats](https://developers.facebook.com/documentation/business-messaging/whatsapp/webhooks/overview)

## Add another Studio number

Register each number with Meta and subscribe the same Meta app to each Messaging account you use. All numbers use the existing callback URL, app secret, and verification token. A sender can use the shared access token if Meta authorizes it for that sender, or point to a separate logical secret in Cerberus. Give staff a recognizable **Send from** label, such as the public number.

When using `Senders`, include the existing number with its original Meta IDs, recipient restrictions and approved templates. Studio uses that pair of IDs to keep its conversations and pending replies connected to the same sender. The legacy configuration above still works for one number.

```ini
Messaging__WhatsApp__Enabled=true
Messaging__WhatsApp__DefaultPhoneNumberId=<EXISTING_PHONE_NUMBER_ID>
Messaging__WhatsApp__Senders__0__PhoneNumberId=<EXISTING_PHONE_NUMBER_ID>
Messaging__WhatsApp__Senders__0__MessagingAccountId=<EXISTING_MESSAGING_ACCOUNT_ID>
Messaging__WhatsApp__Senders__0__DisplayName=Main line
Messaging__WhatsApp__Senders__0__AllowedParticipants__0=<APPROVED_EXISTING_RECIPIENT_IN_E164>
Messaging__WhatsApp__Senders__0__Templates__0__Name=hello_world
Messaging__WhatsApp__Senders__0__Templates__0__Language=en_US
Messaging__WhatsApp__Senders__1__PhoneNumberId=<ADDITIONAL_PHONE_NUMBER_ID>
Messaging__WhatsApp__Senders__1__MessagingAccountId=<ADDITIONAL_MESSAGING_ACCOUNT_ID>
Messaging__WhatsApp__Senders__1__DisplayName=Bookings
Messaging__WhatsApp__Senders__1__AccessTokenSecretName=messaging/whatsapp/bookings/access-token
Messaging__WhatsApp__Senders__1__AllowedParticipants__0=<APPROVED_ADDITIONAL_RECIPIENT_IN_E164>
```

The first configured sender is the default when `DefaultPhoneNumberId` is omitted. Studio offers senders only when staff can reply in their configured workspace and preselects the first available sender when the default is unavailable to that staff member. Each sender inherits `GraphApiVersion`, `AccessTokenSecretName`, `DefaultWorkspace` and `AllowedParticipants` from the top-level settings when omitted. Configure approved templates for each sender. Use one entry per Meta phone number ID. [Meta account subscription](https://developers.facebook.com/documentation/business-messaging/whatsapp/webhooks/overview) · [Meta send endpoint](https://developers.facebook.com/documentation/business-messaging/whatsapp/messages/send-messages)

## Enter the secrets in Cerberus

The committed Atlas enrollment scripts specify the Cerberus host `secrets.thinkingmachines.ltd`, KV v2 mount `secret`, base path `applications/atlas/studio`, and role `tm-atlas-studio` on auth mount `approle`. The checked-in policy permits reads on `secret/data/applications/atlas/studio/*`. Check the effective mount, service base path and policy before writing. Use an authorized operator session in a private terminal. Never send the values through chat, shell arguments or Git.

```sh
export BAO_ADDR=https://secrets.thinkingmachines.ltd
bao secrets list -detailed
bao read -field=token_policies auth/approle/role/tm-atlas-studio
bao policy read tm-atlas-studio
```

The three configuration keys already default to the following logical names. Common.Secrets resolves each name under the configured base path and reads the KV field `value`.

| Configuration key | Logical name |
| --- | --- |
| `Messaging:WhatsApp:AccessTokenSecretName` | `messaging/whatsapp/access-token` |
| `Messaging:WhatsApp:AppSecretName` | `messaging/whatsapp/app-secret` |
| `Messaging:WhatsApp:VerifyTokenSecretName` | `messaging/whatsapp/verify-token` |

If those paths have no existing versions, run these commands with an authorized OpenBao CLI session. The first two prompts hide input. The third generates the webhook verification token using the operating system random source. `-cas=0` preserves existing secrets if this setup is repeated. [OpenBao KV put](https://openbao.org/docs/commands/kv/put/)

```sh
set -o pipefail
python3 -c 'import getpass, subprocess, sys
value = getpass.getpass("Meta test access token: ").strip()
if not value: sys.exit("No token entered")
subprocess.run(["bao","kv","put","-cas=0","-mount=secret",
    "applications/atlas/studio/messaging/whatsapp/access-token","value=-"], input=value, text=True, check=True)'
python3 -c 'import getpass, subprocess, sys
value = getpass.getpass("Meta App Secret: ").strip()
if not value: sys.exit("No secret entered")
subprocess.run(["bao","kv","put","-cas=0","-mount=secret",
    "applications/atlas/studio/messaging/whatsapp/app-secret","value=-"], input=value, text=True, check=True)'
python3 -c 'import secrets; print(secrets.token_urlsafe(32), end="")' \
  | bao kv put -cas=0 -mount=secret applications/atlas/studio/messaging/whatsapp/verify-token value=-
```

Run the input commands from an interactive terminal. If either secret already exists, check its metadata and use the current version for an intentional rotation. Verify the Atlas Studio AppRole can read all three values using the established operator procedure with responses discarded. The verification token can be copied privately on macOS for pasting directly into Meta.

```sh
bao kv get -mount=secret -field=value applications/atlas/studio/messaging/whatsapp/verify-token | pbcopy
# Clear the clipboard after entering the token in Meta.
pbcopy </dev/null
```

## Expose the exact webhook on the Atlas Studio hostname

The Atlas infrastructure repository identifies Studio as `studio.thinkingmachines.ltd` backed by local port `5080`. After validating the effective Nginx configuration, apply this exact location in the TLS server for that hostname only, next to the existing `location /` block. Keep the Studio IP allowlist in the existing catch-all. Disable query-string access logging for the same path in the port 80 server if it redirects HTTP to HTTPS.

```nginx
location = /api/webhooks/whatsapp {
    limit_except GET POST { deny all; }
    client_max_body_size 3m;
    access_log off;
    error_log /dev/null crit;
    proxy_pass http://127.0.0.1:5080;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-Host $host;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header X-Forwarded-For $remote_addr;
    proxy_connect_timeout 5s;
    proxy_read_timeout 15s;
}
```

Run `nginx -t` before reloading. From a host outside the Studio IP allowlist, request the callback without verification credentials and submit an unsigned POST. Both should return HTTP 403 when WhatsApp is enabled without a redirect to login. Check a private Studio API from the same outside host to confirm it remains restricted. Never include a real verification token in a shell command. Use the Meta dashboard verification for the successful HTTPS handshake.

## Meta handoff

| Meta field | Value |
| --- | --- |
| Callback URL | `https://studio.thinkingmachines.ltd/api/webhooks/whatsapp` |
| Verify token | Copy the value from Cerberus as described above |
| Webhook object | **WhatsApp Business Account** (`whatsapp_business_account`) |
| Subscription field | `messages` |

In the app’s WhatsApp Configuration panel, save and verify the callback and subscribe to **messages**. Ensure this app is subscribed to the **test Messaging account**. If it is not already subscribed, use Meta's Graph API Explorer for the same app and test account to submit `POST /<TEST_MESSAGING_ACCOUNT_ID>/subscribed_apps` with a token authorized for that account’s management. Use `GET /<TEST_MESSAGING_ACCOUNT_ID>/subscribed_apps` to verify the subscription. [Meta webhook configuration](https://developers.facebook.com/documentation/business-messaging/whatsapp/webhooks/overview) · [Subscribed apps API](https://developers.facebook.com/docs/graph-api/reference/whats-app-business-account/subscribed_apps)

Send the approved template to the test recipient. Reply from that approved account, open **Unified Inbox → WhatsApp**, and send a text reply from Studio. Confirm receipt on the test device. The provider message ID lets Studio correlate sent, delivered, read and failed statuses. Studio holds any send with an uncertain result while waiting for Meta’s receipt.

Meta retries webhook delivery with decreasing frequency for up to seven days. Atlas cannot acknowledge new requests while stopped, and delayed retries might arrive after it restarts. For dependable intake across shutdowns, use an always-on signed receiver with a durable queue and forward stored events to Studio. Completed event payloads are cleared after 30 days while message history and deduplication IDs are retained. [Meta webhook retry behavior](https://developers.facebook.com/documentation/business-messaging/whatsapp/webhooks/overview#webhook-delivery-failure)

## Rollback

To return to the previous single-number Studio build, restore the previous release and its top-level WhatsApp configuration. Studio keeps the original sender's provider scope and existing inbox history. Preserve the other senders' records and pending deliveries so they can be reviewed or resumed when a build with multiple-number support is restored.

Set `Messaging__WhatsApp__Enabled=false` and restart the Studio demo service. Remove the exact Nginx location and reload after `nginx -t`. Unsubscribe the app from the test Messaging account when retiring the integration. Keep the additive tables and existing inbox history. Keep pending test work for inspection before enabling it again. Rotate or revoke the Meta test token through the operator workflow if the account is being retired.

## Local verification

The Studio web project built on the Mac with .NET 11 and zero warnings or errors. All 45 selected C# tests passed against the temporary local PostgreSQL 18 database. The test suite exercised the verification handshake, bad signatures, durable inbox intake after restart, CRM matching and association, permission checks, test recipient restrictions, outbound text and delivery updates, and email, internal messaging and reminders. The outbound tests used a provider stub. All 33 selected Unified Inbox, inquiry association and attachment-preview DOM tests passed.

The exact demo-host callback is installed in Atlas Nginx. The HTTPS callback reached Studio without a login redirect and the HTTP path returned 404. The protected API returned the same response before and after the proxy reload. The Studio process stayed running. Bryan’s Studio virtual host continues to use the same application service, so replacing the application release on Atlas also requires approval for Bryan’s Studio.

Atlas verified that the Studio AppRole can read all three WhatsApp secrets. Keep the Meta access token current. If Meta returns error 190 with subcode 463, generate a fresh token in WhatsApp API Setup and rotate only the access-token entry using KV compare-and-set.
