// How to set up each kind of mailbox, step by step: what /connectors setup shows (CONNECTORS.md, "Guides"). {channel} and {setting} are
// filled in by the chat. Keep lines of code under 74 characters, so that they can be copied from a terminal of 80.
import type { Guide } from "devx/connector";

const AFTER = `
## Check it

Send an email to this mailbox from another address. It appears in the channel: \`/open\` opens it, \`/reply\` answers.

Everyone who can read the channel can read its emails and answer them. Only new emails come in. For the last few days too:

\`\`\`
/connectors set {channel} days-back 3
\`\`\`
`;

const GMAIL = `
## 1. Turn on 2-step verification

Sign in to Google **as this mailbox** and turn it on. App passwords only exist with it.

https://myaccount.google.com/signinoptions/twosv

## 2. Make an app password

Open this page, type a name like devx, and click **Create**:

https://myaccount.google.com/apppasswords

Google shows 16 letters, once. The normal password of the account doesn't work here.

If the page says it isn't available: in Google Workspace an administrator may have turned app passwords off, and accounts with Advanced Protection can't have them.

## 3. Enter it

\`\`\`
/connectors set {channel} address={address}
/connectors set {channel} password
\`\`\`

The second one asks for the app password in a hidden input. Never type it in the command itself.

## If it doesn't work

- **The sign-in is refused:** it's the normal password, or an app password of another account. Changing the account's password also ends its app passwords: make a new one.
${AFTER}`;

const MICROSOFT = `
/dev/x signs in as an app that may only open the mailboxes you allow. You create the app in Entra, allow it in Exchange, and enter three values here.

You need an account that is **Global Administrator**, or Exchange Administrator and allowed to register apps. Only for the setup: /dev/x never uses that account.

## 1. Create the app

1. Open https://entra.microsoft.com and go to **App registrations**, then **New registration**.
2. Name it devx-mail, leave the rest as it is, and click **Register**.

Its **Overview** shows two of the values:

| In Entra | Goes into |
|---|---|
| Application (client) ID | client-id |
| Directory (tenant) ID | tenant-id |
| Object ID | nowhere: it's not the one for step 3 either |

They look alike, so check which is which:

\`\`\`
/connectors set {channel} client-id {client-id}
/connectors set {channel} tenant-id {tenant-id}
\`\`\`

**Don't add mail permissions under "API permissions".** Those would open every mailbox of the company.

## 2. Make its secret

1. In the same app: **Certificates & secrets**, **Client secrets**, **New client secret**.
2. Choose when it expires (24 months at most) and click **Add**.
3. Copy the **Value** right away: it's only shown now. The Secret ID isn't needed.

This asks for it in a hidden input:

\`\`\`
/connectors set {channel} client-secret
\`\`\`

Put the day it expires in your calendar. Email then stops until you make a new one, the same way.

## 3. Allow this mailbox in Exchange

First get the other object ID: in Entra, go to **Enterprise applications** (not App registrations), open devx-mail, and copy its **Object ID**.

Open PowerShell on your computer and connect. A sign-in window opens, sometimes behind the others. Use the administrator's account:

\`\`\`
Install-Module ExchangeOnlineManagement -Scope CurrentUser
Connect-ExchangeOnline
\`\`\`

In the same window, fill in the object ID and run:

\`\`\`
$app = "{client-id}"
$object = "<object ID from Enterprise applications>"
$mailbox = "{address}"
\`\`\`

Then these, one at a time, so you see which one complains:

\`\`\`
$scope = "devx mailboxes"
$only = "PrimarySmtpAddress -eq '$mailbox'"
$give = @{ App = $app; CustomResourceScope = $scope }
New-ServicePrincipal -AppId $app -ObjectId $object -DisplayName devx-mail
New-ManagementScope -Name $scope -RecipientRestrictionFilter $only
New-ManagementRoleAssignment @give -Role "Application Mail.ReadWrite"
New-ManagementRoleAssignment @give -Role "Application Mail.Send"
Test-ServicePrincipalAuthorization -Identity $app -Resource $mailbox
\`\`\`

The last one has to list both roles with **InScope: True**. It can take up to 2 hours until Exchange really lets the app in.

**Another mailbox later?** The app, its three values and the roles stay the same. Only widen the scope, with all the addresses:

\`\`\`
$a = "PrimarySmtpAddress -eq 'support@acme.com'"
$b = "PrimarySmtpAddress -eq 'sales@acme.com'"
$all = "$a -or $b"
Set-ManagementScope "devx mailboxes" -RecipientRestrictionFilter $all
\`\`\`

## If it doesn't work

- **New-ServicePrincipal is not recognized:** the account isn't an Exchange administrator. Run Disconnect-ExchangeOnline, then connect with one that is.
- **A command isn't allowed in your organization:** run Enable-OrganizationCustomization once, wait a little, and try again.
- **There's no tenant with this tenant-id:** another ID was pasted there, often the client ID. The right one is on the Overview of Entra, as Tenant ID.
- **There's no app with this client-id:** that's an object ID, or the app is in another tenant.
- **The client-secret is wrong:** it's the Secret ID instead of the Value. Make a new secret, because the Value can't be shown again.
- **Access denied:** Exchange needs up to 2 hours. If it stays, compare the object ID with the one under Enterprise applications, and run the test of step 3 again.
- **The mailbox isn't found:** use its main address, not an alias.
${AFTER}`;

const IMAP = `
You need the names of the mail servers. The provider's help usually lists them under "IMAP" and "SMTP", or "set up an email app".

## 1. Enter the servers

\`\`\`
/connectors set {channel} address={address}
/connectors set {channel} imap-host={imap-host}
/connectors set {channel} smtp-host={smtp-host}
\`\`\`

Without a port it uses 993 for reading and 465 for sending. Others go after the name, like \`mail.acme.com:587\`. With 143 or 587 it uses STARTTLS. It never sends a password without encryption.

If the username isn't the address:

\`\`\`
/connectors set {channel} login {login}
\`\`\`

## 2. Enter the password

It's asked for in a hidden input. With 2-step verification, most providers want an app password here instead of the normal one.

\`\`\`
/connectors set {channel} password
\`\`\`

## If it doesn't work

- **It can't connect:** check the names and ports, and whether this server may reach them.
- **The sign-in is refused:** some providers only allow IMAP after you turn it on in the mailbox's settings.
${AFTER}`;

export const guides: Guide[] = [
  { when: { provider: ["gmail"] }, text: GMAIL.trim() },
  { when: { provider: ["microsoft365"] }, text: MICROSOFT.trim() },
  { when: { provider: ["imap"] }, text: IMAP.trim() },
];
