# Repository working rules

## UI and CSS ownership

- Keep one canonical implementation for each page component, renderer, interaction, and stylesheet concern.
- Never add duplicate renderers, duplicate implementations, appended CSS override blocks, or workaround layers to make a change appear to work.
- Before changing a page, trace the current renderer and stylesheet owner. Edit that owner in place and remove obsolete competing code when consolidating behavior.
- Do not keep parallel fallback renderers for the same UI. Normalize the available data and pass it through one renderer.
- Use uniform, thin borders and theme-aware background tints for ordinary cards, calendar entries and selection states. Use compact status badges or dots, and retain visible keyboard-focus outlines. Reserve thick leading-edge accents for quoted correspondence and diagnostic error/warning callouts.
- Avoid `!important` and repeated selector/property declarations. If a behavior needs different values at a breakpoint, keep the responsive rule in the component's owning CSS section.
- Before committing, inspect the full diff and search the affected page for duplicate render paths, duplicate selectors/properties, and stale rules. Run relevant tests when the environment supports them; state clearly when a check could not be run.

## Build and verification

- Run builds and tests locally on the user's Mac when requested; do not substitute cloud builds or claim unrun checks passed.
- Do not commit an unverified change as complete. Report the exact checks performed and any remaining verification needed.

## External integrations

- Build new external application integrations around Studio-initiated connections. External services retain submissions until Studio retrieves them and acknowledges durable processing.
- Preserve authenticated staff APIs and VPN administration. Keep the existing WhatsApp webhook operational until its separate migration is approved and delivered.
- Verify and migrate enabled callers before retiring a legacy route. Preserve historical records, including records created by retired integrations.
- Exercise external integrations against isolated services or through approved read-only checks. Keep development and demonstration instances isolated from Bryan’s production intake, notifications and payments.

## PublicSite and WhatsApp

- Keep the public website and API in the same PublicSite application. Keep Studio private and make Studio initiate external synchronization.
- During Bryan’s commissioning, Local, Atlas and Aegis share the existing Bryan’s PublicSite, Meta account, credentials and WhatsApp queue. Enable live polling and sending on one Studio installation at a time. Keep independent Studio databases and leave other production feed consumers disabled during a controlled test.
- Keep the legacy retirement work on its own branch until it passes its rollout gates. Obtain approval before changing the Meta callback, production credentials or permissions, enabling live sending, or running a billable test.
