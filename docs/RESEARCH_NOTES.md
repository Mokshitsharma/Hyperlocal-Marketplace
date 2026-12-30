# Hyperlocal-Marketplace: research notes

Detailed results, scope and next steps. The overview is in the [README](../README.md).

## What was checked

- 65 backend tests against in-memory PostgreSQL. Payments, SMS and the outside fleet are tested against fakes.
- One full delivery in Chrome: customer order, shop accepts, rider accepts, shop packs, pickup, problem report, ops
  solves it, delivery with cash. The rider app and the ops panel fit a 390 px phone screen.

## Integration status

- **Razorpay**: written and tested against a fake; not yet run with a Razorpay test account.
- **MSG91**: written and tested against a fake; a real send needs a DLT-approved template.
- **Outside fleet**: the interface and flow are final, but the HTTP details in `services/dispatch/fleet.ts` are
  assumptions until a fleet partner answers the open questions (Q1-Q8) at the top of that file.

## Known limits

- The rider app is a web app, so the phone's browser must stay open to send GPS. Background GPS needs a native app.
- The tracking map is schematic, and addresses use a fixed list of Indore areas (`domain/catalog.ts`).
- No push notifications while the customer app is closed.
