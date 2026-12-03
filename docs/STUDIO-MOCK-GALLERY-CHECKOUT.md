# Studio mock gallery checkout

The demo uses Studio’s catalogue, tax and discount rules, immutable POS snapshots, receipts and payment ledger. The simulator records a pending attempt in PostgreSQL before Studio verifies and completes it. Repeated requests use one cart reference and one POS sale. Demo payment entries are excluded from register cash and commercial sales reporting. They have no job or register session.

## Prepare an isolated instance

1. Use a disposable Studio PostgreSQL database and a separate reference-site SQLite database and private media store. Run Studio in Development or Demo. Use a reference site outside the production environment.
2. Create a synthetic customer and job. Upload the three `demo-proof-*.png` files from `Aegis.Studio.Web/Demo/mock-gallery` as finished photographs without transforming the originals. Approve the submission and publish it through the existing reference-site gallery workflow. Only versions matching the bundled files are eligible for a simulated purchase.
3. Create or select an active JMD digital product with a positive price, configured tax treatment, and no options, bundle components or production work order. An eligible configured coupon may be entered at checkout.
4. Add the `gallery.mock.checkout` scope to the isolated reference-site integration client. Use the existing Common.Secrets convention for `BookingApi:Clients:<client>:Secret`. Link the demo customer’s verified website identity using a single-use proof from Studio.
5. Configure the following values and restart the isolated applications.

| Component | Setting | Value |
| --- | --- | --- |
| Studio | `PublicSite__MockGallery__Enabled` | `true` |
| Studio | `PublicSite__MockGallery__Database` | Exact name of the isolated PostgreSQL database |
| Studio | `PublicSite__MockGallery__PublicationId` | Approved and published demo gallery UUID |
| Studio | `PublicSite__MockGallery__DigitalProductId` | Demo catalogue product UUID |
| Reference site | `STUDIO_MOCK_GALLERY_PUBLICATION` | Same demo gallery UUID |
| Reference site | `STUDIO_GALLERY_API_ORIGIN`, `STUDIO_GALLERY_API_CLIENT`, `STUDIO_GALLERY_API_SECRET` | Isolated Studio API origin and the scoped server credential |

Studio adds the order table idempotently when the feature is enabled in Development or Demo and the database name matches. Production does not map the mock checkout routes. The reference site rejects the mock setting at production startup.

## Run the checkout

- Open the demo gallery as the linked customer. Select one or more sample photographs and click **Review purchase**. Verify the saved subtotal, discount, tax and total.
- Choose **Declined payment**. Verify that download access stays locked and start a new checkout.
- Choose **Delayed confirmation**. The page polls Studio. Once verified, it shows the receipt reference and download actions for purchased sample photographs. You can also simulate immediate success, failure, timeout with late confirmation, or cancel before payment starts.
- Check that an unpurchased photograph stays protected. In the isolated test environment, revoke publication and verify the download action can no longer obtain an original.
- Reconcile the captured demo order against its POS receipt and `MockGallerySale` ledger entry. The demo uses a separate payment classification. Real customer balances, cash drawer totals and commercial sales reports exclude these payments.

Studio verifies the active gallery owner, approved version and captured purchase. The reference site checks the downloaded bytes against the Studio-approved synthetic file hash before sending them to the customer.

To turn the feature off, remove the demo scope and the reference-site mock publication setting, disable the Studio flag and restart both apps. Keep the synthetic publication identifier reserved in Studio to prevent the ordinary settled-job download path from serving that demo gallery. Demo records may be retained in the isolated database for review.

This workflow covers individual synthetic digital photographs. Production checkout, automated mock refunds and settlement, physical orders, managed storage and merchant certification have separate acceptance work.

## Reference-site adapter

The following Studio routes exist only in the isolated environment. Each uses the signed request format in [Public V1 Integration](PUBLIC-V1-INTEGRATION.md) with the `gallery.mock.checkout` scope. The reference site derives the client ID from the verified session and the publication from that client's available gallery.

| Method and path after `/api/public/v1/mock-gallery/{publication}/{client}` | Request and response |
| --- | --- |
| `GET /` | Returns eligible and purchased version IDs, the open checkout and latest receipt reference. |
| `POST /` | Accepts a stable UUID `id`, selected `versions` and optional `coupon`. Returns the order state and frozen financial totals. |
| `POST /orders/{id}` | Starts the server-side simulation specified by `scenario`. The amount is read from the saved Studio snapshot. |
| `GET /orders/{id}` | Checks the stored attempt and returns the verified state and receipt reference when captured. |
| `GET /downloads/{version}` | Returns the approved sample hash only for a captured purchase on the current publication. |

## Local verification for the pilot branch

The Release build completed with zero warnings and errors. Automated suites passed for Studio domain (7), Studio web with PostgreSQL (650), Studio UI (623) and the reference site (70).

Chrome desktop and mobile runs exercised a 50-photo gallery, access before payment, server-calculated tax, a declined payment, delayed verification, a receipt, retry with the same cart identifier, duplicate purchase rejection and publication revocation. The purchased sample downloaded byte-for-byte. An unpaid sample and an altered original were denied. Ledger reconciliation found a matching demo receipt and one payment entry with no job or register session. For the browser fixture, approved Studio records were prepared in an isolated database and the gallery was staged through the site's publishing API.

The checkout database was backed up and restored to a separate PostgreSQL database. Order states, receipt totals and ledger amounts matched. A separate SQLite backup contained all 50 original objects from this fixture. Both applications started against the restored stores, and the linked customer retrieved the prior receipt reference and verified sample. The pilot's deployed PostgreSQL, hosted private object storage, external identity/email providers and rollback infrastructure still require connected acceptance. The full inquiry-to-financial-close workflow is tracked separately and remains unverified as a single run.
