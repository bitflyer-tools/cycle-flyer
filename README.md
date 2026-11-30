# cycle-flyer

Cycle Flyer is a desktop trading client for bitFlyer Lightning users who want to monitor the live `FX_BTC_JPY` order book and place orders.

[![CI](https://github.com/bitflyer-tools/cycle-flyer/actions/workflows/ci.yml/badge.svg)](https://github.com/bitflyer-tools/cycle-flyer/actions/workflows/ci.yml)
[![GitHub release](https://img.shields.io/github/v/release/bitflyer-tools/cycle-flyer.svg)](https://github.com/bitflyer-tools/cycle-flyer/releases/latest)
[![Libraries.io dependency status for GitHub repo](https://img.shields.io/librariesio/github/bitflyer-tools/cycle-flyer.svg)](https://libraries.io/github/bitflyer-tools/cycle-flyer)
![GitHub](https://img.shields.io/github/license/bitflyer-tools/cycle-flyer.svg)

## Download

Download the latest release from [GitHub Releases](https://github.com/bitflyer-tools/cycle-flyer/releases).

![](./images/looking.png)

## Features

- Follow the live `FX_BTC_JPY` order book and spread, with adjustable price grouping.
- View collateral, positions, and profit or loss with bitFlyer Lightning API credentials.
- Place market, limit, stop, and ranged IFDOCO orders.
- Use TWAP to split a market order into slices submitted at a set interval.
- Set a one-shot price alert that plays a sound when the price crosses a threshold.
- Review your loaded executions and export them as a CSV file.

See the [order form reference](docs/order-entry.md) for fields, validation, TWAP behavior, price alerts, and executions.

## Quick start

1. Download the installer or archive for your platform from [GitHub Releases](https://github.com/bitflyer-tools/cycle-flyer/releases/latest).
2. Follow the instructions for your platform.
   - **Windows** — Run the Setup executable.
   - **macOS (Apple Silicon, `arm64`)** — Extract the ZIP.
   - **Linux (x86-64)** — Install the `.deb` (`amd64`) or `.rpm` (`x86_64`) package for your distribution.
3. Open Cycle Flyer. On the **Trade** screen, check the bid and ask prices and the spread in the order book. Use **−** and **+** next to **Group** to adjust the price grouping.

You can view the order book without an API key.

See [Getting started](docs/getting-started.md) for help choosing a release
asset and reading the order book.

### Optional: View account information

1. Open **Setting** and enter your bitFlyer Lightning credentials in **API Key** and **API Secret**. Use an API key with read permissions for collateral, positions, and orders.
2. Click **Save credentials** and wait for the **Credentials saved.** confirmation.
3. Return to **Trade** to check your account summary, including collateral and position information. You can verify access without placing an order.

## Configuration

Open **Setting** in the app to manage credentials and alerts.

| Setting | What it does |
| --- | --- |
| **API Key** and **API Secret** | Use **Save credentials** to store the pair in the desktop app's OS-backed credential store. Use **Clear credentials** to remove the saved pair. |
| **Sound** | On by default. Controls tones for order outcomes, executions, and price alerts. |
| **Desktop notifications** | Off by default. Turn it on and grant notification permission when prompted to receive desktop alerts for the same events. |

Sound and desktop notification preferences are saved locally and can be set independently.
See the [FAQ and troubleshooting](docs/faq.md) guide for credential storage, notification permissions, and unconfirmed orders.

## Releases

Prepare a release from an up-to-date `master`. Run `npm version patch -m 'chore: release v%s'` to update both manifests and create the version commit and tag. Use `minor` or `major` for the corresponding version bump. Push the version commit to `master`, then push the matching `vMAJOR.MINOR.PATCH` tag. The tag starts the desktop builds and publishes their artifacts and generated notes to GitHub Releases.

## Tests

Run `npm run lint` to check the TypeScript renderer and Electron JavaScript with ESLint. CI runs the same command and fails on warnings as well as errors.

With Node.js 24, run `npm ci` and then `npm run test:coverage` to run the full test suite and print the coverage report.

## License

[MIT](LICENSE)

## Author

[@unhappychoice](https://unhappychoice.com)
