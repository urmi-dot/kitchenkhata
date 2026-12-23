# KitchenKhata: supplier khata for food businesses, run from Claude
No AI inside: Claude reads the bills; this app stores, shows and shares them.

## Run locally
npm install && npm start, then open http://localhost:3000

## Put it live
1. Create a GitHub repo and upload these files.
2. At turso.tech, create a database; copy its URL and an auth token.
3. At render.com: New > Web Service > your repo. Build: npm install. Start: npm start.
4. Add environment variables TURSO_URL and TURSO_TOKEN, then deploy.

## Connect Claude
Open the live site, create a khata, copy the connector address.
In Claude: Settings > Connectors > Add custom connector, paste it, no login.

## Demo requests
- (attach bill photo) "Add this bill to my khata. It's due in 7 days."
- (second bill, same supplier, higher rate) "Add this one too." Claude reports the price change.
- "Who do I need to pay this week?"
- "I paid Sharma Dairy 2000." / "Give me Sharma Dairy's link."
