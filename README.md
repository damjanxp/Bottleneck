# Bottleneck

Simulator that shows where the entrances and parking lots of a venue will jam before the event starts.

**[Try it live](https://bottleneck-pi.vercel.app)**, it runs in the browser, no account needed.

![A concert example, 3 lanes compared with 5](docs/media/demo.gif)

## Why I made it

I worked on installing gates and barriers at Belgrade Fair and I saw how fast a line builds up when there aren't enough lanes or when one of them stops working. I wanted a way to check that before the event and not during it.

## What it does

- Draw a venue or import it from OpenStreetMap
- Set how many people and cars are coming and when
- Watch where the queues form, in 2D or 3D
- Break a lane in the middle of the event and see what happens
- Compare up to 4 versions side by side

In the concert example (4,500 people), going from 3 lanes to 5 lowers the number of people still outside at the start from 1,312 to 177.

All default values, like walking speed and scan time, are assumptions. For a real event you should put in your own numbers.

## How it works

- **Engine:** plain TypeScript, runs in a Web Worker. The same seed always gives the same result, in the browser, in Node and on the server.
- **Web:** React, PixiJS for 2D, three.js for 3D
- **Server (optional):** ASP.NET Core and PostgreSQL, for sharing venues and running bigger comparisons. It isn't deployed yet, so sharing only works locally.

CI runs unit tests, Playwright browser tests, API tests and a secret scan. Some of the things the tests check:

- the same seed gives the same result in Node, Chrome and on the server
- nobody gets lost, the number of people always adds up
- a lane that failed doesn't let anyone through

## Run it

You need Node.js 20.19 or newer.

```bash
npm install
npm run dev        # http://localhost:5173
npm run check      # lint, types, tests, build
```

Everything with the server (needs Docker):

```bash
npm run stack:up   # http://localhost:8080
npm run stack:down
```

## Good to know

- It works best on a laptop, on a phone the map is hidden by default
- Runs with a lot of cars are slower
- I built it mostly with Claude Code. The decisions and how everything works are in [docs/PROJECT.md](docs/PROJECT.md)

Map data in imported venues: © OpenStreetMap contributors, under the ODbL.
