# Job photograph delivery

From Job Media select approved photographs and choose Send to Client. Email attachments and individual download links support up to 10 photographs per send. For gallery email or WhatsApp select the entire published gallery, including galleries with more than 10 photographs.
Email uses the linked CRM client, existing verified sender and unified messaging outbox.
Full and compressed JPEG attachments require Finance release. Watermarked proofs use the existing proof renderer. Compression uses a maximum 2048 pixel edge and JPEG quality 82.
The default job photo email attachment budget is 15 MB total (15,000,000 bytes). Set `PhotoDelivery__MaxEmailAttachmentMegabytes` to a value from 1 to 100 to change it. The file store's individual attachment size limit also applies. Other composed emails retain their existing budget. If a set exceeds either limit, Studio emails one private, expiring download link when links are configured and Finance has released the job. Downloads preserve the selected JPEG quality, including the watermark on proofs. Both paths use Job Messages.
No delivery action changes Job status.

Gallery email and WhatsApp share a generic verified-client sign-in page at PublicSite:WebBaseUrl. They require the selected set to match an existing published, approved gallery; they do not publish new media. WhatsApp is manual and recorded as prepared, not sent.

Individual download links are disabled by default. Configure protected deployment settings:
- PhotoDelivery__LinksEnabled=true
- PhotoDelivery__DownloadOrigin=https://<externally reachable Studio HTTPS origin>/
- PhotoDelivery__LinkSigningKey=<random secret of at least 32 bytes, stored outside source control>
- PhotoDelivery__LinkExpiryDays=7 (bounded to 1–30)

Only approved JPEGs up to 100 MB each are supported by individual links. Links grant access to the exact selected versions, are bearer credentials, and should not be forwarded. The client page sends the token in a POST body, rather than a request URL. Do not log request bodies or outbound message bodies containing these credentials. Restrict ingress to the necessary download routes; do not expose internal Studio solely for this feature without a reviewed reverse proxy policy. The public site remains a separate deployment; individual links use the explicitly configured Studio download origin, not the AWS public gallery service.

Job Media > Download links lists expiry, revocation and download request counts and permits revocation. Counts indicate authorized file responses, not confirmed receipt. Access rechecks current client association, approval and financial release. A previously downloaded copy cannot be recalled. Key rotation prevents regeneration of old links; revoke active links if a key is compromised. Existing token hashes remain valid until expiry or revocation.

Graph sends smaller messages in one request. When that request would exceed the inline budget, Studio creates a draft in the configured hub mailbox, posts small files, uploads large files in chunks, then sends the draft. Drafts require `Mail.ReadWrite` in addition to the existing send permission. Reconnect the outbound mailbox to grant it for delegated Graph, or grant the application permission scoped to the outbound hub for app-only Graph. Existing delegated sessions can still send small emails. Validate a controlled send from the actual hub and verify the Exchange and recipient message limits before rollout.
