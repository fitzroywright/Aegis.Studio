# Publish the Studio Coming Soon page on Kratos

This rollout changes the existing Studio Demo service. It leaves the public
reference website and customer booking portal on their existing deployment.
The animated Coming Soon page is included in the Studio package as a single
HTML document.

## Prepare the replacement demo administrator

Before deploying the new package, sign in to Kratos through the existing
administrative SSH route. Confirm the service configuration with
`sudo systemctl show aegis-studio -p User -p WorkingDirectory -p EnvironmentFiles -p DropInPaths`.
Use the same service user, working directory and protected environment files
for offline maintenance. The examples below assume the standard Studio Demo
cutover profile. If the installed service uses a different profile, use its
reviewed settings.

In the effective Demo configuration, set `MockAuthentication:PrivateAdministratorLogin`
to the privately chosen replacement login and add the same login to
`MockAuthentication:Identities`. Preserve other entries. Use a new, unique
`SubjectId` and a separate account ID, recorded privately for retries. If this
login already exists, review the existing account ID and subject first. Use its
exact values to avoid relinking it.

In the standard profile, edit the protected `/etc/aegis/studio-demo.env`
file as root. This example uses index 1. Pick the first unused index in the
effective `Identities` array, or update the replacement's existing entry.

```ini
MockAuthentication__PrivateAdministratorLogin=REPLACEMENT_LOGIN
MockAuthentication__Identities__1__LoginName=REPLACEMENT_LOGIN
MockAuthentication__Identities__1__SubjectId=REVIEWED_SUBJECT_UUID
MockAuthentication__Identities__1__DisplayName="Aegis Studio Administrator"
```

The replacement is an isolated mock identity and uses no password. The
allowlist entry alone does not approve the account or grant Administrator.

Using the **currently installed** Studio package, run the existing offline
bootstrap before deploying. Start with the read-only command to review the
resolved database. Ensure that it is the expected isolated Studio Demo
database, then use that exact reported database object for the apply guard.

```bash
studio_dir=$(sudo systemctl show aegis-studio -p WorkingDirectory --value)
studio_user=$(sudo systemctl show aegis-studio -p User --value)

studio_maintenance() {
  sudo systemd-run --quiet --wait --pipe --collect --service-type=exec \
    --uid="$studio_user" --working-directory="$studio_dir" \
    --property=UMask=0077 \
    --property=EnvironmentFile=/etc/aegis/studio.env \
    --property=EnvironmentFile=/etc/aegis/studio-demo.env \
    /usr/bin/dotnet "$studio_dir/Aegis.Studio.Web.dll" maintenance "$@"
}

subject='REVIEWED_SUBJECT_UUID'
account='REVIEWED_ACCOUNT_UUID'
actor='YOUR_OPERATOR_AUDIT_ID'
operator_login='REPLACEMENT_LOGIN'
bootstrap=(bootstrap-admin --login "$operator_login" --subject "$subject" \
  --account-id "$account" --actor "$actor" --confirm-isolation)

studio_maintenance "${bootstrap[@]}"
```

Take the usual Studio backup, exclude other identity maintenance, then apply
with Studio stopped. The restart trap brings the currently installed service
back up when the apply command exits:

```bash
reviewed_database='REVIEWED_DATABASE_OBJECT_FROM_PLAN'
(
  set -e
  sudo systemctl stop aegis-studio
  trap 'sudo systemctl start aegis-studio' EXIT
  studio_maintenance "${bootstrap[@]}" --expected-database "$reviewed_database" \
    --apply --confirm-offline
)
```

Open a private browser window and confirm that `REPLACEMENT_LOGIN` signs in and opens
**Staff and Roles** before installing the new package. If the current package
does not offer `maintenance bootstrap-admin`, use the existing Studio Demo
cutover procedure with a reviewed plan before replacing the application.

## Publish from the Mac

From the projects directory containing clean `Aegis.Studio` and
`Aegis.Operations` checkouts:

```bash
git -C Aegis.Studio switch main
git -C Aegis.Studio pull --ff-only
commit=$(git -C Aegis.Studio rev-parse HEAD)

pwsh -File ./Aegis.Operations/scripts/Build-Deploy-Studio-Kratos.ps1 \
  -Root "$PWD" -ExpectedStudioCommit "$commit"
```

After deployment, sign in as `Studio.Admin` in a private browser window.
It should open the standalone Coming Soon page. Test a protected Studio URL
and API with any old administrator session still available. Then sign in
separately as `REPLACEMENT_LOGIN` and verify **Staff and Roles**, Front Desk, and
**Operations → Booking Calendar**.
