# stats

Tiny CLI that summarises the `amount` column of a CSV file.

## Usage

```
node bin/stats.js data/sample.csv
node bin/stats.js --json data/sample.csv
```

Prints the number of rows, the mean (2 decimals) and the maximum. With `--json`
it prints them as one line of JSON: `{"count":5,"mean":138.9,"max":310}`.

## Development

Run `node test.js`.
