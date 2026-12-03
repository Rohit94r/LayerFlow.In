# invoice-service

Small service that issues invoices and charges late fees.

Run it with `npm start`. It listens on port 8080 (set `PORT` to change it).
Late fees are 1% per day, see `src/lib/fees.js`.
