# FAQ and troubleshooting

## "Could not update credentials. Check that OS credential storage is available and try again."

Cycle Flyer stores your API key and secret through Electron's `safeStorage`,
which needs an OS-level secret store to encrypt them. On Linux this means a
keyring service must be available; without one, `safeStorage` only offers a
plaintext backend, and the [credential store](../srcElectron/credentials.js)
refuses to save or load credentials through it rather than write them
unencrypted. Install and run a keyring service (for example GNOME Keyring or
KWallet) for your desktop environment, then try saving your credentials
again.

## "Could not migrate legacy credentials. Enter your API key and secret to save them again."

Older versions of Cycle Flyer kept the API key and secret in the browser's
`localStorage`. On first launch after upgrading, the app tries to move that
pair into the OS credential store automatically. If OS credential storage is
unavailable at that moment, the migration fails, the legacy values are
discarded for security, and you see this message. Enter your API key and
secret in **Setting** again to save them through the OS credential store.

## An order shows "Unconfirmed" or "Unconfirmed (timed out)" in the history

The history shows "Unconfirmed" when the app cannot confirm whether bitFlyer
accepted the request. A network failure can cause this, and an order submission
can also show "Unconfirmed" after an HTTP 200 response that lacks a usable
acceptance ID. For example, an empty JSON object (`{}`) in a limit-order
response is missing the required `child_order_acceptance_id`.

The history shows "Unconfirmed (timed out)" when Cycle Flyer's own HTTP request
deadline expires before the order request completes. In either case, bitFlyer
may already have acted on the request. Check your open orders and positions on
bitFlyer directly (for example, on the bitFlyer web client) before retrying to
avoid sending a duplicate order.

## An order was rejected — where is the reason?

When bitFlyer returns a definitive error for a submitted or canceled order,
the history entry is marked "✗". In the **Trade** history panel, look below
that entry's request details for the rejection message from bitFlyer, if
provided. The [order form reference](order-entry.md) lists the size and
validation rules the app enforces before submitting.

## TWAP stopped before sending all of its slices

TWAP stops scheduling the remaining slices if a slice can't be signed (for
example because credentials were cleared or changed), if you leave **Trade**,
or if you change credentials while it's running. Slices already sent to
bitFlyer before that point can still execute even though later slices never
go out. Use **Cancel TWAP** to stop a schedule deliberately; see
[TWAP](order-entry.md#twap) for the full behavior.

## Desktop notifications don't appear

Checking **Desktop notifications** on **Setting** requests OS or browser
notification permission at that moment, tied to the click so the prompt
isn't treated as an unrelated gesture and silently denied. The
[notification driver](../src/drivers/notificationDriver.ts) only shows a
notification when that permission is granted; it doesn't ask again the next
time you check the box, since it only prompts while permission is still
undecided. If you dismissed or denied the prompt, notifications stay silent
until you grant permission outside the app: in a standalone browser, allow
notifications for the page from the browser's site settings, then reload; in
the Electron app, allow notifications for Cycle Flyer in your OS notification
settings (for example macOS System Settings → Notifications, Windows
Settings → Notifications, or a running notification service on Linux). Once
permission is granted, notifications work without re-checking the box.

## The order book looks frozen or out of date

The board resynchronizes from a REST snapshot whenever the socket connects or
disconnects, and also every 15 seconds regardless of connection state. If the
board doesn't seem to be updating, check your network connection; the
[Architecture](architecture.md#follow-an-order-book-update) document explains
how live updates and snapshots are combined.
