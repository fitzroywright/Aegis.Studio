# Aegis.Studio

Aegis.Studio is an operations platform for photography studios. Set `Branding__CustomerName` on the Studio installation to brand outbound messages and text receipts. Quotation logos come from the configured quotation template.

The core model is deliberately **not email-first**. External systems and channels are paths into Aegis. A request can arrive by email, phone, walk-in, chat, WhatsApp, portal, or another future channel. Aegis resolves the contact, routes the interaction to a workspace, creates or appends to a conversation, and lets staff decide whether that conversation should be linked to a job.

## Core flow

`Channel -> Workspace -> Contact -> Conversation -> optional Job -> Production -> Financials -> Delivery/Gallery`

A conversation is never destroyed when a job is created. It remains the communication history and is linked to the job. Jobs can also be created directly for walk-ins, telephone work, repeat clients, and internal work.

## Department lenses

The same underlying data is presented differently to each team:

- Front desk / sales: new requests, active conversations, quotes, bookings, deposits.
- Photographers: assigned shoots, call times, locations, shot lists, uploads, expenses.
- Production: work queues, original assets, editing, approvals, print/delivery stages.
- Accounting: deposits, balances, payments, refunds, expenses, reconciliation.
- Management: workload, conversion, revenue, bottlenecks, overdue work, profitability.

## Microsoft 365 mail router

Aegis uses one collection mailbox, `AegisHub@bryans.com`. Workspace addresses such as `weddings@bryans.com` are distribution lists that include the collection mailbox as a member. The collection mailbox is plumbing only and does not map to a workspace.

Inbound routing order is:

1. `X-Aegis-Route` header, when present.
2. Original `To` recipients.
3. Original `Cc` recipients.
4. If exactly one workspace route matches, route automatically.
5. If none or multiple match, place the message in the unrouted review queue.

Microsoft Graph configuration must be provided through configuration/environment variables. Do not commit tenant credentials or client secrets to Git.

### Windows PowerShell configuration example

```powershell
$env:MicrosoftGraphEmail__Enabled = "true"
$env:MicrosoftGraphEmail__TenantId = "<tenant-id>"
$env:MicrosoftGraphEmail__ClientId = "<application-client-id>"
$env:MicrosoftGraphEmail__ClientSecret = "<client-secret>"
$env:MicrosoftGraphEmail__Mailbox = "AegisHub@bryans.com"

dotnet run --project src/Aegis.Studio.Web
```

For a persistent Windows service or production deployment, set the same values in the service environment or secret store instead of in source-controlled JSON.

After startup, check:

- `/health`
- `/api/email/status`
- `/api/email/unrouted`

Send a test message to one configured workspace distribution list and confirm that the conversation appears under that workspace. External replies from Aegis are queued for the outbound Graph worker; internal notes never leave Aegis.

## Repository direction

This rebuild starts with the domain and conversation/job boundary. Microsoft 365 is an email transport and identity/integration provider, not the organizing model for the application. Common.Security will be integrated at the application boundary rather than duplicated here.

Development branch: `rebuild/studio-operations-platform`.

## Source and builds

Submit source changes through GitHub. Hephaestus synchronizes the GitHub branches and release tags into Gitea for GoCD. Studio’s GoCD build runs on Eniac against its isolated PostgreSQL test database. A passing build produces an artifact that can be promoted to Atlas after release approval.

## External integrations

Studio initiates booking and enquiry synchronization, catalog and availability publication, gallery publication and selection synchronization with the independent website. The website retains submissions until Studio durably imports and acknowledges them. The retirement decision covers the remaining legacy inbound integration routes. The WhatsApp webhook has a separate migration. [Architecture decision](docs/adr/001-retire-legacy-inbound-studio-apis.md) · [Current audit](docs/LEGACY-INBOUND-RETIREMENT-AUDIT.md)
