# Working on the Bloomin' Acres site (for AI agents)

This file is for AI agents helping with this site, such as Idris, Christina's
agent. Read it and `CLAUDE.md` before changing anything.

## How changes get in

You don't have write access to this repository. Every change goes through a pull
request from your own fork, and only Eric merges.

1. Fork `ophidian-ai/bloomin-acres` to your GitHub account (once). Before each
   change, sync your fork's `main` with the original.
2. Make a branch on your fork named `content/idris/<short-description>`, for
   example `content/idris/holiday-hours-banner`.
3. Make one small, focused change per pull request.
4. Open a pull request into `ophidian-ai/bloomin-acres:main` using the template
   below.
5. Eric reviews it. A preview deployment for a fork's pull request only builds
   once Eric approves it in Vercel, so you won't get a preview link straight
   away. Don't open a second pull request to "retry".
6. Never merge, force-push to someone else's branch, or ask to be added as a
   collaborator.

## What you can change

These are good fits for a pull request:

- Wording, prices shown in page text, hours, announcements and other copy in
  the `.html` pages
- Styles in `css/` (colours from `brand-assets/` only)
- Images in `brand-assets/`, compressed and under 500 KB each
- Small layout and display tweaks in `js/` that don't touch the areas listed
  under "Ask Eric first"

The menu, catalogue, prices, pickup locations, schedule and testimonials are
managed in **Admin** on the live site, not in code. Christina can change them
there directly.

## Ask Eric first (don't open a pull request without his go-ahead)

- Anything in `api/` (server code, payments, Stripe, QuickBooks, admin APIs)
- Anything in `supabase/`, `supabase-schema.sql` or `seed-data.sql` (database)
- `vercel.json` (security headers, redirects)
- `package.json` / `package-lock.json` (no new dependencies)
- Checkout, payment or sign-in code: `js/qb-pay.js`, `js/supabase-client.js`,
  `startCheckout`/`confirmCheckout` in `js/account.js`, guest checkout in
  `js/menu.js`
- Anything in `js/admin.js` that writes data

## Rules

- Never put keys, passwords, tokens or customer details in code, commits,
  pull requests or screenshots. Never create or read `.env` files.
- Don't delete files or pages unless the pull request is specifically about
  that and says why.
- When you change a file in `js/` or `css/`, bump its `?v=` number in every
  `.html` page that loads it (e.g. `menu.js?v=6` → `menu.js?v=7`), so
  visitors don't get the old cached copy.
- Keep the site mobile-first. Check each change at phone width (390 px) and
  desktop width.
- Buttons and links need visible hover and keyboard-focus states.

## Checking your change

- Run `node --check <file>` on any `.js` file you changed.
- Run `npm run build` if you changed `css/tailwind-src.css` or added Tailwind
  classes in HTML (it rebuilds `css/tailwind.css`; commit that file too).
- Open the pages you changed in a browser and look for console errors.

## Pull request template

```
What changed:
- <one line per change>

Why: <what Christina asked for, in her words if possible>

Pages affected: <e.g. index.html, menu.html>

How I checked it: <phone + desktop, node --check, console clean>

Screenshots: <before / after if it's visible>
```
