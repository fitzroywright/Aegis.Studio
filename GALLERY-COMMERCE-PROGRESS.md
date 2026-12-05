# Gallery commerce checkpoint

## Worktree and window

- Branch `feature/gallery-commerce`, based on GitHub `main` at `4511db7d2444f88cea4ef9f7bbb392c757329aaf`.
- Work window began on 2026-12-05 at 08:40:58 UTC and closed at 11:40:58 UTC. The next recorded checkpoint check was at 12:27 UTC.
- `4da06185` commits the interchangeable gateway contract, WiPay Jamaica sandbox adapter, and nine passing focused tests.
- No deployment, main push, live processing, or production payment was performed.

## Verified

- The baseline Studio Web tests project built locally without errors or warnings.
- The nine focused payment-adapter tests passed locally. They exercise the sandbox request, merchant-scoped retrieval, capture/decline/pending/refund and chargeback snapshots, shared-account/live-mode rejection, and webhook HMAC/replay validation.
- The expanded Studio Web tests project built locally without errors or warnings with the in-progress commerce backend.
- **Real WiPay Sandbox was exercised for shared-account hosted checkout initialization only.** Jamaica sandbox returned HTTP 200, a hosted checkout URL, and a transaction reference. No card was submitted. Merchant transaction lookup, payment capture, webhook receipt, delay/decline behavior, and refunds were not verified against WiPay.

## In progress

The uncommitted Studio changes add a disabled-by-default, isolated sandbox commerce backend with gallery offers, server-rated order snapshots, provider-pinned attempts, separate gallery sale and download grant records, print work-order records, a receipt outbox, and a lab test adapter. Public V1 and staff API handlers are present. The database and application behavior of these changes still need verification; the clean build is a compile check.

- Connect the reference site's signed Studio bridge, private-gallery Buy/cart UI, purchased single-file/ZIP downloads, and customer fulfillment status. The booking and existing private gallery UI were not edited in this window.
- Complete Studio staff UI for opening a gallery store, selecting products, selecting/administering a gateway, and managing print fulfillment from Production. Review the separate gallery sale records against accounting/reporting expectations.
- Add and run mixed, digital, and print cart tests, provider switching with a pending order, amount/currency mismatch, unauthorized download, duplicate/out-of-order events, and one work order per paid print order. Run receipt/lab delivery checks and desktop/mobile browser regression for booking and gallery access.
- Native PostgreSQL initialization failed because this Mac session blocked shared-memory creation. A disposable local PGlite wire server was started, but no commerce persistence tests were run within the window. PGlite does not establish native concurrent-session correctness.

## External dependencies

- **WiPay Jamaica** — Merchant-owned sandbox account and environment-matched WAPI key with transaction retrieval and, if approved, refund scope. For webhook acceptance, register a sandbox Payments API endpoint and supply its signing secret through Studio's secret store. Confirm the merchant sandbox can own hosted Payments API transactions. The public sandbox account cannot provide merchant-scoped retrieval or webhook delivery. Live processing remains disabled. Before live enablement, Bryan’s needs a verified WiPay Jamaica business account, live merchant credentials, registered return/webhook URLs, and completed capture/refund/settlement acceptance. See [WiPay platforms and account ownership](https://docs.wipayfinancial.com/platforms-and-environments#account-ownership-and-verification).
- **Lab** — Bryan’s needs to identify the partner lab and supply its API documentation, sandbox/base URL, credentials, product/size/finish mapping, approved image transport and crop contract, carrier/tracking format, and retry/idempotency and cancellation rules. No external submission adapter is enabled; the repository contains an unverified in-process test adapter.
- **Receipt email** — Connected acceptance needs a working Studio outbound email configuration and designated sandbox receipt mailbox.
