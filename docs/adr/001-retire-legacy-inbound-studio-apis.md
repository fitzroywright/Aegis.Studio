# Retire Studio-hosted legacy inbound integration APIs

Status: accepted direction. Implementation and deployment are pending.

## Decision

Retire Studio's external Booking and Public V1 integration routes and their legacy client authentication. Keep staff workflows behind Studio authentication and retain VPN-based administration. Keep the existing WhatsApp inbound webhook operational until its separate migration.

Independent public services accept and durably store external submissions. Studio initiates retrieval, records the imported data and its stable external identity, then acknowledges the exact revision that it committed. Retries and duplicate deliveries use the same identity. Studio initiates publication of catalog, availability and gallery information. Published artifacts and their access rules must let the independent service enforce customer access.

## Readiness and rollout

Core readiness covers the dependencies required for staff to use Studio. Report remote integration configuration, connectivity, backlog and exchange failures through integration health. Keep committed data and acknowledgments recoverable through temporary outages.

Verify and migrate enabled callers before removing their routes. Preserve existing quote and gallery access rules, payment enforcement and historical records. Verify the local installation, then Atlas with its own integration settings, then Aegis in an approved production maintenance window. Retain the previous release and the protected database and configuration checkpoints for each installation.

See the [retirement audit](../LEGACY-INBOUND-RETIREMENT-AUDIT.md) for current evidence and dependencies.
