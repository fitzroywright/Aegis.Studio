# Gallery commerce checkpoint

## Worktree

- Branch `feature/gallery-commerce`, based on GitHub `main` at `4511db7d2444f88cea4ef9f7bbb392c757329aaf`.
- Initial work window ran on 2026-12-05 from 08:40:58 to 11:40:58 UTC. Resumed at 12:29:37 UTC and completed local verification in the resumed window.
- `4da06185` adds the payment gateway contract and Jamaica sandbox adapter. `80dee7b0` connects the existing private gallery to checkout and authorized downloads. `f805c1da` adds Studio sales, staff controls, receipts, print work orders, and the lab test adapter. `c47455bf` hardens reconciliation and tests the signed reference-site checkout against Studio.
- All changes are local to this branch. Gallery commerce defaults to disabled and the code permits sandbox processing only. No deployment, push, or production payment was performed.

## Implemented

- Staff choose the digital and print products sold in each gallery. A private-gallery customer can buy eligible photographs in one cart. Studio applies its catalog pricing and tax rules and saves the final order before checkout.
- Each payment attempt retains its original gateway, mode, expected amount, currency, and references. Studio verifies payment with the provider before recording the gallery sale or granting access. A verified refund or restriction blocks purchase downloads. The Administrator can look up an order, refresh the original provider's status, and request a full refund where supported.
- Paid digital purchases use the gallery's file delivery path. Every download checks gallery access and purchase rights, with a ZIP for multiple files. Studio queues a receipt once through its existing outbound email system when a sandbox recipient and transport are configured.
- Bryan’s print lines produce one Production work order per paid order with the approved photo version, crop, size, finish, quantity, and pickup or delivery details. Customers can see fulfillment status. The optional in-process lab adapter demonstrates submission, status, and tracking. External lab submission is disabled.
- Gallery orders, payments, sale records, and work orders use their own persistence. The booking request, Front Desk review, legacy gallery download, and isolated demo checkout paths remain available.

## Local verification

| Check | Result |
| --- | --- |
| Studio Web build and full test suite | 517 passed, 177 database-dependent tests skipped in the general run, zero failures. |
| Focused gallery commerce tests | 19 passed with a disposable local PGlite PostgreSQL wire server. Includes digital-only, print-only, and mixed carts, payment failure and recovery, provider switching while pending, amount and currency mismatches, unauthorized downloads, duplicate and out-of-order observations, receipt queue handoff, one print work order per paid order, and lab tracking. |
| Signed HTTP checkout across both applications | The real reference-site server talked to local Studio Kestrel using its signed integration. The fixture confirmed pending checkout could not download, the wrong gallery customer could not read the order, and capture released only the purchased photo and created one print work order. This used a fixture payment gateway. |
| Reference site | 75 passed. Covers booking API behavior, gallery access, and purchase photo and ZIP routes. |
| Focused DOM regression | 17 passed for the existing booking flow, booking cards, and private-gallery commerce. |
| Full UI regression | 654 passed, four failed. All four failures reproduced on the exact main base. Two browser fixtures timed out at startup, and two Admin navigation expectations still require the old Products and Services location. |
| Desktop and mobile browser | Unverified. Chromium startup failed locally, and a Playwright WebKit attempt timed out at startup. |
| Native PostgreSQL | The local native server could not initialize shared memory under the Mac session restrictions. PGlite verified functional persistence but did not establish native concurrent-session behavior. |
| Receipt delivery | The outbound queue handoff passed locally. Delivery to a mailbox requires a configured outbound transport and a designated sandbox inbox. |

## Isolated sandbox setup

- Studio requires `GalleryCommerce:Enabled=true` in Development or Demo, `GalleryCommerce:SandboxDatabase` set to the exact isolated database name, and `GalleryCommerce:PublicReturnOrigin` set to the HTTPS origin of the isolated reference site. Any external integration isolation setting also applies to gallery payments.
- The reference site requires `STUDIO_GALLERY_COMMERCE_ENABLED=true` in its isolated non-production instance, with `STUDIO_GALLERY_API_ORIGIN`, `STUDIO_GALLERY_API_CLIENT`, and a scoped `STUDIO_GALLERY_API_SECRET`. Give the matching Studio integration client the `gallery.commerce` V1 scope. Keep actual values in the configured secret stores.
- In Products and Services, an Administrator selects WiPay Jamaica and Sandbox. Staff select the offers for each gallery before buyers see the store. Configure print product options under `Size` and `Finish`. Optional settings are `GalleryCommerce:TestLabEnabled` and `GalleryCommerce:SandboxReceiptRecipient`.
- The WiPay checkout return route is `/gallery-payment-return/{publication}`. Register the dedicated Payments API webhook on the isolated Studio deployment at `POST /api/public/v1/gallery-payments/wipay/sandbox`. Configure `GalleryCommerce:WiPay:Sandbox:AccountNumber`, `WapiKey`, and `WebhookSigningSecret` through Studio's secret provider.

## External verification and dependencies

- **Real WiPay Jamaica Sandbox was exercised for hosted checkout initialization only.** The public sample account returned HTTP 200, a hosted checkout URL, and a transaction reference. No card was submitted. Verify card completion, merchant transaction lookup, amount and currency matching, signed webhook delivery and redelivery, pending/declined recovery, and refund against a merchant-owned Jamaica sandbox account with a scoped WAPI key and Payments API webhook signing secret. The shared public account cannot verify merchant-owned transactions. [WiPay account ownership](https://docs.wipayfinancial.com/platforms-and-environments#account-ownership-and-verification), [Hosted payment request](https://docs.wipayfinancial.com/payments-api/payment-request), [Transaction lookup](https://docs.wipayfinancial.com/wapi/transactions/retrieveTransaction), [Payments API webhooks](https://docs.wipayfinancial.com/webhooks/payments-api), [Refunds](https://docs.wipayfinancial.com/wapi/transactions/createRefundRequest)
- **Live payments** require a verified WiPay Jamaica business account and live merchant credentials, scoped verification and refund access, registered return and webhook URLs, and completed sandbox capture, refund, and settlement acceptance. A separate reviewed change is required to enable live processing.
- **A real lab** requires Bryan’s to identify the provider and supply its API documentation, sandbox URL and credentials, product/size/finish mapping, approved photo transport and crop contract, carrier and tracking formats, and cancellation and idempotency rules.
- **Connected acceptance** still includes desktop and mobile browser verification of booking and private galleries, native PostgreSQL concurrency, and a receipt delivered to the designated test inbox.
