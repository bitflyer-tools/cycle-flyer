# Getting started

Use Cycle Flyer to follow the live `FX_BTC_JPY` order book on bitFlyer
Lightning. You can complete this walkthrough without API credentials.

## Install the desktop app

Open the [latest GitHub release](https://github.com/bitflyer-tools/cycle-flyer/releases/latest)
and find the asset for your platform.

| Platform | Asset | What to do |
| --- | --- | --- |
| Windows | `Cycle.Flyer-<version>.Setup.exe` | Run the installer. |
| macOS (Apple Silicon) | `Cycle.Flyer-darwin-arm64-<version>.zip` | Extract the ZIP and open the extracted app. |
| Debian or Ubuntu (64-bit x86) | `cycle-flyer_<version>_amd64.deb` | Install the package with your distribution's package manager. |
| RPM-based Linux (64-bit x86) | `cycle-flyer-<version>-1.x86_64.rpm` | Install the package with your distribution's package manager. |

## Read the order book

1. Launch Cycle Flyer and open **Trade**. Wait for the bid and ask rows to
   populate. If they stay empty, see the
   [order book troubleshooting entry](faq.md#the-order-book-looks-frozen-or-out-of-date).
2. Read the ask prices as offers to sell and the bid prices as offers to buy.
   Each row shows a price in JPY and the total size at that displayed level.
   When both sides have quotes, **Spread** is the difference between the
   lowest ask and the highest bid.
3. Click **+** beside **Group** to combine nearby levels into wider price
   buckets. For example, with **Group** set to 100, an ask at 10,000,025 JPY
   appears in the 10,000,100 JPY bucket, and a bid at the same price would
   appear in the 10,000,000 JPY bucket. Click **−** for a finer view. The
   displayed spread still uses the underlying best ask and bid.

For a first look at your own account, follow the
[account setup steps](../README.md#optional-view-account-information) using
read permissions. The [order form reference](order-entry.md) covers order
types and their fields.
