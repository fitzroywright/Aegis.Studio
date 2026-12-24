# WhatsApp messaging on Atlas

Studio staff can read messages in **Unified Inbox**, filter by **WhatsApp**, and reply in the conversation. To start a conversation, choose **Inbox tools → New WhatsApp message** and enter the recipient’s WhatsApp number with its country code. Studio preselects the default sender. Staff can choose another available number, and replies always use the number that received the original message. Meta requires an approved template when the recipient has yet to write to Studio or their 24-hour customer service window has closed. Studio uses the same text messaging workflow for every configured Meta sender. Front Desk displays incoming messages in the usual enquiry layout with a **Reply** action and **Send** button. The reply window closes when Studio queues the reply. The **Source** filter identifies the channel. Received media appears with the conversation’s normal attachments for staff with attachment access. If Studio retained an earlier media event and Meta can still supply the file, Studio retries the import. [Meta Cloud API setup](https://developers.facebook.com/documentation/business-messaging/whatsapp/get-started) · [Customer service window](https://developers.facebook.com/documentation/business-messaging/whatsapp/messages/send-messages#customer-service-windows)

## Starting a WhatsApp conversation from another channel

Use **Send via WhatsApp** in Unified Messaging or under **More send options** on a Front Desk enquiry. Studio uses the linked client's saved phone when available. For an unassociated enquiry, enter the recipient's number with its country code. Check the recipient before opening the conversation. The default sending number is preselected when you can use multiple numbers.

Studio opens the WhatsApp conversation separately and honors the client's WhatsApp preferences. Send an approved template to start contact or to reach a customer whose 24-hour WhatsApp service window has expired. An email or internal message does not open that window. Meta test-account recipient restrictions still apply.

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
Messaging__WhatsApp__Templates__0__Category=<META_TEMPLATE_CATEGORY>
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
Messaging__WhatsApp__Senders__0__Templates__0__Category=<META_TEMPLATE_CATEGORY>
Messaging__WhatsApp__Senders__1__PhoneNumberId=<ADDITIONAL_PHONE_NUMBER_ID>
Messaging__WhatsApp__Senders__1__MessagingAccountId=<ADDITIONAL_MESSAGING_ACCOUNT_ID>
Messaging__WhatsApp__Senders__1__DisplayName=Bookings
Messaging__WhatsApp__Senders__1__AccessTokenSecretName=messaging/whatsapp/bookings/access-token
Messaging__WhatsApp__Senders__1__AllowedParticipants__0=<APPROVED_ADDITIONAL_RECIPIENT_IN_E164>
```

The first configured sender is the default when `DefaultPhoneNumberId` is omitted. Studio offers senders only when staff can reply in their configured workspace and preselects the first available sender when the default is unavailable to that staff member. Each sender inherits `GraphApiVersion`, `AccessTokenSecretName`, `DefaultWorkspace` and `AllowedParticipants` from the top-level settings when omitted. Configure approved templates for each sender. Use one entry per Meta phone number ID. [Meta account subscription](https://developers.facebook.com/documentation/business-messaging/whatsapp/webhooks/overview) · [Meta send endpoint](https://developers.facebook.com/documentation/business-messaging/whatsapp/messages/send-messages)

## Media and workflow messages

Incoming WhatsApp images, PDFs, supported Office documents, plain text, audio, and MP4 or 3GP video are imported through Studio attachment storage. Studio checks the media type, file length, and SHA-256 before storing it. Images and playable audio or video appear in the message history alongside download links. For an incoming OGG/Opus voice note, Studio keeps the original and adds an inline MP3 with duration, MIME type and size. Attachment access uses the conversation’s existing workspace or job permissions. Both copies follow the normal Studio attachment retention policy.

Install FFmpeg and FFprobe on the Studio host for voice notes. FFmpeg must support the `libopus` and `libmp3lame` encoders. The service normally resolves both programs through its PATH. Set `Messaging__WhatsApp__FFmpegPath` and `Messaging__WhatsApp__FFprobePath` to absolute executable paths when needed. Restart Studio after changing these settings. If a voice conversion fails, Studio retains the original and retries conversion. [FFmpeg packages](https://ffmpeg.org/download.html) · [Meta media types and limits](https://developers.facebook.com/documentation/business-messaging/whatsapp/business-phone-numbers/media)

Staff can attach one file per reply. Select **Send as a voice message** to deliver an audio file as mono OGG/Opus audio. Studio allows images up to 5 MB, audio/video up to 16 MB, and documents up to 32 MB, subject to any lower Studio attachment limit. Free-form replies and standalone media require an open 24-hour customer service window. Outside the window, attach media only to an approved template with a matching media header. [Meta service messages](https://developers.facebook.com/documentation/business-messaging/whatsapp/messages/send-messages) · [Voice messages](https://developers.facebook.com/documentation/business-messaging/whatsapp/messages/audio-messages)

Use **Send PDF via WhatsApp** on a current issued quotation, **Send confirmation via WhatsApp** on a confirmed Front Desk booking, **WhatsApp** in the deposit and reminder options, or **Send via WhatsApp** on a live gallery. These actions queue delivery through Studio under the existing client and workflow permissions. The client must have a single matching international telephone number and WhatsApp permission.

Set the approved template for use outside the service window using `Messaging__WhatsApp__Workflows__Quotation__TemplateName`, `Messaging__WhatsApp__Workflows__Appointment__TemplateName`, and `Messaging__WhatsApp__Workflows__Gallery__TemplateName`. Use the corresponding `TemplateLanguage` key when the language is other than `en_US`. Quotation templates need a document header. These workflow templates support zero body parameters or a single parameter populated with the message summary. Deposit and reminder templates keep their existing `DepositTemplateName` and `ReminderTemplateName` settings. Staff notifications require `StaffTemplateName` and support a zero- or one-parameter template without a media header. Register every template in that sender’s `Templates` list with the approved `Name`, `Language`, `BodyParameters`, `HeaderType` when applicable, and Meta `Category` (`utility`, `marketing`, or `authentication`).

## Spending controls

Studio reserves estimated USD charges just before submitting a message to Meta. The budget covers all configured senders, including workflow reminders and staff notifications. Inbound messages stay available at the limit. Staff see warnings at 50%, 75%, 90%, and 100%. Studio still allows sends covered by a confirmed free allowance.

Set `Messaging__WhatsApp__Budget__MonthlyLimitUsd` to the approved USD amount. The default is 100. Set `AccountTimeZone` in the same section to the IANA timezone used by the Meta Messaging accounts, or leave it at UTC when the accounts use UTC. Studio applies the free service tier per number and month, which defaults to 1,000 after the October 2026 change. Adjust `FreeServiceMessagesPerNumber` if required to match the account’s applicable allowance. Studio counts existing WhatsApp submissions conservatively when determining remaining allowance.

Configure effective-dated `Rates` entries with `Category`, `Prefix` (E.164 market prefix such as `+1876`), `EffectiveFrom` (ISO date), optional exclusive `EffectiveUntil`, and `Usd` (per delivered message). Use `*` as a fallback prefix if the rate covers other markets. Use a zero rate only for a verified no-charge policy. The longest matching prefix takes precedence, followed by the most recent effective date. Studio blocks potentially chargeable delivery if a valid rate is missing.

Open **Unified Inbox → Inbox tools → WhatsApp spending** as an administrator to see estimates, reservations, reported billing, and simulator spending. Delivery notifications release failed sends and update provider pricing classifications when present. Enter Meta’s cumulative USD charge for a sender and the latest covered date and time under **Record Meta billing**. Studio adds open reservations and uncovered charges to that reported amount. Continue updating the effective rates and reconcile against the account’s billing reports. [Meta WhatsApp pricing](https://developers.facebook.com/documentation/business-messaging/whatsapp/pricing) · [Meta pricing analytics](https://developers.facebook.com/docs/graph-api/reference/whats-app-business-account/pricing_analytics/)

## Administrator simulator

Enable `Messaging__WhatsApp__Simulator__Enabled=true` in Development. For an authorized Demo installation, set `Simulator__AllowInDemo=true` in the same WhatsApp section. To run exclusively with synthetic data, use `Messaging__WhatsApp__Mode=Simulation` in one of those environments. Studio keeps simulator traffic in its own provider namespace and spending ledger. Simulations use the same inbox, attachment store, and outbox status handling without contacting Meta or accruing actual charges.

Open **Unified Inbox → Inbox tools → WhatsApp simulator**. Submit text, a reply, a duplicate, or a sample attachment up to 2 MB. Mark an OGG sample as a voice note to check MP3 playback. Reply from the simulated enquiry before testing failed or out-of-order delivery. Expire its service window to exercise approved templates, or exhaust the simulation budget to verify that subsequent simulated submissions are held. Reset the simulated budget before continuing with paid simulation scenarios. `Messaging__WhatsApp__Budget__SimulationLimitUsd` and `SimulationMessageUsd` control only the simulated ledger.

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

To roll back the media, workflow, or cross-channel update, pause WhatsApp before restoring the prior Studio release. Keep the database, attachment files and additive schema. Review pending WhatsApp deliveries before resuming outbound traffic. The prior build may require you to cancel or defer media and workflow deliveries it cannot process.

To return to the previous single-number Studio build, restore the previous release and its top-level WhatsApp configuration. Studio keeps the original sender's provider scope and existing inbox history. Preserve the other senders' records and pending deliveries so they can be reviewed or resumed when a build with multiple-number support is restored.

Set `Messaging__WhatsApp__Enabled=false` and restart the Studio demo service. Remove the exact Nginx location and reload after `nginx -t`. Unsubscribe the app from the test Messaging account when retiring the integration. Keep the additive tables and existing inbox history. Keep pending test work for inspection before enabling it again. Rotate or revoke the Meta test token through the operator workflow if the account is being retired.

## Local verification

The media and cross-channel release passed 125 selected .NET tests against a disposable PostgreSQL 18 database on the Mac. Coverage includes webhook verification, invalid signatures, restart recovery, CRM matching, unassociated enquiries, workspace permissions, recipient restrictions, text, voice and document delivery, delivery status handling, spending controls, and email and internal messaging regression tests. These tests used a provider stub and FFmpeg. The 84 selected UI tests and the Chrome test for starting WhatsApp from an email passed. A separate Chrome playback check loaded inline MP3 metadata and verified the link to the original OGG. Live Meta delivery remains a separate acceptance check.

The exact demo-host callback is installed in Atlas Nginx. The HTTPS callback reached Studio without a login redirect and the HTTP path returned 404. The protected API returned the same response before and after the proxy reload. The Studio process stayed running. Bryan’s Studio virtual host continues to use the same application service, so replacing the application release on Atlas also requires approval for Bryan’s Studio.

Atlas verified that the Studio AppRole can read all three WhatsApp secrets. Keep the Meta access token current. If Meta returns error 190 with subcode 463, generate a fresh token in WhatsApp API Setup and rotate only the access-token entry using KV compare-and-set.
