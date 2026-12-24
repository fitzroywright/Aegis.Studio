# Studio Business Calendar

Administration → Business Calendar controls Studio's operational calendar and register reconciliation. It uses the existing Studio-wide financial scope and Daily Close. The Common library supports multiple calendar IDs and time zones. This Studio integration uses one calendar for the installation with the existing Jamaica civil business date. Workspace access still controls register visibility and use. The walk-in register may be shared across workspaces.

## Configure and activate

1. Check out Common.Calendar under the sibling `Common/` directory at the revision pinned by Studio's build workflows.
2. Build and test Studio against a disposable PostgreSQL database with `STUDIO_TEST_POSTGRES` set. Start Studio in the development environment and use an Administrator account to open Business Calendar.
3. Save an effective weekly schedule and explicit public holiday policy. Enter Studio's actual operating days and hours. Jamaica and `America/Jamaica` are defaults. Operating days and the holiday policy require an administrator's input.
4. Add exceptions or manually entered holidays, then check the preview. Multiple periods, closed days, overnight periods and reduced or extended hours are represented as date-specific periods. A closure exception has zero periods.
5. Select an activation date once the schedule is ready. Dates before activation do not create missed-day obligations. Outstanding register sessions from any earlier date still require closure. Once activation takes effect, the date is fixed.
6. Check Front Desk using both an Administrator and a Front Desk operator. Verify register opening, a transactional action, cash count, and Daily Close.

An overnight interval belongs to its opening date in the calendar preview. Studio's financial posting and overdue-register checks continue to use the existing civil-date cutoff at Jamaica midnight. Operators use the register close workflow for sessions remaining open at the cutoff.

## Register workflow and authorization

- The existing Common.Security administrator role controls schedule settings, exceptions, holidays, synchronization and reopening today's Daily Close.
- Administrators, Operations Managers and Finance Managers can authorize opening on a non-operating date with a reason. They can close overdue registers and reconcile a day as No Activity when it had no register activity.
- Front Desk operators can open, count and close their eligible registers through the existing workflows. If a register is overdue, operators can submit a count and a manager completes its closure. Handover and variance checks still apply.
- The banner shows the business date, register status, opener and time, or the earliest outstanding obligation. Close the overdue register or reconcile the prior business day using the linked workflow. Repeat for older outstanding days when prompted.
- Daily Close signs off the whole financial scope once applicable registers and refund obligations are resolved. Closing a single register leaves the business day open for reconciliation.
- Activated enforcement uses the current cashier's eligible register for in-person booking payments, POS completion, refunds and cash movements. A retained payment screen is revalidated under the register lock when posting. Public website confirmations continue through the external-payment paths and keep their existing posting rules.
- Opening overrides, overdue closure, No Activity, signing and reopening record actor, date, operation, state and reason in the database.

## Synchronization and notifications

Studio reads local holiday rows during transactional checks. Nager.Date v4 is keyless and requires active sponsorship for commercial hosted use. Configure `Studio:BusinessCalendar:NagerDateEnabled` only when eligible. A manager can enter observed dates in a manual override where the source supplies only one holiday date. Review local proclamations and any provider corrections before activating enforcement.

Set `Studio:BusinessCalendar:AutomaticSynchronization` for an initial and recurring worker. Set `Studio:BusinessCalendar:SynchronizationDays` to change its 30-day default. The administration page exposes latest history and the last successful run. Temporary errors preserve the last successful data. Studio diagnostic checks report configuration, overdue closure, failures and stale data as warnings.

To enable calendar notifications, set `Studio:BusinessCalendar:Notifications:Enabled` and configure the `Recipients` array with authorized Studio usernames. `ReminderMinutes` defaults to 30. `ClosingReminder`, `OverdueRegister`, `UnresolvedDay`, and `SynchronizationFailure` can each be switched off. Opted-in recipients receive existing in-app notifications. Set `Slack` to use the existing Slack delivery path for opted-in recipients. Alert IDs deduplicate by recipient, channel and obligation across application instances.

## Database migration and rollback

The existing register schema startup migration creates six additive `studio_calendar_*` tables and indexes in a transaction under Studio's PostgreSQL register lock. It stores settings, exceptions, holidays, synchronization history, operating-day snapshots and audit events. The authorization paths reuse register sessions and the existing Daily Close table. Historical register records and transaction dates keep their existing values. A signed operating day or an elapsed date recorded by enforcement retains its classification when future calendar settings change.

For a release, merge Common.Calendar first while retaining the pinned feature commit in the main branch history. After the existing private Gitea mirror has the Common.Calendar revision, update and verify the Common Libraries and Studio GoCD materials with the infrastructure change. Build/test Common.Calendar and pack both packages before testing the Studio release. The existing development build can validate the startup migration against a copy of an installation database before any production rollout.

For rollback, restore the previously approved Studio application version. Keep the additive tables and audit history in PostgreSQL. If the issue only affects the external provider, disable automatic synchronization or the provider and retain the local data. An application rollback disables new enforcement, so reconcile outstanding days recorded during operation before rolling forward. Production deployment and repository merges require the normal separate authorization.
