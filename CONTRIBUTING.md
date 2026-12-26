# Contributing

Most useful right now:

- **Country knowledge:** export rules, typical prices and battery prices, each with a public source and a date.
- **Meter files:** a CSV format the parser does not read yet. Remove names, addresses and meter numbers first.
- **Checks against reality:** a measured home with a battery, next to what the engine says.

## Rules

- A change to the calculation comes with a test and an update of the README limits.
- No dependencies and no network calls in `sim/`.
- Only price data with a licence that allows reuse, with that licence in the file.
- No seller, brand or affiliate preferences in the engine.

Run `npm test` before you open a pull request. Contributions are accepted under Apache 2.0.
